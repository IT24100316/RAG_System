# Phase 3.1 – Dataset Preparation & Dense Retrieval Baseline

**Project:** Advanced Agentic Text-based RAG System  
**Phase Status:** Completed (Step 1 of Phase 3 – Advanced Retrieval Optimization)  
**Last Updated:** 2026-12-06  

---

## 1. Phase 3.1 Overview

**Phase 3.1** establishes a clean, reproducible evaluation dataset and a measured dense-retrieval baseline before any retrieval optimizations (such as Top-K tuning, similarity thresholds, Hybrid Search, or Reranking) are tested or implemented.

- **Why we prepared a dedicated Phase 3 dataset:** The Phase 2.3 dataset (`evaluation/datasets/ml_eval_dataset_v2.json`, 25 questions) achieved `Recall@5 = 1.0` and `MRR = 0.975` at `300/50`, leaving almost no headroom to measure retrieval improvements and lacking a strict Tuning vs. Holdout split.
- **Why we established a baseline:** Having exact baseline metrics (`Precision@K`, `Recall@K`, `MRR`, `Hit@K`, `nDCG@K`, and out-of-scope similarity scores) on a harder, multi-slice **Tuning** set lets us evaluate every Phase 3 change objectively against a fixed reference point.

---

## 2. Evaluation Dataset Preparation

### Source PDFs & Collection
- **Source PDFs:** `evaluation/sample_pdfs/AI__ML_lecture_3.pdf` and `evaluation/sample_pdfs/AI___ML_lecture_4.pdf`
- **Source Qdrant Collection:** `eval_chunking_a_300_50` (`140` chunks created with `chunk_size=300`, `chunk_overlap=50` in Phase 2.3)

### Ground-Truth Preparation & Categories
- Questions were authored across **6 slices** covering both answerable queries (`24` Tuning, `12` Blind Holdout) and out-of-scope (OOS) queries (`10` Tuning, `4` Blind Holdout):
  - `direct`: Straightforward factual or definitional questions.
  - `keyword_identifier`: Queries targeting specific acronyms, names, tools, or identifiers (e.g., `MYCIN`, `XCON`, `SelectKBest`, `PCA`, `LOO`).
  - `paraphrased`: Questions reworded without copying slide headings verbatim.
  - `multi_chunk`: Questions requiring evidence across `2` or more distinct chunks.
  - `near_domain_oos`: Machine-learning/AI questions *not* covered in Lecture 3 or Lecture 4 (to stress-test OOS rejection).
  - `far_oos`: Unrelated non-ML topics.
- For answerable Tuning questions (`T01`–`T24`), `relevant_chunk_ids` were manually verified against the actual `140` chunks in `eval_chunking_a_300_50`.

### Category Distribution

| Category | Tuning | Blind Holdout |
|---|---:|---:|
| `direct` | 6 | 3 |
| `keyword_identifier` | 7 | 3 |
| `paraphrased` | 5 | 3 |
| `multi_chunk` | 6 | 3 |
| `near_domain_oos` | 6 | 2 |
| `far_oos` | 4 | 2 |
| **Total** | **34** | **16** |

### Tuning vs. Holdout Datasets
- **Tuning Dataset (`evaluation/datasets/phase3_eval_dataset.json`, `T01`–`T34`):** Used throughout Phase 3 Steps 1–6 to tune `Top-K`, similarity thresholds, Hybrid Search, optional Reranking, and LLM temperature.
- **Blind Holdout Dataset (`evaluation/datasets/phase3_holdout_blind.json`, `16` questions):** Locked and untouched during Steps 1–6. It will be evaluated **exactly once** in the final Phase 3 Holdout step after all retrieval and temperature settings are locked, preventing overfitting to the Tuning set.

### Why the Original Holdout Split Was Replaced
- Initially, `16` Holdout questions (`H01`–`H16`) were authored in the same `phase3_eval_dataset.json` file by the main tuning agent. Because their text and `relevant_chunk_ids` were exposed to the tuning agent during authoring, they could not serve as a truly blind final test set.
- Those `H01`–`H16` entries were removed from `phase3_eval_dataset.json` and replaced by an independently authored `phase3_holdout_blind.json` (see Section 6).

---

## 3. Source Collection Validation

Before running any retrieval, **Cell 1** of `evaluation/notebooks/phase3_step1_dataset_baseline.ipynb` ran `verify_source_collection_preflight()` in **strict read-only** mode against `eval_chunking_a_300_50`:

- **Collection Status:** `green`
- **Points Count / Scrolled:** `140` / `140`
- **Validated Payload Fields (all `140` points):**
  - `filename` (non-empty `str`: `AI__ML_lecture_3.pdf`, `AI___ML_lecture_4.pdf`)
  - `page_number` (`int >= 1`)
  - `chunk_index` (`int >= 0`)
  - `text` (non-empty `str`)
- **Protection:** `eval_chunking_a_300_50` was never modified or recreated, and production/dev `document_chunks` was never touched.

---

## 4. Baseline Semantic Search Experiment

### Baseline Configuration
- **Retrieval Mode:** Dense Semantic Search (no BM25, no reranking)
- **Top-K:** `5` (with `K ∈ {3, 5, 8, 10}` also recorded for comparison)
- **Similarity Threshold:** `None`
- **Embedding Model:** `gemini-embedding-001` (`768` dimensions, L2-normalized, `RETRIEVAL_QUERY`)
- **Distance Metric:** `Cosine`
- **Questions Evaluated:** `34` Tuning questions only (`T01`–`T34`)
- **Embedding Cache:** `evaluation/cache/embeddings.db` (`34` Gemini `embed_content` API calls on first run, `0` cache hits initially; cached for all future Tuning runs)

### Experiment Workflow
```text
Question (Tuning Split)
  → Query Embedding (gemini-embedding-001, RETRIEVAL_QUERY, cached in embeddings.db)
  → Qdrant Dense Retrieval (eval_chunking_a_300_50, Cosine)
  → Retrieved Chunks (up to K=10, evaluated at K=3, 5, 8, 10)
  → Ground-Truth Comparison (relevant_chunk_ids)
  → Evaluation Metrics (phase3_step1_baseline.json / .csv)
```

---

## 5. Baseline Results

All metrics below are taken directly from `evaluation/reports/phase3_step1_baseline.json` and `evaluation/reports/phase3_step1_baseline.csv`.

### Metrics Explained in Simple English
- **Precision@K:** Out of the top `K` chunks returned, what fraction are actually relevant? *(Note: if a question only has `1` or `2` relevant chunks in the PDF, the maximum possible `Precision@5` is `1/5 = 0.20` or `2/5 = 0.40`.)*
- **Recall@K:** Out of all relevant chunks that exist for a question, what fraction appeared in the top `K`?
- **Hit@K:** Did at least one relevant chunk appear anywhere in the top `K` (`1.0` = yes, `0.0` = no)?
- **MRR (Mean Reciprocal Rank):** How high up is the *first* relevant chunk (`1.0` if rank 1, `0.5` if rank 2, `0.333` if rank 3)?
- **nDCG@K:** A ranking-quality score (`0.0` to `1.0`) that rewards placing relevant chunks near the very top of the top `K` list.

### Overall Answerable Metrics (`24` Tuning Questions)

| K | Precision@K | Recall@K | Hit@K | nDCG@K | MRR (Overall) |
|---:|---:|---:|---:|---:|---:|
| **3** | 0.5833 | 0.8333 | 1.0000 | 0.8415 | **0.9167** |
| **5** *(Baseline)* | **0.3833** | **0.8819** | **1.0000** | **0.8671** | **0.9167** |
| **8** | 0.2396 | 0.8819 | 1.0000 | 0.8671 | **0.9167** |
| **10** | 0.2083 | 0.9653 | 1.0000 | 0.8976 | **0.9167** |

### Category-Wise Metrics (`K=3` and `K=5`)

| Category | Count | MRR | Precision@3 | Recall@3 | nDCG@3 | Precision@5 | Recall@5 | nDCG@5 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| `direct` | 6 | 1.0000 | 0.4444 | 0.6944 | 0.7675 | 0.2667 | 0.6944 | 0.7675 |
| `keyword_identifier` | 7 | 1.0000 | 0.5238 | 1.0000 | 1.0000 | 0.3143 | 1.0000 | 1.0000 |
| `paraphrased` | 5 | 0.9000 | 0.5333 | 0.8000 | 0.8000 | 0.3200 | 0.8000 | 0.8000 |
| `multi_chunk` | 6 | 0.7500 | 0.8333 | 0.8056 | 0.7654 | 0.6333 | 1.0000 | 0.8676 |

### Out-of-Scope (OOS) Top-5 Score Distribution (`10` Tuning Questions)

| OOS Slice | Count | Avg Max Score | Min Max Score | Max Score |
|---|---:|---:|---:|---:|
| `far_oos` | 4 | 0.4855 | 0.4606 | 0.5266 |
| `near_domain_oos` | 6 | 0.5864 | 0.5710 | 0.6152 |

### Retrieval Latency
- **Average Qdrant retrieval latency (`34` queries):** `2050.21 ms` (measured around `qdrant_client.query_points(..., limit=10, with_payload=True)` only, excluding query embedding generation).

---

## 6. Blind Holdout Replacement and Isolation

- **Removal of Compromised Holdout:** `H01`–`H16` were removed from `evaluation/datasets/phase3_eval_dataset.json`, leaving only `T01`–`T34`.
- **Isolated Subagent Authoring:** An isolated `self` subagent (separate conversation context) independently read the `140` source chunks and `T01`–`T34` (to avoid duplicate question wording) and saved `16` fresh questions directly to `evaluation/datasets/phase3_holdout_blind.json`, returning only completion confirmation and aggregate counts.
- **Structural Validation (`validate_blind_holdout()` in `evaluation/phase3_utils.py`):**
  - File exists: `true`
  - Total questions: `16` (`direct: 3`, `keyword_identifier: 3`, `paraphrased: 3`, `multi_chunk: 3`, `near_domain_oos: 2`, `far_oos: 2`)
  - `schema_valid`: `true`
  - `question_ids_unique`: `true`
  - `zero_question_text_overlap`: `true` (checked against `T01`–`T34`; legitimate `relevant_chunk_ids` overlap between distinct questions is allowed)
  - `all_chunk_ids_exist_in_source`: `true` (checked against `eval_chunking_a_300_50` using `with_payload=False`)
### Holdout Isolation Checks
- The `16` replacement Holdout questions were authored using an isolated `self` subagent (separate conversation context).
- The main agent received only completion confirmation and aggregate counts.
- No Holdout question text, expected answers, or relevant chunk IDs were inspected or printed by the main agent.
- No Holdout embeddings, retrieval, or scoring were performed.
- Structural validation (`validate_blind_holdout()`) passed, and `T01`–`T34` plus `phase3_step1_baseline.json`/`.csv` remained unchanged.

---

## 7. Files and Their Responsibilities

| File | Action | Responsibility |
|---|---|---|
| `evaluation/phase3_utils.py` | Created (then updated with `validate_blind_holdout`) | Shared preflight, dataset/holdout validators, retrieval metrics, `BM25OkapiReference`, SQLite `EmbeddingCacheClient`, and report export |
| `evaluation/datasets/phase3_eval_dataset.json` | Created (then `H01`–`H16` removed) | Holds the `34` Tuning questions (`T01`–`T34`) across all 6 slices |
| `evaluation/datasets/phase3_holdout_blind.json` | Created (by isolated subagent) | Holds the `16` blind Holdout questions (never read during Steps 1–6) |
| `evaluation/notebooks/phase3_step1_dataset_baseline.ipynb` | Created & executed | Runs read-only preflight, dataset check, Tuning embedding cache, Dense baseline, and report export |
| `evaluation/reports/phase3_step1_baseline.json` | Generated | Full JSON baseline report (metadata, config, preflight, summary, per-query metrics) |
| `evaluation/reports/phase3_step1_baseline.csv` | Generated | Per-query CSV baseline metrics for the `24` answerable Tuning questions |
| `docs/PHASE_3_1_README.md` | Created | Standalone documentation for Phase 3.1 |

---

## 8. Phase 3.1 Final Status

- **Completed:** Source collection preflight (`140/140` valid chunks), `phase3_utils.py` helpers, `34`-question Tuning dataset, `16`-question Blind Holdout replacement & structural validation, cached Tuning embeddings (`34` queries), and Dense baseline evaluation (`phase3_step1_baseline.json` / `.csv`).
- **Not Implemented:** No Top-K changes, threshold tuning, Hybrid Search, BM25 production indexing, Reranking, or Holdout evaluation were run.
- **Production Confirmation:** Zero changes were made to `backend/`, `frontend/`, PostgreSQL, Supabase Storage, `document_chunks`, or Phase 2.3 datasets (`ml_eval_dataset.json`, `ml_eval_dataset_v2.json`).
- **Why the Baseline Matters Now:** We now have concrete baseline targets to beat on the Tuning set (`MRR = 0.9167`, `Recall@5 = 0.8819`, `Precision@5 = 0.3833`, `multi_chunk MRR = 0.7500`, and `near_domain_oos` max score `0.6152`).

---

## 9. Next Step – Phase 3.2

**Phase 3.2 (Top-K & Similarity Score Threshold Analysis)** will create and execute `evaluation/notebooks/phase3_step2_topk_threshold.ipynb` to:
1. Sweep candidate `Top-K` values (`3, 5, 8, 10`) on the cached Tuning queries (zero Gemini calls).
2. Inspect per-query dense cosine score distributions comparing answerable chunks vs. `near_domain_oos` (`0.5710`–`0.6152`) and `far_oos` (`0.4606`–`0.5266`).
3. Evaluate threshold candidates (`None, 0.45, 0.50, 0.55, 0.60, 0.65, 0.70`) for answerable-query recall loss vs. OOS rejection rate.
4. **Strict Isolation Rule:** Phase 3.2 will use **only** the `34` Tuning questions (`T01`–`T34`). The `16` Blind Holdout questions in `phase3_holdout_blind.json` must remain completely untouched until the final Holdout evaluation step.
