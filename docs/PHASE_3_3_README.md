# Phase 3.3 – Hybrid Search Evaluation

**Project:** Advanced Agentic Text-based RAG System  
**Phase Status:** Completed (Step 3 of Phase 3 – Advanced Retrieval Optimization)  
**Last Updated:** 2026-12-06

---

## 1. Phase Overview

**Phase 3.3** evaluates whether **Hybrid Search** (combining Dense semantic retrieval with lexical BM25 / Sparse retrieval via Reciprocal Rank Fusion) improves retrieval ranking quality, keyword-sensitive lookup, or out-of-scope (OOS) separation compared to Dense-only retrieval on the `34`-query Phase 3 Tuning set.

- **Why Hybrid Search evaluation was necessary:** Dense embeddings capture semantic similarity well, but can sometimes miss exact acronyms, identifiers, or rare technical terms, and Phase 3.2 left one near-domain OOS query (`T28`) above the `0.60` cosine threshold.
- **Questions this phase aimed to answer:**
  1. Does lexical retrieval (Exact BM25 or Qdrant Sparse) or Dense + Lexical RRF fusion improve raw ranking quality (`Precision@K`, `Recall@K`, `MRR`, `Hit@K`, `nDCG@K`) or `keyword_identifier` slice performance over Dense-only?
  2. How should OOS rejection work for Hybrid RRF scores, since RRF scores are rank-based rather than cosine-scaled?
  3. Does any Hybrid configuration pass the agreed production gate against the Phase 3.2 Dense baseline?
- **Objective framing:** The goal of Phase 3.3 was to objectively identify the strongest retrieval approach on the Tuning set—not to assume Hybrid Search would outperform Dense-only retrieval.

---

## 2. Evaluation Environment and Dataset

All configuration and runtime details below are verified from [phase3_step3_hybrid_search.ipynb](file:///d:/EDUCATION/SLIIT/project/RAG_System/evaluation/notebooks/phase3_step3_hybrid_search.ipynb) and [phase3_step3_hybrid_search.json](file:///d:/EDUCATION/SLIIT/project/RAG_System/evaluation/reports/phase3_step3_hybrid_search.json):

- **Source Qdrant Collection:** `eval_chunking_a_300_50` (`140` document chunks, `chunk_size = 300`, `chunk_overlap = 50` from Phase 2.3)
- **Dense Vector Space:** `768`-dimensional `gemini-embedding-001` vectors (`Distance.COSINE`, `RETRIEVAL_QUERY`, `l2_unit` normalization)
- **Dataset:** `evaluation/datasets/phase3_eval_dataset.json` (`split == "tuning"`, `34` questions `T01`–`T34`):
  - **Answerable (`24`):** `direct` (`6`), `keyword_identifier` (`7`), `paraphrased` (`5`), `multi_chunk` (`6`)
  - **Out-of-Scope (`10`):** `near_domain_oos` (`6`), `far_oos` (`4`)
- **Embedding Cache:** `evaluation/cache/embeddings.db` (`34` cached query embeddings, `cache_hits = 34`, **`api_calls = 0`** — zero Gemini API calls)
- **Runtime & Client Versions:** Python `3.12.7` (`backend/.venv`), `qdrant-client==1.12.1`, `google-genai==1.15.0`, connected to local Qdrant at `localhost:6333`. *(Note: the Qdrant server version string was not logged in `phase3_step3_hybrid_search.json`.)*

---

## 3. Five Retrieval Methods

Phase 3.3 evaluated five primary retrieval methods (plus one diagnostic Python RRF check, `4b`):

1. **Dense-only Search (`1_dense_top20` / `1a_dense_p32_repro` / `1b_dense_top20_thresholded`):** Cosine similarity search over `768`-d dense vectors in `eval_chunking_a_300_50`.
2. **Exact BM25-only Search (`2_exact_bm25`):** Pure-Python Okapi BM25 (`BM25OkapiReference` in `evaluation/phase3_utils.py`, `k1 = 1.5`, `b = 0.75`, `epsilon = 0.25`) over `tokenize_for_bm25` tokens, filtering `score > 0.0` with deterministic tie-breaking `(-score, chunk_id)`.
3. **Qdrant Sparse-only Search (`3_qdrant_sparse`):** Qdrant sparse vector search on `eval_phase3_hybrid_300_50` configured with `models.Modifier.IDF`. Document sparse vectors store BM25-inspired TF weights `(tf * (k1 + 1.0)) / (tf + k1 * (1.0 - b + b * (dl / avgdl)))` (`k1 = 1.5`, `b = 0.75`), while query sparse vectors assign `1.0` to each unique known query token.
4. **Dense + Qdrant Sparse Hybrid (`4_dense_qdrant_sparse_rrf`):** Qdrant native `models.FusionQuery(fusion=models.Fusion.RRF)` combining `Prefetch` depth `20` from `dense` and `sparse`. *(If a query has `0` known sparse tokens, it falls back to dense ranking with `1.0 / (2 + idx)`.)* A diagnostic variant (`4b_dense_qdrant_sparse_py_rrf60`) also fused the exact same Dense and Qdrant Sparse lists in Python using `k = 60`.
5. **Dense + Exact BM25 Hybrid (`5_dense_exact_bm25_py_rrf60`):** Python Reciprocal Rank Fusion (`k = 60`) over the Top-20 Dense and Top-20 Exact BM25 candidate lists, with deterministic tie-breaking `(-rrf_score, -dense_score, chunk_id)`.

### Technical Differences: Exact BM25 vs. Qdrant Sparse Search
Exact BM25 (`BM25OkapiReference`) and Qdrant Sparse (`Modifier.IDF`) are **not identical algorithms**:
- **IDF formulation:** `BM25OkapiReference` computes Okapi BM25 IDF (`ln((N - df + 0.5) / (df + 0.5))` with an `epsilon = 0.25` floor on negative IDFs) directly in Python across the `140` chunks, whereas Qdrant applies its internal `Modifier.IDF` weighting at query time.
- **Query-term weighting:** `BM25OkapiReference` sums over every token occurrence in the tokenized query (preserving duplicate query terms if present), whereas `encode_query_sparse` deduplicates known tokens (`sorted({token_to_id[t] ...})`) with uniform weight `1.0`.
- **Empirical difference:** Their raw Stage 1 rankings differ slightly (`Hit@5 = 0.9583` for `2_exact_bm25` vs. `1.0000` for `3_qdrant_sparse`).

---

## 4. Sparse Vector Implementation and Validation

All pre-experiment checks in Cell 2 of [phase3_step3_hybrid_search.ipynb](file:///d:/EDUCATION/SLIIT/project/RAG_System/evaluation/notebooks/phase3_step3_hybrid_search.ipynb) passed (`validation_summary` in [phase3_step3_hybrid_search.json](file:///d:/EDUCATION/SLIIT/project/RAG_System/evaluation/reports/phase3_step3_hybrid_search.json#L9-L17)):

- **Collision-Free Deterministic Token Mapping:**
  - Built `corpus_vocab = sorted({tok for doc in corpus_tokens for tok in doc})` (`vocab_size = 1,081`).
  - Assigned deterministic sequential integer IDs `token_to_id = {tok: idx for idx, tok in enumerate(corpus_vocab)}`, verified unique and within `uint32` bounds (`0 <= id <= 0xFFFFFFFF`), avoiding hash collisions (`crc32_collisions_avoided_by_bijection = 0`, `collision_free_uint32_mapping_verified = true`).
  - The exact same `token_to_id` dictionary was used for both document and query sparse vectors.
- **Handling of Unseen Query Tokens:** Query tokens not present in `token_to_id` are ignored (`if t in token_to_id`). If zero known tokens remain (`not qsparse.indices`), `3_qdrant_sparse` returns `[]` and `4_dense_qdrant_sparse_rrf` falls back to dense ranking.
- **BM25 Hand-Calculation Validation (`bm25_hand_calc_verified: true`):** Verified `BM25OkapiReference` on a 3-document toy corpus against hand-calculated Okapi BM25 scores within `1e-9`.
- **Python RRF Synthetic Validation (`python_rrf_synthetic_verified: true`):** Verified `python_rrf(..., k_rrf=60, top_k=4)` on a 4-chunk synthetic example, confirming dual-list rank-2 consensus beats single-list rank-1.
- **Temporary Collection Creation:** Created `eval_phase3_hybrid_300_50` with named vectors `dense` (`768`-d, `Distance.COSINE`) and `sparse` (`Modifier.IDF`), populated with all `140` chunks (`hybrid_points_count = 140`, reusing existing dense vectors with `0` Gemini calls).

---

## 5. Dense Baseline Continuity

To bridge Phase 3.2 and Phase 3.3 cleanly, two Dense baselines were evaluated and reported separately:

- **`Dense-P3.2-Repro` (`1a_dense_p32_repro`):** Retrieves Top-10 candidates from `eval_chunking_a_300_50`, applies cosine threshold `>= 0.60`, and selects the first `K = 5` surviving chunks. This is the **exact Phase 3.2 reference configuration** and the **primary production-gate baseline**.
- **`Dense-Top20` (`1_dense_top20` raw in Stage 1; `1b_dense_top20_thresholded` in Stage 2):** Retrieves Top-20 candidates (`CANDIDATE_DEPTH = 20`) to match the candidate depth used across all five methods in Phase 3.3. Reporting both checks whether candidates ranked `11`–`20` could backfill positions left empty in a Top-10 thresholded run. On the `34` Tuning queries, `1a_dense_p32_repro` and `1b_dense_top20_thresholded` produced identical Stage 2 metrics.

---

## 6. Stage 1 – Raw Retrieval Ranking Comparison

Stage 1 compares raw ranking quality across all methods **without any rejection thresholds**, using candidate depth `20` across the `24` answerable Tuning queries.

### Primary Comparison (`K = 5`)

| Method | Precision@5 | Recall@5 | MRR | Hit@5 | nDCG@5 | KW_R@5 | KW_MRR | Avg Latency (ms) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| `1_dense_top20` | **0.3833** | **0.8819** | 0.9167 | **1.0000** | **0.8671** | **1.0000** | **1.0000** | 2049.46 |
| `2_exact_bm25` | 0.2917 | 0.7257 | 0.8021 | 0.9583 | 0.6788 | 0.9286 | 0.8929 | 0.56 |
| `3_qdrant_sparse` | 0.3000 | 0.7396 | 0.7875 | 1.0000 | 0.6837 | 0.9286 | 0.8857 | 2046.97 |
| `4_dense_qdrant_sparse_rrf` | 0.3583 | 0.8472 | 0.9236 | 1.0000 | 0.8365 | **1.0000** | **1.0000** | 2045.27 |
| `4b_dense_qdrant_sparse_py_rrf60` *(diag)* | 0.3417 | 0.8125 | **0.9514** | 1.0000 | 0.8294 | **1.0000** | **1.0000** | 0.00 |
| `5_dense_exact_bm25_py_rrf60` | 0.3417 | 0.8125 | 0.9271 | 1.0000 | 0.8200 | **1.0000** | **1.0000** | 0.05 |

### Sensitivity Analysis (`K = 3` and `K = 10`)

| Method | P@3 | R@3 | Hit@3 | nDCG@3 | P@10 | R@10 | Hit@10 | nDCG@10 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| `1_dense_top20` | **0.5833** | **0.8333** | **1.0000** | **0.8415** | **0.2083** | **0.9653** | **1.0000** | **0.8976** |
| `2_exact_bm25` | 0.4167 | 0.6458 | 0.9167 | 0.6379 | 0.1708 | 0.8056 | 1.0000 | 0.7163 |
| `3_qdrant_sparse` | 0.4444 | 0.6806 | 0.9167 | 0.6558 | 0.1750 | 0.8194 | 1.0000 | 0.7215 |
| `4_dense_qdrant_sparse_rrf` | 0.5139 | 0.7569 | 1.0000 | 0.7881 | 0.1958 | 0.9028 | 1.0000 | 0.8630 |
| `4b_dense_qdrant_sparse_py_rrf60` | 0.5139 | 0.7569 | 1.0000 | 0.8004 | 0.1958 | 0.9028 | 1.0000 | 0.8681 |
| `5_dense_exact_bm25_py_rrf60` | 0.5139 | 0.7639 | 0.9583 | 0.7944 | 0.1917 | 0.8889 | 1.0000 | 0.8530 |

### Observations by Question Slice (`K = 5`)

- **`keyword_identifier` (`7` queries):** `1_dense_top20` already achieves `MRR = 1.0000`, `Recall@5 = 1.0000`, `Hit@5 = 1.0000`, and `nDCG@5 = 1.0000`, whereas `2_exact_bm25` (`Recall@5 = 0.9286`, `MRR = 0.8929`) and `3_qdrant_sparse` (`Recall@5 = 0.9286`, `MRR = 0.8857`) trail slightly. Hybrid fusion matches Dense (`1.0000`) but has zero headroom to improve it.
- **`multi_chunk` (`6` queries):** `1_dense_top20` achieves `Recall@5 = 1.0000` (`P@5 = 0.6333`, `nDCG@5 = 0.8676`), whereas `2_exact_bm25` (`Recall@5 = 0.4583`) and `3_qdrant_sparse` (`Recall@5 = 0.5139`) struggle to retrieve multiple evidence chunks. Blending them via RRF lowers `multi_chunk` `Recall@5` to `0.7778` (`4_dense_qdrant_sparse_rrf`) and `0.7222` (`5_dense_exact_bm25_py_rrf60`).
- **`paraphrased` (`5` queries):** `4_dense_qdrant_sparse_rrf` improves `paraphrased` `Recall@5` (`0.9000` vs. `0.8000`) and `MRR` (`1.0000` vs. `0.9000`), but this gain is outweighed by the `multi_chunk` recall drop.
- **`direct` (`6` queries):** Dense and both Hybrid methods perform identically (`MRR = 1.0000`, `P@5 = 0.2667`, `R@5 = 0.6944`, `nDCG@5 = 0.7675`).

---

## 7. Stage 2 – Threshold Optimization and OOS Rejection

Stage 2 evaluates method-specific filtering (`K = 5`) across all `34` Tuning queries (`24` answerable + `10` OOS), comparing two distinct mechanisms:

- **A. Chunk-level score filtering:** Removes individual retrieved chunks whose score falls below a method-specific threshold before slicing `[:5]`. Applied to Dense (`cos >= 0.60`), Exact BM25, Qdrant Sparse, and Hybrid Strategy A (thresholding raw RRF scores).
- **B. Query-level OOS rejection (Hybrid Strategy B):** Evaluates a separate query-level Dense + Lexical evidence gate (`reject query with [] if max_dense < d_thr and max_lex < l_thr`; otherwise keep the Top-5 RRF chunks unchanged).

### Best Stage 2 Configurations (`K = 5`)

| Method / Label | Strategy | P@5 | R@5 | MRR | Hit@5 | nDCG@5 | Avg Ans Chunks | False Rej | OOS Rej | Near-OOS Rej | Far-OOS Rej | Avg OOS Chunks |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `1a_dense_p32_repro` | `top10_cos>=0.60_top5` | **0.3833** | **0.8819** | 0.9167 | **1.0000** | **0.8671** | 4.75 | 0 | 0.9000 | 0.8333 | 1.0000 | 0.10 |
| `1b_dense_top20_thresholded` | `top20_cos>=0.60_top5` | **0.3833** | **0.8819** | 0.9167 | **1.0000** | **0.8671** | 4.75 | 0 | 0.9000 | 0.8333 | 1.0000 | 0.10 |
| `2_exact_bm25` | `chunk_thr>=7.3125` | 0.2917 | 0.7257 | 0.7951 | 0.9583 | 0.6788 | 4.42 | 1 (`T19`) | 0.7000 | 0.6667 | 0.7500 | 0.70 |
| `3_qdrant_sparse` | `chunk_thr>=6.7736` | 0.3000 | 0.7396 | 0.7875 | 1.0000 | 0.6837 | 4.46 | 0 | 0.6000 | 0.5000 | 0.7500 | 1.20 |
| `4_dense_qdrant_sparse_rrf_best_A` | `A_rrf_chunk_thr>=0.0` | 0.3583 | 0.8472 | 0.9236 | 1.0000 | 0.8365 | 5.00 | 0 | 0.0000 | 0.0000 | 0.0000 | 5.00 |
| `4_dense_qdrant_sparse_rrf_best_B` | `B_gate_dense<0.65_lex<16.5629` | 0.3583 | 0.8472 | 0.9236 | 1.0000 | 0.8365 | 5.00 | 0 | **1.0000** | **1.0000** | **1.0000** | 0.00 |
| `5_dense_exact_bm25_py_rrf60_best_A` | `A_rrf_chunk_thr>=0.0274` | 0.3417 | 0.8125 | **0.9271** | 1.0000 | 0.8200 | 4.75 | 0 | 0.1000 | 0.1667 | 0.0000 | 2.40 |
| `5_dense_exact_bm25_py_rrf60_best_B` | `B_gate_dense<0.65_lex<16.0341` | 0.3417 | 0.8125 | **0.9271** | 1.0000 | 0.8200 | 5.00 | 0 | **1.0000** | **1.0000** | **1.0000** | 0.00 |

### Hybrid Strategy A vs. Strategy B Analysis
- **Strategy A fails to separate OOS queries:** Because RRF scores depend only on rank positions (`1 / (k + rank)`), an OOS query whose top chunks rank `#1` in both lists receives the exact same RRF score as an answerable query's `#1` chunks. Consequently, `A_rrf_chunk_thr` achieves only `0.0000` (`4`) or `0.1000` (`5`) OOS rejection at `0` false rejections.
- **Strategy B restores OOS rejection:** Decoupling OOS gating from RRF fusion via `max_dense < 0.65 and max_lex < l_thr` (`16.5629` / `16.0341`) achieves `1.0000` OOS rejection with `0` false rejections while keeping raw Hybrid answerable metrics intact.
- **Generalization caveat:** The reported `100%` (`1.0000`) OOS rejection for Strategy B was measured on the `10` OOS queries within the `34`-query Tuning set and is **not** a guarantee of `100%` OOS rejection on unseen queries.

---

## 8. Production Gate Evaluation

### Agreed Gate Criteria
From `check_gate` in Cell 5 of [phase3_step3_hybrid_search.ipynb](file:///d:/EDUCATION/SLIIT/project/RAG_System/evaluation/notebooks/phase3_step3_hybrid_search.ipynb#L647-L664), a Hybrid candidate passes the production gate if and only if:
1. `((kw_recall_delta >= 0.05 or kw_mrr_delta >= 0.05) or ((overall_precision_delta >= 0.03 or overall_mrr_delta >= 0.03) and overall_recall_delta >= 0.0))`, **and**
2. `false_rejected_count <= baseline.false_rejected_count`.

### Gate Results Against Both Baselines

| Candidate | Baseline | Passed | `kw_recall_delta` | `kw_mrr_delta` | `overall_precision_delta` | `overall_mrr_delta` | `overall_recall_delta` |
|---|---|---|---:|---:|---:|---:|---:|
| `4_dense_qdrant_sparse_rrf_best_A` | `Dense-P3.2-Repro` | **false** | `0.0` | `0.0` | `-0.0250` | `+0.0069` | `-0.0347` |
| `4_dense_qdrant_sparse_rrf_best_A` | `Dense-Top20-Thresholded` | **false** | `0.0` | `0.0` | `-0.0250` | `+0.0069` | `-0.0347` |
| `4_dense_qdrant_sparse_rrf_best_B` | `Dense-P3.2-Repro` | **false** | `0.0` | `0.0` | `-0.0250` | `+0.0069` | `-0.0347` |
| `4_dense_qdrant_sparse_rrf_best_B` | `Dense-Top20-Thresholded` | **false** | `0.0` | `0.0` | `-0.0250` | `+0.0069` | `-0.0347` |
| `5_dense_exact_bm25_py_rrf60_best_A` | `Dense-P3.2-Repro` | **false** | `0.0` | `0.0` | `-0.0416` | `+0.0104` | `-0.0694` |
| `5_dense_exact_bm25_py_rrf60_best_A` | `Dense-Top20-Thresholded` | **false** | `0.0` | `0.0` | `-0.0416` | `+0.0104` | `-0.0694` |
| `5_dense_exact_bm25_py_rrf60_best_B` | `Dense-P3.2-Repro` | **false** | `0.0` | `0.0` | `-0.0416` | `+0.0104` | `-0.0694` |
| `5_dense_exact_bm25_py_rrf60_best_B` | `Dense-Top20-Thresholded` | **false** | `0.0` | `0.0` | `-0.0416` | `+0.0104` | `-0.0694` |

- **Why all Hybrid configurations failed:** Dense-only already achieved `1.0000` on both `keyword_recall_at_5` and `keyword_mrr`, so `kw_*_delta` was `0.0` across all candidates. Meanwhile, overall `Precision@5` and `Recall@5` both dropped below the Dense baseline (`-0.0250` to `-0.0694`), and the small `MRR` gains (`+0.0069` and `+0.0104`) did not reach `+0.03`.
- **Promotion outcome:** **No Hybrid configuration was promoted to production.**

---

## 9. Final Selected Retrieval Configuration

- **Retrieval Method:** Dense-only (`768`-d cosine similarity)
- **Top-K:** `5`
- **Cosine Threshold:** `0.60`
- **Production Status:** Retained as the existing Phase 3.2 Tuning-set Dense baseline (`backend/app/core/config.py` remains unchanged with `RAG_SCORE_THRESHOLD = None` until final Blind Holdout validation).
- **Justification:** Dense-only achieved the highest overall `Precision@5` (`0.3833`), `Recall@5` (`0.8819`), `Hit@5` (`1.0000`), and `nDCG@5` (`0.8671`), already scored `1.0000` on the `keyword_identifier` slice, and avoided the `multi_chunk` recall degradation (`1.0000 → 0.7778` / `0.7222`) introduced by RRF fusion.

---

## 10. Latency Measurement Notes and Limitations

Reported average per-query timings from Stage 1 (`avg_latency_ms`):
- `1_dense_top20`: `2049.46 ms`
- `2_exact_bm25`: `0.56 ms`
- `3_qdrant_sparse`: `2046.97 ms`
- `4_dense_qdrant_sparse_rrf`: `2045.27 ms`
- `4b_dense_qdrant_sparse_py_rrf60`: `0.00 ms` *(diagnostic fusion step only, reusing already-fetched Dense and Sparse lists)*
- `5_dense_exact_bm25_py_rrf60`: `0.05 ms` *(Python RRF fusion step only, reusing already-fetched Dense and Exact BM25 lists)*

**Interpretation Limitations:**
- These timings are **not** a controlled end-to-end latency benchmark. Qdrant calls (`1`, `3`, `4`) include local HTTP client/server serialization and network overhead (`~2.05 s` per request on this Windows setup), whereas `2_exact_bm25` runs purely in-memory over `140` pre-tokenized chunks and `4b`/`5` measure only Python RRF list merging without counting the Dense Qdrant query time.
- No dedicated warm-up isolation or multi-trial variance benchmarking was performed; controlled benchmarking is required before drawing end-to-end latency conclusions.

---

## 11. Files Created and Modified

- **Created:**
  - [phase3_step3_hybrid_search.ipynb](file:///d:/EDUCATION/SLIIT/project/RAG_System/evaluation/notebooks/phase3_step3_hybrid_search.ipynb) — 5-cell evaluation notebook (executed with `0` errors)
  - [phase3_step3_hybrid_search.json](file:///d:/EDUCATION/SLIIT/project/RAG_System/evaluation/reports/phase3_step3_hybrid_search.json) — complete JSON report (validations, Stage 1 raw & slice metrics, Stage 2 sweeps, production gate results)
  - [phase3_step3_hybrid_search.csv](file:///d:/EDUCATION/SLIIT/project/RAG_System/evaluation/reports/phase3_step3_hybrid_search.csv) — Stage 2 best-per-method comparison table
  - [PHASE_3_3_README.md](file:///d:/EDUCATION/SLIIT/project/RAG_System/docs/PHASE_3_3_README.md) — Phase 3.3 documentation
- **Modified:** None. No existing protected project files (`evaluation/phase3_utils.py`, Phase 3.1/3.2 datasets or reports, `backend/`, `frontend/`, or production configs) were modified.

---

## 12. Cleanup and Data Protection

- **Temporary Qdrant Collection:** `eval_phase3_hybrid_300_50` was deleted immediately after report export (`temp_collection_deleted: true`).
- **Source Collection Preserved:** `eval_chunking_a_300_50` (`140` chunks) remained intact and unmodified (`source_collection_preserved: true`).
- **Blind Holdout Isolation:** `evaluation/datasets/phase3_holdout_blind.json` was never accessed, read, embedded, retrieved, or evaluated.
- **Artifact & Production Isolation:** Phase 3.1 and Phase 3.2 artifacts, `backend/`, `frontend/`, and production configurations were not modified.

---

## 13. Final Conclusion

- **What was learned:** On this `140`-chunk ML lecture corpus, Dense semantic retrieval already saturates `keyword_identifier` retrieval (`1.0000` across `Recall@5`, `MRR`, `Hit@5`, and `nDCG@5`) while outperforming lexical methods on `multi_chunk` queries (`1.0000` vs. `0.4583`–`0.5139` `Recall@5`). RRF fusion slightly improved overall `MRR` (`0.9167 → 0.9236` / `0.9271`) but degraded `Precision@5`, `Recall@5`, and `nDCG@5`. Furthermore, chunk-level RRF thresholding (`Strategy A`) cannot separate OOS queries effectively, requiring a separate query-level Dense + Lexical gate (`Strategy B`) if Hybrid is ever used.
- **Why Dense-only remains selected:** Dense-only (`K = 5`, cosine threshold `0.60`) delivers superior overall precision, recall, and nDCG with simpler architecture and zero Hybrid regression.
- **Implication for the next phase:** Phase 3.4 will evaluate reranking on top of the retained Dense-only baseline rather than a Hybrid retrieval pipeline.

---

## 14. Next Phase

**Phase 3.4 – Reranking Evaluation** is the next planned evaluation step (not yet executed). It will test whether cross-encoder or reranking models improve chunk ordering (`MRR`, `nDCG@5`, `Precision@5`) over the retained Dense-only (`K = 5`, cosine threshold `0.60`) baseline on the `34` Tuning queries while keeping `phase3_holdout_blind.json` locked.
