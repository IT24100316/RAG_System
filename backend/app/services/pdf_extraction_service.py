from dataclasses import dataclass
import uuid

import pymupdf


class PdfExtractionError(Exception):
    """Raised when a PDF cannot be opened or contains no extractable text."""


@dataclass(frozen=True)
class ExtractedPage:
    """Cleaned text extracted from a single 1-based PDF page."""

    page_number: int
    text: str


@dataclass(frozen=True)
class ExtractedPdfResult:
    """In-memory result of extracting text from a PDF document."""

    document_id: uuid.UUID
    filename: str
    total_pages: int
    pages: list[ExtractedPage]


def clean_extracted_text(text: str) -> str:
    """Normalize hyphenated line breaks and whitespace matching Phase 2.3."""
    cleaned = text.replace("-\n", "")
    return " ".join(cleaned.split())


class PdfExtractionService:
    """Extracts cleaned, page-numbered text from in-memory PDF bytes via PyMuPDF."""

    def extract_pages(
        self,
        pdf_bytes: bytes,
        *,
        document_id: uuid.UUID,
        filename: str,
    ) -> ExtractedPdfResult:
        """Extract non-empty pages from PDF bytes using 1-based page numbering."""
        if not pdf_bytes:
            raise PdfExtractionError(f"PDF '{filename}' is empty.")

        pages: list[ExtractedPage] = []
        try:
            with pymupdf.open(stream=pdf_bytes, filetype="pdf") as doc:
                total_pages = len(doc)
                if total_pages == 0:
                    raise PdfExtractionError(f"PDF '{filename}' has zero pages.")

                for idx, page in enumerate(doc):
                    cleaned = clean_extracted_text(page.get_text())
                    if cleaned:
                        pages.append(ExtractedPage(page_number=idx + 1, text=cleaned))
        except PdfExtractionError:
            raise
        except Exception as exc:
            raise PdfExtractionError(f"Failed to read PDF '{filename}': {exc}") from exc

        if not pages:
            raise PdfExtractionError(
                f"No extractable text found in PDF '{filename}' (scanned/image-only PDFs are not supported)."
            )

        return ExtractedPdfResult(
            document_id=document_id,
            filename=filename,
            total_pages=total_pages,
            pages=pages,
        )
