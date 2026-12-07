import hmac
from typing import Optional

from fastapi import Depends, Header, HTTPException, status

from app.core.config import Settings, get_settings

_INTERNAL_AUTH_ERROR_DETAIL = "Invalid or missing internal API key."
_INTERNAL_AUTH_UNCONFIGURED_DETAIL = "Internal authentication is not configured."


def get_internal_auth_settings() -> Settings:
    """Dependency provider for Settings in internal auth checks (overridable in tests)."""
    return get_settings()


def require_internal_api_key(
    x_internal_api_key: Optional[str] = Header(default=None, alias="X-Internal-API-Key"),
    settings: Settings = Depends(get_internal_auth_settings),
) -> None:
    """Validate the X-Internal-API-Key header using constant-time comparison."""
    configured_key = (settings.INTERNAL_API_KEY or "").strip()
    if not configured_key:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail=_INTERNAL_AUTH_UNCONFIGURED_DETAIL,
        )

    provided_key = (x_internal_api_key or "").strip()
    if not provided_key:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail=_INTERNAL_AUTH_ERROR_DETAIL,
        )

    if not hmac.compare_digest(
        provided_key.encode("utf-8"),
        configured_key.encode("utf-8"),
    ):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail=_INTERNAL_AUTH_ERROR_DETAIL,
        )
