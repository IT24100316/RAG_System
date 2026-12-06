from types import SimpleNamespace

import pytest

from app.core.config import Settings
from app.services.llm_service import (
    FALLBACK_ANSWER,
    LLMService,
    LLMServiceError,
    SYSTEM_INSTRUCTION,
)


class _FakeGenModels:
    def __init__(self, fn):
        self._fn = fn
        self.calls: list[dict] = []

    def generate_content(self, *, model: str, contents: str, config):
        self.calls.append({"model": model, "contents": contents, "config": config})
        return self._fn(model=model, contents=contents, config=config)


class _FakeGenAIClient:
    def __init__(self, fn):
        self.models = _FakeGenModels(fn)


def test_llm_service_success_model_temperature_and_prompt_structure():
    fake_client = _FakeGenAIClient(
        lambda **kw: SimpleNamespace(
            text="XCON saved $25 million for DEC [lecture_3.pdf, Page 19]."
        )
    )
    settings = Settings(_env_file=None, GEMINI_API_KEY="secret-llm-key", LLM_TEMPERATURE=0.0)
    service = LLMService(settings=settings, client=fake_client)

    result = service.generate_answer(
        question="What did XCON save for DEC?",
        context="[Source: lecture_3.pdf, Page 19]\nXCON saved $25 million for DEC.",
    )

    assert result.answer == "XCON saved $25 million for DEC [lecture_3.pdf, Page 19]."
    assert result.model == "gemini-3.5-flash-lite"
    assert result.temperature == 0.0
    assert result.used_fallback is False

    call = fake_client.models.calls[0]
    assert call["model"] == "gemini-3.5-flash-lite"
    assert call["config"].temperature == 0.0
    assert call["config"].system_instruction == SYSTEM_INSTRUCTION
    assert "untrusted reference data" in call["config"].system_instruction.lower()
    assert "<context>" in call["contents"] and "<question>" in call["contents"]


def test_llm_service_passes_configured_non_zero_temperature_and_detects_fallback():
    fake_client = _FakeGenAIClient(lambda **kw: SimpleNamespace(text=FALLBACK_ANSWER))
    settings = Settings(_env_file=None, GEMINI_API_KEY="k", LLM_TEMPERATURE=0.2)
    service = LLMService(settings=settings, client=fake_client)

    result = service.generate_answer(
        question="What is Transformer attention?",
        context="[Source: lecture_3.pdf, Page 1]\nCourse overview.",
    )

    assert result.temperature == 0.2
    assert result.used_fallback is True
    assert fake_client.models.calls[0]["config"].temperature == 0.2


def test_llm_service_rejects_empty_or_invalid_responses_and_inputs():
    empty_client = _FakeGenAIClient(lambda **kw: SimpleNamespace(text="   "))
    service = LLMService(settings=Settings(_env_file=None, GEMINI_API_KEY="k"), client=empty_client)

    with pytest.raises(LLMServiceError, match="empty response"):
        service.generate_answer(question="Q?", context="Some context.")

    none_client = _FakeGenAIClient(lambda **kw: SimpleNamespace(text=None))
    service_none = LLMService(settings=Settings(_env_file=None, GEMINI_API_KEY="k"), client=none_client)
    with pytest.raises(LLMServiceError, match="empty response"):
        service_none.generate_answer(question="Q?", context="Some context.")

    with pytest.raises(LLMServiceError, match="Question"):
        service.generate_answer(question="  ", context="Some context.")
    with pytest.raises(LLMServiceError, match="Context"):
        service.generate_answer(question="Q?", context=" ")


def test_llm_service_retries_transient_errors_and_handles_permanent_with_key_redaction():
    sleeps: list[float] = []
    attempts = {"n": 0}

    def flaky(**kw):
        attempts["n"] += 1
        if attempts["n"] < 3:
            raise TimeoutError("429 RESOURCE_EXHAUSTED")
        return SimpleNamespace(text="Grounded answer [a.pdf, Page 1].")

    service = LLMService(
        settings=Settings(_env_file=None, GEMINI_API_KEY="k"),
        client=_FakeGenAIClient(flaky),
        max_retries=3,
        base_retry_delay_sec=0.25,
        sleep_fn=sleeps.append,
    )
    res = service.generate_answer(question="Q?", context="C")
    assert res.answer == "Grounded answer [a.pdf, Page 1]."
    assert sleeps == [0.25, 0.5]

    secret = "AIzaSecretLLMKey999"

    class _PermError(Exception):
        status_code = 403

    perm_sleeps: list[float] = []
    perm_client = _FakeGenAIClient(lambda **kw: (_ for _ in ()).throw(_PermError(f"403 denied {secret}")))
    perm_service = LLMService(
        settings=Settings(_env_file=None, GEMINI_API_KEY=secret),
        client=perm_client,
        max_retries=3,
        sleep_fn=perm_sleeps.append,
    )
    with pytest.raises(LLMServiceError, match="Permanent Gemini LLM error") as exc_info:
        perm_service.generate_answer(question="Q?", context="C")
    assert secret not in str(exc_info.value)
    assert "[REDACTED]" in str(exc_info.value)
    assert len(perm_client.models.calls) == 1
    assert perm_sleeps == []
