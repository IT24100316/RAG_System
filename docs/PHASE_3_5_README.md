# Phase 3.5 – LLM Temperature Tuning (`0.0`, `0.2`, `0.3`)

**Project:** Advanced Agentic Text-based RAG System  
**Phase Status:** Experimental Evaluation & Provisional Decision Complete *(Formal Blinded Human Review Scoring Not Completed; `phase3_step5_blind_key.json` Uninspected)*  
**Last Updated:** 2026-12-06

---

## 1. Phase 3.5 Overview

**Phase 3.5** evaluates whether the baseline `LLM_TEMPERATURE = 0.0` in [config.py](file:///d:/EDUCATION/SLIIT/project/RAG_System/backend/app/core/config.py#L51) is optimal for our academic RAG pipeline, or whether a slightly higher low-temperature setting (`0.2` or `0.3`) improves answer quality and faithfulness without introducing unsupported claims, citation instability, or out-of-scope (OOS) fallback errors.

- **Retained Upstream Retrieval Architecture:** `Dense Semantic Search (gemini-embedding-001, 768-d Cosine) → Top-5 Retrieval → Context Building (build_context) → LLM Answer Generation`.

---

## 2. Dataset & Experimental Setup

- **Source Collection:** `eval_chunking_a_300_50` (`140` chunks, `chunk_size = 300`, `chunk_overlap = 50`).
- **Dataset:** [phase3_eval_dataset.json](file:///d:/EDUCATION/SLIIT/project/RAG_System/evaluation/datasets/phase3_eval_dataset.json) (`split == "tuning"`, `34` questions `T01`–`T34`):
  - **Answerable (`24`):** `direct` (`6`), `keyword_identifier` (`7`), `paraphrased` (`5`), `multi_chunk` (`6`)
  - **Out-of-Scope (`10`):** `near_domain_oos` (`6`), `far_oos` (`4`)
- **Embedding Cache:** `evaluation/cache/embeddings.db` (`34` cache hits, **`0` Gemini embedding API calls**).
- **LLM Configuration:** `LLMService` with `gemini-3.5-flash-lite`, identical `SYSTEM_INSTRUCTION`, `build_rag_prompt()`, and `_validate_answer_and_build_citations()`.
- **Temperatures Tested:** **`0.0`**, **`0.2`**, and **`0.3`**.

---

## 3. Experimental Methodology & Variable Control

1. **Frozen `Dense Top-5` Contexts:** For each of the `34` Tuning queries, `Dense Top-5` chunks were retrieved **once** from Qdrant (`eval_chunking_a_300_50`) and formatted via `build_context()` into a single `frozen_context` string reused identically across `0.0`, `0.2`, and `0.3`. Thus, **temperature was the sole experimental variable**.
2. **Reproducible Execution Order (`random.Random(305)`):**
   - **Main Sweep (`102` calls):** Each query `T01`–`T34` executed `[0.0, 0.2, 0.3]` in a deterministic per-query shuffled order (`execution_order_seed = 305`).
   - **Consistency Sub-Experiment (`36` calls):** `6` stratified queries (`T01` `direct`, `T14` `paraphrased`, `T19` & `T20` `multi_chunk`, `T25` & `T26` `near_domain_oos`) were evaluated for `2` additional repeat rounds across all `3` temperatures (`3` total trials per query per temperature), iterating repeat round 1 across all `6` queries before repeat round 2 so repeats of the same temperature never ran back-to-back.
3. **API Usage & Execution Details:**
   - **Logical LLM generation calls:** **`138`** (`102` main + `36` consistency).
   - **`gemini_sdk_method_invocations`:** **`138`** (`0` failed invocations, `0` retries needed under `4.2s` rate-limit pacing). *(Counts `models.generate_content` SDK invocations; internal `google-genai` `BaseApiClient` HTTP retries are not directly observable.)*
   - **Answerable vs. OOS Separation:** All Answerable (`24`) and OOS (`10`) metrics were computed and reported strictly separately.

---

## 4. Evaluation Metrics & Results

All values below are taken directly from [phase3_step5_temperature.json](file:///d:/EDUCATION/SLIIT/project/RAG_System/evaluation/reports/phase3_step5_temperature.json) and [phase3_step5_temperature.csv](file:///d:/EDUCATION/SLIIT/project/RAG_System/evaluation/reports/phase3_step5_temperature.csv).

### Main Experiment Results (`34` Tuning Queries)

| Metric | `temp = 0.0` | `temp = 0.2` | `temp = 0.3` |
|---|---:|---:|---:|
| **Answerable Fallback Count (`24`)** | `0 / 24` | `0 / 24` | `0 / 24` |
| **Answerable Mean Token F1 (`24`)** | `0.3369` | `0.3402` | **`0.3407`** |
| **Answerable Mean Valid Citations (`24`)** | **`2.00`** | `1.88` | `1.88` |
| **Answerable Unverified Citations Removed (`24`)** | `10` | `9` | **`6`** |
| **Answerable Mean Latency (ms)** | `925.32` | `901.03` | `853.80` |
| **OOS Fallback Count (`10`)** | **`10 / 10`** | **`10 / 10`** | **`10 / 10`** |
| **OOS Unverified Citations Removed (`10`)** | `0` | `0` | `0` |
| **OOS Mean Latency (ms)** | `536.43` | `579.77` | `566.34` |

### Consistency Sub-Experiment Results (`6` Queries × `3` Trials per Temperature)

| Metric | `temp = 0.0` | `temp = 0.2` | `temp = 0.3` |
|---|---:|---:|---:|
| **All-3 Exact Match Rate** | `0.3333` | `0.3333` | `0.3333` |
| **Mean Pairwise Token F1** | **`0.9399`** | `0.9132` | `0.9308` |
| **Fallback Flip Queries** | `0` | `0` | `0` |
| **Mean Citation Count Variance** | **`0.0741`** | `0.2222` | `0.3704` |

---

## 5. Findings, Strengths/Weaknesses & Limitations

### What the Metrics Indicate
- **Temperature `0.0`:**
  - *Strengths:* Highest consistency (**`0.9399`** mean pairwise token F1), lowest citation count variance (**`0.0741`**), highest mean valid citations (**`2.00`** per answerable query), `0/24` false fallbacks, and `10/10` OOS fallbacks.
  - *Weaknesses:* Slightly more multi-page/combined inline citation tags stripped by `_validate_answer_and_build_citations` (`10` vs. `6` at `0.3`), and marginally lower token F1 (`0.3369` vs. `0.3407`).
- **Temperature `0.2`:**
  - *Strengths:* Slight token F1 increase (`0.3402`) and `10/10` OOS fallback.
  - *Weaknesses:* Lowest run-to-run consistency (`0.9132`), higher citation variance (`0.2222`), and lower valid citations (`1.88`) than `0.0`.
- **Temperature `0.3`:**
  - *Strengths:* Highest token F1 (`0.3407`) and fewest unverified citations removed (`6`), while maintaining `10/10` OOS fallback.
  - *Weaknesses:* Highest citation count variance (**`0.3704`**, `5×` higher than `0.0`), lower valid citations (`1.88`), and lower consistency (`0.9308`) than `0.0`.

### Limitations
- **Token F1 is a lexical overlap proxy only** and does not replace semantic human evaluation.
- **Formal Human Review Status:** [phase3_step5_human_review.csv](file:///d:/EDUCATION/SLIIT/project/RAG_System/evaluation/reports/phase3_step5_human_review.csv) was populated with all `34` blinded A/B/C rows (`13` `is_identical_control = True`), **but formal human-review scoring fields remain blank** and [phase3_step5_blind_key.json](file:///d:/EDUCATION/SLIIT/project/RAG_System/evaluation/reports/phase3_step5_blind_key.json) remains uninspected.

---

## 6. Provisional Temperature Decision

- **Provisional Recommended Setting:** **`LLM_TEMPERATURE = 0.0`**
- **Rationale:**
  1. `0.3` achieved the highest Token F1 (`0.3407` vs. `0.3369`), but the `+0.0038` difference is marginal.
  2. `0.0` achieved the highest mean valid citation count (`2.00` vs. `1.88`).
  3. `0.0` achieved the highest run-to-run consistency (`0.9399` mean pairwise token F1).
  4. `0.0` achieved the lowest citation count variance (`0.0741` vs. `0.2222` / `0.3704`).
  5. All three temperatures achieved identical `10/10` OOS fallback compliance and `0/24` answerable false fallbacks.

> **Decision Notice:** This provisional recommendation is based on automated metrics and qualitative answer inspection. Formal blinded human-review scoring in `phase3_step5_human_review.csv` has **not** been completed.

---

## 7. Generated Artifacts & Protected Files

- **Generated Phase 3.5 Artifacts:**
  - [phase3_step5_temperature.ipynb](file:///d:/EDUCATION/SLIIT/project/RAG_System/evaluation/notebooks/phase3_step5_temperature.ipynb)
  - [phase3_step5_temperature.json](file:///d:/EDUCATION/SLIIT/project/RAG_System/evaluation/reports/phase3_step5_temperature.json)
  - [phase3_step5_temperature.csv](file:///d:/EDUCATION/SLIIT/project/RAG_System/evaluation/reports/phase3_step5_temperature.csv)
  - [phase3_step5_human_review.csv](file:///d:/EDUCATION/SLIIT/project/RAG_System/evaluation/reports/phase3_step5_human_review.csv)
  - [phase3_step5_blind_key.json](file:///d:/EDUCATION/SLIIT/project/RAG_System/evaluation/reports/phase3_step5_blind_key.json) *(uninspected)*
  - [PHASE_3_5_README.md](file:///d:/EDUCATION/SLIIT/project/RAG_System/docs/PHASE_3_5_README.md)
- **Protected Files Untouched:** `evaluation/datasets/phase3_holdout_blind.json`, `evaluation/reports/phase3_step4_blind_key.json`, `evaluation/phase3_utils.py`, Phase 3.1–3.4 artifacts, `backend/app/core/config.py`, `backend/`, `frontend/`, and `backend/requirements.txt`.

---

## 8. Phase Completion Status & Next Phase

- **Phase 3.5 Status:** Experimental temperature sweep (`138` logical calls), consistency analysis, automated metrics, and provisional decision documentation are complete; formal blinded human review remains optional/unscored.
- **Next Planned Phase:** **Phase 3.6 – Final Blind Holdout Evaluation & Production Config Lock** (not yet started). Phase 3.6 will evaluate the locked retrieval and generation configuration (`Dense Top-5`, cosine threshold `0.60`, `LLM_TEMPERATURE = 0.0`) **exactly once** on the `16` locked Blind Holdout questions in `phase3_holdout_blind.json` before finalizing production settings in `backend/app/core/config.py`.
