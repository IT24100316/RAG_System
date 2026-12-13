from pathlib import Path
import json
import sys

import pytest

REPO_ROOT = Path(__file__).resolve().parents[4]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from evaluation.agentic_eval import (
    assert_local_api_base_url,
    assert_safe_dataset_path,
    compute_answer_relevancy,
    compute_token_f1,
    evaluate_multiturn_turn,
    evaluate_rolling_summary_state,
    evaluate_single_turn_agent_case,
    summarize_single_turn_results,
    write_eval_outputs,
)


def test_assert_safe_dataset_path_rejects_blind_holdout(tmp_path: Path) -> None:
    blind = tmp_path / "phase3_holdout_blind.json"
    blind.write_text("{}", encoding="utf-8")
    with pytest.raises(ValueError, match="forbidden dataset"):
        assert_safe_dataset_path(blind)


def test_assert_local_api_base_url_blocks_non_local_by_default() -> None:
    assert assert_local_api_base_url("http://127.0.0.1:8000/") == "http://127.0.0.1:8000"
    assert assert_local_api_base_url("http://localhost:8000") == "http://localhost:8000"
    with pytest.raises(ValueError, match="non-local host"):
        assert_local_api_base_url("https://prod.example.com")


def test_single_turn_agent_scoring_and_summary() -> None:
    item_ans = {
        "id": "T08",
        "slice": "keyword_identifier",
        "answerable": True,
        "question": "What did XCON save for DEC?",
        "expected_answer": "XCON saved DEC $25 million for automated configuration.",
    }
    resp_ans = {
        "status": "answered",
        "final_query": "What did XCON save for DEC?",
        "answer": "XCON saved DEC $25 million by automating computer configuration [AI__ML_lecture_3.pdf, Page 19].",
        "citations": [
            {
                "filename": "AI__ML_lecture_3.pdf",
                "page_number": 19,
                "chunk_index": 31,
                "snippet": "XCON saved DEC 25 million dollars by automating computer configuration.",
            }
        ],
        "used_fallback": False,
        "retrieved_chunks_count": 5,
        "attempts_used": 1,
    }
    item_oos = {
        "id": "T25",
        "slice": "far_oos",
        "answerable": False,
        "question": "Who won the 2022 World Cup?",
        "expected_answer": "",
    }
    resp_oos = {
        "status": "abstained",
        "final_query": "Who won the 2022 World Cup?",
        "answer": "I could not find this information in the uploaded documents.",
        "citations": [],
        "used_fallback": True,
        "retrieved_chunks_count": 0,
        "attempts_used": 2,
    }

    r1 = evaluate_single_turn_agent_case(item_ans, resp_ans, latency_ms=1200.0)
    r2 = evaluate_single_turn_agent_case(item_oos, resp_oos, latency_ms=800.0)

    assert r1["workflow_success"] is True
    assert r1["correct"] is True
    assert r1["citation_validity_rate"] == 1.0
    assert r1["sentence_grounding_ratio"] == 1.0
    assert r1["answer_relevancy"] >= 0.4
    assert r1["unnecessary_retry"] is False

    assert r2["abstained"] is True
    assert r2["workflow_success"] is True
    assert r2["unnecessary_retry"] is True

    summary = summarize_single_turn_results([r1, r2])
    assert summary["total"] == 2
    assert summary["workflow_success_rate"] == 1.0
    assert summary["oos_abstention_rate"] == 1.0
    assert summary["retry_rate"] == 0.5
    assert summary["unnecessary_retry_rate"] == 0.5
    assert summary["total_agent_attempts"] == 3


def test_multiturn_turn_and_rolling_summary_evaluation(tmp_path: Path) -> None:
    turn = {
        "turn_index": 2,
        "question": "Why was it important?",
        "answerable": True,
        "expected_answer": "XCON saved DEC $25 million.",
        "expected_keywords": ["xcon", "25 million"],
        "expected_resolved_keywords": ["xcon"],
    }
    send_resp = {
        "assistant_message": {"status": "answered", "content": "fallback"},
        "agent_response": {
            "status": "answered",
            "final_query": "Why was the XCON expert system important?",
            "answer": "XCON saved DEC $25 million [AI__ML_lecture_3.pdf, Page 19].",
            "citations": [
                {
                    "filename": "AI__ML_lecture_3.pdf",
                    "page_number": 19,
                    "chunk_index": 31,
                    "snippet": "XCON saved DEC 25 million dollars.",
                }
            ],
            "used_fallback": False,
            "attempts_used": 1,
        },
    }
    scored = evaluate_multiturn_turn(turn, send_resp, latency_ms=950.0)
    assert scored["coreference_resolved"] is True
    assert scored["keyword_recall"] == 1.0
    assert scored["turn_passed"] is True

    summary_eval = evaluate_rolling_summary_state(
        {"requires_rolling_summary": True, "expected_summary_keywords": ["expert system"]},
        {"summary_text": "Discussed Expert System components and XCON.", "summarized_until_message_id": "msg-2"},
    )
    assert summary_eval["summary_passed"] is True

    jpath, cpath = write_eval_outputs(
        prefix="test_p61",
        summary={"total": 1},
        rows=[scored],
        reports_dir=tmp_path,
    )
    assert jpath.exists() and cpath.exists()
    assert json.loads(jpath.read_text(encoding="utf-8"))["summary"]["total"] == 1
