# Sub-Phase 2.3 Chunking Evaluation & Final Configuration Decision

> **Final Selected Configuration:** `CHUNK_SIZE = 300` characters, `CHUNK_OVERLAP = 50` characters (Configuration **A**).

---

## 1. Experiment Setup

- **Corpus:** Two text-based SLIIT IT2011 ML lecture PDFs (`AI__ML_lecture_3.pdf`, 32 pages; `AI___ML_lecture_4.pdf`, 64 pages; average ~246 chars/slide).
- **Dataset:** 25 fixed questions (`20` answerable across direct, definition, explanation, comparison, multi-part, and paraphrased categories + `5` out-of-scope) in [evaluation/datasets/ml_eval_dataset_v2.json](../evaluation/datasets/ml_eval_dataset_v2.json).
- **Embeddings & Vector Store:** `gemini-embedding-001` (`768` dimensions, L2-normalized), `RETRIEVAL_DOCUMENT` / `RETRIEVAL_QUERY`, isolated temporary Qdrant collections (`Distance.COSINE`), `TOP_K = 5`, `RAG_SCORE_THRESHOLD = None`.
- **Answer Generation (Stage 2):** `gemini-3.5-flash-lite`, `temperature = 0.0`, identical strict grounding prompt across Top 2 configs (`A` and `B`).

---

## 2. Results Summary (`v2.1` Corrected Evaluator)

### Stage 1: Retrieval Quality (All 4 Configurations)

| Exp | Chunk Size / Overlap | Total Chunks | Indexing Time | Precision@5 | Recall@5 | MRR | Avg Relevant Score | Avg Max OOS Score |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| **A** | `300 / 50` chars | 140 | 4.29s | **0.40** | 1.00 | 0.975 | 0.7228 | 0.5261 |
| **B** | `500 / 100` chars | 103 | 4.19s | 0.31 | 1.00 | 0.975 | 0.7311 | 0.5265 |
| **C** | `800 / 150` chars | 96 | 2.12s | 0.29 | 1.00 | 0.975 | 0.7340 | 0.5265 |
| **D** | `1000 / 200` chars | 96 | 2.13s | 0.29 | 1.00 | 0.975 | 0.7340 | 0.5265 |

### Stage 2: Answer Quality & Paired 18-Question Comparison (`A` vs `B`)

*(Note: In the fresh rerun, Exp A had 1 transient Gemini API failure on `Q17` and Exp B had 1 transient Gemini API failure on `Q11`. For a fair apples-to-apples comparison, `paired_18_completeness` excludes both `Q11` and `Q17` from **both** A and B.)*

| Metric | Exp A (`300/50`) | Exp B (`500/100`) |
|---|---:|---:|
| **Paired 18-Question Completeness** | **`95.37%`** | `90.28%` |
| **Completeness (All 20 Answerable)** | **`90.83%`** *(includes 1 API error as 0)* | `84.58%` *(includes 1 API error as 0)* |
| **Completeness (Valid 19 Only)** | **`95.61%`** (`19/19`) | `89.04%` (`19/19`) |
| **Correct / Partially Correct / Incorrect / Unsupported** | **`17 / 2 / 0 / 0`** | `14 / 5 / 0 / 0` |
| **API Errors** | `1` (`Q17`) | `1` (`Q11`) |
| **Sentence Grounding Ratio** *(lexical overlap)* | **`94.51%`** | `91.67%` |
| **Citation Validity Rate** | **`100.00%`** | `100.00%` |
| **Out-of-Scope Fallback Accuracy** | **`100.00%`** (`5/5`) | `100.00%` (`5/5`) |

---

## 3. Manual-Review & Context-Support Verification (`Q05`, `Q07`, `Q17`, `Q20`)

Transparently recorded in [evaluation/configs/human_review_decisions.json](../evaluation/configs/human_review_decisions.json):

- **`Q07` (`partially_correct`, `2/3 = 0.6667` in A & B):** Accepted `"do not improve with experience"` as a valid paraphrase of `"no improvement over time"` (verified against Lecture 3 p.20 & p.30). Did **not** credit the genuinely omitted `"manual rules"` key point.
- **`Q17` (`api_error` in A; `partially_correct`, `2/3 = 0.6667` in B):** Exp A failed with a transient API error; Exp B mentioned `"mutual information"` but omitted `"shared information"` from Lecture 4 p.25 (rejected via human review).
- **`Q20` (`correct`, `1.00` in A & B):** Exp A's LaTeX math (`$K$`, `$K-1$`) and Exp B's plain notation (`K`, `K-1`) both resolved naturally to `correct (1.00)` in `tokenize_content()`.
- **`Q05` (`correct`, `1.00` in A; `partially_correct`, `0.3333` in B):** Fixed a false-positive `unsupported_claim` flag in `_LATEX_INLINE_RE` where two `$25 million` currency occurrences across joined Top-5 chunks were previously mistaken for `$...$` LaTeX delimiters. In Exp A, `"Saved $25 million for DEC."` is directly present in retrieved chunk #2, whereas Exp B missed that chunk in Top-5 and returned only `"XCON"`.

---

## 4. Why Configuration A (`300 / 50` Characters) Was Selected

1. **Higher Retrieval Precision (`Precision@5 = 0.40` vs. `0.31`):** Configuration A delivers cleaner Top-5 retrieval relevance while matching Configuration B on **`Recall@5 = 1.00`** and **`MRR = 0.975`**.
2. **Higher Paired Answer Completeness (`95.37%` vs. `90.28%`):** On the fair 18-question paired comparison (and `95.61%` vs. `89.04%` across all 19 valid answers each), Configuration A outperforms B by **+5.09 percentage points**, producing **17** fully correct answers vs. **14** for B.
3. **Higher Sentence Grounding Ratio (`94.51%` vs. `91.67%`):** More answer sentences are directly grounded in retrieved chunks, while maintaining `100.00%` citation validity and `100.00%` out-of-scope fallback accuracy.
4. **Acceptable Chunk-Count Trade-off (`140` vs. `103` chunks):** Although `300/50` produces 37 more chunks (`~36%` more) than `500/100` (`4.29s` vs. `4.19s` indexing time), the finer granularity directly prevents missing slide details in Top-5 (as seen on `Q05`) and is negligible in storage/latency for this RAG architecture.

---

## 5. Known Evaluation Limitations

1. **Small Evaluation Dataset:** The benchmark covers `25` questions (`20` answerable, `5` out-of-scope) across two lecture slide decks (`96` pages total), so individual question outcomes have noticeable weight on percentage scores.
2. **Transient API Errors (`Q17` in A, `Q11` in B):** Intentionally not retried during offline `v2`/`v2.1` evaluation; handled transparently via `paired_18_completeness` and `api_error` classification.
3. **`sentence_grounding_ratio` Scope:** Measures lexical/token overlap against Top-5 chunks, not full semantic truthfulness.
4. **Retrieval `Precision@5` Granularity:** Grounded at the `(filename, page_number) + evidence_keywords` level rather than manual chunk-by-chunk annotation, which can favor smaller chunks when a single slide splits into multiple sub-chunks.

---

## 6. How to Rerun the v2.1 Evaluator Notebook

1. Open [evaluation/phase_2_3_v2_evaluator.ipynb](../evaluation/phase_2_3_v2_evaluator.ipynb) in VS Code / Antigravity.
2. Select the **`backend\.venv\Scripts\python.exe`** kernel.
3. Run all cells top-to-bottom (**100% offline** — makes zero Gemini API calls and preserves all v1/v2 artifacts, generating `*_v2_1.*` reports in `evaluation/reports/`).
