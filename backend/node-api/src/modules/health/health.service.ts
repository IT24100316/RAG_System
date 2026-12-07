import {
  createPythonAiClient,
  PythonAiClientError,
  type PythonAiClient,
} from "../../lib/pythonAiClient";

export type ComponentHealthStatus = "connected" | "unavailable";

export interface ComponentStatus {
  status: ComponentHealthStatus;
  detail: string;
}

export interface QdrantCollectionConfig {
  collection_name: string;
  vector_size: number;
  distance_metric: string;
}

export interface QdrantComponentStatus extends ComponentStatus {
  collection_config?: QdrantCollectionConfig | null;
}

export interface HealthResponseBody {
  status: "ok" | "degraded";
  app_name: string;
  environment: string;
  version: string;
  services: {
    backend: ComponentStatus;
    postgresql: ComponentStatus;
    python_ai: ComponentStatus;
    qdrant: QdrantComponentStatus;
  };
}

export interface PythonHealthCheckResult {
  pythonAi: ComponentStatus;
  qdrant: QdrantComponentStatus;
}

export type DatabaseHealthChecker = () => Promise<boolean>;
export type PythonHealthChecker = () => Promise<PythonHealthCheckResult>;

export const DEFAULT_HEALTH_CHECK_TIMEOUT_MS = 3_000;
const APP_NAME = "Advanced Agentic RAG System";
const APP_VERSION = "0.1.0";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseCollectionConfig(value: unknown): QdrantCollectionConfig | null {
  if (!isRecord(value)) {
    return null;
  }
  if (
    typeof value.collection_name === "string" &&
    typeof value.vector_size === "number" &&
    typeof value.distance_metric === "string"
  ) {
    return {
      collection_name: value.collection_name,
      vector_size: value.vector_size,
      distance_metric: value.distance_metric,
    };
  }
  return null;
}

function sanitizeSafeDetail(raw: unknown, fallback: string): string {
  if (typeof raw !== "string") {
    return fallback;
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return fallback;
  }
  if (/postgresql(\+[a-z0-9_]+)?:/i.test(trimmed)) {
    return fallback;
  }
  return trimmed;
}

/**
 * Create a PythonHealthChecker backed by the existing PythonAiClient calling GET /internal/health
 * with a short timeout and safe failure mapping.
 */
export function createPythonHealthChecker(options: {
  pythonAiClient?: PythonAiClient;
  resolvePythonAiClient?: () => PythonAiClient;
  timeoutMs?: number;
} = {}): PythonHealthChecker {
  const timeoutMs = options.timeoutMs ?? DEFAULT_HEALTH_CHECK_TIMEOUT_MS;
  const resolveClient =
    options.resolvePythonAiClient ?? (() => createPythonAiClient());

  return async (): Promise<PythonHealthCheckResult> => {
    let payload: unknown;
    try {
      const client = options.pythonAiClient ?? resolveClient();
      payload = await client.request<unknown>("/internal/health", {
        method: "GET",
        timeoutMs,
      });
    } catch (err) {
      if (err instanceof PythonAiClientError) {
        if (err.code === "PYTHON_AI_TIMEOUT") {
          return {
            pythonAi: {
              status: "unavailable",
              detail: "Python AI service timed out.",
            },
            qdrant: {
              status: "unavailable",
              detail: "Qdrant status unavailable (Python AI service timed out).",
              collection_config: null,
            },
          };
        }
        if (err.code === "PYTHON_AI_UNREACHABLE") {
          return {
            pythonAi: {
              status: "unavailable",
              detail: "Python AI service is unreachable.",
            },
            qdrant: {
              status: "unavailable",
              detail: "Qdrant status unavailable (Python AI service is unreachable).",
              collection_config: null,
            },
          };
        }
      }
      return {
        pythonAi: {
          status: "unavailable",
          detail: "Python AI health check failed.",
        },
        qdrant: {
          status: "unavailable",
          detail: "Qdrant status unavailable (Python AI health check failed).",
          collection_config: null,
        },
      };
    }

    if (!isRecord(payload) || !isRecord(payload.services)) {
      return {
        pythonAi: {
          status: "unavailable",
          detail: "Python AI returned an invalid health response.",
        },
        qdrant: {
          status: "unavailable",
          detail: "Qdrant status unavailable (invalid Python AI health response).",
          collection_config: null,
        },
      };
    }

    const { backend, qdrant } = payload.services;
    if (!isRecord(backend) || typeof backend.status !== "string" || !isRecord(qdrant) || typeof qdrant.status !== "string") {
      return {
        pythonAi: {
          status: "unavailable",
          detail: "Python AI returned an invalid health response.",
        },
        qdrant: {
          status: "unavailable",
          detail: "Qdrant status unavailable (invalid Python AI health response).",
          collection_config: null,
        },
      };
    }

    const pythonConnected = backend.status === "connected";
    const qdrantConnected = qdrant.status === "connected";

    return {
      pythonAi: {
        status: pythonConnected ? "connected" : "unavailable",
        detail: pythonConnected
          ? sanitizeSafeDetail(backend.detail, "Python AI service is running.")
          : sanitizeSafeDetail(backend.detail, "Python AI service is unavailable."),
      },
      qdrant: {
        status: qdrantConnected ? "connected" : "unavailable",
        detail: qdrantConnected
          ? sanitizeSafeDetail(qdrant.detail, "Qdrant is reachable.")
          : sanitizeSafeDetail(qdrant.detail, "Qdrant is unavailable."),
        collection_config: parseCollectionConfig(qdrant.collection_config),
      },
    };
  };
}

export interface HealthStatusOptions {
  checkDb: DatabaseHealthChecker;
  checkPythonHealth: PythonHealthChecker;
  environment?: string;
}

/**
 * Aggregate independent health checks for Node API, PostgreSQL (via Prisma),
 * Python AI backend, and Qdrant (reported by Python /internal/health).
 */
export async function getHealthStatus(
  options: HealthStatusOptions
): Promise<{ httpStatus: number; body: HealthResponseBody }> {
  const [dbHealthy, pythonResult] = await Promise.all([
    options.checkDb().catch(() => false),
    options.checkPythonHealth().catch<PythonHealthCheckResult>(() => ({
      pythonAi: {
        status: "unavailable",
        detail: "Python AI health check failed.",
      },
      qdrant: {
        status: "unavailable",
        detail: "Qdrant status unavailable (Python AI health check failed).",
        collection_config: null,
      },
    })),
  ]);

  const postgresql: ComponentStatus = dbHealthy
    ? { status: "connected", detail: "PostgreSQL connection succeeded." }
    : { status: "unavailable", detail: "PostgreSQL is unreachable." };

  const allConnected =
    postgresql.status === "connected" &&
    pythonResult.pythonAi.status === "connected" &&
    pythonResult.qdrant.status === "connected";

  return {
    httpStatus: 200,
    body: {
      status: allConnected ? "ok" : "degraded",
      app_name: APP_NAME,
      environment: options.environment ?? process.env.NODE_ENV ?? "development",
      version: APP_VERSION,
      services: {
        backend: {
          status: "connected",
          detail: "Node.js API is running.",
        },
        postgresql,
        python_ai: pythonResult.pythonAi,
        qdrant: pythonResult.qdrant,
      },
    },
  };
}
