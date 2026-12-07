export type ServiceHealthState = "ok" | "unavailable" | "unknown";

export interface HealthResponseBody {
  status: "ok" | "degraded";
  services: {
    node_api: "ok";
    postgresql: ServiceHealthState;
    python_ai: ServiceHealthState;
    qdrant: ServiceHealthState;
  };
}

export type DatabaseHealthChecker = () => Promise<boolean>;

export async function getHealthStatus(
  checkDb: DatabaseHealthChecker
): Promise<{ httpStatus: number; body: HealthResponseBody }> {
  const dbHealthy = await checkDb();

  if (dbHealthy) {
    return {
      httpStatus: 200,
      body: {
        status: "ok",
        services: {
          node_api: "ok",
          postgresql: "ok",
          python_ai: "unknown",
          qdrant: "unknown",
        },
      },
    };
  }

  return {
    httpStatus: 503,
    body: {
      status: "degraded",
      services: {
        node_api: "ok",
        postgresql: "unavailable",
        python_ai: "unknown",
        qdrant: "unknown",
      },
    },
  };
}
