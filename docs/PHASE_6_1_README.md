# Phase 6.1 — Agentic RAG & Multi-Turn Evaluation

## 1. Objective

Implement a lightweight, reproducible evaluation framework for:

1. **Single-turn Agentic RAG** (`POST /api/agent/query`)
2. **Multi-turn conversational RAG** (`POST /api/conversations`, `POST /api/conversations/:conversationId/messages`, `GET /api/conversations/:conversationId`)
3. **Agentic workflow behavior** (attempts, retries, unnecessary retries, workflow success)
4. **Groundedness & citation quality** (sentence grounding ratio, citation validity rate)
5. **Out-of-scope (OOS) question handling** (abstention rate)
6. **Conversation context & rolling summary evaluation** (coreference resolution, previous-turn reference, missing-context abstention, >6-turn summary state)

---

## 2. Files Created

| File | Purpose |
| --- | --- |
| `evaluation/agentic_eval.py` | Reusable evaluation helpers, safety guards, live evaluation runner, and JSON/CSV report exporter |
| `evaluation/datasets/phase6_multiturn_eval.json` | Controlled 4-scenario (14-turn) multi-turn conversational evaluation dataset grounded in `AI__ML_lecture_3.pdf` |
| `backend/python-ai/tests/unit/test_phase6_agentic_eval.py` | Unit tests for dataset safety, metric computation, single-turn/multi-turn evaluators, and report export |
| `evaluation/reports/phase6_1_single_turn_eval.json` | Single-turn Agentic RAG live evaluation report (JSON) |
| `evaluation/reports/phase6_1_single_turn_eval.csv` | Single-turn Agentic RAG live evaluation report (CSV) |
| `evaluation/reports/phase6_1_multiturn_eval.json` | Multi-turn conversational Agentic RAG live evaluation report (JSON) |
| `evaluation/reports/phase6_1_multiturn_eval.csv` | Multi-turn conversational Agentic RAG live evaluation report (CSV) |

---

## 3. Architecture & Reuse

`evaluation/agentic_eval.py` extends the existing Phase 3 evaluation infrastructure without duplicating metric logic:

- Reuses `normalize_text()`, `tokenize_content()`, `validate_citations()`, and `compute_sentence_grounding()` from `evaluation/answer_evaluator.py`.
- Reuses `evaluation/datasets/phase3_eval_dataset.json` via balanced sampling (answerable + OOS slices) for single-turn Agentic RAG evaluation.
- Enforces safety guards:
  - `assert_safe_dataset_path()` blocks access to `phase3_holdout_blind.json`.
  - `assert_local_api_base_url()` restricts live runs to local/loopback development endpoints (`localhost` / `127.0.0.1`).
- Registers a disposable test user (`phase61-eval-*@example.local`) against the local Node API Gateway and deletes created conversations on completion.

---

## 4. Metrics

### Single-Turn Agentic RAG
- **Workflow Success Rate:** Fraction of cases where answerable queries returned `status == "answered"` (or OOS queries returned `status == "abstained"`).
- **Answerable Correct Rate:** Fraction of answerable cases answered with `token_f1 >= 0.20` and non-empty answer.
- **Mean Token F1:** Token-level F1 against ground-truth reference answers.
- **Mean Answer Relevancy:** Token overlap between question keywords and generated answer.
- **Mean Sentence Grounding Ratio:** Reused from `evaluation/answer_evaluator.py`.
- **Mean Citation Validity Rate:** Reused from `evaluation/answer_evaluator.py`.
- **OOS Abstention Rate:** Fraction of unanswerable cases where the agent abstained.
- **Retry Rate / Unnecessary Retry Rate:** Fraction of cases with `attempts_used > 1`, and cases where retries occurred despite no improvement or unnecessary re-execution.

### Multi-Turn Conversational RAG
- **Turn Pass Rate:** Per-turn pass based on expected `answerable` status, keyword recall (`>= 0.5`), abstention check, and coreference resolution where required.
- **Coreference Resolution Rate:** Checks whether `final_query` resolved pronouns/references to expected target terms.
- **Rolling Summary Check:** Inspects `GET /api/conversations/:id` after >6 completed turns for `summary` and `summary_updated_through_message_id` when `requires_rolling_summary` is true.

---

## 5. Execution Commands

### Unit Tests (`backend/python-ai`)
```powershell
cd backend\python-ai
$env:DEBUG="false"
.\.venv\Scripts\python.exe -m pytest tests\unit
```

### Controlled Live Evaluation (against local Node API, Python AI, Qdrant, and dev PostgreSQL)
```powershell
$env:HTTP_PROXY=""; $env:HTTPS_PROXY=""; $env:http_proxy=""; $env:https_proxy=""
.\backend\python-ai\.venv\Scripts\python.exe -m evaluation.agentic_eval --api-base-url http://127.0.0.1:8000 --mode all --single-turn-limit 12 --output-prefix phase6_1
```

---

## 6. Verification Results

### Unit Tests
- `pytest tests\unit`: **234 passed, 6 warnings in 14.46s** (includes all 4 new tests in `tests/unit/test_phase6_agentic_eval.py`).

### Live Evaluation (`phase6_1` — 26 total API calls)

#### Single-Turn Agentic RAG (`evaluation/reports/phase6_1_single_turn_eval.json`)
- **Total cases:** 12 (8 answerable, 4 OOS)
- **Workflow success rate:** `0.75` (9/12)
- **Answerable correct rate:** `0.625` (5/8)
- **Mean Token F1:** `0.2555`
- **Mean Answer Relevancy:** `0.4663`
- **Mean Sentence Grounding Ratio:** `0.55`
- **Mean Citation Validity Rate:** `0.88`
- **OOS Abstention Rate:** `1.0` (4/4)
- **Retry Rate:** `0.0` (0/12)
- **Unnecessary Retry Rate:** `0.0` (0/12)
- **Total Agent Attempts:** `12`
- **Mean Latency:** `7178.38 ms`

#### Multi-Turn Conversational RAG (`evaluation/reports/phase6_1_multiturn_eval.json`)
- **Scenarios:** 4 total, **1 passed** (`MT03` passed)
- **Turns:** 14 total, **11 passed**
- **Coreference Resolution:** **7/7 resolved** (`100%`)
- Scenario breakdown:
  - `MT01` (`coreference_resolution`): 1/2 turns passed (`T1` passed; `T2` `"Why was it important?"` resolved coreference to `"Why was XCON important for DEC?"` and abstained)
  - `MT02` (`missing_context_abstention`): 1/2 turns passed (`T1` passed; `T2` `"Why was it difficult to maintain?"` resolved coreference to `"Why was XCON difficult to maintain?"` and answered with general Expert System limitations from Lecture 3 instead of abstaining)
  - `MT03` (`previous_turn_reference`): 2/2 turns passed
  - `MT04` (`rolling_summary`): 7/8 turns passed (`T2` abstained; `summary_present: false`, `watermark_present: false` on immediate `GET /api/conversations/:id`)

---

## 7. Known Limitations Observed

1. **Development Qdrant Index Scope:** Only `AI__ML_lecture_3.pdf` is indexed in the development `document_chunks` collection (`documents: 1`). `AI___ML_lecture_4.pdf` is not indexed in development, causing Lecture 4 items in the 12-item Phase 3 sample (`T05`, `T06`)—as well as `T07`—to abstain.
2. **Strict Grounding on Implicit Follow-ups (`MT01` T2):** Coreference resolved `"it"` to `"XCON"`, but the model abstained because Lecture 3 states what XCON did/saved rather than explicitly phrasing why it was important.
3. **General-to-Specific Fallback (`MT02` T2):** When asked why XCON was difficult to maintain, the model cited general Expert System maintenance limitations from Lecture 3 rather than abstaining on XCON-specific details.
4. **Rolling Summary Visibility in `GET /api/conversations/:id` (`MT04`):** `summary_present` and `watermark_present` were `false` immediately after turn 8 because summary generation runs asynchronously after response return and/or `GET /api/conversations/:id` does not expose internal summary fields.

---

## 8. Safety & Locked Configuration Confirmation

- `evaluation/datasets/phase3_holdout_blind.json` was **never** accessed, read, or executed.
- Phase 3 locked configuration (`RAG_TOP_K`, `RAG_SCORE_THRESHOLD`, `LLM_TEMPERATURE`, `gemini-embedding-001`, `768` dimensions, `300/50` chunking) and existing Phase 3 reports were **not** modified.
- Disposable evaluation conversations and the disposable `phase61-eval-*` test user were cleaned up, returning the development database to `users: 9`, `documents: 1`, `conversations: 0`, `messages: 0`.
