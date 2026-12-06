from unittest.mock import MagicMock, patch
import uuid

from fastapi.testclient import TestClient
import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from app.api.routes.documents import (
    get_db_session_factory,
    get_ingestion_service,
    get_storage_service,
)
from app.database.session import Base, get_db
from app.main import app
from app.models.document import DocumentStatus
from app.services.storage_service import (
    StorageService,
    StorageServiceError,
    build_storage_path,
    sanitize_filename,
)


def _make_test_client(mock_storage: MagicMock) -> TestClient:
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

    app.dependency_overrides[get_db] = override_get_db
    app.dependency_overrides[get_storage_service] = lambda: mock_storage
    app.dependency_overrides[get_ingestion_service] = lambda: MagicMock()
    app.dependency_overrides[get_db_session_factory] = lambda: TestingSessionLocal
    return TestClient(app)


def test_sanitize_filename_and_build_storage_path():
    doc_id = uuid.uuid4()
    assert sanitize_filename("../my notes (v1).PDF") == "my_notes_v1_.PDF"
    path = build_storage_path(doc_id, "ml paper.pdf")
    assert path == f"documents/{doc_id}/ml_paper.pdf"


def test_upload_rejects_non_pdf_extension():
    mock_storage = MagicMock()
    client = _make_test_client(mock_storage)
    try:
        response = client.post(
            "/api/admin/documents/upload",
            files={"file": ("notes.txt", b"hello world", "text/plain")},
        )
        assert response.status_code == 400
        assert "Only .pdf" in response.json()["detail"]
        mock_storage.upload_pdf.assert_not_called()
    finally:
        app.dependency_overrides.clear()


def test_upload_rejects_empty_file():
    mock_storage = MagicMock()
    client = _make_test_client(mock_storage)
    try:
        response = client.post(
            "/api/admin/documents/upload",
            files={"file": ("empty.pdf", b"", "application/pdf")},
        )
        assert response.status_code == 400
        assert "empty" in response.json()["detail"].lower()
    finally:
        app.dependency_overrides.clear()


def test_upload_rejects_missing_pdf_signature_within_first_1024_bytes():
    mock_storage = MagicMock()
    client = _make_test_client(mock_storage)
    try:
        bad_bytes = b"A" * 1024 + b"%PDF-1.4"
        response = client.post(
            "/api/admin/documents/upload",
            files={"file": ("fake.pdf", bad_bytes, "application/pdf")},
        )
        assert response.status_code == 400
        assert "1024" in response.json()["detail"]
    finally:
        app.dependency_overrides.clear()


def test_upload_accepts_pdf_signature_with_leading_whitespace_within_1024_bytes():
    mock_storage = MagicMock()
    mock_storage.bucket = "rag-documents-dev"
    client = _make_test_client(mock_storage)
    try:
        valid_bytes = (b" " * 128) + b"%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF"
        response = client.post(
            "/api/admin/documents/upload",
            files={"file": ("lecture.pdf", valid_bytes, "application/pdf")},
        )
        assert response.status_code == 201
        data = response.json()
        assert data["filename"] == "lecture.pdf"
        assert data["status"] == DocumentStatus.UPLOADED.value
        assert data["has_stored_file"] is True
        assert data["storage_path"].endswith("/lecture.pdf")
        mock_storage.upload_pdf.assert_called_once()

        list_resp = client.get("/api/admin/documents")
        assert list_resp.status_code == 200
        assert list_resp.json()["total"] == 1

        get_resp = client.get(f"/api/admin/documents/{data['id']}")
        assert get_resp.status_code == 200
        assert get_resp.json()["id"] == data["id"]
    finally:
        app.dependency_overrides.clear()


def test_upload_marks_failed_when_supabase_upload_errors():
    mock_storage = MagicMock()
    mock_storage.bucket = "rag-documents-dev"
    mock_storage.upload_pdf.side_effect = StorageServiceError("Bucket unreachable")
    client = _make_test_client(mock_storage)
    try:
        response = client.post(
            "/api/admin/documents/upload",
            files={"file": ("lecture.pdf", b"%PDF-1.4\n%%EOF", "application/pdf")},
        )
        assert response.status_code == 502

        list_resp = client.get("/api/admin/documents")
        docs = list_resp.json()["documents"]
        assert len(docs) == 1
        assert docs[0]["status"] == DocumentStatus.FAILED.value
        assert docs[0]["has_stored_file"] is False
    finally:
        app.dependency_overrides.clear()


def test_upload_rolls_back_storage_if_db_mark_uploaded_fails():
    mock_storage = MagicMock()
    mock_storage.bucket = "rag-documents-dev"
    client = _make_test_client(mock_storage)
    try:
        with patch(
            "app.api.routes.documents.DocumentRepository.mark_uploaded",
            side_effect=RuntimeError("DB write error"),
        ):
            response = client.post(
                "/api/admin/documents/upload",
                files={"file": ("lecture.pdf", b"%PDF-1.4\n%%EOF", "application/pdf")},
            )
        assert response.status_code == 500
        mock_storage.upload_pdf.assert_called_once()
        mock_storage.delete_pdf.assert_called_once()
    finally:
        app.dependency_overrides.clear()


def test_storage_service_explicit_and_invalid_bucket_selection():
    mock_client = MagicMock()
    bucket_proxy = MagicMock()
    bucket_proxy.download.return_value = b"%PDF-1.4"
    mock_client.storage.from_.return_value = bucket_proxy

    service = StorageService(client=mock_client)
    data = service.download_pdf("documents/1/a.pdf", bucket="custom-bucket")
    assert data == b"%PDF-1.4"
    mock_client.storage.from_.assert_called_with("custom-bucket")

    service.delete_pdf("documents/1/a.pdf", bucket="custom-bucket")
    bucket_proxy.remove.assert_called_once_with(["documents/1/a.pdf"])

    with pytest.raises(StorageServiceError, match="non-empty string"):
        service.download_pdf("documents/1/a.pdf", bucket="   ")
    with pytest.raises(StorageServiceError, match="non-empty string"):
        service.delete_pdf("documents/1/a.pdf", bucket="")
