# Phase 3.4 – Reranker Architecture Decision (`ms-marco-TinyBERT-L-2-v2`)

**Project:** Advanced Agentic Text-based RAG System  
**Decision Status:** **Rejected for Production** (Evaluated Experimental Optimization)  
**Retained Production Architecture:** `Dense Semantic Search → Top-5 Retrieval → Context Building → LLM Answer Generation`  
**Last Updated:** 2026-12-06

---

## 1. Decision Summary

We will **not** integrate FlashRank, `ms-marco-TinyBERT-L-2-v2`, or ONNX Runtime into the production RAG pipeline.  
The production retrieval architecture remains **Dense Semantic Search (`gemini-embedding-001`, `768`-d Cosine) → Top-5 Retrieval → Context Building → LLM Answer Generation**, and all production code, `backend/app/core/config.py`, and `backend/requirements.txt` remain unchanged.

Reranking remains an **evaluated but rejected production optimization** for this system; all Phase 3.4 notebooks, reports, and human-review artifacts are preserved for reproducibility.

---

## 2. Why TinyBERT Was Evaluated

After Phase 3.2/3.3 retained Dense-only (`Top-K = 5`, provisional Tuning threshold `0.60`), Phase 3.4 evaluated whether a lightweight CPU cross-encoder (`FlashRank==0.2.10` + `onnxruntime==1.32.0` + `ms-marco-TinyBERT-L-2-v2`, `4.725 MB` extracted cache) could improve chunk ordering (`MRR`, `nDCG@5`), `multi_chunk` / `paraphrased` retrieval, and final LLM answer quality without exceeding our resource constraints.

---

## 3. Retrieval Experiment Results (`34` Tuning Queries)

From [phase3_step4_reranking.json](file:///d:/EDUCATION/SLIIT/project/RAG_System/evaluation/reports/phase3_step4_reranking.json) and [phase3_step4_reranking.csv](file:///d:/EDUCATION/SLIIT/project/RAG_System/evaluation/reports/phase3_step4_reranking.csv) (`24` Answerable, `10` OOS, `0` Gemini API calls):

| Candidate Pool | Method | Precision@5 | Recall@5 | MRR | Hit@5 | nDCG@5 | Rerank Mean (ms) |
|---|---|---:|---:|---:|---:|---:|---:|
| **Top-5** | `without_rerank` *(baseline)* | **0.3833** | **0.8819** | 0.9167 | 1.0000 | 0.8671 | 0.00 |
| **Top-5** | `tinybert_rerank` | **0.3833** | **0.8819** | **0.9722** | 1.0000 | **0.8778** | 8.86 |
| **Top-10** | `without_rerank` | **0.3833** | **0.8819** | 0.9167 | 1.0000 | 0.8671 | 0.00 |
| **Top-10** | `tinybert_rerank` | 0.3417 | 0.8125 | **0.9722** | 1.0000 | 0.8429 | 10.55 |
| **Top-20** | `without_rerank` | **0.3833** | **0.8819** | 0.9167 | 1.0000 | 0.8671 | 0.00 |
| **Top-20** | `tinybert_rerank` | 0.3417 | 0.8125 | **0.9722** | 1.0000 | 0.8429 | 20.59 |

- **Top-10 & Top-20 regressed:** Expanding the pool before TinyBERT reranking dropped `Recall@5` (`0.8819 → 0.8125`), `Precision@5` (`0.3833 → 0.3417`), and `nDCG@5` (`0.8671 → 0.8429`) due to `multi_chunk` recall loss (`1.0000 → 0.7222`).
- **Top-5 reordering only:** Reordering the existing Top-5 kept `Recall@5` (`0.8819`) and `Precision@5` (`0.3833`) identical (same 5 chunks) while raising `MRR` (`0.9167 → 0.9722`) and `nDCG@5` (`0.8671 → 0.8778`).

---

## 4. Final Answer Evaluation Results (`Dense Top-5` vs. `Dense Top-5 + TinyBERT`)

From [phase3_step4_answer_eval.json](file:///d:/EDUCATION/SLIIT/project/RAG_System/evaluation/reports/phase3_step4_answer_eval.json) and [phase3_step4_answer_eval.csv](file:///d:/EDUCATION/SLIIT/project/RAG_System/evaluation/reports/phase3_step4_answer_eval.csv) (`gemini-3.5-flash-lite`, `temperature=0.0`, `64` logical LLM calls):

- **Context identity:** `4 / 34` queries produced byte-identical contexts; `30 / 34` queries had reordered Top-5 chunks (same 5 chunks, different order).
- **Answerable (`24` queries):**
  - Fallback rate: `0 / 24` for both pipelines.
  - Mean token F1 vs. `expected_answer`: `0.3397` (`dense_only`) vs. `0.3407` (`tinybert_rerank`) — effectively identical (`+0.0010`).
  - Unverified inline citations removed: `10` (`dense_only`) vs. `8` (`tinybert_rerank`).
- **Out-of-Scope (`10` queries):**
  - Fallback rate: **`10 / 10`** for both pipelines, with `0` unverified citations removed.

*(The blinded human review template [phase3_step4_human_review.csv](file:///d:/EDUCATION/SLIIT/project/RAG_System/evaluation/reports/phase3_step4_human_review.csv), [PHASE_3_4_HUMAN_REVIEW_GUIDE.md](file:///d:/EDUCATION/SLIIT/project/RAG_System/evaluation/reports/PHASE_3_4_HUMAN_REVIEW_GUIDE.md), and [phase3_step4_blind_key.json](file:///d:/EDUCATION/SLIIT/project/RAG_System/evaluation/reports/phase3_step4_blind_key.json) remain preserved.)*

---

## 5. Rationale: Why Reranking Was Not Added to Production

1. **Marginal Practical Gain Over Dense Top-5:** Because `Top-5 → TinyBERT → Top-5` passes the **exact same 5 chunks** to the LLM and Dense already achieves `Hit@5 = 1.0000` and `Recall@5 = 0.8819`, end-to-end answer metrics (`0 / 24` fallback, `10 / 10` OOS fallback, `0.3397` vs. `0.3407` token F1) showed negligible practical difference. Larger pools (`Top-10`, `Top-20`) actively degraded `Recall@5` and `nDCG@5`.
2. **Memory & Dependency Footprint on Render Free:** Adding `FlashRank==0.2.10` + `onnxruntime==1.32.0` + `tokenizers` + `huggingface-hub` + `hf-xet` increases container/build size and adds `~21–59 MB` runtime RSS (`124.09 MB → 145.19 MB` on init, `183.03 MB` post-eval in local Windows testing) on top of FastAPI, SQLAlchemy, Qdrant, and Supabase clients—tightening headroom under Render Free's **512 MB RAM** limit.
3. **Deployment & Ephemeral Cache Complexity:** Render Free's ephemeral filesystem does not persist runtime model downloads across restarts, requiring either build-time model baking or startup download/timeout handling for `ms-marco-TinyBERT-L-2-v2`—operational complexity that is not justified by the observed benefit.

---

## 6. Preserved Phase 3.4 Artifacts

- Notebooks: [phase3_step4_reranking.ipynb](file:///d:/EDUCATION/SLIIT/project/RAG_System/evaluation/notebooks/phase3_step4_reranking.ipynb), [phase3_step4_answer_eval.ipynb](file:///d:/EDUCATION/SLIIT/project/RAG_System/evaluation/notebooks/phase3_step4_answer_eval.ipynb)
- Reports & Review Artifacts: [phase3_step4_reranking.json](file:///d:/EDUCATION/SLIIT/project/RAG_System/evaluation/reports/phase3_step4_reranking.json), [phase3_step4_reranking.csv](file:///d:/EDUCATION/SLIIT/project/RAG_System/evaluation/reports/phase3_step4_reranking.csv), [phase3_step4_answer_eval.json](file:///d:/EDUCATION/SLIIT/project/RAG_System/evaluation/reports/phase3_step4_answer_eval.json), [phase3_step4_answer_eval.csv](file:///d:/EDUCATION/SLIIT/project/RAG_System/evaluation/reports/phase3_step4_answer_eval.csv), [phase3_step4_human_review.csv](file:///d:/EDUCATION/SLIIT/project/RAG_System/evaluation/reports/phase3_step4_human_review.csv), [phase3_step4_blind_key.json](file:///d:/EDUCATION/SLIIT/project/RAG_System/evaluation/reports/phase3_step4_blind_key.json), [PHASE_3_4_HUMAN_REVIEW_GUIDE.md](file:///d:/EDUCATION/SLIIT/project/RAG_System/evaluation/reports/PHASE_3_4_HUMAN_REVIEW_GUIDE.md)
- Decision Doc: [PHASE_3_4_RERANKER_DECISION.md](file:///d:/EDUCATION/SLIIT/project/RAG_System/docs/PHASE_3_4_RERANKER_DECISION.md)
