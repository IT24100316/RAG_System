from app.core.config import get_settings
from app.database.session import check_database_connection
from app.schemas.health import (
    HealthResponse,
    HealthServicesStatus,
    QdrantCollectionConfigSchema,
    QdrantServiceStatus,
    ServiceStatus,
)
from app.services.qdrant_service import check_qdrant_connection


def get_health_status() -> HealthResponse:
    """Gather independent health statuses for backend, PostgreSQL, and Qdrant."""
    settings = get_settings()
    pg_status = check_database_connection()
    qdrant_status = check_qdrant_connection()

    qdrant_config = qdrant_status.get("collection_config")
    return HealthResponse(
        status="ok",
        app_name=settings.APP_NAME,
        environment=settings.APP_ENV,
        version=settings.APP_VERSION,
        services=HealthServicesStatus(
            backend=ServiceStatus(
                status="connected",
                detail="FastAPI backend is running.",
            ),
            postgresql=ServiceStatus(
                status=pg_status["status"],
                detail=pg_status["detail"],
            ),
            qdrant=QdrantServiceStatus(
                status=str(qdrant_status["status"]),
                detail=str(qdrant_status["detail"]),
                collection_config=(
                    QdrantCollectionConfigSchema(**qdrant_config)
                    if isinstance(qdrant_config, dict)
                    else None
                ),
            ),
        ),
    )
