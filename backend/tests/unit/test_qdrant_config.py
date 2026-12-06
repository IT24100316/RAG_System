from types import SimpleNamespace
from unittest.mock import MagicMock

from qdrant_client import QdrantClient
from qdrant_client.models import Distance

from app.core.config import Settings
from app.services.qdrant_service import (
    check_qdrant_connection,
    get_qdrant_client,
    get_qdrant_collection_config,
)


def test_qdrant_collection_config_and_vector_params():
    settings = Settings(
        QDRANT_COLLECTION_NAME="test_chunks",
        QDRANT_VECTOR_SIZE=768,
        QDRANT_DISTANCE_METRIC="Cosine",
    )
    cfg = get_qdrant_collection_config(settings)
    assert cfg.collection_name == "test_chunks"
    assert cfg.vector_size == 768
    assert cfg.distance_metric == "Cosine"

    vector_params = cfg.to_vector_params()
    assert vector_params.size == 768
    assert vector_params.distance == Distance.COSINE


def test_qdrant_client_initialization():
    settings = Settings(QDRANT_HOST="localhost", QDRANT_PORT=6333)
    client = get_qdrant_client(settings, timeout=1.0)
    assert isinstance(client, QdrantClient)


def test_check_qdrant_connection_reports_connected_with_mock_client():
    mock_client = MagicMock()
    mock_client.get_collections.return_value = SimpleNamespace(collections=[])

    result = check_qdrant_connection(client=mock_client)
    assert result["status"] == "connected"
    mock_client.create_collection.assert_not_called()


def test_check_qdrant_connection_handles_unreachable_qdrant_gracefully():
    mock_client = MagicMock()
    mock_client.get_collections.side_effect = ConnectionError("Connection refused")

    result = check_qdrant_connection(client=mock_client)
    assert result["status"] == "unavailable"
    assert "Qdrant is unreachable" in str(result["detail"])


def _httpx_trust_env(client: QdrantClient) -> bool:
    return client._client.http.client._client.trust_env


def test_qdrant_localhost_and_loopback_hosts_bypass_proxy():
    for host in ("localhost", "127.0.0.1", "::1"):
        settings = Settings(_env_file=None, QDRANT_URL="", QDRANT_HOST=host, QDRANT_PORT=6333)
        client = get_qdrant_client(settings, timeout=1.0)
        assert _httpx_trust_env(client) is False

    for url in ("http://localhost:6333", "http://127.0.0.1:6333", "http://[::1]:6333"):
        settings = Settings(_env_file=None, QDRANT_URL=url)
        client = get_qdrant_client(settings, timeout=1.0)
        assert _httpx_trust_env(client) is False


def test_qdrant_remote_urls_preserve_proxy_behavior():
    cloud_settings = Settings(
        _env_file=None,
        QDRANT_URL="https://example-cluster.cloud.qdrant.io",
        QDRANT_API_KEY="test-key",
    )
    cloud_client = get_qdrant_client(cloud_settings, timeout=1.0)
    assert _httpx_trust_env(cloud_client) is True

    remote_host_settings = Settings(
        _env_file=None,
        QDRANT_URL="",
        QDRANT_HOST="qdrant.internal",
        QDRANT_PORT=6333,
    )
    remote_client = get_qdrant_client(remote_host_settings, timeout=1.0)
    assert _httpx_trust_env(remote_client) is True
