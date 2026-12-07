from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from app.api.routes.auth import get_auth_settings
from app.core.config import Settings
from app.core.security import decode_access_token, hash_password
from app.database.session import Base, get_db
from app.main import app
from app.repositories.user_repository import UserRepository


def _test_settings(**overrides) -> Settings:
    params = {
        "_env_file": None,
        "JWT_SECRET_KEY": "unit-test-only-login-jwt-secret-key-32-bytes-min",
        "JWT_ALGORITHM": "HS256",
        "ACCESS_TOKEN_EXPIRE_MINUTES": 45,
    }
    params.update(overrides)
    return Settings(**params)


def _make_login_client(settings: Settings | None = None):
    cfg = settings or _test_settings()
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


def test_login_success_returns_decodable_jwt_and_no_password_hash():
    client, session_factory, cfg = _make_login_client()
    try:
        reg = client.post(
            "/api/auth/register",
            json={
                "email": "student.login@example.com",
                "password": "ValidPassword#2026",
                "full_name": "Login Student",
            },
        )
        assert reg.status_code == 201
        user_id = reg.json()["id"]

        resp = client.post(
            "/api/auth/login",
            json={
                "email": "  STUDENT.LOGIN@EXAMPLE.COM  ",
                "password": "ValidPassword#2026",
            },
        )
        assert resp.status_code == 200
        body = resp.json()
        assert body["token_type"] == "bearer"
        assert body["expires_in"] == 45 * 60
        assert "password_hash" not in body
        assert "password" not in body

        claims = decode_access_token(body["access_token"], settings=cfg)
        assert claims["sub"] == user_id
        assert "role" not in claims
        assert claims["exp"] - claims["iat"] == 45 * 60
    finally:
        app.dependency_overrides.clear()


def test_login_unknown_email_and_wrong_password_return_same_generic_401():
    client, _, _ = _make_login_client()
    try:
        client.post(
            "/api/auth/register",
            json={"email": "known@example.com", "password": "CorrectPassword#2026"},
        )

        r_unknown = client.post(
            "/api/auth/login",
            json={"email": "unknown@example.com", "password": "CorrectPassword#2026"},
        )
        r_wrong = client.post(
            "/api/auth/login",
            json={"email": "known@example.com", "password": "WrongPassword#2026"},
        )

        assert r_unknown.status_code == 401
        assert r_wrong.status_code == 401
        assert r_unknown.json()["detail"] == r_wrong.json()["detail"]
    finally:
        app.dependency_overrides.clear()


def test_login_inactive_user_returns_403():
    client, session_factory, _ = _make_login_client()
    try:
        db = session_factory()
        try:
            UserRepository.create_user(
                db,
                email="inactive@example.com",
                password_hash=hash_password("ValidPassword#2026"),
                is_active=False,
            )
        finally:
            db.close()

        resp = client.post(
            "/api/auth/login",
            json={"email": "inactive@example.com", "password": "ValidPassword#2026"},
        )
        assert resp.status_code == 403
    finally:
        app.dependency_overrides.clear()
