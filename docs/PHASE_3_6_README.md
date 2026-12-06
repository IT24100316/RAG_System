# Phase 3.6 – Final Blind Holdout Evaluation & Production Config Lock

**Project:** Advanced Agentic Text-based RAG System  
**Phase Status:** Completed (Final Step of Phase 3 – Production Configuration Locked)  
**Last Updated:** 2026-12-06

---

## 1. Phase Objective & Methodology

**Phase 3.6** performs a **single, one-time unbiased evaluation** of the locked Phase 3 candidate RAG pipeline on the `16`-question Blind Holdout dataset ([phase3_holdout_blind.json](file:///d:/EDUCATION/SLIIT/project/RAG_System/evaluation/datasets/phase3_holdout_blind.json)), verifies all pre-registered acceptance criteria, and locks the validated retrieval and generation parameters into production configuration ([config.py](file:///d:/EDUCATION/SLIIT/project/RAG_System/backend/app/core/config.py)).

> **Blind Holdout Consumption Notice:** `evaluation/datasets/phase3_holdout_blind.json` has now been **consumed as a final evaluation dataset** (`partial: false`, one-shot guard active in [phase3_step6_holdout.ipynb](file:///d:/EDUCATION/SLIIT/project/RAG_System/evaluation/notebooks/phase3_step6_holdout.ipynb)). It must **never** be reused for tuning or as an unbiased test again.

---

## 2. Locked Candidate Configuration

- **Retrieval Method:** Dense Semantic Search (`gemini-embedding-001`, `768`-d L2-normalized, `Cosine`)
- **`RAG_TOP_K`:** `5`
- **`RAG_SCORE_THRESHOLD`:** `0.60` *(applied at retrieval time before `build_context()`, matching `QdrantVectorStoreService.search_similar_chunks`)*
- **`LLM_TEMPERATURE`:** `0.0`
- **LLM Model & Prompting:** `gemini-3.5-flash-lite`, `SYSTEM_INSTRUCTION`, `build_context()`, `_validate_answer_and_build_citations()`
- **Reranking / Hybrid:** Not integrated (rejected in Phase 3.3 and Phase 3.4).

---

## 3. Blind Holdout Dataset Distribution (`16` Questions)

Validated structurally via `validate_blind_holdout()` against `eval_chunking_a_300_50` (`140` chunks) before evaluation:

| Category | Answerable | Count |
|---|---|---:|
| `direct` | Yes | 3 |
| `keyword_identifier` | Yes | 3 |
| `paraphrased` | Yes | 3 |
| `multi_chunk` | Yes | 3 |
| `near_domain_oos` | No | 2 |
| `far_oos` | No | 2 |
| **Total** | **12 Answerable / 4 OOS** | **16** |

---

## 4. Holdout Evaluation Results

All values below are taken directly from [phase3_step6_holdout.json](file:///d:/EDUCATION/SLIIT/project/RAG_System/evaluation/reports/phase3_step6_holdout.json) and [phase3_step6_holdout.csv](file:///d:/EDUCATION/SLIIT/project/RAG_System/evaluation/reports/phase3_step6_holdout.csv).

### Answerable Retrieval & Answer-Generation Metrics (`12` Questions)
- **Retrieval (`Dense Top-5`, `cos >= 0.60`):**
  - `MRR`: **`0.9444`**
  - `Precision@5`: **`0.4000`**
  - `Recall@5`: **`0.9306`**
  - `Hit@5`: **`1.0000`** (`false_rejected_count = 0`)
  - `nDCG@5`: **`0.8956`**
  - `mean_surviving_chunks`: **`5.0`** (`max_dense_score` range `0.6677`–`0.7744`)
- **Answer Generation:**
  - `llm_fallback_count`: **`0 / 12`**
  - `mean_token_f1`: **`0.4164`** (range `0.3509`–`0.5800`)

### OOS Rejection & Fallback Results (`4` Questions)
- **`retrieval_oos_rejection_rate` (`cos >= 0.60`):** **`1.0000` (`4 / 4`)**
  - `BH13` (`near_domain_oos`): `0.5486` → `0` chunks
  - `BH14` (`near_domain_oos`): `0.5290` → `0` chunks
  - `BH15` (`far_oos`): `0.4998` → `0` chunks
  - `BH16` (`far_oos`): `0.4558` → `0` chunks
- **`end_to_end_oos_fallback_rate`:** **`1.0000` (`4 / 4`)** (`FALLBACK_ANSWER` returned at retrieval gate with `0` LLM calls).

### Citation & Groundedness Observations
- **Answerable (`12`):** `mean_valid_citations = 1.33`, `total_unverified_cits_removed = 3` (`BH07`: `1`, `BH10`: `2` — all `3` were multi-page combined brackets stripped by `_validate_answer_and_build_citations`).
- **OOS (`4`):** `0` unverified citations removed.

### API Usage & Latency
- **`embedding_api_calls`:** **`16`** (`embedding_cache_hits = 0`)
- **`logical_llm_generation_calls`:** **`12`** (`gemini_sdk_method_invocations = 12`, `failed_sdk_method_invocations = 0`)
- **Mean Qdrant Retrieval Latency (`16` queries):** `2049.56 ms`
- **Mean LLM Generation Latency (`12` LLM calls):** `773.95 ms` (`max = 1296.55 ms`)

---

## 5. Acceptance Criteria & PASS/FAIL Summary

| Criterion | Target | Holdout Measured | Result |
|---|---|---|---|
| Answerable `Hit@5` | `>= 0.9167` (`<= 1` false rej) | **`1.0000`** (`0` false rej) | **PASS** |
| Answerable `Recall@5` | `>= 0.80` | **`0.9306`** | **PASS** |
| Answerable `MRR` | `>= 0.85` | **`0.9444`** | **PASS** |
| End-to-End OOS Fallback | `1.00` (`4/4`, `0` unsupported) | **`1.0000`** (`4/4`, `0` LLM calls) | **PASS** |
| Citation Reporting | Separate review; `0` OOS citations | `1.33` valid/ans, `3` multi-page stripped; `0` OOS | **PASS** |

---

## 6. Limitations
- **Small Holdout Sample Size:** `16` questions (`12` Answerable, `4` OOS) on a `140`-chunk 2-PDF corpus provides final sanity validation rather than large-scale statistical power.
- **No Formal Human Answer Scoring on Holdout:** Answer quality on Holdout was assessed via `used_fallback`, `token_f1`, and citation validation rather than formal human rubric grading.

---

## 7. Production Configuration Lock & Unit Tests

- **Updated [config.py](file:///d:/EDUCATION/SLIIT/project/RAG_System/backend/app/core/config.py#L51-L60) and [.env.example](file:///d:/EDUCATION/SLIIT/project/RAG_System/backend/.env.example#L35-L44):**
  - `RAG_TOP_K = 5`
  - `RAG_SCORE_THRESHOLD = 0.60`
  - `LLM_TEMPERATURE = 0.0`
- **Backend Unit Tests (`backend\.venv\Scripts\python.exe -m pytest backend\tests\unit -v`):**
  - **`124 passed, 0 failed, 0 skipped`** (`6` deprecation warnings in `6.46s`).

---

## 8. Generated Artifacts & Final Phase 3 Status

- **Phase 3.6 Artifacts:**
  - [phase3_step6_holdout.ipynb](file:///d:/EDUCATION/SLIIT/project/RAG_System/evaluation/notebooks/phase3_step6_holdout.ipynb)
  - [phase3_step6_holdout.json](file:///d:/EDUCATION/SLIIT/project/RAG_System/evaluation/reports/phase3_step6_holdout.json)
  - [phase3_step6_holdout.csv](file:///d:/EDUCATION/SLIIT/project/RAG_System/evaluation/reports/phase3_step6_holdout.csv)
  - [PHASE_3_6_README.md](file:///d:/EDUCATION/SLIIT/project/RAG_System/docs/PHASE_3_6_README.md)
- **Final Phase 3 Status:** **Complete.** Dense Semantic Search (`Top-K = 5`, `RAG_SCORE_THRESHOLD = 0.60`, `LLM_TEMPERATURE = 0.0`) is validated on the Blind Holdout and locked into production configuration, with all Phase 3.1–3.5 artifacts and blind keys preserved untouched.
