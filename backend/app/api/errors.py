"""Centralized error handlers."""
import logging
import traceback

from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from starlette.exceptions import HTTPException as StarletteHTTPException

from app.core.error_codes import (
    INTERNAL_ERROR,
    NOT_FOUND,
    VALIDATION_ERROR,
)
from app.core.exceptions import AppError
from app.database.session import is_readonly_db_error
from app.schemas.common import ErrorBody, ErrorResponse
from app.services.admin_ops_service import record_system_error

logger = logging.getLogger("pi_analytics_data.errors")


def _infer_error_source(code: str | None) -> str:
    upper = (code or "").upper()
    if upper.startswith("SIP_"):
        return "sip_oracle"
    if upper.startswith("PI_"):
        return "pi_web_api"
    return "api"


def _error_response(code: str, message: str, details: object, status_code: int) -> JSONResponse:
    payload = ErrorResponse(error=ErrorBody(code=code, message=message, details=details))
    return JSONResponse(status_code=status_code, content=payload.model_dump(exclude_none=False))


def register_error_handlers(app: FastAPI) -> None:
    @app.exception_handler(AppError)
    async def app_error_handler(request: Request, exc: AppError) -> JSONResponse:
        if exc.status_code >= 500:
            record_system_error(
                source=_infer_error_source(exc.code),
                severity="error",
                code=exc.code,
                message=exc.message,
                details=repr(exc.details) if exc.details is not None else None,
                request_path=request.url.path,
                request_method=request.method,
                actor_username=getattr(request.state, "username", None),
            )
        return _error_response(
            code=exc.code,
            message=exc.message,
            details=exc.details,
            status_code=exc.status_code,
        )

    @app.exception_handler(RequestValidationError)
    async def validation_error_handler(_: Request, exc: RequestValidationError) -> JSONResponse:
        return _error_response(
            code=VALIDATION_ERROR,
            message="Erro de validacao nos dados enviados.",
            details=exc.errors(),
            status_code=422,
        )

    @app.exception_handler(StarletteHTTPException)
    async def http_exception_handler(_: Request, exc: StarletteHTTPException) -> JSONResponse:
        code_map = {404: NOT_FOUND}
        code = code_map.get(exc.status_code, "HTTP_ERROR")
        message = exc.detail if isinstance(exc.detail, str) else "Erro na requisicao."
        return _error_response(
            code=code,
            message=message,
            details=None,
            status_code=exc.status_code,
        )

    @app.exception_handler(Exception)
    async def unhandled_error_handler(request: Request, exc: Exception) -> JSONResponse:
        if is_readonly_db_error(exc):
            return _error_response(
                code="DATABASE_READ_ONLY_STANDBY",
                message="Banco principal indisponivel. Sistema operando em modo somente leitura (standby).",
                details=None,
                status_code=503,
            )
        logger.exception("Unhandled exception: %s", exc)
        record_system_error(
            source="api",
            severity="critical",
            code=INTERNAL_ERROR,
            message=str(exc) or exc.__class__.__name__,
            details=traceback.format_exc(),
            request_path=request.url.path,
            request_method=request.method,
            actor_username=getattr(request.state, "username", None),
        )
        return _error_response(
            code=INTERNAL_ERROR,
            message="Erro interno do servidor.",
            details=None,
            status_code=500,
        )
