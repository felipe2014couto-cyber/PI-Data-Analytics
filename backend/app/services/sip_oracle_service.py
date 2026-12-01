"""Bounded, read-only access to the SIP Oracle database."""
from __future__ import annotations

from datetime import date, datetime, timedelta, timezone
from decimal import Decimal
import re
import threading
import time
from typing import Any
from zoneinfo import ZoneInfo

import sqlglot
from sqlglot import exp

from app.core.config import Settings, settings
from app.core.exceptions import AppError, ValidationError
from app.services.cache import LruCache


class SipUnavailableError(AppError):
    status_code = 503
    code = "SIP_UNAVAILABLE"


TABLE_MAX_ROWS = 5000
TABLE_DEFAULT_ROWS = 500
TABLE_TIMEOUT_SECONDS = 30
TABLE_CACHE_TTL_SECONDS = 45.0

_UNSAFE_NODES = (exp.DML, exp.DDL, exp.Lock, exp.Into, exp.Command, exp.Transaction, exp.Dot)
# sqlglot represents some built-in Oracle read functions as Anonymous. Permit
# only known unqualified functions; package/user-defined calls stay blocked.
_SAFE_ORACLE_FUNCTIONS = frozenset({
    "ADD_MONTHS", "INSTR", "LAST_DAY", "LISTAGG", "LPAD", "LTRIM",
    "MONTHS_BETWEEN", "NUMTODSINTERVAL", "NVL2", "REGEXP_REPLACE", "REGEXP_SUBSTR",
    "REPLACE", "RPAD", "RTRIM", "SUBSTR", "TO_TIMESTAMP",
    "TO_TIMESTAMP_TZ", "TRUNC",
})
_ORACLE_QUERY_ERROR_RE = re.compile(r"\bORA-(?:009\d\d|014\d\d|017\d\d|018\d\d|022\d\d|065\d\d)\b", re.IGNORECASE)
_ORACLE_TIMEOUT_TOKENS = ("DPI-1067", "DPY-4024", "ORA-01013", "TIMED OUT", "TIMEOUT")

_table_cache_lock = threading.Lock()
_table_rows_cache: LruCache[tuple[Any, ...], dict[str, Any]] = LruCache(
    max_size=64,
    default_ttl_seconds=TABLE_CACHE_TTL_SECONDS,
)


def get_cached_table_rows(cache_key: tuple[Any, ...]) -> dict[str, Any] | None:
    with _table_cache_lock:
        return _table_rows_cache.get(cache_key)


def set_cached_table_rows(cache_key: tuple[Any, ...], payload: dict[str, Any]) -> None:
    with _table_cache_lock:
        _table_rows_cache.set(cache_key, payload, ttl_seconds=TABLE_CACHE_TTL_SECONDS)


def invalidate_table_cache(tag_id: int) -> int:
    with _table_cache_lock:
        return _table_rows_cache.remove_where(lambda key: len(key) > 0 and key[0] == tag_id)


def clear_table_cache() -> None:
    with _table_cache_lock:
        _table_rows_cache.clear()


def _dedupe_columns(raw_names: list[str]) -> list[str]:
    counts: dict[str, int] = {}
    result: list[str] = []
    for index, raw in enumerate(raw_names):
        base = (raw or f"COL_{index + 1}").strip() or f"COL_{index + 1}"
        seen = counts.get(base, 0) + 1
        counts[base] = seen
        result.append(base if seen == 1 else f"{base}_{seen}")
    return result


def _serialize_cell(value: Any, local_timezone: ZoneInfo) -> Any:
    if value is None:
        return None
    if isinstance(value, bool):
        return value
    if isinstance(value, Decimal):
        if not value.is_finite():
            return str(value)
        integer_part = int(value)
        return integer_part if value == integer_part else float(value)
    if isinstance(value, datetime):
        localized = value.replace(tzinfo=local_timezone) if value.tzinfo is None else value
        return localized.isoformat()
    if isinstance(value, date):
        return value.isoformat()
    if isinstance(value, (bytes, bytearray)):
        return bytes(value).decode("utf-8", errors="replace")[:2000]
    if hasattr(value, "read"):
        try:
            return str(value.read())[:2000]
        except Exception:
            return "[LOB]"
    if isinstance(value, (int, float, str)):
        return value
    return str(value)


def _format_oracle_error(exc: Exception) -> str:
    raw = str(exc or "").strip()
    upper = raw.upper()
    if any(token in upper for token in _ORACLE_TIMEOUT_TOKENS):
        return (
            f"A consulta excedeu o tempo limite de {TABLE_TIMEOUT_SECONDS} segundos no banco SIP. "
            "Tente adicionar filtros ou reduzir o limite de linhas."
        )
    first_line = raw.splitlines()[0].strip() if raw else exc.__class__.__name__
    sanitized = re.sub(r"://[^\s]+", "://***", first_line)
    if len(sanitized) > 400:
        sanitized = sanitized[:397] + "..."
    return sanitized or "Falha ao executar consulta no banco SIP."


def _is_oracle_query_error(exc: Exception) -> bool:
    return bool(_ORACLE_QUERY_ERROR_RE.search(str(exc or "")))


def uses_period_binds(sql: str) -> bool:
    """Return True when the SELECT statement references :sip_start or :sip_end."""
    if not sql:
        return False
    try:
        tree = sqlglot.parse_one(sql, read="oracle")
        return any(
            isinstance(node, exp.Placeholder) and str(node.this).lower() in {"sip_start", "sip_end"}
            for node in tree.walk()
        )
    except sqlglot.errors.SqlglotError:
        return bool(re.search(r":\s*sip_(?:start|end)\b", sql, re.IGNORECASE))


def validated_select(sql: str) -> str:
    """Return parser-generated Oracle SELECT, rejecting other statements and calls."""
    if not sql or len(sql) > 20000:
        raise ValidationError("Informe um SELECT com no máximo 20.000 caracteres.")
    try:
        statements = [item for item in sqlglot.parse(sql, read="oracle") if item is not None]
    except sqlglot.errors.SqlglotError as exc:
        detail = str(exc).splitlines()[0].strip()[:240]
        raise ValidationError(f"SQL inválido: {detail}" if detail else "SQL SIP inválido.") from exc
    if len(statements) != 1 or not isinstance(statements[0], (exp.Select, exp.Union)):
        raise ValidationError(
            "A consulta deve conter apenas um comando SELECT de leitura "
            "(comandos de escrita ou múltiplos comandos são bloqueados)."
        )
    tree = statements[0]
    if any(isinstance(node, _UNSAFE_NODES) for node in tree.walk()):
        raise ValidationError("A consulta SIP permite somente leitura, sem funções externas ou bloqueios.")
    for node in tree.walk():
        if isinstance(node, exp.Anonymous) and node.name.upper() not in _SAFE_ORACLE_FUNCTIONS:
            raise ValidationError(f"Função SQL não permitida na consulta SIP: {node.name}.")
    if any(isinstance(node, exp.Placeholder) and str(node.this).lower() not in {"sip_start", "sip_end"} for node in tree.walk()):
        raise ValidationError("Use apenas os parâmetros :sip_start e :sip_end para períodos SIP.")
    for node in tree.walk():
        if isinstance(node, exp.Identifier) and "@" in node.name:
            raise ValidationError("Links de banco Oracle não são permitidos.")
        if isinstance(node, exp.Column) and (
            node.name.upper() in {"NEXTVAL", "CURRVAL"} or node.table.upper() == "SYS"
        ):
            raise ValidationError("A consulta SIP usa um recurso não permitido.")
        if isinstance(node, exp.Table) and node.db.upper() == "SYS":
            raise ValidationError("A consulta SIP usa um recurso não permitido.")
    return tree.sql(dialect="oracle")


def period_sql(sql: str) -> str:
    """Replace a fixed SYSDATE lower bound with the selected period start."""
    tree = sqlglot.parse_one(validated_select(sql), read="oracle")
    for node in tree.walk():
        if isinstance(node, (exp.GTE, exp.GT)) and isinstance(node.expression, exp.Sub):
            offset = node.expression.expression
            if isinstance(node.expression.this, exp.CurrentTimestamp) and isinstance(offset, exp.Literal) and not offset.is_string:
                # Keep the original N-day lookback relative to the selected
                # period; the output TS may follow the process start.
                node.set("expression", sqlglot.parse_one(
                    f":sip_start - NUMTODSINTERVAL({offset.sql(dialect='oracle')}, 'DAY')", read="oracle"))
        elif isinstance(node, (exp.GTE, exp.GT)) and isinstance(node.expression, exp.CurrentTimestamp):
            node.set("expression", exp.Placeholder(this="sip_start"))
    return validated_select(tree.sql(dialect="oracle"))


class SipOracleService:
    def __init__(self, config: Settings = settings, connection_factory=None) -> None:
        self.config = config
        self.connection_factory = connection_factory

    def _connect(self, timeout_seconds: int | None = None):
        if not self.config.is_sip_configured():
            raise SipUnavailableError("Configure SIP_ORACLE_USERNAME e SIP_ORACLE_PASSWORD no backend.")
        if self.connection_factory is not None:
            connection = self.connection_factory()
        else:
            import oracledb
            if self.config.sip_oracle_thick_mode:
                try:
                    oracledb.init_oracle_client()
                except oracledb.Error as exc:
                    raise SipUnavailableError("Oracle Client não está disponível para o modo Thick.") from exc
            dsn = oracledb.makedsn(
                self.config.sip_oracle_host,
                self.config.sip_oracle_port,
                service_name=self.config.sip_oracle_service_name,
            )
            try:
                connection = oracledb.connect(
                    user=self.config.sip_oracle_username,
                    password=self.config.sip_oracle_password.get_secret_value(),
                    dsn=dsn,
                    tcp_connect_timeout=5,
                )
            except oracledb.Error as exc:
                raise SipUnavailableError("Não foi possível conectar ao SIP.") from exc
        connection.autocommit = False
        effective_timeout = (
            min(timeout_seconds, TABLE_TIMEOUT_SECONDS)
            if timeout_seconds is not None
            else self.config.sip_oracle_timeout_seconds
        )
        connection.call_timeout = max(1, effective_timeout) * 1000
        return connection

    def _period_binds(self, safe_sql: str, start_local: datetime, end_local: datetime) -> dict[str, Any]:
        binds: dict[str, Any] = {}
        lower_sql = safe_sql.lower()
        if ":sip_start" in lower_sql:
            binds["sip_start"] = start_local
        if ":sip_end" in lower_sql:
            binds["sip_end"] = end_local
        return binds

    def _inspect_cursor_columns(self, cursor, safe_sql: str, probe_binds: dict[str, Any]) -> list[str]:
        cursor.execute(f"SELECT * FROM ({safe_sql}) WHERE 1 = 0", probe_binds)
        return [item[0] for item in (cursor.description or [])]

    def inspect_columns(self, sql: str) -> list[str]:
        safe_sql = validated_select(sql)
        connection = self._connect()
        try:
            with connection.cursor() as cursor:
                cursor.execute("SET TRANSACTION READ ONLY")
                now_local = datetime.now()
                probe_binds = self._period_binds(safe_sql, now_local - timedelta(hours=24), now_local)
                return self._inspect_cursor_columns(cursor, safe_sql, probe_binds)
        except SipUnavailableError:
            raise
        except Exception as exc:
            raise ValidationError("Não foi possível consultar as colunas no SIP.") from exc
        finally:
            connection.rollback()
            connection.close()

    def inspect_table_columns(self, sql: str) -> list[str]:
        """Inspect Oracle query metadata in read-only mode (WHERE 1 = 0) and dedupe columns."""
        safe_sql = validated_select(sql)
        local_timezone = ZoneInfo(self.config.sip_oracle_timezone)
        now_local = datetime.now(local_timezone).replace(tzinfo=None)
        probe_binds = self._period_binds(safe_sql, now_local - timedelta(hours=24), now_local)
        connection = self._connect(timeout_seconds=TABLE_TIMEOUT_SECONDS)
        try:
            with connection.cursor() as cursor:
                cursor.execute("SET TRANSACTION READ ONLY")
                raw_columns = self._inspect_cursor_columns(cursor, safe_sql, probe_binds)
                return _dedupe_columns(raw_columns)
        except (ValidationError, SipUnavailableError):
            raise
        except Exception as exc:
            message = _format_oracle_error(exc)
            if _is_oracle_query_error(exc):
                raise ValidationError(message) from exc
            raise SipUnavailableError(message) from exc
        finally:
            connection.rollback()
            connection.close()

    def validate_table_sql(
        self,
        sql: str,
        date_column: str | None = None,
        preview_limit: int = 5,
    ) -> dict[str, Any]:
        """Validate read-only SQL syntax, Oracle metadata, optional date column, and return a small preview."""
        started = time.perf_counter()
        has_binds = uses_period_binds(sql)
        safe_limit = min(max(int(preview_limit), 1), 20)
        try:
            safe_sql = validated_select(sql)
            has_binds = uses_period_binds(safe_sql)
        except ValidationError as exc:
            return {
                "valid": False,
                "read_only_enforced": True,
                "normalized_sql": None,
                "columns": [],
                "preview_rows": [],
                "row_count_preview": 0,
                "uses_period_binds": has_binds,
                "duration_ms": int((time.perf_counter() - started) * 1000),
                "error": str(exc),
            }

        local_timezone = ZoneInfo(self.config.sip_oracle_timezone)
        now_local = datetime.now(local_timezone).replace(tzinfo=None)
        probe_binds = self._period_binds(safe_sql, now_local - timedelta(hours=24), now_local)

        connection = None
        try:
            connection = self._connect(timeout_seconds=TABLE_TIMEOUT_SECONDS)
            with connection.cursor() as cursor:
                cursor.execute("SET TRANSACTION READ ONLY")
                raw_columns = self._inspect_cursor_columns(cursor, safe_sql, probe_binds)
                columns = _dedupe_columns(raw_columns)
                if not columns:
                    raise ValidationError("A consulta SQL não retornou colunas.")
                if date_column and date_column.strip():
                    available = {col.upper() for col in raw_columns}
                    if date_column.strip().upper() not in available:
                        raise ValidationError(
                            f"A coluna de data '{date_column.strip()}' não existe no resultado do SQL."
                        )
                preview_binds = {**probe_binds, "sip_preview_limit": safe_limit}
                cursor.execute(f"SELECT * FROM ({safe_sql}) WHERE ROWNUM <= :sip_preview_limit", preview_binds)
                raw_rows = cursor.fetchall()
                preview_rows = [
                    {
                        columns[idx]: _serialize_cell(row[idx], local_timezone)
                        for idx in range(min(len(columns), len(row)))
                    }
                    for row in raw_rows[:safe_limit]
                ]
            return {
                "valid": True,
                "read_only_enforced": True,
                "normalized_sql": safe_sql,
                "columns": columns,
                "preview_rows": preview_rows,
                "row_count_preview": len(preview_rows),
                "uses_period_binds": has_binds,
                "duration_ms": int((time.perf_counter() - started) * 1000),
                "error": None,
            }
        except (ValidationError, SipUnavailableError) as exc:
            return {
                "valid": False,
                "read_only_enforced": True,
                "normalized_sql": safe_sql,
                "columns": [],
                "preview_rows": [],
                "row_count_preview": 0,
                "uses_period_binds": has_binds,
                "duration_ms": int((time.perf_counter() - started) * 1000),
                "error": str(exc),
            }
        except Exception as exc:
            return {
                "valid": False,
                "read_only_enforced": True,
                "normalized_sql": safe_sql,
                "columns": [],
                "preview_rows": [],
                "row_count_preview": 0,
                "uses_period_binds": has_binds,
                "duration_ms": int((time.perf_counter() - started) * 1000),
                "error": _format_oracle_error(exc),
            }
        finally:
            if connection is not None:
                try:
                    connection.rollback()
                finally:
                    connection.close()

    def fetch_table_rows(
        self,
        sql: str,
        *,
        row_limit: int = TABLE_DEFAULT_ROWS,
        date_column: str | None = None,
        start_time: datetime | None = None,
        end_time: datetime | None = None,
    ) -> dict[str, Any]:
        """Execute a bounded, read-only multi-column SELECT directly against Oracle."""
        started = time.perf_counter()
        safe_sql = validated_select(sql)
        effective_limit = min(max(int(row_limit), 1), TABLE_MAX_ROWS)
        if start_time is not None and end_time is not None and start_time >= end_time:
            raise ValidationError("A data inicial do filtro deve ser anterior à data final.")

        local_timezone = ZoneInfo(self.config.sip_oracle_timezone)
        now_local = datetime.now(local_timezone).replace(tzinfo=None)
        to_local = lambda dt: dt.astimezone(local_timezone).replace(tzinfo=None) if dt.tzinfo else dt
        start_local = to_local(start_time) if start_time is not None else None
        end_local = to_local(end_time) if end_time is not None else None

        binds = self._period_binds(
            safe_sql,
            start_local if start_local is not None else (now_local - timedelta(hours=24)),
            end_local if end_local is not None else now_local,
        )

        connection = self._connect(timeout_seconds=TABLE_TIMEOUT_SECONDS)
        try:
            with connection.cursor() as cursor:
                cursor.execute("SET TRANSACTION READ ONLY")
                raw_columns = self._inspect_cursor_columns(cursor, safe_sql, dict(binds))
                columns = _dedupe_columns(raw_columns)
                if not columns:
                    raise ValidationError("A consulta SQL não retornou colunas.")

                where_parts: list[str] = []
                if date_column and date_column.strip() and (start_local is not None or end_local is not None):
                    available = {col.upper(): col for col in raw_columns}
                    matched_date = available.get(date_column.strip().upper())
                    if matched_date is None:
                        raise ValidationError(
                            f"A coluna de data '{date_column.strip()}' não existe no resultado do SQL."
                        )
                    quoted_date = '"' + matched_date.replace('"', '""') + '"'
                    if start_local is not None:
                        where_parts.append(f"src.{quoted_date} >= :sip_filter_start")
                        binds["sip_filter_start"] = start_local
                    if end_local is not None:
                        where_parts.append(f"src.{quoted_date} <= :sip_filter_end")
                        binds["sip_filter_end"] = end_local

                if where_parts:
                    filtered_sql = f"SELECT src.* FROM ({safe_sql}) src WHERE {' AND '.join(where_parts)}"
                    query = f"SELECT * FROM ({filtered_sql}) WHERE ROWNUM <= :sip_row_limit"
                else:
                    query = f"SELECT * FROM ({safe_sql}) WHERE ROWNUM <= :sip_row_limit"
                binds["sip_row_limit"] = effective_limit + 1

                cursor.execute(query, binds)
                raw_rows = cursor.fetchall()
                truncated = len(raw_rows) > effective_limit
                rows = [
                    {
                        columns[idx]: _serialize_cell(row[idx], local_timezone)
                        for idx in range(min(len(columns), len(row)))
                    }
                    for row in raw_rows[:effective_limit]
                ]
                return {
                    "columns": columns,
                    "rows": rows,
                    "row_count": len(rows),
                    "truncated": truncated,
                    "limit": effective_limit,
                    "duration_ms": int((time.perf_counter() - started) * 1000),
                }
        except (ValidationError, SipUnavailableError):
            raise
        except Exception as exc:
            message = _format_oracle_error(exc)
            if _is_oracle_query_error(exc):
                raise ValidationError(message) from exc
            raise SipUnavailableError(message) from exc
        finally:
            connection.rollback()
            connection.close()

    def fetch_value(self, sql: str, value_column: str):
        safe_sql = validated_select(sql)
        if any(isinstance(node, exp.Placeholder) for node in sqlglot.parse_one(safe_sql, read="oracle").walk()):
            raise ValidationError("Tag de Banco não usa parâmetros de período.")
        connection = self._connect()
        try:
            with connection.cursor() as cursor:
                cursor.execute("SET TRANSACTION READ ONLY")
                cursor.execute(f"SELECT * FROM ({safe_sql}) WHERE 1 = 0")
                available = {item[0].upper(): item[0] for item in cursor.description}
                column = available.get(value_column.upper())
                if column is None:
                    raise ValidationError("Selecione uma coluna Value retornada pelo SQL.")
                quoted = '"' + column.replace('"', '""') + '"'
                cursor.execute(f"SELECT src.{quoted} FROM ({safe_sql}) src WHERE ROWNUM <= 2")
                rows = cursor.fetchall()
                if len(rows) > 1:
                    raise ValidationError("A Tag de Banco deve retornar um único valor.")
                value = rows[0][0] if rows else None
                return float(value) if isinstance(value, Decimal) else value
        except (ValidationError, SipUnavailableError):
            raise
        except Exception as exc:
            raise SipUnavailableError("Falha na leitura da Tag de Banco SIP.") from exc
        finally:
            connection.rollback()
            connection.close()

    def fetch_rows(
        self,
        sql: str,
        timestamp_column: str,
        value_column: str,
        start_time: datetime,
        end_time: datetime,
    ) -> tuple[list[tuple[datetime, float | int | str | bool | None]], bool]:
        safe_sql = validated_select(sql)
        if start_time >= end_time:
            raise ValidationError("O início deve ser anterior ao fim.")
        local_timezone = ZoneInfo(self.config.sip_oracle_timezone)
        start_local = start_time.astimezone(local_timezone).replace(tzinfo=None)
        end_local = end_time.astimezone(local_timezone).replace(tzinfo=None)
        connection = self._connect()
        try:
            with connection.cursor() as cursor:
                cursor.execute("SET TRANSACTION READ ONLY")
                probe_binds = {name: value for name, value in (("sip_start", start_local), ("sip_end", end_local)) if f":{name}" in safe_sql.lower()}
                cursor.execute(f"SELECT * FROM ({safe_sql}) WHERE 1 = 0", probe_binds)
                available = {item[0].upper(): item[0] for item in cursor.description}
                timestamp_name = available.get(timestamp_column.upper())
                value_name = available.get(value_column.upper())
                if not timestamp_name or not value_name or timestamp_name == value_name:
                    raise ValidationError("Selecione colunas distintas de Timestamp e Value retornadas pelo SQL.")
                quote = lambda name: '"' + name.replace('"', '""') + '"'
                ts_col = quote(timestamp_name)
                val_col = quote(value_name)
                query = (
                    f"SELECT sip_ts, sip_value FROM ("
                    f"SELECT src.{ts_col} AS sip_ts, src.{val_col} AS sip_value "
                    f"FROM ({safe_sql}) src "
                    f"WHERE src.{ts_col} >= :sip_start AND src.{ts_col} < :sip_end "
                    f"ORDER BY src.{ts_col}) WHERE ROWNUM <= :sip_limit"
                )
                cursor.execute(query, {
                    "sip_start": start_local,
                    "sip_end": end_local,
                    "sip_limit": self.config.sip_oracle_max_rows + 1,
                })
                raw_rows = cursor.fetchall()
                truncated = len(raw_rows) > self.config.sip_oracle_max_rows
                rows = []
                for ts, value in raw_rows[:self.config.sip_oracle_max_rows]:
                    if not isinstance(ts, datetime):
                        raise ValidationError("A coluna Timestamp deve ser Oracle DATE ou TIMESTAMP.")
                    timestamp = ts.replace(tzinfo=local_timezone) if ts.tzinfo is None else ts
                    if isinstance(value, Decimal):
                        value = float(value)
                    elif value is not None and not isinstance(value, (float, int, str, bool)):
                        raise ValidationError("A coluna Value deve conter número ou texto.")
                    rows.append((timestamp.astimezone(timezone.utc), value))
                return rows, truncated
        except (ValidationError, SipUnavailableError):
            raise
        except Exception as exc:
            raise SipUnavailableError("Falha na leitura do SIP; confirme SQL, acesso e período.") from exc
        finally:
            connection.rollback()
            connection.close()
