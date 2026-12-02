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
