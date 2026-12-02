from unittest.mock import patch

from fastapi.testclient import TestClient

from app.main import app, create_app


def test_app_creates_with_health_route():
    test_app = create_app()
    paths = [route.path for route in test_app.routes]
    assert "/api/health" in paths


def test_health_endpoint_when_dependencies_connected():
    client = TestClient(app)
    with (
        patch(
            "app.services.health_service.check_database_connection",
            return_value={"status": "connected", "detail": "PostgreSQL connection succeeded."},
        ),
        patch(
            "app.services.health_service.check_qdrant_connection",
            return_value={
                "status": "connected",
                "detail": "Qdrant is reachable (0 existing collections).",
                "collection_config": {
                    "collection_name": "document_chunks",
                    "vector_size": 768,
                    "distance_metric": "Cosine",
                },
            },
        ),
    ):
        response = client.get("/api/health")

    assert response.status_code == 200
    payload = response.json()
    assert payload["status"] == "ok"
    assert payload["services"]["backend"]["status"] == "connected"
    assert payload["services"]["postgresql"]["status"] == "connected"
    assert payload["services"]["qdrant"]["status"] == "connected"
    assert payload["services"]["qdrant"]["collection_config"]["collection_name"] == "document_chunks"


def test_health_endpoint_remains_available_when_dependencies_unavailable():
    client = TestClient(app)
    with (
        patch(
            "app.services.health_service.check_database_connection",
            return_value={"status": "unavailable", "detail": "PostgreSQL offline"},
        ),
        patch(
            "app.services.health_service.check_qdrant_connection",
            return_value={
                "status": "unavailable",
                "detail": "Qdrant offline",
                "collection_config": {
                    "collection_name": "document_chunks",
                    "vector_size": 768,
                    "distance_metric": "Cosine",
                },
            },
        ),
    ):
        response = client.get("/api/health")

    assert response.status_code == 200
    payload = response.json()
    assert payload["status"] == "ok"
    assert payload["services"]["backend"]["status"] == "connected"
    assert payload["services"]["postgresql"]["status"] == "unavailable"
    assert payload["services"]["qdrant"]["status"] == "unavailable"
