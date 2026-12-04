"""Offline hybrid answer evaluator for Sub-Phase 2.3 chunking evaluation.

Separates exact normalized matching, lexical/stem matching, and ambiguous
paraphrase flagging (sent to manual review rather than auto-accepted).
"""

from __future__ import annotations

import re
from typing import Any

_STOP_WORDS = {
    "a", "an", "and", "are", "as", "at", "be", "by", "for", "from", "has",
    "have", "in", "into", "is", "it", "its", "of", "on", "or", "that", "the",
    "their", "them", "they", "this", "to", "was", "were", "with", "within",
}

_FALLBACK_PHRASE = "could not find this information"

# Matches inline citations like [AI__ML_lecture_3.pdf, Page 8] or [..., Page 8, 9]
_CITATION_BLOCK_RE = re.compile(r"\[([^\[\]]+?,\s*Page\s+[0-9,\sPage]+)\]", re.IGNORECASE)


# Strip inline LaTeX math delimiters ($K$, $K-1$) without mistaking currency amounts ($25 ... $10) for math.
_LATEX_INLINE_RE = re.compile(r"\$(?!\d+(?:[.,]\d+)?(?:\s|$|[.,;:!?)]))([^$\n]+?)(?<!\s)\$")


def normalize_text(text: str) -> str:
    """Normalize quotes, dashes, markdown markers, case, and whitespace."""
    if not text:
        return ""
    cleaned = (
        text.replace("\u2019", "'")
        .replace("\u2018", "'")
        .replace("\u201c", '"')
        .replace("\u201d", '"')
        .replace("\u2013", "-")
        .replace("\u2014", "-")
    )
    cleaned = cleaned.replace("**", "").replace("*", "")
    cleaned = _LATEX_INLINE_RE.sub(r" \1 ", cleaned)
    cleaned = re.sub(r"\s+", " ", cleaned).strip().lower()
    for contraction, expanded in (
        ("don't", "do not"),
        ("doesn't", "does not"),
        ("can't", "cannot"),
        ("isn't", "is not"),
        ("aren't", "are not"),
    ):
        cleaned = cleaned.replace(contraction, expanded)
    return cleaned


def _stem_token(token: str) -> str:
    """Apply lightweight deterministic suffix normalization for English inflections."""
    if len(token) <= 4:
        return token
    for suffix in ("ings", "ing", "ied", "ed", "ies", "es", "s"):
        if token.endswith(suffix) and len(token) - len(suffix) >= 3:
            if suffix in ("ies", "ied"):
                return token[: -len(suffix)] + "y"
            if suffix == "es" and token.endswith(("ates", "izes", "ures", "ines", "utes")):
                return token[:-1]
            stem = token[: -len(suffix)]
            if suffix in ("ing", "ed") and len(stem) >= 4 and stem[-1] == stem[-2]:
                stem = stem[:-1]
            return stem
    return token


def tokenize_content(text: str) -> list[str]:
    """Extract normalized, stemmed content tokens excluding stop-words.

    LaTeX $...$ delimiters are stripped in normalize_text() while preserving
    standalone currency tokens like $25. Hyphenated expressions (e.g., K-1)
    are split into meaningful sub-tokens (k, 1).
    """
    norm = normalize_text(text)
    raw_tokens = re.findall(r"\$[0-9]+(?:\.[0-9]+)?|[a-z0-9]+", norm)
    tokens: list[str] = []
    for tok in raw_tokens:
        if tok in _STOP_WORDS:
            continue
        tokens.append(_stem_token(tok))
    return tokens


def _split_sentences(text: str) -> list[str]:
    """Split answer into sentences/bullet lines after stripping inline citations."""
    without_cites = _CITATION_BLOCK_RE.sub("", text)
    parts = re.split(r"(?<=[.!?])\s+|\n+", without_cites)
    return [p.strip() for p in parts if p.strip()]


def _check_context_support(kp: str, retrieved_chunks: list[dict[str, Any]]) -> bool:
    """Verify whether a key point's evidence appears in retrieved Top-K chunks."""
    if not retrieved_chunks:
        return False
    combined_norm = normalize_text(" ".join(c.get("text", "") for c in retrieved_chunks))
    kp_norm = normalize_text(kp)
    if kp_norm and kp_norm in combined_norm:
        return True

    kp_tokens = set(tokenize_content(kp))
    if not kp_tokens:
        return False
    ctx_tokens = set(tokenize_content(combined_norm))
    overlap = len(kp_tokens & ctx_tokens) / len(kp_tokens)
    return overlap >= 0.75


def evaluate_key_point(
    kp: str,
    answer_text: str,
    retrieved_chunks: list[dict[str, Any]],
    human_decision: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Evaluate one atomic key point with distinguishable matching outcomes."""
    norm_kp = normalize_text(kp)
    norm_ans = normalize_text(answer_text)
    supported_by_context = _check_context_support(kp, retrieved_chunks)

    if human_decision is not None:
        decision = human_decision.get("decision")
        required = human_decision.get("required_phrase_in_answer")
        note = human_decision.get("reviewer_note", "")
        if decision == "accepted_human_review" and (
            not required or normalize_text(required) in norm_ans
        ):
            phrase_supported = bool(required and _check_context_support(required, retrieved_chunks))
            return {
                "key_point": kp,
                "match_type": "accepted_human_review",
                "matched": True,
                "needs_manual_review": False,
                "token_overlap_ratio": 1.0,
                "supported_by_context": supported_by_context or phrase_supported,
                "explanation": f"Accepted via transparent human review: {note}",
            }
        if decision == "rejected_human_review":
            return {
                "key_point": kp,
                "match_type": "rejected_human_review",
                "matched": False,
                "needs_manual_review": False,
                "token_overlap_ratio": 0.0,
                "supported_by_context": supported_by_context,
                "explanation": f"Rejected via transparent human review: {note}",
            }

    if norm_kp and norm_kp in norm_ans:
        return {
            "key_point": kp,
            "match_type": "exact_normalized",
            "matched": True,
            "needs_manual_review": False,
            "token_overlap_ratio": 1.0,
            "supported_by_context": supported_by_context,
            "explanation": "Matched exact normalized substring in generated answer.",
        }

    kp_tokens = set(tokenize_content(kp))
    if not kp_tokens:
        return {
            "key_point": kp,
            "match_type": "missed",
            "matched": False,
            "needs_manual_review": False,
            "token_overlap_ratio": 0.0,
            "supported_by_context": supported_by_context,
            "explanation": "No searchable tokens in key point.",
        }

    sentences = _split_sentences(answer_text) or [answer_text]
    best_sent_overlap = 0.0
    for sent in sentences:
        sent_tokens = set(tokenize_content(sent))
        if sent_tokens:
            ratio = len(kp_tokens & sent_tokens) / len(kp_tokens)
            best_sent_overlap = max(best_sent_overlap, ratio)

    full_tokens = set(tokenize_content(answer_text))
    full_overlap = len(kp_tokens & full_tokens) / len(kp_tokens) if full_tokens else 0.0
    best_overlap = round(max(best_sent_overlap, full_overlap), 4)

    if best_sent_overlap >= 0.80:
        return {
            "key_point": kp,
            "match_type": "lexical_stem",
            "matched": True,
            "needs_manual_review": False,
            "token_overlap_ratio": best_overlap,
            "supported_by_context": supported_by_context,
            "explanation": f"Matched via lexical/stem overlap ({best_sent_overlap:.0%}) within a single sentence.",
        }

    if 0.45 <= best_overlap < 0.80 or (full_overlap >= 0.80 and best_sent_overlap < 0.80):
        return {
            "key_point": kp,
            "match_type": "ambiguous_paraphrase_review",
            "matched": False,
            "needs_manual_review": True,
            "token_overlap_ratio": best_overlap,
            "supported_by_context": supported_by_context,
            "explanation": (
                f"Partial/spread token overlap ({best_overlap:.0%}); "
                "flagged for manual paraphrase review instead of auto-accepting."
            ),
        }

    return {
        "key_point": kp,
        "match_type": "missed",
        "matched": False,
        "needs_manual_review": False,
        "token_overlap_ratio": best_overlap,
        "supported_by_context": supported_by_context,
        "explanation": f"Key point not found in answer (overlap={best_overlap:.0%}).",
    }


def validate_citations(
    answer_text: str,
    retrieved_chunks: list[dict[str, Any]],
) -> dict[str, Any]:
    """Verify that every inline [filename, Page X] citation exists in retrieved Top-K."""
    retrieved_pairs = {
        (str(c.get("filename", "")), int(c.get("page_number", -1)))
        for c in retrieved_chunks
        if c.get("page_number") is not None
    }
    cited_pairs: list[tuple[str, int]] = []
    for block in _CITATION_BLOCK_RE.findall(answer_text):
        parts = block.split(",", 1)
        if len(parts) != 2:
            continue
        filename = parts[0].strip()
        for page_str in re.findall(r"\d+", parts[1]):
            cited_pairs.append((filename, int(page_str)))

    valid = [p for p in cited_pairs if p in retrieved_pairs]
    invalid = [f"{fn} p.{pg}" for fn, pg in cited_pairs if (fn, pg) not in retrieved_pairs]
    rate = round(len(valid) / len(cited_pairs), 4) if cited_pairs else None
    return {
        "cited_count": len(cited_pairs),
        "valid_count": len(valid),
        "invalid_citations": invalid,
        "citation_validity_rate": rate,
    }


def compute_sentence_grounding(
    answer_text: str,
    retrieved_chunks: list[dict[str, Any]],
) -> dict[str, Any]:
    """Compute lexical sentence grounding ratio against retrieved Top-K chunk text.

    Note: Measures lexical/token evidence overlap, not full semantic truthfulness.
    """
    ctx_tokens = set(tokenize_content(" ".join(c.get("text", "") for c in retrieved_chunks)))
    sentences = _split_sentences(answer_text)
    substantive = [s for s in sentences if len(tokenize_content(s)) >= 4]
    if not substantive:
        return {
            "substantive_sentences": 0,
            "grounded_sentences": 0,
            "sentence_grounding_ratio": 1.0 if retrieved_chunks else 0.0,
            "ungrounded_sentences": [],
        }

    grounded = 0
    ungrounded: list[str] = []
    for sent in substantive:
        stoks = set(tokenize_content(sent))
        overlap = len(stoks & ctx_tokens) / len(stoks) if stoks else 0.0
        if overlap >= 0.45:
            grounded += 1
        else:
            ungrounded.append(sent)

    return {
        "substantive_sentences": len(substantive),
        "grounded_sentences": grounded,
        "sentence_grounding_ratio": round(grounded / len(substantive), 4),
        "ungrounded_sentences": ungrounded,
    }


def evaluate_answer(
    question_item: dict[str, Any],
    generated_answer: str,
    retrieved_chunks: list[dict[str, Any]],
    human_reviews: dict[str, dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """Evaluate a single generated answer across all v2 checks and classifications."""
    qid = question_item["id"]
    answerable = bool(question_item["answerable"])
    used_fallback = _FALLBACK_PHRASE in (generated_answer or "").lower()

    if (generated_answer or "").strip().startswith("ERROR:"):
        return {
            "id": qid,
            "category": question_item["category"],
            "answerable": answerable,
            "classification": "api_error",
            "completeness_score": None,
            "key_point_results": [],
            "citation_check": validate_citations("", retrieved_chunks),
            "grounding_check": {
                "substantive_sentences": 0,
                "grounded_sentences": 0,
                "sentence_grounding_ratio": None,
                "ungrounded_sentences": [],
            },
            "used_fallback": False,
            "needs_manual_review": True,
            "review_reasons": ["LLM generation failed with API error."],
        }

    if not answerable:
        classification = "correct" if used_fallback else "incorrect"
        review_reasons = [] if used_fallback else ["Out-of-scope question did not return safe fallback."]
        return {
            "id": qid,
            "category": question_item["category"],
            "answerable": False,
            "classification": classification,
            "completeness_score": None,
            "key_point_results": [],
            "citation_check": validate_citations(generated_answer, retrieved_chunks),
            "grounding_check": {
                "substantive_sentences": 0,
                "grounded_sentences": 0,
                "sentence_grounding_ratio": None,
                "ungrounded_sentences": [],
            },
            "used_fallback": used_fallback,
            "needs_manual_review": not used_fallback,
            "review_reasons": review_reasons,
        }

    # Answerable question
    kps = question_item.get("expected_key_points", [])
    q_reviews = (human_reviews or {}).get(qid, {})
    kp_results = [
        evaluate_key_point(
            kp,
            generated_answer,
            retrieved_chunks,
            human_decision=q_reviews.get(kp),
        )
        for kp in kps
    ]
    matched_count = sum(1 for r in kp_results if r["matched"])
    completeness = round(matched_count / len(kps), 4) if kps else 0.0

    citation_check = validate_citations(generated_answer, retrieved_chunks)
    grounding_check = compute_sentence_grounding(generated_answer, retrieved_chunks)

    unsupported_kps = [r["key_point"] for r in kp_results if r["matched"] and not r["supported_by_context"]]
    has_unsupported = (
        bool(unsupported_kps)
        or bool(citation_check["invalid_citations"])
        or (grounding_check["sentence_grounding_ratio"] < 0.5)
    )
    needs_review = any(r["needs_manual_review"] for r in kp_results)

    review_reasons: list[str] = []
    if unsupported_kps:
        review_reasons.append(f"Matched key points not found in retrieved context: {unsupported_kps}")
    if citation_check["invalid_citations"]:
        review_reasons.append(f"Invalid citations not in Top-5: {citation_check['invalid_citations']}")
    if grounding_check["sentence_grounding_ratio"] < 0.5:
        review_reasons.append("Low sentence grounding ratio (< 0.50) against retrieved chunks.")
    for r in kp_results:
        if r["needs_manual_review"]:
            review_reasons.append(f"Key point '{r['key_point']}': {r['explanation']}")

    if used_fallback:
        classification = "incorrect"
    elif has_unsupported:
        classification = "unsupported_claim"
    elif needs_review:
        classification = "needs_manual_review"
    elif completeness == 1.0:
        classification = "correct"
    elif completeness > 0.0:
        classification = "partially_correct"
    else:
        classification = "incorrect"

    return {
        "id": qid,
        "category": question_item["category"],
        "answerable": True,
        "classification": classification,
        "completeness_score": completeness,
        "key_point_results": kp_results,
        "citation_check": citation_check,
        "grounding_check": grounding_check,
        "used_fallback": used_fallback,
        "needs_manual_review": needs_review or has_unsupported,
        "review_reasons": review_reasons,
    }
