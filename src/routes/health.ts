import { Router } from "express";
import type { Db } from "mongodb";

export function createHealthRouter(database: Db | null) {
  const router = Router();

  router.get("/health", (_request, response) => {
    response.set("Cache-Control", "no-store").json({ status: "ok" });
  });

  router.get("/ready", async (_request, response) => {
    response.set("Cache-Control", "no-store");
    if (!database) {
      response.status(503).json({ status: "unavailable" });
      return;
    }

    try {
      await database.command({ ping: 1 });
    } catch {
      response.status(503).json({ status: "unavailable" });
      return;
    }

    response.json({ status: "ready" });
  });

  return router;
}
