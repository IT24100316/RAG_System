from datetime import datetime, timedelta, timezone
from typing import Any, Optional
import uuid

from fastapi import Depends, HTTPException, status
from fastapi.security import OAuth2PasswordBearer
import jwt
from pwdlib import PasswordHash
from sqlalchemy.orm import Session

from app.core.config import Settings, get_settings
from app.database.session import get_db
from app.models.user import User, UserRole
from app.repositories.user_repository import UserRepository

_password_hasher = PasswordHash.recommended()
_SUPPORTED_JWT_ALGORITHMS = {"HS256", "HS384", "HS512"}
_WWW_AUTHENTICATE_BEARER = {"WWW-Authenticate": "Bearer"}

oauth2_scheme = OAuth2PasswordBearer(tokenUrl="/api/auth/login", auto_error=False)


class TokenError(Exception):
    """Raised when JWT configuration is invalid or an access token cannot be verified."""


def get_auth_settings() -> Settings:
    """Dependency provider for Settings in auth dependencies and routes (overridable in tests)."""
    return get_settings()


def hash_password(password: str) -> str:
    """Hash a non-empty plaintext password using Argon2id with a random salt."""
    if not isinstance(password, str) or not password:
        raise ValueError("Password must be a non-empty string.")
    return _password_hasher.hash(password)


def verify_password(plain_password: str, hashed_password: str) -> bool:
    """Verify a plaintext password against a stored Argon2 hash safely."""
    if (
        not isinstance(plain_password, str)
        or not plain_password
        or not isinstance(hashed_password, str)
        or not hashed_password
    ):
        return False
    try:
        return bool(_password_hasher.verify(plain_password, hashed_password))
    except Exception:
        return False


def _resolve_jwt_config(settings: Optional[Settings]) -> tuple[str, str, int]:
    cfg = settings or get_settings()
    secret = (cfg.JWT_SECRET_KEY or "").strip()
    if not secret:
        raise TokenError("JWT_SECRET_KEY must be configured.")

    algorithm = (cfg.JWT_ALGORITHM or "").strip()
    if algorithm not in _SUPPORTED_JWT_ALGORITHMS:
        raise TokenError(f"Unsupported JWT algorithm: {algorithm or '<empty>'}.")

    expire_minutes = cfg.ACCESS_TOKEN_EXPIRE_MINUTES
    if isinstance(expire_minutes, bool) or not isinstance(expire_minutes, int) or expire_minutes <= 0:
        raise TokenError("ACCESS_TOKEN_EXPIRE_MINUTES must be a positive integer.")

    return secret, algorithm, expire_minutes


def create_access_token(
    subject: str,
    expires_delta: Optional[timedelta] = None,
    *,
    settings: Optional[Settings] = None,
) -> str:
    """Create a signed JWT access token containing only sub, iat, and exp claims."""
    if not isinstance(subject, str) or not subject.strip():
        raise ValueError("Token subject must be a non-empty string.")

    secret, algorithm, default_expire_minutes = _resolve_jwt_config(settings)
    now = datetime.now(timezone.utc)
    delta = expires_delta if expires_delta is not None else timedelta(minutes=default_expire_minutes)
    expire = now + delta

    payload = {
        "sub": subject.strip(),
        "iat": int(now.timestamp()),
        "exp": int(expire.timestamp()),
    }
    return jwt.encode(payload, secret, algorithm=algorithm)


def decode_access_token(
    token: str,
    *,
    settings: Optional[Settings] = None,
) -> dict[str, Any]:
    """Decode and validate a JWT access token restricted to the configured algorithm."""
    if not isinstance(token, str) or not token.strip():
        raise TokenError("Access token must be a non-empty string.")

    secret, algorithm, _ = _resolve_jwt_config(settings)
    try:
        payload = jwt.decode(
            token.strip(),
            secret,
            algorithms=[algorithm],
            options={"require": ["sub", "iat", "exp"]},
        )
    except jwt.ExpiredSignatureError as exc:
        raise TokenError("Access token has expired.") from exc
    except jwt.InvalidTokenError as exc:
        raise TokenError("Invalid access token.") from exc

    sub = payload.get("sub")
    if not isinstance(sub, str) or not sub.strip():
        raise TokenError("Access token subject is missing or invalid.")

    return payload


def get_current_user(
    token: Optional[str] = Depends(oauth2_scheme),
    db: Session = Depends(get_db),
    settings: Settings = Depends(get_auth_settings),
) -> User:
    """Validate bearer JWT and load the active User record from the database."""
    if not token:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Not authenticated.",
            headers=_WWW_AUTHENTICATE_BEARER,
        )

    try:
        payload = decode_access_token(token, settings=settings)
        user_id = uuid.UUID(str(payload["sub"]))
    except (TokenError, ValueError, TypeError) as exc:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Could not validate credentials.",
            headers=_WWW_AUTHENTICATE_BEARER,
        ) from exc

    user = UserRepository.get_by_id(db, user_id)
    if user is None:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Could not validate credentials.",
            headers=_WWW_AUTHENTICATE_BEARER,
        )

    if not user.is_active:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="User account is inactive.",
        )

    return user


def require_admin(current_user: User = Depends(get_current_user)) -> User:
    """Ensure the authenticated database user currently holds the admin role."""
    if current_user.role != UserRole.ADMIN.value:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Administrator privileges required.",
        )
    return current_user
