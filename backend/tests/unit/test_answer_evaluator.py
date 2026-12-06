from pathlib import Path
import sys

EVAL_DIR = Path(__file__).resolve().parents[3] / "evaluation"
if str(EVAL_DIR) not in sys.path:
    sys.path.insert(0, str(EVAL_DIR))

from answer_evaluator import (  # noqa: E402
    compute_sentence_grounding,
    evaluate_answer,
    evaluate_key_point,
    normalize_text,
    validate_citations,
)


def test_normalize_text_handles_curly_quotes_case_and_whitespace():
    raw = "  **John\u2019s**   mother is   Anna\u2019s mother.  "
    assert normalize_text(raw) == "john's mother is anna's mother."


def test_evaluate_key_point_exact_normalized_and_lexical_stem():
    chunks = [{"filename": "doc.pdf", "page_number": 12, "text": "Drop the row if values are missing."}]

    exact = evaluate_key_point("John's mother", "We infer John\u2019s mother is Anna.", chunks)
    assert exact["match_type"] == "exact_normalized"
    assert exact["matched"] is True

    stemmed = evaluate_key_point(
        "drop the row",
        "Missing values can be handled by dropping the row [doc.pdf, Page 12].",
        chunks,
    )
    assert stemmed["match_type"] == "lexical_stem"
    assert stemmed["matched"] is True
    assert stemmed["supported_by_context"] is True


def test_ambiguous_paraphrase_is_flagged_not_auto_accepted():
    chunks = [{"filename": "doc.pdf", "page_number": 5, "text": "Simulated human expert reasoning."}]
    result = evaluate_key_point(
        "simulate decision-making of human expert",
        "The system simulates human expert judgment.",
        chunks,
    )
    assert result["match_type"] == "ambiguous_paraphrase_review"
    assert result["matched"] is False
    assert result["needs_manual_review"] is True


def test_partial_scoring_and_classification():
    q = {
        "id": "QT1",
        "category": "direct",
        "answerable": True,
        "expected_key_points": ["XCON", "DEC", "$25 million"],
    }
    chunks = [
        {
            "filename": "lec3.pdf",
            "page_number": 19,
            "text": "XCON automated configuration of computer systems and saved $25 million for DEC.",
        }
    ]
    res = evaluate_answer(q, "XCON saved $25 million [lec3.pdf, Page 19].", chunks)
    assert res["classification"] == "partially_correct"
    assert res["completeness_score"] == round(2 / 3, 4)


def test_unsupported_claim_flagged_when_not_in_retrieved_context():
    q = {
        "id": "QT2",
        "category": "direct",
        "answerable": True,
        "expected_key_points": ["XCON"],
    }
    chunks = [{"filename": "lec3.pdf", "page_number": 1, "text": "Course title and instructor name."}]
    res = evaluate_answer(q, "XCON automated system configuration [lec3.pdf, Page 19].", chunks)
    assert res["classification"] == "unsupported_claim"
    assert res["needs_manual_review"] is True
    assert "lec3.pdf p.19" in res["citation_check"]["invalid_citations"]


def test_citation_validation_and_sentence_grounding():
    chunks = [
        {
            "filename": "lec4.pdf",
            "page_number": 15,
            "text": "Scaling ensures all features are treated equally using Min-Max Scaling.",
        }
    ]
    cites = validate_citations(
        "Scaling ensures features are treated equally [lec4.pdf, Page 15].",
        chunks,
    )
    assert cites["citation_validity_rate"] == 1.0
    grounding = compute_sentence_grounding(
        "Scaling ensures features are treated equally [lec4.pdf, Page 15].",
        chunks,
    )
    assert grounding["sentence_grounding_ratio"] == 1.0


def test_api_error_and_out_of_scope_handling():
    q_ans = {
        "id": "Q11",
        "category": "definition",
        "answerable": True,
        "expected_key_points": ["Data flow"],
    }
    err_res = evaluate_answer(q_ans, "ERROR: LLM call failed", [])
    assert err_res["classification"] == "api_error"
    assert err_res["completeness_score"] is None
    assert err_res["needs_manual_review"] is True

    q_oos = {"id": "Q21", "category": "out_of_scope", "answerable": False, "expected_key_points": []}
    oos_ok = evaluate_answer(q_oos, "I could not find this information in the uploaded documents.", [])
    assert oos_ok["classification"] == "correct"

    oos_bad = evaluate_answer(q_oos, "Transformers use QKV dot products.", [])
    assert oos_bad["classification"] == "incorrect"


def test_latex_math_tokenization_preserves_tokens_and_currency():
    from answer_evaluator import tokenize_content

    assert tokenize_content("$K$ equal parts") == ["k", "equal", "part"]
    assert tokenize_content("K equal parts") == ["k", "equal", "part"]
    assert tokenize_content("$K-1$ folds") == ["k", "1", "fold"]
    assert tokenize_content("K-1 folds") == ["k", "1", "fold"]
    assert tokenize_content("Saved $25 million for DEC") == ["sav", "$25", "million", "dec"]

    chunks = [{"filename": "lec4.pdf", "page_number": 49, "text": "Split data into K equal parts and train on K-1 folds."}]
    res_k = evaluate_key_point("K equal parts", "Data is split into $K$ equal parts.", chunks)
    res_k1 = evaluate_key_point("K-1 folds", "Trained on $K-1$ folds.", chunks)
    assert res_k["matched"] is True
    assert res_k["match_type"] == "exact_normalized"
    assert res_k1["matched"] is True
    assert res_k1["match_type"] == "exact_normalized"


def test_human_review_decision_accepts_q07_paraphrase_without_hiding_missing_kp():
    q07 = {
        "id": "Q07",
        "category": "paraphrased",
        "answerable": True,
        "expected_key_points": ["manual rules", "cannot learn from data", "no improvement over time"],
    }
    chunks = [
        {"filename": "lec3.pdf", "page_number": 20, "text": "Built using manual rules. Cannot learn from data."},
        {"filename": "lec3.pdf", "page_number": 30, "text": "They don't improve with experience."},
    ]
    reviews = {
        "Q07": {
            "no improvement over time": {
                "required_phrase_in_answer": "do not improve with experience",
                "decision": "accepted_human_review",
                "reviewer_note": "Verified against Lecture 3 p.30.",
            }
        }
    }
    ans = "They cannot learn from data, meaning they do not improve with experience [lec3.pdf, Page 20, Page 30]."
    res = evaluate_answer(q07, ans, chunks, human_reviews=reviews)
    assert res["classification"] == "partially_correct"
    assert res["completeness_score"] == round(2 / 3, 4)


def test_currency_and_numeric_evidence_across_multiple_chunks():
    q05 = {
        "id": "Q05",
        "category": "direct",
        "answerable": True,
        "expected_key_points": ["XCON", "DEC", "$25 million"],
    }
    chunks = [
        {"filename": "lec3.pdf", "page_number": 19, "text": "XCON automated configuration. Saved $25 million for DEC."},
        {"filename": "lec3.pdf", "page_number": 19, "text": "systems. Saved $25 million for DEC. HEARSAY"},
    ]
    ans = "XCON saved $25 million for DEC by automating configuration [lec3.pdf, Page 19]."
    res = evaluate_answer(q05, ans, chunks)
    assert res["classification"] == "correct"
    assert res["completeness_score"] == 1.0
    assert res["needs_manual_review"] is False
    assert all(kp["supported_by_context"] is True for kp in res["key_point_results"])


def test_currency_punctuation_and_unsupported_numeric_claim():
    chunks_with_punct = [
        {"filename": "lec3.pdf", "page_number": 19, "text": "Cost savings: ($25.50 million) and $10 million."},
    ]
    supported = evaluate_key_point("$25.50 million", "It saved $25.50 million.", chunks_with_punct)
    assert supported["matched"] is True
    assert supported["supported_by_context"] is True

    unsupported_chunks = [
        {"filename": "lec3.pdf", "page_number": 19, "text": "XCON saved money for DEC in 25 deployments."},
    ]
    q_unsup = {
        "id": "QT_NUM",
        "category": "direct",
        "answerable": True,
        "expected_key_points": ["$25 million"],
    }
    res = evaluate_answer(q_unsup, "XCON saved $25 million [lec3.pdf, Page 19].", unsupported_chunks)
    assert res["classification"] == "unsupported_claim"
    assert res["needs_manual_review"] is True
