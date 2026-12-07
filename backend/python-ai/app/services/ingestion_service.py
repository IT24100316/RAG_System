from dataclasses import dataclass
import logging
from typing import Optional
import uuid

from sqlalchemy.orm import Session

from app.core.config import Settings, get_settings
from app.models.document import DocumentStatus
from app.repositories.document_repository import DocumentRepository
from app.services.chunking_service import ChunkingService
from app.services.embedding_service import EmbeddingService
from app.services.pdf_extraction_service import PdfExtractionService
from app.services.qdrant_service import QdrantVectorStoreService
from app.services.storage_service import StorageService

logger = logging.getLogger(__name__)


class IngestionError(Exception):
    """Raised when document ingestion fails before database activation."""


@dataclass(frozen=True)
class IngestionResult:
    """Outcome of a single document ingestion or re-indexing run."""

    document_id: uuid.UUID
    ingestion_run_id: uuid.UUID
    claimed: bool
    status: str
    page_count: Optional[int]
    chunk_count: int
    cleanup_warning: Optional[str] = None


class IngestionService:
    """Orchestrates safe, heartbeat-tracked PDF ingestion and zero-downtime re-indexing."""

    def __init__(
        self,
        *,
        settings: Optional[Settings] = None,
        storage_service: Optional[StorageService] = None,
        extraction_service: Optional[PdfExtractionService] = None,
        chunking_service: Optional[ChunkingService] = None,
        embedding_service: Optional[EmbeddingService] = None,
        qdrant_service: Optional[QdrantVectorStoreService] = None,
    ):
        self._settings = settings or get_settings()
        self._storage = storage_service or StorageService(settings=self._settings)
        self._extractor = extraction_service or PdfExtractionService()
        self._chunker = chunking_service or ChunkingService(settings=self._settings)
        self._embedder = embedding_service or EmbeddingService(settings=self._settings)
        self._qdrant = qdrant_service or QdrantVectorStoreService(settings=self._settings)

    def _sanitize_error(self, exc: Exception) -> str:
        msg = str(exc) or exc.__class__.__name__
        for secret in (
            self._settings.GEMINI_API_KEY,
            self._settings.SUPABASE_SERVICE_ROLE_KEY,
            self._settings.QDRANT_API_KEY,
        ):
            if secret:
                msg = msg.replace(secret, "[REDACTED]")
        return msg

    def _refresh_heartbeat(
        self,
        db: Session,
        document_id: uuid.UUID,
        run_id: uuid.UUID,
        stage: str,
        *,
        expected_claim_id: Optional[uuid.UUID] = None,
    ) -> None:
        if not DocumentRepository.update_processing_heartbeat(
            db,
            document_id,
            expected_claim_id=expected_claim_id,
        ):
            raise IngestionError(
                f"Failed to update processing heartbeat after '{stage}' "
                f"for document {document_id} (run {run_id})."
            )

    def _cleanup_failed_run(self, document_id: uuid.UUID, run_id: uuid.UUID) -> None:
        try:
            self._qdrant.delete_by_document_and_run(document_id, run_id)
        except Exception as cleanup_exc:
            logger.warning(
                "Best-effort Qdrant cleanup failed for failed run %s of document %s: %s",
                run_id,
                document_id,
                self._sanitize_error(cleanup_exc),
            )

    def ingest_document(
        self,
        db: Session,
        document_id: uuid.UUID,
        *,
        ingestion_run_id: Optional[uuid.UUID] = None,
        already_claimed: bool = False,
        expected_claim_id: Optional[uuid.UUID] = None,
    ) -> IngestionResult:
        """Execute the full ingestion workflow for document_id using an isolated DB session."""
        run_id = ingestion_run_id or uuid.uuid4()
        if already_claimed:
            claimed_doc = DocumentRepository.get_by_id(db, document_id)
            if (
                claimed_doc is None
                or claimed_doc.status != DocumentStatus.PROCESSING.value
                or expected_claim_id is None
                or claimed_doc.processing_claim_id != expected_claim_id
            ):
                logger.info(
                    "Document %s claim ownership check failed for run %s; skipping.",
                    document_id,
                    run_id,
                )
                return IngestionResult(
                    document_id=document_id,
                    ingestion_run_id=run_id,
                    claimed=False,
                    status="skipped",
                    page_count=None,
                    chunk_count=0,
                )
            active_claim_id: Optional[uuid.UUID] = expected_claim_id
        else:
            if expected_claim_id is not None:
                claimed_doc = DocumentRepository.claim_for_processing(
                    db,
                    document_id,
                    allowed_statuses=(DocumentStatus.UPLOADED.value,),
                    required_current_claim_id=expected_claim_id,
                )
            else:
                claimed_doc = DocumentRepository.claim_for_processing(db, document_id)
            if claimed_doc is None:
                logger.info("Document %s could not be claimed for run %s; skipping.", document_id, run_id)
                return IngestionResult(
                    document_id=document_id,
                    ingestion_run_id=run_id,
                    claimed=False,
                    status="skipped",
                    page_count=None,
                    chunk_count=0,
                )
            active_claim_id = claimed_doc.processing_claim_id

        new_run_upsert_attempted = False
        activated = False

        try:
            if not claimed_doc.has_stored_file or not claimed_doc.storage_path:
                raise IngestionError(
                    f"Document {document_id} (run {run_id}) has no stored PDF path."
                )
            if not claimed_doc.storage_bucket or not claimed_doc.storage_bucket.strip():
                raise IngestionError(
                    f"Document {document_id} (run {run_id}) has no valid storage_bucket."
                )

            # 1. Download PDF from Supabase Storage using the document's recorded bucket
            pdf_bytes = self._storage.download_pdf(
                claimed_doc.storage_path,
                bucket=claimed_doc.storage_bucket.strip(),
            )
            self._refresh_heartbeat(
                db, document_id, run_id, "download", expected_claim_id=active_claim_id
            )

            # 2. Extract cleaned per-page text
            extracted = self._extractor.extract_pages(
                pdf_bytes,
                document_id=document_id,
                filename=claimed_doc.filename,
            )
            self._refresh_heartbeat(
                db, document_id, run_id, "extraction", expected_claim_id=active_claim_id
            )

            # 3. Chunk text with 300/50 Phase 2.3 configuration
            chunks = self._chunker.chunk_extracted_pdf(extracted)
            if not chunks:
                raise IngestionError(
                    f"Chunking produced 0 chunks for document {document_id} (run {run_id})."
                )

            # 4. Generate L2-normalized Gemini embeddings with per-batch heartbeat
            embedded_chunks = self._embedder.embed_chunks(
                chunks,
                on_batch_complete=lambda: self._refresh_heartbeat(
                    db, document_id, run_id, "embedding_batch", expected_claim_id=active_claim_id
                ),
            )
            self._refresh_heartbeat(
                db, document_id, run_id, "embedding", expected_claim_id=active_claim_id
            )

            # 5. Upsert new run vectors to Qdrant (without touching previous active run)
            new_run_upsert_attempted = True
            upserted_count = self._qdrant.upsert_embedded_chunks(
                embedded_chunks,
                ingestion_run_id=run_id,
                on_batch_complete=lambda: self._refresh_heartbeat(
                    db, document_id, run_id, "qdrant_upsert_batch", expected_claim_id=active_claim_id
                ),
            )
            self._refresh_heartbeat(
                db, document_id, run_id, "qdrant_upsert", expected_claim_id=active_claim_id
            )

            # 6. Activate new run in PostgreSQL BEFORE deleting older vectors
            DocumentRepository.mark_indexed(
                db,
                document_id,
                page_count=extracted.total_pages,
                chunk_count=upserted_count,
                active_ingestion_run_id=run_id,
                expected_claim_id=active_claim_id,
            )
            activated = True
        except Exception as exc:
            if not activated and new_run_upsert_attempted:
                self._cleanup_failed_run(document_id, run_id)

            safe_msg = self._sanitize_error(exc)
            if not activated:
                try:
                    DocumentRepository.mark_failed(
                        db,
                        document_id,
                        error_message=safe_msg,
                        expected_claim_id=active_claim_id,
                    )
                except Exception as db_exc:
                    logger.exception(
                        "Failed to mark document %s (run %s) as failed: %s",
                        document_id,
                        run_id,
                        self._sanitize_error(db_exc),
                    )
                if isinstance(exc, IngestionError):
                    raise IngestionError(safe_msg) from exc
                raise IngestionError(
                    f"Ingestion failed for document {document_id} (run {run_id}): {safe_msg}"
                ) from exc

        # 7. Post-activation cleanup of older Qdrant runs (never marks indexed doc as failed)
        cleanup_warning: Optional[str] = None
        try:
            self._qdrant.delete_other_runs(document_id, keep_ingestion_run_id=run_id)
        except Exception as cleanup_exc:
            cleanup_warning = (
                f"Post-activation old-vector cleanup failed for document {document_id} "
                f"(active run {run_id}): {self._sanitize_error(cleanup_exc)}"
            )
            logger.warning(cleanup_warning)

        return IngestionResult(
            document_id=document_id,
            ingestion_run_id=run_id,
            claimed=True,
            status=DocumentStatus.INDEXED.value,
            page_count=extracted.total_pages,
            chunk_count=upserted_count,
            cleanup_warning=cleanup_warning,
        )
