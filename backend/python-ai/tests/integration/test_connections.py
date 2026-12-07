import pytest

from app.database.session import check_database_connection
from app.services.qdrant_service import check_qdrant_connection


@pytest.mark.integration
def test_postgresql_live_connection():
    result = check_database_connection()
    assert result["status"] == "connected", (
        f"PostgreSQL integration check failed ({result['detail']}). "
        "Ensure PostgreSQL is running locally and DATABASE_URL is configured."
    )


@pytest.mark.integration
def test_qdrant_live_connection():
    result = check_qdrant_connection()
    assert result["status"] == "connected", (
        f"Qdrant integration check failed ({result['detail']}). "
        "Ensure local Qdrant server is running on QDRANT_HOST:QDRANT_PORT."
    )
