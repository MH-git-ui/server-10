import { Router } from "express";
import { MongoNetworkError, MongoOperationTimeoutError, MongoServerError, MongoServerSelectionError } from "mongodb";
import type { Db } from "mongodb";
import { getAdminOverview } from "../admin/overview.ts";
import type { Authentication } from "../auth.ts";
import { verifyAdmin, verifyToken } from "../authorization.ts";

const unavailable = { error: "Dashboard statistics are temporarily unavailable." };

export function createAdminOverviewRouter(database: Db | null, authentication?: Authentication) {
  const router = Router();
  router.use(verifyToken(authentication), verifyAdmin);

  router.get("/", async (_request, response) => {
    if (!database) {
      response.status(503).json(unavailable);
      return;
    }

    try {
      response.json(await getAdminOverview(database));
    } catch (error) {
      if (error instanceof MongoNetworkError || error instanceof MongoServerSelectionError || error instanceof MongoOperationTimeoutError || (error instanceof MongoServerError && error.codeName === "MaxTimeMSExpired")) {
        response.status(503).json(unavailable);
        return;
      }
      throw error;
    }
  });
  return router;
}
