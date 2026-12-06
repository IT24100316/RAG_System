# Phase 3.2 – Top-K & Similarity Threshold Optimization

**Project:** Advanced Agentic Text-based RAG System  
**Phase Status:** Completed (Step 2 of Phase 3 – Advanced Retrieval Optimization)  
**Last Updated:** 2026-12-06  

---

## 1. Phase 3.2 Overview

**Phase 3.2** systematically evaluates how `Top-K` (maximum retrieved chunks) and `Similarity Threshold` (minimum cosine similarity score) affect dense retrieval quality, context noise, and out-of-scope (OOS) query rejection on the `34` Tuning questions established in Phase 3.1.

- **Key Concept:** Under the evaluated threshold-first retrieval behavior, `Top-K` sets the **maximum** number of chunks returned, whereas the similarity threshold filters out low-scoring chunks first (`thresholded[:K]`). When applied, the actual number of chunks available to pass to an LLM can therefore be **lower than `K`** (or `0`, allowing an early fallback before calling an LLM).
- **Experimental Status:** All thresholded configurations evaluated here—including the provisional `Top-K = 5, Similarity Threshold = 0.60` selection—are **experimental tuning-set configurations only** and have **not** yet been applied to the production backend (`RAG_SCORE_THRESHOLD` remains `None` in production).
- **Important Scale Note:** The threshold evaluated here (`0.60`) is a **Dense Cosine Similarity** threshold (`[-1, 1]`). It must **not** be applied directly to Hybrid Reciprocal Rank Fusion (RRF) scores in Phase 3.3, because RRF scores use a completely different rank-based scale.

---

## 2. Objectives

1. Evaluate all `28` combinations of `K ∈ [3, 5, 8, 10]` and `Thresholds ∈ [None, 0.45, 0.50, 0.55, 0.60, 0.65, 0.70]`.
2. Verify exact parity between local threshold-first filtering (`thresholded[:K]`) and Qdrant server-side `score_threshold` filtering.
3. Inspect full Top-10 cosine score distributions across answerable, `near_domain_oos`, and `far_oos` queries.
4. Select a provisional **tuning-set** Dense Retrieval configuration without touching `phase3_holdout_blind.json` or production settings.

---

## 3. Experiment Environment

- **Notebook:** `evaluation/notebooks/phase3_step2_topk_threshold.ipynb` (5 code cells, `0` errors)
- **Runtime:** Python `3.12.7` (`backend/.venv`), `qdrant-client==1.12.1`, `numpy`
- **Vector Store:** Local Qdrant (`localhost:6333`), read-only access to `eval_chunking_a_300_50` (`140` chunks, `768`-d, `Distance.COSINE`)
- **Embedding Cache:** `evaluation/cache/embeddings.db` (`cache_hits = 34`, **`api_calls = 0`** — zero Gemini API calls)

---

## 4. Dataset and Experiment Setup

- **Dataset:** `evaluation/datasets/phase3_eval_dataset.json` (`split == "tuning"`, `34` questions):
  - **Answerable (`24`):** `direct` (`6`), `keyword_identifier` (`7`), `paraphrased` (`5`), `multi_chunk` (`6`)
  - **Out-of-Scope (`10`):** `near_domain_oos` (`6`), `far_oos` (`4`)
- **Filtering Order Verified:**
  1. Retrieve top `10` candidates from Qdrant (`limit=10, score_threshold=None`).
  2. Filter candidates by `score >= threshold`.
  3. Slice the first `K` surviving candidates (`thresholded[:K]`).
- **Qdrant Parity & Denominator Checks:**
  - `30/30` spot-checks confirmed exact ID parity against Qdrant `query_points(..., limit=K, score_threshold=t)`.
  - Verified `Precision@K` uses the fixed denominator `K` even when fewer than `K` chunks survive threshold filtering.

---

## 5. Evaluation Metrics and Methodology

- **Answerable Queries (`24`):**
  - `Precision@K`: `(# relevant chunks in filtered[:K]) / K` (fixed denominator `K`, averaged arithmetically across all `24` answerable queries).
  - `Recall@K`: `(# relevant chunks in filtered[:K]) / (# total relevant chunks for query)`.
  - `Hit@K`: `1.0` if `>= 1` relevant chunk survives in `filtered[:K]`, else `0.0`. **`Hit@K = 0` is the evaluation's operational definition of an answerable-query false rejection.**
  - `MRR`: Reciprocal rank of the first relevant chunk.
  - `nDCG@K`: Binary-relevance normalized discounted cumulative gain.
  - `avg_answerable_chunks`: Mean chunks surviving after threshold + `[:K]` in the offline experiment.
- **OOS Queries (`10`):**
  - `OOS Rejection Rate`: Fraction of OOS queries with `0` surviving chunks after threshold + `[:K]`.
  - `False Acceptance Rate`: `1.0 - OOS Rejection Rate`.
  - `avg_oos_remaining_chunks`: Mean surviving chunks after threshold filtering for OOS queries.

---

## 6. Top-K and Threshold Candidates

- **Top-K values tested:** `3, 5, 8, 10`
- **Similarity thresholds tested:** `None, 0.45, 0.50, 0.55, 0.60, 0.65, 0.70`
- **Total configurations evaluated:** `4 × 7 = 28`

---

## 7. Experimental Results

### Representative Configuration Results

The table below shows representative `(K, Threshold)` combinations from the experiment. Complete results for all `28` configurations and per-slice metrics are available in `evaluation/reports/phase3_step2_topk_threshold.csv` and `evaluation/reports/phase3_step2_topk_threshold.json`.

| `K` | `Thr` | `P@K` | `R@K` | `MRR` | `Hit@K` | `nDCG@K` | `Avg Chunks (Ans)` | False Rej | `OOS Rej` | `Near-OOS Rej` | `Far-OOS Rej` | `Avg Chunks (OOS)` |
|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 3 | None / 0.45 | 0.5833 | 0.8333 | 0.9167 | 1.0000 | 0.8415 | 3.00 | 0 | 0.0000 | 0.0000 | 0.0000 | 3.00 |
| 3 | 0.55 | 0.5833 | 0.8333 | 0.9167 | 1.0000 | 0.8415 | 3.00 | 0 | 0.4000 | 0.0000 | 1.0000 | 1.80 |
| 3 | 0.60 | 0.5833 | 0.8333 | 0.9167 | 1.0000 | 0.8415 | 2.92 | 0 | 0.9000 | 0.8333 | 1.0000 | 0.10 |
| 3 | 0.65 | 0.5694 | 0.8194 | 0.9167 | 1.0000 | 0.8318 | 2.58 | 0 | 1.0000 | 1.0000 | 1.0000 | 0.00 |
| 3 | 0.70 | 0.4306 | 0.6458 | 0.8333 | 0.9167 | 0.6805 | 1.54 | 2 (`T08, T23`) | 1.0000 | 1.0000 | 1.0000 | 0.00 |
| 5 | None | 0.3833 | 0.8819 | 0.9167 | 1.0000 | 0.8671 | 5.00 | 0 | 0.0000 | 0.0000 | 0.0000 | 5.00 |
| 5 | 0.55 | 0.3833 | 0.8819 | 0.9167 | 1.0000 | 0.8671 | 4.92 | 0 | 0.4000 | 0.0000 | 1.0000 | 2.80 |
| **5** | **0.60** | **0.3833** | **0.8819** | **0.9167** | **1.0000** | **0.8671** | **4.75** | **0** | **0.9000** | **0.8333** | **1.0000** | **0.10** |
| 5 | 0.65 | 0.3750 | 0.8681 | 0.9167 | 1.0000 | 0.8573 | 3.54 | 0 | 1.0000 | 1.0000 | 1.0000 | 0.00 |
| 5 | 0.70 | 0.2750 | 0.6701 | 0.8333 | 0.9167 | 0.6922 | 1.67 | 2 (`T08, T23`) | 1.0000 | 1.0000 | 1.0000 | 0.00 |
| 8 | 0.60 | 0.2396 | 0.8819 | 0.9167 | 1.0000 | 0.8671 | 7.29 | 0 | 0.9000 | 0.8333 | 1.0000 | 0.10 |
| 10 | 0.60 | 0.2083 | 0.9653 | 0.9167 | 1.0000 | 0.8976 | 8.83 | 0 | 0.9000 | 0.8333 | 1.0000 | 0.10 |

---

## 8. Score Distribution Analysis

Computed over the **complete unfiltered Top-10** candidate list:

| Distribution | Count | Min | P25 | Median | Mean | P95 | Max |
|---|---:|---:|---:|---:|---:|---:|---:|
| `answerable_top1` | 24 | 0.6948 | 0.7383 | 0.7523 | 0.7493 | 0.7885 | 0.7924 |
| `answerable_min_relevant_in_top10` | 24 | 0.6078 | 0.6638 | 0.6850 | 0.7027 | 0.7808 | 0.7897 |
| `near_domain_oos_max_top10` | 6 | 0.5710 | 0.5744 | 0.5848 | 0.5864 | 0.6091 | 0.6152 |
| `far_oos_max_top10` | 4 | 0.4606 | 0.4672 | 0.4775 | 0.4855 | 0.5204 | 0.5266 |

- The highest top-10 score among the `4` `far_oos` queries is `0.5266` (`T32`, with the other three scoring lower, down to `0.4606`); all `4` are rejected at thresholds of `0.55` or higher.
- `5/6` `near_domain_oos` queries peak at `<= 0.5909` (`T25`–`T27`, `T29`–`T30`), with only `T28` reaching `0.6152`.
- The lowest `answerable_top1` score is `0.6948` (`T23`), while secondary relevant chunks in multi-chunk/paraphrased queries go down to `0.6078`.

---

## 9. Provisional Selected Dense Retrieval Configuration

- **Top-K:** `5`
- **Similarity Threshold:** `0.60`

> **Status Notice:** This is a **provisional tuning-set selection** for Dense Retrieval only. It is **not** blind-Holdout validated and has **not** been applied to production `backend/app/core/config.py`.

---

## 10. Selection Justification

- **Preserves Baseline Retrieval Metrics:** In the evaluation at `K=5, threshold=0.60`, `Recall@5` (`0.8819`), `Precision@5` (`0.3833`), `MRR` (`0.9167`), `Hit@5` (`1.0000`), and `nDCG@5` (`0.8671`) are **100% preserved** with `0` false rejections, while reducing `avg_answerable_chunks` slightly (`5.0 → 4.75`).
- **Strong OOS Rejection:** Rejects `100%` of `far_oos` and `83.33%` of `near_domain_oos` (`90%` overall OOS rejection, leaving `0.1` avg OOS chunks); `T28` (max score `0.6152`) is the only near-domain OOS query that retains a chunk after threshold filtering, meaning that chunk may be included in the LLM context if this configuration is used.
- **Why `0.65` and `0.70` Were Not Selected:**
  - `0.65` rejects `100%` of OOS, but drops `Recall@5` (`0.8819 → 0.8681`), `Precision@5` (`0.3833 → 0.3750`), and `avg_answerable_chunks` (`4.75 → 3.54`), removing valid secondary evidence chunks.
  - `0.70` is too aggressive: it causes `2` false rejections (`T08` at `0.6962`, `T23` at `0.6948`), dropping `Hit@5` (`1.0 → 0.9167`) and `MRR` (`0.9167 → 0.8333`).
- **Why `K=8` Was Not Selected:** `K=8` at `threshold=0.60` achieves the same observed recall (`0.8819`) and nDCG (`0.8671`) as `K=5` at `threshold=0.60`, while returning more chunks (`avg 7.29` vs. `4.75`) and lowering `Precision@8` (`0.2396` vs. `0.3833`).

---

## 11. Generated Artifacts

- `evaluation/notebooks/phase3_step2_topk_threshold.ipynb`
- `evaluation/reports/phase3_step2_topk_threshold.json`
- `evaluation/reports/phase3_step2_topk_threshold.csv`

---

## 12. Data Isolation and Holdout Protection

- Evaluated strictly on `split == "tuning"` (`T01`–`T34`).
- `evaluation/datasets/phase3_holdout_blind.json` was never opened, read, embedded, retrieved, or scored.
- `evaluation/phase3_utils.py`, `phase3_step1_baseline.*`, `eval_chunking_a_300_50`, and all `backend/`/`frontend/` files remained untouched.

---

## 13. Limitations

- Parameter selection is based on `34` Tuning questions from a `2`-PDF (`140`-chunk) corpus, so `0.60` may behave differently on much broader corpora.
- `phase3_step2_topk_threshold.json` does not record per-configuration latency (Step 1 already established baseline Qdrant query latency).
- Cosine `threshold=0.60` applies strictly to Dense Cosine retrieval and **cannot** be reused directly on Hybrid RRF or Cross-Encoder scores.

---

## 14. Phase 3.3 – Next Steps

- Create and execute `evaluation/notebooks/phase3_step3_hybrid_search.ipynb` on the `34` Tuning queries to benchmark Dense-only, pure-Python exact `BM25OkapiReference`, Qdrant `Modifier.IDF` BM25-inspired sparse-only, Qdrant Hybrid RRF, and Exact BM25 + Dense RRF—plus a dedicated Hybrid OOS rejection strategy—before deciding whether Hybrid Search passes the production gate.
