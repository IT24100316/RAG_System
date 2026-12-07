import uuid

import pytest
from sqlalchemy import create_engine, inspect
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session, sessionmaker

from app.database.session import Base
from app.models import User, UserRole


def _create_in_memory_session() -> Session:
    engine = create_engine("sqlite:///:memory:")
    Base.metadata.create_all(bind=engine)
    session_factory = sessionmaker(bind=engine, autocommit=False, autoflush=False)
    return session_factory()


def test_user_model_defaults_and_sqlite_persistence():
    db = _create_in_memory_session()
    user = User(
        email="student@example.com",
        password_hash="hashed-placeholder",
        full_name="Test Student",
    )
    db.add(user)
    db.commit()
    db.refresh(user)

    assert isinstance(user.id, uuid.UUID)
    assert user.email == "student@example.com"
    assert user.password_hash == "hashed-placeholder"
    assert user.full_name == "Test Student"
    assert user.role == UserRole.USER.value
    assert user.is_active is True
    assert user.created_at is not None
    assert user.updated_at is not None


def test_user_model_enforces_unique_email_and_indexes():
    engine = create_engine("sqlite:///:memory:")
    Base.metadata.create_all(bind=engine)
    insp = inspect(engine)
    assert insp.has_table("users")
    index_names = {idx["name"] for idx in insp.get_indexes("users")}
    assert "ix_users_email" in index_names
    assert "ix_users_role" in index_names

    session_factory = sessionmaker(bind=engine, autocommit=False, autoflush=False)
    db = session_factory()
    db.add(User(email="dup@example.com", password_hash="hash-1", role=UserRole.ADMIN.value))
    db.commit()

    db.add(User(email="dup@example.com", password_hash="hash-2"))
    with pytest.raises(IntegrityError):
        db.commit()
    db.rollback()
