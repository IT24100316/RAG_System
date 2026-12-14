import json
import logging
import re
import time
from typing import Any, Callable, Literal, Optional

from google import genai
from google.genai import types
from pydantic import BaseModel, Field

from app.agents.planner import EvaluationSummary
from app.core.config import Settings, get_settings
from app.tools.full_rag_tool import FullRAGToolResult, ToolEvidenceChunk

logger = logging.getLogger(__name__)

EvaluatorOverallStatus = Literal["satisfactory", "retry", "abstain", "error"]
RetrievalSufficiency = Literal["sufficient", "partial", "insufficient", "contradictory", "empty"]

_VALID_SUFFICIENCY = {"sufficient", "partial", "insufficient", "contradictory"}

_INLINE_CITATION_RE = re.compile(
    r"\[([^\[\]]+?),\s*Page\s+(\d+)\]",
    re.IGNORECASE,
)

_TRANSIENT_STATUS_CODES = {408, 429, 500, 502, 503, 504}
_PERMANENT_STATUS_CODES = {400, 401, 403, 404, 422}
_TRANSIENT_KEYWORDS = (
    "rate limit",
    "resource_exhausted",
    "too many requests",
    "temporarily unavailable",
    "service unavailable",
    "internal error",
    "deadline exceeded",
    "timed out",
    "timeout",
    "connection reset",
)

_EVALUATOR_SYSTEM_INSTRUCTION = (
    "You are a strict Answer Evaluator for an academic RAG system. "
    "Evaluate the RAG answer and retrieved evidence chunks primarily against executed_query "
    "(the authoritative, context-resolved standalone user intent), while retaining original_question for traceability. "
    "Return ONLY a JSON object with these required keys:\n"
    '- "rewrite_drift_detected": boolean (true ONLY if executed_query clearly contradicts or changes a self-contained '
    "original_question's topic/intent; do NOT flag drift when original_question is a context-dependent follow-up such as "
    'a pronoun, ordinal, or short phrase like "What are its types?" or "Can you explain the second one?" and executed_query resolves it)\n'
    '- "answer_relevance_score": integer 1-5\n'
    '- "answer_relevant": boolean\n'
    '- "evidence_relevance_score": integer 1-5\n'
    '- "evidence_relevant": boolean\n'
    '- "groundedness_score": integer 1-5\n'
    '- "unsupported_claims": array of strings\n'
    '- "partially_supported_claims": array of strings\n'
    '- "citations_support_claims": boolean\n'
    '- "contains_factual_claims": boolean (true if the answer makes factual claims requiring source citation)\n'
    '- "unsupported_citation_claims": array of strings\n'
    '- "retrieval_sufficiency": one of "sufficient", "partial", "insufficient", "contradictory"\n'
    '- "contradictions_found": boolean\n'
    '- "completeness_score": integer 1-5\n'
    '- "missing_aspects": array of strings\n'
    '- "fallback_correct": boolean\n'
    '- "should_abstain": boolean\n'
    '- "needs_retry": boolean\n'
    '- "suggested_query": string or null (distinct query if needs_retry is true)\n'
    '- "reason": string (concise explanation)\n'
    "Rules:\n"
    "1. Use executed_query as the primary reference for answer relevance and completeness.\n"
    "2. Compare executed_query against original_question for rewrite drift ONLY when original_question is self-contained and unambiguous; "
    "do NOT treat valid context-resolved standalone wording in executed_query as rewrite drift.\n"
    "3. Check every factual claim in the answer against retrieved_chunks text only.\n"
    "4. Set contains_factual_claims=true if the answer makes factual claims; verify whether cited [filename, Page X] chunks semantically support their claims (set citations_support_claims=true if no citations are present and contains_factual_claims=false).\n"
    "5. If retrieved_chunks contradict each other, set contradictions_found=true, "
    'retrieval_sufficiency="contradictory", should_abstain=true, needs_retry=false.\n'
    "6. If used_fallback=true despite non-empty chunks, assess whether chunks genuinely lack the answer "
    "(fallback_correct=true, should_abstain=true) or whether a distinct suggested_query may retrieve better evidence "
    "(fallback_correct=false, needs_retry=true).\n"
    "7. For non-fallback answers (used_fallback=false) without contradictions, if completeness_score <= 2 with important "
    "missing_aspects, evidence_relevance_score <= 2, or retrieval_sufficiency='insufficient', set needs_retry=true, "
    "should_abstain=false, and provide a distinct suggested_query targeting the missing aspects ONLY when a more targeted "
    "query has a reasonable chance of retrieving better evidence; if another search is unlikely to help, set "
    "needs_retry=false, should_abstain=true, and suggested_query=null. Never retry satisfactory or contradictory results."
)


class AnswerEvaluatorResult(BaseModel):
    """Structured evaluation result produced by AnswerEvaluator."""

    overall_status: EvaluatorOverallStatus
    is_satisfactory: bool = False
    should_abstain: bool = False
    needs_retry: bool = False
    suggested_query: Optional[str] = None
    reason: Optional[str] = None
    rewrite_drift_detected: bool = False
    answer_relevance_score: Optional[int] = None
    answer_relevant: Optional[bool] = None
    evidence_relevance_score: Optional[int] = None
    evidence_relevant: Optional[bool] = None
    groundedness_score: Optional[int] = None
    unsupported_claims: list[str] = Field(default_factory=list)
    partially_supported_claims: list[str] = Field(default_factory=list)
    citation_support_valid: Optional[bool] = None
    contains_factual_claims: Optional[bool] = None
    mismatched_citation_refs: list[str] = Field(default_factory=list)
    unsupported_citation_claims: list[str] = Field(default_factory=list)
    retrieval_sufficiency: RetrievalSufficiency = "insufficient"
    contradictions_found: bool = False
    completeness_score: Optional[int] = None
    missing_aspects: list[str] = Field(default_factory=list)
    fallback_correct: bool = False
    used_llm: bool = False
    uncertainty: bool = False
    evaluation_error: Optional[str] = None
    model: Optional[str] = None
    latency_ms: float = 0.0

    def to_evaluation_summary(self) -> EvaluationSummary:
        """Map this evaluation result into the PlannerComponent EvaluationSummary contract."""
        return EvaluationSummary(
            is_satisfactory=self.is_satisfactory,
            should_abstain=self.should_abstain,
            needs_retry=self.needs_retry,
            suggested_query=self.suggested_query,
            reason=self.reason,
        )


def _is_transient_error(exc: Exception) -> bool:
    status_code = getattr(exc, "code", None) or getattr(exc, "status_code", None)
    if isinstance(status_code, int):
        if status_code in _PERMANENT_STATUS_CODES:
            return False
        if status_code in _TRANSIENT_STATUS_CODES:
            return True

    if isinstance(exc, (TimeoutError, ConnectionError)):
        return True

    msg = str(exc).lower()
    if any(str(code) in msg for code in _PERMANENT_STATUS_CODES):
        return False
    if any(str(code) in msg for code in _TRANSIENT_STATUS_CODES):
        return True
    return any(kw in msg for kw in _TRANSIENT_KEYWORDS)


def _strip_json_fences(text: str) -> str:
    cleaned = text.strip()
    if cleaned.startswith("```"):
        cleaned = re.sub(r"^```(?:json)?\s*", "", cleaned, flags=re.IGNORECASE)
        cleaned = re.sub(r"\s*```$", "", cleaned)
    return cleaned.strip()


def _validate_inline_citations(
    answer: str,
    retrieved_chunks: list[ToolEvidenceChunk],
) -> tuple[list[str], list[str]]:
    """Deterministically check [filename, Page X] references against retrieved chunks."""
    valid_pairs = {
        (chunk.filename.strip().lower(), chunk.page_number)
        for chunk in retrieved_chunks
    }
    valid_refs: list[str] = []
    mismatched_refs: list[str] = []
    seen_valid: set[str] = set()
    seen_mismatched: set[str] = set()

    for raw_filename, raw_page in _INLINE_CITATION_RE.findall(answer or ""):
        page_num = int(raw_page)
        norm_filename = raw_filename.strip().lower()
        ref_label = f"[{raw_filename.strip()}, Page {page_num}]"
        if (norm_filename, page_num) in valid_pairs:
            if ref_label not in seen_valid:
                seen_valid.add(ref_label)
                valid_refs.append(ref_label)
        else:
            if ref_label not in seen_mismatched:
                seen_mismatched.add(ref_label)
                mismatched_refs.append(ref_label)

    return valid_refs, mismatched_refs


def _require_bool(payload: dict[str, Any], key: str) -> bool:
    if key not in payload:
        raise ValueError(f"Missing required boolean field: {key}")
    val = payload[key]
    if not isinstance(val, bool):
        raise ValueError(f"Field '{key}' must be a boolean.")
    return val


def _require_score(payload: dict[str, Any], key: str) -> int:
    if key not in payload:
        raise ValueError(f"Missing required score field: {key}")
    val = payload[key]
    if isinstance(val, bool) or not isinstance(val, int) or not (1 <= val <= 5):
        raise ValueError(f"Field '{key}' must be an integer between 1 and 5.")
    return val


def _require_str_list(payload: dict[str, Any], key: str) -> list[str]:
    if key not in payload:
        raise ValueError(f"Missing required list field: {key}")
    val = payload[key]
    if not isinstance(val, list) or not all(isinstance(item, str) for item in val):
        raise ValueError(f"Field '{key}' must be a list of strings.")
    return [item.strip() for item in val if item.strip()]


class AnswerEvaluator:
    """Hybrid deterministic + structured Gemini evaluator for FullRAGToolResult."""

    def __init__(
        self,
        settings: Optional[Settings] = None,
        *,
        client: Optional[Any] = None,
        max_retries: int = 2,
        base_retry_delay_sec: float = 1.0,
        sleep_fn: Callable[[float], None] = time.sleep,
    ):
        cfg = settings or get_settings()
        self._settings = cfg
        self._api_key = cfg.GEMINI_API_KEY
        self.model = cfg.GEMINI_LLM_MODEL
        self.max_retries = max_retries
        self.base_retry_delay_sec = base_retry_delay_sec
        self._sleep = sleep_fn
        self._client = client

    def _sanitize_error(self, exc: Exception | str) -> str:
        msg = exc if isinstance(exc, str) else (str(exc) or exc.__class__.__name__)
        for secret in (
            self._api_key,
            self._settings.SUPABASE_SERVICE_ROLE_KEY,
            self._settings.QDRANT_API_KEY,
        ):
            if secret:
                msg = msg.replace(secret, "[REDACTED]")
        return msg

    def _get_client(self) -> Optional[Any]:
        if self._client is not None:
            return self._client
        if not self._api_key:
            return None
        self._client = genai.Client(
            api_key=self._api_key,
            http_options=types.HttpOptions(timeout=60_000),
        )
        return self._client

    def _fail_safe_error(
        self,
        *,
        start_time: float,
        used_llm: bool,
        error_message: str,
        mismatched_citation_refs: Optional[list[str]] = None,
    ) -> AnswerEvaluatorResult:
        safe_msg = self._sanitize_error(error_message)
        return AnswerEvaluatorResult(
            overall_status="error",
            is_satisfactory=False,
            should_abstain=True,
            needs_retry=False,
            suggested_query=None,
            reason=f"Evaluation failed safely ({safe_msg}); abstaining.",
            mismatched_citation_refs=mismatched_citation_refs or [],
            retrieval_sufficiency="insufficient",
            fallback_correct=False,
            used_llm=used_llm,
            uncertainty=True,
            evaluation_error=safe_msg,
            model=self.model if used_llm else None,
            latency_ms=round((time.perf_counter() - start_time) * 1000.0, 2),
        )

    def _build_prompt(
        self,
        rag_result: FullRAGToolResult,
        valid_citation_refs: list[str],
        mismatched_citation_refs: list[str],
    ) -> str:
        evidence_payload = [
            {
                "filename": chunk.filename,
                "page_number": chunk.page_number,
                "chunk_index": chunk.chunk_index,
                "score": chunk.score,
                "text": chunk.text,
            }
            for chunk in rag_result.retrieved_chunks
        ]
        payload = {
            "original_question": rag_result.original_question,
            "executed_query": rag_result.executed_query,
            "used_fallback": rag_result.used_fallback,
            "top_score": rag_result.top_score,
            "deterministic_citation_check": {
                "valid_citation_refs": valid_citation_refs,
                "mismatched_citation_refs": mismatched_citation_refs,
            },
            "answer": rag_result.answer,
            "retrieved_chunks": evidence_payload,
        }
        return json.dumps(payload, ensure_ascii=False)

    def _parse_and_validate_llm_output(self, raw_text: str) -> dict[str, Any]:
        parsed = json.loads(_strip_json_fences(raw_text))
        if not isinstance(parsed, dict):
            raise ValueError("Parsed evaluation JSON is not an object.")

        rewrite_drift_detected = _require_bool(parsed, "rewrite_drift_detected")
        answer_relevance_score = _require_score(parsed, "answer_relevance_score")
        answer_relevant = _require_bool(parsed, "answer_relevant")
        evidence_relevance_score = _require_score(parsed, "evidence_relevance_score")
        evidence_relevant = _require_bool(parsed, "evidence_relevant")
        groundedness_score = _require_score(parsed, "groundedness_score")
        unsupported_claims = _require_str_list(parsed, "unsupported_claims")
        partially_supported_claims = _require_str_list(parsed, "partially_supported_claims")
        citations_support_claims = _require_bool(parsed, "citations_support_claims")
        contains_factual_claims = _require_bool(parsed, "contains_factual_claims")
        unsupported_citation_claims = _require_str_list(parsed, "unsupported_citation_claims")

        sufficiency_raw = parsed.get("retrieval_sufficiency")
        if not isinstance(sufficiency_raw, str) or sufficiency_raw.strip() not in _VALID_SUFFICIENCY:
            raise ValueError("Field 'retrieval_sufficiency' has an invalid value.")
        retrieval_sufficiency = sufficiency_raw.strip()

        contradictions_found = _require_bool(parsed, "contradictions_found")
        completeness_score = _require_score(parsed, "completeness_score")
        missing_aspects = _require_str_list(parsed, "missing_aspects")
        fallback_correct = _require_bool(parsed, "fallback_correct")
        should_abstain = _require_bool(parsed, "should_abstain")
        needs_retry = _require_bool(parsed, "needs_retry")

        suggested_raw = parsed.get("suggested_query")
        if suggested_raw is not None and not isinstance(suggested_raw, str):
            raise ValueError("Field 'suggested_query' must be a string or null.")
        suggested_query = suggested_raw.strip() if isinstance(suggested_raw, str) and suggested_raw.strip() else None

        reason_raw = parsed.get("reason")
        if not isinstance(reason_raw, str) or not reason_raw.strip():
            raise ValueError("Missing or empty 'reason' field.")
        reason = reason_raw.strip()

        # Consistency checks to detect contradictory LLM evaluation payloads
        if "is_satisfactory" in parsed:
            llm_sat = parsed["is_satisfactory"]
            if not isinstance(llm_sat, bool):
                raise ValueError("Optional field 'is_satisfactory' must be a boolean.")
            if llm_sat and (
                unsupported_claims
                or groundedness_score < 4
                or contradictions_found
                or rewrite_drift_detected
                or not citations_support_claims
            ):
                raise ValueError("Inconsistent LLM evaluation: is_satisfactory=True contradicts defect flags.")

        if citations_support_claims and unsupported_citation_claims:
            raise ValueError("Inconsistent LLM evaluation: citations_support_claims=True with unsupported_citation_claims.")

        if retrieval_sufficiency == "contradictory" and not contradictions_found:
            raise ValueError("Inconsistent LLM evaluation: contradictory retrieval_sufficiency requires contradictions_found=True.")

        if should_abstain and needs_retry:
            raise ValueError("Inconsistent LLM evaluation: should_abstain and needs_retry cannot both be True.")

        if (answer_relevant and answer_relevance_score <= 2) or (not answer_relevant and answer_relevance_score >= 4):
            raise ValueError("Inconsistent LLM evaluation: answer_relevant contradicts answer_relevance_score.")

        if (evidence_relevant and evidence_relevance_score <= 2) or (not evidence_relevant and evidence_relevance_score >= 4):
            raise ValueError("Inconsistent LLM evaluation: evidence_relevant contradicts evidence_relevance_score.")

        return {
            "rewrite_drift_detected": rewrite_drift_detected,
            "answer_relevance_score": answer_relevance_score,
            "answer_relevant": answer_relevant,
            "evidence_relevance_score": evidence_relevance_score,
            "evidence_relevant": evidence_relevant,
            "groundedness_score": groundedness_score,
            "unsupported_claims": unsupported_claims,
            "partially_supported_claims": partially_supported_claims,
            "citations_support_claims": citations_support_claims,
            "contains_factual_claims": contains_factual_claims,
            "unsupported_citation_claims": unsupported_citation_claims,
            "retrieval_sufficiency": retrieval_sufficiency,
            "contradictions_found": contradictions_found,
            "completeness_score": completeness_score,
            "missing_aspects": missing_aspects,
            "fallback_correct": fallback_correct,
            "should_abstain": should_abstain,
            "needs_retry": needs_retry,
            "suggested_query": suggested_query,
            "reason": reason,
        }

    def evaluate(self, rag_result: FullRAGToolResult) -> AnswerEvaluatorResult:
        """Evaluate FullRAGToolResult using deterministic pre-checks and structured Gemini evaluation."""
        t0 = time.perf_counter()

        # Pre-check A: Tool Execution Error (0 Gemini calls)
        if not rag_result.success:
            err_detail = self._sanitize_error(rag_result.error_message or rag_result.error_type or "FullRAGTool failed.")
            return AnswerEvaluatorResult(
                overall_status="error",
                is_satisfactory=False,
                should_abstain=True,
                needs_retry=False,
                suggested_query=None,
                reason=f"Tool execution failed ({err_detail}); abstaining.",
                retrieval_sufficiency="empty" if not rag_result.retrieved_chunks else "insufficient",
                fallback_correct=False,
                used_llm=False,
                uncertainty=False,
                evaluation_error=None,
                model=None,
                latency_ms=round((time.perf_counter() - t0) * 1000.0, 2),
            )

        # Pre-check B: Empty Evidence Immediate Abstention (0 Gemini calls)
        if not rag_result.retrieved_chunks:
            fallback_ok = bool(rag_result.used_fallback)
            reason = (
                "No supporting evidence was retrieved; system abstained with fallback response."
                if fallback_ok
                else "No supporting evidence was retrieved, yet a non-fallback answer was produced; abstaining."
            )
            return AnswerEvaluatorResult(
                overall_status="abstain",
                is_satisfactory=False,
                should_abstain=True,
                needs_retry=False,
                suggested_query=None,
                reason=reason,
                retrieval_sufficiency="empty",
                fallback_correct=fallback_ok,
                used_llm=False,
                uncertainty=False,
                evaluation_error=None,
                model=None,
                latency_ms=round((time.perf_counter() - t0) * 1000.0, 2),
            )

        # Pre-check C: Deterministic Inline Citation Reference Validation
        valid_citation_refs, mismatched_citation_refs = _validate_inline_citations(
            rag_result.answer,
            rag_result.retrieved_chunks,
        )

        # Stage 2: Structured Gemini Evaluation
        client = self._get_client()
        if client is None:
            logger.warning("AnswerEvaluator skipped LLM evaluation (GEMINI_API_KEY not configured); failing safely.")
            return self._fail_safe_error(
                start_time=t0,
                used_llm=False,
                error_message="GEMINI_API_KEY not configured; fail-safe abstention applied.",
                mismatched_citation_refs=mismatched_citation_refs,
            )

        config = types.GenerateContentConfig(
            system_instruction=_EVALUATOR_SYSTEM_INSTRUCTION,
            temperature=0.0,
            response_mime_type="application/json",
        )
        prompt = self._build_prompt(rag_result, valid_citation_refs, mismatched_citation_refs)

        raw_text = ""
        for attempt in range(self.max_retries + 1):
            try:
                response = client.models.generate_content(
                    model=self.model,
                    contents=prompt,
                    config=config,
                )
                raw_text = (getattr(response, "text", None) or "").strip()
                if not raw_text:
                    raise ValueError("Empty response from Gemini AnswerEvaluator.")
                break
            except Exception as exc:
                safe_msg = self._sanitize_error(exc)
                if not _is_transient_error(exc) or attempt >= self.max_retries:
                    logger.warning("AnswerEvaluator LLM failed safely (%s); abstaining.", safe_msg)
                    return self._fail_safe_error(
                        start_time=t0,
                        used_llm=True,
                        error_message=safe_msg,
                        mismatched_citation_refs=mismatched_citation_refs,
                    )
                delay = self.base_retry_delay_sec * (2**attempt)
                logger.warning(
                    "Transient AnswerEvaluator error (attempt %d/%d); retrying in %.2fs: %s",
                    attempt + 1,
                    self.max_retries + 1,
                    delay,
                    safe_msg,
                )
                self._sleep(delay)

        try:
            validated = self._parse_and_validate_llm_output(raw_text)
        except Exception as exc:
            safe_msg = self._sanitize_error(exc)
            logger.warning("AnswerEvaluator output validation failed safely (%s); abstaining.", safe_msg)
            return self._fail_safe_error(
                start_time=t0,
                used_llm=True,
                error_message=safe_msg,
                mismatched_citation_refs=mismatched_citation_refs,
            )

        # Dual-layer citation support: deterministic ref match + LLM semantic claim support
        has_valid_citation = len(valid_citation_refs) > 0
        citation_support_valid = (
            len(mismatched_citation_refs) == 0
            and validated["citations_support_claims"]
            and (
                rag_result.used_fallback
                or not validated["contains_factual_claims"]
                or has_valid_citation
            )
        )

        # Initial Engineering Acceptance Rules
        is_satisfactory = (
            rag_result.success is True
            and not rag_result.used_fallback
            and not validated["rewrite_drift_detected"]
            and validated["groundedness_score"] >= 4
            and len(validated["unsupported_claims"]) == 0
            and validated["answer_relevance_score"] >= 4
            and validated["answer_relevant"] is True
            and validated["evidence_relevance_score"] >= 3
            and validated["evidence_relevant"] is True
            and citation_support_valid is True
            and validated["retrieval_sufficiency"] in {"sufficient", "partial"}
            and not validated["contradictions_found"]
            and validated["completeness_score"] >= 3
        )

        reason = validated["reason"]
        if mismatched_citation_refs and citation_support_valid is False:
            reason = f"{reason} (Mismatched citations: {', '.join(mismatched_citation_refs)})"

        # Conservative outcome resolution
        if validated["contradictions_found"] or validated["retrieval_sufficiency"] == "contradictory":
            overall_status: EvaluatorOverallStatus = "abstain"
            is_satisfactory = False
            should_abstain = True
            needs_retry = False
            suggested_query = None
        elif is_satisfactory:
            overall_status = "satisfactory"
            should_abstain = False
            needs_retry = False
            suggested_query = None
        elif validated["should_abstain"]:
            overall_status = "abstain"
            should_abstain = True
            needs_retry = False
            suggested_query = None
        elif validated["needs_retry"] and validated["suggested_query"]:
            overall_status = "retry"
            should_abstain = False
            needs_retry = True
            suggested_query = validated["suggested_query"]
        else:
            overall_status = "abstain"
            should_abstain = True
            needs_retry = False
            suggested_query = None

        return AnswerEvaluatorResult(
            overall_status=overall_status,
            is_satisfactory=is_satisfactory,
            should_abstain=should_abstain,
            needs_retry=needs_retry,
            suggested_query=suggested_query,
            reason=reason,
            rewrite_drift_detected=validated["rewrite_drift_detected"],
            answer_relevance_score=validated["answer_relevance_score"],
            answer_relevant=validated["answer_relevant"],
            evidence_relevance_score=validated["evidence_relevance_score"],
            evidence_relevant=validated["evidence_relevant"],
            groundedness_score=validated["groundedness_score"],
            unsupported_claims=validated["unsupported_claims"],
            partially_supported_claims=validated["partially_supported_claims"],
            citation_support_valid=citation_support_valid,
            contains_factual_claims=validated["contains_factual_claims"],
            mismatched_citation_refs=mismatched_citation_refs,
            unsupported_citation_claims=validated["unsupported_citation_claims"],
            retrieval_sufficiency=validated["retrieval_sufficiency"],
            contradictions_found=validated["contradictions_found"],
            completeness_score=validated["completeness_score"],
            missing_aspects=validated["missing_aspects"],
            fallback_correct=validated["fallback_correct"],
            used_llm=True,
            uncertainty=False,
            evaluation_error=None,
            model=self.model,
            latency_ms=round((time.perf_counter() - t0) * 1000.0, 2),
        )
