from typing import List, Optional

from pydantic import BaseModel, ConfigDict, Field, field_validator

from app.agents.main_agent import MainAgentStatus
from app.schemas.chat import CitationResponse
from app.schemas.memory import ConversationContext


class AgentQueryRequest(BaseModel):
    """User question payload for the Agentic RAG query endpoint."""

    model_config = ConfigDict(extra="forbid")

    question: str = Field(..., min_length=1, max_length=2000)
    conversation_context: Optional[ConversationContext] = None

    @field_validator("question", mode="before")
    @classmethod
    def strip_question(cls, value: object) -> object:
        if isinstance(value, str):
            return value.strip()
        return value


class AgentQueryResponse(BaseModel):
    """Structured response returned by the Single Main Agent endpoint."""

    status: MainAgentStatus
    original_question: str
    final_query: Optional[str] = None
    answer: str = ""
    citations: List[CitationResponse] = Field(default_factory=list)
    clarification_question: Optional[str] = None
    reason: Optional[str] = None
    used_fallback: bool = False
    retrieved_chunks_count: int = 0
    attempts_used: int = 0

    model_config = ConfigDict(from_attributes=True)
