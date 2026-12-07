from datetime import datetime, timedelta, timezone
import uuid

from fastapi import Depends, FastAPI
from fastapi.testclient import TestClient
import jwt
import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from app.core.config import Settings
from app.core.security import (
    create_access_token,
    get_auth_settings,
    get_current_user,
    hash_password,
    require_admin,
)
from app.database.session import Base, get_db
from app.main import app
from app.models.user import User, UserRole
from app.repositories.user_repository import UserRepository


def _test_settings() -> Settings:
    return Settings(
        _env_file=None,
        JWT_SECRET_KEY="unit-test-only-auth-dep-jwt-secret-32-bytes-min",
        JWT_ALGORITHM="HS256",
        ACCESS_TOKEN_EXPIRE_MINUTES=60,
    )


def _make_client():
    cfg = _test_settings()
    engine = create_engine(
        "sqlite:///:memory:",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
    )
    Base.metadata.create_all(bind=engine)
    session_factory = sessionmaker(bind=engine, autocommit=False, autoflush=False)

    def override_get_db():
        db = session_factory()
        try:
            yield db
        finally:
            db.close()

    app.dependency_overrides[get_db] = override_get_db
    app.dependency_overrides[get_auth_settings] = lambda: cfg
    return TestClient(app), session_factory, cfg


def _seed_user(session_factory, *, email: str, role: str = UserRole.USER.value, is_active: bool = True) -> User:
    db = session_factory()
    try:
        return UserRepository.create_user(
            db,
            email=email,
            password_hash=hash_password("ValidPassword#2026"),
            full_name="Test Account",
            role=role,
            is_active=is_active,
        )
    finally:
        db.close()


def test_me_returns_authenticated_user_and_hides_password_hash():
    client, session_factory, cfg = _make_client()
    try:
        user = _seed_user(session_factory, email="me.user@example.com")
        token = create_access_token(str(user.id), settings=cfg)

        resp = client.get("/api/auth/me", headers={"Authorization": f"Bearer {token}"})
        assert resp.status_code == 200
        body = resp.json()
        assert body["id"] == str(user.id)
        assert body["email"] == "me.user@example.com"
        assert body["role"] == "user"
        assert body["is_active"] is True
        assert "password_hash" not in body
        assert "password" not in body
    finally:
        app.dependency_overrides.clear()


def test_me_rejects_missing_invalid_expired_bad_uuid_and_nonexistent_user():
    client, _, cfg = _make_client()
    try:
        # Missing token
        r_missing = client.get("/api/auth/me")
        assert r_missing.status_code == 401
        assert r_missing.headers.get("www-authenticate") == "Bearer"

        # Invalid token
        r_invalid = client.get("/api/auth/me", headers={"Authorization": "Bearer not.a.jwt"})
        assert r_invalid.status_code == 401
        assert r_invalid.headers.get("www-authenticate") == "Bearer"

        # Expired token
        expired = create_access_token(str(uuid.uuid4()), expires_delta=timedelta(seconds=-5), settings=cfg)
        r_expired = client.get("/api/auth/me", headers={"Authorization": f"Bearer {expired}"})
        assert r_expired.status_code == 401
        assert r_expired.headers.get("www-authenticate") == "Bearer"

        # Malformed UUID subject
        bad_sub = create_access_token("not-a-valid-uuid", settings=cfg)
        r_bad_sub = client.get("/api/auth/me", headers={"Authorization": f"Bearer {bad_sub}"})
        assert r_bad_sub.status_code == 401

        # Nonexistent user UUID
        ghost = create_access_token(str(uuid.uuid4()), settings=cfg)
        r_ghost = client.get("/api/auth/me", headers={"Authorization": f"Bearer {ghost}"})
        assert r_ghost.status_code == 401
    finally:
        app.dependency_overrides.clear()


def test_me_rejects_inactive_user_with_403():
    client, session_factory, cfg = _make_client()
    try:
        inactive = _seed_user(session_factory, email="inactive.me@example.com", is_active=False)
        token = create_access_token(str(inactive.id), settings=cfg)

        resp = client.get("/api/auth/me", headers={"Authorization": f"Bearer {token}"})
        assert resp.status_code == 403
    finally:
        app.dependency_overrides.clear()


def test_require_admin_uses_database_role_not_jwt_role_claim():
    cfg = _test_settings()
    engine = create_engine(
        "sqlite:///:memory:",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
    )
    Base.metadata.create_all(bind=engine)
    session_factory = sessionmaker(bind=engine, autocommit=False, autoflush=False)

    normal_user = _seed_user(session_factory, email="normal@example.com", role=UserRole.USER.value)
    admin_user = _seed_user(session_factory, email="admin@example.com", role=UserRole.ADMIN.value)

    probe_app = FastAPI()

    @probe_app.get("/admin-only")
    def admin_only(current_admin: User = Depends(require_admin)):
        return {"id": str(current_admin.id), "role": current_admin.role}

    def override_get_db():
        db = session_factory()
        try:
            yield db
        finally:
            db.close()

    probe_app.dependency_overrides[get_db] = override_get_db
    probe_app.dependency_overrides[get_auth_settings] = lambda: cfg
    client = TestClient(probe_app)

    # Normal user with forged role="admin" claim in JWT must still be rejected with 403
    now = datetime.now(timezone.utc)
    forged_role_token = jwt.encode(
        {
            "sub": str(normal_user.id),
            "role": "admin",
            "iat": int(now.timestamp()),
            "exp": int((now + timedelta(minutes=30)).timestamp()),
        },
        cfg.JWT_SECRET_KEY,
        algorithm=cfg.JWT_ALGORITHM,
    )
    r_user = client.get("/admin-only", headers={"Authorization": f"Bearer {forged_role_token}"})
    assert r_user.status_code == 403

    # Admin user with standard token (no role claim) is allowed via DB role
    admin_token = create_access_token(str(admin_user.id), settings=cfg)
    r_admin = client.get("/admin-only", headers={"Authorization": f"Bearer {admin_token}"})
    assert r_admin.status_code == 200
    assert r_admin.json() == {"id": str(admin_user.id), "role": "admin"}
