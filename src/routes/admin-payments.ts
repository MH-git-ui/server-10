import { Router } from "express";
import type { ErrorRequestHandler } from "express";
import { MongoNetworkError, MongoOperationTimeoutError, MongoServerError, MongoServerSelectionError } from "mongodb";
import type { Db } from "mongodb";
import { getPaymentDetails, listPayments, PaymentManagementError, readPaymentKey, readPaymentsQuery } from "../admin/payments.ts";
import type { Authentication } from "../auth.ts";
import { verifyAdmin, verifyToken } from "../authorization.ts";

const unavailable = { error: "Payment management is temporarily unavailable." };

const handlePaymentsError: ErrorRequestHandler = (error, _request, response, next) => {
  if (error instanceof PaymentManagementError) {
    response.status(400).json({ error: error.message });
    return;
  }
  if (error instanceof MongoNetworkError || error instanceof MongoServerSelectionError || error instanceof MongoOperationTimeoutError || (error instanceof MongoServerError && error.codeName === "MaxTimeMSExpired")) {
    response.status(503).json(unavailable);
    return;
  }
  next(error);
};

export function createAdminPaymentsRouter(database: Db | null, authentication?: Authentication) {
  const router = Router();
  router.use(verifyToken(authentication), verifyAdmin);

  router.get("/", async (request, response) => {
    if (!database) { response.status(503).json(unavailable); return; }
    response.json(await listPayments(database, readPaymentsQuery(request.query)));
  });

  router.get("/:orderId/:attemptId", async (request, response) => {
    if (!database) { response.status(503).json(unavailable); return; }
    const key = readPaymentKey(request.params.orderId, request.params.attemptId);
    const payment = await getPaymentDetails(database, key);
    if (!payment) { response.status(404).json({ error: "Payment attempt not found." }); return; }
    response.json({ payment });
  });

  router.use(handlePaymentsError);
  return router;
}
