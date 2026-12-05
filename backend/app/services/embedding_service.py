from dataclasses import dataclass
import logging
import math
import time
from typing import Any, Callable, Optional, Sequence

from google import genai
from google.genai import types

from app.core.config import Settings, get_settings
from app.services.chunking_service import TextChunk

logger = logging.getLogger(__name__)

_TRANSIENT_STATUS_CODES = {408, 429, 500, 502, 503, 504}
_PERMANENT_STATUS_CODES = {400, 401, 403, 404, 422}
_TRANSIENT_KEYWORDS = (
    "rate limit",
    "resource_exhausted",
    "too many requests",
    "temporarily unavailable",
    "service unavailable",
    "internal error",
    "deadline exceeded",
    "timed out",
    "timeout",
    "connection reset",
)


class EmbeddingServiceError(Exception):
    """Raised when Gemini embedding generation fails or returns invalid vectors."""


@dataclass(frozen=True)
class EmbeddedChunk:
    """Associates a TextChunk with its L2-normalized embedding vector."""

    chunk: TextChunk
    vector: list[float]


def l2_normalize(vector: Sequence[float]) -> list[float]:
    """Return an L2-normalized copy of vector (unit length for cosine similarity)."""
    floats: list[float] = []
    for value in vector:
        num = float(value)
        if not math.isfinite(num):
            raise EmbeddingServiceError("Received non-finite (NaN/Inf) embedding value from Gemini API.")
        floats.append(num)

    norm = math.sqrt(sum(x * x for x in floats))
    if not math.isfinite(norm) or norm <= 0.0:
        raise EmbeddingServiceError("Received zero-norm or non-finite embedding vector from Gemini API.")
    if abs(norm - 1.0) <= 1e-6:
        return floats
    return [x / norm for x in floats]


def _is_transient_error(exc: Exception) -> bool:
    """Classify transient errors (429/5xx/timeouts) vs permanent client/auth errors."""
    status_code = getattr(exc, "code", None) or getattr(exc, "status_code", None)
    if isinstance(status_code, int):
        if status_code in _PERMANENT_STATUS_CODES:
            return False
        if status_code in _TRANSIENT_STATUS_CODES:
            return True

    if isinstance(exc, (TimeoutError, ConnectionError)):
        return True

    msg = str(exc).lower()
    if any(str(code) in msg for code in _PERMANENT_STATUS_CODES):
        return False
    if any(str(code) in msg for code in _TRANSIENT_STATUS_CODES):
        return True
    return any(kw in msg for kw in _TRANSIENT_KEYWORDS)


class EmbeddingService:
    """Generates L2-normalized Gemini embeddings for TextChunk batches."""

    def __init__(
        self,
        settings: Optional[Settings] = None,
        *,
        client: Optional[Any] = None,
        batch_size: Optional[int] = None,
        max_retries: int = 3,
        base_retry_delay_sec: float = 1.0,
        sleep_fn: Callable[[float], None] = time.sleep,
    ):
        cfg = settings or get_settings()
        self._api_key = cfg.GEMINI_API_KEY
        self.model = cfg.GEMINI_EMBEDDING_MODEL
        self.dimensions = cfg.QDRANT_VECTOR_SIZE
        self.batch_size = batch_size if batch_size is not None else cfg.EMBEDDING_BATCH_SIZE
        self.max_retries = max_retries
        self.base_retry_delay_sec = base_retry_delay_sec
        self._sleep = sleep_fn
        self._client = client

        if not self.model:
            raise EmbeddingServiceError("GEMINI_EMBEDDING_MODEL must be configured.")
        if self.dimensions <= 0:
            raise EmbeddingServiceError("QDRANT_VECTOR_SIZE must be a positive integer.")
        if self.batch_size <= 0:
            raise EmbeddingServiceError("EMBEDDING_BATCH_SIZE must be a positive integer.")
        if self.max_retries < 0:
            raise EmbeddingServiceError("max_retries must be >= 0.")
        if self.base_retry_delay_sec < 0:
            raise EmbeddingServiceError("base_retry_delay_sec must be >= 0.")

    def _get_client(self) -> Any:
        if self._client is not None:
            return self._client
        if not self._api_key:
            raise EmbeddingServiceError("GEMINI_API_KEY is not configured.")
        self._client = genai.Client(
            api_key=self._api_key,
            http_options=types.HttpOptions(timeout=60_000),
        )
        return self._client

    def _sanitize_error(self, exc: Exception) -> str:
        msg = str(exc) or exc.__class__.__name__
        if self._api_key:
            msg = msg.replace(self._api_key, "[REDACTED]")
        return msg

    def _embed_texts_with_retry(
        self,
        *,
        texts: Sequence[str],
        config: types.EmbedContentConfig,
    ) -> list[list[float]]:
        client = self._get_client()
        last_exc: Optional[Exception] = None
        for attempt in range(self.max_retries + 1):
            try:
                response = client.models.embed_content(
                    model=self.model,
                    contents=list(texts),
                    config=config,
                )
                embeddings = getattr(response, "embeddings", None) or []
                if len(embeddings) != len(texts):
                    raise EmbeddingServiceError(
                        f"Expected {len(texts)} embeddings from Gemini API, received {len(embeddings)}."
                    )

                normalized: list[list[float]] = []
                for item in embeddings:
                    values = list(getattr(item, "values", []) or [])
                    if len(values) != self.dimensions:
                        raise EmbeddingServiceError(
                            f"Expected {self.dimensions}-d embedding vector, received {len(values)}-d."
                        )
                    normalized.append(l2_normalize(values))
                return normalized
            except EmbeddingServiceError:
                raise
            except Exception as exc:
                last_exc = exc
                if not _is_transient_error(exc) or attempt >= self.max_retries:
                    safe_msg = self._sanitize_error(exc)
                    if not _is_transient_error(exc):
                        raise EmbeddingServiceError(
                            f"Permanent Gemini embedding error: {safe_msg}"
                        ) from exc
                    raise EmbeddingServiceError(
                        f"Gemini embedding failed after {self.max_retries + 1} attempts: {safe_msg}"
                    ) from exc

                delay = self.base_retry_delay_sec * (2**attempt)
                logger.warning(
                    "Transient Gemini embedding error (attempt %d/%d); retrying in %.2fs: %s",
                    attempt + 1,
                    self.max_retries + 1,
                    delay,
                    self._sanitize_error(exc),
                )
                self._sleep(delay)

        raise EmbeddingServiceError(f"Gemini embedding failed: {self._sanitize_error(last_exc)}")

    def _embed_batch_with_retry(self, batch: Sequence[TextChunk]) -> list[list[float]]:
        texts = [c.text for c in batch]
        filenames = {c.filename for c in batch}
        title = next(iter(filenames)) if len(filenames) == 1 else None
        config = types.EmbedContentConfig(
            task_type="RETRIEVAL_DOCUMENT",
            output_dimensionality=self.dimensions,
            title=title,
        )
        return self._embed_texts_with_retry(texts=texts, config=config)

    def embed_chunks(
        self,
        chunks: Sequence[TextChunk],
        *,
        on_batch_complete: Optional[Callable[[], None]] = None,
    ) -> list[EmbeddedChunk]:
        """Embed TextChunk items in batches with RETRIEVAL_DOCUMENT and L2 normalization."""
        if not chunks:
            return []

        results: list[EmbeddedChunk] = []
        for start in range(0, len(chunks), self.batch_size):
            batch = chunks[start : start + self.batch_size]
            vectors = self._embed_batch_with_retry(batch)
            for chunk, vector in zip(batch, vectors):
                results.append(EmbeddedChunk(chunk=chunk, vector=vector))
            if on_batch_complete is not None:
                on_batch_complete()
        return results

    def embed_query(self, query_text: str) -> list[float]:
        """Embed a user question with RETRIEVAL_QUERY, 768 dimensions, and L2 normalization."""
        if not isinstance(query_text, str) or not query_text.strip():
            raise EmbeddingServiceError("Query text must be a non-empty string.")

        cleaned = query_text.strip()
        config = types.EmbedContentConfig(
            task_type="RETRIEVAL_QUERY",
            output_dimensionality=self.dimensions,
        )
        return self._embed_texts_with_retry(texts=[cleaned], config=config)[0]
