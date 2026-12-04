import logging
from typing import Dict, Generator

from sqlalchemy import create_engine, text
from sqlalchemy.engine import Engine
from sqlalchemy.orm import DeclarativeBase, Session, sessionmaker

from app.core.config import get_settings

logger = logging.getLogger(__name__)


class Base(DeclarativeBase):
    """Base class for future SQLAlchemy ORM models."""


def build_engine(database_url: str | None = None) -> Engine:
    """Create a SQLAlchemy engine from the configured database URL."""
    settings = get_settings()
    url = database_url or settings.DATABASE_URL
    connect_args = (
        {"connect_timeout": settings.DB_CONNECT_TIMEOUT}
        if url.startswith("postgresql")
        else {}
    )
    return create_engine(
        url,
        pool_pre_ping=True,
        connect_args=connect_args,
    )


engine = build_engine()
SessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)


def get_db() -> Generator[Session, None, None]:
    """Yield a SQLAlchemy database session for FastAPI route dependencies."""
    db = SessionLocal()
    try:
        yield db
    finally:
        db.close()


def check_database_connection(target_engine: Engine | None = None) -> Dict[str, str]:
    """Verify PostgreSQL connectivity without raising on unavailable service."""
    db_engine = target_engine or engine
    try:
        with db_engine.connect() as connection:
            connection.execute(text("SELECT 1"))
        return {
            "status": "connected",
            "detail": "PostgreSQL connection succeeded.",
        }
    except Exception as exc:
        logger.warning("PostgreSQL connection check failed: %s", exc)
        return {
            "status": "unavailable",
            "detail": f"PostgreSQL is unreachable: {exc}",
        }
