import uuid

import pymupdf
import pytest

from app.core.config import Settings
from app.services.chunking_service import ChunkingError, ChunkingService
from app.services.pdf_extraction_service import (
    ExtractedPdfResult,
    PdfExtractionError,
    PdfExtractionService,
    clean_extracted_text,
)


def _build_pdf_bytes(page_texts: list[str]) -> bytes:
    """Create a valid in-memory PDF with one page per entry in page_texts."""
    with pymupdf.open() as doc:
        for text in page_texts:
            page = doc.new_page()
            if text:
                page.insert_text((72, 72), text)
        return doc.tobytes()


def test_clean_extracted_text_matches_phase_2_3_rules():
    raw = "Intro-\n  duction to   experi-\nmental\n\n  RAG   systems.\t"
    assert clean_extracted_text(raw) == "Intro duction to experimental RAG systems."

    hyphen_newline = "hyphen-\nated   word\n\n  next"
    assert clean_extracted_text(hyphen_newline) == "hyphenated word next"


def test_extract_normal_multipage_pdf_preserves_metadata_and_1_based_pages():
    pdf_bytes = _build_pdf_bytes([
        "Page one discusses Expert Systems.",
        "Page two discusses Forward Chaining.",
        "Page three discusses Backward Chaining.",
    ])
    doc_id = uuid.uuid4()
    service = PdfExtractionService()

    result = service.extract_pages(pdf_bytes, document_id=doc_id, filename="lecture_3.pdf")

    assert result.document_id == doc_id
    assert result.filename == "lecture_3.pdf"
    assert result.total_pages == 3
    assert [p.page_number for p in result.pages] == [1, 2, 3]
    assert "Expert Systems" in result.pages[0].text
    assert "Backward Chaining" in result.pages[2].text


def test_extract_skips_empty_pages_while_preserving_original_page_numbers():
    pdf_bytes = _build_pdf_bytes([
        "First non-empty page.",
        "   ",
        "Third page after blank page.",
    ])
    doc_id = uuid.uuid4()
    service = PdfExtractionService()

    result = service.extract_pages(pdf_bytes, document_id=doc_id, filename="with_blank.pdf")

    assert result.total_pages == 3
    assert len(result.pages) == 2
    assert [p.page_number for p in result.pages] == [1, 3]


def test_extract_raises_on_invalid_empty_or_all_blank_pdf():
    doc_id = uuid.uuid4()
    service = PdfExtractionService()

    with pytest.raises(PdfExtractionError, match="empty"):
        service.extract_pages(b"", document_id=doc_id, filename="empty.pdf")

    with pytest.raises(PdfExtractionError, match="Failed to read PDF"):
        service.extract_pages(b"not a valid pdf stream", document_id=doc_id, filename="bad.pdf")

    blank_pdf = _build_pdf_bytes(["", "   "])
    with pytest.raises(PdfExtractionError, match="No extractable text"):
        service.extract_pages(blank_pdf, document_id=doc_id, filename="scanned.pdf")


def test_chunking_uses_300_50_settings_overlap_and_sequential_indices():
    long_sentences = "\n".join(f"Sentence {i:02d} explains machine learning concepts clearly." for i in range(15))
    pdf_bytes = _build_pdf_bytes([long_sentences, "Short second page content."])
    doc_id = uuid.uuid4()

    extracted = PdfExtractionService().extract_pages(pdf_bytes, document_id=doc_id, filename="ml.pdf")
    settings = Settings(_env_file=None)
    chunker = ChunkingService(settings=settings)

    assert chunker.chunk_size == 300
    assert chunker.chunk_overlap == 50

    chunks = chunker.chunk_extracted_pdf(extracted)
    assert len(chunks) > 2
    assert all(len(c.text) <= 300 for c in chunks)
    assert [c.chunk_index for c in chunks] == list(range(len(chunks)))
    assert all(c.document_id == str(doc_id) and c.filename == "ml.pdf" for c in chunks)
    assert all(c.total_pages == 2 for c in chunks)

    # Verify page metadata preservation and overlap between consecutive chunks on page 1
    page1_chunks = [c for c in chunks if c.page_number == 1]
    page2_chunks = [c for c in chunks if c.page_number == 2]
    assert len(page1_chunks) >= 2
    assert len(page2_chunks) == 1
    assert any(word in page1_chunks[1].text for word in page1_chunks[0].text.split()[-6:])


def test_chunking_empty_document_returns_empty_list_and_validates_config():
    doc_id = uuid.uuid4()
    empty_extracted = ExtractedPdfResult(
        document_id=doc_id,
        filename="empty.pdf",
        total_pages=0,
        pages=[],
    )
    chunker = ChunkingService(settings=Settings(_env_file=None))
    assert chunker.chunk_extracted_pdf(empty_extracted) == []

    with pytest.raises(ChunkingError):
        ChunkingService(settings=Settings(_env_file=None, CHUNK_SIZE=0))

    with pytest.raises(ChunkingError):
        ChunkingService(settings=Settings(_env_file=None, CHUNK_SIZE=100, CHUNK_OVERLAP=100))


def test_chunking_multiple_documents_maintains_separate_metadata():
    extractor = PdfExtractionService()
    chunker = ChunkingService(settings=Settings(_env_file=None))

    doc_a = uuid.uuid4()
    doc_b = uuid.uuid4()
    ext_a = extractor.extract_pages(_build_pdf_bytes(["Doc A page 1 text."]), document_id=doc_a, filename="a.pdf")
    ext_b = extractor.extract_pages(_build_pdf_bytes(["Doc B page 1 text."]), document_id=doc_b, filename="b.pdf")

    chunks_a = chunker.chunk_extracted_pdf(ext_a)
    chunks_b = chunker.chunk_extracted_pdf(ext_b)

    assert len(chunks_a) == 1 and len(chunks_b) == 1
    assert chunks_a[0].document_id == str(doc_a) and chunks_a[0].filename == "a.pdf"
    assert chunks_b[0].document_id == str(doc_b) and chunks_b[0].filename == "b.pdf"
