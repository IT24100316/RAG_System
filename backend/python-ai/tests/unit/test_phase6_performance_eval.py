"""Unit tests for Phase 6.2 performance testing framework (mocked HTTP transport)."""

from __future__ import annotations

import csv
import json
from pathlib import Path
import sys

import httpx
import pytest

REPO_ROOT = Path(__file__).resolve().parents[4]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from evaluation.performance_eval import (
    RequestSample,
    aggregate_scenario_metrics,
    compute_percentile,
    run_live_performance_benchmark,
    sample_system_resources,
    validate_concurrency_levels,
    write_performance_reports,
)


def test_validate_concurrency_levels_enforces_safe_bounds() -> None:
    assert validate_concurrency_levels([1, 5, 10]) == [1, 5, 10]
    with pytest.raises(ValueError):
        validate_concurrency_levels([0])
    with pytest.raises(ValueError):
        validate_concurrency_levels([1, 15])


def test_compute_percentile_and_aggregate_preserves_errors() -> None:
    values = [10.0, 20.0, 30.0, 40.0, 50.0]
    assert compute_percentile(values, 50.0) == 30.0
    assert compute_percentile(values, 95.0) == 48.0
    assert compute_percentile([], 95.0) is None

    samples = [
        RequestSample(status_code=200, latency_ms=10.0, success=True),
        RequestSample(status_code=200, latency_ms=30.0, success=True),
        RequestSample(status_code=504, latency_ms=5000.0, success=False, timed_out=True),
        RequestSample(status_code=429, latency_ms=50.0, success=False, timed_out=False),
    ]
    agg = aggregate_scenario_metrics(
        name="agent_rag_c5",
        method="POST",
        endpoint="/api/agent/query",
        concurrency=5,
        samples=samples,
        wall_clock_seconds=2.0,
    )
    assert agg["total_requests"] == 4
    assert agg["success_count"] == 2
    assert agg["error_count"] == 2
    assert agg["timeout_count"] == 1
    assert agg["http_error_rate"] == 0.5
    assert agg["successful_rps"] == 1.0
    assert agg["total_rps"] == 2.0
    assert agg["min_ms"] == 10.0
    assert agg["avg_ms"] == 20.0
    assert agg["median_ms"] == 20.0
    assert agg["max_ms"] == 30.0
    assert agg["status_codes"] == {"200": 2, "429": 1, "504": 1}


def test_sample_system_resources_shape() -> None:
    snapshot = sample_system_resources()
    assert "host" in snapshot
    assert "services" in snapshot
    assert set(snapshot["services"].keys()) == {"node", "python", "qdrant"}


@pytest.mark.anyio
async def test_run_live_performance_benchmark_with_mock_transport(tmp_path: Path) -> None:
    deleted_conversations: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        path = request.url.path
        if path == "/api/health":
            return httpx.Response(200, json={"status": "ok"})
        if path == "/api/auth/register":
            return httpx.Response(201, json={"user": {"id": "u1"}})
        if path == "/api/auth/login":
            return httpx.Response(200, json={"access_token": "tok-1"})
        if path == "/api/conversations" and request.method == "POST":
            return httpx.Response(201, json={"conversation": {"id": "conv-1"}})
        if path == "/api/conversations" and request.method == "GET":
            return httpx.Response(200, json={"conversations": [], "total": 0})
        if path == "/api/conversations/conv-1" and request.method == "GET":
            return httpx.Response(200, json={"conversation": {"id": "conv-1"}, "messages": []})
        if path == "/api/conversations/conv-1" and request.method == "DELETE":
            deleted_conversations.append("conv-1")
            return httpx.Response(200, json={"deleted": True})
        if path == "/api/chat/query":
            return httpx.Response(200, json={"answer": "Expert system", "citations": []})
        if path == "/api/agent/query":
            return httpx.Response(429, json={"detail": "Rate limit"})
        return httpx.Response(404, json={"detail": "Not found"})

    transport = httpx.MockTransport(handler)
    result = await run_live_performance_benchmark(
        api_base_url="http://127.0.0.1:8000",
        mode="smoke",
        output_dir=tmp_path,
        prefix="test_perf",
        transport=transport,
    )

    assert deleted_conversations == ["conv-1"]
    scenarios = {s["name"]: s for s in result["report"]["scenarios"]}
    assert scenarios["health_c1"]["success_count"] == 2
    assert scenarios["agent_rag_c1"]["error_count"] == 2
    assert scenarios["agent_rag_c1"]["status_codes"] == {"429": 2}

    json_path = Path(result["reports"]["json"])
    csv_path = Path(result["reports"]["csv"])
    assert json_path.exists()
    assert csv_path.exists()

    parsed = json.loads(json_path.read_text(encoding="utf-8"))
    assert len(parsed["scenarios"]) == 5
    with csv_path.open("r", encoding="utf-8") as handle:
        rows = list(csv.DictReader(handle))
    assert len(rows) == 5
