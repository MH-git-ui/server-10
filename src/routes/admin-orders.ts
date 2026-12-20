import { Router } from "express";
import type { ErrorRequestHandler } from "express";
import { MongoNetworkError, MongoOperationTimeoutError, MongoServerError, MongoServerSelectionError } from "mongodb";
import type { Db } from "mongodb";
import { getOrderDetails, listOrders, OrderManagementError, readOrderId, readOrdersQuery } from "../admin/orders.ts";
import type { Authentication } from "../auth.ts";
import { verifyAdmin, verifyToken } from "../authorization.ts";

const unavailable = { error: "Order management is temporarily unavailable." };

const handleOrdersError: ErrorRequestHandler = (error, _request, response, next) => {
  if (error instanceof OrderManagementError) {
    response.status(400).json({ error: error.message });
    return;
  }
  if (error instanceof MongoNetworkError || error instanceof MongoServerSelectionError || error instanceof MongoOperationTimeoutError || (error instanceof MongoServerError && error.codeName === "MaxTimeMSExpired")) {
    response.status(503).json(unavailable);
    return;
  }
  next(error);
};

export function createAdminOrdersRouter(database: Db | null, authentication?: Authentication) {
  const router = Router();
  router.use(verifyToken(authentication), verifyAdmin);

  router.get("/", async (request, response) => {
    if (!database) { response.status(503).json(unavailable); return; }
    response.json(await listOrders(database, readOrdersQuery(request.query)));
  });

  router.get("/:id", async (request, response) => {
    if (!database) { response.status(503).json(unavailable); return; }
    const order = await getOrderDetails(database, readOrderId(request.params.id));
    if (!order) { response.status(404).json({ error: "Order not found." }); return; }
    response.json({ order });
  });

  router.use(handleOrdersError);
  return router;
}
