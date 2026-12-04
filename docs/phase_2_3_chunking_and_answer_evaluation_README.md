# Phase 2.3: Chunking and Answer Evaluation — Complete Guide

This guide explains everything done in **Phase 2.3** of the **Advanced Agentic Text-based RAG** project from start to finish, in simple terms, using the actual experiments, configurations, and verified results from the repository.

---

## 1. Overall Purpose of Phase 2.3

- **Main Goal:** Find the best **text chunking configuration** (`CHUNK_SIZE` and `CHUNK_OVERLAP`, measured in characters) for our lecture-slide PDFs before locking that setting into the automated production ingestion pipeline in **Phase 2.4**.
- **Why before Phase 2.4?** In Phase 2.4, uploaded PDFs will be automatically extracted, split into chunks, embedded, and stored in Qdrant. If we pick a bad chunk size now, every document ingested later will retrieve noisy or incomplete context, hurting every answer the RAG system gives.
- **Problem We Were Solving:** A Retrieval-Augmented Generation (RAG) system can only answer as well as the pieces of text (**chunks**) it retrieves.
- **Why We Couldn't Guess:** Different document types behave differently. Our corpus consists of concise lecture slides (~246 characters per slide on average). Guessing a popular number like `1000` characters without testing would not show us how chunk size affects both **retrieval precision** and **final LLM answer completeness** on our actual data.

---

## 2. Dataset and Evaluation Preparation

- **PDF Documents Used:** Two text-based SLIIT IT2011 Machine Learning lecture slide decks in `evaluation/sample_pdfs/`:
  - `AI__ML_lecture_3.pdf` (32 pages — Expert Systems, forward/backward chaining, XCON, limitations)
  - `AI___ML_lecture_4.pdf` (64 pages — ML pipelines, data cleaning, feature selection/mutual information, scaling, K-Fold Cross-Validation)
- **Why an Evaluation Dataset?** To compare chunking settings fairly, every configuration must be tested on the exact same questions with objective ground-truth expectations.
- **The 25 Evaluation Questions** (`evaluation/datasets/ml_eval_dataset.json` and `evaluation/datasets/ml_eval_dataset_v2.json`):
  - **20 Answerable Questions (`Q01`–`Q20`):** Cover direct facts, definitions, explanations, comparisons, multi-part answers, and paraphrased questions whose answers exist in the two PDFs.
  - **5 Out-of-Scope (OOS) Questions (`Q21`–`Q25`):** Ask about topics *not* in the two PDFs (e.g., Transformers/attention) to verify that the system refuses to hallucinate and falls back safely.
- **`relevant_sources` and `evidence_keywords`:**
  - `relevant_sources` lists which PDF filename(s) and page number(s) contain the answer.
  - `evidence_keywords` lists key words/phrases expected on that page.
- **How Chunk Relevance Was Determined (Stage 1):** In `chunk_matches_source()`, a retrieved chunk is counted as **relevant** if and only if:
  1. `filename` matches, **AND**
  2. `page_number` is in `relevant_sources.pages`, **AND**
  3. At least one `evidence_keyword` appears in the chunk text (case-insensitive).
- **Dataset Limitations:**
  - Small benchmark (`25` questions across `96` slide pages), so a single question shifts percentages by ~`5%`.
  - Relevance is checked at the **page + keyword** level rather than manual chunk-by-chunk annotation, which can reward smaller chunks slightly when one slide splits into multiple relevant sub-chunks.

---

## 3. Chunking Concepts and Experiments

**What is Chunking?**
Before storing a PDF in a vector database, we split long text into smaller pieces called **chunks**.
*Example:* Suppose Page 19 of Lecture 3 has 400 characters describing MYCIN, DENDRAL, XCON (`Saved $25 million for DEC`), and HEARSAY. Splitting it into smaller chunks lets the retriever fetch the exact part about XCON without dragging unrelated text.

- **Chunk Size:** The maximum length of each chunk (here measured in **characters** using `RecursiveCharacterTextSplitter`).
- **Chunk Overlap:** The number of characters repeated between the end of one chunk and the start of the next chunk.
- **Why Overlap Helps:** Prevents a sentence or fact from being cut in half across two chunks with no shared context (for example, keeping `"Saved $25 million for DEC"` connected to `"XCON"`).
- **Too Small vs. Too Large:**
  - *Too small:* Breaks explanations apart and loses surrounding context.
  - *Too large:* Packs unrelated topics into one chunk, lowering retrieval precision and adding noise to the LLM prompt.

**The 4 Tested Configurations (`evaluation/configs/chunking_candidates.json`):**

| Configuration | Chunk Size (chars) | Overlap (chars) |
|---|---:|---:|
| **A** | `300` | `50` |
| **B** | `500` | `100` |
| **C** | `800` | `150` |
| **D** | `1000` | `200` |

All 4 configurations processed the **exact same 2 PDFs** (`96` pages total) into separate isolated Qdrant collections so we could compare them side by side. Notice that **C** and **D** both produced **96 chunks** because most slides (~246 chars) already fit inside 800 characters.

---

## 4. Embedding Process

- **What Embeddings Are:** Numerical vectors (lists of numbers) that represent the *meaning* of text so computers can measure similarity mathematically.
- **Why `gemini-embedding-001` at 768 Dimensions:** Gemini's embedding model supports Matryoshka/truncated dimensionality (`output_dimensionality = 768`), giving a strong balance between semantic accuracy, Qdrant storage size, and search speed.
- **`RETRIEVAL_DOCUMENT` vs. `RETRIEVAL_QUERY`:**
  - `RETRIEVAL_DOCUMENT` optimizes vectors for **stored chunks** (and accepts an optional `title`).
  - `RETRIEVAL_QUERY` optimizes vectors for **user questions**, aligning question vectors with document vectors in the same embedding space.
- **L2 Normalization:** The notebook probed a 768-d vector and checked `abs(raw_norm - 1.0) > 1e-4`. Because raw 768-d vectors were not unit length, we divided each vector by its length (`x / ||vector||`) so every vector has length `1.0`.
- **Cosine Similarity:** Measures the angle between two vectors (`1.0` = identical direction/meaning, `0.0` = unrelated). With L2-normalized vectors in Qdrant (`Distance.COSINE`), similarity comparisons are consistent and fast.
- **SQLite Embedding Cache (`evaluation/cache/embeddings.db`):** Calling the Gemini Embedding API costs quota and time. Caching vectors locally lets us re-run experiments without re-paying for identical texts.
- **Cache Key Safety:** Each cache key is a SHA-256 hash of:
  `f"{EMBED_MODEL}|{task_type}|{EMBED_DIM}|{NORMALIZATION_POLICY}|{text}"`
  If the model, task type, dimensions, normalization policy, or text changes, the hash changes — preventing stale or incompatible vectors from ever being reused.

**End-to-End Flow:** `PDF Page -> Text Chunk -> Cache Lookup (SHA-256) -> Gemini Embedding API (on miss) -> L2 Normalize -> Save in SQLite Cache & Upsert to Qdrant`.

---

## 5. Stage 1 – Retrieval Evaluation

In Stage 1, we tested **retrieval only** (no LLM answer generation yet) by querying each Qdrant collection with `TOP_K = 5` (fetching the top 5 most similar chunks per question).

**Why evaluate retrieval before LLM generation?** If the retriever fails to fetch the right chunks, even the best LLM cannot give a grounded answer. Separating Stage 1 and Stage 2 lets us diagnose retrieval failures independently from LLM phrasing failures.

**Metrics Explained:**
1. **Precision@5:** Out of the 5 retrieved chunks, what fraction were actually relevant? (`relevant_in_top_5 / 5`). High precision means less noise in the prompt.
2. **Recall@5:** Did at least one relevant chunk appear anywhere in the Top 5? (`1.0` if yes, `0.0` if no, averaged over the 20 answerable questions).
3. **MRR (Mean Reciprocal Rank):** How high up in the Top 5 did the *first* relevant chunk appear? (`1/rank`, so rank 1 = `1.0`, rank 2 = `0.5`, averaged across questions).
4. **Average Relevant Similarity Score:** Average cosine similarity of relevant chunks retrieved for answerable questions.
5. **Average Maximum OOS Similarity Score:** For the 5 out-of-scope questions, what was the highest similarity score returned? Monitoring this helps later when choosing a similarity threshold to reject irrelevant queries.

**Latest Fresh Stage 1 Results (`evaluation/reports/chunking_comparison.csv`):**

| Configuration | Chunks | Indexing Time | Precision@5 | Recall@5 | MRR | Avg Relevant Score | Avg Max OOS Score |
|---|---:|---:|---:|---:|---:|---:|---:|
| **A (`300/50`)** | 140 | 4.29s | **0.40** | 1.00 | 0.975 | 0.7228 | 0.5261 |
| **B (`500/100`)** | 103 | 4.19s | 0.31 | 1.00 | 0.975 | 0.7311 | 0.5265 |
| **C (`800/150`)** | 96 | 2.12s | 0.29 | 1.00 | 0.975 | 0.7340 | 0.5265 |
| **D (`1000/200`)** | 96 | 2.13s | 0.29 | 1.00 | 0.975 | 0.7340 | 0.5265 |

- **What this tells us:** All 4 configs found relevant context (`Recall@5 = 1.00`, `MRR = 0.975`), and **A (`300/50`)** had the cleanest Top-5 results (`Precision@5 = 0.40`).
- **What this does NOT prove:** It does *not* prove which configuration produces better final LLM answers — that required Stage 2.

---

## 6. Stage 2 – Answer Generation Evaluation

We took the **Top 2** retrieval configurations (**A** and **B**) into Stage 2. **C** and **D** were excluded because they had the lowest `Precision@5` (`0.29`) and didn't even split most slides (`96` chunks = 1 per page).

- **How Answers Were Generated:** The Top-5 retrieved chunks (with `[Source: filename, Page X]`) were passed into an identical strict grounding prompt (`temperature = 0.0`, Gemini Flash-Lite) instructing the LLM to answer *only* from context, cite sources inline, or reply `"I could not find this information in the uploaded documents."`.
- **Key-Point Completeness:** Each answerable question has atomic `expected_key_points` (e.g., `["XCON", "DEC", "$25 million"]`). Completeness = `matched_key_points / total_key_points`.
- **Classifications:**
  - `correct`: Completeness = `1.0` and all matched key points are supported by retrieved context.
  - `partially_correct`: `0 < completeness < 1.0` (some key points present, some missing).
  - `incorrect`: `completeness == 0` (or OOS question answered instead of using fallback).
  - `unsupported_claim`: Matched key point is missing from retrieved context (potential hallucination).
  - `api_error`: LLM request failed after retries.
  - `needs_manual_review`: Ambiguous paraphrase detected; flagged for human verification.
- **Sentence Grounding Ratio:** Fraction of substantive answer sentences whose content words overlap with the retrieved Top-5 chunks. *Important:* Lexical overlap does **not** prove full semantic truthfulness (an answer can reuse words from context in a wrong logical relation).
- **Citation Validity:** Fraction of `[filename, Page X]` citations in the answer that actually exist in the retrieved Top-5 chunks.
- **OOS Fallback Accuracy:** Fraction of the 5 out-of-scope questions where the LLM properly refused to answer using the fallback phrase.

**Latest Verified `v2.1` Results (`evaluation/reports/chunking_comparison_v2_1.json`):**

| Metric | A (`300/50`) | B (`500/100`) |
|---|---:|---:|
| **Paired Completeness (18 questions)** | **`95.37%`** | `90.28%` |
| **Valid Answers** | `19 / 20` | `19 / 20` |
| **Completeness (Valid 19 Only)** | **`95.61%`** | `89.04%` |
| **Completeness (All 20)** | **`90.83%`** | `84.58%` |
| **Correct Answers** | **`17`** | `14` |
| **Partially Correct** | `2` | `5` |
| **Incorrect** | `0` | `0` |
| **Sentence Grounding Ratio** | **`94.51%`** | `91.67%` |
| **Citation Validity** | `100.00%` | `100.00%` |
| **OOS Fallback Accuracy** | `5 / 5` | `5 / 5` |

**Why `Q11` and `Q17` Were Excluded in the Paired Comparison:**
In the fresh rerun, **A** hit 1 transient API error on **`Q17`**, and **B** hit 1 transient API error on **`Q11`**. Counting an API outage as `0%` completeness would unfairly penalize whichever config happened to hit a rate-limit/network blip. Excluding both `Q11` and `Q17` from **both** A and B leaves **18 identical questions** for a true apples-to-apples comparison.

---

## 7. Evaluator Development and Validation

- **Why a Custom Evaluator (`evaluation/answer_evaluator.py`)?** The initial v1 exact-substring matcher caused **false negatives** whenever the LLM paraphrased accurately (e.g., `"do not improve with experience"` vs `"no improvement over time"`).
- **How `answer_evaluator.py` Works:**
  1. **Normalized exact match** (`exact_normalized`): Strips markdown/quotes/contractions and checks exact substring.
  2. **Lexical/stem match** (`lexical_stem`): Tokenizes, removes stop-words, stems suffixes (e.g., `dropping` -> `drop`), and checks token overlap.
  3. **Ambiguous paraphrase flagging** (`ambiguous_paraphrase_review`): Instead of silently auto-accepting partial/paraphrased matches (which would create false positives), it flags them for human review.
- **LaTeX Tokenization Fix:** In `Q20`, Exp A wrote `$K$` and `$K-1$` while the key points said `K equal parts` and `K-1 folds`. Updating `normalize_text()` and `tokenize_content()` stripped `$...$` math delimiters and split hyphenated terms (`K-1` -> `k`, `1`), resolving `Q20` naturally to `correct (1.0)`.
- **Transparent Human Review (`evaluation/configs/human_review_decisions.json`):**
  - **`Q07`:** Accepted `"do not improve with experience"` for `"no improvement over time"` (verified on Lecture 3 p.20 & p.30), while keeping `"manual rules"` marked missed (`2/3 = 0.6667` in A & B).
  - **`Q17`:** Rejected `"shared information"` in B because the answer only stated `"mutual information"` (`2/3 = 0.6667` in B; `Q17` was `api_error` in A).
  - **`Q20`:** Resolved automatically by the LaTeX tokenization fix (`1.0` in A & B).
- **`Q05` `$25 million` Currency False Positive & Fix:**
  - *Symptom:* Exp A answered `"XCON saved $25 million for DEC..."` and chunk #2 literally contained `"Saved $25 million for DEC."`, yet `v2.1` flagged `unsupported_claim`.
  - *Root Cause:* When retrieved chunks were joined, two `$25 million` strings on the same line matched `_LATEX_INLINE_RE = r"\$([^$\n]+?)\$"` as if everything between them were LaTeX math, stripping `$` into `25 million` while the key point remained `$25 million`.
  - *Fix:* Tightened `_LATEX_INLINE_RE` with a negative lookahead so currency amounts (`$25`, `$25.50`) are preserved as currency while `$K$` / `$K-1$` still strip delimiters.
  - *Safety Tests:* Added unit tests in `backend/tests/unit/test_answer_evaluator.py` verifying that `$25 million` passes when present across chunks/punctuation, **and** still fails as `unsupported_claim` if the context only says `"25 deployments"` without `$25 million`.
- **Notebook Cell 28 & Cells 34/36 Fixes:**
  - **Cell 28 Bug:** `paired_b` mistakenly looped over `(eval_a + eval_b)` (36 items) instead of `eval_b` (18 items), inflating B's paired score to `92.82%` (the average of A's `95.37%` and B's `90.28%`). Fixed to `eval_b` -> true **`90.28%`**.
  - **Cells 34 & 36 Hardcoded Strings:** Replaced hardcoded `"valid 18"` / `"paired_18"` with dynamic counts (`valid_answerable_count`, `len(paired_a)`, `len(paired_b)`) so future reruns stay accurate regardless of which questions hit API errors.
- **Why Validation Matters:** Without auditing the evaluator and notebook, we would have trusted inflated or false-positive metrics and selected the wrong chunking configuration.

---

## 8. Final Configuration Selection

**Selected Configuration:** **Configuration A (`CHUNK_SIZE = 300` characters, `CHUNK_OVERLAP = 50` characters)**.

- **Better `Precision@5`:** `0.40` vs `0.31` (B).
- **Equal `Recall@5` and `MRR`:** Both `1.00` and `0.975`.
- **Better Paired Completeness:** **`95.37%`** vs **`90.28%`** (`+5.09` pp).
- **More Correct Answers:** **`17`** vs **`14`** (out of 19 valid each).
- **Better Sentence Grounding Ratio:** **`94.51%`** vs **`91.67%`**.
- **Concrete `Q05` Example:** In `Q05`, A's `300/50` chunks retrieved the `"Saved $25 million for DEC."` chunk in Top-5 (`correct`, `1.0`), whereas B's `500/100` chunks missed that chunk in Top-5 and answered only `"XCON"` (`partially_correct`, `0.3333`).
- **Trade-off:** A creates `140` chunks vs `103` for B (`+37` chunks; indexing time `4.29s` vs `4.19s`), which is negligible for our system.
- **Scope Limitation:** This proves `300/50` is best for our tested slide-style ML PDFs (~246 chars/slide) and 25-question benchmark — **not** universally optimal for long dense textbooks or legal documents.

---

## 9. Final Phase 2.3 Outputs (Verified in Repository)

| File / Folder | Type | Role |
|---|---|---|
| `evaluation/phase_2_3_chunking_evaluation.ipynb` | Notebook | Runs Stage 1 (A/B/C/D retrieval) and Stage 2 (A/B LLM generation) using Gemini + Qdrant + SQLite cache. |
| `evaluation/phase_2_3_v2_evaluator.ipynb` | Notebook | Runs offline `v2.1` hybrid evaluation, paired comparison, and generates `*_v2_1.*` reports. |
| `evaluation/answer_evaluator.py` | Reusable Python Module | Implements normalized/stem matching, LaTeX/currency tokenization, grounding, citation checks, and classification. |
| `evaluation/reevaluate_v2.py` *(also `reevaluate_v2.ipynb`)* | Reusable Script & Notebook | Runs offline `v2` re-evaluation over saved `chunking_comparison.json` outputs. |
| `evaluation/configs/chunking_candidates.json` | Config | Defines candidates A (`300/50`), B (`500/100`), C (`800/150`), D (`1000/200`). |
| `evaluation/configs/human_review_decisions.json` | Config | Stores transparent manual-review overrides/rejections (`Q07`, `Q17`). |
| `evaluation/datasets/ml_eval_dataset.json` | Dataset (v1) | Original 25-question benchmark preserved untouched. |
| `evaluation/datasets/ml_eval_dataset_v2.json` | Dataset (v2) | Validated 25-question benchmark *(located under `evaluation/datasets/`, not `evaluation/ml_eval_dataset_v2.json`)*. |
| `evaluation/reports/` | Reports | Stores v1 (`chunking_comparison.*`), v2 (`*_v2.*`), and v2.1 (`*_v2_1.*`) CSV/JSON/Markdown outputs. |
| `evaluation/cache/` | Cache | Stores `embeddings.db` (SQLite cache of Gemini embedding vectors). |
| `docs/chunking-evaluation.md` | Documentation | Concise Phase 2.3 summary and final decision record (`300/50`). |

---

## 10. Connection Between Phase 2.3 and Phase 2.4

- **Carried into Phase 2.4:** The validated settings **`CHUNK_SIZE = 300`** and **`CHUNK_OVERLAP = 50`**, `gemini-embedding-001` (`768` dims + L2 normalization), `RETRIEVAL_DOCUMENT` / `RETRIEVAL_QUERY`, and `Distance.COSINE` in Qdrant will move into `backend/app/core/config.py` and the production ingestion service.
- **Left Behind in `evaluation/`:** The 25-question dataset, `answer_evaluator.py`, SQLite experiment cache, temporary per-candidate Qdrant collections, and evaluation notebooks are **experimentation tools only** and must not be copied into production ingestion.
- **What Phase 2.4 Will Do Differently:** Instead of manually running a notebook on 2 local sample PDFs, Phase 2.4 will automatically trigger whenever a user uploads a PDF through the FastAPI backend — fetching the file from Supabase Storage, extracting text, chunking with `300/50`, embedding in batches, upserting vectors with document metadata into the production Qdrant collection, and updating the PostgreSQL document status (`UPLOADED -> PROCESSING -> INDEXED` or `FAILED`).

---

## End-to-End Phase 2.3 Flow Diagram

```
[Sample PDFs (96 pages)]
        │
        ▼
[Split with A(300/50), B(500/100), C(800/150), D(1000/200)]
        │
        ▼
[Embed via gemini-embedding-001 (768d + L2 Norm) <-> SQLite Cache]
        │
        ▼
[Store in Isolated Qdrant Collections (COSINE)]
        │
        ▼
[Stage 1: Top-5 Retrieval Eval (25 Qs)] ──► Precision@5, Recall@5, MRR
        │
        ├──► Drop C & D (lowest Precision@5 = 0.29)
        ▼
[Stage 2: LLM Answer Generation (A vs B, temp=0.0)]
        │
        ▼
[Offline v2.1 Hybrid Evaluator + Human Review + Unit Tests]
        │
        ▼
[Decision: Select Configuration A (300 chars / 50 overlap)] ──► Ready for Phase 2.4
```

## What I Learned from Phase 2.3

1. Chunk size directly impacts whether key facts (like `$25 million` in `Q05`) appear in Top-5 retrieval.
2. Retrieval metrics (`Recall@5`, `MRR`) alone are not enough — you must also evaluate final generated answers.
3. Naive keyword matching misjudges valid paraphrases, math notation, and currency symbols; evaluators themselves must be audited and unit-tested.
4. Fair comparisons require excluding shared API failures (`paired_18_completeness`) rather than letting transient network errors distort results.

## Glossary of Key RAG Terms

- **Chunk:** A small piece of text split from a larger document for retrieval.
- **Chunk Overlap:** Characters shared between consecutive chunks so context isn't cut in half.
- **Embedding:** A numeric vector representing the semantic meaning of text.
- **L2 Normalization:** Scaling a vector so its total length equals `1.0`.
- **Cosine Similarity:** A similarity score based on the angle between two vectors.
- **Top-K:** The top `K` (here `5`) highest-scoring chunks returned by vector search.
- **Precision@5 / Recall@5 / MRR:** Measures of how clean (`Precision`), complete (`Recall`), and highly ranked (`MRR`) retrieved chunks are.
- **Grounding:** Ensuring the LLM's answer is directly supported by retrieved context rather than invented.
- **Out-of-Scope (OOS) Fallback:** Safely refusing to answer when the uploaded documents lack the required information.

## Completed vs. Waiting for Phase 2.4

- **Completed:** Chunking experiments (`A`–`D`), Stage 1 retrieval evaluation, Stage 2 answer evaluation (`A` vs `B`), `v2.1` hybrid evaluator fixes & unit tests (`31/31` passing), and official selection of **Configuration A (`300 / 50`)**.
- **Waiting for Phase 2.4:** Building the automated FastAPI ingestion pipeline (background/async PDF extraction, `300/50` chunking, Gemini embedding, production Qdrant indexing, and PostgreSQL status lifecycle).
