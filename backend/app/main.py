"""FastAPI application entry point."""
import asyncio
from contextlib import asynccontextmanager

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from starlette.middleware.gzip import GZipMiddleware

from app.api import register_error_handlers
from app.api.router import api_router
from app.core.config import settings
from app.core.logging import configure_logging, logger
from app.database.session import SessionLocal
from app.integrations.pi.manager import shutdown_pi_provider, startup_pi_provider
from app.services.cep_query_store import get_cep_query_store
from app.services.query_registry import get_query_registry
from app.services.runtime_config_service import apply_runtime_overrides_from_db


async def _cep_cleanup_loop() -> None:
    """Periodically clean up expired CEP operations."""
    store = get_cep_query_store()
    registry = get_query_registry()
    interval = settings.pi_cep_cleanup_interval_seconds
    while True:
        await asyncio.sleep(interval)
        try:
            result = await store.cleanup_expired()
            for qid in result.timed_out:
                await registry.cancel(qid)
        except asyncio.CancelledError:
            raise
        except Exception:
            logger.exception("CEP cleanup failed")


@asynccontextmanager
async def lifespan(_: FastAPI):
    configure_logging()
    logger.info("Starting %s in %s mode", settings.app_name, settings.app_env)
    try:
        with SessionLocal() as db:
            apply_runtime_overrides_from_db(db)
    except Exception:
        logger.warning("runtime_config_override_skipped_on_startup", exc_info=True)
    await startup_pi_provider()

    # Start CEP cleanup task
    if settings.cep_recover_interrupted_on_startup:
        await get_cep_query_store().recover_interrupted()
    cleanup_task = (
        asyncio.create_task(_cep_cleanup_loop())
        if settings.cep_cleanup_loop_enabled
        else None
    )

    # Start integrated workers (ingestion + backfill) via supervisor.
    # Workers are isolated: a crash in one does not affect the API or the other.
    from app.workers.supervisor import get_supervisor
    supervisor = get_supervisor()
    try:
        await supervisor.start()
    except Exception:
        logger.exception("supervisor_start_failed (API continues without workers)")

    panel_task = None
    if settings.cep_panel_scheduler_enabled:
        from app.services.cep_panel_scheduler import run_cep_panel_scheduler

        panel_task = asyncio.create_task(run_cep_panel_scheduler())
    try:
        yield
    finally:
        if panel_task is not None:
            panel_task.cancel()
            await asyncio.gather(panel_task, return_exceptions=True)
        # Shutdown supervisor – signals stop, cancels, and awaits all workers.
        try:
            await supervisor.stop()
        except Exception:
            logger.exception("supervisor_stop_failed")

        # Shutdown cleanup task
        if cleanup_task is not None:
            cleanup_task.cancel()
            try:
                await cleanup_task
            except asyncio.CancelledError:
                pass
        await shutdown_pi_provider()
        logger.info("Shutting down %s", settings.app_name)


def create_app() -> FastAPI:
    app = FastAPI(
        title=settings.app_name,
        version="0.2.0",
        description="PI Analytics Data - Fase 2 (Integracao com PI Web API).",
        docs_url="/api/docs",
        redoc_url="/api/redoc",
        openapi_url="/api/openapi.json",
        lifespan=lifespan,
    )

    app.add_middleware(
        CORSMiddleware,
        allow_origins=settings.get_cors_origins(),
        allow_credentials=True,
        allow_methods=["*"],
        allow_headers=["*"],
    )
    app.add_middleware(GZipMiddleware, minimum_size=1024, compresslevel=1)

    app.include_router(api_router, prefix=settings.api_prefix)
    register_error_handlers(app)

    return app


app = create_app()
