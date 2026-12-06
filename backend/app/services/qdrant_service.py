from dataclasses import dataclass
import logging
import math
from typing import Any, Callable, Dict, Optional, Sequence
from urllib.parse import urlparse
import uuid

from qdrant_client import QdrantClient
from qdrant_client.models import (
    Distance,
    FieldCondition,
    Filter,
    FilterSelector,
    MatchAny,
    MatchValue,
    PayloadSchemaType,
    PointStruct,
    VectorParams,
)

from app.core.config import Settings, get_settings
from app.services.embedding_service import EmbeddedChunk

logger = logging.getLogger(__name__)

_DISTANCE_MAP = {
    "cosine": Distance.COSINE,
    "dot": Distance.DOT,
    "euclid": Distance.EUCLID,
    "manhattan": Distance.MANHATTAN,
}

_REQUIRED_PAYLOAD_INDEXES = ("document_id", "ingestion_run_id")
_LOOPBACK_HOSTS = {"localhost", "127.0.0.1", "::1"}


def _is_loopback_host(hostname: Optional[str]) -> bool:
    if not hostname:
        return False
    return hostname.strip().lower().strip("[]") in _LOOPBACK_HOSTS


class QdrantServiceError(Exception):
    """Raised when a Qdrant configuration, collection, upsert, or delete operation fails."""


def _sanitize_error(exc: Exception, api_key: str = "") -> str:
    msg = str(exc) or exc.__class__.__name__
    if api_key:
        msg = msg.replace(api_key, "[REDACTED]")
    return msg


def _normalize_uuid_str(value: str | uuid.UUID, field_name: str) -> str:
    if isinstance(value, uuid.UUID):
        return str(value)
    if not isinstance(value, str) or not value.strip():
        raise QdrantServiceError(f"{field_name} must be a non-empty UUID string.")
    try:
        return str(uuid.UUID(value.strip()))
    except ValueError as exc:
        raise QdrantServiceError(f"{field_name} must be a valid UUID.") from exc


def build_point_id(
    document_id: str | uuid.UUID,
    ingestion_run_id: str | uuid.UUID,
    chunk_index: int,
) -> str:
    """Generate a deterministic UUIDv5 point ID from document_id:ingestion_run_id:chunk_index."""
    doc_str = _normalize_uuid_str(document_id, "document_id")
    run_str = _normalize_uuid_str(ingestion_run_id, "ingestion_run_id")
    if isinstance(chunk_index, bool) or not isinstance(chunk_index, int) or chunk_index < 0:
        raise QdrantServiceError("chunk_index must be a non-negative integer.")
    return str(uuid.uuid5(uuid.NAMESPACE_DNS, f"{doc_str}:{run_str}:{chunk_index}"))


@dataclass(frozen=True)
class RetrievedChunk:
    """Validated vector search hit returned from Qdrant with citation metadata."""

    document_id: str
    ingestion_run_id: str
    filename: str
    page_number: int
    chunk_index: int
    total_pages: Optional[int]
    text: str
    score: float


@dataclass(frozen=True)
class QdrantCollectionConfig:
    """Configuration template for the document embeddings collection."""

    collection_name: str
    vector_size: int
    distance_metric: str

    def to_vector_params(self) -> VectorParams:
        """Build Qdrant VectorParams for collection creation."""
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
    """Initialize QdrantClient, preferring QDRANT_URL (Cloud) over QDRANT_HOST/PORT (Local)."""
    cfg = settings or get_settings()
    url = (cfg.QDRANT_URL or "").strip()
    api_key = (cfg.QDRANT_API_KEY or "").strip() or None

    if url:
        if not url.startswith(("http://", "https://")):
            raise QdrantServiceError("QDRANT_URL must start with http:// or https://.")
        client_kwargs: Dict[str, Any] = {
            "url": url,
            "api_key": api_key,
            "timeout": timeout,
        }
        if _is_loopback_host(urlparse(url).hostname):
            client_kwargs["trust_env"] = False
        return QdrantClient(**client_kwargs)

    host = (cfg.QDRANT_HOST or "").strip()
    if not host:
        raise QdrantServiceError("QDRANT_HOST must be configured when QDRANT_URL is empty.")
    if cfg.QDRANT_PORT <= 0:
        raise QdrantServiceError("QDRANT_PORT must be a positive integer.")

    client_kwargs = {
        "host": host,
        "port": cfg.QDRANT_PORT,
        "api_key": api_key,
        "timeout": timeout,
    }
    if _is_loopback_host(host):
        client_kwargs["trust_env"] = False
    return QdrantClient(**client_kwargs)


def check_qdrant_connection(client: QdrantClient | None = None) -> Dict[str, object]:
    """Check Qdrant reachability without creating collections or crashing on failure."""
    settings = get_settings()
    collection_cfg = get_qdrant_collection_config(settings)

    try:
        qdrant_client = client or get_qdrant_client(settings)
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
        safe_detail = _sanitize_error(exc, settings.QDRANT_API_KEY)
        logger.warning("Qdrant connection check failed: %s", safe_detail)
        return {
            "status": "unavailable",
            "detail": f"Qdrant is unreachable: {safe_detail}",
            "collection_config": {
                "collection_name": collection_cfg.collection_name,
                "vector_size": collection_cfg.vector_size,
                "distance_metric": collection_cfg.distance_metric,
            },
        }


class QdrantVectorStoreService:
    """Service for managing Qdrant collection, payload indexes, upserts, and deletions."""

    def __init__(
        self,
        settings: Optional[Settings] = None,
        *,
        client: Optional[Any] = None,
        batch_size: Optional[int] = None,
        timeout: float = 10.0,
    ):
        self._settings = settings or get_settings()
        self.collection_config = get_qdrant_collection_config(self._settings)
        self.collection_name = self.collection_config.collection_name
        self.batch_size = (
            batch_size if batch_size is not None else self._settings.QDRANT_UPSERT_BATCH_SIZE
        )
        self.timeout = timeout
        self._client = client

        if not self.collection_name or not self.collection_name.strip():
            raise QdrantServiceError("QDRANT_COLLECTION_NAME must be configured.")
        if self.collection_config.vector_size <= 0:
            raise QdrantServiceError("QDRANT_VECTOR_SIZE must be a positive integer.")
        if self.batch_size <= 0:
            raise QdrantServiceError("QDRANT_UPSERT_BATCH_SIZE must be a positive integer.")

    def _get_client(self) -> Any:
        if self._client is None:
            self._client = get_qdrant_client(self._settings, timeout=self.timeout)
        return self._client

    def _validate_existing_collection(self, info: Any) -> None:
        vectors = getattr(getattr(getattr(info, "config", None), "params", None), "vectors", None)
        if isinstance(vectors, dict):
            vectors = next(iter(vectors.values()), None)

        actual_size = getattr(vectors, "size", None)
        actual_distance = getattr(vectors, "distance", None)
        expected_params = self.collection_config.to_vector_params()

        if actual_size != expected_params.size:
            raise QdrantServiceError(
                f"Existing Qdrant collection '{self.collection_name}' has incompatible vector size "
                f"{actual_size} (expected {expected_params.size})."
            )
        if actual_distance != expected_params.distance:
            raise QdrantServiceError(
                f"Existing Qdrant collection '{self.collection_name}' has incompatible distance metric "
                f"{actual_distance} (expected {expected_params.distance})."
            )

    def _ensure_payload_indexes(self, client: Any, existing_schema: Optional[dict] = None) -> None:
        schema = existing_schema or {}
        for field_name in _REQUIRED_PAYLOAD_INDEXES:
            if field_name in schema:
                continue
            try:
                client.create_payload_index(
                    collection_name=self.collection_name,
                    field_name=field_name,
                    field_schema=PayloadSchemaType.KEYWORD,
                )
            except Exception as exc:
                safe_msg = _sanitize_error(exc, self._settings.QDRANT_API_KEY)
                if "already exists" in safe_msg.lower():
                    continue
                raise QdrantServiceError(
                    f"Failed to create Qdrant payload index '{field_name}': {safe_msg}"
                ) from exc

    def ensure_collection(self) -> None:
        """Create collection if missing, validate vector config if present, and ensure payload indexes."""
        client = self._get_client()
        try:
            exists = client.collection_exists(self.collection_name)
            existing_schema: Optional[dict] = None
            if not exists:
                client.create_collection(
                    collection_name=self.collection_name,
                    vectors_config=self.collection_config.to_vector_params(),
                )
            else:
                info = client.get_collection(self.collection_name)
                self._validate_existing_collection(info)
                existing_schema = getattr(info, "payload_schema", None)

            self._ensure_payload_indexes(client, existing_schema=existing_schema)
        except QdrantServiceError:
            raise
        except Exception as exc:
            safe_msg = _sanitize_error(exc, self._settings.QDRANT_API_KEY)
            raise QdrantServiceError(f"Failed to initialize Qdrant collection: {safe_msg}") from exc

    def upsert_embedded_chunks(
        self,
        embedded_chunks: Sequence[EmbeddedChunk],
        *,
        ingestion_run_id: str | uuid.UUID,
        on_batch_complete: Optional[Callable[[], None]] = None,
    ) -> int:
        """Upsert EmbeddedChunk items into Qdrant in batches with deterministic UUIDv5 point IDs."""
        run_id_str = _normalize_uuid_str(ingestion_run_id, "ingestion_run_id")
        if not embedded_chunks:
            return 0

        expected_size = self.collection_config.vector_size
        points: list[PointStruct] = []
        for item in embedded_chunks:
            if len(item.vector) != expected_size:
                raise QdrantServiceError(
                    f"Expected {expected_size}-d vector for chunk {item.chunk.chunk_index}, "
                    f"got {len(item.vector)}-d."
                )
            vector = [float(x) for x in item.vector]
            if not all(math.isfinite(x) for x in vector):
                raise QdrantServiceError(
                    f"Non-finite vector value detected for chunk {item.chunk.chunk_index}."
                )
            if not any(x != 0.0 for x in vector):
                raise QdrantServiceError(
                    f"Zero-norm vector detected for chunk {item.chunk.chunk_index}."
                )

            doc_id_str = _normalize_uuid_str(item.chunk.document_id, "document_id")
            point_id = build_point_id(doc_id_str, run_id_str, item.chunk.chunk_index)
            payload = {
                "document_id": doc_id_str,
                "ingestion_run_id": run_id_str,
                "filename": item.chunk.filename,
                "page_number": item.chunk.page_number,
                "chunk_index": item.chunk.chunk_index,
                "total_pages": item.chunk.total_pages,
                "text": item.chunk.text,
            }
            points.append(PointStruct(id=point_id, vector=vector, payload=payload))

        self.ensure_collection()
        client = self._get_client()

        for start in range(0, len(points), self.batch_size):
            batch = points[start : start + self.batch_size]
            try:
                client.upsert(
                    collection_name=self.collection_name,
                    points=batch,
                    wait=True,
                )
            except Exception as exc:
                safe_msg = _sanitize_error(exc, self._settings.QDRANT_API_KEY)
                raise QdrantServiceError(f"Qdrant upsert failed: {safe_msg}") from exc
            if on_batch_complete is not None:
                on_batch_complete()

        return len(points)

    def delete_by_document_id(self, document_id: str | uuid.UUID) -> None:
        """Delete all vectors belonging to a document_id."""
        doc_id_str = _normalize_uuid_str(document_id, "document_id")
        self._delete_with_filter(
            Filter(must=[FieldCondition(key="document_id", match=MatchValue(value=doc_id_str))])
        )

    def delete_by_document_and_run(
        self,
        document_id: str | uuid.UUID,
        ingestion_run_id: str | uuid.UUID,
    ) -> None:
        """Delete vectors belonging to a specific document_id and ingestion_run_id."""
        doc_id_str = _normalize_uuid_str(document_id, "document_id")
        run_id_str = _normalize_uuid_str(ingestion_run_id, "ingestion_run_id")
        self._delete_with_filter(
            Filter(
                must=[
                    FieldCondition(key="document_id", match=MatchValue(value=doc_id_str)),
                    FieldCondition(key="ingestion_run_id", match=MatchValue(value=run_id_str)),
                ]
            )
        )

    def delete_other_runs(
        self,
        document_id: str | uuid.UUID,
        *,
        keep_ingestion_run_id: str | uuid.UUID,
    ) -> None:
        """Delete vectors for document_id whose ingestion_run_id != keep_ingestion_run_id."""
        doc_id_str = _normalize_uuid_str(document_id, "document_id")
        keep_run_str = _normalize_uuid_str(keep_ingestion_run_id, "keep_ingestion_run_id")
        self._delete_with_filter(
            Filter(
                must=[FieldCondition(key="document_id", match=MatchValue(value=doc_id_str))],
                must_not=[FieldCondition(key="ingestion_run_id", match=MatchValue(value=keep_run_str))],
            )
        )

    def _delete_with_filter(self, payload_filter: Filter) -> None:
        client = self._get_client()
        try:
            client.delete(
                collection_name=self.collection_name,
                points_selector=FilterSelector(filter=payload_filter),
                wait=True,
            )
        except Exception as exc:
            safe_msg = _sanitize_error(exc, self._settings.QDRANT_API_KEY)
            raise QdrantServiceError(f"Qdrant delete failed: {safe_msg}") from exc

    def _parse_validated_hit(
        self,
        point: Any,
        active_map: dict[str, str],
    ) -> Optional[RetrievedChunk]:
        payload = getattr(point, "payload", None)
        if not isinstance(payload, dict):
            logger.warning("Skipping Qdrant point %s: missing payload dict.", getattr(point, "id", "?"))
            return None

        try:
            doc_id = _normalize_uuid_str(payload.get("document_id"), "document_id")
            run_id = _normalize_uuid_str(payload.get("ingestion_run_id"), "ingestion_run_id")
        except QdrantServiceError:
            logger.warning(
                "Skipping Qdrant point %s: invalid document_id or ingestion_run_id.",
                getattr(point, "id", "?"),
            )
            return None

        if active_map.get(doc_id) != run_id:
            logger.warning(
                "Skipping Qdrant point %s: mismatched (document_id=%s, ingestion_run_id=%s).",
                getattr(point, "id", "?"),
                doc_id,
                run_id,
            )
            return None

        filename = payload.get("filename")
        page_number = payload.get("page_number")
        chunk_index = payload.get("chunk_index")
        total_pages = payload.get("total_pages")
        text = payload.get("text")

        if not isinstance(filename, str) or not filename.strip():
            logger.warning("Skipping Qdrant point %s: invalid filename.", getattr(point, "id", "?"))
            return None
        if isinstance(page_number, bool) or not isinstance(page_number, int) or page_number < 1:
            logger.warning("Skipping Qdrant point %s: invalid page_number.", getattr(point, "id", "?"))
            return None
        if isinstance(chunk_index, bool) or not isinstance(chunk_index, int) or chunk_index < 0:
            logger.warning("Skipping Qdrant point %s: invalid chunk_index.", getattr(point, "id", "?"))
            return None
        if not isinstance(text, str) or not text.strip():
            logger.warning("Skipping Qdrant point %s: empty or invalid text.", getattr(point, "id", "?"))
            return None
        if total_pages is not None and (isinstance(total_pages, bool) or not isinstance(total_pages, int)):
            total_pages = None

        return RetrievedChunk(
            document_id=doc_id,
            ingestion_run_id=run_id,
            filename=filename,
            page_number=page_number,
            chunk_index=chunk_index,
            total_pages=total_pages,
            text=text,
            score=float(getattr(point, "score", 0.0)),
        )

    def search_similar_chunks(
        self,
        query_vector: Sequence[float],
        *,
        active_runs: dict[uuid.UUID, uuid.UUID] | dict[str, str],
        top_k: Optional[int] = None,
        score_threshold: Optional[float] = None,
    ) -> list[RetrievedChunk]:
        """Search Qdrant for Top-K chunks restricted strictly to active (doc_id, run_id) pairs."""
        expected_size = self.collection_config.vector_size
        if len(query_vector) != expected_size:
            raise QdrantServiceError(
                f"Expected {expected_size}-d query vector, got {len(query_vector)}-d."
            )
        vector = [float(x) for x in query_vector]
        if not all(math.isfinite(x) for x in vector):
            raise QdrantServiceError("Query vector contains non-finite (NaN/Inf) values.")
        if not any(x != 0.0 for x in vector):
            raise QdrantServiceError("Query vector must be non-zero.")

        if not active_runs:
            return []

        active_map = {
            _normalize_uuid_str(doc_id, "document_id"): _normalize_uuid_str(
                run_id, "active_ingestion_run_id"
            )
            for doc_id, run_id in active_runs.items()
        }

        resolved_top_k = top_k if top_k is not None else self._settings.RAG_TOP_K
        if resolved_top_k <= 0:
            raise QdrantServiceError("RAG_TOP_K must be a positive integer.")
        resolved_threshold = (
            score_threshold if score_threshold is not None else self._settings.RAG_SCORE_THRESHOLD
        )

        query_filter = Filter(
            must=[
                FieldCondition(
                    key="ingestion_run_id",
                    match=MatchAny(any=list(active_map.values())),
                )
            ]
        )

        client = self._get_client()
        try:
            response = client.query_points(
                collection_name=self.collection_name,
                query=vector,
                query_filter=query_filter,
                limit=resolved_top_k,
                score_threshold=resolved_threshold,
                with_payload=True,
            )
        except Exception as exc:
            safe_msg = _sanitize_error(exc, self._settings.QDRANT_API_KEY)
            raise QdrantServiceError(f"Qdrant search failed: {safe_msg}") from exc

        points = getattr(response, "points", None) or []
        results: list[RetrievedChunk] = []
        for point in points:
            hit = self._parse_validated_hit(point, active_map)
            if hit is not None:
                results.append(hit)
        return results
