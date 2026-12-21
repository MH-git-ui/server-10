import { Router } from "express";
import type { ErrorRequestHandler } from "express";
import { MongoNetworkError, MongoOperationTimeoutError, MongoServerError, MongoServerSelectionError } from "mongodb";
import type { Db } from "mongodb";
import { pipeline } from "node:stream/promises";
import type { Authentication } from "../auth.ts";
import { verifyBuyer, verifyToken } from "../authorization.ts";
import { CheckoutError, readProductId } from "../buyers/checkout.ts";
import { getBuyerOverview, listBuyerPurchases, openPurchaseDownload, readPurchasePage, recordPurchaseDownload } from "../buyers/purchases.ts";
import type { PrivateProductStorage } from "../products/private-storage.ts";

const overviewUnavailable = { error: "Buyer dashboard statistics are temporarily unavailable." };

const handlePurchaseError: ErrorRequestHandler = (error, _request, response, next) => {
  if (error instanceof CheckoutError) { response.status(error.status).json({ error: error.message }); return; }
  next(error);
};

export function createBuyerPurchasesRouter(database: Db | null, storage: PrivateProductStorage | null, authentication?: Authentication) {
  const router = Router();
  router.use(verifyToken(authentication), verifyBuyer);
  router.get("/", async (request, response) => {
    if (!database) { response.status(503).json({ error: "Purchases are temporarily unavailable." }); return; }
    response.json(await listBuyerPurchases(database, response.locals.user.id, readPurchasePage(request.query.page)));
  });
  router.get("/overview", async (_request, response) => {
    if (!database) { response.status(503).json(overviewUnavailable); return; }
    try {
      response.json(await getBuyerOverview(database, response.locals.user.id));
    } catch (error) {
      if (error instanceof MongoNetworkError || error instanceof MongoOperationTimeoutError || error instanceof MongoServerSelectionError || (error instanceof MongoServerError && error.codeName === "MaxTimeMSExpired")) {
        response.status(503).json(overviewUnavailable);
        return;
      }
      throw error;
    }
  });
  router.get("/:orderId/items/:productId/download", async (request, response) => {
    if (!database || !storage) { response.status(503).json({ error: "Downloads are temporarily unavailable." }); return; }
    const orderId = readProductId(request.params.orderId);
    const productId = readProductId(request.params.productId);
    const buyerId: string = response.locals.user.id;
    const { file, filename } = await openPurchaseDownload(database, storage, buyerId, orderId, productId);
    try {
      response.attachment(filename).type("application/octet-stream").set({
        "Content-Length": String(file.size),
        "X-Content-Type-Options": "nosniff",
        "Cross-Origin-Resource-Policy": "same-origin",
      });
      if (request.method === "HEAD") { response.end(); return; }
      await pipeline(file.stream(), response);
    } catch (error) {
      if (!response.destroyed) throw error;
      return;
    } finally {
      await file.close();
    }
    try {
      await recordPurchaseDownload(database, buyerId, orderId, productId);
    } catch (error) {
      console.error("Could not record purchase download", error instanceof Error ? error.name : "UnknownError");
    }
  });
  router.use(handlePurchaseError);
  return router;
}
