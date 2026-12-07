import logging
from typing import Callable, Optional
import uuid

from fastapi import APIRouter, BackgroundTasks, Depends, File, HTTPException, UploadFile, status
from sqlalchemy.orm import Session

from app.core.config import Settings, get_settings
from app.database.session import SessionLocal, get_db
from app.models.document import DocumentStatus
from app.repositories.document_repository import DocumentRepository
from app.schemas.document import (
    DocumentDeleteResponse,
    DocumentListResponse,
    DocumentResponse,
)
from app.services.ingestion_service import IngestionService
from app.services.qdrant_service import QdrantServiceError, QdrantVectorStoreService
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


def _sanitize_message(exc: Exception, settings: Settings) -> str:
    msg = str(exc) or exc.__class__.__name__
    for secret in (
        settings.GEMINI_API_KEY,
        settings.SUPABASE_SERVICE_ROLE_KEY,
        settings.QDRANT_API_KEY,
        settings.INTERNAL_API_KEY,
    ):
        if secret:
            msg = msg.replace(secret, "[REDACTED]")
    return msg


def get_storage_service() -> StorageService:
    """Dependency provider for StorageService (overridable in tests)."""
    return StorageService()


def get_qdrant_service() -> QdrantVectorStoreService:
    """Dependency provider for QdrantVectorStoreService (overridable in tests)."""
    return QdrantVectorStoreService()


def get_ingestion_service(
    storage_service: StorageService = Depends(get_storage_service),
    qdrant_service: QdrantVectorStoreService = Depends(get_qdrant_service),
) -> IngestionService:
    """Dependency provider for IngestionService (overridable in tests)."""
    return IngestionService(
        storage_service=storage_service,
        qdrant_service=qdrant_service,
    )


def get_db_session_factory() -> Callable[[], Session]:
    """Dependency provider for background task DB session factory."""
    return SessionLocal


def run_ingestion_background(
    document_id: uuid.UUID,
    *,
    session_factory: Callable[[], Session],
    ingestion_service: IngestionService,
    ingestion_run_id: Optional[uuid.UUID] = None,
    already_claimed: bool = False,
    expected_claim_id: Optional[uuid.UUID] = None,
) -> None:
    """Execute document ingestion in a background task with its own isolated DB session."""
    settings = get_settings()
    db = session_factory()
    try:
        ingestion_service.ingest_document(
            db,
            document_id,
            ingestion_run_id=ingestion_run_id,
            already_claimed=already_claimed,
            expected_claim_id=expected_claim_id,
        )
    except Exception as exc:
        logger.error(
            "Background ingestion failed for document %s: %s",
            document_id,
            _sanitize_message(exc, settings),
        )
    finally:
        db.close()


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


def execute_upload_document(
    *,
    background_tasks: BackgroundTasks,
    file: UploadFile,
    db: Session,
    storage_service: StorageService,
    ingestion_service: IngestionService,
    session_factory: Callable[[], Session],
) -> DocumentResponse:
    """Shared upload workflow: validate PDF, upload to Storage, mark uploaded, queue ingestion."""
    settings = get_settings()
    file_bytes = file.file.read()
    filename = validate_pdf_upload(
        filename=file.filename,
        file_bytes=file_bytes,
        max_upload_size_mb=settings.MAX_UPLOAD_SIZE_MB,
    )

    document_id = uuid.uuid4()
    upload_token = uuid.uuid4()
    storage_path = build_storage_path(document_id, filename)

    # 1. Create PostgreSQL record first with status="uploading" and upload_token
    DocumentRepository.create_uploading(
        db,
        document_id=document_id,
        filename=filename,
        storage_bucket=storage_service.bucket,
        file_size_bytes=len(file_bytes),
        processing_claim_id=upload_token,
    )

    # 2. Upload PDF bytes to private Supabase Storage bucket
    try:
        storage_service.upload_pdf(storage_path, file_bytes)
    except StorageServiceError as exc:
        try:
            storage_service.delete_pdf(storage_path, bucket=storage_service.bucket)
        except Exception:
            logger.warning("Best-effort cleanup after failed upload for %s did not succeed.", storage_path)
        DocumentRepository.mark_failed(
            db,
            document_id,
            error_message=_sanitize_message(exc, settings),
            clear_storage=True,
            expected_claim_id=upload_token,
        )
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail=_sanitize_message(exc, settings),
        ) from exc

    # 3. Update PostgreSQL record with storage_path and status="uploaded" (preserving upload_token)
    try:
        document = DocumentRepository.mark_uploaded(
            db,
            document_id,
            storage_path=storage_path,
            expected_claim_id=upload_token,
        )
    except Exception as exc:
        logger.exception("DB update failed after upload for %s; rolling back storage.", document_id)
        try:
            storage_service.delete_pdf(storage_path, bucket=storage_service.bucket)
        except Exception:
            logger.exception("Failed to roll back Supabase Storage object %s", storage_path)
        try:
            DocumentRepository.mark_failed(
                db,
                document_id,
                error_message="Failed to finalize document metadata after storage upload.",
                clear_storage=True,
                expected_claim_id=upload_token,
            )
        except Exception:
            logger.warning("Failed to mark document %s failed after DB upload error.", document_id)
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Failed to finalize document metadata after storage upload.",
        ) from exc

    if document is None:
        current_doc = DocumentRepository.get_by_id(db, document_id)
        if current_doc is None or not current_doc.has_stored_file:
            try:
                storage_service.delete_pdf(storage_path, bucket=storage_service.bucket)
            except Exception:
                logger.warning("Failed to clean up orphaned storage object %s", storage_path)
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Document upload was superseded or removed before completion.",
        )

    # 4. Schedule background ingestion using the upload_token
    try:
        background_tasks.add_task(
            run_ingestion_background,
            document_id,
            session_factory=session_factory,
            ingestion_service=ingestion_service,
            already_claimed=False,
            expected_claim_id=upload_token,
        )
    except Exception as exc:
        DocumentRepository.mark_failed(
            db,
            document_id,
            error_message=f"PDF uploaded, but failed to schedule background ingestion: {_sanitize_message(exc, settings)}",
            clear_storage=False,
            expected_claim_id=upload_token,
        )
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="PDF uploaded, but failed to schedule background ingestion.",
        ) from exc

    return DocumentResponse.model_validate(document)


def execute_reindex_document(
    *,
    document_id: uuid.UUID,
    background_tasks: BackgroundTasks,
    db: Session,
    ingestion_service: IngestionService,
    session_factory: Callable[[], Session],
) -> DocumentResponse:
    """Shared re-index workflow: atomically claim document and queue background ingestion."""
    settings = get_settings()
    claimed = DocumentRepository.claim_for_processing(db, document_id)
    if claimed is None:
        existing = DocumentRepository.get_by_id(db, document_id)
        if existing is None:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail=f"Document {document_id} not found.",
            )
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=f"Document {document_id} cannot be re-indexed while status is '{existing.status}'.",
        )

    run_id = uuid.uuid4()
    claim_id = claimed.processing_claim_id
    try:
        background_tasks.add_task(
            run_ingestion_background,
            document_id,
            session_factory=session_factory,
            ingestion_service=ingestion_service,
            ingestion_run_id=run_id,
            already_claimed=True,
            expected_claim_id=claim_id,
        )
    except Exception as exc:
        DocumentRepository.mark_failed(
            db,
            document_id,
            error_message=f"Failed to schedule background re-index: {_sanitize_message(exc, settings)}",
            clear_storage=False,
            expected_claim_id=claim_id,
        )
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Failed to schedule background re-index.",
        ) from exc

    return DocumentResponse.model_validate(claimed)


def execute_delete_document(
    *,
    document_id: uuid.UUID,
    db: Session,
    storage_service: StorageService,
    qdrant_service: QdrantVectorStoreService,
    session_factory: Callable[[], Session],
) -> DocumentDeleteResponse:
    """Shared delete workflow: claim document and remove Qdrant vectors, Storage PDF, and DB row."""
    settings = get_settings()
    claimed = DocumentRepository.claim_for_processing(
        db,
        document_id,
        allowed_statuses=(
            DocumentStatus.UPLOADED.value,
            DocumentStatus.INDEXED.value,
            DocumentStatus.FAILED.value,
        ),
    )
    if claimed is None:
        existing = DocumentRepository.get_by_id(db, document_id)
        if existing is None:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail=f"Document {document_id} not found.",
            )
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=f"Document {document_id} cannot be deleted while status is '{existing.status}'.",
        )

    delete_claim_id = claimed.processing_claim_id
    doc_filename = claimed.filename

    # 1. Delete Qdrant vectors
    try:
        qdrant_service.delete_by_document_id(document_id)
    except QdrantServiceError as exc:
        safe_err = _sanitize_message(exc, settings)
        updated = DocumentRepository.mark_failed(
            db,
            document_id,
            error_message=f"Deletion failed during Qdrant cleanup: {safe_err}",
            clear_storage=False,
            expected_claim_id=delete_claim_id,
        )
        if updated is None:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="Document ownership changed during deletion.",
            ) from exc
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail=f"Failed to delete document vectors from Qdrant: {safe_err}",
        ) from exc

    # Verify claim ownership before proceeding to Storage deletion
    if not DocumentRepository.update_processing_heartbeat(
        db, document_id, expected_claim_id=delete_claim_id
    ):
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Document ownership changed before Storage deletion.",
        )

    # 2. Delete original PDF from its recorded Supabase Storage bucket
    if claimed.has_stored_file and claimed.storage_path:
        try:
            storage_service.delete_pdf(
                claimed.storage_path,
                bucket=claimed.storage_bucket,
            )
        except StorageServiceError as exc:
            safe_err = _sanitize_message(exc, settings)
            updated = DocumentRepository.mark_failed(
                db,
                document_id,
                error_message=f"Partial deletion: Qdrant vectors removed; Storage deletion failed: {safe_err}",
                clear_storage=False,
                expected_claim_id=delete_claim_id,
            )
            if updated is None:
                raise HTTPException(
                    status_code=status.HTTP_409_CONFLICT,
                    detail="Document ownership changed during deletion.",
                ) from exc
            raise HTTPException(
                status_code=status.HTTP_502_BAD_GATEWAY,
                detail=f"Failed to delete PDF from Supabase Storage: {safe_err}",
            ) from exc

        # Verify ownership before final DB deletion
        if not DocumentRepository.update_processing_heartbeat(
            db, document_id, expected_claim_id=delete_claim_id
        ):
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="Document ownership changed before database deletion.",
            )

    # 3. Conditionally delete PostgreSQL record
    try:
        deleted = DocumentRepository.delete(db, document_id, expected_claim_id=delete_claim_id)
    except Exception as db_exc:
        safe_err = _sanitize_message(db_exc, settings)
        db.rollback()
        recovery_db = session_factory()
        try:
            still_there = DocumentRepository.get_by_id(recovery_db, document_id)
            if still_there is None:
                return DocumentDeleteResponse(
                    document_id=document_id,
                    filename=doc_filename,
                    status="deleted",
                    detail="Document and associated resources deleted.",
                )
            DocumentRepository.mark_failed(
                recovery_db,
                document_id,
                error_message=f"Partial deletion: Qdrant and Storage removed; database deletion failed: {safe_err}",
                clear_storage=True,
                expected_claim_id=delete_claim_id,
            )
        except Exception as rec_exc:
            logger.error(
                "Failed to recover DB state after delete error for %s: %s",
                document_id,
                _sanitize_message(rec_exc, settings),
            )
        finally:
            recovery_db.close()

        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Failed to delete document metadata from database; retry DELETE.",
        ) from db_exc

    if not deleted:
        if DocumentRepository.get_by_id(db, document_id) is None:
            return DocumentDeleteResponse(
                document_id=document_id,
                filename=doc_filename,
                status="deleted",
                detail="Document and associated resources deleted.",
            )
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Document ownership changed before database deletion.",
        )

    return DocumentDeleteResponse(
        document_id=document_id,
        filename=doc_filename,
        status="deleted",
        detail="Document, Qdrant vectors, and stored PDF deleted successfully.",
    )


@router.post(
    "/upload",
    response_model=DocumentResponse,
    status_code=status.HTTP_201_CREATED,
    summary="Upload a PDF document (Admin)",
)
def upload_document(
    background_tasks: BackgroundTasks,
    file: UploadFile = File(...),
    db: Session = Depends(get_db),
    storage_service: StorageService = Depends(get_storage_service),
    ingestion_service: IngestionService = Depends(get_ingestion_service),
    session_factory: Callable[[], Session] = Depends(get_db_session_factory),
) -> DocumentResponse:
    """Validate PDF, upload to Supabase Storage, mark uploaded, and queue background ingestion."""
    return execute_upload_document(
        background_tasks=background_tasks,
        file=file,
        db=db,
        storage_service=storage_service,
        ingestion_service=ingestion_service,
        session_factory=session_factory,
    )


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


@router.post(
    "/{document_id}/reindex",
    response_model=DocumentResponse,
    status_code=status.HTTP_202_ACCEPTED,
    summary="Trigger document re-indexing (Admin)",
)
def reindex_document(
    document_id: uuid.UUID,
    background_tasks: BackgroundTasks,
    db: Session = Depends(get_db),
    ingestion_service: IngestionService = Depends(get_ingestion_service),
    session_factory: Callable[[], Session] = Depends(get_db_session_factory),
) -> DocumentResponse:
    """Atomically claim a document for re-indexing and schedule background ingestion."""
    return execute_reindex_document(
        document_id=document_id,
        background_tasks=background_tasks,
        db=db,
        ingestion_service=ingestion_service,
        session_factory=session_factory,
    )


@router.delete(
    "/{document_id}",
    response_model=DocumentDeleteResponse,
    status_code=status.HTTP_200_OK,
    summary="Delete a document, its Qdrant vectors, and its stored PDF (Admin)",
)
def delete_document(
    document_id: uuid.UUID,
    db: Session = Depends(get_db),
    storage_service: StorageService = Depends(get_storage_service),
    qdrant_service: QdrantVectorStoreService = Depends(get_qdrant_service),
    session_factory: Callable[[], Session] = Depends(get_db_session_factory),
) -> DocumentDeleteResponse:
    """Safely delete Qdrant vectors, Supabase Storage PDF, and PostgreSQL metadata."""
    return execute_delete_document(
        document_id=document_id,
        db=db,
        storage_service=storage_service,
        qdrant_service=qdrant_service,
        session_factory=session_factory,
    )
