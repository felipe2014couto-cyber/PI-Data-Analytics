"""Run the durable PI workers as separate processes or one supervised group.

This script is preserved for administrative and diagnostic use. When the
backend is running with integrated workers (the default), running this
script simultaneously is safe because the advisory lock mechanism prevents
duplicate execution.
"""
from __future__ import annotations

import argparse
import asyncio
import logging
import os
import signal
import socket
from contextlib import suppress

from app.core.config import settings
from app.core.logging import configure_logging
from app.database.session import SessionLocal
from app.workers.backfill_worker import run_backfill_loop
from app.workers.deletion_worker import run_deletion_loop
from app.workers.ingestion_worker import run_ingestion_loop
from app.integrations.pi.manager import shutdown_pi_provider, startup_pi_provider


def notify_ingestion_watchdog() -> None:
    address = os.environ.get("NOTIFY_SOCKET")
    if not address or not os.environ.get("WATCHDOG_USEC"):
        return
    if address.startswith("@"):
        address = "\0" + address[1:]
    try:
        with socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM) as sock:
            sock.setblocking(False)
            sock.sendto(b"WATCHDOG=1", address)
    except OSError:
        logging.getLogger("workers.run").exception("ingestion_watchdog_notification_failed")


async def _run_background_role() -> None:
    """Run all supervised background tasks and CEP panel scheduler in a dedicated process."""
    from app.main import _cep_cleanup_loop
    from app.services.cep_query_store import get_cep_query_store
    from app.services.runtime_config_service import apply_runtime_overrides_from_db
    from app.workers.supervisor import get_supervisor

    log = logging.getLogger("workers.background")
    try:
        with SessionLocal() as db:
            apply_runtime_overrides_from_db(db)
    except Exception:
        log.warning("runtime_config_override_skipped_on_startup", exc_info=True)

    await startup_pi_provider()
    stop_event = asyncio.Event()
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGINT, signal.SIGTERM):
        with suppress(NotImplementedError):
            loop.add_signal_handler(sig, stop_event.set)

    supervisor = get_supervisor()
    cleanup_task = None
    panel_task = None
    try:
        await get_cep_query_store().recover_interrupted()
        cleanup_task = asyncio.create_task(_cep_cleanup_loop())
        await supervisor.start()
        if settings.cep_panel_scheduler_enabled:
            from app.services.cep_panel_scheduler import run_cep_panel_scheduler

            panel_task = asyncio.create_task(run_cep_panel_scheduler())
        log.info("background_worker_process_started")
        await stop_event.wait()
    finally:
        if panel_task is not None:
            panel_task.cancel()
            await asyncio.gather(panel_task, return_exceptions=True)
        await supervisor.stop()
        if cleanup_task is not None:
            cleanup_task.cancel()
            await asyncio.gather(cleanup_task, return_exceptions=True)
        await shutdown_pi_provider()
        log.info("background_worker_process_stopped")


async def main(
    worker: str,
    interval: float | None,
    once: bool = False,
    admin_only: bool = False,
    job_ids: list[int] | None = None,
) -> None:
    if worker == "background":
        await _run_background_role()
        return

    await startup_pi_provider()
    try:
        tasks = []
        if worker in {"all", "ingestion"}:
            tasks.append(run_ingestion_loop(
                interval or 10, once=once,
                on_progress=notify_ingestion_watchdog if worker == "ingestion" and not once else None,
            ))
        if worker in {"all", "backfill"}:
            backfill_options = {"once": once}
            if admin_only:
                backfill_options["admin_only"] = True
            if job_ids:
                backfill_options["job_ids"] = job_ids
            tasks.append(run_backfill_loop(**backfill_options))
        if worker in {"all", "deletion"}:
            tasks.append(run_deletion_loop(once=once))
        results = await asyncio.gather(*tasks, return_exceptions=True)
        for i, result in enumerate(results):
            if isinstance(result, Exception):
                logging.getLogger("workers.run").error(
                    "worker_task_failed index=%d error=%s", i, str(result)[:500],
                )
                if worker == "ingestion":
                    raise result
        if worker == "ingestion" and not once:
            raise RuntimeError("Continuous ingestion worker exited unexpectedly")
    finally:
        await shutdown_pi_provider()


if __name__ == "__main__":
    configure_logging()
    parser = argparse.ArgumentParser()
    parser.add_argument("--worker", choices=["all", "ingestion", "backfill", "deletion", "background"], default="all")
    parser.add_argument("--interval", type=float, default=None)
    parser.add_argument("--once", action="store_true", help="Run one cycle and exit; backfill includes all four rounds.")
    parser.add_argument("--admin-only", action="store_true", help="Backfill only queued administrative jobs; never start legacy rounds.")
    parser.add_argument(
        "--job-id",
        action="append",
        type=int,
        dest="job_ids",
        help="Resume a specific persisted backfill job by ID (repeatable).",
    )
    args = parser.parse_args()
    asyncio.run(main(args.worker, args.interval, args.once, args.admin_only, args.job_ids))
