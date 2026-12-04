# Evaluation Module (Sub-Phase 2.3 — Chunking Evaluation)

This directory contains the Sub-Phase 2.3 interactive chunking evaluation workflow and datasets.

## Contents
- `phase_2_3_chunking_evaluation.ipynb`: Cell-by-cell Jupyter Notebook for PDF extraction, cleaning, chunking experiments (A–D), normalization-aware embedding caching, temporary Qdrant indexing, Stage 1 retrieval evaluation, Stage 2 answer evaluation, and report export.
- `configs/chunking_candidates.json`: Candidate `(chunk_size, chunk_overlap)` configurations in characters.
- `datasets/ml_eval_dataset.json`: 25 fixed evaluation questions (20 answerable + 5 out-of-scope) grounded in `evaluation/sample_pdfs/`.
- `sample_pdfs/`: Input text-based PDFs used for experimentation.
- `cache/`: Gitignored persistent SQLite embedding cache (`embeddings.db`).
- `reports/`: Persistent CSV/JSON experiment reports saved before temporary Qdrant collections are cleaned up.

## How to Run
1. Ensure local Qdrant (`qdrant.exe`) is running on `localhost:6333`.
2. Ensure `GEMINI_API_KEY` is set in `backend/.env`.
3. Open `evaluation/phase_2_3_chunking_evaluation.ipynb` in VS Code / Antigravity, select the `backend/.venv` Python kernel, and run the cells step by step.
