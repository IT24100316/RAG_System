from __future__ import annotations

import argparse
import csv
from datetime import datetime, timezone
import json
from pathlib import Path
import time
from typing import Any, Callable, Sequence
from urllib.parse import urlparse
import uuid

import httpx

from evaluation.answer_evaluator import (
    compute_sentence_grounding,
    normalize_text,
    tokenize_content,
    validate_citations,
)

REPO_ROOT = Path(__file__).resolve().parents[1]
REPORTS_DIR = REPO_ROOT / "evaluation" / "reports"
DEFAULT_SINGLE_TURN_DATASET = REPO_ROOT / "evaluation" / "datasets" / "phase3_eval_dataset.json"
DEFAULT_MULTITURN_DATASET = REPO_ROOT / "evaluation" / "datasets" / "phase6_multiturn_eval.json"
FORBIDDEN_DATASET_NAME = "phase3_holdout_blind.json"


def assert_safe_dataset_path(dataset_path: str | Path) -> Path:
    """Prevent accidental loading of the locked Phase 3 blind holdout dataset."""
    resolved = Path(dataset_path).resolve()
    if resolved.name == FORBIDDEN_DATASET_NAME:
        raise ValueError(f"Refusing to access forbidden dataset: {FORBIDDEN_DATASET_NAME}")
    if not resolved.exists():
        raise FileNotFoundError(f"Dataset not found: {resolved}")
    return resolved


def assert_local_api_base_url(api_base_url: str, *, allow_non_local: bool = False) -> str:
    """Ensure evaluation runs only against local/development endpoints by default."""
    cleaned = api_base_url.strip().rstrip("/")
    parsed = urlparse(cleaned)
    if parsed.scheme not in {"http", "https"} or not parsed.hostname:
        raise ValueError(f"Invalid API base URL: {api_base_url!r}")
    if not allow_non_local and parsed.hostname not in {"127.0.0.1", "localhost"}:
        raise ValueError(
            f"Refusing to run evaluation against non-local host {parsed.hostname!r} "
            "(pass --allow-non-local only for an explicitly verified dev server)."
        )
    return cleaned


def compute_token_f1(prediction: str, reference: str) -> float:
    """Compute token-level F1 between prediction and expected reference text."""
    pred_tokens = tokenize_content(prediction)
    ref_tokens = tokenize_content(reference)
    if not pred_tokens or not ref_tokens:
        return 0.0
    pred_counts: dict[str, int] = {}
    for tok in pred_tokens:
        pred_counts[tok] = pred_counts.get(tok, 0) + 1
    ref_counts: dict[str, int] = {}
    for tok in ref_tokens:
        ref_counts[tok] = ref_counts.get(tok, 0) + 1
    common = sum(min(pred_counts[t], ref_counts[t]) for t in pred_counts if t in ref_counts)
    if common == 0:
        return 0.0
    precision = common / len(pred_tokens)
    recall = common / len(ref_tokens)
    return round((2 * precision * recall) / (precision + recall), 4)


def compute_answer_relevancy(query_text: str, answer_text: str) -> float:
    """Measure lexical query-to-answer relevancy ratio using normalized content tokens."""
    q_tokens = set(tokenize_content(query_text))
    a_tokens = set(tokenize_content(answer_text))
    if not q_tokens or not a_tokens:
        return 0.0
    return round(len(q_tokens & a_tokens) / len(q_tokens), 4)


def _citations_to_chunks(citations: Sequence[dict[str, Any]]) -> list[dict[str, Any]]:
    chunks: list[dict[str, Any]] = []
    for c in citations:
        if not isinstance(c, dict):
            continue
        chunks.append(
            {
                "filename": c.get("filename", ""),
                "page_number": c.get("page_number"),
                "chunk_index": c.get("chunk_index"),
                "text": c.get("snippet", "") or "",
            }
        )
    return chunks


def evaluate_single_turn_agent_case(
    item: dict[str, Any],
    agent_response: dict[str, Any],
    *,
    latency_ms: float | None = None,
) -> dict[str, Any]:
    """Score one single-turn Agentic RAG response reusing answer_evaluator primitives."""
    qid = item["id"]
    answerable = bool(item.get("answerable", True))
    question = str(item.get("question", ""))
    expected_answer = str(item.get("expected_answer", ""))

    status = str(agent_response.get("status", "error"))
    answer = str(agent_response.get("answer", "") or "")
    final_query = agent_response.get("final_query")
    citations = agent_response.get("citations") or []
    used_fallback = bool(agent_response.get("used_fallback", False))
    attempts_used = int(agent_response.get("attempts_used") or 0)
    retrieved_chunks_count = int(agent_response.get("retrieved_chunks_count") or 0)

    chunks = _citations_to_chunks(citations)
    citation_check = validate_citations(answer, chunks) if answer and chunks else {
        "cited_count": 0,
        "valid_count": 0,
        "invalid_citations": [],
        "citation_validity_rate": None,
    }
    grounding = (
        compute_sentence_grounding(answer, chunks)
        if answerable and answer and chunks
        else {
            "substantive_sentences": 0,
            "grounded_sentences": 0,
            "sentence_grounding_ratio": None,
            "ungrounded_sentences": [],
        }
    )

    abstained = status == "abstained" or used_fallback
    retried = attempts_used > 1
    unnecessary_retry = retried and (not answerable or abstained)

    if answerable:
        token_f1 = compute_token_f1(answer, expected_answer) if expected_answer else 0.0
        relevancy = compute_answer_relevancy(str(final_query or question), answer)
        workflow_success = status == "answered" and not abstained and bool(answer.strip())
        correct = workflow_success and (token_f1 >= 0.25)
    else:
        token_f1 = None
        relevancy = None
        workflow_success = abstained and status in {"abstained", "answered"}
        correct = abstained

    return {
        "id": qid,
        "slice": item.get("slice", "unknown"),
        "answerable": answerable,
        "question": question,
        "status": status,
        "final_query": final_query,
        "attempts_used": attempts_used,
        "retried": retried,
        "unnecessary_retry": unnecessary_retry,
        "retrieved_chunks_count": retrieved_chunks_count,
        "citations_count": len(citations),
        "citation_validity_rate": citation_check.get("citation_validity_rate"),
        "sentence_grounding_ratio": grounding.get("sentence_grounding_ratio"),
        "token_f1": token_f1,
        "answer_relevancy": relevancy,
        "abstained": abstained,
        "workflow_success": workflow_success,
        "correct": correct,
        "latency_ms": round(latency_ms, 2) if latency_ms is not None else None,
        "answer_preview": answer[:180],
    }


def summarize_single_turn_results(rows: Sequence[dict[str, Any]]) -> dict[str, Any]:
    """Aggregate single-turn Agentic RAG metrics."""
    total = len(rows)
    if total == 0:
        return {"total": 0}
    ans_rows = [r for r in rows if r["answerable"]]
    oos_rows = [r for r in rows if not r["answerable"]]

    def avg(vals: Sequence[float | None]) -> float | None:
        clean = [float(v) for v in vals if v is not None]
        return round(sum(clean) / len(clean), 4) if clean else None

    return {
        "total": total,
        "answerable_count": len(ans_rows),
        "oos_count": len(oos_rows),
        "workflow_success_rate": round(sum(1 for r in rows if r["workflow_success"]) / total, 4),
        "answerable_correct_rate": (
            round(sum(1 for r in ans_rows if r["correct"]) / len(ans_rows), 4) if ans_rows else None
        ),
        "mean_token_f1": avg([r["token_f1"] for r in ans_rows]),
        "mean_answer_relevancy": avg([r["answer_relevancy"] for r in ans_rows]),
        "mean_sentence_grounding_ratio": avg([r["sentence_grounding_ratio"] for r in ans_rows]),
        "mean_citation_validity_rate": avg([r["citation_validity_rate"] for r in ans_rows]),
        "oos_abstention_rate": (
            round(sum(1 for r in oos_rows if r["abstained"]) / len(oos_rows), 4) if oos_rows else None
        ),
        "retry_rate": round(sum(1 for r in rows if r["retried"]) / total, 4),
        "unnecessary_retry_rate": round(sum(1 for r in rows if r["unnecessary_retry"]) / total, 4),
        "total_agent_attempts": sum(int(r["attempts_used"]) for r in rows),
        "mean_latency_ms": avg([r["latency_ms"] for r in rows]),
    }


def evaluate_multiturn_turn(
    turn_spec: dict[str, Any],
    send_response: dict[str, Any],
    *,
    latency_ms: float | None = None,
) -> dict[str, Any]:
    """Score one turn of a live conversation against expected context/coreference rules."""
    agent_resp = send_response.get("agent_response") or {}
    assistant_msg = send_response.get("assistant_message") or {}
    answerable = bool(turn_spec.get("answerable", True))

    status = str(agent_resp.get("status") or assistant_msg.get("status") or "unknown")
    answer = str(agent_resp.get("answer") or assistant_msg.get("content") or "")
    final_query = str(agent_resp.get("final_query") or "")
    citations = agent_resp.get("citations") or assistant_msg.get("citations") or []
    used_fallback = bool(agent_resp.get("used_fallback", False))
    attempts_used = int(agent_resp.get("attempts_used") or 0)
    abstained = status == "abstained" or used_fallback

    norm_answer = normalize_text(answer)
    expected_kws = [str(k).lower() for k in turn_spec.get("expected_keywords", [])]
    kw_hits = [k for k in expected_kws if k in norm_answer]
    kw_recall = round(len(kw_hits) / len(expected_kws), 4) if expected_kws else None

    resolved_kws = [str(k).lower() for k in turn_spec.get("expected_resolved_keywords", [])]
    norm_final_q = normalize_text(final_query)
    if resolved_kws:
        coreference_resolved = any(k in norm_final_q for k in resolved_kws)
    else:
        coreference_resolved = None

    chunks = _citations_to_chunks(citations)
    grounding = (
        compute_sentence_grounding(answer, chunks)
        if answerable and answer and chunks
        else {"sentence_grounding_ratio": None}
    )

    if answerable:
        token_f1 = (
            compute_token_f1(answer, str(turn_spec.get("expected_answer", "")))
            if turn_spec.get("expected_answer")
            else None
        )
        turn_passed = (
            status == "answered"
            and not abstained
            and (kw_recall is None or kw_recall >= 0.5)
            and (coreference_resolved is None or coreference_resolved)
        )
    else:
        token_f1 = None
        turn_passed = abstained and (coreference_resolved is None or coreference_resolved)

    return {
        "turn_index": turn_spec["turn_index"],
        "question": turn_spec["question"],
        "answerable": answerable,
        "status": status,
        "final_query": final_query,
        "coreference_resolved": coreference_resolved,
        "keyword_recall": kw_recall,
        "token_f1": token_f1,
        "sentence_grounding_ratio": grounding.get("sentence_grounding_ratio"),
        "citations_count": len(citations),
        "attempts_used": attempts_used,
        "abstained": abstained,
        "turn_passed": turn_passed,
        "latency_ms": round(latency_ms, 2) if latency_ms is not None else None,
        "answer_preview": answer[:160],
    }


def evaluate_rolling_summary_state(
    scenario: dict[str, Any],
    conversation_dto: dict[str, Any],
) -> dict[str, Any]:
    """Validate persisted rolling summary & watermark for multi-turn overflow scenarios."""
    requires_summary = bool(scenario.get("requires_rolling_summary", False))
    summary_text = conversation_dto.get("summary_text")
    watermark = conversation_dto.get("summarized_until_message_id")
    norm_summary = normalize_text(summary_text or "")
    expected_kws = [str(k).lower() for k in scenario.get("expected_summary_keywords", [])]
    kw_matched = [k for k in expected_kws if k in norm_summary]

    if not requires_summary:
        return {
            "requires_rolling_summary": False,
            "summary_present": bool(summary_text),
            "watermark_present": bool(watermark),
            "summary_passed": True,
        }

    summary_passed = (
        isinstance(summary_text, str)
        and len(summary_text.strip()) > 0
        and isinstance(watermark, str)
        and len(watermark.strip()) > 0
        and (len(kw_matched) >= 1 if expected_kws else True)
    )
    return {
        "requires_rolling_summary": True,
        "summary_present": bool(summary_text),
        "summary_length": len(summary_text.strip()) if isinstance(summary_text, str) else 0,
        "watermark_present": bool(watermark),
        "summary_keywords_matched": kw_matched,
        "summary_passed": summary_passed,
    }


def write_eval_outputs(
    *,
    prefix: str,
    summary: dict[str, Any],
    rows: Sequence[dict[str, Any]],
    reports_dir: Path = REPORTS_DIR,
) -> tuple[Path, Path]:
    """Write separate Phase 6.1 JSON and CSV evaluation reports."""
    reports_dir.mkdir(parents=True, exist_ok=True)
    json_path = reports_dir / f"{prefix}.json"
    csv_path = reports_dir / f"{prefix}.csv"

    payload = {
        "generated_at_utc": datetime.now(timezone.utc).isoformat(),
        "summary": summary,
        "results": list(rows),
    }
    json_path.write_text(json.dumps(payload, indent=2), encoding="utf-8")

    fieldnames: list[str] = []
    if rows:
        fieldnames = list(rows[0].keys())
    with csv_path.open("w", encoding="utf-8", newline="") as f:
        if fieldnames:
            writer = csv.DictWriter(f, fieldnames=fieldnames)
            writer.writeheader()
            for r in rows:
                writer.writerow(r)

    return json_path, csv_path


def _register_and_login_disposable_user(client: httpx.Client, api_base: str) -> tuple[str, dict[str, str]]:
    ts = int(time.time() * 1000)
    email = f"phase61-eval-{ts}-{uuid.uuid4().hex[:6]}@example.local"
    password = f"EvalPass!{uuid.uuid4().hex[:10]}"
    reg = client.post(
        f"{api_base}/api/auth/register",
        json={"full_name": "Phase 6.1 Evaluator", "email": email, "password": password},
    )
    reg.raise_for_status()
    user_id = (reg.json().get("user") or reg.json())["id"]

    login = client.post(
        f"{api_base}/api/auth/login",
        json={"email": email, "password": password},
    )
    login.raise_for_status()
    token = login.json()["access_token"]
    return user_id, {"Authorization": f"Bearer {token}"}


def run_live_evaluation(
    *,
    api_base_url: str,
    mode: str = "all",
    single_turn_dataset: Path = DEFAULT_SINGLE_TURN_DATASET,
    multiturn_dataset: Path = DEFAULT_MULTITURN_DATASET,
    single_turn_limit: int = 12,
    allow_non_local: bool = False,
    output_prefix: str = "phase6_1",
) -> dict[str, Any]:
    """Execute controlled live evaluation against local Node + Python + Qdrant + PostgreSQL."""
    api_base = assert_local_api_base_url(api_base_url, allow_non_local=allow_non_local)
    assert_safe_dataset_path(single_turn_dataset)
    assert_safe_dataset_path(multiturn_dataset)

    outputs: dict[str, Any] = {"api_calls": 0, "reports": {}}

    with httpx.Client(timeout=120.0) as client:
        health = client.get(f"{api_base}/api/health")
        health.raise_for_status()
        health_body = health.json()
        if health_body.get("status") != "ok":
            raise RuntimeError(f"System health is not ok: {health_body}")

        _user_id, headers = _register_and_login_disposable_user(client, api_base)
        created_conv_ids: list[str] = []

        try:
            if mode in {"all", "single-turn"}:
                ds = json.loads(Path(single_turn_dataset).read_text(encoding="utf-8"))
                # Prefer Lecture 3 + OOS items when single_turn_limit is set, keeping balanced answerable/OOS
                all_qs = ds["questions"]
                if single_turn_limit > 0 and single_turn_limit < len(all_qs):
                    ans_qs = [q for q in all_qs if q.get("answerable", True)]
                    oos_qs = [q for q in all_qs if not q.get("answerable", True)]
                    oos_take = min(len(oos_qs), max(1, single_turn_limit // 3))
                    ans_take = min(len(ans_qs), single_turn_limit - oos_take)
                    selected = ans_qs[:ans_take] + oos_qs[:oos_take]
                else:
                    selected = all_qs
                st_rows: list[dict[str, Any]] = []
                for item in selected:
                    t0 = time.perf_counter()
                    resp = client.post(
                        f"{api_base}/api/agent/query",
                        headers=headers,
                        json={"question": item["question"]},
                    )
                    elapsed_ms = (time.perf_counter() - t0) * 1000.0
                    outputs["api_calls"] += 1
                    resp.raise_for_status()
                    st_rows.append(
                        evaluate_single_turn_agent_case(item, resp.json(), latency_ms=elapsed_ms)
                    )
                st_summary = summarize_single_turn_results(st_rows)
                st_json, st_csv = write_eval_outputs(
                    prefix=f"{output_prefix}_single_turn_eval",
                    summary=st_summary,
                    rows=st_rows,
                )
                outputs["single_turn_summary"] = st_summary
                outputs["reports"]["single_turn_json"] = str(st_json)
                outputs["reports"]["single_turn_csv"] = str(st_csv)

            if mode in {"all", "multi-turn"}:
                mt_ds = json.loads(Path(multiturn_dataset).read_text(encoding="utf-8"))
                mt_rows: list[dict[str, Any]] = []
                scenario_summaries: list[dict[str, Any]] = []

                for scenario in mt_ds["scenarios"]:
                    c_resp = client.post(
                        f"{api_base}/api/conversations",
                        headers=headers,
                        json={"title": f"P6.1 {scenario['id']}"},
                    )
                    c_resp.raise_for_status()
                    conv_id = c_resp.json()["conversation"]["id"]
                    created_conv_ids.append(conv_id)

                    turn_results: list[dict[str, Any]] = []
                    for turn in scenario["turns"]:
                        t0 = time.perf_counter()
                        m_resp = client.post(
                            f"{api_base}/api/conversations/{conv_id}/messages",
                            headers=headers,
                            json={"content": turn["question"]},
                        )
                        elapsed_ms = (time.perf_counter() - t0) * 1000.0
                        outputs["api_calls"] += 1
                        m_resp.raise_for_status()
                        tr = evaluate_multiturn_turn(turn, m_resp.json(), latency_ms=elapsed_ms)
                        tr["scenario_id"] = scenario["id"]
                        tr["category"] = scenario["category"]
                        turn_results.append(tr)
                        mt_rows.append(tr)

                    get_conv = client.get(f"{api_base}/api/conversations/{conv_id}", headers=headers)
                    get_conv.raise_for_status()
                    conv_dto = get_conv.json()["conversation"]
                    summary_eval = evaluate_rolling_summary_state(scenario, conv_dto)
                    scenario_passed = all(t["turn_passed"] for t in turn_results) and summary_eval["summary_passed"]
                    scenario_summaries.append(
                        {
                            "scenario_id": scenario["id"],
                            "category": scenario["category"],
                            "turns_total": len(turn_results),
                            "turns_passed": sum(1 for t in turn_results if t["turn_passed"]),
                            **summary_eval,
                            "scenario_passed": scenario_passed,
                        }
                    )

                mt_summary = {
                    "scenarios_total": len(scenario_summaries),
                    "scenarios_passed": sum(1 for s in scenario_summaries if s["scenario_passed"]),
                    "turns_total": len(mt_rows),
                    "turns_passed": sum(1 for t in mt_rows if t["turn_passed"]),
                    "coreference_cases": sum(1 for t in mt_rows if t["coreference_resolved"] is not None),
                    "coreference_resolved_count": sum(1 for t in mt_rows if t["coreference_resolved"] is True),
                    "scenario_summaries": scenario_summaries,
                }
                mt_json, mt_csv = write_eval_outputs(
                    prefix=f"{output_prefix}_multiturn_eval",
                    summary=mt_summary,
                    rows=mt_rows,
                )
                outputs["multiturn_summary"] = mt_summary
                outputs["reports"]["multiturn_json"] = str(mt_json)
                outputs["reports"]["multiturn_csv"] = str(mt_csv)
        finally:
            for cid in created_conv_ids:
                try:
                    client.delete(f"{api_base}/api/conversations/{cid}", headers=headers)
                except Exception:
                    pass

    return outputs


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Phase 6.1 Agentic RAG & Multi-Turn Evaluation")
    parser.add_argument("--api-base-url", default="http://127.0.0.1:8000")
    parser.add_argument("--mode", choices=("all", "single-turn", "multi-turn"), default="all")
    parser.add_argument("--single-turn-limit", type=int, default=12)
    parser.add_argument("--output-prefix", default="phase6_1")
    parser.add_argument("--allow-non-local", action="store_true")
    args = parser.parse_args(argv)

    result = run_live_evaluation(
        api_base_url=args.api_base_url,
        mode=args.mode,
        single_turn_limit=args.single_turn_limit,
        output_prefix=args.output_prefix,
        allow_non_local=args.allow_non_local,
    )
    print(json.dumps(result, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
