import hmac
import logging
from unittest.mock import MagicMock, patch
import uuid

from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from app.api.routes.documents import (
    get_db_session_factory,
    get_ingestion_service,
    get_qdrant_service,
    get_storage_service,
)
from app.core.config import Settings
from app.core.internal_auth import get_internal_auth_settings
from app.database.session import Base, get_db
from app.main import app
from app.models.document import DocumentStatus
from app.repositories.document_repository import DocumentRepository
from app.services.qdrant_service import QdrantServiceError
from app.services.storage_service import StorageServiceError

_TEST_INTERNAL_KEY = "unit-test-only-internal-api-key-64-chars-placeholder-value-12345"
_WRONG_INTERNAL_KEY = "wrong-unit-test-internal-api-key-value-should-never-be-logged-99"


def _make_settings(internal_api_key: str = _TEST_INTERNAL_KEY) -> Settings:
    return Settings(
        _env_file=None,
        INTERNAL_API_KEY=internal_api_key,
        MAX_UPLOAD_SIZE_MB=20,
    )


def _setup_client(
    *,
    internal_api_key: str = _TEST_INTERNAL_KEY,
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
    cfg = _make_settings(internal_api_key=internal_api_key)

    app.dependency_overrides[get_db] = override_get_db
    app.dependency_overrides[get_storage_service] = lambda: storage
    app.dependency_overrides[get_qdrant_service] = lambda: qdrant
    app.dependency_overrides[get_ingestion_service] = lambda: ingestion
    app.dependency_overrides[get_db_session_factory] = lambda: TestingSessionLocal
    app.dependency_overrides[get_internal_auth_settings] = lambda: cfg

    return TestClient(app), TestingSessionLocal, storage, qdrant, ingestion


def _auth_headers(key: str = _TEST_INTERNAL_KEY) -> dict[str, str]:
    return {"X-Internal-API-Key": key}


def _seed_indexed_doc(session_factory, *, bucket: str = "rag-documents-dev") -> tuple[uuid.UUID, uuid.UUID]:
    db = session_factory()
    try:
        doc_id = uuid.uuid4()
        run_id = uuid.uuid4()
        DocumentRepository.create_uploading(
            db,
            document_id=doc_id,
            filename="lecture.pdf",
            storage_bucket=bucket,
            file_size_bytes=2048,
        )
        DocumentRepository.mark_uploaded(
            db,
            doc_id,
            storage_path=f"documents/{doc_id}/lecture.pdf",
        )
        DocumentRepository.mark_indexed(
            db,
            doc_id,
            page_count=5,
            chunk_count=12,
            active_ingestion_run_id=run_id,
        )
        return doc_id, run_id
    finally:
        db.close()


# ---------------------------------------------------------------------------
# Internal API key authentication tests
# ---------------------------------------------------------------------------


def test_internal_auth_rejects_missing_and_invalid_keys_with_same_generic_401_and_no_secret_leak(
    caplog,
):
    client, _, _, _, _ = _setup_client()
    try:
        with caplog.at_level(logging.DEBUG):
            r_missing = client.post(
                "/internal/documents/upload",
                files={"file": ("doc.pdf", b"%PDF-1.4\nhello%%EOF", "application/pdf")},
            )
            r_wrong = client.post(
                "/internal/documents/upload",
                headers=_auth_headers(_WRONG_INTERNAL_KEY),
                files={"file": ("doc.pdf", b"%PDF-1.4\nhello%%EOF", "application/pdf")},
            )

        assert r_missing.status_code == 401
        assert r_wrong.status_code == 401
        assert r_missing.json()["detail"] == r_wrong.json()["detail"]
        assert r_missing.json()["status_code"] == 401

        combined_text = r_missing.text + r_wrong.text + caplog.text
        assert _TEST_INTERNAL_KEY not in combined_text
        assert _WRONG_INTERNAL_KEY not in combined_text
    finally:
        app.dependency_overrides.clear()


def test_internal_auth_returns_503_when_server_key_is_unconfigured(caplog):
    client, _, _, _, _ = _setup_client(internal_api_key="")
    try:
        with caplog.at_level(logging.DEBUG):
            resp = client.post(
                f"/internal/documents/{uuid.uuid4()}/reindex",
                headers=_auth_headers(_WRONG_INTERNAL_KEY),
            )
        assert resp.status_code == 503
        assert resp.json()["status_code"] == 503
        assert "not configured" in resp.json()["detail"].lower()
        assert _WRONG_INTERNAL_KEY not in (resp.text + caplog.text)
    finally:
        app.dependency_overrides.clear()


def test_internal_auth_uses_hmac_compare_digest_for_constant_time_comparison():
    client, _, _, _, _ = _setup_client()
    try:
        with patch(
            "app.core.internal_auth.hmac.compare_digest",
            wraps=hmac.compare_digest,
        ) as spy_compare:
            resp = client.post(
                "/internal/documents/upload",
                headers=_auth_headers(_TEST_INTERNAL_KEY),
                files={"file": ("doc.pdf", b"%PDF-1.4\nhello%%EOF", "application/pdf")},
            )
        assert resp.status_code == 201
        assert spy_compare.call_count == 1
    finally:
        app.dependency_overrides.clear()


# ---------------------------------------------------------------------------
# Internal upload endpoint tests
# ---------------------------------------------------------------------------


def test_internal_upload_valid_pdf_returns_201_and_schedules_background_ingestion():
    mock_ingestion = MagicMock()
    client, _, mock_storage, _, _ = _setup_client(mock_ingestion=mock_ingestion)
    try:
        resp = client.post(
            "/internal/documents/upload",
            headers=_auth_headers(),
            files={"file": ("notes.pdf", b"%PDF-1.4\nhello%%EOF", "application/pdf")},
        )
        assert resp.status_code == 201
        body = resp.json()
        assert body["filename"] == "notes.pdf"
        assert body["status"] == DocumentStatus.UPLOADED.value
        assert body["has_stored_file"] is True
        assert body["processing_claim_id"] is not None

        mock_storage.upload_pdf.assert_called_once()
        mock_ingestion.ingest_document.assert_called_once()
        kw = mock_ingestion.ingest_document.call_args.kwargs
        assert kw["already_claimed"] is False
        assert str(kw["expected_claim_id"]) == body["processing_claim_id"]
    finally:
        app.dependency_overrides.clear()


def test_internal_upload_rejects_invalid_and_oversized_pdfs():
    client, _, _, _, _ = _setup_client()
    try:
        r_ext = client.post(
            "/internal/documents/upload",
            headers=_auth_headers(),
            files={"file": ("notes.txt", b"%PDF-1.4\nhello", "text/plain")},
        )
        assert r_ext.status_code == 400

        r_empty = client.post(
            "/internal/documents/upload",
            headers=_auth_headers(),
            files={"file": ("empty.pdf", b"", "application/pdf")},
        )
        assert r_empty.status_code == 400

        r_magic = client.post(
            "/internal/documents/upload",
            headers=_auth_headers(),
            files={"file": ("fake.pdf", b"not a real pdf header", "application/pdf")},
        )
        assert r_magic.status_code == 400

        oversized = b"%PDF-1.4\n" + (b"0" * (20 * 1024 * 1024 + 1))
        r_large = client.post(
            "/internal/documents/upload",
            headers=_auth_headers(),
            files={"file": ("huge.pdf", oversized, "application/pdf")},
        )
        assert r_large.status_code == 413
    finally:
        app.dependency_overrides.clear()


# ---------------------------------------------------------------------------
# Internal reindex endpoint tests
# ---------------------------------------------------------------------------


def test_internal_reindex_requires_auth_and_handles_202_404_409_and_422():
    mock_ingestion = MagicMock()
    client, session_factory, _, _, _ = _setup_client(mock_ingestion=mock_ingestion)
    try:
        doc_id, old_run = _seed_indexed_doc(session_factory)

        # Requires internal auth
        assert client.post(f"/internal/documents/{doc_id}/reindex").status_code == 401
        assert (
            client.post(
                f"/internal/documents/{doc_id}/reindex",
                headers=_auth_headers(_WRONG_INTERNAL_KEY),
            ).status_code
            == 401
        )

        # Invalid UUID -> 422
        assert (
            client.post(
                "/internal/documents/not-a-uuid/reindex",
                headers=_auth_headers(),
            ).status_code
            == 422
        )

        # Missing doc -> 404
        assert (
            client.post(
                f"/internal/documents/{uuid.uuid4()}/reindex",
                headers=_auth_headers(),
            ).status_code
            == 404
        )

        # Success -> 202
        resp = client.post(
            f"/internal/documents/{doc_id}/reindex",
            headers=_auth_headers(),
        )
        assert resp.status_code == 202
        body = resp.json()
        assert body["status"] == DocumentStatus.PROCESSING.value
        assert str(body["active_ingestion_run_id"]) == str(old_run)
        kw = mock_ingestion.ingest_document.call_args.kwargs
        assert kw["already_claimed"] is True
        assert str(kw["expected_claim_id"]) == body["processing_claim_id"]

        # While processing -> 409
        conflict = client.post(
            f"/internal/documents/{doc_id}/reindex",
            headers=_auth_headers(),
        )
        assert conflict.status_code == 409
    finally:
        app.dependency_overrides.clear()


# ---------------------------------------------------------------------------
# Internal delete endpoint & partial-failure recovery tests
# ---------------------------------------------------------------------------


def test_internal_delete_requires_auth_and_handles_200_404_409_and_422():
    mock_storage = MagicMock()
    mock_storage.bucket = "rag-documents-dev"
    mock_qdrant = MagicMock()
    client, session_factory, _, _, _ = _setup_client(
        mock_storage=mock_storage, mock_qdrant=mock_qdrant
    )
    try:
        doc_id, _ = _seed_indexed_doc(session_factory, bucket="custom-bucket")

        # Requires internal auth
        assert client.delete(f"/internal/documents/{doc_id}").status_code == 401

        # Invalid UUID -> 422
        assert (
            client.delete(
                "/internal/documents/not-a-uuid",
                headers=_auth_headers(),
            ).status_code
            == 422
        )

        # Missing -> 404
        assert (
            client.delete(
                f"/internal/documents/{uuid.uuid4()}",
                headers=_auth_headers(),
            ).status_code
            == 404
        )

        # Uploading doc -> 409
        db = session_factory()
        uploading_id = uuid.uuid4()
        DocumentRepository.create_uploading(
            db,
            document_id=uploading_id,
            filename="in_progress.pdf",
            storage_bucket="rag-documents-dev",
            file_size_bytes=100,
        )
        db.close()
        assert (
            client.delete(
                f"/internal/documents/{uploading_id}",
                headers=_auth_headers(),
            ).status_code
            == 409
        )

        # Success -> 200
        resp = client.delete(
            f"/internal/documents/{doc_id}",
            headers=_auth_headers(),
        )
        assert resp.status_code == 200
        body = resp.json()
        assert body["document_id"] == str(doc_id)
        assert body["status"] == "deleted"
        mock_qdrant.delete_by_document_id.assert_called_once_with(doc_id)
        mock_storage.delete_pdf.assert_called_once_with(
            f"documents/{doc_id}/lecture.pdf",
            bucket="custom-bucket",
        )

        check_db = session_factory()
        assert DocumentRepository.get_by_id(check_db, doc_id) is None
        check_db.close()
    finally:
        app.dependency_overrides.clear()


def test_internal_delete_preserves_partial_failure_recovery_behavior():
    mock_storage = MagicMock()
    mock_storage.bucket = "rag-documents-dev"
    mock_qdrant = MagicMock()
    client, session_factory, _, _, _ = _setup_client(
        mock_storage=mock_storage, mock_qdrant=mock_qdrant
    )
    try:
        doc_id, run_id = _seed_indexed_doc(session_factory)

        # 1. Qdrant fails -> 502, marked failed, retryable
        mock_qdrant.delete_by_document_id.side_effect = QdrantServiceError("Qdrant down")
        assert (
            client.delete(
                f"/internal/documents/{doc_id}",
                headers=_auth_headers(),
            ).status_code
            == 502
        )
        db = session_factory()
        doc = DocumentRepository.get_by_id(db, doc_id)
        assert doc is not None and doc.status == DocumentStatus.FAILED.value
        assert doc.active_ingestion_run_id == run_id
        assert doc.has_stored_file is True

        # 2. Qdrant succeeds, Storage fails -> 502, marked failed
        mock_qdrant.delete_by_document_id.side_effect = None
        mock_storage.delete_pdf.side_effect = StorageServiceError("Storage down")
        assert (
            client.delete(
                f"/internal/documents/{doc_id}",
                headers=_auth_headers(),
            ).status_code
            == 502
        )
        db.expire_all()
        doc = DocumentRepository.get_by_id(db, doc_id)
        assert doc is not None and doc.status == DocumentStatus.FAILED.value

        # 3. DB delete fails -> 500, isolated recovery marks failed & clear_storage=True
        mock_storage.delete_pdf.side_effect = None
        with patch.object(DocumentRepository, "delete", side_effect=RuntimeError("DB drop")):
            assert (
                client.delete(
                    f"/internal/documents/{doc_id}",
                    headers=_auth_headers(),
                ).status_code
                == 500
            )
        db.expire_all()
        doc = DocumentRepository.get_by_id(db, doc_id)
        assert doc is not None
        assert doc.status == DocumentStatus.FAILED.value
        assert doc.has_stored_file is False
        assert doc.storage_path is None

        # 4. Retry succeeds without touching already-removed storage
        mock_storage.delete_pdf.reset_mock()
        retry = client.delete(
            f"/internal/documents/{doc_id}",
            headers=_auth_headers(),
        )
        assert retry.status_code == 200
        mock_storage.delete_pdf.assert_not_called()
        db.expire_all()
        assert DocumentRepository.get_by_id(db, doc_id) is None
        db.close()
    finally:
        app.dependency_overrides.clear()


# ---------------------------------------------------------------------------
# Backward compatibility tests for existing public endpoints
# ---------------------------------------------------------------------------


def test_public_admin_document_endpoints_remain_accessible_without_internal_api_key():
    mock_ingestion = MagicMock()
    client, _, _, _, _ = _setup_client(mock_ingestion=mock_ingestion)
    try:
        upload = client.post(
            "/api/admin/documents/upload",
            files={"file": ("public.pdf", b"%PDF-1.4\nhello%%EOF", "application/pdf")},
        )
        assert upload.status_code == 201
        doc_id = upload.json()["id"]

        listed = client.get("/api/admin/documents")
        assert listed.status_code == 200
        assert listed.json()["total"] == 1

        single = client.get(f"/api/admin/documents/{doc_id}")
        assert single.status_code == 200
        assert single.json()["id"] == doc_id

        reindexed = client.post(f"/api/admin/documents/{doc_id}/reindex")
        assert reindexed.status_code == 202

        # Reset status to indexed so delete can be verified cleanly
        # (since mock_ingestion did not advance processing -> indexed)
        db_factory = app.dependency_overrides[get_db_session_factory]()
        db = db_factory()
        DocumentRepository.mark_indexed(db, uuid.UUID(doc_id), page_count=1, chunk_count=1)
        db.close()

        deleted = client.delete(f"/api/admin/documents/{doc_id}")
        assert deleted.status_code == 200
        assert deleted.json()["status"] == "deleted"
    finally:
        app.dependency_overrides.clear()
