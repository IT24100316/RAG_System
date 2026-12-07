from typing import Callable
import uuid

from fastapi import APIRouter, BackgroundTasks, Depends, File, UploadFile, status
from sqlalchemy.orm import Session

from app.api.routes.documents import (
    execute_delete_document,
    execute_reindex_document,
    execute_upload_document,
    get_db_session_factory,
    get_ingestion_service,
    get_qdrant_service,
    get_storage_service,
)
from app.core.internal_auth import require_internal_api_key
from app.database.session import get_db
from app.schemas.document import DocumentDeleteResponse, DocumentResponse
from app.services.ingestion_service import IngestionService
from app.services.qdrant_service import QdrantVectorStoreService
from app.services.storage_service import StorageService

router = APIRouter(
    prefix="/internal/documents",
    tags=["Internal Documents"],
    dependencies=[Depends(require_internal_api_key)],
)


@router.post(
    "/upload",
    response_model=DocumentResponse,
    status_code=status.HTTP_201_CREATED,
    summary="Upload a PDF document (Internal service-to-service)",
)
def internal_upload_document(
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


@router.post(
    "/{document_id}/reindex",
    response_model=DocumentResponse,
    status_code=status.HTTP_202_ACCEPTED,
    summary="Trigger document re-indexing (Internal service-to-service)",
)
def internal_reindex_document(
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
    summary="Delete a document, its Qdrant vectors, and its stored PDF (Internal service-to-service)",
)
def internal_delete_document(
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
