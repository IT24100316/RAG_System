"""Phase 6.2 Performance Testing framework for the Node.js API Gateway.

Measures client-observed HTTP latency (min, avg, median/p50, p95, p99, max),
throughput (successful RPS, total RPS), reliability (HTTP error rate, timeouts,
status-code breakdown), and psutil system/process resource snapshots across
controlled concurrency levels (1, 5, 10).
"""

from __future__ import annotations

import argparse
import asyncio
import csv
from dataclasses import dataclass
from datetime import datetime, timezone
import json
from pathlib import Path
import statistics
import time
from typing import Any
import uuid

import httpx
import psutil

from evaluation.agentic_eval import (
    assert_local_api_base_url,
    assert_safe_dataset_path,
)

REPO_ROOT = Path(__file__).resolve().parent.parent
DEFAULT_DATASET_PATH = REPO_ROOT / "evaluation" / "datasets" / "phase3_eval_dataset.json"
DEFAULT_REPORTS_DIR = REPO_ROOT / "evaluation" / "reports"
MAX_CONCURRENCY = 10
DEFAULT_CONCURRENCY_LEVELS = (1, 5, 10)


@dataclass
class RequestSample:
    """Single HTTP request observation."""

    status_code: int | None
    latency_ms: float
    success: bool
    timed_out: bool = False
    error: str | None = None


def validate_concurrency_levels(levels: list[int] | tuple[int, ...]) -> list[int]:
    """Validate that concurrency levels stay within safe controlled bounds (1..10)."""
    if not levels:
        raise ValueError("At least one concurrency level is required.")
    validated: list[int] = []
    for level in levels:
        if level < 1 or level > MAX_CONCURRENCY:
            raise ValueError(
                f"Unsafe concurrency level {level}. Must be between 1 and {MAX_CONCURRENCY}."
            )
        if level not in validated:
            validated.append(level)
    return validated


def compute_percentile(sorted_values: list[float], percentile: float) -> float | None:
    """Compute linear-interpolated percentile in [0, 100] over sorted values."""
    if not sorted_values:
        return None
    if percentile <= 0:
        return round(sorted_values[0], 2)
    if percentile >= 100:
        return round(sorted_values[-1], 2)
    if len(sorted_values) == 1:
        return round(sorted_values[0], 2)

    rank = (percentile / 100.0) * (len(sorted_values) - 1)
    low_idx = int(rank)
    high_idx = min(low_idx + 1, len(sorted_values) - 1)
    fraction = rank - low_idx
    value = sorted_values[low_idx] + fraction * (
        sorted_values[high_idx] - sorted_values[low_idx]
    )
    return round(value, 2)


def aggregate_scenario_metrics(
    *,
    name: str,
    method: str,
    endpoint: str,
    concurrency: int,
    samples: list[RequestSample],
    wall_clock_seconds: float,
) -> dict[str, Any]:
    """Aggregate latency, throughput, and reliability metrics without hiding errors."""
    total_requests = len(samples)
    success_latencies = sorted(s.latency_ms for s in samples if s.success)
    success_count = len(success_latencies)
    error_count = total_requests - success_count
    timeout_count = sum(1 for s in samples if s.timed_out)

    status_codes: dict[str, int] = {}
    for sample in samples:
        key = str(sample.status_code) if sample.status_code is not None else "exception"
        status_codes[key] = status_codes.get(key, 0) + 1

    safe_wall = max(wall_clock_seconds, 1e-6)
    http_error_rate = round(error_count / total_requests, 4) if total_requests else 0.0

    return {
        "name": name,
        "method": method,
        "endpoint": endpoint,
        "concurrency": concurrency,
        "total_requests": total_requests,
        "success_count": success_count,
        "error_count": error_count,
        "timeout_count": timeout_count,
        "http_error_rate": http_error_rate,
        "wall_clock_seconds": round(wall_clock_seconds, 4),
        "successful_rps": round(success_count / safe_wall, 4),
        "total_rps": round(total_requests / safe_wall, 4),
        "min_ms": round(min(success_latencies), 2) if success_latencies else None,
        "avg_ms": round(statistics.mean(success_latencies), 2)
        if success_latencies
        else None,
        "median_ms": round(statistics.median(success_latencies), 2)
        if success_latencies
        else None,
        "p50_ms": compute_percentile(success_latencies, 50.0),
        "p95_ms": compute_percentile(success_latencies, 95.0),
        "p99_ms": compute_percentile(success_latencies, 99.0),
        "max_ms": round(max(success_latencies), 2) if success_latencies else None,
        "status_codes": status_codes,
    }


def load_grounded_questions(
    dataset_path: Path = DEFAULT_DATASET_PATH,
    *,
    source_filter: str = "AI__ML_lecture_3.pdf",
) -> list[str]:
    """Load answerable questions from the tuning dataset safely."""
    safe_path = assert_safe_dataset_path(dataset_path)
    payload = json.loads(safe_path.read_text(encoding="utf-8"))
    raw_items = payload.get("questions", payload) if isinstance(payload, dict) else payload

    questions: list[str] = []
    for item in raw_items:
        if not item.get("answerable", False):
            continue
        expected_sources = item.get("expected_sources") or []
        if source_filter and source_filter not in expected_sources:
            continue
        q = str(item.get("question", "")).strip()
        if q:
            questions.append(q)
    return questions or ["What are the five key components of an Expert System?"]


def sample_system_resources() -> dict[str, Any]:
    """Sample host CPU/RAM and matching Node/Python/Qdrant process RSS via psutil."""
    vm = psutil.virtual_memory()
    host_cpu = psutil.cpu_percent(interval=0.1)

    service_buckets: dict[str, dict[str, Any]] = {
        "node": {"process_count": 0, "rss_mb": 0.0},
        "python": {"process_count": 0, "rss_mb": 0.0},
        "qdrant": {"process_count": 0, "rss_mb": 0.0},
    }

    for proc in psutil.process_iter(["name", "cmdline", "memory_info"]):
        try:
            name = (proc.info.get("name") or "").lower()
            cmdline = " ".join(proc.info.get("cmdline") or []).lower()
            mem_info = proc.info.get("memory_info")
            rss_mb = (mem_info.rss / (1024 * 1024)) if mem_info else 0.0

            if "qdrant" in name:
                service_buckets["qdrant"]["process_count"] += 1
                service_buckets["qdrant"]["rss_mb"] += rss_mb
            elif name.startswith("node") and ("dist/server.js" in cmdline or "node-api" in cmdline or "server.ts" in cmdline):
                service_buckets["node"]["process_count"] += 1
                service_buckets["node"]["rss_mb"] += rss_mb
            elif name.startswith("python") and ("uvicorn" in cmdline or "app.main:app" in cmdline):
                service_buckets["python"]["process_count"] += 1
                service_buckets["python"]["rss_mb"] += rss_mb
        except (psutil.NoSuchProcess, psutil.AccessDenied, psutil.ZombieProcess):
            continue

    for bucket in service_buckets.values():
        bucket["rss_mb"] = round(bucket["rss_mb"], 2)

    return {
        "captured_at_utc": datetime.now(timezone.utc).isoformat(),
        "host": {
            "cpu_percent": round(host_cpu, 2),
            "memory_percent": round(vm.percent, 2),
            "memory_used_mb": round((vm.total - vm.available) / (1024 * 1024), 2),
            "memory_available_mb": round(vm.available / (1024 * 1024), 2),
        },
        "services": service_buckets,
    }


async def _register_disposable_user_and_conversation(
    client: httpx.AsyncClient,
    index: int,
) -> tuple[str, str]:
    """Register/login a disposable user and create one dedicated conversation."""
    email = f"phase62-perf-{int(time.time())}-{index}-{uuid.uuid4().hex[:6]}@example.local"
    password = f"PerfTest!{uuid.uuid4().hex[:10]}"
    reg = await client.post(
        "/api/auth/register",
        json={"email": email, "password": password, "full_name": f"Phase 6.2 Perf {index}"},
    )
    if reg.status_code not in (200, 201):
        raise RuntimeError(f"Failed to register disposable user {email}: {reg.status_code} {reg.text}")

    login = await client.post(
        "/api/auth/login",
        json={"email": email, "password": password},
    )
    login.raise_for_status()
    token = login.json()["access_token"]

    conv = await client.post(
        "/api/conversations",
        headers={"Authorization": f"Bearer {token}"},
        json={"title": f"Phase 6.2 Perf Conversation {index}"},
    )
    conv.raise_for_status()
    conversation_id = conv.json()["conversation"]["id"]
    return token, conversation_id


async def _execute_one_request(
    client: httpx.AsyncClient,
    method: str,
    endpoint: str,
    *,
    token: str | None = None,
    json_body: dict[str, Any] | None = None,
) -> RequestSample:
    """Execute one HTTP request without automatic retries."""
    headers: dict[str, str] = {}
    if token:
        headers["Authorization"] = f"Bearer {token}"

    t0 = time.perf_counter()
    try:
        response = await client.request(
            method=method,
            url=endpoint,
            headers=headers or None,
            json=json_body,
        )
        latency_ms = (time.perf_counter() - t0) * 1000.0
        return RequestSample(
            status_code=response.status_code,
            latency_ms=latency_ms,
            success=200 <= response.status_code < 300,
        )
    except httpx.TimeoutException as exc:
        latency_ms = (time.perf_counter() - t0) * 1000.0
        return RequestSample(
            status_code=None,
            latency_ms=latency_ms,
            success=False,
            timed_out=True,
            error=str(exc),
        )
    except httpx.HTTPError as exc:
        latency_ms = (time.perf_counter() - t0) * 1000.0
        return RequestSample(
            status_code=None,
            latency_ms=latency_ms,
            success=False,
            timed_out=False,
            error=str(exc),
        )


async def run_concurrent_scenario(
    client: httpx.AsyncClient,
    *,
    name: str,
    method: str,
    concurrency: int,
    total_requests: int,
    request_specs: list[tuple[str, str | None, dict[str, Any] | None]],
) -> dict[str, Any]:
    """Run total_requests bounded by concurrency semaphore and aggregate metrics."""
    semaphore = asyncio.Semaphore(concurrency)
    samples: list[RequestSample] = []

    async def _worker(req_idx: int) -> RequestSample:
        endpoint, token, body = request_specs[req_idx % len(request_specs)]
        async with semaphore:
            return await _execute_one_request(
                client,
                method,
                endpoint,
                token=token,
                json_body=body,
            )

    wall_t0 = time.perf_counter()
    samples = await asyncio.gather(*(_worker(i) for i in range(total_requests)))
    wall_seconds = time.perf_counter() - wall_t0

    base_endpoint = request_specs[0][0]
    if "/api/conversations/" in base_endpoint:
        base_endpoint = "/api/conversations/:conversationId"

    return aggregate_scenario_metrics(
        name=name,
        method=method,
        endpoint=base_endpoint,
        concurrency=concurrency,
        samples=list(samples),
        wall_clock_seconds=wall_seconds,
    )


def write_performance_reports(
    report: dict[str, Any],
    *,
    output_dir: Path = DEFAULT_REPORTS_DIR,
    prefix: str = "phase6_2",
) -> dict[str, Path]:
    """Export JSON and CSV performance reports."""
    output_dir.mkdir(parents=True, exist_ok=True)
    json_path = output_dir / f"{prefix}_performance_eval.json"
    csv_path = output_dir / f"{prefix}_performance_eval.csv"

    json_path.write_text(json.dumps(report, indent=2), encoding="utf-8")

    fieldnames = [
        "name",
        "method",
        "endpoint",
        "concurrency",
        "total_requests",
        "success_count",
        "error_count",
        "timeout_count",
        "http_error_rate",
        "wall_clock_seconds",
        "successful_rps",
        "total_rps",
        "min_ms",
        "avg_ms",
        "median_ms",
        "p50_ms",
        "p95_ms",
        "p99_ms",
        "max_ms",
        "status_codes",
    ]
    with csv_path.open("w", encoding="utf-8", newline="") as handle:
        writer = csv.DictWriter(handle, fieldnames=fieldnames)
        writer.writeheader()
        for row in report.get("scenarios", []):
            flat = dict(row)
            flat["status_codes"] = json.dumps(row.get("status_codes", {}), sort_keys=True)
            writer.writerow({k: flat.get(k) for k in fieldnames})

    return {"json": json_path, "csv": csv_path}


async def run_live_performance_benchmark(
    *,
    api_base_url: str,
    mode: str = "full",
    concurrency_levels: list[int] | tuple[int, ...] = DEFAULT_CONCURRENCY_LEVELS,
    db_requests_per_level: list[int] | None = None,
    rag_requests_per_level: list[int] | None = None,
    dataset_path: Path = DEFAULT_DATASET_PATH,
    output_dir: Path = DEFAULT_REPORTS_DIR,
    prefix: str = "phase6_2",
    transport: httpx.AsyncBaseTransport | None = None,
) -> dict[str, Any]:
    """Execute controlled performance benchmarks through the Node.js API Gateway."""
    base_url = assert_local_api_base_url(api_base_url)
    levels = (
        [1]
        if mode == "smoke"
        else validate_concurrency_levels(list(concurrency_levels))
    )
    questions = load_grounded_questions(dataset_path)

    max_users = max(levels)
    disposable_sessions: list[tuple[str, str]] = []
    scenarios: list[dict[str, Any]] = []

    client_kwargs: dict[str, Any] = {
        "base_url": base_url,
        "timeout": 120.0,
        "trust_env": False,
    }
    if transport is not None:
        client_kwargs["transport"] = transport

    baseline_resources = sample_system_resources()

    async with httpx.AsyncClient(**client_kwargs) as client:
        health_resp = await client.get("/api/health")
        health_resp.raise_for_status()
        health_body = health_resp.json()
        if health_body.get("status") != "ok":
            raise RuntimeError(f"System health is not ok: {health_body}")

        try:
            for idx in range(max_users):
                token, conv_id = await _register_disposable_user_and_conversation(
                    client, idx + 1
                )
                disposable_sessions.append((token, conv_id))

            for level_idx, level in enumerate(levels):
                if mode == "smoke":
                    db_count = 2
                    rag_count = 2
                else:
                    db_count = (
                        db_requests_per_level[level_idx]
                        if db_requests_per_level and level_idx < len(db_requests_per_level)
                        else max(10, level * 3)
                    )
                    rag_count = (
                        rag_requests_per_level[level_idx]
                        if rag_requests_per_level and level_idx < len(rag_requests_per_level)
                        else (5 if level < 10 else 10)
                    )

                active_sessions = disposable_sessions[:level]

                scenarios.append(
                    await run_concurrent_scenario(
                        client,
                        name=f"health_c{level}",
                        method="GET",
                        concurrency=level,
                        total_requests=db_count,
                        request_specs=[("/api/health", None, None)],
                    )
                )

                scenarios.append(
                    await run_concurrent_scenario(
                        client,
                        name=f"conversations_list_c{level}",
                        method="GET",
                        concurrency=level,
                        total_requests=db_count,
                        request_specs=[
                            ("/api/conversations?limit=20&offset=0", tok, None)
                            for tok, _ in active_sessions
                        ],
                    )
                )

                scenarios.append(
                    await run_concurrent_scenario(
                        client,
                        name=f"conversation_detail_c{level}",
                        method="GET",
                        concurrency=level,
                        total_requests=db_count,
                        request_specs=[
                            (f"/api/conversations/{cid}", tok, None)
                            for tok, cid in active_sessions
                        ],
                    )
                )

                scenarios.append(
                    await run_concurrent_scenario(
                        client,
                        name=f"chat_basic_rag_c{level}",
                        method="POST",
                        concurrency=level,
                        total_requests=rag_count,
                        request_specs=[
                            (
                                "/api/chat/query",
                                active_sessions[i % len(active_sessions)][0],
                                {"question": questions[i % len(questions)]},
                            )
                            for i in range(rag_count)
                        ],
                    )
                )

                scenarios.append(
                    await run_concurrent_scenario(
                        client,
                        name=f"agent_rag_c{level}",
                        method="POST",
                        concurrency=level,
                        total_requests=rag_count,
                        request_specs=[
                            (
                                "/api/agent/query",
                                active_sessions[i % len(active_sessions)][0],
                                {"question": questions[i % len(questions)]},
                            )
                            for i in range(rag_count)
                        ],
                    )
                )
        finally:
            for token, conv_id in disposable_sessions:
                try:
                    await client.delete(
                        f"/api/conversations/{conv_id}",
                        headers={"Authorization": f"Bearer {token}"},
                    )
                except Exception:
                    pass

    post_resources = sample_system_resources()

    report = {
        "generated_at_utc": datetime.now(timezone.utc).isoformat(),
        "api_base_url": base_url,
        "mode": mode,
        "concurrency_levels": levels,
        "notes": {
            "timing_scope": "Client-observed HTTP latency measured through Node.js API Gateway using time.perf_counter().",
            "gemini_latency_note": "Gemini API latency is not separately returned by public Node API endpoints; compare DB-only endpoints against /api/chat/query and /api/agent/query for estimated AI overhead.",
            "retries": "No automatic retries are performed on failed requests.",
        },
        "resource_snapshots": {
            "baseline": baseline_resources,
            "post_run": post_resources,
        },
        "scenarios": scenarios,
    }

    report_paths = write_performance_reports(
        report,
        output_dir=output_dir,
        prefix=f"{prefix}_{mode}" if mode == "smoke" else prefix,
    )
    return {
        "report": report,
        "reports": {k: str(v) for k, v in report_paths.items()},
    }


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Phase 6.2 controlled performance benchmark for Node.js API Gateway."
    )
    parser.add_argument(
        "--api-base-url",
        default="http://127.0.0.1:8000",
        help="Local Node API Gateway base URL (localhost or 127.0.0.1 only).",
    )
    parser.add_argument(
        "--mode",
        choices=("smoke", "full"),
        default="full",
        help="smoke runs low-volume c=1 checks; full runs controlled concurrency levels.",
    )
    parser.add_argument(
        "--concurrency",
        nargs="+",
        type=int,
        default=list(DEFAULT_CONCURRENCY_LEVELS),
        help="Controlled concurrency levels (max 10).",
    )
    parser.add_argument(
        "--output-prefix",
        default="phase6_2",
        help="Filename prefix for generated JSON/CSV reports.",
    )
    return parser.parse_args()


def main() -> int:
    args = parse_args()
    result = asyncio.run(
        run_live_performance_benchmark(
            api_base_url=args.api_base_url,
            mode=args.mode,
            concurrency_levels=args.concurrency,
            output_dir=DEFAULT_REPORTS_DIR,
            prefix=args.output_prefix,
        )
    )
    print(json.dumps(result, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
