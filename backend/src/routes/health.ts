import { Router } from "express";
import { sql } from "kysely";
import type { Db } from "../db/kysely.js";
import { logger } from "../logger.js";

// Liveness probe — intentionally does no DB work, matching the Kotlin endpoint
// and the K8s probe expectations. Migrations complete before the server starts
// listening, so the DB is already reachable by the time this can be hit.
export const healthRouter = Router();

healthRouter.get("/health", (_req, res) => {
  res.json({ status: "ok" });
});

export interface ReadinessOptions {
  /** Max time to wait for the DB round-trip before reporting unavailable. */
  timeoutMs?: number;
}

// Below the 2s readinessProbe timeoutSeconds in k8s/deployment.yml, so the
// kubelet gets (and we log) a 503 rather than timing out the probe itself.
const DEFAULT_READY_TIMEOUT_MS = 1000;

/**
 * Readiness probe — unlike /health, checks that the database answers. A failing
 * check takes the pod out of Service rotation (and keeps the auth-proxy sidecar
 * unready) without restarting it, so a DB blip doesn't cause a restart loop.
 * Failure details are logged, never returned.
 */
export function readinessRouter(db: Db, options: ReadinessOptions = {}): Router {
  const timeoutMs = options.timeoutMs ?? DEFAULT_READY_TIMEOUT_MS;
  const router = Router();

  router.get("/ready", async (_req, res) => {
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        sql`SELECT 1`.execute(db),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(
            () => reject(new Error(`database check timed out after ${timeoutMs}ms`)),
            timeoutMs,
          );
        }),
      ]);
      res.json({ status: "ready" });
    } catch (err) {
      logger.error({ err }, "readiness check failed: database unavailable");
      res.status(503).json({ status: "unavailable" });
    } finally {
      clearTimeout(timer);
    }
  });

  return router;
}
