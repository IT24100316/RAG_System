# Phase 6.2 — Performance Testing

## 1. Objective

Measure client-observed latency, throughput, reliability, and local resource utilization across the **Node.js API Gateway** under controlled concurrency (`1`, `5`, and `10` concurrent users) without modifying the RAG architecture, Phase 3 locked configuration, or evaluation datasets.

---

## 2. Files Created

| File | Purpose |
| --- | --- |
| `evaluation/performance_eval.py` | Async `httpx` performance benchmark runner, percentile/throughput/reliability aggregator, `psutil` resource sampler, and JSON/CSV exporter |
| `backend/python-ai/tests/unit/test_phase6_performance_eval.py` | Unit tests using mocked `httpx.MockTransport` (concurrency bounds, percentile math, error preservation, resource sampling, report export) |
| `evaluation/reports/phase6_2_smoke_performance_eval.json` / `.csv` | Low-volume `c=1` smoke benchmark report |
| `evaluation/reports/phase6_2_performance_eval.json` / `.csv` | Controlled `1 / 5 / 10` concurrency benchmark report |

---

## 3. Tested Architecture & Endpoints

All benchmarks ran through the user-facing **Node.js API Gateway** (`http://127.0.0.1:8000`) backed by **Python FastAPI** (`127.0.0.1:8001`), local **Qdrant** (`127.0.0.1:6333`), **Supabase PostgreSQL**, and **Google Gemini**:

1. `GET /api/health` (Gateway + PostgreSQL + Python AI + Qdrant health check)
2. `GET /api/conversations?limit=20&offset=0` (Authenticated PostgreSQL list query)
3. `GET /api/conversations/:conversationId` (Authenticated PostgreSQL detail + message query; each concurrent worker uses its own disposable conversation)
4. `POST /api/chat/query` (Stateless Basic RAG: Node → Python `RAGQueryService` → Qdrant + Gemini)
5. `POST /api/agent/query` (Stateless Agentic RAG: Node → Python `MainAgent` → `QueryUnderstanding` → `Planner` → `FullRAGTool` → `AnswerEvaluator` → Qdrant + Gemini)

No automatic retries were performed on failed requests, and all errors/timeouts were preserved in the reports.

---

## 4. Execution Commands

### Unit Tests
```powershell
cd backend\python-ai
$env:DEBUG="false"
.\.venv\Scripts\python.exe -m pytest tests\unit\test_phase6_performance_eval.py
```

### Low-Volume Smoke Benchmark (`c=1`, 2 requests/endpoint)
```powershell
$env:HTTP_PROXY=""; $env:HTTPS_PROXY=""; $env:http_proxy=""; $env:https_proxy=""
.\backend\python-ai\.venv\Scripts\python.exe -m evaluation.performance_eval --api-base-url http://127.0.0.1:8000 --mode smoke --output-prefix phase6_2
```

### Controlled Concurrency Benchmark (`c=1, 5, 10`)
```powershell
$env:HTTP_PROXY=""; $env:HTTPS_PROXY=""; $env:http_proxy=""; $env:https_proxy=""
.\backend\python-ai\.venv\Scripts\python.exe -m evaluation.performance_eval --api-base-url http://127.0.0.1:8000 --mode full --concurrency 1 5 10 --output-prefix phase6_2
```

---

## 5. Verification Results

### Unit Tests
- `tests/unit/test_phase6_performance_eval.py`: **4 passed in 0.56s**
- Complete `backend/python-ai` unit suite (`pytest tests\unit`): **238 passed, 6 warnings in 9.49s**

### Smoke Benchmark (`mode=smoke`, `c=1`)
- All 5 endpoints passed with **0.0% HTTP error rate** (`2/2` HTTP `200` each):
  - `GET /api/health`: `p50=2727.99 ms`, `p95=2733.01 ms`, `0.3666 rps`
  - `GET /api/conversations`: `p50=1011.49 ms`, `p95=1405.05 ms`, `0.9885 rps`
  - `GET /api/conversations/:id`: `p50=709.6 ms`, `p95=837.44 ms`, `1.4092 rps`
  - `POST /api/chat/query`: `p50=4530.26 ms`, `p95=4798.43 ms`, `0.2207 rps`
  - `POST /api/agent/query`: `p50=5629.6 ms`, `p95=5831.73 ms`, `0.1776 rps`

### Controlled Concurrency Benchmark (`mode=full`, `c=1, 5, 10`)

| Scenario | Concurrency | Total / Success / Error | Error Rate | Success RPS | Avg (ms) | p50 (ms) | p95 (ms) | p99 (ms) | Status Codes |
| --- | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| `health_c1` | 1 | 10 / 10 / 0 | 0.0000 | 0.3675 | 2720.80 | 2717.75 | 2739.76 | 2739.78 | `200: 10` |
| `conversations_list_c1` | 1 | 10 / 10 / 0 | 0.0000 | 3.2765 | 305.12 | 292.55 | 369.82 | 418.82 | `200: 10` |
| `conversation_detail_c1` | 1 | 10 / 10 / 0 | 0.0000 | 1.6543 | 604.42 | 575.56 | 732.73 | 830.01 | `200: 10` |
| `chat_basic_rag_c1` | 1 | 5 / 5 / 0 | 0.0000 | 0.2399 | 4168.97 | 4184.46 | 4341.68 | 4365.90 | `200: 5` |
| `agent_rag_c1` | 1 | 5 / 5 / 0 | 0.0000 | 0.1434 | 6973.43 | 6404.15 | 9493.31 | 10030.43 | `200: 5` |
| `health_c5` | 5 | 15 / 15 / 0 | 0.0000 | 1.5454 | 3134.31 | 2975.19 | 3760.86 | 3762.98 | `200: 15` |
| `conversations_list_c5` | 5 | 15 / 15 / 0 | 0.0000 | 6.8927 | 642.51 | 441.93 | 1610.35 | 1646.10 | `200: 15` |
| `conversation_detail_c5` | 5 | 15 / 15 / 0 | 0.0000 | 6.6491 | 692.88 | 603.02 | 944.01 | 1032.48 | `200: 15` |
| `chat_basic_rag_c5` | 5 | 5 / 5 / 0 | 0.0000 | 1.0597 | 4575.52 | 4629.33 | 4707.37 | 4715.89 | `200: 5` |
| `agent_rag_c5` | 5 | 5 / 5 / 0 | 0.0000 | 0.5375 | 7624.10 | 8311.40 | 9229.52 | 9285.70 | `200: 5` |
| `health_c10` | 10 | 30 / 30 / 0 | 0.0000 | 3.0438 | 3135.87 | 3026.14 | 3949.80 | 4182.48 | `200: 30` |
| `conversations_list_c10` | 10 | 30 / 25 / 5 | 0.1667 | 12.2818 | 369.64 | 299.33 | 458.57 | 1306.32 | `200: 25, 500: 5` |
| `conversation_detail_c10` | 10 | 30 / 30 / 0 | 0.0000 | 14.8779 | 607.55 | 582.37 | 780.78 | 847.23 | `200: 30` |
| `chat_basic_rag_c10` | 10 | 10 / 0 / 10 | 1.0000 | 0.0000 | — | — | — | — | `502: 10` |
| `agent_rag_c10` | 10 | 10 / 10 / 0 | 0.0000 | 0.6968 | 9644.52 | 9651.19 | 14348.40 | 14349.84 | `200: 10` |

### Resource Snapshots (`psutil`)
- **Baseline (`full`):** Host CPU `25.5%`, Host RAM `84.2%` (`13544.2 MB` used); Node RSS `82.81 MB` (1 proc), Python RSS `169.18 MB` (2 procs), Qdrant RSS `70.6 MB` (1 proc).
- **Post-run (`full`):** Host CPU `16.7%`, Host RAM `84.3%` (`13566.54 MB` used); Node RSS `91.39 MB` (1 proc), Python RSS `183.57 MB` (2 procs), Qdrant RSS `75.83 MB` (1 proc).

---

## 6. Observed Bottlenecks, Latency Separation & Limitations

1. **Estimated Internal vs. Gemini Latency:** Public Node Gateway responses do not expose per-span Gemini timings. Comparing PostgreSQL-only endpoints (`GET /api/conversations` ~`305–643 ms` avg) against RAG endpoints (`POST /api/chat/query` ~`4.17–4.58 s` avg; `POST /api/agent/query` ~`6.97–9.64 s` avg) shows that external Gemini embedding/LLM calls dominate end-to-end RAG latency (~`3.5–9+ s` per request).
2. **Gemini Free-Tier Rate Limit (`chat_basic_rag_c10`, 10/10 HTTP `502`):** Python AI logs recorded `GenerateRequestsPerMinutePerProjectPerModel-FreeTier` quota exhaustion (`15` RPM on `gemini-3.5-flash-lite`) when `c=10` Basic RAG requests fired immediately after `c=1` and `c=5`.
3. **Supabase Session Pooler Limit (`conversations_list_c10`, 5/30 HTTP `500`):** Node API logs recorded `FATAL: (EMAXCONNSESSION) max clients reached in session mode - max clients are limited to pool_size: 15` under 10 concurrent DB requests alongside active connection pools.
4. **Timeout Count:** `0` client timeouts occurred across all 205 full-benchmark requests and 10 smoke-benchmark requests.

---

## 7. Cleanup & Safety Confirmation

- All 11 disposable `phase62-perf-*` test users and their disposable conversations were deleted after the benchmarks (`users: 9`, `documents: 1`, `conversations: 0`, `messages: 0`).
- All temporary local servers (`qdrant.exe`, `uvicorn`, `node dist/server.js`) were stopped.
- `phase3_holdout_blind.json`, Phase 3 locked configuration (`RAG_TOP_K=5`, `RAG_SCORE_THRESHOLD=0.60`, `LLM_TEMPERATURE=0.0`), and existing Phase 3 reports remain untouched.
