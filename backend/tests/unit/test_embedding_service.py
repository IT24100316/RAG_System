import math
from types import SimpleNamespace
import uuid

import pytest

from app.core.config import Settings
from app.services.chunking_service import TextChunk
from app.services.embedding_service import EmbeddingService, EmbeddingServiceError


def _make_chunks(count: int, *, filename: str = "lecture_3.pdf") -> list[TextChunk]:
    doc_id = str(uuid.uuid4())
    return [
        TextChunk(
            document_id=doc_id,
            filename=filename,
            page_number=(i // 2) + 1,
            chunk_index=i,
            total_pages=3,
            text=f"Chunk {i} content about machine learning.",
        )
        for i in range(count)
    ]


def _make_raw_vector(seed: float, dims: int = 768) -> list[float]:
    # Non-unit vector so tests also verify L2 normalization
    return [seed + (i * 0.001) for i in range(dims)]


class _FakeEmbedModels:
    def __init__(self, fn):
        self._fn = fn
        self.calls: list[dict] = []

    def embed_content(self, *, model: str, contents: list[str], config):
        self.calls.append({"model": model, "contents": list(contents), "config": config})
        return self._fn(model=model, contents=contents, config=config)


class _FakeGenAIClient:
    def __init__(self, fn):
        self.models = _FakeEmbedModels(fn)


def test_embed_chunks_success_model_task_type_dims_l2_and_metadata():
    chunks = _make_chunks(2)
    fake_client = _FakeGenAIClient(
        lambda **kw: SimpleNamespace(
            embeddings=[
                SimpleNamespace(values=_make_raw_vector(float(i + 1), dims=768))
                for i in range(len(kw["contents"]))
            ]
        )
    )
    settings = Settings(_env_file=None, GEMINI_API_KEY="test-secret-key")
    service = EmbeddingService(settings=settings, client=fake_client)

    embedded = service.embed_chunks(chunks)

    assert len(embedded) == 2
    assert len(fake_client.models.calls) == 1
    call = fake_client.models.calls[0]
    assert call["model"] == "gemini-embedding-001"
    assert call["config"].task_type == "RETRIEVAL_DOCUMENT"
    assert call["config"].output_dimensionality == 768
    assert call["config"].title == "lecture_3.pdf"

    for orig, item in zip(chunks, embedded):
        assert item.chunk == orig
        assert len(item.vector) == 768
        norm = math.sqrt(sum(x * x for x in item.vector))
        assert math.isclose(norm, 1.0, rel_tol=1e-6, abs_tol=1e-6)


def test_embed_chunks_empty_input_makes_zero_api_calls():
    fake_client = _FakeGenAIClient(lambda **kw: SimpleNamespace(embeddings=[]))
    service = EmbeddingService(settings=Settings(_env_file=None, GEMINI_API_KEY="k"), client=fake_client)

    assert service.embed_chunks([]) == []
    assert fake_client.models.calls == []


def test_embed_chunks_multiple_batches_preserve_exact_order():
    chunks = _make_chunks(5)
    fake_client = _FakeGenAIClient(
        lambda **kw: SimpleNamespace(
            embeddings=[
                SimpleNamespace(values=[float(idx + 1)] + [0.0] * 767)
                for idx, _ in enumerate(kw["contents"])
            ]
        )
    )
    service = EmbeddingService(
        settings=Settings(_env_file=None, GEMINI_API_KEY="k", EMBEDDING_BATCH_SIZE=2),
        client=fake_client,
    )

    embedded = service.embed_chunks(chunks)

    assert [len(c["contents"]) for c in fake_client.models.calls] == [2, 2, 1]
    assert [e.chunk.chunk_index for e in embedded] == [0, 1, 2, 3, 4]
    assert [e.chunk.text for e in embedded] == [c.text for c in chunks]


def test_embed_chunks_validates_dimension_and_count():
    chunks = _make_chunks(1)
    bad_dim_client = _FakeGenAIClient(
        lambda **kw: SimpleNamespace(embeddings=[SimpleNamespace(values=[1.0] * 512)])
    )
    service = EmbeddingService(settings=Settings(_env_file=None, GEMINI_API_KEY="k"), client=bad_dim_client)

    with pytest.raises(EmbeddingServiceError, match="Expected 768-d"):
        service.embed_chunks(chunks)

    mismatch_client = _FakeGenAIClient(lambda **kw: SimpleNamespace(embeddings=[]))
    service2 = EmbeddingService(settings=Settings(_env_file=None, GEMINI_API_KEY="k"), client=mismatch_client)
    with pytest.raises(EmbeddingServiceError, match="Expected 1 embeddings"):
        service2.embed_chunks(chunks)


def test_embed_chunks_retries_only_failed_batch_on_transient_error():
    chunks = _make_chunks(3)
    sleeps: list[float] = []
    attempts = {"batch2": 0}

    def flaky_fn(**kw):
        if kw["contents"] == [chunks[2].text] and attempts["batch2"] < 2:
            attempts["batch2"] += 1
            raise TimeoutError("429 RESOURCE_EXHAUSTED rate limit")
        return SimpleNamespace(
            embeddings=[SimpleNamespace(values=[1.0] + [0.0] * 767) for _ in kw["contents"]]
        )

    fake_client = _FakeGenAIClient(flaky_fn)
    service = EmbeddingService(
        settings=Settings(_env_file=None, GEMINI_API_KEY="k", EMBEDDING_BATCH_SIZE=2),
        client=fake_client,
        max_retries=3,
        base_retry_delay_sec=0.5,
        sleep_fn=sleeps.append,
    )

    embedded = service.embed_chunks(chunks)

    assert len(embedded) == 3
    # Batch 1 called once (not retried); Batch 2 called 3 times (2 failures + 1 success)
    assert len(fake_client.models.calls) == 4
    assert sleeps == [0.5, 1.0]


def test_embed_chunks_permanent_error_fails_immediately_and_redacts_api_key():
    chunks = _make_chunks(2)
    sleeps: list[float] = []
    secret = "AIzaSySecretKeyForTest123"

    class _AuthError(Exception):
        status_code = 403

    def fail_auth(**kw):
        raise _AuthError(f"403 PERMISSION_DENIED for key {secret}")

    fake_client = _FakeGenAIClient(fail_auth)
    service = EmbeddingService(
        settings=Settings(_env_file=None, GEMINI_API_KEY=secret),
        client=fake_client,
        max_retries=3,
        sleep_fn=sleeps.append,
    )

    with pytest.raises(EmbeddingServiceError, match="Permanent Gemini embedding error") as exc_info:
        service.embed_chunks(chunks)

    assert secret not in str(exc_info.value)
    assert "[REDACTED]" in str(exc_info.value)
    assert len(fake_client.models.calls) == 1
    assert sleeps == []


def test_embed_chunks_retry_exhaustion_raises_clear_error():
    chunks = _make_chunks(1)
    sleeps: list[float] = []

    def always_503(**kw):
        raise ConnectionError("503 Service Unavailable")

    fake_client = _FakeGenAIClient(always_503)
    service = EmbeddingService(
        settings=Settings(_env_file=None, GEMINI_API_KEY="k"),
        client=fake_client,
        max_retries=2,
        base_retry_delay_sec=0.25,
        sleep_fn=sleeps.append,
    )

    with pytest.raises(EmbeddingServiceError, match="failed after 3 attempts"):
        service.embed_chunks(chunks)

    assert len(fake_client.models.calls) == 3
    assert sleeps == [0.25, 0.5]


@pytest.mark.parametrize(
    "bad_first_value",
    [0.0, float("nan"), float("inf"), float("-inf")],
)
def test_embed_chunks_rejects_zero_norm_nan_and_infinity_vectors(bad_first_value: float):
    chunks = _make_chunks(1)
    bad_client = _FakeGenAIClient(
        lambda **kw: SimpleNamespace(
            embeddings=[SimpleNamespace(values=[bad_first_value] + [0.0] * 767)]
        )
    )
    service = EmbeddingService(settings=Settings(_env_file=None, GEMINI_API_KEY="k"), client=bad_client)

    with pytest.raises(EmbeddingServiceError):
        service.embed_chunks(chunks)


def test_embedding_service_rejects_negative_base_retry_delay():
    with pytest.raises(EmbeddingServiceError, match="base_retry_delay_sec"):
        EmbeddingService(
            settings=Settings(_env_file=None, GEMINI_API_KEY="k"),
            base_retry_delay_sec=-0.5,
        )


def test_embed_chunks_invokes_on_batch_complete_callback():
    chunks = _make_chunks(5)
    callbacks = []
    fake_client = _FakeGenAIClient(
        lambda **kw: SimpleNamespace(
            embeddings=[SimpleNamespace(values=[1.0] + [0.0] * 767) for _ in kw["contents"]]
        )
    )
    service = EmbeddingService(
        settings=Settings(_env_file=None, GEMINI_API_KEY="k", EMBEDDING_BATCH_SIZE=2),
        client=fake_client,
    )
    service.embed_chunks(chunks, on_batch_complete=lambda: callbacks.append("tick"))
    assert callbacks == ["tick", "tick", "tick"]


def test_embed_query_success_model_task_type_dims_and_l2_normalization():
    fake_client = _FakeGenAIClient(
        lambda **kw: SimpleNamespace(
            embeddings=[SimpleNamespace(values=_make_raw_vector(2.0, dims=768))]
        )
    )
    service = EmbeddingService(
        settings=Settings(_env_file=None, GEMINI_API_KEY="query-secret"),
        client=fake_client,
    )

    vector = service.embed_query("  What is Forward Chaining?  ")

    assert len(fake_client.models.calls) == 1
    call = fake_client.models.calls[0]
    assert call["model"] == "gemini-embedding-001"
    assert call["contents"] == ["What is Forward Chaining?"]
    assert call["config"].task_type == "RETRIEVAL_QUERY"
    assert call["config"].output_dimensionality == 768
    assert len(vector) == 768
    norm = math.sqrt(sum(x * x for x in vector))
    assert math.isclose(norm, 1.0, rel_tol=1e-6, abs_tol=1e-6)


@pytest.mark.parametrize("bad_query", ["", "   ", None])
def test_embed_query_rejects_empty_or_invalid_query_without_api_calls(bad_query):
    fake_client = _FakeGenAIClient(lambda **kw: SimpleNamespace(embeddings=[]))
    service = EmbeddingService(
        settings=Settings(_env_file=None, GEMINI_API_KEY="k"),
        client=fake_client,
    )

    with pytest.raises(EmbeddingServiceError, match="non-empty string"):
        service.embed_query(bad_query)
    assert fake_client.models.calls == []


def test_embed_query_retries_transient_error_and_rejects_bad_vectors():
    sleeps: list[float] = []
    attempts = {"count": 0}

    def flaky_query(**kw):
        attempts["count"] += 1
        if attempts["count"] == 1:
            raise TimeoutError("503 Service Unavailable")
        return SimpleNamespace(embeddings=[SimpleNamespace(values=[3.0] + [0.0] * 767)])

    fake_client = _FakeGenAIClient(flaky_query)
    service = EmbeddingService(
        settings=Settings(_env_file=None, GEMINI_API_KEY="k"),
        client=fake_client,
        max_retries=2,
        base_retry_delay_sec=0.5,
        sleep_fn=sleeps.append,
    )
    vec = service.embed_query("Explain K-Fold.")
    assert len(vec) == 768
    assert math.isclose(vec[0], 1.0, rel_tol=1e-6)
    assert sleeps == [0.5]

    bad_dim_client = _FakeGenAIClient(
        lambda **kw: SimpleNamespace(embeddings=[SimpleNamespace(values=[1.0] * 128)])
    )
    service_bad = EmbeddingService(
        settings=Settings(_env_file=None, GEMINI_API_KEY="k"),
        client=bad_dim_client,
    )
    with pytest.raises(EmbeddingServiceError, match="Expected 768-d"):
        service_bad.embed_query("Explain K-Fold.")
