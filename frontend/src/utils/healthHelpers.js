export const HEALTH_SERVICE_DEFINITIONS = [
  {
    key: "backend",
    label: "Node.js Backend",
    fallbackDetail: "Node.js application backend status unknown.",
  },
  {
    key: "postgresql",
    label: "PostgreSQL Database",
    fallbackDetail: "PostgreSQL database connection status unknown.",
  },
  {
    key: "python_ai",
    label: "Python AI Service",
    fallbackDetail: "Python FastAPI AI service status unknown.",
  },
  {
    key: "qdrant",
    label: "Qdrant Vector Database",
    fallbackDetail: "Qdrant vector database connection status unknown.",
  },
];

export function deriveHealthDisplayState(health) {
  if (!health || health.loading) {
    return {
      overallStatus: "loading",
      headerLabel: "Checking Backend...",
      summaryLabel: "Checking...",
      services: [],
      unavailableLabels: [],
      error: null,
    };
  }

  if (health.error || !health.data) {
    return {
      overallStatus: "error",
      headerLabel: "Backend Unreachable",
      summaryLabel: "Unreachable",
      services: [],
      unavailableLabels: [],
      error: health.error || "Unable to reach the Node.js backend.",
    };
  }

  const rawServices = health.data.services || {};
  const services = HEALTH_SERVICE_DEFINITIONS.map((def) => {
    const raw = rawServices[def.key];
    const isConnected = raw?.status === "connected";
    const detail =
      typeof raw?.detail === "string" && raw.detail.trim()
        ? raw.detail.trim()
        : def.fallbackDetail;

    return {
      key: def.key,
      label: def.label,
      status: isConnected ? "connected" : "unavailable",
      detail,
      collectionConfig: def.key === "qdrant" ? raw?.collection_config || null : null,
    };
  });

  const unavailableLabels = services
    .filter((svc) => svc.status !== "connected")
    .map((svc) => svc.label);

  const isHealthy = health.data.status === "ok" && unavailableLabels.length === 0;

  return {
    overallStatus: isHealthy ? "ok" : "degraded",
    headerLabel: isHealthy ? "System Healthy" : "System Degraded",
    summaryLabel: isHealthy ? "All Systems Connected" : "Degraded",
    services,
    unavailableLabels,
    error: null,
  };
}
