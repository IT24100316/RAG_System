import logging
import uuid

from fastapi import APIRouter, Depends, File, HTTPException, UploadFile, status
from sqlalchemy.orm import Session

from app.core.config import get_settings
from app.database.session import get_db
from app.repositories.document_repository import DocumentRepository
from app.schemas.document import DocumentListResponse, DocumentResponse
from app.services.storage_service import (
    StorageService,
    StorageServiceError,
    build_storage_path,
)

logger = logging.getLogger(__name__)

# NOTE: Admin endpoints are unauthenticated during local Phase 2 development.
# They MUST be protected with authentication and admin role authorization
# before any public or cloud deployment.
router = APIRouter(prefix="/admin/documents", tags=["Admin Documents"])


def get_storage_service() -> StorageService:
    """Dependency provider for StorageService (overridable in tests)."""
    return StorageService()


def validate_pdf_upload(
    filename: str | None,
    file_bytes: bytes,
    max_upload_size_mb: int,
) -> str:
    """Validate uploaded PDF extension, byte size, and PDF header signature."""
    clean_name = (filename or "").strip()
    if not clean_name.lower().endswith(".pdf"):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Only .pdf files are supported.",
        )

    if len(file_bytes) == 0:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Uploaded PDF file is empty.",
        )

    max_bytes = max_upload_size_mb * 1024 * 1024
    if len(file_bytes) > max_bytes:
        raise HTTPException(
            status_code=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE,
            detail=f"File exceeds maximum allowed size of {max_upload_size_mb} MB.",
        )

    if b"%PDF-" not in file_bytes[:1024]:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Invalid PDF file: missing %PDF- header signature within first 1024 bytes.",
        )

    return clean_name


@router.post(
    "/upload",
    response_model=DocumentResponse,
    status_code=status.HTTP_201_CREATED,
    summary="Upload a PDF document (Admin)",
)
def upload_document(
    file: UploadFile = File(...),
    db: Session = Depends(get_db),
    storage_service: StorageService = Depends(get_storage_service),
) -> DocumentResponse:
    """Validate PDF, create DB record, upload to Supabase Storage, and mark uploaded."""
    settings = get_settings()
    file_bytes = file.file.read()
    filename = validate_pdf_upload(
        filename=file.filename,
        file_bytes=file_bytes,
        max_upload_size_mb=settings.MAX_UPLOAD_SIZE_MB,
    )

    document_id = uuid.uuid4()
    storage_path = build_storage_path(document_id, filename)

    # 1. Create PostgreSQL record first with status="uploading"
    DocumentRepository.create_uploading(
        db,
        document_id=document_id,
        filename=filename,
        storage_bucket=storage_service.bucket,
        file_size_bytes=len(file_bytes),
    )

    # 2. Upload PDF bytes to private Supabase Storage bucket
    try:
        storage_service.upload_pdf(storage_path, file_bytes)
    except StorageServiceError as exc:
        DocumentRepository.mark_failed(
            db,
            document_id,
            error_message=str(exc),
            clear_storage=True,
        )
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail=str(exc),
        ) from exc

    # 3. Update PostgreSQL record with storage_path and status="uploaded"
    try:
        document = DocumentRepository.mark_uploaded(
            db,
            document_id,
            storage_path=storage_path,
        )
    except Exception as exc:
        logger.exception("DB update failed after upload for %s; rolling back storage.", document_id)
        try:
            storage_service.delete_pdf(storage_path)
        except Exception:
            logger.exception("Failed to roll back Supabase Storage object %s", storage_path)
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Failed to finalize document metadata after storage upload.",
        ) from exc

    return DocumentResponse.model_validate(document)


@router.get(
    "",
    response_model=DocumentListResponse,
    summary="List uploaded documents (Admin)",
)
def list_documents(db: Session = Depends(get_db)) -> DocumentListResponse:
    """Return all uploaded documents ordered newest first."""
    documents = DocumentRepository.list_all(db)
    return DocumentListResponse(
        documents=[DocumentResponse.model_validate(doc) for doc in documents],
        total=len(documents),
    )


@router.get(
    "/{document_id}",
    response_model=DocumentResponse,
    summary="Get document metadata by ID (Admin)",
)
def get_document(
    document_id: uuid.UUID,
    db: Session = Depends(get_db),
) -> DocumentResponse:
    """Return metadata for a single document."""
    document = DocumentRepository.get_by_id(db, document_id)
    if document is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Document {document_id} not found.",
        )
    return DocumentResponse.model_validate(document)
