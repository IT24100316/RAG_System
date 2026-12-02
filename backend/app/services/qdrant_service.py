from dataclasses import dataclass
import logging
from typing import Dict

from qdrant_client import QdrantClient
from qdrant_client.models import Distance, VectorParams

from app.core.config import Settings, get_settings

logger = logging.getLogger(__name__)

_DISTANCE_MAP = {
    "cosine": Distance.COSINE,
    "dot": Distance.DOT,
    "euclid": Distance.EUCLID,
    "manhattan": Distance.MANHATTAN,
}


@dataclass(frozen=True)
class QdrantCollectionConfig:
    """Configuration template for the future document embeddings collection."""

    collection_name: str
    vector_size: int
    distance_metric: str

    def to_vector_params(self) -> VectorParams:
        """Build Qdrant VectorParams for Phase 2 collection creation."""
        distance = _DISTANCE_MAP.get(self.distance_metric.lower(), Distance.COSINE)
        return VectorParams(size=self.vector_size, distance=distance)


def get_qdrant_collection_config(settings: Settings | None = None) -> QdrantCollectionConfig:
    """Return the configured Qdrant collection specification without creating it."""
    cfg = settings or get_settings()
    return QdrantCollectionConfig(
        collection_name=cfg.QDRANT_COLLECTION_NAME,
        vector_size=cfg.QDRANT_VECTOR_SIZE,
        distance_metric=cfg.QDRANT_DISTANCE_METRIC,
    )


def get_qdrant_client(settings: Settings | None = None, timeout: float = 2.0) -> QdrantClient:
    """Initialize and return a QdrantClient for the configured local Qdrant server."""
    cfg = settings or get_settings()
    return QdrantClient(
        host=cfg.QDRANT_HOST,
        port=cfg.QDRANT_PORT,
        api_key=cfg.QDRANT_API_KEY or None,
        timeout=timeout,
    )


def check_qdrant_connection(client: QdrantClient | None = None) -> Dict[str, object]:
    """Check Qdrant reachability without creating collections or crashing on failure."""
    settings = get_settings()
    collection_cfg = get_qdrant_collection_config(settings)
    qdrant_client = client or get_qdrant_client(settings)

    try:
        collections = qdrant_client.get_collections()
        collection_count = len(collections.collections)
        return {
            "status": "connected",
            "detail": f"Qdrant is reachable ({collection_count} existing collections).",
            "collection_config": {
                "collection_name": collection_cfg.collection_name,
                "vector_size": collection_cfg.vector_size,
                "distance_metric": collection_cfg.distance_metric,
            },
        }
    except Exception as exc:
        logger.warning("Qdrant connection check failed: %s", exc)
        return {
            "status": "unavailable",
            "detail": f"Qdrant is unreachable: {exc}",
            "collection_config": {
                "collection_name": collection_cfg.collection_name,
                "vector_size": collection_cfg.vector_size,
                "distance_metric": collection_cfg.distance_metric,
            },
        }
