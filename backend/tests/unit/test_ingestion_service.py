from types import SimpleNamespace
from unittest.mock import MagicMock, patch
import uuid

import pymupdf
import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import Session, sessionmaker

from app.core.config import Settings
from app.database.session import Base
from app.models.document import DocumentStatus
from app.repositories.document_repository import DocumentRepository
from app.services.chunking_service import ChunkingService
from app.services.embedding_service import EmbeddingServiceError, EmbeddedChunk
from app.services.ingestion_service import IngestionError, IngestionService
from app.services.pdf_extraction_service import PdfExtractionService
from app.services.qdrant_service import QdrantServiceError
from app.services.storage_service import StorageServiceError


def _create_in_memory_session() -> Session:
    engine = create_engine("sqlite:///:memory:")
    Base.metadata.create_all(bind=engine)
    session_factory = sessionmaker(bind=engine, autocommit=False, autoflush=False)
    return session_factory()


def _build_pdf_bytes(pages: list[str]) -> bytes:
    with pymupdf.open() as doc:
        for text in pages:
            page = doc.new_page()
            if text:
                page.insert_text((72, 72), text)
        return doc.tobytes()


def _seed_uploaded_document(db: Session, *, filename: str = "lecture_3.pdf") -> uuid.UUID:
    doc_id = uuid.uuid4()
    DocumentRepository.create_uploading(
        db,
        document_id=doc_id,
        filename=filename,
        storage_bucket="rag-documents-dev",
        file_size_bytes=1024,
    )
    DocumentRepository.mark_uploaded(
        db,
        doc_id,
        storage_path=f"documents/{doc_id}/{filename}",
    )
    return doc_id


def _make_mock_embedder():
    mock_embedder = MagicMock()

    def _embed(chunks, *, on_batch_complete=None):
        res = [EmbeddedChunk(chunk=c, vector=[1.0] + [0.0] * 767) for c in chunks]
        if on_batch_complete is not None:
            on_batch_complete()
        return res

    mock_embedder.embed_chunks.side_effect = _embed
    return mock_embedder


def _make_mock_qdrant(event_log: list[str] | None = None):
    mock_qdrant = MagicMock()

    def _upsert(embedded_chunks, *, ingestion_run_id, on_batch_complete=None):
        if event_log is not None:
            event_log.append(f"upsert:{ingestion_run_id}")
        if on_batch_complete is not None:
            on_batch_complete()
        return len(embedded_chunks)

    def _delete_other(document_id, *, keep_ingestion_run_id):
        if event_log is not None:
            event_log.append(f"delete_other:{keep_ingestion_run_id}")

    mock_qdrant.upsert_embedded_chunks.side_effect = _upsert
    mock_qdrant.delete_other_runs.side_effect = _delete_other
    return mock_qdrant


def test_ingest_document_first_time_success():
    db = _create_in_memory_session()
    doc_id = _seed_uploaded_document(db)
    run_id = uuid.uuid4()
    pdf_bytes = _build_pdf_bytes(["Page 1 content on ML.", "Page 2 content on RAG."])

    mock_storage = MagicMock()
    mock_storage.download_pdf.return_value = pdf_bytes
    mock_embedder = _make_mock_embedder()
    mock_qdrant = _make_mock_qdrant()

    service = IngestionService(
        settings=Settings(_env_file=None),
        storage_service=mock_storage,
        extraction_service=PdfExtractionService(),
        chunking_service=ChunkingService(settings=Settings(_env_file=None)),
        embedding_service=mock_embedder,
        qdrant_service=mock_qdrant,
    )

    result = service.ingest_document(db, doc_id, ingestion_run_id=run_id)

    assert result.claimed is True
    assert result.status == DocumentStatus.INDEXED.value
    assert result.page_count == 2
    assert result.chunk_count == 2
    assert result.cleanup_warning is None

    doc = DocumentRepository.get_by_id(db, doc_id)
    assert doc is not None
    assert doc.status == DocumentStatus.INDEXED.value
    assert doc.page_count == 2
    assert doc.chunk_count == 2
    assert doc.active_ingestion_run_id == run_id
    assert doc.processing_heartbeat_at is None

    mock_qdrant.upsert_embedded_chunks.assert_called_once()
    mock_qdrant.delete_other_runs.assert_called_once_with(doc_id, keep_ingestion_run_id=run_id)
    db.close()


def test_reindex_activates_db_before_deleting_old_vectors():
    db = _create_in_memory_session()
    doc_id = _seed_uploaded_document(db)
    old_run = uuid.uuid4()
    new_run = uuid.uuid4()
    DocumentRepository.mark_indexed(
        db,
        doc_id,
        page_count=1,
        chunk_count=1,
        active_ingestion_run_id=old_run,
    )

    events: list[str] = []
    mock_storage = MagicMock()
    mock_storage.download_pdf.return_value = _build_pdf_bytes(["Updated slide content."])
    mock_embedder = _make_mock_embedder()
    mock_qdrant = _make_mock_qdrant(event_log=events)

    orig_mark_indexed = DocumentRepository.mark_indexed

    def _wrapped_mark_indexed(*args, **kwargs):
        events.append(f"mark_indexed:{kwargs.get('active_ingestion_run_id')}")
        return orig_mark_indexed(*args, **kwargs)

    service = IngestionService(
        settings=Settings(_env_file=None),
        storage_service=mock_storage,
        extraction_service=PdfExtractionService(),
        chunking_service=ChunkingService(settings=Settings(_env_file=None)),
        embedding_service=mock_embedder,
        qdrant_service=mock_qdrant,
    )

    with patch.object(DocumentRepository, "mark_indexed", side_effect=_wrapped_mark_indexed):
        result = service.ingest_document(db, doc_id, ingestion_run_id=new_run)

    assert result.status == DocumentStatus.INDEXED.value
    assert events == [
        f"upsert:{new_run}",
        f"mark_indexed:{new_run}",
        f"delete_other:{new_run}",
    ]
    doc = DocumentRepository.get_by_id(db, doc_id)
    assert doc is not None and doc.active_ingestion_run_id == new_run
    db.close()


def test_ingest_skips_safely_when_claim_fails():
    db = _create_in_memory_session()
    doc_id = _seed_uploaded_document(db)
    DocumentRepository.claim_for_processing(db, doc_id)

    mock_storage = MagicMock()
    mock_storage.download_pdf.return_value = _build_pdf_bytes(["Valid page."])
    mock_qdrant = _make_mock_qdrant()
    service = IngestionService(
        settings=Settings(_env_file=None),
        storage_service=mock_storage,
        embedding_service=_make_mock_embedder(),
        qdrant_service=mock_qdrant,
    )

    result = service.ingest_document(db, doc_id)
    assert result.claimed is False
    assert result.status == "skipped"
    mock_storage.download_pdf.assert_not_called()
    mock_qdrant.upsert_embedded_chunks.assert_not_called()
    db.close()


@pytest.mark.parametrize(
    "failing_stage",
    ["download", "extraction", "chunking", "embedding", "qdrant_upsert"],
)
def test_pre_activation_failures_mark_failed_and_preserve_previous_active_run(failing_stage: str):
    db = _create_in_memory_session()
    doc_id = _seed_uploaded_document(db)
    old_run = uuid.uuid4()
    new_run = uuid.uuid4()
    DocumentRepository.mark_indexed(
        db,
        doc_id,
        page_count=1,
        chunk_count=1,
        active_ingestion_run_id=old_run,
    )

    mock_storage = MagicMock()
    mock_storage.download_pdf.return_value = _build_pdf_bytes(["Valid page text."])
    mock_extractor = PdfExtractionService()
    mock_chunker = ChunkingService(settings=Settings(_env_file=None))
    mock_embedder = _make_mock_embedder()
    mock_qdrant = _make_mock_qdrant()

    if failing_stage == "download":
        mock_storage.download_pdf.side_effect = StorageServiceError("Supabase down")
    elif failing_stage == "extraction":
        mock_storage.download_pdf.return_value = b"not a pdf"
    elif failing_stage == "chunking":
        mock_chunker = MagicMock()
        mock_chunker.chunk_extracted_pdf.return_value = []
    elif failing_stage == "embedding":
        mock_embedder.embed_chunks.side_effect = EmbeddingServiceError("Gemini quota exhausted")
    elif failing_stage == "qdrant_upsert":
        mock_qdrant.upsert_embedded_chunks.side_effect = QdrantServiceError("Qdrant write failed")

    service = IngestionService(
        settings=Settings(_env_file=None),
        storage_service=mock_storage,
        extraction_service=mock_extractor,
        chunking_service=mock_chunker,
        embedding_service=mock_embedder,
        qdrant_service=mock_qdrant,
    )

    with pytest.raises(IngestionError):
        service.ingest_document(db, doc_id, ingestion_run_id=new_run)

    doc = DocumentRepository.get_by_id(db, doc_id)
    assert doc is not None
    assert doc.status == DocumentStatus.FAILED.value
    assert doc.active_ingestion_run_id == old_run
    assert doc.processing_heartbeat_at is None
    mock_qdrant.delete_other_runs.assert_not_called()
    if failing_stage == "qdrant_upsert":
        mock_qdrant.delete_by_document_and_run.assert_called_once_with(doc_id, new_run)
    db.close()


def test_heartbeat_failure_aborts_ingestion_and_preserves_old_run():
    db = _create_in_memory_session()
    doc_id = _seed_uploaded_document(db)
    old_run = uuid.uuid4()
    DocumentRepository.mark_indexed(db, doc_id, page_count=1, chunk_count=1, active_ingestion_run_id=old_run)

    mock_storage = MagicMock()
    mock_storage.download_pdf.return_value = _build_pdf_bytes(["Valid page."])
    mock_qdrant = _make_mock_qdrant()
    service = IngestionService(
        settings=Settings(_env_file=None),
        storage_service=mock_storage,
        embedding_service=_make_mock_embedder(),
        qdrant_service=mock_qdrant,
    )

    with patch.object(DocumentRepository, "update_processing_heartbeat", return_value=False):
        with pytest.raises(IngestionError, match="heartbeat"):
            service.ingest_document(db, doc_id)

    doc = DocumentRepository.get_by_id(db, doc_id)
    assert doc is not None
    assert doc.status == DocumentStatus.FAILED.value
    assert doc.active_ingestion_run_id == old_run
    mock_qdrant.upsert_embedded_chunks.assert_not_called()
    mock_qdrant.delete_other_runs.assert_not_called()
    db.close()


def test_db_activation_failure_rolls_back_new_run_and_preserves_old_run():
    db = _create_in_memory_session()
    doc_id = _seed_uploaded_document(db)
    old_run = uuid.uuid4()
    new_run = uuid.uuid4()
    DocumentRepository.mark_indexed(db, doc_id, page_count=1, chunk_count=1, active_ingestion_run_id=old_run)

    mock_storage = MagicMock()
    mock_storage.download_pdf.return_value = _build_pdf_bytes(["Valid page."])
    mock_qdrant = _make_mock_qdrant()
    service = IngestionService(
        settings=Settings(_env_file=None),
        storage_service=mock_storage,
        embedding_service=_make_mock_embedder(),
        qdrant_service=mock_qdrant,
    )

    with patch.object(DocumentRepository, "mark_indexed", side_effect=RuntimeError("DB commit failed")):
        with pytest.raises(IngestionError, match="DB commit failed"):
            service.ingest_document(db, doc_id, ingestion_run_id=new_run)

    mock_qdrant.delete_by_document_and_run.assert_called_once_with(doc_id, new_run)
    mock_qdrant.delete_other_runs.assert_not_called()
    doc = DocumentRepository.get_by_id(db, doc_id)
    assert doc is not None
    assert doc.status == DocumentStatus.FAILED.value
    assert doc.active_ingestion_run_id == old_run
    db.close()


def test_post_activation_cleanup_failure_keeps_document_indexed_and_never_deletes_new_run():
    db = _create_in_memory_session()
    doc_id = _seed_uploaded_document(db)
    old_run = uuid.uuid4()
    new_run = uuid.uuid4()
    DocumentRepository.mark_indexed(db, doc_id, page_count=1, chunk_count=1, active_ingestion_run_id=old_run)

    mock_storage = MagicMock()
    mock_storage.download_pdf.return_value = _build_pdf_bytes(["Valid page."])
    mock_qdrant = _make_mock_qdrant()
    mock_qdrant.delete_other_runs.side_effect = QdrantServiceError("Cleanup timeout")
    service = IngestionService(
        settings=Settings(_env_file=None),
        storage_service=mock_storage,
        embedding_service=_make_mock_embedder(),
        qdrant_service=mock_qdrant,
    )

    with patch.object(DocumentRepository, "mark_failed") as mock_mark_failed:
        result = service.ingest_document(db, doc_id, ingestion_run_id=new_run)

    assert result.status == DocumentStatus.INDEXED.value
    assert result.cleanup_warning is not None and "Cleanup timeout" in result.cleanup_warning
    mock_mark_failed.assert_not_called()
    mock_qdrant.delete_by_document_and_run.assert_not_called()

    doc = DocumentRepository.get_by_id(db, doc_id)
    assert doc is not None
    assert doc.status == DocumentStatus.INDEXED.value
    assert doc.active_ingestion_run_id == new_run
    db.close()


def test_ingest_forwards_document_storage_bucket_instead_of_default():
    db = _create_in_memory_session()
    doc_id = uuid.uuid4()
    custom_bucket = "rag-documents-archive"
    storage_path = f"documents/{doc_id}/archive_lec.pdf"
    DocumentRepository.create_uploading(
        db,
        document_id=doc_id,
        filename="archive_lec.pdf",
        storage_bucket=custom_bucket,
        file_size_bytes=1024,
    )
    DocumentRepository.mark_uploaded(db, doc_id, storage_path=storage_path)

    mock_storage = MagicMock()
    mock_storage.download_pdf.return_value = _build_pdf_bytes(["Archived PDF text."])
    service = IngestionService(
        settings=Settings(_env_file=None, SUPABASE_STORAGE_BUCKET="rag-documents-dev"),
        storage_service=mock_storage,
        embedding_service=_make_mock_embedder(),
        qdrant_service=_make_mock_qdrant(),
    )

    result = service.ingest_document(db, doc_id)
    assert result.status == DocumentStatus.INDEXED.value
    mock_storage.download_pdf.assert_called_once_with(storage_path, bucket=custom_bucket)
    db.close()


def test_heartbeat_failure_after_qdrant_upsert_cleans_only_new_run():
    db = _create_in_memory_session()
    doc_id = _seed_uploaded_document(db)
    old_run = uuid.uuid4()
    new_run = uuid.uuid4()
    DocumentRepository.mark_indexed(
        db,
        doc_id,
        page_count=1,
        chunk_count=1,
        active_ingestion_run_id=old_run,
    )

    mock_storage = MagicMock()
    mock_storage.download_pdf.return_value = _build_pdf_bytes(["Valid page."])
    mock_qdrant = _make_mock_qdrant()
    service = IngestionService(
        settings=Settings(_env_file=None),
        storage_service=mock_storage,
        embedding_service=_make_mock_embedder(),
        qdrant_service=mock_qdrant,
    )

    # Succeed after download, extraction, embedding_batch, embedding, qdrant_upsert_batch; fail on 6th (after qdrant_upsert)
    with patch.object(
        DocumentRepository,
        "update_processing_heartbeat",
        side_effect=[True, True, True, True, True, False],
    ), patch.object(DocumentRepository, "mark_indexed") as mock_mark_indexed:
        with pytest.raises(IngestionError, match="qdrant_upsert"):
            service.ingest_document(db, doc_id, ingestion_run_id=new_run)

    mock_mark_indexed.assert_not_called()
    mock_qdrant.delete_by_document_and_run.assert_called_once_with(doc_id, new_run)
    mock_qdrant.delete_other_runs.assert_not_called()
    doc = DocumentRepository.get_by_id(db, doc_id)
    assert doc is not None
    assert doc.status == DocumentStatus.FAILED.value
    assert doc.active_ingestion_run_id == old_run
    db.close()


def test_failed_run_cleanup_failure_does_not_mask_original_ingestion_error(caplog):
    db = _create_in_memory_session()
    doc_id = _seed_uploaded_document(db)
    old_run = uuid.uuid4()
    new_run = uuid.uuid4()
    DocumentRepository.mark_indexed(
        db,
        doc_id,
        page_count=1,
        chunk_count=1,
        active_ingestion_run_id=old_run,
    )

    mock_storage = MagicMock()
    mock_storage.download_pdf.return_value = _build_pdf_bytes(["Valid page."])
    mock_qdrant = _make_mock_qdrant()
    mock_qdrant.upsert_embedded_chunks.side_effect = QdrantServiceError("Original Qdrant upsert failure")
    mock_qdrant.delete_by_document_and_run.side_effect = QdrantServiceError("Secondary cleanup failure")
    service = IngestionService(
        settings=Settings(_env_file=None),
        storage_service=mock_storage,
        embedding_service=_make_mock_embedder(),
        qdrant_service=mock_qdrant,
    )

    with caplog.at_level("WARNING"):
        with pytest.raises(IngestionError, match="Original Qdrant upsert failure"):
            service.ingest_document(db, doc_id, ingestion_run_id=new_run)

    assert "Secondary cleanup failure" in caplog.text
    doc = DocumentRepository.get_by_id(db, doc_id)
    assert doc is not None
    assert doc.status == DocumentStatus.FAILED.value
    assert doc.active_ingestion_run_id == old_run
    assert "Original Qdrant upsert failure" in (doc.error_message or "")
    db.close()


def test_already_claimed_rejects_stale_or_superseded_claim_id():
    db = _create_in_memory_session()
    doc_id = _seed_uploaded_document(db)
    claimed = DocumentRepository.claim_for_processing(db, doc_id)
    assert claimed is not None
    stale_claim = uuid.uuid4()

    mock_storage = MagicMock()
    mock_storage.download_pdf.return_value = _build_pdf_bytes(["Valid page."])
    mock_qdrant = _make_mock_qdrant()
    service = IngestionService(
        settings=Settings(_env_file=None),
        storage_service=mock_storage,
        embedding_service=_make_mock_embedder(),
        qdrant_service=mock_qdrant,
    )

    res = service.ingest_document(
        db,
        doc_id,
        already_claimed=True,
        expected_claim_id=stale_claim,
    )
    assert res.claimed is False
    assert res.status == "skipped"
    mock_storage.download_pdf.assert_not_called()
    mock_qdrant.upsert_embedded_chunks.assert_not_called()

    # Valid claim proceeds and clears processing_claim_id on activation
    res_ok = service.ingest_document(
        db,
        doc_id,
        already_claimed=True,
        expected_claim_id=claimed.processing_claim_id,
    )
    assert res_ok.claimed is True
    assert res_ok.status == DocumentStatus.INDEXED.value
    doc = DocumentRepository.get_by_id(db, doc_id)
    assert doc is not None and doc.processing_claim_id is None
    db.close()


def test_delayed_upload_task_skips_when_upload_token_invalidated_by_failed_delete():
    db = _create_in_memory_session()
    doc_id = uuid.uuid4()
    upload_token = uuid.uuid4()
    DocumentRepository.create_uploading(
        db,
        document_id=doc_id,
        filename="race.pdf",
        storage_bucket="rag-documents-dev",
        file_size_bytes=512,
        processing_claim_id=upload_token,
    )
    DocumentRepository.mark_uploaded(
        db,
        doc_id,
        storage_path=f"documents/{doc_id}/race.pdf",
        expected_claim_id=upload_token,
    )

    # DELETE claims the document and fails before deleting DB row
    del_claim = DocumentRepository.claim_for_processing(
        db,
        doc_id,
        allowed_statuses=(DocumentStatus.UPLOADED.value, DocumentStatus.INDEXED.value, DocumentStatus.FAILED.value),
    )
    assert del_claim is not None
    DocumentRepository.mark_failed(
        db,
        doc_id,
        error_message="Storage delete failed",
        expected_claim_id=del_claim.processing_claim_id,
    )

    mock_storage = MagicMock()
    mock_storage.download_pdf.return_value = _build_pdf_bytes(["Valid page."])
    mock_qdrant = _make_mock_qdrant()
    service = IngestionService(
        settings=Settings(_env_file=None),
        storage_service=mock_storage,
        embedding_service=_make_mock_embedder(),
        qdrant_service=mock_qdrant,
    )

    res = service.ingest_document(
        db,
        doc_id,
        already_claimed=False,
        expected_claim_id=upload_token,
    )
    assert res.claimed is False
    assert res.status == "skipped"
    mock_storage.download_pdf.assert_not_called()
    doc = DocumentRepository.get_by_id(db, doc_id)
    assert doc is not None and doc.status == DocumentStatus.FAILED.value
    db.close()
