import { Router } from "express";

import {
  getHealthStatus,
  type DatabaseHealthChecker,
  type PythonHealthChecker,
} from "./health.service";

export interface HealthRouterDependencies {
  checkDb: DatabaseHealthChecker;
  checkPythonHealth: PythonHealthChecker;
  environment?: string;
}

export function createHealthRouter({
  checkDb,
  checkPythonHealth,
  environment,
}: HealthRouterDependencies): Router {
  const router = Router();

  router.get("/health", async (_req, res, next) => {
    try {
      const { httpStatus, body } = await getHealthStatus({
        checkDb,
        checkPythonHealth,
        environment,
      });
      res.status(httpStatus).json(body);
    } catch (err) {
      next(err);
    }
  });

  return router;
}
