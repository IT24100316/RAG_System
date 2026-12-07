from datetime import datetime, timedelta, timezone
from unittest.mock import MagicMock, patch
import uuid

from fastapi import BackgroundTasks
from fastapi.testclient import TestClient
import pytest
from sqlalchemy import create_engine, update as sa_update
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from app.api.routes.documents import (
    get_db_session_factory,
    get_ingestion_service,
    get_qdrant_service,
    get_storage_service,
    run_ingestion_background,
)
from app.database.session import Base, get_db
from app.main import app, lifespan
from app.models.document import Document, DocumentStatus
from app.repositories.document_repository import DocumentRepository
from app.services.qdrant_service import QdrantServiceError
from app.services.storage_service import StorageServiceError


def _setup_test_env(
    *,
    mock_storage: MagicMock | None = None,
    mock_qdrant: MagicMock | None = None,
    mock_ingestion: MagicMock | None = None,
):
    engine = create_engine(
        "sqlite:///:memory:",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
    )
    Base.metadata.create_all(bind=engine)
    TestingSessionLocal = sessionmaker(bind=engine, autocommit=False, autoflush=False)

    def override_get_db():
        db = TestingSessionLocal()
        try:
            yield db
        finally:
            db.close()

    storage = mock_storage or MagicMock()
    storage.bucket = "rag-documents-dev"
    qdrant = mock_qdrant or MagicMock()
    ingestion = mock_ingestion or MagicMock()

    app.dependency_overrides[get_db] = override_get_db
    app.dependency_overrides[get_storage_service] = lambda: storage
    app.dependency_overrides[get_qdrant_service] = lambda: qdrant
    app.dependency_overrides[get_ingestion_service] = lambda: ingestion
    app.dependency_overrides[get_db_session_factory] = lambda: TestingSessionLocal

    return TestClient(app), TestingSessionLocal, storage, qdrant, ingestion


def test_upload_returns_201_uploaded_and_schedules_background_ingestion_with_token():
    mock_ingestion = MagicMock()
    client, session_factory, _, _, _ = _setup_test_env(mock_ingestion=mock_ingestion)
    try:
        resp = client.post(
            "/api/admin/documents/upload",
            files={"file": ("notes.pdf", b"%PDF-1.4\nhello%%EOF", "application/pdf")},
        )
        assert resp.status_code == 201
        body = resp.json()
        assert body["status"] == DocumentStatus.UPLOADED.value
        assert body["processing_claim_id"] is not None

        mock_ingestion.ingest_document.assert_called_once()
        kw = mock_ingestion.ingest_document.call_args.kwargs
        assert kw["already_claimed"] is False
        assert str(kw["expected_claim_id"]) == body["processing_claim_id"]
    finally:
        app.dependency_overrides.clear()


def test_upload_mark_uploaded_ownership_loss_cleans_orphan_only_when_unreferenced():
    mock_storage = MagicMock()
    mock_storage.bucket = "rag-documents-dev"
    client, _, _, _, _ = _setup_test_env(mock_storage=mock_storage)
    try:
        with patch.object(DocumentRepository, "mark_uploaded", return_value=None), patch.object(
            DocumentRepository, "get_by_id", return_value=None
        ):
            resp = client.post(
                "/api/admin/documents/upload",
                files={"file": ("notes.pdf", b"%PDF-1.4\n%%EOF", "application/pdf")},
            )
        assert resp.status_code == 409
        mock_storage.delete_pdf.assert_called_once()

        mock_storage.delete_pdf.reset_mock()
        owned_doc = MagicMock(has_stored_file=True)
        with patch.object(DocumentRepository, "mark_uploaded", return_value=None), patch.object(
            DocumentRepository, "get_by_id", return_value=owned_doc
        ):
            resp2 = client.post(
                "/api/admin/documents/upload",
                files={"file": ("notes.pdf", b"%PDF-1.4\n%%EOF", "application/pdf")},
            )
        assert resp2.status_code == 409
        mock_storage.delete_pdf.assert_not_called()
    finally:
        app.dependency_overrides.clear()


def test_upload_and_reindex_handle_background_scheduling_failure():
    client, session_factory, _, _, _ = _setup_test_env()
    try:
        with patch.object(BackgroundTasks, "add_task", side_effect=RuntimeError("Queue broken")):
            resp = client.post(
                "/api/admin/documents/upload",
                files={"file": ("notes.pdf", b"%PDF-1.4\n%%EOF", "application/pdf")},
            )
        assert resp.status_code == 500
        db = session_factory()
        docs = DocumentRepository.list_all(db)
        assert len(docs) == 1
        assert docs[0].status == DocumentStatus.FAILED.value
        assert docs[0].has_stored_file is True

        # Re-index scheduling failure also marks failed without leaving processing stuck
        with patch.object(BackgroundTasks, "add_task", side_effect=RuntimeError("Queue broken")):
            resp2 = client.post(f"/api/admin/documents/{docs[0].id}/reindex")
        assert resp2.status_code == 500
        db.expire_all()
        updated = DocumentRepository.get_by_id(db, docs[0].id)
        assert updated is not None
        assert updated.status == DocumentStatus.FAILED.value
        assert updated.processing_claim_id is None
        db.close()
    finally:
        app.dependency_overrides.clear()


def test_reindex_returns_202_404_and_409_when_processing():
    mock_ingestion = MagicMock()
    client, session_factory, _, _, _ = _setup_test_env(mock_ingestion=mock_ingestion)
    try:
        assert client.post(f"/api/admin/documents/{uuid.uuid4()}/reindex").status_code == 404

        db = session_factory()
        doc_id = uuid.uuid4()
        old_run = uuid.uuid4()
        DocumentRepository.create_uploading(
            db, document_id=doc_id, filename="a.pdf", storage_bucket="b", file_size_bytes=10
        )
        DocumentRepository.mark_uploaded(db, doc_id, storage_path=f"documents/{doc_id}/a.pdf")
        DocumentRepository.mark_indexed(
            db, doc_id, page_count=1, chunk_count=2, active_ingestion_run_id=old_run
        )

        # Success -> 202 and passes already_claimed=True with claim_id
        resp = client.post(f"/api/admin/documents/{doc_id}/reindex")
        assert resp.status_code == 202
        body = resp.json()
        assert body["status"] == DocumentStatus.PROCESSING.value
        assert str(body["active_ingestion_run_id"]) == str(old_run)
        kw = mock_ingestion.ingest_document.call_args.kwargs
        assert kw["already_claimed"] is True
        assert str(kw["expected_claim_id"]) == body["processing_claim_id"]

        # While processing -> 409 Conflict
        resp_conflict = client.post(f"/api/admin/documents/{doc_id}/reindex")
        assert resp_conflict.status_code == 409
        db.close()
    finally:
        app.dependency_overrides.clear()


def test_delete_success_404_and_409_for_uploading_or_processing():
    mock_storage = MagicMock()
    mock_storage.bucket = "rag-documents-dev"
    mock_qdrant = MagicMock()
    client, session_factory, _, _, _ = _setup_test_env(
        mock_storage=mock_storage, mock_qdrant=mock_qdrant
    )
    try:
        assert client.delete(f"/api/admin/documents/{uuid.uuid4()}").status_code == 404

        db = session_factory()
        uploading_id = uuid.uuid4()
        DocumentRepository.create_uploading(
            db, document_id=uploading_id, filename="u.pdf", storage_bucket="b", file_size_bytes=10
        )
        assert client.delete(f"/api/admin/documents/{uploading_id}").status_code == 409

        indexed_id = uuid.uuid4()
        DocumentRepository.create_uploading(
            db, document_id=indexed_id, filename="idx.pdf", storage_bucket="custom-bucket", file_size_bytes=10
        )
        DocumentRepository.mark_uploaded(db, indexed_id, storage_path=f"documents/{indexed_id}/idx.pdf")
        DocumentRepository.mark_indexed(
            db, indexed_id, page_count=1, chunk_count=1, active_ingestion_run_id=uuid.uuid4()
        )

        resp = client.delete(f"/api/admin/documents/{indexed_id}")
        assert resp.status_code == 200
        assert resp.json()["status"] == "deleted"
        mock_qdrant.delete_by_document_id.assert_called_once_with(indexed_id)
        mock_storage.delete_pdf.assert_called_once_with(
            f"documents/{indexed_id}/idx.pdf",
            bucket="custom-bucket",
        )
        assert DocumentRepository.get_by_id(db, indexed_id) is None
        db.close()
    finally:
        app.dependency_overrides.clear()


def test_delete_partial_failures_and_postgresql_delete_recovery_retry():
    mock_storage = MagicMock()
    mock_storage.bucket = "rag-documents-dev"
    mock_qdrant = MagicMock()
    client, session_factory, _, _, _ = _setup_test_env(
        mock_storage=mock_storage, mock_qdrant=mock_qdrant
    )
    try:
        db = session_factory()
        doc_id = uuid.uuid4()
        run_id = uuid.uuid4()
        DocumentRepository.create_uploading(
            db, document_id=doc_id, filename="del.pdf", storage_bucket="b", file_size_bytes=10
        )
        DocumentRepository.mark_uploaded(db, doc_id, storage_path=f"documents/{doc_id}/del.pdf")
        DocumentRepository.mark_indexed(
            db, doc_id, page_count=1, chunk_count=1, active_ingestion_run_id=run_id
        )

        # 1. Qdrant delete fails -> 502, marked failed, retryable
        mock_qdrant.delete_by_document_id.side_effect = QdrantServiceError("Qdrant down")
        assert client.delete(f"/api/admin/documents/{doc_id}").status_code == 502
        db.expire_all()
        doc = DocumentRepository.get_by_id(db, doc_id)
        assert doc is not None and doc.status == DocumentStatus.FAILED.value
        assert doc.active_ingestion_run_id == run_id

        # 2. Qdrant succeeds, Storage fails -> 502, marked failed
        mock_qdrant.delete_by_document_id.side_effect = None
        mock_storage.delete_pdf.side_effect = StorageServiceError("Storage down")
        assert client.delete(f"/api/admin/documents/{doc_id}").status_code == 502
        db.expire_all()
        doc = DocumentRepository.get_by_id(db, doc_id)
        assert doc is not None and doc.status == DocumentStatus.FAILED.value
        assert doc.has_stored_file is True

        # 3. Storage succeeds, DB delete fails -> fresh session marks failed (clear_storage=True), then retry succeeds
        mock_storage.delete_pdf.side_effect = None
        with patch.object(DocumentRepository, "delete", side_effect=RuntimeError("DB timeout")):
            resp_db_fail = client.delete(f"/api/admin/documents/{doc_id}")
        assert resp_db_fail.status_code == 500
        db.expire_all()
        doc = DocumentRepository.get_by_id(db, doc_id)
        assert doc is not None and doc.status == DocumentStatus.FAILED.value
        assert doc.has_stored_file is False
        assert doc.processing_claim_id is None

        # Retry succeeds (skips Storage since has_stored_file=False)
        mock_storage.delete_pdf.reset_mock()
        resp_retry = client.delete(f"/api/admin/documents/{doc_id}")
        assert resp_retry.status_code == 200
        mock_storage.delete_pdf.assert_not_called()
        db.expire_all()
        assert DocumentRepository.get_by_id(db, doc_id) is None
        db.close()
    finally:
        app.dependency_overrides.clear()


def test_run_ingestion_background_closes_fresh_session_on_exception():
    mock_session = MagicMock()
    mock_ingestion = MagicMock()
    mock_ingestion.ingest_document.side_effect = RuntimeError("Boom")

    run_ingestion_background(
        uuid.uuid4(),
        session_factory=lambda: mock_session,
        ingestion_service=mock_ingestion,
    )
    mock_session.close.assert_called_once()


@pytest.mark.anyio
async def test_lifespan_startup_recovers_stale_uploading_and_processing_safely(tmp_path):
    engine = create_engine(
        "sqlite:///:memory:",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
    )
    Base.metadata.create_all(bind=engine)
    TestingSessionLocal = sessionmaker(bind=engine, autocommit=False, autoflush=False)

    db = TestingSessionLocal()
    stale_up = uuid.uuid4()
    active_up = uuid.uuid4()
    stale_proc = uuid.uuid4()
    active_proc = uuid.uuid4()
    now = datetime.now(timezone.utc)

    for did in (stale_up, active_up, stale_proc, active_proc):
        DocumentRepository.create_uploading(
            db, document_id=did, filename=f"{did}.pdf", storage_bucket="b", file_size_bytes=10
        )

    db.execute(sa_update(Document).where(Document.id == stale_up).values(updated_at=now - timedelta(minutes=10)))
    db.execute(sa_update(Document).where(Document.id == active_up).values(updated_at=now - timedelta(minutes=1)))
    db.commit()

    DocumentRepository.mark_uploaded(db, stale_proc, storage_path="p1")
    DocumentRepository.claim_for_processing(db, stale_proc, now=now - timedelta(minutes=20))
    DocumentRepository.mark_uploaded(db, active_proc, storage_path="p2")
    DocumentRepository.claim_for_processing(db, active_proc, now=now - timedelta(minutes=2))
    db.close()

    from app.core.config import Settings
    test_settings = Settings(_env_file=None, STORAGE_DIR=str(tmp_path / "storage"))
    with patch("app.main.SessionLocal", TestingSessionLocal), patch(
        "app.main.get_settings", return_value=test_settings
    ):
        async with lifespan(app):
            pass

    check_db = TestingSessionLocal()
    assert DocumentRepository.get_by_id(check_db, stale_up).status == DocumentStatus.FAILED.value
    assert DocumentRepository.get_by_id(check_db, active_up).status == DocumentStatus.UPLOADING.value
    assert DocumentRepository.get_by_id(check_db, stale_proc).status == DocumentStatus.FAILED.value
    assert DocumentRepository.get_by_id(check_db, active_proc).status == DocumentStatus.PROCESSING.value
    check_db.close()
