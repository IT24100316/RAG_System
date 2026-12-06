from datetime import datetime, timedelta, timezone
from typing import List, Optional, Sequence
import uuid

from sqlalchemy import delete, func, select, update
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
        processing_claim_id: Optional[uuid.UUID] = None,
    ) -> Document:
        """Create an initial Document record before Supabase Storage upload."""
        document = Document(
            id=document_id,
            filename=filename,
            storage_bucket=storage_bucket,
            storage_path=None,
            has_stored_file=False,
            file_size_bytes=file_size_bytes,
            processing_claim_id=processing_claim_id,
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
        expected_claim_id: Optional[uuid.UUID] = None,
    ) -> Optional[Document]:
        """Mark document as uploaded, enforcing uploading status and claim ownership when provided."""
        if expected_claim_id is not None:
            now_utc = datetime.now(timezone.utc)
            stmt = (
                update(Document)
                .where(
                    Document.id == document_id,
                    Document.status == DocumentStatus.UPLOADING.value,
                    Document.processing_claim_id == expected_claim_id,
                )
                .values(
                    storage_path=storage_path,
                    has_stored_file=True,
                    status=DocumentStatus.UPLOADED.value,
                    error_message=None,
                    updated_at=now_utc,
                )
                .returning(Document.id)
            )
            updated_id = db.execute(stmt).scalar_one_or_none()
            if updated_id is None:
                db.rollback()
                return None
            db.commit()
            db.expire_all()
            return db.get(Document, document_id)

        document = DocumentRepository._get_or_raise(db, document_id)
        document.storage_path = storage_path
        document.has_stored_file = True
        document.status = DocumentStatus.UPLOADED.value
        document.error_message = None
        db.commit()
        db.refresh(document)
        return document

    @staticmethod
    def claim_for_processing(
        db: Session,
        document_id: uuid.UUID,
        *,
        allowed_statuses: Sequence[str] = (
            DocumentStatus.UPLOADED.value,
            DocumentStatus.FAILED.value,
            DocumentStatus.INDEXED.value,
        ),
        required_current_claim_id: Optional[uuid.UUID] = None,
        claim_id: Optional[uuid.UUID] = None,
        now: Optional[datetime] = None,
    ) -> Optional[Document]:
        """Atomically claim a document for processing with a unique processing_claim_id."""
        now_utc = now or datetime.now(timezone.utc)
        new_claim_id = claim_id or uuid.uuid4()
        conditions = [
            Document.id == document_id,
            Document.status.in_(list(allowed_statuses)),
        ]
        if required_current_claim_id is not None:
            conditions.append(Document.processing_claim_id == required_current_claim_id)

        stmt = (
            update(Document)
            .where(*conditions)
            .values(
                status=DocumentStatus.PROCESSING.value,
                error_message=None,
                processing_claim_id=new_claim_id,
                processing_heartbeat_at=now_utc,
                updated_at=now_utc,
            )
            .returning(Document.id)
        )
        claimed_id = db.execute(stmt).scalar_one_or_none()
        if claimed_id is None:
            db.rollback()
            return None
        db.commit()
        db.expire_all()
        return db.get(Document, document_id)

    @staticmethod
    def update_processing_heartbeat(
        db: Session,
        document_id: uuid.UUID,
        *,
        expected_claim_id: Optional[uuid.UUID] = None,
        now: Optional[datetime] = None,
    ) -> bool:
        """Refresh processing_heartbeat_at for an actively processing document."""
        now_utc = now or datetime.now(timezone.utc)
        conditions = [
            Document.id == document_id,
            Document.status == DocumentStatus.PROCESSING.value,
        ]
        if expected_claim_id is not None:
            conditions.append(Document.processing_claim_id == expected_claim_id)

        stmt = (
            update(Document)
            .where(*conditions)
            .values(
                processing_heartbeat_at=now_utc,
                updated_at=now_utc,
            )
            .returning(Document.id)
        )
        updated_id = db.execute(stmt).scalar_one_or_none()
        db.commit()
        return updated_id is not None

    @staticmethod
    def mark_processing(db: Session, document_id: uuid.UUID) -> Document:
        """Transition document into active ingestion processing."""
        document = DocumentRepository._get_or_raise(db, document_id)
        document.status = DocumentStatus.PROCESSING.value
        document.error_message = None
        document.processing_heartbeat_at = datetime.now(timezone.utc)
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
        active_ingestion_run_id: Optional[uuid.UUID] = None,
        expected_claim_id: Optional[uuid.UUID] = None,
    ) -> Document:
        """Mark document as indexed, enforcing claim ownership when expected_claim_id is given."""
        if expected_claim_id is not None:
            now_utc = datetime.now(timezone.utc)
            values: dict = {
                "page_count": page_count,
                "chunk_count": chunk_count,
                "status": DocumentStatus.INDEXED.value,
                "error_message": None,
                "processing_heartbeat_at": None,
                "processing_claim_id": None,
                "updated_at": now_utc,
            }
            if active_ingestion_run_id is not None:
                values["active_ingestion_run_id"] = active_ingestion_run_id
            stmt = (
                update(Document)
                .where(
                    Document.id == document_id,
                    Document.status == DocumentStatus.PROCESSING.value,
                    Document.processing_claim_id == expected_claim_id,
                )
                .values(**values)
                .returning(Document.id)
            )
            updated_id = db.execute(stmt).scalar_one_or_none()
            if updated_id is None:
                db.rollback()
                raise ValueError(
                    f"Document {document_id} claim ownership lost before mark_indexed."
                )
            db.commit()
            db.expire_all()
            doc = db.get(Document, document_id)
            if doc is None:
                raise ValueError(f"Document {document_id} not found.")
            return doc

        document = DocumentRepository._get_or_raise(db, document_id)
        document.page_count = page_count
        document.chunk_count = chunk_count
        document.status = DocumentStatus.INDEXED.value
        document.error_message = None
        document.processing_heartbeat_at = None
        document.processing_claim_id = None
        if active_ingestion_run_id is not None:
            document.active_ingestion_run_id = active_ingestion_run_id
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
        expected_claim_id: Optional[uuid.UUID] = None,
    ) -> Optional[Document]:
        """Mark document as failed, preserving active_ingestion_run_id and respecting ownership."""
        if expected_claim_id is not None:
            now_utc = datetime.now(timezone.utc)
            values: dict = {
                "status": DocumentStatus.FAILED.value,
                "error_message": error_message,
                "processing_heartbeat_at": None,
                "processing_claim_id": None,
                "updated_at": now_utc,
            }
            if clear_storage:
                values["storage_path"] = None
                values["has_stored_file"] = False
            stmt = (
                update(Document)
                .where(
                    Document.id == document_id,
                    Document.processing_claim_id == expected_claim_id,
                )
                .values(**values)
                .returning(Document.id)
            )
            updated_id = db.execute(stmt).scalar_one_or_none()
            if updated_id is None:
                db.rollback()
                return None
            db.commit()
            db.expire_all()
            return db.get(Document, document_id)

        document = DocumentRepository._get_or_raise(db, document_id)
        document.status = DocumentStatus.FAILED.value
        document.error_message = error_message
        document.processing_heartbeat_at = None
        document.processing_claim_id = None
        if clear_storage:
            document.storage_path = None
            document.has_stored_file = False
        db.commit()
        db.refresh(document)
        return document

    @staticmethod
    def mark_stale_processing_as_failed(
        db: Session,
        *,
        timeout_minutes: int,
        now: Optional[datetime] = None,
    ) -> List[uuid.UUID]:
        """Atomically mark genuinely stale processing documents as failed."""
        now_utc = now or datetime.now(timezone.utc)
        cutoff = now_utc - timedelta(minutes=timeout_minutes)
        stmt = (
            update(Document)
            .where(
                Document.status == DocumentStatus.PROCESSING.value,
                func.coalesce(Document.processing_heartbeat_at, Document.updated_at) < cutoff,
            )
            .values(
                status=DocumentStatus.FAILED.value,
                error_message=(
                    "Ingestion timed out or was interrupted before completion. "
                    "Trigger re-index to retry."
                ),
                processing_heartbeat_at=None,
                processing_claim_id=None,
                updated_at=now_utc,
            )
            .returning(Document.id)
        )
        stale_ids = list(db.execute(stmt).scalars().all())
        db.commit()
        return stale_ids

    @staticmethod
    def mark_stale_uploading_as_failed(
        db: Session,
        *,
        timeout_minutes: int,
        now: Optional[datetime] = None,
    ) -> List[uuid.UUID]:
        """Atomically mark genuinely stale uploading documents as failed."""
        now_utc = now or datetime.now(timezone.utc)
        cutoff = now_utc - timedelta(minutes=timeout_minutes)
        stmt = (
            update(Document)
            .where(
                Document.status == DocumentStatus.UPLOADING.value,
                Document.updated_at < cutoff,
            )
            .values(
                status=DocumentStatus.FAILED.value,
                error_message=(
                    "Upload timed out or was interrupted before completion. "
                    "Delete and re-upload."
                ),
                processing_heartbeat_at=None,
                processing_claim_id=None,
                updated_at=now_utc,
            )
            .returning(Document.id)
        )
        stale_ids = list(db.execute(stmt).scalars().all())
        db.commit()
        return stale_ids

    @staticmethod
    def delete(
        db: Session,
        document_id: uuid.UUID,
        *,
        expected_claim_id: Optional[uuid.UUID] = None,
    ) -> bool:
        """Delete a document record by UUID (and expected_claim_id if provided)."""
        conditions = [Document.id == document_id]
        if expected_claim_id is not None:
            conditions.append(Document.processing_claim_id == expected_claim_id)
        stmt = delete(Document).where(*conditions)
        result = db.execute(stmt)
        db.commit()
        return bool(result.rowcount and result.rowcount > 0)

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
    def list_active_ingestion_runs(db: Session) -> dict[uuid.UUID, uuid.UUID]:
        """Return {document_id: active_ingestion_run_id} for all searchable documents."""
        stmt = select(Document.id, Document.active_ingestion_run_id).where(
            Document.active_ingestion_run_id.is_not(None)
        )
        rows = db.execute(stmt).all()
        return {
            row.id: row.active_ingestion_run_id
            for row in rows
            if row.active_ingestion_run_id is not None
        }

    @staticmethod
    def _get_or_raise(db: Session, document_id: uuid.UUID) -> Document:
        document = db.get(Document, document_id)
        if document is None:
            raise ValueError(f"Document {document_id} not found.")
        return document
