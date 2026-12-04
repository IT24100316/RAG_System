from typing import List, Optional
import uuid

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.models.document import Document, DocumentStatus


class DocumentRepository:
    """Data access layer for PostgreSQL Document metadata records."""

    @staticmethod
    def create_uploading(
        db: Session,
        *,
        document_id: uuid.UUID,
        filename: str,
        storage_bucket: str,
        file_size_bytes: int,
    ) -> Document:
        """Create an initial Document record before Supabase Storage upload."""
        document = Document(
            id=document_id,
            filename=filename,
            storage_bucket=storage_bucket,
            storage_path=None,
            has_stored_file=False,
            file_size_bytes=file_size_bytes,
            status=DocumentStatus.UPLOADING.value,
        )
        db.add(document)
        db.commit()
        db.refresh(document)
        return document

    @staticmethod
    def mark_uploaded(
        db: Session,
        document_id: uuid.UUID,
        *,
        storage_path: str,
    ) -> Document:
        """Mark document as uploaded after Supabase Storage upload succeeds."""
        document = DocumentRepository._get_or_raise(db, document_id)
        document.storage_path = storage_path
        document.has_stored_file = True
        document.status = DocumentStatus.UPLOADED.value
        document.error_message = None
        db.commit()
        db.refresh(document)
        return document

    @staticmethod
    def mark_processing(db: Session, document_id: uuid.UUID) -> Document:
        """Transition document into active ingestion processing."""
        document = DocumentRepository._get_or_raise(db, document_id)
        document.status = DocumentStatus.PROCESSING.value
        document.error_message = None
        db.commit()
        db.refresh(document)
        return document

    @staticmethod
    def mark_indexed(
        db: Session,
        document_id: uuid.UUID,
        *,
        page_count: int,
        chunk_count: int,
    ) -> Document:
        """Mark document as indexed with final page and chunk counts."""
        document = DocumentRepository._get_or_raise(db, document_id)
        document.page_count = page_count
        document.chunk_count = chunk_count
        document.status = DocumentStatus.INDEXED.value
        document.error_message = None
        db.commit()
        db.refresh(document)
        return document

    @staticmethod
    def mark_failed(
        db: Session,
        document_id: uuid.UUID,
        *,
        error_message: str,
        clear_storage: bool = False,
    ) -> Document:
        """Mark document as failed, optionally clearing stored file metadata."""
        document = DocumentRepository._get_or_raise(db, document_id)
        document.status = DocumentStatus.FAILED.value
        document.error_message = error_message
        if clear_storage:
            document.storage_path = None
            document.has_stored_file = False
        db.commit()
        db.refresh(document)
        return document

    @staticmethod
    def get_by_id(db: Session, document_id: uuid.UUID) -> Optional[Document]:
        """Fetch a single document by UUID."""
        return db.get(Document, document_id)

    @staticmethod
    def list_all(db: Session) -> List[Document]:
        """Return all documents ordered newest first."""
        stmt = select(Document).order_by(Document.created_at.desc())
        return list(db.scalars(stmt).all())

    @staticmethod
    def _get_or_raise(db: Session, document_id: uuid.UUID) -> Document:
        document = db.get(Document, document_id)
        if document is None:
            raise ValueError(f"Document {document_id} not found.")
        return document
