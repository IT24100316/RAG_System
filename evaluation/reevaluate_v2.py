"""Offline v2 re-evaluation script using saved Phase 2.3 report data.

Reads evaluation/reports/chunking_comparison.json and
evaluation/datasets/ml_eval_dataset_v2.json without making any Gemini API
calls, modifying caches, or touching Qdrant collections.
"""

from __future__ import annotations

import csv
import json
from pathlib import Path
from typing import Any

from answer_evaluator import evaluate_answer


def run_offline_reevaluation(eval_dir: Path | None = None) -> dict[str, Any]:
    base_dir = eval_dir or Path(__file__).resolve().parent
    v1_report = json.loads((base_dir / "reports" / "chunking_comparison.json").read_text(encoding="utf-8"))
    v2_dataset = json.loads((base_dir / "datasets" / "ml_eval_dataset_v2.json").read_text(encoding="utf-8"))

    q_map = {q["id"]: q for q in v2_dataset["questions"]}
    stage1_raw = v1_report["stage1_raw"]
    stage2_answers = v1_report["stage2_answers"]
    v1_summary_map = {row["experiment_id"]: row for row in v1_report["summary"]}

    per_question_v2: dict[str, list[dict[str, Any]]] = {}
    summary_rows: list[dict[str, Any]] = []

    for exp_id in ["A", "B", "C", "D"]:
        v1_row = v1_summary_map[exp_id]
        row: dict[str, Any] = {
            "experiment_id": exp_id,
            "chunk_size": v1_row["chunk_size"],
            "chunk_overlap": v1_row["chunk_overlap"],
            "total_chunks": v1_row["total_chunks"],
            "indexing_time_sec": v1_row["indexing_time_sec"],
            "precision_at_5": v1_row["precision_at_5"],
            "recall_at_5": v1_row["recall_at_5"],
            "mrr": v1_row["mrr"],
            "avg_relevant_score": v1_row["avg_relevant_score"],
            "avg_max_oos_score": v1_row["avg_max_oos_score"],
        }

        if exp_id not in stage2_answers:
            row.update(
                {
                    "stage2_evaluated": False,
                    "valid_answerable_count": 0,
                    "api_error_count": 0,
                    "completeness_all_answerable": None,
                    "completeness_valid_only": None,
                    "correct_count": None,
                    "partially_correct_count": None,
                    "incorrect_count": None,
                    "unsupported_claim_count": None,
                    "needs_manual_review_count": None,
                    "avg_sentence_grounding_ratio": None,
                    "citation_validity_rate": None,
                    "oos_fallback_accuracy": None,
                }
            )
            summary_rows.append(row)
            continue

        retrieved_by_id = {item["id"]: item["retrieved"] for item in stage1_raw[exp_id]}
        answers_by_id = {item["id"]: item["generated_answer"] for item in stage2_answers[exp_id]}

        exp_evals: list[dict[str, Any]] = []
        for q in v2_dataset["questions"]:
            qid = q["id"]
            res = evaluate_answer(
                question_item=q,
                generated_answer=answers_by_id[qid],
                retrieved_chunks=retrieved_by_id[qid],
            )
            res["generated_answer"] = answers_by_id[qid]
            res["expected_answer"] = q["expected_answer"]
            exp_evals.append(res)

        per_question_v2[exp_id] = exp_evals

        answerable_evals = [e for e in exp_evals if e["answerable"]]
        valid_answerable = [e for e in answerable_evals if e["classification"] != "api_error"]
        oos_evals = [e for e in exp_evals if not e["answerable"]]

        all_comp = [
            e["completeness_score"] if e["completeness_score"] is not None else 0.0
            for e in answerable_evals
        ]
        valid_comp = [
            e["completeness_score"]
            for e in valid_answerable
            if e["completeness_score"] is not None
        ]
        grounding_vals = [
            e["grounding_check"]["sentence_grounding_ratio"]
            for e in valid_answerable
            if e["grounding_check"]["sentence_grounding_ratio"] is not None
        ]
        total_cites = sum(e["citation_check"]["cited_count"] for e in valid_answerable)
        valid_cites = sum(e["citation_check"]["valid_count"] for e in valid_answerable)

        counts = {
            lbl: sum(1 for e in answerable_evals if e["classification"] == lbl)
            for lbl in (
                "correct",
                "partially_correct",
                "incorrect",
                "unsupported_claim",
                "api_error",
                "needs_manual_review",
            )
        }

        row.update(
            {
                "stage2_evaluated": True,
                "valid_answerable_count": len(valid_answerable),
                "api_error_count": counts["api_error"],
                "completeness_all_answerable": round(sum(all_comp) / len(all_comp), 4),
                "completeness_valid_only": round(sum(valid_comp) / len(valid_comp), 4) if valid_comp else 0.0,
                "correct_count": counts["correct"],
                "partially_correct_count": counts["partially_correct"],
                "incorrect_count": counts["incorrect"],
                "unsupported_claim_count": counts["unsupported_claim"],
                "needs_manual_review_count": counts["needs_manual_review"],
                "avg_sentence_grounding_ratio": round(sum(grounding_vals) / len(grounding_vals), 4) if grounding_vals else 0.0,
                "citation_validity_rate": round(valid_cites / total_cites, 4) if total_cites else 1.0,
                "oos_fallback_accuracy": round(
                    sum(1 for e in oos_evals if e["classification"] == "correct") / len(oos_evals),
                    4,
                ),
            }
        )
        summary_rows.append(row)

    reports_dir = base_dir / "reports"
    csv_path = reports_dir / "chunking_comparison_v2.csv"
    with open(csv_path, "w", newline="", encoding="utf-8") as f:
        writer = csv.DictWriter(f, fieldnames=list(summary_rows[0].keys()))
        writer.writeheader()
        writer.writerows(summary_rows)

    json_path = reports_dir / "chunking_comparison_v2.json"
    json_path.write_text(
        json.dumps({"summary": summary_rows, "v1_summary_reference": v1_report["summary"]}, indent=2),
        encoding="utf-8",
    )

    per_q_path = reports_dir / "per_question_evaluation_v2.json"
    per_q_path.write_text(json.dumps(per_question_v2, indent=2), encoding="utf-8")

    _write_validation_markdown(reports_dir / "evaluator_validation_report.md", summary_rows, per_question_v2, v1_summary_map, q_map)

    return {
        "summary": summary_rows,
        "per_question": per_question_v2,
    }


def _write_validation_markdown(
    out_path: Path,
    summary_rows: list[dict[str, Any]],
    per_question_v2: dict[str, list[dict[str, Any]]],
    v1_summary_map: dict[str, dict[str, Any]],
    q_map: dict[str, dict[str, Any]],
) -> None:
    lines = [
        "# Phase 2.3 Hybrid Answer Evaluator Validation Report (v2)",
        "",
        "> Generated 100% offline from existing `chunking_comparison.json` and `ml_eval_dataset_v2.json`.",
        "",
        "## 1. Summary Comparison (v1 vs v2)",
        "",
        "| Exp | Size / Overlap | Precision@5 | Recall@5 | MRR | v1 Coverage | v2 Completeness (All 20) | v2 Completeness (Valid Only) | API Errors | Correct | Partial | Manual Review | Sentence Grounding Ratio | Citation Validity | OOS Fallback |",
        "|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|",
    ]
    for r in summary_rows:
        exp = r["experiment_id"]
        v1_cov = v1_summary_map[exp].get("avg_key_point_coverage")
        v1_str = f"{v1_cov:.2%}" if v1_cov is not None else "—"
        if not r["stage2_evaluated"]:
            lines.append(
                f"| {exp} | {r['chunk_size']}/{r['chunk_overlap']} | {r['precision_at_5']} | {r['recall_at_5']} | {r['mrr']} | {v1_str} | — | — | — | — | — | — | — | — | — |"
            )
        else:
            lines.append(
                f"| {exp} | {r['chunk_size']}/{r['chunk_overlap']} | {r['precision_at_5']} | {r['recall_at_5']} | {r['mrr']} | {v1_str} | "
                f"{r['completeness_all_answerable']:.2%} | {r['completeness_valid_only']:.2%} | {r['api_error_count']} | "
                f"{r['correct_count']} | {r['partially_correct_count']} | {r['needs_manual_review_count']} | "
                f"{r['avg_sentence_grounding_ratio']:.2%} | {r['citation_validity_rate']:.2%} | {r['oos_fallback_accuracy']:.2%} |"
            )

    lines.extend(["", "## 2. Items Flagged for Manual Review or API Error", ""])
    for exp_id in ["A", "B"]:
        lines.append(f"### Experiment {exp_id}")
        flagged = [e for e in per_question_v2[exp_id] if e["needs_manual_review"] or e["classification"] == "api_error"]
        if not flagged:
            lines.append("- None")
        for item in flagged:
            lines.append(
                f"- **{item['id']}** (`{item['classification']}`, completeness={item['completeness_score']}): "
                + "; ".join(item["review_reasons"])
            )
        lines.append("")

    out_path.write_text("\n".join(lines), encoding="utf-8")


if __name__ == "__main__":
    result = run_offline_reevaluation()
    for row in result["summary"]:
        if row["stage2_evaluated"]:
            print(
                f"Exp {row['experiment_id']}: all={row['completeness_all_answerable']:.2%}, "
                f"valid_only={row['completeness_valid_only']:.2%}, "
                f"correct={row['correct_count']}, partial={row['partially_correct_count']}, "
                f"review={row['needs_manual_review_count']}, api_err={row['api_error_count']}, "
                f"grounding={row['avg_sentence_grounding_ratio']:.2%}, citations={row['citation_validity_rate']:.2%}"
            )
