import logging
from pathlib import Path
import re
from typing import Optional
import uuid

from supabase import Client, create_client

from app.core.config import Settings, get_settings

logger = logging.getLogger(__name__)


class StorageServiceError(Exception):
    """Raised when a Supabase Storage operation fails."""


def sanitize_filename(filename: str) -> str:
    """Normalize an uploaded filename to a safe storage-friendly name."""
    base_name = Path(filename or "document.pdf").name
    cleaned = re.sub(r"[^A-Za-z0-9._-]+", "_", base_name).strip("._")
    if not cleaned:
        return "document.pdf"
    if not cleaned.lower().endswith(".pdf"):
        cleaned = f"{cleaned}.pdf"
    return cleaned


def build_storage_path(document_id: uuid.UUID, filename: str) -> str:
    """Build deterministic object key inside the Supabase Storage bucket."""
    return f"documents/{document_id}/{sanitize_filename(filename)}"


class StorageService:
    """Wrapper around a private Supabase Storage bucket for original PDFs."""

    def __init__(self, settings: Settings | None = None, client: Client | None = None):
        cfg = settings or get_settings()
        self.bucket = cfg.SUPABASE_STORAGE_BUCKET
        self._url = cfg.SUPABASE_URL
        self._key = cfg.SUPABASE_SERVICE_ROLE_KEY
        self._client = client

    def _get_client(self) -> Client:
        if self._client is not None:
            return self._client
        if not self._url or not self._key:
            raise StorageServiceError(
                "Supabase Storage is not configured (SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY missing)."
            )
        self._client = create_client(self._url, self._key)
        return self._client

    def upload_pdf(self, storage_path: str, file_bytes: bytes) -> str:
        """Upload PDF bytes to the private Supabase bucket and return storage_path."""
        try:
            client = self._get_client()
            client.storage.from_(self.bucket).upload(
                path=storage_path,
                file=file_bytes,
                file_options={"content-type": "application/pdf", "upsert": "false"},
            )
            return storage_path
        except StorageServiceError:
            raise
        except Exception as exc:
            logger.exception("Supabase Storage upload failed for %s", storage_path)
            raise StorageServiceError(f"Failed to upload PDF to Supabase Storage: {exc}") from exc

    def _resolve_bucket(self, bucket: Optional[str]) -> str:
        if bucket is None:
            if not self.bucket or not self.bucket.strip():
                raise StorageServiceError("Default Supabase Storage bucket is not configured.")
            return self.bucket.strip()
        if not isinstance(bucket, str) or not bucket.strip():
            raise StorageServiceError("Storage bucket must be a non-empty string.")
        return bucket.strip()

    def download_pdf(self, storage_path: str, bucket: Optional[str] = None) -> bytes:
        """Download PDF bytes from the specified (or default) private Supabase bucket."""
        target_bucket = self._resolve_bucket(bucket)
        try:
            client = self._get_client()
            return client.storage.from_(target_bucket).download(storage_path)
        except StorageServiceError:
            raise
        except Exception as exc:
            logger.exception("Supabase Storage download failed for %s/%s", target_bucket, storage_path)
            raise StorageServiceError(f"Failed to download PDF from Supabase Storage: {exc}") from exc

    def delete_pdf(self, storage_path: str, bucket: Optional[str] = None) -> None:
        """Delete a PDF object from the specified (or default) private Supabase bucket."""
        target_bucket = self._resolve_bucket(bucket)
        try:
            client = self._get_client()
            client.storage.from_(target_bucket).remove([storage_path])
        except StorageServiceError:
            raise
        except Exception as exc:
            logger.exception("Supabase Storage delete failed for %s/%s", target_bucket, storage_path)
            raise StorageServiceError(f"Failed to delete PDF from Supabase Storage: {exc}") from exc
