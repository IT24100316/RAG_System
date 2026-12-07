from dataclasses import dataclass
from typing import Optional

from langchain_core.documents import Document
from langchain_text_splitters import RecursiveCharacterTextSplitter

from app.core.config import Settings, get_settings
from app.services.pdf_extraction_service import ExtractedPdfResult


class ChunkingError(Exception):
    """Raised when chunking configuration is invalid."""


@dataclass(frozen=True)
class TextChunk:
    """Single text chunk with source metadata for downstream embedding and Qdrant storage."""

    document_id: str
    filename: str
    page_number: int
    chunk_index: int
    total_pages: int
    text: str


class ChunkingService:
    """Splits extracted PDF pages into overlapping character chunks using Phase 2.3 settings."""

    def __init__(
        self,
        settings: Optional[Settings] = None,
        *,
        chunk_size: Optional[int] = None,
        chunk_overlap: Optional[int] = None,
    ):
        cfg = settings or get_settings()
        resolved_size = chunk_size if chunk_size is not None else cfg.CHUNK_SIZE
        resolved_overlap = chunk_overlap if chunk_overlap is not None else cfg.CHUNK_OVERLAP

        if resolved_size is None or resolved_size <= 0:
            raise ChunkingError("CHUNK_SIZE must be a positive integer.")
        if resolved_overlap is None or resolved_overlap < 0 or resolved_overlap >= resolved_size:
            raise ChunkingError("CHUNK_OVERLAP must be >= 0 and strictly less than CHUNK_SIZE.")

        self.chunk_size = resolved_size
        self.chunk_overlap = resolved_overlap
        self._splitter = RecursiveCharacterTextSplitter(
            chunk_size=self.chunk_size,
            chunk_overlap=self.chunk_overlap,
            length_function=len,
        )

    def chunk_extracted_pdf(self, extracted: ExtractedPdfResult) -> list[TextChunk]:
        """Split extracted PDF pages independently while preserving page metadata."""
        if not extracted.pages:
            return []

        lc_pages = [
            Document(
                page_content=page.text,
                metadata={
                    "document_id": str(extracted.document_id),
                    "filename": extracted.filename,
                    "page_number": page.page_number,
                    "total_pages": extracted.total_pages,
                },
            )
            for page in extracted.pages
        ]

        split_docs = self._splitter.split_documents(lc_pages)
        return [
            TextChunk(
                document_id=str(doc.metadata["document_id"]),
                filename=str(doc.metadata["filename"]),
                page_number=int(doc.metadata["page_number"]),
                chunk_index=idx,
                total_pages=int(doc.metadata["total_pages"]),
                text=doc.page_content,
            )
            for idx, doc in enumerate(split_docs)
        ]
