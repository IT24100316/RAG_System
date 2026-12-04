from datetime import datetime
from typing import List, Optional
import uuid

from pydantic import BaseModel, ConfigDict


class DocumentResponse(BaseModel):
    """Serialized metadata for an uploaded PDF document."""

    id: uuid.UUID
    filename: str
    storage_bucket: str
    storage_path: Optional[str] = None
    has_stored_file: bool
    file_size_bytes: int
    page_count: Optional[int] = None
    chunk_count: int
    status: str
    error_message: Optional[str] = None
    created_at: datetime
    updated_at: datetime

    model_config = ConfigDict(from_attributes=True)


class DocumentListResponse(BaseModel):
    """List response for admin document listing."""

    documents: List[DocumentResponse]
    total: int
