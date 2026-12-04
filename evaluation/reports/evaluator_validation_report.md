# Phase 2.3 Hybrid Answer Evaluator Validation Report (v2)

> Generated 100% offline from existing `chunking_comparison.json` and `ml_eval_dataset_v2.json`.

## 1. Summary Comparison (v1 vs v2)

| Exp | Size / Overlap | Precision@5 | Recall@5 | MRR | v1 Coverage | v2 Completeness (All 20) | v2 Completeness (Valid Only) | API Errors | Correct | Partial | Manual Review | Sentence Grounding Ratio | Citation Validity | OOS Fallback |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| A | 300/50 | 0.4 | 1.0 | 0.975 | 51.08% | 89.17% | 93.86% | 1 | 16 | 1 | 1 | 94.51% | 100.00% | 100.00% |
| B | 500/100 | 0.31 | 1.0 | 0.975 | 41.50% | 82.92% | 87.28% | 1 | 14 | 3 | 2 | 91.67% | 100.00% | 100.00% |
| C | 800/150 | 0.29 | 1.0 | 0.975 | — | — | — | — | — | — | — | — | — | — |
| D | 1000/200 | 0.29 | 1.0 | 0.975 | — | — | — | — | — | — | — | — | — | — |

## 2. Items Flagged for Manual Review or API Error

### Experiment A
- **Q05** (`unsupported_claim`, completeness=1.0): Matched key points not found in retrieved context: ['$25 million']
- **Q07** (`needs_manual_review`, completeness=0.3333): Key point 'no improvement over time': Partial/spread token overlap (50%); flagged for manual paraphrase review instead of auto-accepting.
- **Q17** (`api_error`, completeness=None): LLM generation failed with API error.

### Experiment B
- **Q07** (`needs_manual_review`, completeness=0.3333): Key point 'no improvement over time': Partial/spread token overlap (50%); flagged for manual paraphrase review instead of auto-accepting.
- **Q11** (`api_error`, completeness=None): LLM generation failed with API error.
- **Q17** (`needs_manual_review`, completeness=0.6667): Key point 'shared information': Partial/spread token overlap (50%); flagged for manual paraphrase review instead of auto-accepting.
