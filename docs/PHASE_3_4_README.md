# Phase 3.4 – Reranking Evaluation (`ms-marco-TinyBERT-L-2-v2`)

**Project:** Advanced Agentic Text-based RAG System  
**Phase Status:** Experimental Evaluation & Production Decision Complete *(Blinded Human Review Scoring Not Completed; Reranker Rejected for Production)*  
**Last Updated:** 2026-12-06

---

## 1. Phase 3.4 Overview

**Phase 3.4** evaluates whether adding a lightweight local CPU cross-encoder reranker (**FlashRank** `ms-marco-TinyBERT-L-2-v2` on **ONNX Runtime**) improves retrieval ranking and final LLM-generated answer quality over the retained Phase 3.2/3.3 Dense Search baseline (`gemini-embedding-001`, `768`-d Cosine, `Top-K = 5`) on the `34`-query Tuning dataset (`T01`–`T34`).

- **Why reranking was considered:**
  - In Phase 3.1–3.3, Dense-only retrieval achieved `Hit@5 = 1.0000`, `Recall@5 = 0.8819`, and `MRR = 0.9167` (`multi_chunk MRR = 0.7500`), while `Recall@10` reached `0.9653`.
  - Phase 3.4 tested whether cross-encoder rescoring could promote relevant chunks from ranks `6–20` into the Top-5, improve ordering (`MRR`, `nDCG@5`) inside Top-5, and improve final LLM answers—without exceeding our CPU/RAM budget (targeting Render Free deployment constraints).

---

## 2. Reranker Setup & Smoke Test

- **Selected Stack (installed in `backend/.venv` only; `backend/requirements.txt` left unchanged):**
  - `FlashRank==0.2.10`
  - `onnxruntime==1.32.0` (`cp312-cp312-win_amd64`, `CPUExecutionProvider`)
  - `numpy==2.5.5` (unchanged, `pip check`: `No broken requirements found.`)
- **Selected Model:** `ms-marco-TinyBERT-L-2-v2`
  - **Local cache location (outside tracked repo):** `C:\Users\micro\.cache\flashrank\ms-marco-TinyBERT-L-2-v2`
  - **Download / extracted size:** `3.26 MiB` `.zip` download, `4.725 MB` extracted on disk.
- **CPU Smoke Test Results (Step 2B standalone run, 3 sample query–passage pairs):**
  - **Initialization (including download/extract):** `1330.8 ms`; process RSS increased from `63.3 MB` to `85.7 MB` (`+22.4 MB`). *(Measured in the standalone smoke-test process, separate from the Step 3B evaluation notebook run.)*
  - **Inference (`CPUExecutionProvider`):** `7.58 ms` total, ranking the relevant passage first (`0.9986`) ahead of partial (`1.06e-05`) and irrelevant (`9.77e-06`) passages.

---

## 3. Retrieval Reranking Evaluation (`34` Tuning Queries)

Evaluated in [phase3_step4_reranking.ipynb](file:///d:/EDUCATION/SLIIT/project/RAG_System/evaluation/notebooks/phase3_step4_reranking.ipynb) on `eval_chunking_a_300_50` (`140` chunks) using `34` cached query embeddings (`0` Gemini API calls). Answerable metrics are computed strictly on the `24` answerable queries (`direct=6`, `keyword_identifier=7`, `paraphrased=5`, `multi_chunk=6`).

### Same-Candidate-Pool Comparison (`Final K = 5`)

From [phase3_step4_reranking.csv](file:///d:/EDUCATION/SLIIT/project/RAG_System/evaluation/reports/phase3_step4_reranking.csv) and [phase3_step4_reranking.json](file:///d:/EDUCATION/SLIIT/project/RAG_System/evaluation/reports/phase3_step4_reranking.json):

| Candidate Pool | Method | Candidate Recall@K | Precision@5 | Recall@5 | MRR | Hit@5 | nDCG@5 | Rerank Mean (ms) | Total Mean (ms) |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|
| **Top-5** | `without_rerank` *(baseline)* | 0.8819 | **0.3833** | **0.8819** | 0.9167 | 1.0000 | 0.8671 | 0.00 | 2055.43 |
| **Top-5** | `tinybert_rerank` | 0.8819 | **0.3833** | **0.8819** | **0.9722** | 1.0000 | **0.8778** | 8.86 | 2064.29 |
| **Top-10** | `without_rerank` | 0.9653 | **0.3833** | **0.8819** | 0.9167 | 1.0000 | 0.8671 | 0.00 | 2051.96 |
| **Top-10** | `tinybert_rerank` | 0.9653 | 0.3417 | 0.8125 | **0.9722** | 1.0000 | 0.8429 | 10.55 | 2062.51 |
| **Top-20** | `without_rerank` | 0.9653 | **0.3833** | **0.8819** | 0.9167 | 1.0000 | 0.8671 | 0.00 | 2056.00 |
| **Top-20** | `tinybert_rerank` | 0.9653 | 0.3417 | 0.8125 | **0.9722** | 1.0000 | 0.8429 | 20.59 | 2076.59 |

### Why Top-5 Reranking Outperformed Larger Pools (`Top-10`, `Top-20`)
- On `Top-5`, TinyBERT can only **reorder** the existing 5 chunks—so `Recall@5` (`0.8819`) and `Precision@5` (`0.3833`) cannot drop, while `MRR` improved (`0.9167 → 0.9722`, driven by `multi_chunk` `0.7500 → 0.8889` and `paraphrased` `0.9000 → 1.0000`) and `nDCG@5` rose (`0.8671 → 0.8778`).
- On `Top-10` and `Top-20`, TinyBERT promoted single-chunk candidates from ranks `6–10` ahead of secondary `multi_chunk` evidence, dropping `multi_chunk` `Recall@5` (`1.0000 → 0.7222`), `multi_chunk` `Precision@5` (`0.6333 → 0.4667`), overall `Recall@5` (`0.8819 → 0.8125`), and overall `nDCG@5` (`0.8671 → 0.8429`).

### Separate OOS Score Distributions & Cosine `>= 0.60` Pre-Gate Diagnostic (`10` OOS Queries)
- **Uncalibrated TinyBERT Top-1 Score Ranges (Top-5 pool):** `answerable` (`0.1583`–`0.9999`, median `0.9967`), `near_domain_oos` (`0.0000`–`0.0444`, median `0.0001`), `far_oos` (`0.0000`–`0.0000`). *(Observed on 34 Tuning queries only; not a universal threshold.)*
- **Cosine `>= 0.60` Pre-Gate Diagnostic (applied before reranking):** Preserved `0.9000` OOS rejection (`near_domain_oos = 0.8333`, `far_oos = 1.0000`) and `0` answerable false rejections across all pools, with `Top-5` reranking matching the unthresholded `MRR = 0.9722` and `nDCG@5 = 0.8778`.

---

## 4. Final LLM Answer Quality Evaluation

Evaluated in [phase3_step4_answer_eval.ipynb](file:///d:/EDUCATION/SLIIT/project/RAG_System/evaluation/notebooks/phase3_step4_answer_eval.ipynb) comparing:
- **Pipeline A (Baseline):** `Dense Top-5 → build_context() → LLMService (gemini-3.5-flash-lite, temperature=0.0)`
- **Pipeline B (Experimental):** `Dense Top-5 → TinyBERT Rerank → build_context() → LLMService (gemini-3.5-flash-lite, temperature=0.0)`

### Context Deduplication & Generation Process
- **Dataset:** All `34` Tuning queries (`24` Answerable, `10` OOS); `0` Gemini embedding API calls.
- **Exact-Context Deduplication:** Byte-for-byte comparison showed **`4 / 34`** queries (`T02`, `T06`, `T10`, `T17`) had identical formatted contexts and **`30 / 34`** differed in chunk order (`20` Answerable, `10` OOS).
- **API Usage:** `64` logical LLM generation calls (`4` reused + `60` independent). After hitting the Free Tier `15` RPM limit at `T11` (`4` failed `429` attempts), incremental checkpointing preserved `T01`–`T10`, and the paced resume (`4.2s` delay) completed `T11`–`T34` (`47` logical calls, `47` `gemini_sdk_method_invocations`, `0` failures).
- **Mean LLM Generation Latency (excluding `4.2s` pacing):** `684.01 ms` (`median = 627.65 ms`, `max = 1332.83 ms`).

### Automated Secondary Results & Human Review Status
From [phase3_step4_answer_eval.json](file:///d:/EDUCATION/SLIIT/project/RAG_System/evaluation/reports/phase3_step4_answer_eval.json):
- **Answerable (`24` queries):**
  - Fallback count: `0 / 24` (`dense_only`) vs. `0 / 24` (`tinybert_rerank`)
  - Mean token F1 vs. `expected_answer`: `0.3397` (`dense_only`) vs. `0.3407` (`tinybert_rerank`)
  - Unverified inline citations removed: `10` (`dense_only`) vs. `8` (`tinybert_rerank`)
- **Out-of-Scope (`10` queries):**
  - Fallback count: **`10 / 10`** for both pipelines (`0` unverified citations removed).
- **Blinded Human Review Status:** A blinded review CSV ([phase3_step4_human_review.csv](file:///d:/EDUCATION/SLIIT/project/RAG_System/evaluation/reports/phase3_step4_human_review.csv), retaining the `4` `is_identical_control = True` rows), a separate mapping key ([phase3_step4_blind_key.json](file:///d:/EDUCATION/SLIIT/project/RAG_System/evaluation/reports/phase3_step4_blind_key.json)), and [PHASE_3_4_HUMAN_REVIEW_GUIDE.md](file:///d:/EDUCATION/SLIIT/project/RAG_System/evaluation/reports/PHASE_3_4_HUMAN_REVIEW_GUIDE.md) were prepared. **Human review scoring has NOT been completed** and the blind key remains uninspected.

---

## 5. Performance and Resource Evaluation

- **Local Windows Measurements (Python `3.12.7`, 12-thread CPU, `eval_chunking_a_300_50`):**
  - **Model Cache Size:** `4.725 MB` extracted (`ms-marco-TinyBERT-L-2-v2`).
  - **Init Latency:** `68.56 ms` from local cache (`1.69 ms` warm-up).
  - **Reranking Latency:** `8.86 ms` mean (`Top-5`), `10.55 ms` mean (`Top-10`), `20.59 ms` mean (`Top-20`).
  - **Process RSS Memory (`psutil`):**
    - *Step 2B standalone smoke test:* `63.3 MB` before init → `85.7 MB` after init (`+22.4 MB`).
    - *Step 3B full evaluation notebook (`phase3_step4_reranking.ipynb`):* `124.09 MB` before init → `145.19 MB` after init (`+21.10 MB`) → `183.03 MB` post-eval (`+58.94 MB` total).
    - *(These are measurements from two separate test runs/stages with different pre-loaded libraries and Qdrant/cache state, rather than contradictory results.)*
- **Render Free Deployment Considerations *(Local vs. Production Distinction)*:**
  - The timings and RSS figures above are **local Windows measurements only** and do **not** represent actual Render Linux container measurements.
  - Deploying FlashRank + ONNX Runtime on **Render Free** (512 MB RAM, ephemeral filesystem) would add new runtime dependencies (`FlashRank`, `onnxruntime`, `tokenizers`, `huggingface-hub`, `hf-xet`), extra RSS overhead, and build-time/startup model caching complexity because ephemeral disks do not persist runtime downloads across restarts.

---

## 6. Final Decision

- **Retained Production Architecture:** `Dense Semantic Search → Top-5 Retrieval → Context Building → LLM Answer Generation`.
- **Production Integration:** **Do NOT integrate** FlashRank, `ms-marco-TinyBERT-L-2-v2`, or ONNX Runtime into the production RAG pipeline (`backend/app/`, `backend/app/core/config.py`, and `backend/requirements.txt` remain unchanged).
- **Evidence Behind Decision:**
  1. Expanding to `Top-10` or `Top-20` degraded `Recall@5` (`0.8819 → 0.8125`) and `nDCG@5` (`0.8671 → 0.8429`).
  2. Reordering `Top-5` passes the exact same 5 chunks to the LLM and showed negligible automated answer-level difference (`0.3397` vs. `0.3407` token F1; `0/24` and `10/10` fallback parity).
  3. The added dependency footprint, memory overhead, and ephemeral-disk caching complexity on Render Free are not justified by the observed gain.
- **Artifact Preservation & Review Status:** All Phase 3.4 notebooks, JSON/CSV reports, and human-review files are preserved for future reference (see [PHASE_3_4_RERANKER_DECISION.md](file:///d:/EDUCATION/SLIIT/project/RAG_System/docs/PHASE_3_4_RERANKER_DECISION.md)). Phase 3.4 reranking experiments, automated answer evaluation, and the production architecture decision are complete, whereas blinded human review scoring has **not** been completed and `phase3_step4_blind_key.json` remains uninspected.

---

## 7. Artifacts and File References

| Artifact | Path | Purpose |
|---|---|---|
| Retrieval Reranking Notebook | [phase3_step4_reranking.ipynb](file:///d:/EDUCATION/SLIIT/project/RAG_System/evaluation/notebooks/phase3_step4_reranking.ipynb) | Same-pool `K ∈ {5, 10, 20}` TinyBERT retrieval benchmark |
| Retrieval Reranking Reports | [phase3_step4_reranking.json](file:///d:/EDUCATION/SLIIT/project/RAG_System/evaluation/reports/phase3_step4_reranking.json), [phase3_step4_reranking.csv](file:///d:/EDUCATION/SLIIT/project/RAG_System/evaluation/reports/phase3_step4_reranking.csv) | Retrieval metrics, OOS score distributions, cosine pre-gate diagnostics, latency & RSS |
| Answer Quality Notebook | [phase3_step4_answer_eval.ipynb](file:///d:/EDUCATION/SLIIT/project/RAG_System/evaluation/notebooks/phase3_step4_answer_eval.ipynb) | `Dense Top-5` vs. `Dense Top-5 + TinyBERT` LLM answer generation |
| Answer Quality Reports | [phase3_step4_answer_eval.json](file:///d:/EDUCATION/SLIIT/project/RAG_System/evaluation/reports/phase3_step4_answer_eval.json), [phase3_step4_answer_eval.csv](file:///d:/EDUCATION/SLIIT/project/RAG_System/evaluation/reports/phase3_step4_answer_eval.csv) | Raw/validated answers, citations, deduplication & API counters, token F1 |
| Human Review Artifacts | [phase3_step4_human_review.csv](file:///d:/EDUCATION/SLIIT/project/RAG_System/evaluation/reports/phase3_step4_human_review.csv), [PHASE_3_4_HUMAN_REVIEW_GUIDE.md](file:///d:/EDUCATION/SLIIT/project/RAG_System/evaluation/reports/PHASE_3_4_HUMAN_REVIEW_GUIDE.md), [phase3_step4_blind_key.json](file:///d:/EDUCATION/SLIIT/project/RAG_System/evaluation/reports/phase3_step4_blind_key.json) | Blinded human-review sheet (unscored), scoring guide, and separate mapping key |
| Decision & Phase Docs | [PHASE_3_4_RERANKER_DECISION.md](file:///d:/EDUCATION/SLIIT/project/RAG_System/docs/PHASE_3_4_RERANKER_DECISION.md), [PHASE_3_4_README.md](file:///d:/EDUCATION/SLIIT/project/RAG_System/docs/PHASE_3_4_README.md) | Architectural rejection decision and full Phase 3.4 documentation |
