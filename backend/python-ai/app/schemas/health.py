from typing import Dict, Optional

from pydantic import BaseModel


class ServiceStatus(BaseModel):
    """Status representation for an individual service component."""

    status: str
    detail: str


class QdrantCollectionConfigSchema(BaseModel):
    """Planned Qdrant collection configuration (not created in Phase 1)."""

    collection_name: str
    vector_size: int
    distance_metric: str


class QdrantServiceStatus(ServiceStatus):
    """Qdrant status paired with its configured collection metadata."""

    collection_config: Optional[QdrantCollectionConfigSchema] = None


class HealthServicesStatus(BaseModel):
    """Separate status entries for backend, PostgreSQL, and Qdrant."""

    backend: ServiceStatus
    postgresql: ServiceStatus
    qdrant: QdrantServiceStatus


class HealthResponse(BaseModel):
    """Response schema for GET /api/health."""

    status: str
    app_name: str
    environment: str
    version: str
    services: HealthServicesStatus


class ErrorResponse(BaseModel):
    """Standard JSON error payload."""

    detail: str
    status_code: int
    errors: Optional[Dict[str, str]] = None
