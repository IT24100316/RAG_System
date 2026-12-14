from dataclasses import dataclass, field
import logging
import re
from typing import Any, Optional, Sequence

from sqlalchemy.orm import Session

from app.core.config import Settings, get_settings
from app.repositories.document_repository import DocumentRepository
from app.services.embedding_service import EmbeddingService
from app.services.llm_service import (
    FALLBACK_ANSWER,
    LLMService,
    resolve_conversation_context,
)
from app.services.qdrant_service import QdrantVectorStoreService, RetrievedChunk

logger = logging.getLogger(__name__)

EMPTY_KB_FALLBACK = (
    "No indexed documents are currently available in the knowledge base. "
    "Please upload and index at least one PDF document first."
)

_INLINE_CITATION_RE = re.compile(
    r"\[([^\[\]]+?),\s*Page\s+(\d+)\]",
    re.IGNORECASE,
)


class RAGQueryError(Exception):
    """Raised when a user query is invalid."""


@dataclass(frozen=True)
class CitationItem:
    """Source citation constructed exclusively from validated Qdrant payloads."""

    document_id: str
    filename: str
    page_number: int
    chunk_index: int
    score: float
    snippet: str


@dataclass(frozen=True)
class RAGQueryResult:
    """Complete response produced by the Phase 2.5 RAG query pipeline."""

    question: str
    answer: str
    citations: list[CitationItem]
    used_fallback: bool
    retrieved_chunks_count: int
    model: Optional[str] = None
    temperature: Optional[float] = None
    retrieved_chunks: list[RetrievedChunk] = field(default_factory=list)


def build_context(hits: Sequence[RetrievedChunk]) -> str:
    """Format validated retrieved chunks into labeled source blocks for the LLM."""
    return "\n\n".join(
        f"[Source: {hit.filename}, Page {hit.page_number}]\n{hit.text}"
        for hit in hits
    )


def _make_snippet(text: str, max_len: int = 220) -> str:
    cleaned = " ".join(text.split())
    if len(cleaned) <= max_len:
        return cleaned
    return cleaned[: max_len - 3].rstrip() + "..."


def _deduplicate_hits(hits: Sequence[RetrievedChunk]) -> list[RetrievedChunk]:
    best_by_page: dict[tuple[str, int], RetrievedChunk] = {}
    for hit in hits:
        key = (hit.document_id, hit.page_number)
        existing = best_by_page.get(key)
        if existing is None or hit.score > existing.score:
            best_by_page[key] = hit
    return sorted(best_by_page.values(), key=lambda h: h.score, reverse=True)


def _validate_answer_and_build_citations(
    answer: str,
    hits: Sequence[RetrievedChunk],
    *,
    used_fallback: bool,
) -> tuple[str, list[CitationItem]]:
    """Strip unverified inline citations and build deduplicated payload-only citations."""
    if used_fallback or not hits:
        return answer, []

    valid_pairs = {(hit.filename.strip().lower(), hit.page_number) for hit in hits}
    cited_valid_pairs: set[tuple[str, int]] = set()

    def _filter_inline(match: re.Match[str]) -> str:
        fname = match.group(1).strip()
        page = int(match.group(2))
        pair = (fname.lower(), page)
        if pair in valid_pairs:
            cited_valid_pairs.add(pair)
            return match.group(0)
        logger.warning("Stripped unverified inline citation [%s, Page %d].", fname, page)
        return ""

    cleaned_answer = _INLINE_CITATION_RE.sub(_filter_inline, answer)
    cleaned_answer = re.sub(r"\s+([.,;!?])", r"\1", cleaned_answer)
    cleaned_answer = re.sub(r" {2,}", " ", cleaned_answer).strip()

    deduped = _deduplicate_hits(hits)
    if cited_valid_pairs:
        selected = [
            h for h in deduped if (h.filename.strip().lower(), h.page_number) in cited_valid_pairs
        ]
        if not selected:
            selected = deduped
    else:
        selected = deduped

    citations = [
        CitationItem(
            document_id=hit.document_id,
            filename=hit.filename,
            page_number=hit.page_number,
            chunk_index=hit.chunk_index,
            score=round(hit.score, 4),
            snippet=_make_snippet(hit.text),
        )
        for hit in selected
    ]
    return cleaned_answer, citations


class RAGQueryService:
    """Orchestrates query embedding, active-run Qdrant retrieval, LLM generation, and citations."""

    def __init__(
        self,
        *,
        settings: Optional[Settings] = None,
        embedding_service: Optional[EmbeddingService] = None,
        qdrant_service: Optional[QdrantVectorStoreService] = None,
        llm_service: Optional[LLMService] = None,
    ):
        self._settings = settings or get_settings()
        self._embedder = embedding_service or EmbeddingService(settings=self._settings)
        self._qdrant = qdrant_service or QdrantVectorStoreService(settings=self._settings)
        self._llm = llm_service or LLMService(settings=self._settings)

    def answer_question(
        self,
        db: Session,
        question: str,
        *,
        conversation_context: Optional[Any] = None,
    ) -> RAGQueryResult:
        """Execute the end-to-end Phase 2.5 RAG query pipeline for a user question."""
        if not isinstance(question, str) or not question.strip():
            raise RAGQueryError("Question must be a non-empty string.")
        clean_question = question.strip()
        usable_context = resolve_conversation_context(conversation_context)

        # 1. Fetch active (document_id -> active_ingestion_run_id) pairs from PostgreSQL
        active_runs = DocumentRepository.list_active_ingestion_runs(db)
        if not active_runs:
            return RAGQueryResult(
                question=clean_question,
                answer=EMPTY_KB_FALLBACK,
                citations=[],
                used_fallback=True,
                retrieved_chunks_count=0,
            )

        # 2. Embed user question using RETRIEVAL_QUERY
        query_vector = self._embedder.embed_query(clean_question)

        # 3. Retrieve Top-K validated chunks from Qdrant restricted to active runs
        hits = self._qdrant.search_similar_chunks(
            query_vector,
            active_runs=active_runs,
            top_k=self._settings.RAG_TOP_K,
            score_threshold=self._settings.RAG_SCORE_THRESHOLD,
        )
        if not hits:
            return RAGQueryResult(
                question=clean_question,
                answer=FALLBACK_ANSWER,
                citations=[],
                used_fallback=True,
                retrieved_chunks_count=0,
            )

        # 4. Build context and generate grounded answer
        context = build_context(hits)
        if usable_context is not None:
            llm_res = self._llm.generate_answer(
                question=clean_question,
                context=context,
                conversation_context=usable_context,
            )
        else:
            llm_res = self._llm.generate_answer(question=clean_question, context=context)

        # 5. Validate inline citations and build deduplicated payload-only citations
        cleaned_answer, citations = _validate_answer_and_build_citations(
            llm_res.answer,
            hits,
            used_fallback=llm_res.used_fallback,
        )

        return RAGQueryResult(
            question=clean_question,
            answer=cleaned_answer,
            citations=citations,
            used_fallback=llm_res.used_fallback,
            retrieved_chunks_count=len(hits),
            model=llm_res.model,
            temperature=llm_res.temperature,
            retrieved_chunks=list(hits),
        )
