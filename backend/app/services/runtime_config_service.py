"""Runtime operational configuration, extensible external connections, and connection testing."""
from __future__ import annotations

import asyncio
from datetime import datetime, timezone
import logging
import socket
import threading
import time
from typing import Any
from urllib.parse import urlparse

import httpx
from pydantic import SecretStr
from sqlalchemy import inspect, select
from sqlalchemy.orm import Session

from app.core.config import settings
from app.core.exceptions import ConflictError, NotFoundError, ValidationError
from app.core.secrets import (
    decrypt_secret,
    encrypt_secret,
    has_encryption_key,
    sanitize_error_text,
)
from app.integrations.pi.manager import configure_pi_data_provider
from app.integrations.pi.webapi_provider import PiWebApiDataProvider
from app.models.admin_ops import ExternalConnection, SystemSetting
from app.services.sip_oracle_service import clear_table_cache

logger = logging.getLogger("pi_analytics_data.runtime_config")

_apply_lock = threading.Lock()

SUPPORTED_CONNECTION_TYPES = frozenset({
    "pi_web_api",
    "oracle",
    "postgres",
    "sqlserver",
    "mysql",
    "rest_api",
})

PI_DEFAULT_SLUG = "pi_web_api"
SIP_DEFAULT_SLUG = "sip_oracle"
QUERY_POLICY_KEY = "query_policy"

_ENV_BASELINE: dict[str, Any] = {
    "pi_web_api_base_url": settings.pi_web_api_base_url,
    "pi_web_api_auth_mode": settings.pi_web_api_auth_mode,
    "pi_web_api_username": settings.pi_web_api_username,
    "pi_web_api_password": settings.pi_web_api_password,
    "pi_web_api_verify_ssl": settings.pi_web_api_verify_ssl,
    "pi_data_server_name": settings.pi_data_server_name,
    "pi_request_timeout_seconds": settings.pi_request_timeout_seconds,
    "pi_request_max_retries": settings.pi_request_max_retries,
    "sip_oracle_host": settings.sip_oracle_host,
    "sip_oracle_port": settings.sip_oracle_port,
    "sip_oracle_service_name": settings.sip_oracle_service_name,
    "sip_oracle_username": settings.sip_oracle_username,
    "sip_oracle_password": settings.sip_oracle_password,
    "sip_oracle_thick_mode": settings.sip_oracle_thick_mode,
    "sip_oracle_timezone": settings.sip_oracle_timezone,
    "sip_oracle_timeout_seconds": settings.sip_oracle_timeout_seconds,
    "sip_oracle_max_rows": settings.sip_oracle_max_rows,
    "pi_query_max_period_days": settings.pi_query_max_period_days,
    "pi_query_visual_max_points_per_tag": settings.pi_query_visual_max_points_per_tag,
    "timescaledb_query_cache_ttl_seconds": settings.timescaledb_query_cache_ttl_seconds,
}


def _now_utc() -> datetime:
    return datetime.now(timezone.utc)


def _table_exists(db: Session, table_name: str) -> bool:
    try:
        bind = db.get_bind()
        return inspect(bind).has_table(table_name)
    except Exception:
        return False


def _default_pi_config() -> dict[str, Any]:
    return {
        "base_url": _ENV_BASELINE["pi_web_api_base_url"] or "",
        "data_server_name": _ENV_BASELINE["pi_data_server_name"] or "",
        "af_host": "",
        "af_server_name": "",
        "auth_mode": _ENV_BASELINE["pi_web_api_auth_mode"] or "none",
        "username": _ENV_BASELINE["pi_web_api_username"] or "",
        "verify_ssl": bool(_ENV_BASELINE["pi_web_api_verify_ssl"]),
        "timeout_seconds": float(_ENV_BASELINE["pi_request_timeout_seconds"]),
        "max_retries": int(_ENV_BASELINE["pi_request_max_retries"]),
    }


def _default_sip_config() -> dict[str, Any]:
    return {
        "host": _ENV_BASELINE["sip_oracle_host"] or "",
        "port": int(_ENV_BASELINE["sip_oracle_port"]),
        "service_name": _ENV_BASELINE["sip_oracle_service_name"] or "",
        "username": _ENV_BASELINE["sip_oracle_username"] or "",
        "timezone": _ENV_BASELINE["sip_oracle_timezone"] or "America/Sao_Paulo",
        "timeout_seconds": int(_ENV_BASELINE["sip_oracle_timeout_seconds"]),
        "max_rows": int(_ENV_BASELINE["sip_oracle_max_rows"]),
        "thick_mode": bool(_ENV_BASELINE["sip_oracle_thick_mode"]),
    }


def ensure_default_connections(db: Session) -> list[ExternalConnection]:
    """Ensure built-in PI Web API and SIP Oracle connection rows exist."""
    existing = {
        row.slug: row
        for row in db.scalars(
            select(ExternalConnection).where(ExternalConnection.slug.in_([PI_DEFAULT_SLUG, SIP_DEFAULT_SLUG]))
        )
    }
    changed = False

    if PI_DEFAULT_SLUG not in existing:
        pi_secret: str | None = None
        if _ENV_BASELINE["pi_web_api_password"] is not None and has_encryption_key():
            pi_secret = encrypt_secret(_ENV_BASELINE["pi_web_api_password"].get_secret_value())
        pi_conn = ExternalConnection(
            slug=PI_DEFAULT_SLUG,
            name="PI System (PI Web API)",
            connection_type="pi_web_api",
            is_system_default=True,
            is_active=True,
            description="Integração principal com o PI Web API e PI Data Archive.",
            config_json=_default_pi_config(),
            encrypted_secret=pi_secret,
            secret_updated_at=_now_utc() if pi_secret else None,
        )
        db.add(pi_conn)
        changed = True

    if SIP_DEFAULT_SLUG not in existing:
        sip_secret: str | None = None
        if _ENV_BASELINE["sip_oracle_password"] is not None and has_encryption_key():
            sip_secret = encrypt_secret(_ENV_BASELINE["sip_oracle_password"].get_secret_value())
        sip_conn = ExternalConnection(
            slug=SIP_DEFAULT_SLUG,
            name="SIP Oracle",
            connection_type="oracle",
            is_system_default=True,
            is_active=True,
            description="Banco Oracle SIP para ingestão histórica e tabelas sob demanda.",
            config_json=_default_sip_config(),
            encrypted_secret=sip_secret,
            secret_updated_at=_now_utc() if sip_secret else None,
        )
        db.add(sip_conn)
        changed = True

    if changed:
        db.commit()

    return list(
        db.scalars(
            select(ExternalConnection).order_by(ExternalConnection.is_system_default.desc(), ExternalConnection.id.asc())
        )
    )


def _safe_decrypt(conn: ExternalConnection | None) -> str | None:
    if not conn or not conn.encrypted_secret:
        return None
    return decrypt_secret(conn.encrypted_secret)


def apply_runtime_overrides_from_db(db: Session) -> None:
    """Apply persisted PI Web API, SIP Oracle, and query policy values onto global settings."""
    if not _table_exists(db, "external_connections"):
        return

    with _apply_lock:
        pi_conn = db.scalar(select(ExternalConnection).where(ExternalConnection.slug == PI_DEFAULT_SLUG))
        if pi_conn is not None:
            if pi_conn.is_active:
                cfg = pi_conn.config_json or {}
                base_url = str(cfg.get("base_url") or "").strip()
                data_server = str(cfg.get("data_server_name") or "").strip()
                auth_mode = str(cfg.get("auth_mode") or "none").strip().lower()
                if auth_mode not in {"none", "basic"}:
                    auth_mode = "none"
                username = str(cfg.get("username") or "").strip() or None
                settings.pi_web_api_base_url = base_url or None
                settings.pi_data_server_name = data_server or None
                settings.pi_web_api_auth_mode = auth_mode  # type: ignore[assignment]
                settings.pi_web_api_username = username
                settings.pi_web_api_verify_ssl = bool(cfg.get("verify_ssl", True))
                if cfg.get("timeout_seconds") is not None:
                    settings.pi_request_timeout_seconds = max(1.0, min(600.0, float(cfg["timeout_seconds"])))
                if cfg.get("max_retries") is not None:
                    settings.pi_request_max_retries = max(0, min(10, int(cfg["max_retries"])))
                secret = _safe_decrypt(pi_conn)
                if secret is not None:
                    settings.pi_web_api_password = SecretStr(secret)
                elif auth_mode == "none":
                    settings.pi_web_api_password = None
                else:
                    settings.pi_web_api_password = _ENV_BASELINE["pi_web_api_password"]
            else:
                settings.pi_web_api_base_url = None

        sip_conn = db.scalar(select(ExternalConnection).where(ExternalConnection.slug == SIP_DEFAULT_SLUG))
        if sip_conn is not None and sip_conn.is_active:
            cfg = sip_conn.config_json or {}
            if cfg.get("host"):
                settings.sip_oracle_host = str(cfg["host"]).strip()
            if cfg.get("port") is not None:
                settings.sip_oracle_port = max(1, min(65535, int(cfg["port"])))
            if cfg.get("service_name"):
                settings.sip_oracle_service_name = str(cfg["service_name"]).strip()
            settings.sip_oracle_username = str(cfg.get("username") or "").strip() or None
            if cfg.get("timezone"):
                settings.sip_oracle_timezone = str(cfg["timezone"]).strip()
            if cfg.get("timeout_seconds") is not None:
                settings.sip_oracle_timeout_seconds = max(1, min(120, int(cfg["timeout_seconds"])))
            if cfg.get("max_rows") is not None:
                settings.sip_oracle_max_rows = max(1, min(20000, int(cfg["max_rows"])))
            settings.sip_oracle_thick_mode = bool(cfg.get("thick_mode", False))
            sip_secret = _safe_decrypt(sip_conn)
            if sip_secret is not None:
                settings.sip_oracle_password = SecretStr(sip_secret)
            else:
                settings.sip_oracle_password = _ENV_BASELINE["sip_oracle_password"]

        if _table_exists(db, "system_settings"):
            policy_row = db.get(SystemSetting, QUERY_POLICY_KEY)
            if policy_row is not None and isinstance(policy_row.value_json, dict):
                p = policy_row.value_json
                if p.get("pi_query_max_period_days") is not None:
                    settings.pi_query_max_period_days = max(1, min(3660, int(p["pi_query_max_period_days"])))
                if p.get("pi_query_visual_max_points_per_tag") is not None:
                    settings.pi_query_visual_max_points_per_tag = max(
                        100, min(5000, int(p["pi_query_visual_max_points_per_tag"]))
                    )
                if p.get("timescaledb_query_cache_ttl_seconds") is not None:
                    settings.timescaledb_query_cache_ttl_seconds = max(
                        1, min(300, int(p["timescaledb_query_cache_ttl_seconds"]))
                    )
                if p.get("sip_oracle_timeout_seconds") is not None:
                    settings.sip_oracle_timeout_seconds = max(1, min(120, int(p["sip_oracle_timeout_seconds"])))
                if p.get("sip_oracle_max_rows") is not None:
                    settings.sip_oracle_max_rows = max(1, min(20000, int(p["sip_oracle_max_rows"])))

        configure_pi_data_provider()
        clear_table_cache()


def get_query_policy(db: Session) -> dict[str, Any]:
    defaults = {
        "pi_query_max_period_days": int(settings.pi_query_max_period_days),
        "pi_query_visual_max_points_per_tag": int(settings.pi_query_visual_max_points_per_tag),
        "timescaledb_query_cache_ttl_seconds": int(settings.timescaledb_query_cache_ttl_seconds),
        "sip_oracle_timeout_seconds": int(settings.sip_oracle_timeout_seconds),
        "sip_oracle_max_rows": int(settings.sip_oracle_max_rows),
        "updated_at": None,
        "updated_by": None,
    }
    if not _table_exists(db, "system_settings"):
        return defaults
    row = db.get(SystemSetting, QUERY_POLICY_KEY)
    if row is None or not isinstance(row.value_json, dict):
        return defaults
    return {
        "pi_query_max_period_days": int(row.value_json.get("pi_query_max_period_days", defaults["pi_query_max_period_days"])),
        "pi_query_visual_max_points_per_tag": int(
            row.value_json.get("pi_query_visual_max_points_per_tag", defaults["pi_query_visual_max_points_per_tag"])
        ),
        "timescaledb_query_cache_ttl_seconds": int(
            row.value_json.get("timescaledb_query_cache_ttl_seconds", defaults["timescaledb_query_cache_ttl_seconds"])
        ),
        "sip_oracle_timeout_seconds": int(
            row.value_json.get("sip_oracle_timeout_seconds", defaults["sip_oracle_timeout_seconds"])
        ),
        "sip_oracle_max_rows": int(row.value_json.get("sip_oracle_max_rows", defaults["sip_oracle_max_rows"])),
        "updated_at": row.updated_at,
        "updated_by": row.updated_by,
    }


def update_query_policy(db: Session, payload: dict[str, Any], actor_username: str) -> dict[str, Any]:
    now = _now_utc()
    clean = {
        "pi_query_max_period_days": int(payload["pi_query_max_period_days"]),
        "pi_query_visual_max_points_per_tag": int(payload["pi_query_visual_max_points_per_tag"]),
        "timescaledb_query_cache_ttl_seconds": int(payload["timescaledb_query_cache_ttl_seconds"]),
        "sip_oracle_timeout_seconds": int(payload["sip_oracle_timeout_seconds"]),
        "sip_oracle_max_rows": int(payload["sip_oracle_max_rows"]),
    }
    row = db.get(SystemSetting, QUERY_POLICY_KEY)
    if row is None:
        row = SystemSetting(key=QUERY_POLICY_KEY, value_json=clean, updated_by=actor_username, updated_at=now)
        db.add(row)
    else:
        row.value_json = clean
        row.updated_by = actor_username
        row.updated_at = now
    db.commit()
    db.refresh(row)
    apply_runtime_overrides_from_db(db)
    return get_query_policy(db)


def create_external_connection(
    db: Session,
    *,
    slug: str,
    name: str,
    connection_type: str,
    description: str | None,
    config: dict[str, Any],
    secret: str | None,
    is_active: bool,
    actor_username: str,
) -> ExternalConnection:
    clean_slug = slug.strip().lower()
    if connection_type not in SUPPORTED_CONNECTION_TYPES:
        raise ValidationError(f"Tipo de conexão não suportado: {connection_type}.")
    if db.scalar(select(ExternalConnection).where(ExternalConnection.slug == clean_slug)) is not None:
        raise ConflictError(f"Já existe uma conexão com o identificador '{clean_slug}'.")
    encrypted = encrypt_secret(secret) if secret else None
    conn = ExternalConnection(
        slug=clean_slug,
        name=name.strip(),
        connection_type=connection_type,
        is_system_default=False,
        is_active=is_active,
        description=(description or "").strip() or None,
        config_json=dict(config or {}),
        encrypted_secret=encrypted,
        secret_updated_at=_now_utc() if encrypted else None,
        created_by=actor_username,
        updated_by=actor_username,
    )
    db.add(conn)
    db.commit()
    db.refresh(conn)
    return conn


def update_external_connection(
    db: Session,
    connection_id: int,
    *,
    name: str | None = None,
    description: str | None = None,
    config: dict[str, Any] | None = None,
    secret: str | None = None,
    clear_secret: bool = False,
    is_active: bool | None = None,
    actor_username: str,
) -> ExternalConnection:
    conn = db.get(ExternalConnection, connection_id)
    if conn is None:
        raise NotFoundError("Conexão não encontrada.")
    if name is not None:
        conn.name = name.strip()
    if description is not None:
        conn.description = description.strip() or None
    if config is not None:
        merged = dict(conn.config_json or {})
        merged.update(config)
        conn.config_json = merged
    if clear_secret:
        conn.encrypted_secret = None
        conn.secret_updated_at = _now_utc()
    elif secret is not None and secret != "":
        conn.encrypted_secret = encrypt_secret(secret)
        conn.secret_updated_at = _now_utc()
    if is_active is not None:
        conn.is_active = bool(is_active)
    conn.updated_by = actor_username
    db.commit()
    db.refresh(conn)
    if conn.slug in {PI_DEFAULT_SLUG, SIP_DEFAULT_SLUG}:
        apply_runtime_overrides_from_db(db)
    return conn


def delete_external_connection(db: Session, connection_id: int) -> ExternalConnection:
    conn = db.get(ExternalConnection, connection_id)
    if conn is None:
        raise NotFoundError("Conexão não encontrada.")
    if conn.is_system_default:
        raise ConflictError("Conexões padrão do sistema (PI Web API e SIP Oracle) não podem ser excluídas.")
    db.delete(conn)
    db.commit()
    return conn


def _probe_tcp(host: str, port: int, timeout_seconds: float = 5.0) -> str:
    if not host or port <= 0:
        raise ValidationError("Informe host e porta válidos para testar a conexão.")
    with socket.create_connection((host, port), timeout=timeout_seconds):
        return f"Conectividade TCP confirmada com {host}:{port}."


def _probe_oracle(cfg: dict[str, Any], secret: str | None) -> str:
    host = str(cfg.get("host") or "").strip()
    port = int(cfg.get("port") or 1521)
    service_name = str(cfg.get("service_name") or "").strip()
    username = str(cfg.get("username") or "").strip()
    if not host or not service_name or not username or not secret:
        raise ValidationError("Informe host, service name, usuário e senha Oracle para testar a conexão.")
    import oracledb

    if cfg.get("thick_mode"):
        oracledb.init_oracle_client()
    dsn = oracledb.makedsn(host, port, service_name=service_name)
    connection = oracledb.connect(user=username, password=secret, dsn=dsn, tcp_connect_timeout=5)
    try:
        connection.call_timeout = min(max(int(cfg.get("timeout_seconds") or 10), 1), 15) * 1000
        with connection.cursor() as cursor:
            cursor.execute("SET TRANSACTION READ ONLY")
            cursor.execute("SELECT 1 FROM DUAL")
            cursor.fetchone()
    finally:
        try:
            connection.rollback()
        except Exception:
            pass
        connection.close()
    return f"Conexão Oracle read-only validada em {host}:{port}/{service_name}."


async def _probe_pi_web_api(cfg: dict[str, Any], secret: str | None) -> str:
    base_url = str(cfg.get("base_url") or "").strip()
    data_server = str(cfg.get("data_server_name") or "").strip()
    auth_mode = str(cfg.get("auth_mode") or "none").strip().lower()
    username = str(cfg.get("username") or "").strip() or None
    verify_ssl = bool(cfg.get("verify_ssl", True))
    timeout = min(max(float(cfg.get("timeout_seconds") or 10.0), 1.0), 30.0)
    if not base_url or not data_server:
        raise ValidationError("Informe URL do PI Web API e Nome do PI Data Archive para testar.")
    provider = PiWebApiDataProvider(
        base_url=base_url,
        data_server=data_server,
        auth_mode=auth_mode,
        username=username,
        password=SecretStr(secret) if secret else None,
        verify_ssl=verify_ssl,
        timeout=timeout,
        max_retries=0,
        concurrency=1,
    )
    await provider.start()
    try:
        await provider.ping()
    finally:
        await provider.close()
    return f"PI Web API respondeu com sucesso em {base_url} (servidor {data_server})."


async def _probe_rest_api(cfg: dict[str, Any]) -> str:
    base_url = str(cfg.get("base_url") or "").strip()
    parsed = urlparse(base_url)
    if parsed.scheme not in {"http", "https"} or not parsed.netloc:
        raise ValidationError("Informe uma URL HTTP/HTTPS válida.")
    verify_ssl = bool(cfg.get("verify_ssl", True))
    timeout = min(max(float(cfg.get("timeout_seconds") or 5.0), 1.0), 15.0)
    async with httpx.AsyncClient(verify=verify_ssl, timeout=timeout, trust_env=False) as client:
        response = await client.get(base_url)
    return f"Endpoint HTTP respondeu com status {response.status_code}."


async def test_external_connection(
    db: Session,
    connection_id: int,
    *,
    override_config: dict[str, Any] | None = None,
    override_secret: str | None = None,
) -> dict[str, Any]:
    """Execute a live connectivity probe for a saved or draft external connection."""
    conn = db.get(ExternalConnection, connection_id)
    if conn is None:
        raise NotFoundError("Conexão não encontrada.")

    effective_cfg = dict(conn.config_json or {})
    if override_config:
        effective_cfg.update(override_config)

    effective_secret: str | None = override_secret if override_secret not in (None, "") else _safe_decrypt(conn)
    if effective_secret is None:
        if conn.slug == PI_DEFAULT_SLUG and _ENV_BASELINE["pi_web_api_password"] is not None:
            effective_secret = _ENV_BASELINE["pi_web_api_password"].get_secret_value()
        elif conn.slug == SIP_DEFAULT_SLUG and _ENV_BASELINE["sip_oracle_password"] is not None:
            effective_secret = _ENV_BASELINE["sip_oracle_password"].get_secret_value()

    started = time.perf_counter()
    ok = False
    status_label = "error"
    message = ""
    try:
        if conn.connection_type == "pi_web_api":
            message = await _probe_pi_web_api(effective_cfg, effective_secret)
        elif conn.connection_type == "oracle":
            message = await asyncio.to_thread(_probe_oracle, effective_cfg, effective_secret)
        elif conn.connection_type == "rest_api":
            message = await _probe_rest_api(effective_cfg)
        else:
            default_ports = {"postgres": 5432, "sqlserver": 1433, "mysql": 3306}
            host = str(effective_cfg.get("host") or "").strip()
            port = int(effective_cfg.get("port") or default_ports.get(conn.connection_type, 0))
            message = await asyncio.to_thread(_probe_tcp, host, port, 5.0)
        ok = True
        status_label = "ok"
    except Exception as exc:
        ok = False
        status_label = "error"
        message = sanitize_error_text(str(exc) or exc.__class__.__name__, max_length=500)

    duration_ms = int((time.perf_counter() - started) * 1000)
    conn.last_test_status = status_label
    conn.last_test_message = message
    conn.last_tested_at = _now_utc()
    db.commit()
    db.refresh(conn)
    return {
        "ok": ok,
        "status": status_label,
        "message": message,
        "duration_ms": duration_ms,
        "tested_at": conn.last_tested_at,
    }
