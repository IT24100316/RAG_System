from fastapi import APIRouter

from app.schemas.health import HealthResponse
from app.services.health_service import get_health_status

router = APIRouter(tags=["Health"])


@router.get("/health", response_model=HealthResponse, summary="System health check")
def health_check() -> HealthResponse:
    """Return backend availability and independent PostgreSQL and Qdrant statuses."""
    return get_health_status()
