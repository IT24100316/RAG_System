import uuid

from fastapi.testclient import TestClient
import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import Session, sessionmaker
from sqlalchemy.pool import StaticPool

from app.core.security import verify_password
from app.database.session import Base, get_db
from app.main import app
from app.models.user import UserRole
from app.repositories.user_repository import DuplicateEmailError, UserRepository


def _make_sqlite_session_factory():
    engine = create_engine(
        "sqlite:///:memory:",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
    )
    Base.metadata.create_all(bind=engine)
    return sessionmaker(bind=engine, autocommit=False, autoflush=False)


def _make_auth_client():
    session_factory = _make_sqlite_session_factory()

    def override_get_db():
        db = session_factory()
        try:
            yield db
        finally:
            db.close()

    app.dependency_overrides[get_db] = override_get_db
    return TestClient(app), session_factory


def test_user_repository_create_lookup_and_duplicate_handling():
    session_factory = _make_sqlite_session_factory()
    db: Session = session_factory()
    try:
        created = UserRepository.create_user(
            db,
            email="  Alice.Smith@Example.COM ",
            password_hash="$argon2id$placeholder",
            full_name="Alice Smith",
        )
        assert created.email == "alice.smith@example.com"
        assert created.role == UserRole.USER.value

        by_email = UserRepository.get_by_email(db, "ALICE.SMITH@EXAMPLE.COM")
        assert by_email is not None and by_email.id == created.id

        by_id = UserRepository.get_by_id(db, created.id)
        assert by_id is not None and by_id.email == "alice.smith@example.com"
        assert UserRepository.get_by_id(db, uuid.uuid4()) is None

        with pytest.raises(DuplicateEmailError):
            UserRepository.create_user(
                db,
                email="alice.smith@example.com",
                password_hash="$argon2id$other",
            )
    finally:
        db.close()


def test_register_success_stores_argon2_hash_and_hides_password_hash():
    client, session_factory = _make_auth_client()
    try:
        resp = client.post(
            "/api/auth/register",
            json={
                "email": "  Student.One@Example.COM  ",
                "password": "StrongPassword#2026",
                "full_name": "  Student One  ",
            },
        )
        assert resp.status_code == 201
        body = resp.json()
        assert body["email"] == "student.one@example.com"
        assert body["full_name"] == "Student One"
        assert body["role"] == "user"
        assert body["is_active"] is True
        assert "password_hash" not in body
        assert "password" not in body

        db = session_factory()
        try:
            stored = UserRepository.get_by_email(db, "student.one@example.com")
            assert stored is not None
            assert stored.password_hash != "StrongPassword#2026"
            assert stored.password_hash.startswith("$argon2")
            assert verify_password("StrongPassword#2026", stored.password_hash) is True
        finally:
            db.close()
    finally:
        app.dependency_overrides.clear()


def test_register_duplicate_email_returns_409_including_case_variants():
    client, _ = _make_auth_client()
    try:
        r1 = client.post(
            "/api/auth/register",
            json={"email": "dup.user@example.com", "password": "StrongPassword#2026"},
        )
        assert r1.status_code == 201

        r2 = client.post(
            "/api/auth/register",
            json={"email": "  DUP.USER@EXAMPLE.COM ", "password": "AnotherPassword#2026"},
        )
        assert r2.status_code == 409
    finally:
        app.dependency_overrides.clear()


def test_register_client_cannot_assign_admin_role():
    client, session_factory = _make_auth_client()
    try:
        resp = client.post(
            "/api/auth/register",
            json={
                "email": "wannabe.admin@example.com",
                "password": "StrongPassword#2026",
                "role": "admin",
            },
        )
        assert resp.status_code == 201
        body = resp.json()
        assert body["role"] == "user"

        db = session_factory()
        try:
            stored = UserRepository.get_by_email(db, "wannabe.admin@example.com")
            assert stored is not None
            assert stored.role == UserRole.USER.value
        finally:
            db.close()
    finally:
        app.dependency_overrides.clear()


def test_register_rejects_invalid_email_and_invalid_password():
    client, _ = _make_auth_client()
    try:
        assert client.post(
            "/api/auth/register",
            json={"email": "not-an-email", "password": "StrongPassword#2026"},
        ).status_code == 422

        assert client.post(
            "/api/auth/register",
            json={"email": "valid@example.com", "password": "short"},
        ).status_code == 422

        assert client.post(
            "/api/auth/register",
            json={"email": "valid@example.com", "password": "        "},
        ).status_code == 422
    finally:
        app.dependency_overrides.clear()
