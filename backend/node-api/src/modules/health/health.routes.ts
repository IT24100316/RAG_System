import { Router } from "express";
import type { DatabaseHealthChecker } from "./health.service";
import { getHealthStatus } from "./health.service";

export function createHealthRouter(checkDb: DatabaseHealthChecker): Router {
  const router = Router();

  router.get("/health", async (_req, res, next) => {
    try {
      const { httpStatus, body } = await getHealthStatus(checkDb);
      res.status(httpStatus).json(body);
    } catch (err) {
      next(err);
    }
  });

  return router;
}
