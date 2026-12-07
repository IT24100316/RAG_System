from sqlalchemy import create_engine

from app.core.config import get_settings
from app.database.session import Base, build_engine, check_database_connection
import app.models  # noqa: F401


def test_database_url_configuration_is_valid():
    settings = get_settings()
    assert settings.DATABASE_URL.startswith("postgresql")
    configured_engine = build_engine(settings.DATABASE_URL)
    assert configured_engine.url.drivername.startswith("postgresql")


def test_sqlalchemy_base_registers_documents_table():
    assert "documents" in Base.metadata.tables


def test_check_database_connection_handles_unreachable_db_gracefully():
    unreachable_engine = create_engine(
        "postgresql+psycopg://postgres:postgres@127.0.0.1:59999/nonexistent",
        connect_args={"connect_timeout": 1},
    )
    result = check_database_connection(target_engine=unreachable_engine)
    assert result["status"] == "unavailable"
    assert "PostgreSQL is unreachable" in result["detail"]
