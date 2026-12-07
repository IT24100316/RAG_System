import json
import logging
from types import SimpleNamespace

from app.agents.query_understanding import QueryUnderstandingComponent
from app.core.config import Settings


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


def test_clear_query_is_not_rewritten_and_preserves_original():
    fake_client = _FakeGenAIClient(
        lambda **kw: SimpleNamespace(
            text=json.dumps({
                "intent": "factual",
                "needs_rewrite": False,
                "rewritten_query": None,
                "rewrite_reason": None,
                "clarification_question": None,
            })
        )
    )
    settings = Settings(_env_file=None, GEMINI_API_KEY="secret-key")
    qu = QueryUnderstandingComponent(settings=settings, client=fake_client)

    res = qu.analyze("What are the five key components of an Expert System?")

    assert res.is_valid is True
    assert res.intent == "factual"
    assert res.needs_rewrite is False
    assert res.original_query == "What are the five key components of an Expert System?"
    assert res.final_query == res.original_query
    assert res.used_llm is True
    assert res.fallback_applied is False
    assert fake_client.models.calls[0]["config"].temperature == 0.0


def test_fragmented_query_is_rewritten_while_preserving_original():
    fake_client = _FakeGenAIClient(
        lambda **kw: SimpleNamespace(
            text=json.dumps({
                "intent": "conceptual",
                "needs_rewrite": True,
                "rewritten_query": "How does Principal Component Analysis (PCA) reduce dimensionality?",
                "rewrite_reason": "Expanded fragmented phrasing and fixed typo.",
                "clarification_question": None,
            })
        )
    )
    settings = Settings(_env_file=None, GEMINI_API_KEY="secret-key")
    qu = QueryUnderstandingComponent(settings=settings, client=fake_client)

    res = qu.analyze("pca dimenshionality reducton how work")

    assert res.is_valid is True
    assert res.intent == "conceptual"
    assert res.needs_rewrite is True
    assert res.original_query == "pca dimenshionality reducton how work"
    assert res.final_query == "How does Principal Component Analysis (PCA) reduce dimensionality?"
    assert "PCA" in res.final_query


def test_single_word_technical_acronyms_are_valid_and_not_marked_ambiguous():
    for term in ("PCA", "MYCIN", "XCON", "SelectKBest", "LOO"):
        fake_client = _FakeGenAIClient(
            lambda t=term, **kw: SimpleNamespace(
                text=json.dumps({
                    "intent": "conceptual",
                    "needs_rewrite": False,
                    "rewritten_query": t,
                    "rewrite_reason": None,
                    "clarification_question": None,
                })
            )
        )
        qu = QueryUnderstandingComponent(
            settings=Settings(_env_file=None, GEMINI_API_KEY="k"),
            client=fake_client,
        )
        res = qu.analyze(term)
        assert res.is_valid is True
        assert res.clarification_needed is False
        assert res.final_query == term
        assert res.used_llm is True


def test_empty_invalid_and_vague_filler_queries_skip_llm():
    fake_client = _FakeGenAIClient(lambda **kw: SimpleNamespace(text="{}"))
    qu = QueryUnderstandingComponent(
        settings=Settings(_env_file=None, GEMINI_API_KEY="k"),
        client=fake_client,
    )

    for bad in ("", "   ", "??!!", "a" * 2001):
        res = qu.analyze(bad)
        assert res.is_valid is False
        assert res.intent == "invalid_or_empty"
        assert res.needs_rewrite is False
        assert res.final_query == ""
        assert res.used_llm is False

    vague = qu.analyze("explain?")
    assert vague.is_valid is True
    assert vague.clarification_needed is True
    assert vague.intent == "clarification_needed"
    assert vague.final_query == "explain?"
    assert vague.used_llm is False
    assert len(fake_client.models.calls) == 0


def test_gemini_failure_after_retries_fails_safely_and_redacts_key(caplog):
    sleeps: list[float] = []

    def _always_429(**kw):
        raise RuntimeError("429 RESOURCE_EXHAUSTED for api key super-secret-gemini-key")

    fake_client = _FakeGenAIClient(_always_429)
    qu = QueryUnderstandingComponent(
        settings=Settings(_env_file=None, GEMINI_API_KEY="super-secret-gemini-key"),
        client=fake_client,
        max_retries=2,
        base_retry_delay_sec=0.5,
        sleep_fn=sleeps.append,
    )

    with caplog.at_level(logging.WARNING):
        res = qu.analyze("What is MYCIN?")

    assert len(fake_client.models.calls) == 3
    assert sleeps == [0.5, 1.0]
    assert res.is_valid is True
    assert res.needs_rewrite is False
    assert res.fallback_applied is True
    assert res.original_query == "What is MYCIN?"
    assert res.final_query == "What is MYCIN?"
    assert "super-secret-gemini-key" not in caplog.text
    assert "super-secret-gemini-key" not in (res.rewrite_reason or "")


def test_malformed_json_and_missing_api_key_fail_safely():
    bad_json_client = _FakeGenAIClient(lambda **kw: SimpleNamespace(text="not valid json"))
    qu_bad = QueryUnderstandingComponent(
        settings=Settings(_env_file=None, GEMINI_API_KEY="k"),
        client=bad_json_client,
    )
    res_bad = qu_bad.analyze("Explain SelectKBest.")
    assert res_bad.is_valid is True
    assert res_bad.needs_rewrite is False
    assert res_bad.fallback_applied is True
    assert res_bad.final_query == "Explain SelectKBest."

    qu_nokey = QueryUnderstandingComponent(
        settings=Settings(_env_file=None, GEMINI_API_KEY=""),
        client=None,
    )
    res_nokey = qu_nokey.analyze("Explain LOO.")
    assert res_nokey.is_valid is True
    assert res_nokey.needs_rewrite is False
    assert res_nokey.fallback_applied is True
    assert res_nokey.used_llm is False
    assert res_nokey.final_query == "Explain LOO."
