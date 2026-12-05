from typing import List

from pydantic import BaseModel, ConfigDict, Field, field_validator


class ChatQueryRequest(BaseModel):
    """User question payload for the basic RAG query endpoint."""

    question: str = Field(..., min_length=1, max_length=2000)

    @field_validator("question", mode="before")
    @classmethod
    def strip_question(cls, value: object) -> object:
        if isinstance(value, str):
            return value.strip()
        return value


class CitationResponse(BaseModel):
    """Source citation derived strictly from retrieved Qdrant payloads."""

    document_id: str
    filename: str
    page_number: int
    chunk_index: int
    score: float
    snippet: str

    model_config = ConfigDict(from_attributes=True)


class ChatQueryResponse(BaseModel):
    """Grounded RAG answer response with validated source citations."""

    question: str
    answer: str
    citations: List[CitationResponse]
    used_fallback: bool
    retrieved_chunks_count: int

    model_config = ConfigDict(from_attributes=True)
