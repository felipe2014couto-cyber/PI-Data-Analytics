"""SQLAlchemy engine and session configuration with primary->standby read-only failover."""
from contextlib import contextmanager
import logging
import threading
import time
from typing import Generator

from sqlalchemy import create_engine, text
from sqlalchemy.engine import Engine
from sqlalchemy.exc import OperationalError, TimeoutError as SQLAlchemyTimeoutError
from sqlalchemy.orm import DeclarativeBase, Session, sessionmaker

from app.core.config import settings

logger = logging.getLogger("pi_analytics_data.database")


def _build_connect_args(url: str) -> dict:
    args: dict = (
        {"check_same_thread": False}
        if url.startswith("sqlite")
        else {"connect_timeout": settings.database_connect_timeout_seconds}
    )
    if settings.database_password is not None and not url.startswith("sqlite"):
        args["password"] = settings.database_password.get_secret_value()
    return args


engine = create_engine(
    settings.database_url,
    connect_args=_build_connect_args(settings.database_url),
    future=True,
    echo=False,
    pool_size=settings.database_pool_size,
    max_overflow=settings.database_max_overflow,
    pool_timeout=10,
    pool_pre_ping=True,
    pool_recycle=1800,
)

standby_engine: Engine | None = (
    create_engine(
        settings.database_standby_url,
        connect_args=_build_connect_args(settings.database_standby_url),
        future=True,
        echo=False,
        pool_size=6,
        max_overflow=10,
        pool_timeout=10,
        pool_pre_ping=True,
        pool_recycle=1800,
    )
    if settings.database_standby_url
    else None
)

_state_lock = threading.Lock()
_mode = "primary"
_next_primary_probe_at = 0.0


def get_database_mode() -> str:
    """Return current active DB routing mode ('primary' or 'standby_readonly')."""
    with _state_lock:
        return _mode


def is_database_readonly() -> bool:
    """Return True when queries are routed to the read-only standby replica."""
    return get_database_mode() == "standby_readonly"


def is_readonly_db_error(exc: BaseException) -> bool:
    """Detect PostgreSQL SQLSTATE 25006 / read-only transaction errors."""
    cur: BaseException | None = exc
    seen: set[int] = set()
    while cur is not None and id(cur) not in seen:
        seen.add(id(cur))
        sqlstate = getattr(cur, "sqlstate", None) or getattr(cur, "pgcode", None)
        if sqlstate == "25006":
            return True
        msg = str(cur).lower()
        if "read-only transaction" in msg or "cannot execute" in msg and "read-only" in msg:
            return True
        orig = getattr(cur, "orig", None)
        cur = orig if orig is not None and orig is not cur else getattr(cur, "__cause__", None)
    return False


def _mark_standby() -> None:
    global _mode, _next_primary_probe_at
    with _state_lock:
        was_primary = _mode != "standby_readonly"
        _mode = "standby_readonly"
        _next_primary_probe_at = time.monotonic() + settings.database_primary_retry_seconds
    if was_primary:
        logger.warning(
            "db_failover_to_standby retry_in=%ss",
            settings.database_primary_retry_seconds,
        )
    try:
        engine.dispose()
    except Exception:
        pass


def get_active_engine() -> Engine:
    """Return primary engine or standby_engine with periodic primary recovery probing."""
    global _mode, _next_primary_probe_at
    if standby_engine is None:
        return engine

    with _state_lock:
        mode = _mode
        now = time.monotonic()
        should_probe = mode == "standby_readonly" and now >= _next_primary_probe_at
        if should_probe:
            _next_primary_probe_at = now + settings.database_primary_retry_seconds

    if mode == "primary":
        return engine

    if should_probe:
        try:
            with engine.connect() as conn:
                conn.execute(text("SELECT 1"))
            with _state_lock:
                _mode = "primary"
                _next_primary_probe_at = 0.0
            logger.info("db_failback_to_primary")
            return engine
        except Exception as exc:
            logger.debug("db_primary_probe_failed err=%s", exc)

    return standby_engine


class FailoverSessionFactory:
    """Session factory routing to primary engine with automatic standby failover."""

    def __init__(self, primary_engine: Engine, standby: Engine | None = None) -> None:
        self._primary_engine = primary_engine
        self._primary_factory = sessionmaker(
            autocommit=False,
            autoflush=False,
            bind=primary_engine,
            expire_on_commit=False,
        )
        self._standby_factory = (
            sessionmaker(
                autocommit=False,
                autoflush=False,
                bind=standby,
                expire_on_commit=False,
            )
            if standby is not None
            else None
        )

    def __call__(self) -> Session:
        if self._standby_factory is None:
            return self._primary_factory()
        active = get_active_engine()
        if active is self._primary_engine:
            sess = self._primary_factory()
            try:
                sess.connection()
                return sess
            except (OperationalError, SQLAlchemyTimeoutError):
                sess.close()
                _mark_standby()
                return self._standby_factory()
        return self._standby_factory()

    @contextmanager
    def begin(self) -> Generator[Session, None, None]:
        with self() as sess:
            with sess.begin():
                yield sess


SessionLocal = FailoverSessionFactory(engine, standby_engine)


class Base(DeclarativeBase):
    """Declarative base for ORM models."""

    pass


def get_db() -> Generator:
    db = SessionLocal()
    try:
        yield db
    finally:
        db.close()
