"""Symmetric encryption and log sanitization helpers for external secrets."""
from __future__ import annotations

import base64
import hashlib
import re
from typing import Any

from cryptography.fernet import Fernet, InvalidToken

from app.core.config import settings
from app.core.exceptions import AppError

_SENSITIVE_KEY_TOKENS = ("password", "secret", "token", "key", "authorization", "credential")


class SecretEncryptionError(AppError):
    status_code = 503
    code = "SECRET_ENCRYPTION_NOT_CONFIGURED"


def _fernet() -> Fernet:
    raw = (
        settings.app_secret_encryption_key.get_secret_value()
        if settings.app_secret_encryption_key
        else (settings.auth_jwt_secret.get_secret_value() if settings.auth_jwt_secret else "")
    )
    if len(raw) < 16:
        raise SecretEncryptionError(
            "Chave de criptografia não configurada (configure AUTH_JWT_SECRET ou APP_SECRET_ENCRYPTION_KEY)."
        )
    digest = hashlib.sha256(raw.encode("utf-8")).digest()
    return Fernet(base64.urlsafe_b64encode(digest))


def has_encryption_key() -> bool:
    raw = (
        settings.app_secret_encryption_key.get_secret_value()
        if settings.app_secret_encryption_key
        else (settings.auth_jwt_secret.get_secret_value() if settings.auth_jwt_secret else "")
    )
    return len(raw) >= 16


def encrypt_secret(plaintext: str) -> str:
    """Encrypt a plaintext credential using Fernet (AES-128-CBC + HMAC-SHA256)."""
    if not isinstance(plaintext, str):
        raise ValueError("Segredo inválido.")
    return _fernet().encrypt(plaintext.encode("utf-8")).decode("ascii")


def decrypt_secret(ciphertext: str) -> str:
    """Decrypt a stored Fernet ciphertext back to plaintext."""
    try:
        return _fernet().decrypt(ciphertext.encode("ascii")).decode("utf-8")
    except InvalidToken as exc:
        raise SecretEncryptionError("Não foi possível descriptografar o segredo armazenado.") from exc


def sanitize_dict(data: Any) -> Any:
    """Recursively mask sensitive keys before storing metadata or returning audit payloads."""
    if isinstance(data, dict):
        result: dict[str, Any] = {}
        for key, value in data.items():
            lowered = str(key).casefold()
            if any(token in lowered for token in _SENSITIVE_KEY_TOKENS):
                result[key] = "[REDACTED]" if value not in (None, "") else None
            else:
                result[key] = sanitize_dict(value)
        return result
    if isinstance(data, list):
        return [sanitize_dict(item) for item in data]
    return data


def sanitize_error_text(text: str | None, max_length: int = 4000) -> str:
    """Strip credentials/URLs and truncate error text safely."""
    if not text:
        return ""
    cleaned = str(text)
    cleaned = re.sub(r"://[^/\s:@]+:[^/\s:@]+@", "://[REDACTED]@", cleaned)
    cleaned = re.sub(
        r"(password|secret|token|api_key|authorization)\s*[:=]\s*[^\s,;'\"]+",
        r"\1=[REDACTED]",
        cleaned,
        flags=re.IGNORECASE,
    )
    cleaned = re.sub(r"Bearer\s+[A-Za-z0-9._~+/-]+=*", "Bearer [REDACTED]", cleaned, flags=re.IGNORECASE)
    return cleaned[:max_length]
