from __future__ import annotations

import csv
from contextlib import closing
from datetime import datetime, timezone
import hashlib
import importlib.metadata
import json
import math
from pathlib import Path
import re
import sqlite3
import sys
from typing import Any, Callable, Iterable, Optional, Sequence

from qdrant_client import QdrantClient

SOURCE_COLLECTION_NAME = "eval_chunking_a_300_50"
EXPECTED_SOURCE_CHUNK_COUNT = 140
VALID_SPLITS = ("tuning", "holdout")
VALID_SLICES = (
    "direct",
    "keyword_identifier",
    "paraphrased",
    "multi_chunk",
    "near_domain_oos",
    "far_oos",
)

_TOKEN_RE = re.compile(r"[a-z0-9]+(?:[-_/][a-z0-9]+)*|[a-z0-9]+")


def verify_source_collection_preflight(
    client: QdrantClient,
    *,
    collection_name: str = SOURCE_COLLECTION_NAME,
    expected_count: int = EXPECTED_SOURCE_CHUNK_COUNT,
) -> dict[str, Any]:
    """Strict read-only preflight check on the Phase 2.3 300/50 Qdrant collection."""
    collections = {c.name for c in client.get_collections().collections}
    if collection_name not in collections:
        raise RuntimeError(
            f"Source collection '{collection_name}' does not exist in Qdrant."
        )

    info = client.get_collection(collection_name)
    points_count = getattr(info, "points_count", None)
    if points_count != expected_count:
        raise RuntimeError(
            f"Source collection '{collection_name}' has {points_count} points; expected {expected_count}."
        )

    points = []
    offset = None
    while True:
        batch, offset = client.scroll(
            collection_name=collection_name,
            limit=100,
            offset=offset,
            with_payload=True,
            with_vectors=False,
        )
        points.extend(batch)
        if offset is None:
            break

    if len(points) != expected_count:
        raise RuntimeError(
            f"Scrolled {len(points)} points from '{collection_name}'; expected {expected_count}."
        )

    filenames: set[str] = set()
    for pt in points:
        payload = getattr(pt, "payload", None)
        if not isinstance(payload, dict):
            raise RuntimeError(f"Point {getattr(pt, 'id', '?')} missing payload dict.")
        fname = payload.get("filename")
        page = payload.get("page_number")
        cidx = payload.get("chunk_index")
        text = payload.get("text")
        if not isinstance(fname, str) or not fname.strip():
            raise RuntimeError(f"Point {pt.id} has invalid filename.")
        if isinstance(page, bool) or not isinstance(page, int) or page < 1:
            raise RuntimeError(f"Point {pt.id} has invalid page_number: {page!r}.")
        if isinstance(cidx, bool) or not isinstance(cidx, int) or cidx < 0:
            raise RuntimeError(f"Point {pt.id} has invalid chunk_index: {cidx!r}.")
        if not isinstance(text, str) or not text.strip():
            raise RuntimeError(f"Point {pt.id} has empty text.")
        filenames.add(fname)

    return {
        "collection_name": collection_name,
        "status": str(getattr(info, "status", "unknown")),
        "points_count": points_count,
        "scrolled_count": len(points),
        "metadata_valid": True,
        "filenames": sorted(filenames),
    }


def verify_dataset_integrity(dataset_path: str | Path) -> dict[str, Any]:
    """Validate dataset schema and split isolation returning counts only (never holdout content)."""
    raw = json.loads(Path(dataset_path).read_text(encoding="utf-8"))
    questions = raw.get("questions")
    if not isinstance(questions, list) or not questions:
        raise ValueError("Dataset must contain a non-empty 'questions' list.")

    seen_ids: set[str] = set()
    tuning_ids: set[str] = set()
    holdout_ids: set[str] = set()
    tuning_texts: set[str] = set()
    holdout_texts: set[str] = set()

    per_split: dict[str, int] = {s: 0 for s in VALID_SPLITS}
    per_slice_by_split: dict[str, dict[str, int]] = {
        s: {sl: 0 for sl in VALID_SLICES} for s in VALID_SPLITS
    }

    for q in questions:
        qid = q.get("id")
        split = q.get("split")
        sl = q.get("slice")
        qtext = q.get("question")
        answerable = q.get("answerable")
        rel_ids = q.get("relevant_chunk_ids")

        if not isinstance(qid, str) or not qid.strip():
            raise ValueError(f"Invalid question id: {qid!r}")
        if qid in seen_ids:
            raise ValueError(f"Duplicate question id: {qid}")
        seen_ids.add(qid)

        if split not in VALID_SPLITS:
            raise ValueError(f"Question {qid} has invalid split: {split!r}")
        if sl not in VALID_SLICES:
            raise ValueError(f"Question {qid} has invalid slice: {sl!r}")
        if not isinstance(qtext, str) or not qtext.strip():
            raise ValueError(f"Question {qid} has empty question text.")
        if not isinstance(answerable, bool):
            raise ValueError(f"Question {qid} answerable must be bool.")
        if not isinstance(rel_ids, list):
            raise ValueError(f"Question {qid} relevant_chunk_ids must be a list.")
        if answerable and len(rel_ids) == 0:
            raise ValueError(f"Answerable question {qid} must have >= 1 relevant_chunk_ids.")
        if not answerable and len(rel_ids) != 0:
            raise ValueError(f"OOS question {qid} must have 0 relevant_chunk_ids.")

        norm_text = " ".join(qtext.lower().split())
        if split == "tuning":
            tuning_ids.add(qid)
            tuning_texts.add(norm_text)
        else:
            holdout_ids.add(qid)
            holdout_texts.add(norm_text)

        per_split[split] += 1
        per_slice_by_split[split][sl] += 1

    id_overlap = tuning_ids & holdout_ids
    text_overlap = tuning_texts & holdout_texts
    if id_overlap or text_overlap:
        raise ValueError(
            f"Data leakage detected between tuning and holdout: ids={len(id_overlap)}, texts={len(text_overlap)}"
        )

    return {
        "dataset_name": raw.get("dataset_name"),
        "version": raw.get("version"),
        "total_questions": len(questions),
        "per_split": per_split,
        "per_slice_by_split": per_slice_by_split,
        "zero_overlap_verified": True,
    }


EXPECTED_HOLDOUT_SLICES = {
    "direct": 3,
    "keyword_identifier": 3,
    "paraphrased": 3,
    "multi_chunk": 3,
    "near_domain_oos": 2,
    "far_oos": 2,
}


def validate_blind_holdout(
    holdout_path: str | Path,
    tuning_path: str | Path,
    qdrant_client: QdrantClient,
    *,
    collection_name: str = SOURCE_COLLECTION_NAME,
) -> dict[str, Any]:
    """Structurally validate blind Holdout file without exposing any Holdout content or IDs."""
    hp = Path(holdout_path)
    if not hp.exists():
        raise FileNotFoundError(f"Holdout file not found: {hp}")

    holdout_raw = json.loads(hp.read_text(encoding="utf-8"))
    h_questions = holdout_raw.get("questions")
    if not isinstance(h_questions, list):
        raise ValueError("Holdout 'questions' must be a list.")

    tuning_raw = json.loads(Path(tuning_path).read_text(encoding="utf-8"))
    t_questions = [q for q in tuning_raw.get("questions", []) if q.get("split") == "tuning"]
    tuning_texts = {" ".join(q["question"].lower().split()) for q in t_questions}

    valid_chunk_ids: set[str] = set()
    offset = None
    while True:
        batch, offset = qdrant_client.scroll(
            collection_name=collection_name,
            limit=100,
            offset=offset,
            with_payload=False,
            with_vectors=False,
        )
        valid_chunk_ids.update(str(p.id) for p in batch)
        if offset is None:
            break

    seen_ids: set[str] = set()
    seen_texts: set[str] = set()
    per_slice: dict[str, int] = {sl: 0 for sl in VALID_SLICES}
    missing_chunk_count = 0
    overlap_count = 0

    for q in h_questions:
        qid = q.get("id")
        split = q.get("split")
        sl = q.get("slice")
        qtext = q.get("question")
        exp = q.get("expected_answer")
        answerable = q.get("answerable")
        rel_ids = q.get("relevant_chunk_ids")

        if not isinstance(qid, str) or not qid.strip() or qid in seen_ids:
            raise ValueError("Holdout contains missing or duplicate question id.")
        seen_ids.add(qid)

        if split != "holdout":
            raise ValueError("Holdout entry has invalid split value.")
        if sl not in VALID_SLICES:
            raise ValueError("Holdout entry has invalid slice.")
        if not isinstance(qtext, str) or not qtext.strip():
            raise ValueError("Holdout entry has empty question text.")
        if not isinstance(exp, str) or not exp.strip():
            raise ValueError("Holdout entry has empty expected_answer.")
        if not isinstance(answerable, bool):
            raise ValueError("Holdout entry answerable must be bool.")
        if not isinstance(rel_ids, list) or not all(isinstance(c, str) for c in rel_ids):
            raise ValueError("Holdout entry relevant_chunk_ids must be list[str].")
        if answerable and len(rel_ids) == 0:
            raise ValueError("Answerable Holdout entry must have >= 1 relevant_chunk_ids.")
        if not answerable and len(rel_ids) != 0:
            raise ValueError("OOS Holdout entry must have 0 relevant_chunk_ids.")

        norm_text = " ".join(qtext.lower().split())
        if norm_text in seen_texts or norm_text in tuning_texts:
            overlap_count += 1
        seen_texts.add(norm_text)

        for cid in rel_ids:
            if cid not in valid_chunk_ids:
                missing_chunk_count += 1

        per_slice[sl] += 1

    if len(h_questions) != 16:
        raise ValueError(f"Expected 16 Holdout questions, found {len(h_questions)}.")
    if per_slice != EXPECTED_HOLDOUT_SLICES:
        raise ValueError(f"Unexpected Holdout slice counts: {per_slice}")
    if overlap_count != 0:
        raise ValueError(f"Found {overlap_count} duplicate/overlapping question texts.")
    if missing_chunk_count != 0:
        raise ValueError(f"Found {missing_chunk_count} non-existent chunk IDs.")

    return {
        "file_exists": True,
        "total_questions": len(h_questions),
        "per_slice_counts": per_slice,
        "schema_valid": True,
        "question_ids_unique": True,
        "zero_question_text_overlap": True,
        "all_chunk_ids_exist_in_source": True,
    }


def load_phase3_dataset(
    dataset_path: str | Path,
    *,
    split: str,
) -> list[dict[str, Any]]:
    """Load questions strictly for a single split ('tuning' or 'holdout')."""
    if split not in VALID_SPLITS:
        raise ValueError(f"split must be one of {VALID_SPLITS}, got {split!r}.")
    raw = json.loads(Path(dataset_path).read_text(encoding="utf-8"))
    return [q for q in raw.get("questions", []) if q.get("split") == split]


def compute_retrieval_metrics(
    retrieved_chunk_ids: Sequence[str],
    relevant_chunk_ids: Sequence[str],
    *,
    k_values: Sequence[int] = (3, 5, 8, 10),
) -> dict[str, Any]:
    """Compute binary Precision@K, Recall@K, Hit@K, MRR, and nDCG@K for one answerable query."""
    rel_set = set(relevant_chunk_ids)
    if not rel_set:
        raise ValueError("relevant_chunk_ids must be non-empty for retrieval metrics.")

    max_k = max(k_values)
    # MRR over max_k
    mrr = 0.0
    for idx, cid in enumerate(retrieved_chunk_ids[:max_k], start=1):
        if cid in rel_set:
            mrr = 1.0 / idx
            break

    metrics: dict[str, Any] = {"mrr": round(mrr, 6)}
    for k in k_values:
        if k <= 0:
            raise ValueError("All k values must be positive.")
        top_k = list(retrieved_chunk_ids[:k])
        hits_in_k = sum(1 for cid in top_k if cid in rel_set)
        precision_k = hits_in_k / k
        recall_k = hits_in_k / len(rel_set)
        hit_k = 1.0 if hits_in_k > 0 else 0.0

        dcg = 0.0
        for rank, cid in enumerate(top_k, start=1):
            if cid in rel_set:
                dcg += 1.0 / math.log2(rank + 1)
        ideal_hits = min(len(rel_set), k)
        idcg = sum(1.0 / math.log2(rank + 1) for rank in range(1, ideal_hits + 1))
        ndcg_k = (dcg / idcg) if idcg > 0 else 0.0

        metrics[f"precision_at_{k}"] = round(precision_k, 6)
        metrics[f"recall_at_{k}"] = round(recall_k, 6)
        metrics[f"hit_at_{k}"] = round(hit_k, 6)
        metrics[f"ndcg_at_{k}"] = round(ndcg_k, 6)

    return metrics


def aggregate_retrieval_metrics(
    per_query_metrics: Sequence[dict[str, Any]],
    *,
    k_values: Sequence[int] = (3, 5, 8, 10),
) -> dict[str, float]:
    """Average per-query retrieval metrics across a list of answerable queries."""
    if not per_query_metrics:
        return {}
    keys = ["mrr"]
    for k in k_values:
        keys.extend(
            [f"precision_at_{k}", f"recall_at_{k}", f"hit_at_{k}", f"ndcg_at_{k}"]
        )
    n = len(per_query_metrics)
    return {
        key: round(sum(float(row[key]) for row in per_query_metrics) / n, 4)
        for key in keys
    }


def tokenize_for_bm25(text: str) -> list[str]:
    """Deterministic identifier-preserving tokenizer for BM25 and sparse retrieval."""
    if not isinstance(text, str) or not text.strip():
        return []
    lowered = text.lower()
    raw_tokens = _TOKEN_RE.findall(lowered)
    tokens: list[str] = []
    for tok in raw_tokens:
        tokens.append(tok)
        if any(sep in tok for sep in ("-", "_", "/")):
            parts = [p for p in re.split(r"[-_/]", tok) if p]
            if len(parts) > 1:
                tokens.extend(parts)
    return tokens


class BM25OkapiReference:
    """Pure-Python BM25Okapi-compatible reference scorer for isolated evaluation."""

    def __init__(
        self,
        corpus_tokens: Sequence[Sequence[str]],
        *,
        k1: float = 1.5,
        b: float = 0.75,
        epsilon: float = 0.25,
    ):
        self.k1 = k1
        self.b = b
        self.epsilon = epsilon
        self.corpus_size = len(corpus_tokens)
        self.doc_freqs: list[dict[str, int]] = []
        self.idf: dict[str, float] = {}
        self.doc_len: list[int] = []

        if self.corpus_size == 0:
            self.avgdl = 0.0
            return

        nd: dict[str, int] = {}
        total_len = 0
        for doc in corpus_tokens:
            self.doc_len.append(len(doc))
            total_len += len(doc)
            freqs: dict[str, int] = {}
            for word in doc:
                freqs[word] = freqs.get(word, 0) + 1
            self.doc_freqs.append(freqs)
            for word in freqs:
                nd[word] = nd.get(word, 0) + 1

        self.avgdl = total_len / self.corpus_size
        idf_sum = 0.0
        negative_idfs: list[str] = []
        for word, freq in nd.items():
            idf_val = math.log(self.corpus_size - freq + 0.5) - math.log(freq + 0.5)
            self.idf[word] = idf_val
            idf_sum += idf_val
            if idf_val < 0:
                negative_idfs.append(word)

        average_idf = idf_sum / len(self.idf) if self.idf else 0.0
        eps = self.epsilon * average_idf
        for word in negative_idfs:
            self.idf[word] = eps

    def get_scores(self, query_tokens: Sequence[str]) -> list[float]:
        if self.corpus_size == 0:
            return []
        scores = [0.0] * self.corpus_size
        avgdl = self.avgdl if self.avgdl > 0 else 1.0
        for q in query_tokens:
            if q not in self.idf:
                continue
            q_idf = self.idf[q]
            for idx, freqs in enumerate(self.doc_freqs):
                tf = freqs.get(q, 0)
                if tf == 0:
                    continue
                dl = self.doc_len[idx]
                denom = tf + self.k1 * (1.0 - self.b + self.b * (dl / avgdl))
                scores[idx] += q_idf * ((tf * (self.k1 + 1.0)) / denom)
        return scores


class EmbeddingCacheClient:
    """SQLite-backed query embedding cache wrapping evaluation/cache/embeddings.db."""

    def __init__(
        self,
        db_path: str | Path,
        *,
        embed_fn: Optional[Callable[[str], list[float]]] = None,
        model_id: str = "gemini-embedding-001",
        task_type: str = "RETRIEVAL_QUERY",
        output_dimensionality: int = 768,
        normalization_policy: str = "l2_unit",
    ):
        self.db_path = Path(db_path)
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self.embed_fn = embed_fn
        self.model_id = model_id
        self.task_type = task_type
        self.output_dimensionality = output_dimensionality
        self.normalization_policy = normalization_policy
        self.cache_hits = 0
        self.api_calls = 0
        self._ensure_table()

    def _ensure_table(self) -> None:
        with closing(sqlite3.connect(self.db_path)) as conn:
            conn.execute(
                """
                CREATE TABLE IF NOT EXISTS embedding_cache (
                    cache_key TEXT PRIMARY KEY,
                    model_id TEXT NOT NULL,
                    task_type TEXT NOT NULL,
                    output_dimensionality INTEGER NOT NULL,
                    normalization_policy TEXT NOT NULL,
                    vector_json TEXT NOT NULL,
                    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
                )
                """
            )
            conn.commit()

    def _make_key(self, text: str) -> str:
        cleaned = " ".join(text.strip().split())
        raw = (
            f"{self.model_id}|{self.task_type}|{self.output_dimensionality}|"
            f"{self.normalization_policy}|{cleaned}"
        )
        return hashlib.sha256(raw.encode("utf-8")).hexdigest()

    def get_or_embed_query(self, query_text: str) -> list[float]:
        key = self._make_key(query_text)
        with closing(sqlite3.connect(self.db_path)) as conn:
            row = conn.execute(
                "SELECT vector_json FROM embedding_cache WHERE cache_key = ?",
                (key,),
            ).fetchone()
            if row is not None:
                self.cache_hits += 1
                return json.loads(row[0])

        if self.embed_fn is None:
            raise RuntimeError(
                f"Cache miss for query {query_text!r} and no embed_fn was provided."
            )

        vector = list(self.embed_fn(query_text))
        self.api_calls += 1
        with closing(sqlite3.connect(self.db_path)) as conn:
            conn.execute(
                """
                INSERT OR REPLACE INTO embedding_cache
                (cache_key, model_id, task_type, output_dimensionality, normalization_policy, vector_json)
                VALUES (?, ?, ?, ?, ?, ?)
                """,
                (
                    key,
                    self.model_id,
                    self.task_type,
                    self.output_dimensionality,
                    self.normalization_policy,
                    json.dumps(vector),
                ),
            )
            conn.commit()
        return vector


def save_experiment_report(
    report_dir: str | Path,
    name: str,
    payload: dict[str, Any],
    *,
    csv_rows: Optional[Sequence[dict[str, Any]]] = None,
) -> dict[str, str]:
    """Persist reproducible JSON (and optional CSV) experiment reports with metadata."""
    out_dir = Path(report_dir)
    out_dir.mkdir(parents=True, exist_ok=True)

    enriched = {
        "metadata": {
            "timestamp_utc": datetime.now(timezone.utc).isoformat(),
            "python_version": sys.version.split()[0],
            "qdrant_client_version": importlib.metadata.version("qdrant-client"),
            "google_genai_version": importlib.metadata.version("google-genai"),
        },
        **payload,
    }

    json_path = out_dir / f"{name}.json"
    json_path.write_text(json.dumps(enriched, indent=2), encoding="utf-8")
    paths = {"json": str(json_path)}

    if csv_rows:
        csv_path = out_dir / f"{name}.csv"
        fieldnames = list(csv_rows[0].keys())
        with csv_path.open("w", newline="", encoding="utf-8") as f:
            writer = csv.DictWriter(f, fieldnames=fieldnames)
            writer.writeheader()
            writer.writerows(csv_rows)
        paths["csv"] = str(csv_path)

    return paths
