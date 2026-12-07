from datetime import timedelta
import uuid

import jwt
import pytest

from app.core.config import Settings
from app.core.security import (
    TokenError,
    create_access_token,
    decode_access_token,
    hash_password,
    verify_password,
)


def _jwt_settings(**overrides) -> Settings:
    params = {
        "_env_file": None,
        "JWT_SECRET_KEY": "unit-test-only-jwt-secret-key-32-bytes-minimum",
        "JWT_ALGORITHM": "HS256",
        "ACCESS_TOKEN_EXPIRE_MINUTES": 60,
    }
    params.update(overrides)
    return Settings(**params)


def test_hash_password_returns_non_empty_argon2_hash_not_equal_to_plaintext():
    plaintext = "ExamplePass#2026!"
    hashed = hash_password(plaintext)

    assert isinstance(hashed, str)
    assert len(hashed) > 0
    assert hashed != plaintext
    assert hashed.startswith("$argon2")


def test_verify_password_succeeds_for_correct_password_and_fails_for_wrong_password():
    plaintext = "ExamplePass#2026!"
    hashed = hash_password(plaintext)

    assert verify_password(plaintext, hashed) is True
    assert verify_password("WrongPass#2026!", hashed) is False
    assert verify_password("examplepass#2026!", hashed) is False


def test_hashing_same_password_twice_produces_distinct_salted_hashes():
    plaintext = "SameInputPassword99!"
    hash_one = hash_password(plaintext)
    hash_two = hash_password(plaintext)

    assert hash_one != hash_two
    assert verify_password(plaintext, hash_one) is True
    assert verify_password(plaintext, hash_two) is True


def test_verify_password_handles_malformed_or_invalid_hashes_safely():
    assert verify_password("ExamplePass#2026!", "not-a-valid-hash") is False
    assert verify_password("ExamplePass#2026!", "$argon2id$corrupted$hash") is False
    assert verify_password("ExamplePass#2026!", "") is False


def test_empty_password_validation_policy():
    with pytest.raises(ValueError, match="non-empty"):
        hash_password("")

    valid_hash = hash_password("NonEmptyPass123!")
    assert verify_password("", valid_hash) is False


def test_create_and_decode_valid_jwt_access_token():
    settings = _jwt_settings()
    user_id = str(uuid.uuid4())

    token = create_access_token(user_id, settings=settings)
    assert isinstance(token, str) and len(token) > 0

    payload = decode_access_token(token, settings=settings)
    assert payload["sub"] == user_id
    assert isinstance(payload["iat"], int)
    assert isinstance(payload["exp"], int)
    assert payload["exp"] > payload["iat"]
    assert payload["exp"] - payload["iat"] == 3600


def test_create_access_token_custom_expiration_duration():
    settings = _jwt_settings()
    user_id = str(uuid.uuid4())

    token = create_access_token(
        user_id,
        expires_delta=timedelta(minutes=15),
        settings=settings,
    )
    payload = decode_access_token(token, settings=settings)
    assert payload["sub"] == user_id
    assert payload["exp"] - payload["iat"] == 900


def test_decode_access_token_rejects_expired_token():
    settings = _jwt_settings()
    user_id = str(uuid.uuid4())

    expired_token = create_access_token(
        user_id,
        expires_delta=timedelta(seconds=-10),
        settings=settings,
    )
    with pytest.raises(TokenError, match="expired"):
        decode_access_token(expired_token, settings=settings)


def test_decode_access_token_rejects_malformed_and_wrong_secret_tokens():
    settings = _jwt_settings()
    other_settings = _jwt_settings(JWT_SECRET_KEY="different-unit-test-secret-key-32-bytes")

    with pytest.raises(TokenError, match="Invalid"):
        decode_access_token("not.a.valid.jwt", settings=settings)

    token_other = create_access_token(str(uuid.uuid4()), settings=other_settings)
    with pytest.raises(TokenError, match="Invalid"):
        decode_access_token(token_other, settings=settings)


def test_jwt_rejects_unsupported_algorithms_and_missing_secret():
    settings = _jwt_settings()
    bad_alg_settings = _jwt_settings(JWT_ALGORITHM="none")

    with pytest.raises(TokenError, match="Unsupported JWT algorithm"):
        create_access_token(str(uuid.uuid4()), settings=bad_alg_settings)

    # Token signed with HS384 must be rejected when HS256 is configured
    hs384_token = jwt.encode(
        {"sub": str(uuid.uuid4()), "iat": 1700000000, "exp": 4102444800},
        settings.JWT_SECRET_KEY,
        algorithm="HS384",
    )
    with pytest.raises(TokenError, match="Invalid"):
        decode_access_token(hs384_token, settings=settings)

    # Missing secret fails clearly
    empty_secret_settings = _jwt_settings(JWT_SECRET_KEY="")
    with pytest.raises(TokenError, match="JWT_SECRET_KEY"):
        create_access_token(str(uuid.uuid4()), settings=empty_secret_settings)
    with pytest.raises(TokenError, match="JWT_SECRET_KEY"):
        decode_access_token("any.token.here", settings=empty_secret_settings)
