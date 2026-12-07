from typing import Optional
import uuid

from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.models.user import User, UserRole


class DuplicateEmailError(Exception):
    """Raised when attempting to create a user with an already-registered email."""


def normalize_email(email: str) -> str:
    """Normalize an email address for consistent storage and lookup."""
    return email.strip().lower()


class UserRepository:
    """Data access layer for PostgreSQL User accounts."""

    @staticmethod
    def get_by_email(db: Session, email: str) -> Optional[User]:
        """Fetch a user by normalized email address."""
        if not isinstance(email, str) or not email.strip():
            return None
        normalized = normalize_email(email)
        stmt = select(User).where(User.email == normalized)
        return db.scalars(stmt).first()

    @staticmethod
    def get_by_id(db: Session, user_id: uuid.UUID) -> Optional[User]:
        """Fetch a single user by UUID."""
        return db.get(User, user_id)

    @staticmethod
    def create_user(
        db: Session,
        *,
        email: str,
        password_hash: str,
        full_name: Optional[str] = None,
        role: str = UserRole.USER.value,
        is_active: bool = True,
    ) -> User:
        """Create and persist a new user with a normalized email and pre-hashed password."""
        normalized = normalize_email(email)
        user = User(
            email=normalized,
            password_hash=password_hash,
            full_name=full_name,
            role=role,
            is_active=is_active,
        )
        db.add(user)
        try:
            db.commit()
        except IntegrityError as exc:
            db.rollback()
            raise DuplicateEmailError("A user with this email already exists.") from exc
        db.refresh(user)
        return user
