from types import SimpleNamespace
from unittest.mock import MagicMock, patch
import uuid

import pytest
from qdrant_client.models import Distance, MatchAny, PayloadSchemaType

from app.core.config import Settings
from app.services.chunking_service import TextChunk
from app.services.embedding_service import EmbeddedChunk
from app.services.qdrant_service import (
    QdrantServiceError,
    QdrantVectorStoreService,
    build_point_id,
    check_qdrant_connection,
    get_qdrant_client,
)


def _make_embedded_chunks(count: int, *, doc_id: str | None = None) -> list[EmbeddedChunk]:
    resolved_doc_id = doc_id or str(uuid.uuid4())
    return [
        EmbeddedChunk(
            chunk=TextChunk(
                document_id=resolved_doc_id,
                filename="lecture_3.pdf",
                page_number=(i // 2) + 1,
                chunk_index=i,
                total_pages=4,
                text=f"Chunk {i} text content.",
            ),
            vector=[1.0] + [0.0] * 767,
        )
        for i in range(count)
    ]


# --- Connection Tests ---


def test_get_qdrant_client_local_vs_cloud_url_preference():
    local_settings = Settings(_env_file=None, QDRANT_URL="", QDRANT_HOST="localhost", QDRANT_PORT=6333)
    with patch("app.services.qdrant_service.QdrantClient") as mock_cls:
        get_qdrant_client(local_settings, timeout=3.0)
        mock_cls.assert_called_once_with(
            host="localhost",
            port=6333,
            api_key=None,
            timeout=3.0,
            trust_env=False,
        )

    cloud_settings = Settings(
        _env_file=None,
        QDRANT_URL="https://example.cloud.qdrant.io:6333",
        QDRANT_HOST="localhost",
        QDRANT_PORT=6333,
        QDRANT_API_KEY="qdrant-secret-key",
    )
    with patch("app.services.qdrant_service.QdrantClient") as mock_cls:
        get_qdrant_client(cloud_settings, timeout=5.0)
        mock_cls.assert_called_once_with(
            url="https://example.cloud.qdrant.io:6333",
            api_key="qdrant-secret-key",
            timeout=5.0,
        )


def test_get_qdrant_client_invalid_config_and_secret_redaction():
    with pytest.raises(QdrantServiceError, match="http://"):
        get_qdrant_client(Settings(_env_file=None, QDRANT_URL="ftp://bad-url"))

    with pytest.raises(QdrantServiceError, match="QDRANT_HOST"):
        get_qdrant_client(Settings(_env_file=None, QDRANT_URL="", QDRANT_HOST=""))

    with pytest.raises(QdrantServiceError, match="QDRANT_PORT"):
        get_qdrant_client(Settings(_env_file=None, QDRANT_URL="", QDRANT_HOST="localhost", QDRANT_PORT=0))

    secret = "super-secret-qdrant-key"
    mock_client = MagicMock()
    mock_client.get_collections.side_effect = RuntimeError(f"Auth failed for {secret}")
    with patch("app.services.qdrant_service.get_settings", return_value=Settings(_env_file=None, QDRANT_API_KEY=secret)):
        res = check_qdrant_connection(client=mock_client)
        assert res["status"] == "unavailable"
        assert secret not in str(res["detail"])
        assert "[REDACTED]" in str(res["detail"])


# --- Collection & Payload Index Tests ---


def test_ensure_collection_creates_when_missing_and_creates_payload_indexes():
    mock_client = MagicMock()
    mock_client.collection_exists.return_value = False
    service = QdrantVectorStoreService(settings=Settings(_env_file=None), client=mock_client)

    service.ensure_collection()

    mock_client.create_collection.assert_called_once()
    args = mock_client.create_collection.call_args.kwargs
    assert args["collection_name"] == "document_chunks"
    assert args["vectors_config"].size == 768
    assert args["vectors_config"].distance == Distance.COSINE

    indexed_fields = [c.kwargs["field_name"] for c in mock_client.create_payload_index.call_args_list]
    assert indexed_fields == ["document_id", "ingestion_run_id"]
    for c in mock_client.create_payload_index.call_args_list:
        assert c.kwargs["field_schema"] == PayloadSchemaType.KEYWORD


def test_ensure_collection_existing_compatible_and_repeated_init():
    mock_client = MagicMock()
    mock_client.collection_exists.return_value = True
    mock_client.get_collection.return_value = SimpleNamespace(
        config=SimpleNamespace(params=SimpleNamespace(vectors=SimpleNamespace(size=768, distance=Distance.COSINE))),
        payload_schema={"document_id": {}, "ingestion_run_id": {}},
    )
    service = QdrantVectorStoreService(settings=Settings(_env_file=None), client=mock_client)

    service.ensure_collection()
    service.ensure_collection()

    mock_client.create_collection.assert_not_called()
    mock_client.create_payload_index.assert_not_called()


def test_ensure_collection_rejects_incompatible_dimensions_or_distance():
    mock_client = MagicMock()
    mock_client.collection_exists.return_value = True
    service = QdrantVectorStoreService(settings=Settings(_env_file=None), client=mock_client)

    mock_client.get_collection.return_value = SimpleNamespace(
        config=SimpleNamespace(params=SimpleNamespace(vectors=SimpleNamespace(size=512, distance=Distance.COSINE)))
    )
    with pytest.raises(QdrantServiceError, match="incompatible vector size"):
        service.ensure_collection()

    mock_client.get_collection.return_value = SimpleNamespace(
        config=SimpleNamespace(params=SimpleNamespace(vectors=SimpleNamespace(size=768, distance=Distance.DOT)))
    )
    with pytest.raises(QdrantServiceError, match="incompatible distance metric"):
        service.ensure_collection()

    mock_client.delete_collection.assert_not_called()


# --- Point ID Tests ---


def test_build_point_id_is_deterministic_unique_and_validates_inputs():
    doc_a = uuid.uuid4()
    doc_b = uuid.uuid4()
    run_1 = uuid.uuid4()
    run_2 = uuid.uuid4()

    p1 = build_point_id(doc_a, run_1, 0)
    p1_repeat = build_point_id(str(doc_a), str(run_1), 0)
    assert p1 == p1_repeat
    assert uuid.UUID(p1).version == 5

    assert build_point_id(doc_a, run_2, 0) != p1
    assert build_point_id(doc_b, run_1, 0) != p1
    assert build_point_id(doc_a, run_1, 1) != p1

    with pytest.raises(QdrantServiceError):
        build_point_id("not-a-uuid", run_1, 0)
    with pytest.raises(QdrantServiceError):
        build_point_id(doc_a, "", 0)
    with pytest.raises(QdrantServiceError):
        build_point_id(doc_a, run_1, -1)
    with pytest.raises(QdrantServiceError):
        build_point_id(doc_a, run_1, True)


# --- Upsert & Payload Tests ---


def test_upsert_embedded_chunks_payload_batching_and_idempotency():
    doc_id = str(uuid.uuid4())
    run_id = str(uuid.uuid4())
    items = _make_embedded_chunks(5, doc_id=doc_id)

    mock_client = MagicMock()
    mock_client.collection_exists.return_value = True
    mock_client.get_collection.return_value = SimpleNamespace(
        config=SimpleNamespace(params=SimpleNamespace(vectors=SimpleNamespace(size=768, distance=Distance.COSINE))),
        payload_schema={"document_id": {}, "ingestion_run_id": {}},
    )
    service = QdrantVectorStoreService(settings=Settings(_env_file=None), client=mock_client, batch_size=2)

    count1 = service.upsert_embedded_chunks(items, ingestion_run_id=run_id)
    count2 = service.upsert_embedded_chunks(items, ingestion_run_id=run_id)

    assert count1 == 5 and count2 == 5
    # 3 batches per call (2, 2, 1) x 2 calls = 6 upsert calls
    assert mock_client.upsert.call_count == 6
    first_batch_points = mock_client.upsert.call_args_list[0].kwargs["points"]
    repeat_batch_points = mock_client.upsert.call_args_list[3].kwargs["points"]

    assert len(first_batch_points) == 2
    assert [p.id for p in first_batch_points] == [p.id for p in repeat_batch_points]
    p0 = first_batch_points[0]
    assert len(p0.vector) == 768
    assert p0.payload == {
        "document_id": doc_id,
        "ingestion_run_id": run_id,
        "filename": "lecture_3.pdf",
        "page_number": 1,
        "chunk_index": 0,
        "total_pages": 4,
        "text": "Chunk 0 text content.",
    }


def test_upsert_empty_input_and_failure_surfacing():
    mock_client = MagicMock()
    service = QdrantVectorStoreService(settings=Settings(_env_file=None), client=mock_client)
    run_id = str(uuid.uuid4())

    assert service.upsert_embedded_chunks([], ingestion_run_id=run_id) == 0
    mock_client.upsert.assert_not_called()
    mock_client.collection_exists.assert_not_called()

    mock_client.collection_exists.return_value = False
    mock_client.upsert.side_effect = RuntimeError("Qdrant write timeout")
    with pytest.raises(QdrantServiceError, match="Qdrant upsert failed"):
        service.upsert_embedded_chunks(_make_embedded_chunks(1), ingestion_run_id=run_id)


# --- Deletion Tests ---


def test_delete_by_document_id_and_by_document_and_run_filters():
    doc_id = uuid.uuid4()
    run_id = uuid.uuid4()
    mock_client = MagicMock()
    service = QdrantVectorStoreService(settings=Settings(_env_file=None), client=mock_client)

    service.delete_by_document_id(doc_id)
    sel_doc = mock_client.delete.call_args.kwargs["points_selector"]
    assert len(sel_doc.filter.must) == 1
    assert sel_doc.filter.must[0].key == "document_id"
    assert sel_doc.filter.must[0].match.value == str(doc_id)

    service.delete_by_document_and_run(doc_id, run_id)
    sel_run = mock_client.delete.call_args.kwargs["points_selector"]
    assert [(c.key, c.match.value) for c in sel_run.filter.must] == [
        ("document_id", str(doc_id)),
        ("ingestion_run_id", str(run_id)),
    ]


def test_delete_rejects_empty_or_invalid_ids():
    mock_client = MagicMock()
    service = QdrantVectorStoreService(settings=Settings(_env_file=None), client=mock_client)

    with pytest.raises(QdrantServiceError):
        service.delete_by_document_id("")
    with pytest.raises(QdrantServiceError):
        service.delete_by_document_and_run(uuid.uuid4(), "invalid-uuid")
    mock_client.delete.assert_not_called()


def test_upsert_batch_size_uses_settings_and_validates_positive():
    default_service = QdrantVectorStoreService(
        settings=Settings(_env_file=None),
        client=MagicMock(),
    )
    assert default_service.batch_size == 64

    custom_service = QdrantVectorStoreService(
        settings=Settings(_env_file=None, QDRANT_UPSERT_BATCH_SIZE=32),
        client=MagicMock(),
    )
    assert custom_service.batch_size == 32

    with pytest.raises(QdrantServiceError, match="QDRANT_UPSERT_BATCH_SIZE"):
        QdrantVectorStoreService(
            settings=Settings(_env_file=None, QDRANT_UPSERT_BATCH_SIZE=0),
            client=MagicMock(),
        )


@pytest.mark.parametrize(
    "bad_vector",
    [
        [1.0] * 512,
        [float("nan")] + [0.0] * 767,
        [float("inf")] + [0.0] * 767,
        [float("-inf")] + [0.0] * 767,
        [0.0] * 768,
    ],
)
def test_upsert_rejects_invalid_vectors_before_qdrant_calls(bad_vector: list[float]):
    doc_id = str(uuid.uuid4())
    run_id = str(uuid.uuid4())
    bad_item = EmbeddedChunk(
        chunk=TextChunk(
            document_id=doc_id,
            filename="lecture_3.pdf",
            page_number=1,
            chunk_index=0,
            total_pages=1,
            text="Sample text.",
        ),
        vector=bad_vector,
    )
    mock_client = MagicMock()
    service = QdrantVectorStoreService(settings=Settings(_env_file=None), client=mock_client)

    with pytest.raises(QdrantServiceError):
        service.upsert_embedded_chunks([bad_item], ingestion_run_id=run_id)

    mock_client.collection_exists.assert_not_called()
    mock_client.upsert.assert_not_called()


def test_upsert_partial_batch_failure_raises_clear_error():
    doc_id = str(uuid.uuid4())
    run_id = str(uuid.uuid4())
    items = _make_embedded_chunks(4, doc_id=doc_id)

    mock_client = MagicMock()
    mock_client.collection_exists.return_value = True
    mock_client.get_collection.return_value = SimpleNamespace(
        config=SimpleNamespace(params=SimpleNamespace(vectors=SimpleNamespace(size=768, distance=Distance.COSINE))),
        payload_schema={"document_id": {}, "ingestion_run_id": {}},
    )
    mock_client.upsert.side_effect = [SimpleNamespace(status="completed"), RuntimeError("Batch 2 timeout")]
    service = QdrantVectorStoreService(settings=Settings(_env_file=None), client=mock_client, batch_size=2)

    with pytest.raises(QdrantServiceError, match="Qdrant upsert failed"):
        service.upsert_embedded_chunks(items, ingestion_run_id=run_id)

    assert mock_client.upsert.call_count == 2
    mock_client.delete.assert_not_called()


def test_ensure_collection_creates_missing_payload_indexes_without_recreating():
    mock_client = MagicMock()
    mock_client.collection_exists.return_value = True
    mock_client.get_collection.return_value = SimpleNamespace(
        config=SimpleNamespace(params=SimpleNamespace(vectors=SimpleNamespace(size=768, distance=Distance.COSINE))),
        payload_schema={"document_id": {}},
    )
    service = QdrantVectorStoreService(settings=Settings(_env_file=None), client=mock_client)

    service.ensure_collection()

    mock_client.create_collection.assert_not_called()
    mock_client.create_payload_index.assert_called_once()
    assert mock_client.create_payload_index.call_args.kwargs["field_name"] == "ingestion_run_id"
    assert mock_client.create_payload_index.call_args.kwargs["field_schema"] == PayloadSchemaType.KEYWORD


def test_delete_failures_surface_qdrant_service_error():
    mock_client = MagicMock()
    mock_client.delete.side_effect = RuntimeError("Qdrant delete failed remotely")
    service = QdrantVectorStoreService(settings=Settings(_env_file=None), client=mock_client)

    with pytest.raises(QdrantServiceError, match="Qdrant delete failed"):
        service.delete_by_document_id(uuid.uuid4())

    with pytest.raises(QdrantServiceError, match="Qdrant delete failed"):
        service.delete_by_document_and_run(uuid.uuid4(), uuid.uuid4())


def test_delete_other_runs_uses_must_and_must_not_filter_with_wait_true():
    doc_id = uuid.uuid4()
    active_run = uuid.uuid4()
    mock_client = MagicMock()
    service = QdrantVectorStoreService(settings=Settings(_env_file=None), client=mock_client)

    service.delete_other_runs(doc_id, keep_ingestion_run_id=active_run)

    call_kwargs = mock_client.delete.call_args.kwargs
    assert call_kwargs["wait"] is True
    sel = call_kwargs["points_selector"]
    assert [(c.key, c.match.value) for c in sel.filter.must] == [("document_id", str(doc_id))]
    assert [(c.key, c.match.value) for c in sel.filter.must_not] == [("ingestion_run_id", str(active_run))]


def test_upsert_invokes_on_batch_complete_callback():
    items = _make_embedded_chunks(5)
    callbacks = []
    mock_client = MagicMock()
    mock_client.collection_exists.return_value = True
    mock_client.get_collection.return_value = SimpleNamespace(
        config=SimpleNamespace(params=SimpleNamespace(vectors=SimpleNamespace(size=768, distance=Distance.COSINE))),
        payload_schema={"document_id": {}, "ingestion_run_id": {}},
    )
    service = QdrantVectorStoreService(settings=Settings(_env_file=None), client=mock_client, batch_size=2)
    service.upsert_embedded_chunks(
        items,
        ingestion_run_id=uuid.uuid4(),
        on_batch_complete=lambda: callbacks.append("up"),
    )
    assert callbacks == ["up", "up", "up"]


# --- Retrieval Tests (Phase 2.5 Step 3) ---


def test_search_similar_chunks_top_k_match_any_filter_and_valid_pair():
    doc_a = uuid.uuid4()
    run_a = uuid.uuid4()
    doc_b = uuid.uuid4()
    run_b = uuid.uuid4()
    active_runs = {doc_a: run_a, doc_b: run_b}

    mock_client = MagicMock()
    mock_client.query_points.return_value = SimpleNamespace(
        points=[
            SimpleNamespace(
                id="pt-1",
                score=0.91,
                payload={
                    "document_id": str(doc_a),
                    "ingestion_run_id": str(run_a),
                    "filename": "lec3.pdf",
                    "page_number": 19,
                    "chunk_index": 2,
                    "total_pages": 32,
                    "text": "XCON saved $25 million for DEC.",
                },
            ),
            SimpleNamespace(
                id="pt-2",
                score=0.84,
                payload={
                    "document_id": str(doc_b),
                    "ingestion_run_id": str(run_b),
                    "filename": "lec4.pdf",
                    "page_number": 49,
                    "chunk_index": 5,
                    "total_pages": 64,
                    "text": "K-Fold splits data into K equal parts.",
                },
            ),
        ]
    )
    service = QdrantVectorStoreService(settings=Settings(_env_file=None, RAG_TOP_K=5), client=mock_client)
    hits = service.search_similar_chunks([1.0] + [0.0] * 767, active_runs=active_runs)

    assert len(hits) == 2
    assert hits[0].filename == "lec3.pdf" and hits[0].page_number == 19 and hits[0].score == 0.91
    assert hits[1].filename == "lec4.pdf" and hits[1].chunk_index == 5

    kw = mock_client.query_points.call_args.kwargs
    assert kw["collection_name"] == "document_chunks"
    assert kw["limit"] == 5
    assert kw["with_payload"] is True
    cond = kw["query_filter"].must[0]
    assert cond.key == "ingestion_run_id"
    assert isinstance(cond.match, MatchAny)
    assert set(cond.match.any) == {str(run_a), str(run_b)}


def test_search_similar_chunks_skips_mismatched_pairs_and_invalid_citation_fields(caplog):
    doc_a = uuid.uuid4()
    run_a = uuid.uuid4()
    doc_b = uuid.uuid4()
    run_b = uuid.uuid4()
    other_doc = uuid.uuid4()
    active_runs = {doc_a: run_a, doc_b: run_b}

    mock_client = MagicMock()
    mock_client.query_points.return_value = SimpleNamespace(
        points=[
            # Mismatched: doc_a's chunk tagged with doc_b's run_id
            SimpleNamespace(
                id="bad-pair",
                score=0.95,
                payload={
                    "document_id": str(doc_a),
                    "ingestion_run_id": str(run_b),
                    "filename": "lec3.pdf",
                    "page_number": 1,
                    "chunk_index": 0,
                    "text": "Mismatched pair.",
                },
            ),
            # Unknown document_id not in active_runs
            SimpleNamespace(
                id="unknown-doc",
                score=0.90,
                payload={
                    "document_id": str(other_doc),
                    "ingestion_run_id": str(run_a),
                    "filename": "deleted.pdf",
                    "page_number": 1,
                    "chunk_index": 0,
                    "text": "Deleted doc.",
                },
            ),
            # Missing / invalid citation fields (bool page_number, empty text, missing filename)
            SimpleNamespace(
                id="bad-page",
                score=0.88,
                payload={
                    "document_id": str(doc_a),
                    "ingestion_run_id": str(run_a),
                    "filename": "lec3.pdf",
                    "page_number": True,
                    "chunk_index": 0,
                    "text": "Bool page.",
                },
            ),
            SimpleNamespace(
                id="empty-text",
                score=0.87,
                payload={
                    "document_id": str(doc_a),
                    "ingestion_run_id": str(run_a),
                    "filename": "lec3.pdf",
                    "page_number": 2,
                    "chunk_index": 1,
                    "text": "   ",
                },
            ),
            # Valid hit
            SimpleNamespace(
                id="valid-hit",
                score=0.80,
                payload={
                    "document_id": str(doc_a),
                    "ingestion_run_id": str(run_a),
                    "filename": "lec3.pdf",
                    "page_number": 3,
                    "chunk_index": 2,
                    "total_pages": 32,
                    "text": "Valid grounded chunk.",
                },
            ),
        ]
    )
    service = QdrantVectorStoreService(settings=Settings(_env_file=None), client=mock_client)
    with caplog.at_level("WARNING"):
        hits = service.search_similar_chunks([1.0] + [0.0] * 767, active_runs=active_runs)

    assert len(hits) == 1
    assert hits[0].text == "Valid grounded chunk."
    assert "mismatched" in caplog.text.lower()


def test_search_similar_chunks_empty_runs_empty_results_and_qdrant_error():
    mock_client = MagicMock()
    service = QdrantVectorStoreService(settings=Settings(_env_file=None), client=mock_client)

    # Empty active_runs returns [] with 0 Qdrant calls
    assert service.search_similar_chunks([1.0] + [0.0] * 767, active_runs={}) == []
    mock_client.query_points.assert_not_called()

    # Empty Qdrant response returns []
    mock_client.query_points.return_value = SimpleNamespace(points=[])
    assert service.search_similar_chunks([1.0] + [0.0] * 767, active_runs={uuid.uuid4(): uuid.uuid4()}) == []

    # Qdrant error surfaces QdrantServiceError
    mock_client.query_points.side_effect = ConnectionError("Qdrant unavailable")
    with pytest.raises(QdrantServiceError, match="Qdrant search failed"):
        service.search_similar_chunks([1.0] + [0.0] * 767, active_runs={uuid.uuid4(): uuid.uuid4()})
