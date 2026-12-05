from datetime import datetime, timedelta, timezone
import uuid

from pydantic import ValidationError
import pytest

from sqlalchemy import create_engine
from sqlalchemy.orm import Session, sessionmaker

from app.core.config import Settings
from app.database.session import Base
from app.models.document import DocumentStatus
from app.repositories.document_repository import DocumentRepository


def _create_in_memory_session() -> Session:
    engine = create_engine("sqlite:///:memory:")
    Base.metadata.create_all(bind=engine)
    session_factory = sessionmaker(bind=engine, autocommit=False, autoflush=False)
    return session_factory()


def test_settings_parses_empty_optional_fields_as_none():
    settings = Settings(
        CHUNK_SIZE="",
        CHUNK_OVERLAP="",
        RAG_SCORE_THRESHOLD="",
    )
    assert settings.CHUNK_SIZE is None
    assert settings.CHUNK_OVERLAP is None
    assert settings.RAG_SCORE_THRESHOLD is None


def test_document_repository_full_success_lifecycle():
    db = _create_in_memory_session()
    doc_id = uuid.uuid4()

    created = DocumentRepository.create_uploading(
        db,
        document_id=doc_id,
        filename="ml_notes.pdf",
        storage_bucket="rag-documents-dev",
        file_size_bytes=1024,
    )
    assert created.status == DocumentStatus.UPLOADING.value
    assert created.has_stored_file is False
    assert created.storage_path is None

    uploaded = DocumentRepository.mark_uploaded(
        db,
        doc_id,
        storage_path=f"documents/{doc_id}/ml_notes.pdf",
    )
    assert uploaded.status == DocumentStatus.UPLOADED.value
    assert uploaded.has_stored_file is True

    processing = DocumentRepository.mark_processing(db, doc_id)
    assert processing.status == DocumentStatus.PROCESSING.value

    indexed = DocumentRepository.mark_indexed(
        db,
        doc_id,
        page_count=12,
        chunk_count=34,
    )
    assert indexed.status == DocumentStatus.INDEXED.value
    assert indexed.page_count == 12
    assert indexed.chunk_count == 34

    fetched = DocumentRepository.get_by_id(db, doc_id)
    assert fetched is not None
    assert fetched.id == doc_id
    assert len(DocumentRepository.list_all(db)) == 1
    db.close()


def test_document_repository_failed_lifecycle_with_and_without_clear_storage():
    db = _create_in_memory_session()
    doc_retryable = uuid.uuid4()
    doc_invalid = uuid.uuid4()

    DocumentRepository.create_uploading(
        db,
        document_id=doc_retryable,
        filename="valid.pdf",
        storage_bucket="rag-documents-dev",
        file_size_bytes=2048,
    )
    DocumentRepository.mark_uploaded(
        db,
        doc_retryable,
        storage_path=f"documents/{doc_retryable}/valid.pdf",
    )
    failed_retryable = DocumentRepository.mark_failed(
        db,
        doc_retryable,
        error_message="Gemini rate limit",
        clear_storage=False,
    )
    assert failed_retryable.status == DocumentStatus.FAILED.value
    assert failed_retryable.has_stored_file is True
    assert failed_retryable.storage_path is not None

    DocumentRepository.create_uploading(
        db,
        document_id=doc_invalid,
        filename="scanned.pdf",
        storage_bucket="rag-documents-dev",
        file_size_bytes=512,
    )
    DocumentRepository.mark_uploaded(
        db,
        doc_invalid,
        storage_path=f"documents/{doc_invalid}/scanned.pdf",
    )
    failed_invalid = DocumentRepository.mark_failed(
        db,
        doc_invalid,
        error_message="No extractable text",
        clear_storage=True,
    )
    assert failed_invalid.status == DocumentStatus.FAILED.value
    assert failed_invalid.has_stored_file is False
    assert failed_invalid.storage_path is None
    db.close()


def test_settings_phase_2_4_defaults():
    settings = Settings(_env_file=None)
    assert settings.CHUNK_SIZE == 300
    assert settings.CHUNK_OVERLAP == 50
    assert settings.STALE_PROCESSING_TIMEOUT_MINUTES == 15


def test_claim_for_processing_heartbeat_and_failed_preserves_active_run():
    db = _create_in_memory_session()
    doc_id = uuid.uuid4()
    run_1 = uuid.uuid4()
    t0 = datetime(2026, 12, 5, 10, 0, tzinfo=timezone.utc)

    DocumentRepository.create_uploading(
        db,
        document_id=doc_id,
        filename="lec3.pdf",
        storage_bucket="rag-documents-dev",
        file_size_bytes=2048,
    )
    DocumentRepository.mark_uploaded(db, doc_id, storage_path=f"documents/{doc_id}/lec3.pdf")

    claimed = DocumentRepository.claim_for_processing(db, doc_id, now=t0)
    assert claimed is not None
    assert claimed.status == DocumentStatus.PROCESSING.value
    assert claimed.processing_heartbeat_at is not None

    # Second concurrent claim must be rejected atomically
    second_claim = DocumentRepository.claim_for_processing(db, doc_id, now=t0)
    assert second_claim is None

    # Heartbeat refresh succeeds while processing
    assert DocumentRepository.update_processing_heartbeat(db, doc_id, now=t0 + timedelta(minutes=2)) is True

    indexed = DocumentRepository.mark_indexed(
        db,
        doc_id,
        page_count=32,
        chunk_count=140,
        active_ingestion_run_id=run_1,
    )
    assert indexed.active_ingestion_run_id == run_1
    assert indexed.processing_heartbeat_at is None

    # Re-index claim preserves run_1; failure during re-index also preserves run_1
    reclaimed = DocumentRepository.claim_for_processing(db, doc_id, now=t0 + timedelta(minutes=5))
    assert reclaimed is not None
    assert reclaimed.active_ingestion_run_id == run_1

    failed = DocumentRepository.mark_failed(db, doc_id, error_message="Gemini API error")
    assert failed.status == DocumentStatus.FAILED.value
    assert failed.active_ingestion_run_id == run_1
    assert failed.processing_heartbeat_at is None
    assert DocumentRepository.update_processing_heartbeat(db, doc_id) is False
    db.close()


def test_mark_stale_processing_as_failed_and_delete():
    db = _create_in_memory_session()
    stale_id = uuid.uuid4()
    active_id = uuid.uuid4()
    old_run = uuid.uuid4()
    now = datetime(2026, 12, 5, 12, 0, tzinfo=timezone.utc)

    for did in (stale_id, active_id):
        DocumentRepository.create_uploading(
            db,
            document_id=did,
            filename=f"{did}.pdf",
            storage_bucket="rag-documents-dev",
            file_size_bytes=512,
        )
        DocumentRepository.mark_uploaded(db, did, storage_path=f"documents/{did}/doc.pdf")

    DocumentRepository.mark_indexed(
        db,
        stale_id,
        page_count=5,
        chunk_count=10,
        active_ingestion_run_id=old_run,
    )
    DocumentRepository.claim_for_processing(db, stale_id, now=now - timedelta(minutes=20))
    DocumentRepository.claim_for_processing(db, active_id, now=now - timedelta(minutes=5))

    stale_marked = DocumentRepository.mark_stale_processing_as_failed(
        db,
        timeout_minutes=15,
        now=now,
    )
    assert stale_marked == [stale_id]

    stale_doc = DocumentRepository.get_by_id(db, stale_id)
    active_doc = DocumentRepository.get_by_id(db, active_id)
    assert stale_doc is not None and stale_doc.status == DocumentStatus.FAILED.value
    assert stale_doc.active_ingestion_run_id == old_run
    assert stale_doc.processing_heartbeat_at is None
    assert active_doc is not None and active_doc.status == DocumentStatus.PROCESSING.value

    assert DocumentRepository.delete(db, stale_id) is True
    assert DocumentRepository.get_by_id(db, stale_id) is None
    assert DocumentRepository.delete(db, stale_id) is False
    db.close()


def test_claim_ownership_guards_and_stale_uploading_recovery():
    db = _create_in_memory_session()
    settings = Settings(_env_file=None)
    assert settings.STALE_UPLOADING_TIMEOUT_MINUTES == 5

    doc_id = uuid.uuid4()
    upload_token = uuid.uuid4()
    wrong_token = uuid.uuid4()

    created = DocumentRepository.create_uploading(
        db,
        document_id=doc_id,
        filename="owned.pdf",
        storage_bucket="rag-documents-dev",
        file_size_bytes=512,
        processing_claim_id=upload_token,
    )
    assert created.processing_claim_id == upload_token

    # Mismatched expected_claim_id must fail mark_uploaded
    assert DocumentRepository.mark_uploaded(
        db,
        doc_id,
        storage_path=f"documents/{doc_id}/owned.pdf",
        expected_claim_id=wrong_token,
    ) is None

    uploaded = DocumentRepository.mark_uploaded(
        db,
        doc_id,
        storage_path=f"documents/{doc_id}/owned.pdf",
        expected_claim_id=upload_token,
    )
    assert uploaded is not None
    assert uploaded.status == DocumentStatus.UPLOADED.value
    assert uploaded.processing_claim_id == upload_token

    # Claim with matching upload token succeeds and assigns a new processing_claim_id
    claimed = DocumentRepository.claim_for_processing(
        db,
        doc_id,
        allowed_statuses=(DocumentStatus.UPLOADED.value,),
        required_current_claim_id=upload_token,
    )
    assert claimed is not None and claimed.processing_claim_id is not None
    active_claim = claimed.processing_claim_id

    # Stale/wrong claim cannot refresh heartbeat, mark_failed, mark_indexed, or delete
    assert DocumentRepository.update_processing_heartbeat(db, doc_id, expected_claim_id=wrong_token) is False
    assert DocumentRepository.update_processing_heartbeat(db, doc_id, expected_claim_id=active_claim) is True
    assert DocumentRepository.mark_failed(db, doc_id, error_message="stale", expected_claim_id=wrong_token) is None
    assert DocumentRepository.delete(db, doc_id, expected_claim_id=wrong_token) is False

    # Stale uploading recovery marks old uploading rows failed and preserves recent ones
    stale_up = uuid.uuid4()
    active_up = uuid.uuid4()
    now = datetime(2026, 12, 5, 14, 0, tzinfo=timezone.utc)
    DocumentRepository.create_uploading(
        db, document_id=stale_up, filename="s.pdf", storage_bucket="b", file_size_bytes=10, processing_claim_id=uuid.uuid4()
    )
    DocumentRepository.create_uploading(
        db, document_id=active_up, filename="a.pdf", storage_bucket="b", file_size_bytes=10, processing_claim_id=uuid.uuid4()
    )
    from sqlalchemy import update as sa_update
    from app.models.document import Document as DocModel
    db.execute(sa_update(DocModel).where(DocModel.id == stale_up).values(updated_at=now - timedelta(minutes=10)))
    db.execute(sa_update(DocModel).where(DocModel.id == active_up).values(updated_at=now - timedelta(minutes=1)))
    db.commit()

    marked = DocumentRepository.mark_stale_uploading_as_failed(db, timeout_minutes=5, now=now)
    assert marked == [stale_up]
    stale_doc = DocumentRepository.get_by_id(db, stale_up)
    assert stale_doc is not None and stale_doc.status == DocumentStatus.FAILED.value
    assert stale_doc.processing_claim_id is None
    active_doc = DocumentRepository.get_by_id(db, active_up)
    assert active_doc is not None and active_doc.status == DocumentStatus.UPLOADING.value

    assert DocumentRepository.delete(db, doc_id, expected_claim_id=active_claim) is True
    db.close()


def test_settings_phase_2_5_llm_defaults_and_temperature_validation():
    settings = Settings(_env_file=None)
    assert settings.GEMINI_LLM_MODEL == "gemini-3.5-flash-lite"
    assert settings.LLM_TEMPERATURE == 0.0

    assert Settings(_env_file=None, LLM_TEMPERATURE=2.0).LLM_TEMPERATURE == 2.0
    assert Settings(_env_file=None, LLM_TEMPERATURE=0.5).LLM_TEMPERATURE == 0.5

    with pytest.raises(ValidationError):
        Settings(_env_file=None, LLM_TEMPERATURE=-0.1)
    with pytest.raises(ValidationError):
        Settings(_env_file=None, LLM_TEMPERATURE=2.1)


def test_list_active_ingestion_runs_filters_and_preserves_valid_runs():
    db = _create_in_memory_session()
    doc_uploading = uuid.uuid4()
    doc_uploaded = uuid.uuid4()
    doc_failed_initial = uuid.uuid4()
    doc_indexed = uuid.uuid4()
    doc_reindexing = uuid.uuid4()
    doc_failed_reindex = uuid.uuid4()
    run_indexed = uuid.uuid4()
    run_reindexing = uuid.uuid4()
    run_failed_reindex = uuid.uuid4()

    for did in (
        doc_uploading,
        doc_uploaded,
        doc_failed_initial,
        doc_indexed,
        doc_reindexing,
        doc_failed_reindex,
    ):
        DocumentRepository.create_uploading(
            db,
            document_id=did,
            filename=f"{did}.pdf",
            storage_bucket="rag-documents-dev",
            file_size_bytes=100,
        )

    DocumentRepository.mark_uploaded(db, doc_uploaded, storage_path="p1")
    DocumentRepository.mark_uploaded(db, doc_failed_initial, storage_path="p2")
    DocumentRepository.mark_failed(db, doc_failed_initial, error_message="Initial fail")

    DocumentRepository.mark_uploaded(db, doc_indexed, storage_path="p3")
    DocumentRepository.mark_indexed(
        db, doc_indexed, page_count=1, chunk_count=1, active_ingestion_run_id=run_indexed
    )

    DocumentRepository.mark_uploaded(db, doc_reindexing, storage_path="p4")
    DocumentRepository.mark_indexed(
        db, doc_reindexing, page_count=1, chunk_count=1, active_ingestion_run_id=run_reindexing
    )
    DocumentRepository.claim_for_processing(db, doc_reindexing)

    DocumentRepository.mark_uploaded(db, doc_failed_reindex, storage_path="p5")
    DocumentRepository.mark_indexed(
        db, doc_failed_reindex, page_count=1, chunk_count=1, active_ingestion_run_id=run_failed_reindex
    )
    DocumentRepository.claim_for_processing(db, doc_failed_reindex)
    DocumentRepository.mark_failed(db, doc_failed_reindex, error_message="Re-index fail")

    active = DocumentRepository.list_active_ingestion_runs(db)
    assert active == {
        doc_indexed: run_indexed,
        doc_reindexing: run_reindexing,
        doc_failed_reindex: run_failed_reindex,
    }

    DocumentRepository.delete(db, doc_indexed)
    active_after_delete = DocumentRepository.list_active_ingestion_runs(db)
    assert doc_indexed not in active_after_delete
    assert active_after_delete == {
        doc_reindexing: run_reindexing,
        doc_failed_reindex: run_failed_reindex,
    }
    db.close()
