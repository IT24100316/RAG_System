import getpass
import sys
from typing import Callable, Optional

from sqlalchemy.orm import Session

from app.core.security import hash_password
from app.database.session import SessionLocal
from app.models.user import UserRole
from app.repositories.user_repository import (
    DuplicateEmailError,
    UserRepository,
    normalize_email,
)
from app.schemas.auth import _EMAIL_RE

_MIN_PASSWORD_LEN = 8
_MAX_PASSWORD_LEN = 128


def _validate_email(raw_email: str) -> str:
    normalized = normalize_email(raw_email)
    if not normalized or len(normalized) > 255 or not _EMAIL_RE.match(normalized):
        raise ValueError("Invalid email address format.")
    return normalized


def _validate_password(password: str, confirm_password: str) -> None:
    if (
        not isinstance(password, str)
        or len(password) < _MIN_PASSWORD_LEN
        or len(password) > _MAX_PASSWORD_LEN
        or not password.strip()
    ):
        raise ValueError(
            f"Password must be between {_MIN_PASSWORD_LEN} and {_MAX_PASSWORD_LEN} "
            "characters and cannot be blank."
        )
    if password != confirm_password:
        raise ValueError("Passwords do not match.")


def create_admin_cli(
    *,
    session_factory: Optional[Callable[[], Session]] = None,
    input_fn: Optional[Callable[[str], str]] = None,
    getpass_fn: Optional[Callable[[str], str]] = None,
) -> int:
    """Interactive one-time CLI to create an active administrator account."""
    _session_factory = session_factory or SessionLocal
    _input = input_fn or input
    _getpass = getpass_fn or getpass.getpass

    try:
        raw_email = _input("Admin email: ")
        email = _validate_email(raw_email)

        raw_full_name = _input("Full name (optional): ")
        full_name: Optional[str] = raw_full_name.strip() or None
        if full_name and len(full_name) > 255:
            raise ValueError("Full name must be 255 characters or fewer.")

        password = _getpass("Password: ")
        confirm_password = _getpass("Confirm password: ")
        _validate_password(password, confirm_password)
    except ValueError as exc:
        print(f"Error: {exc}", file=sys.stderr)
        return 1

    db = _session_factory()
    try:
        existing = UserRepository.get_by_email(db, email)
        if existing is not None:
            print(
                "Error: An account with this email already exists. "
                "Existing accounts are not modified or promoted.",
                file=sys.stderr,
            )
            return 1

        password_hash = hash_password(password)
        admin = UserRepository.create_user(
            db,
            email=email,
            password_hash=password_hash,
            full_name=full_name,
            role=UserRole.ADMIN.value,
            is_active=True,
        )
        print(f"Admin user created successfully: {admin.email} (id={admin.id}, role={admin.role})")
        return 0
    except DuplicateEmailError:
        print(
            "Error: An account with this email already exists. "
            "Existing accounts are not modified or promoted.",
            file=sys.stderr,
        )
        return 1
    except Exception:
        print("Error: Failed to create admin user due to a database error.", file=sys.stderr)
        return 1
    finally:
        db.close()


def main() -> int:
    return create_admin_cli()


if __name__ == "__main__":
    raise SystemExit(main())
