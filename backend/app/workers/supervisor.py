"""Supervisor for PI ingestion and backfill workers integrated into the
FastAPI lifespan.

Features:
  * Leader election via PostgreSQL advisory locks on dedicated connections.
  * Automatic restart with bounded exponential backoff.
  * Independent failure domains: ingestion crash ≠ backfill crash ≠ API crash.
  * Graceful shutdown with stop signal propagation.
  * Configurable enable/disable via settings for tests and maintenance.
  * Duplicate prevention when an external ``run_workers.py`` is also running.
"""
from __future__ import annotations

import asyncio
import logging
import os
import socket
from contextlib import suppress
from datetime import datetime, timezone
from typing import Any, Callable, Coroutine
from uuid import uuid4

from app.core.config import settings

logger = logging.getLogger("workers.supervisor")

OWNER_ID = f"{socket.gethostname()}:{os.getpid()}:{uuid4().hex[:8]}"

# Advisory lock keys – must not collide with per-function locks in the workers.
_LEADER_LOCK_INGESTION = 2147483601
_LEADER_LOCK_BACKFILL = 2147483602
_LEADER_LOCK_COLUMNSTORE_MAINTENANCE = 2147483603
_LEADER_LOCK_NORM_LIMIT_RELOAD = 2147483605


class _WorkerStatus:
    """Observable status for one supervised worker."""

    __slots__ = (
        "name", "alive", "leader", "leader_id",
        "last_cycle_started", "last_cycle_completed",
        "last_success", "last_error", "restarts",
        "consecutive_failures", "events_written",
        "delay_minutes", "tags_processed", "tags_in_backoff",
        "timeouts", "pages", "splits",
    )

    def __init__(self, name: str) -> None:
        self.name = name
        self.alive = False
        self.leader = False
        self.leader_id: str | None = None
        self.last_cycle_started: datetime | None = None
        self.last_cycle_completed: datetime | None = None
        self.last_success: datetime | None = None
        self.last_error: str | None = None
        self.restarts = 0
        self.consecutive_failures = 0
        self.events_written = 0
        self.delay_minutes: float | None = None
        self.tags_processed = 0
        self.tags_in_backoff = 0
        self.timeouts = 0
        self.pages = 0
        self.splits = 0

    def to_dict(self) -> dict[str, Any]:
        return {
            "name": self.name,
            "alive": self.alive,
            "leader": self.leader,
            "leader_id": self.leader_id,
            "last_cycle_started": self.last_cycle_started.isoformat() if self.last_cycle_started else None,
            "last_cycle_completed": self.last_cycle_completed.isoformat() if self.last_cycle_completed else None,
            "last_success": self.last_success.isoformat() if self.last_success else None,
            "last_error": self.last_error,
            "restarts": self.restarts,
            "consecutive_failures": self.consecutive_failures,
            "events_written": self.events_written,
            "delay_minutes": self.delay_minutes,
            "tags_processed": self.tags_processed,
            "tags_in_backoff": self.tags_in_backoff,
            "timeouts": self.timeouts,
            "pages": self.pages,
            "splits": self.splits,
        }


# Module-level observable state for health endpoints.
ingestion_status = _WorkerStatus("ingestion")
backfill_status = _WorkerStatus("backfill")


class _AdvisoryLock:
    """Holds a PostgreSQL session-level advisory lock on a dedicated raw
    connection that stays open for the lifetime of leadership.

    On SQLite (tests) this is always considered acquired.
    """

    def __init__(self, lock_key: int, name: str) -> None:
        self._lock_key = lock_key
        self._name = name
        self._conn: Any = None
        self._acquired = False

    @property
    def acquired(self) -> bool:
        return self._acquired

    def try_acquire(self) -> bool:
        """Try to acquire the advisory lock.  Non-blocking."""
        if self._acquired:
            if self._conn is None or self.check_alive():
                return True
            self.release()

        try:
            from app.database.session import engine

            if engine.dialect.name != "postgresql":
                self._acquired = True
                return True

            # Reserve a connection from the pool for this session lock.
            raw = engine.raw_connection()
            try:
                cursor = raw.cursor()
                cursor.execute("SELECT pg_try_advisory_lock(%s)", (self._lock_key,))
                result = cursor.fetchone()
                if result and result[0]:
                    # Commit the transaction before publishing ownership.
                    # The session lock remains held after this commit.
                    raw.commit()
                    self._conn = raw
                    self._acquired = True
                    logger.info(
                        "leader_acquired lock=%s name=%s owner=%s",
                        self._lock_key, self._name, OWNER_ID,
                    )
                    return True
                else:
                    raw.close()
                    return False
            except Exception:
                # The server may have granted the lock before commit failed.
                try:
                    raw.invalidate()
                finally:
                    raw.close()
                raise
        except Exception:
            logger.debug("advisory_lock_acquire_failed key=%d", self._lock_key, exc_info=True)
            return False

    def check_alive(self) -> bool:
        """Verify that the dedicated connection holding the lock is still valid and holds the lock."""
        if not self._acquired:
            return False
        conn = self._conn
        if conn is None:
            return True  # Non-PostgreSQL (e.g. SQLite tests)
        try:
            cursor = conn.cursor()
            cursor.execute(
                "SELECT count(*) FROM pg_locks WHERE locktype = 'advisory' AND objid = %s AND pid = pg_backend_pid() AND granted = true",
                (self._lock_key,),
            )
            row = cursor.fetchone()
            conn.commit()
            if not row or row[0] < 1:
                logger.warning("advisory_lock_not_held lock=%s name=%s", self._lock_key, self._name)
                return False
            return True
        except Exception:
            try:
                conn.rollback()
            except Exception:
                pass
            logger.warning("advisory_lock_connection_lost lock=%s name=%s", self._lock_key, self._name)
            return False

    def get_backend_pid(self) -> int | None:
        """Get the backend PID of the lock connection, if PostgreSQL."""
        if self._conn is None:
            return None
        try:
            cursor = self._conn.cursor()
            cursor.execute("SELECT pg_backend_pid()")
            row = cursor.fetchone()
            self._conn.commit()
            return row[0] if row else None
        except Exception:
            return None

    def release(self) -> None:
        """Release the advisory lock and close the dedicated connection."""
        if not self._acquired:
            return
        conn = self._conn
        self._conn = None
        self._acquired = False
        if conn is not None:
            try:
                cursor = conn.cursor()
                cursor.execute("SELECT pg_advisory_unlock(%s)", (self._lock_key,))
                conn.commit()
            except Exception:
                logger.debug("advisory_lock_release_failed key=%d", self._lock_key, exc_info=True)
                if hasattr(conn, "invalidate"):
                    try:
                        conn.invalidate()
                    except Exception:
                        pass
            finally:
                try:
                    conn.close()
                except Exception:
                    pass
        logger.info(
            "leader_released lock=%s name=%s owner=%s",
            self._lock_key, self._name, OWNER_ID,
        )


async def _acquire_leader(
    lock: _AdvisoryLock,
    stop_event: asyncio.Event,
    *,
    poll_interval: float = 5.0,
) -> bool:
    """Block until the advisory lock is acquired or stop is signaled."""
    while not stop_event.is_set():
        # SQLite's lock path is an immediate in-process no-op.  Keeping it out
        # of the default executor avoids leaving an uncancellable executor job
        # behind during shutdown (notably under ``asyncio.run`` in tests).
        from app.database.session import engine

        if engine.dialect.name == "postgresql":
            acquired = await asyncio.get_running_loop().run_in_executor(None, lock.try_acquire)
        else:
            acquired = lock.try_acquire()
        if acquired:
            return True
        try:
            await asyncio.wait_for(stop_event.wait(), timeout=poll_interval)
            return False  # stop signaled
        except asyncio.TimeoutError:
            pass
    return False


async def _run_supervised(
    name: str,
    coro_factory: Callable[[], Coroutine],
    stop_event: asyncio.Event,
    status: _WorkerStatus,
    *,
    max_backoff: float = 60.0,
    initial_backoff: float = 1.0,
    lock: _AdvisoryLock | None = None,
    lock_check_interval: float = 1.0,
    lock_check_timeout: float = 2.0,
    lock_check_grace: float = 15.0,
    leader_poll_interval: float = 5.0,
) -> None:
    """Run *coro_factory()* under supervised leadership.

    If *lock* is provided:
      1. Acquires leadership via advisory lock before starting the worker.
      2. Continuously verifies connection liveness with bounded timeout.
      3. If the probe confirms loss or exceeds its deadline, leadership is
         marked lost, the worker task is cancelled and awaited, and local
         resources released before a new election can occur.
    """
    backoff = initial_backoff
    status.alive = True
    status.leader_id = OWNER_ID

    try:
        while not stop_event.is_set():
            if lock is not None:
                status.leader = False
                acquired = await _acquire_leader(lock, stop_event, poll_interval=leader_poll_interval)
                if not acquired or stop_event.is_set():
                    break
                status.leader = True
                logger.info(
                    "supervisor_started worker=%s owner=%s (leader)",
                    name, OWNER_ID,
                )
            else:
                status.leader = True
                logger.info("supervisor_started worker=%s owner=%s", name, OWNER_ID)

            leadership_lost = asyncio.Event()

            async def _monitor_lock() -> None:
                try:
                    while not stop_event.is_set() and not leadership_lost.is_set():
                        await asyncio.sleep(lock_check_interval)
                        if stop_event.is_set() or leadership_lost.is_set():
                            break
                        try:
                            probe = asyncio.get_running_loop().run_in_executor(None, lock.check_alive)
                            try:
                                alive = await asyncio.wait_for(asyncio.shield(probe), timeout=lock_check_timeout)
                            except TimeoutError:
                                # A delayed check says nothing about lock ownership.
                                # Keep waiting for the same probe within a hard deadline.
                                logger.warning("leadership_check_delayed worker=%s", name)
                                alive = await asyncio.wait_for(probe, timeout=lock_check_grace)
                        except Exception:
                            alive = False
                        if not alive:
                            logger.error(
                                "leadership_lost worker=%s lock=%s owner=%s",
                                name, lock._lock_key, OWNER_ID,
                            )
                            leadership_lost.set()
                            break
                except asyncio.CancelledError:
                    pass

            monitor_task = None
            if lock is not None and lock._conn is not None:
                monitor_task = asyncio.create_task(_monitor_lock())

            try:
                while not stop_event.is_set() and not leadership_lost.is_set():
                    status.last_cycle_started = datetime.now(timezone.utc)
                    task = asyncio.create_task(coro_factory())

                    stop_wait = asyncio.create_task(stop_event.wait())
                    lost_wait = asyncio.create_task(leadership_lost.wait())

                    children = (task, stop_wait, lost_wait)
                    try:
                        await asyncio.wait(children, return_when=asyncio.FIRST_COMPLETED)
                    finally:
                        # The supervisor itself can be cancelled during shutdown.
                        # Let the worker return its leases before releasing leadership.
                        for child in children:
                            if not child.done():
                                child.cancel()
                        await asyncio.gather(*children, return_exceptions=True)

                    if leadership_lost.is_set():
                        status.leader = False
                        logger.warning("worker_cancelled_due_to_lost_leadership worker=%s", name)
                        break  # Exit inner execution loop to release lock and backoff

                    if stop_event.is_set():
                        break

                    # Task finished (clean or crash)
                    try:
                        task.result()
                        backoff = initial_backoff
                        status.consecutive_failures = 0
                        status.last_success = datetime.now(timezone.utc)
                        status.last_cycle_completed = datetime.now(timezone.utc)
                        logger.info("supervisor_worker_exited worker=%s (clean)", name)
                    except asyncio.CancelledError:
                        break
                    except Exception as exc:
                        status.consecutive_failures += 1
                        status.last_error = str(exc)[:500]
                        status.restarts += 1
                        logger.exception(
                            "supervisor_worker_crashed worker=%s restarts=%d backoff=%.1fs",
                            name, status.restarts, backoff,
                        )
                        try:
                            await asyncio.wait_for(stop_event.wait(), timeout=backoff)
                            break
                        except asyncio.TimeoutError:
                            pass
                        backoff = min(backoff * 2, max_backoff)
            finally:
                if monitor_task is not None:
                    monitor_task.cancel()
                    with suppress(asyncio.CancelledError):
                        await monitor_task
                if lock is not None:
                    try:
                        from app.database.session import engine

                        if engine.dialect.name == "postgresql":
                            await asyncio.get_running_loop().run_in_executor(None, lock.release)
                        else:
                            lock.release()
                    except Exception:
                        logger.debug("leader_release_failed worker=%s", name, exc_info=True)
                status.leader = False

            if stop_event.is_set():
                break

            # Brief pause before attempting election again after lost leadership
            try:
                await asyncio.wait_for(stop_event.wait(), timeout=1.0)
                break
            except asyncio.TimeoutError:
                pass
    finally:
        status.alive = False
        status.leader = False
        logger.info("supervisor_stopped worker=%s", name)


class WorkerSupervisor:
    """Manages the lifecycle of ingestion and backfill workers."""

    def __init__(self) -> None:
        self._stop: asyncio.Event | None = None
        self._tasks: list[asyncio.Task] = []
        self._locks: list[_AdvisoryLock] = []

    async def start(self) -> None:
        """Start supervised workers based on settings."""
        if not getattr(settings, "workers_enabled", True):
            logger.info("supervisor_workers_disabled (settings.workers_enabled=False)")
            return

        from app.workers.ingestion_worker import run_ingestion_loop
        from app.workers.backfill_worker import run_backfill_loop, run_immediate_backfill_loop

        self._stop = asyncio.Event()

        if getattr(settings, "worker_ingestion_enabled", True):
            lock = _AdvisoryLock(_LEADER_LOCK_INGESTION, "ingestion")
            self._locks.append(lock)
            t = asyncio.create_task(
                _run_supervised(
                    "ingestion",
                    lambda: run_ingestion_loop(
                        settings.ingestion_cycle_seconds,
                        stop_event=self._stop,
                    ),
                    self._stop,
                    ingestion_status,
                    lock=lock,
                ),
            )
            self._tasks.append(t)
            logger.info("supervisor_ingestion_scheduled")

        if getattr(settings, "worker_backfill_enabled", True):
            lock = _AdvisoryLock(_LEADER_LOCK_BACKFILL, "backfill")
            self._locks.append(lock)
            t = asyncio.create_task(
                _run_supervised(
                    "backfill",
                    lambda: run_backfill_loop(
                        stop_event=self._stop,
                        admin_only=not getattr(settings, "backfill_auto_rounds_enabled", False),
                    ),
                    self._stop,
                    backfill_status,
                    lock=lock,
                ),
            )
            self._tasks.append(t)
            immediate_lock = _AdvisoryLock(2147483607, "backfill_immediate")
            self._locks.append(immediate_lock)
            self._tasks.append(asyncio.create_task(_run_supervised(
                "backfill_immediate", run_immediate_backfill_loop, self._stop,
                _WorkerStatus("backfill_immediate"), lock=immediate_lock,
            )))
            from app.database.session import engine
            if engine.dialect.name == "postgresql":
                from app.services.cagg_refresh_service import run_cagg_refresh_loop
                refresh_lock = _AdvisoryLock(2147483608, "cagg_refresh")
                self._locks.append(refresh_lock)
                self._tasks.append(asyncio.create_task(_run_supervised(
                    "cagg_refresh", run_cagg_refresh_loop, self._stop,
                    _WorkerStatus("cagg_refresh"), lock=refresh_lock,
                )))
            logger.info("supervisor_backfill_scheduled")

        from app.workers.sip_reload_worker import run_sip_reload_loop
        sip_lock = _AdvisoryLock(2147483604, "sip_reload")
        self._locks.append(sip_lock)
        self._tasks.append(asyncio.create_task(_run_supervised(
            "sip_reload", lambda: run_sip_reload_loop(self._stop), self._stop,
            _WorkerStatus("sip_reload"), lock=sip_lock,
        )))

        from app.workers.deletion_worker import run_deletion_loop
        deletion_lock = _AdvisoryLock(2147483606, "deletion")
        self._locks.append(deletion_lock)
        self._tasks.append(asyncio.create_task(_run_supervised(
            "deletion", lambda: run_deletion_loop(), self._stop,
            _WorkerStatus("deletion"), lock=deletion_lock,
        )))

        if getattr(settings, "worker_norm_limit_reload_enabled", True):
            from app.workers.norm_limit_reload_worker import run_norm_limit_reload_loop
            lock = _AdvisoryLock(_LEADER_LOCK_NORM_LIMIT_RELOAD, "norm_limit_reload")
            self._locks.append(lock)
            self._tasks.append(asyncio.create_task(_run_supervised(
                "norm_limit_reload",
                lambda: run_norm_limit_reload_loop(self._stop), self._stop,
                _WorkerStatus("norm_limit_reload"), lock=lock,
            )))

        if getattr(settings, "columnstore_maintenance_enabled", False):
            from app.services.columnstore_maintenance_service import (
                LEADER_LOCK_COLUMNSTORE_MAINTENANCE,
                run_columnstore_maintenance_loop,
            )
            lock = _AdvisoryLock(LEADER_LOCK_COLUMNSTORE_MAINTENANCE, "columnstore_maintenance")
            self._locks.append(lock)
            t = asyncio.create_task(
                _run_supervised(
                    "columnstore_maintenance",
                    lambda: run_columnstore_maintenance_loop(stop_event=self._stop),
                    self._stop,
                    _WorkerStatus("columnstore_maintenance"),
                    lock=lock,
                ),
            )
            self._tasks.append(t)
            logger.info("supervisor_columnstore_maintenance_scheduled")

    async def stop(self) -> None:
        """Signal all workers to stop and await their completion."""
        if self._stop is not None:
            self._stop.set()
        if self._tasks:
            logger.info("supervisor_stopping workers=%d", len(self._tasks))
            for t in self._tasks:
                t.cancel()
            await asyncio.gather(*self._tasks, return_exceptions=True)
            self._tasks.clear()
        # Release any locks still held (defensive).
        for lock in self._locks:
            try:
                lock.release()
            except Exception:
                pass
        self._locks.clear()
        ingestion_status.alive = False
        ingestion_status.leader = False
        backfill_status.alive = False
        backfill_status.leader = False
        try:
            from app.services.columnstore_maintenance_service import maintenance_status
            maintenance_status.leader = False
        except Exception:
            pass
        logger.info("supervisor_all_stopped")


# Module-level singleton.
_supervisor: WorkerSupervisor | None = None


def get_supervisor() -> WorkerSupervisor:
    global _supervisor
    if _supervisor is None:
        _supervisor = WorkerSupervisor()
    return _supervisor
