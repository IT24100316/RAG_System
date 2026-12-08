from typing import Optional

from pydantic import BaseModel, ConfigDict, Field, field_validator

MAX_SUMMARY_TEXT_LENGTH = 12_000
MAX_SUMMARY_TURN_USER_LENGTH = 10_000
MAX_SUMMARY_TURN_ASSISTANT_LENGTH = 30_000
MAX_SUMMARY_TURNS_COUNT = 50


class ConversationTurnContext(BaseModel):
    """Single completed user-assistant exchange passed as conversation context."""

    model_config = ConfigDict(extra="ignore")

    user_content: str = Field(..., min_length=1)
    assistant_content: str = Field(..., min_length=1)

    @field_validator("user_content", "assistant_content", mode="before")
    @classmethod
    def strip_required_text(cls, value: object) -> object:
        if isinstance(value, str):
            return value.strip()
        return value


class ConversationContext(BaseModel):
    """Optional conversation memory context forwarded from Node.js to Python AI."""

    model_config = ConfigDict(extra="ignore")

    summary_text: Optional[str] = None
    recent_turns: list[ConversationTurnContext] = Field(default_factory=list)

    @field_validator("summary_text", mode="before")
    @classmethod
    def normalize_summary_text(cls, value: object) -> Optional[str]:
        if value is None:
            return None
        if isinstance(value, str):
            cleaned = value.strip()
            return cleaned if cleaned else None
        return value  # type: ignore[return-value]


class SummarizeTurnInput(ConversationTurnContext):
    """Single completed turn input for stateless summary generation (forbids DB IDs/extra fields)."""

    model_config = ConfigDict(extra="forbid")

    user_content: str = Field(..., min_length=1, max_length=MAX_SUMMARY_TURN_USER_LENGTH)
    assistant_content: str = Field(..., min_length=1, max_length=MAX_SUMMARY_TURN_ASSISTANT_LENGTH)


class SummarizeMemoryRequest(BaseModel):
    """Stateless summarization request sent from Node.js to POST /internal/memory/summarize."""

    model_config = ConfigDict(extra="forbid")

    previous_summary: Optional[str] = Field(default=None, max_length=MAX_SUMMARY_TEXT_LENGTH)
    turns: list[SummarizeTurnInput] = Field(
        ...,
        min_length=1,
        max_length=MAX_SUMMARY_TURNS_COUNT,
    )

    @field_validator("previous_summary", mode="before")
    @classmethod
    def normalize_previous_summary(cls, value: object) -> Optional[str]:
        if value is None:
            return None
        if isinstance(value, str):
            cleaned = value.strip()
            return cleaned if cleaned else None
        return value  # type: ignore[return-value]


class SummarizeMemoryResponse(BaseModel):
    """Stateless summary response returned by POST /internal/memory/summarize."""

    summary_text: str = Field(..., min_length=1, max_length=MAX_SUMMARY_TEXT_LENGTH)

    @field_validator("summary_text", mode="before")
    @classmethod
    def strip_summary_text(cls, value: object) -> object:
        if isinstance(value, str):
            return value.strip()
        return value
