from sqlalchemy import create_engine
from sqlalchemy.orm import Session, sessionmaker
from sqlalchemy.pool import StaticPool

from app.core.security import hash_password, verify_password
from app.database.session import Base
from app.models.user import UserRole
from app.repositories.user_repository import UserRepository
from app.scripts import create_admin as create_admin_mod


class _TrackingSessionFactory:
    def __init__(self):
        engine = create_engine(
            "sqlite:///:memory:",
            connect_args={"check_same_thread": False},
            poolclass=StaticPool,
        )
        Base.metadata.create_all(bind=engine)
        self._factory = sessionmaker(bind=engine, autocommit=False, autoflush=False)
        self.closed_count = 0

    def __call__(self) -> Session:
        session = self._factory()
        orig_close = session.close

        def tracked_close():
            self.closed_count += 1
            return orig_close()

        session.close = tracked_close  # type: ignore[method-assign]
        return session

    def new_check_session(self) -> Session:
        return self._factory()


def test_create_admin_success_hashes_password_closes_session_and_never_prints_password(
    monkeypatch, capsys
):
    factory = _TrackingSessionFactory()
    inputs = iter(["  Admin.One@Example.COM  ", "  System Admin  "])
    passwords = iter(["AdminSecret#2026", "AdminSecret#2026"])

    monkeypatch.setattr("builtins.input", lambda _: next(inputs))
    monkeypatch.setattr("getpass.getpass", lambda _: next(passwords))
    monkeypatch.setattr(create_admin_mod, "SessionLocal", factory)

    exit_code = create_admin_mod.main()
    captured = capsys.readouterr()

    assert exit_code == 0
    assert factory.closed_count == 1
    assert "AdminSecret#2026" not in captured.out
    assert "AdminSecret#2026" not in captured.err
    assert "admin.one@example.com" in captured.out

    db = factory.new_check_session()
    try:
        user = UserRepository.get_by_email(db, "admin.one@example.com")
        assert user is not None
        assert user.role == UserRole.ADMIN.value
        assert user.is_active is True
        assert user.full_name == "System Admin"
        assert user.password_hash != "AdminSecret#2026"
        assert user.password_hash.startswith("$argon2")
        assert verify_password("AdminSecret#2026", user.password_hash) is True
    finally:
        db.close()


def test_create_admin_rejects_mismatched_passwords_invalid_email_and_invalid_password(capsys):
    factory = _TrackingSessionFactory()

    # Password mismatch
    inputs = iter(["admin@example.com", "Admin"])
    passwords = iter(["AdminSecret#2026", "DifferentSecret#2026"])
    rc_mismatch = create_admin_mod.create_admin_cli(
        session_factory=factory,
        input_fn=lambda _: next(inputs),
        getpass_fn=lambda _: next(passwords),
    )
    assert rc_mismatch == 1
    assert "do not match" in capsys.readouterr().err

    # Invalid email
    rc_email = create_admin_mod.create_admin_cli(
        session_factory=factory,
        input_fn=lambda _: "not-an-email",
        getpass_fn=lambda _: "AdminSecret#2026",
    )
    assert rc_email == 1
    assert "Invalid email" in capsys.readouterr().err

    # Invalid password (too short)
    inputs_short = iter(["admin@example.com", ""])
    passwords_short = iter(["short", "short"])
    rc_short = create_admin_mod.create_admin_cli(
        session_factory=factory,
        input_fn=lambda _: next(inputs_short),
        getpass_fn=lambda _: next(passwords_short),
    )
    assert rc_short == 1
    assert "Password must be between" in capsys.readouterr().err


def test_create_admin_rejects_duplicate_email_and_does_not_promote_normal_user(capsys):
    factory = _TrackingSessionFactory()
    db = factory.new_check_session()
    try:
        UserRepository.create_user(
            db,
            email="regular@example.com",
            password_hash=hash_password("UserPass#2026"),
            full_name="Regular User",
            role=UserRole.USER.value,
        )
    finally:
        db.close()

    inputs = iter(["REGULAR@EXAMPLE.COM", "Should Not Promote"])
    passwords = iter(["AdminSecret#2026", "AdminSecret#2026"])
    rc = create_admin_mod.create_admin_cli(
        session_factory=factory,
        input_fn=lambda _: next(inputs),
        getpass_fn=lambda _: next(passwords),
    )
    captured = capsys.readouterr()

    assert rc == 1
    assert factory.closed_count == 1
    assert "already exists" in captured.err
    assert "AdminSecret#2026" not in captured.err

    db = factory.new_check_session()
    try:
        unchanged = UserRepository.get_by_email(db, "regular@example.com")
        assert unchanged is not None
        assert unchanged.role == UserRole.USER.value
        assert unchanged.full_name == "Regular User"
        assert verify_password("UserPass#2026", unchanged.password_hash) is True
    finally:
        db.close()
