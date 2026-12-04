import uuid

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
