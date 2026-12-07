from functools import lru_cache
import json
from pathlib import Path
from typing import Annotated, List, Optional

from pydantic import field_validator
from pydantic_settings import BaseSettings, NoDecode, SettingsConfigDict


BASE_DIR = Path(__file__).resolve().parents[2]
REPO_ROOT = Path(__file__).resolve().parents[4]


class Settings(BaseSettings):
    """Application settings loaded from environment variables or .env files."""

    APP_NAME: str = "Advanced Agentic RAG System"
    APP_ENV: str = "development"
    APP_VERSION: str = "0.1.0"
    DEBUG: bool = True
    LOG_LEVEL: str = "INFO"

    BACKEND_CORS_ORIGINS: Annotated[List[str], NoDecode] = [
        "http://localhost:5173",
        "http://127.0.0.1:5173",
    ]

    # PostgreSQL (Supabase Session Pooler in Dev & Prod)
    DATABASE_URL: str = "postgresql+psycopg://postgres:postgres@localhost:5432/rag_system"
    DB_CONNECT_TIMEOUT: int = 5

    # Supabase Storage (Private Bucket - Backend Only)
    SUPABASE_URL: str = ""
    SUPABASE_SERVICE_ROLE_KEY: str = ""
    SUPABASE_STORAGE_BUCKET: str = "rag-documents-dev"

    # Qdrant (Local: HOST/PORT | Cloud: QDRANT_URL + QDRANT_API_KEY)
    QDRANT_URL: str = ""
    QDRANT_HOST: str = "localhost"
    QDRANT_PORT: int = 6333
    QDRANT_API_KEY: str = ""
    QDRANT_COLLECTION_NAME: str = "document_chunks"
    QDRANT_VECTOR_SIZE: int = 768
    QDRANT_DISTANCE_METRIC: str = "Cosine"
    QDRANT_UPSERT_BATCH_SIZE: int = 64

    # Gemini API (Verified in Sub-Phase 2.3/2.4)
    GEMINI_API_KEY: str = ""
    GEMINI_EMBEDDING_MODEL: str = "gemini-embedding-001"
    EMBEDDING_BATCH_SIZE: int = 20
    GEMINI_LLM_MODEL: str = "gemini-3.5-flash-lite"
    LLM_TEMPERATURE: float = 0.0

    # Ingestion & Basic RAG Settings (CHUNK_SIZE/OVERLAP finalized in Phase 2.3)
    MAX_UPLOAD_SIZE_MB: int = 20
    CHUNK_SIZE: Optional[int] = 300
    CHUNK_OVERLAP: Optional[int] = 50
    STALE_UPLOADING_TIMEOUT_MINUTES: int = 5
    STALE_PROCESSING_TIMEOUT_MINUTES: int = 15
    RAG_TOP_K: int = 5
    RAG_SCORE_THRESHOLD: Optional[float] = 0.60

    # Local File Storage (Phase 1 fallback path; Phase 2 uses Supabase Storage)
    STORAGE_DIR: str = str(REPO_ROOT / "storage" / "documents")

    # Authentication & JWT (Phase 5.2)
    JWT_SECRET_KEY: str = ""
    JWT_ALGORITHM: str = "HS256"
    ACCESS_TOKEN_EXPIRE_MINUTES: int = 60

    # Internal Service-to-Service Auth (Phase 0 Task 0.5.4)
    INTERNAL_API_KEY: str = ""

    model_config = SettingsConfigDict(
        env_file=(str(REPO_ROOT / ".env"), str(BASE_DIR / ".env")),
        env_file_encoding="utf-8",
        extra="ignore",
    )

    @field_validator("BACKEND_CORS_ORIGINS", mode="before")
    @classmethod
    def parse_cors_origins(cls, value: object) -> List[str]:
        if isinstance(value, str):
            stripped = value.strip()
            if stripped.startswith("["):
                parsed = json.loads(stripped)
                if isinstance(parsed, list):
                    return [str(item).strip() for item in parsed if str(item).strip()]
            return [origin.strip() for origin in stripped.split(",") if origin.strip()]
        if isinstance(value, list):
            return value
        return ["http://localhost:5173", "http://127.0.0.1:5173"]

    @field_validator("CHUNK_SIZE", "CHUNK_OVERLAP", "RAG_SCORE_THRESHOLD", mode="before")
    @classmethod
    def empty_str_to_none(cls, value: object) -> object:
        if isinstance(value, str) and value.strip() == "":
            return None
        return value

    @field_validator("LLM_TEMPERATURE")
    @classmethod
    def validate_llm_temperature(cls, value: float) -> float:
        if not 0.0 <= value <= 2.0:
            raise ValueError("LLM_TEMPERATURE must be between 0.0 and 2.0.")
        return value


@lru_cache
def get_settings() -> Settings:
    """Return a cached Settings instance."""
    return Settings()
