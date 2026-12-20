import { Router } from "express";
import type { ErrorRequestHandler } from "express";
import type { Db } from "mongodb";
import { pipeline } from "node:stream/promises";
import type { Authentication } from "../auth.ts";
import { verifyBuyer, verifyToken } from "../authorization.ts";
import { CheckoutError, readProductId } from "../buyers/checkout.ts";
import { listBuyerPurchases, openPurchaseDownload, readPurchasePage } from "../buyers/purchases.ts";

const handlePurchaseError: ErrorRequestHandler = (error, _request, response, next) => {
  if (error instanceof CheckoutError) { response.status(error.status).json({ error: error.message }); return; }
  next(error);
};

export function createBuyerPurchasesRouter(database: Db | null, storageDir: string, authentication?: Authentication) {
  const router = Router();
  router.use(verifyToken(authentication), verifyBuyer);
  router.get("/", async (request, response) => {
    if (!database) { response.status(503).json({ error: "Purchases are temporarily unavailable." }); return; }
    response.json(await listBuyerPurchases(database, response.locals.user.id, readPurchasePage(request.query.page)));
  });
  router.get("/:orderId/items/:productId/download", async (request, response) => {
    if (!database) { response.status(503).json({ error: "Downloads are temporarily unavailable." }); return; }
    const orderId = readProductId(request.params.orderId);
    const productId = readProductId(request.params.productId);
    const { file, size, filename } = await openPurchaseDownload(database, storageDir, response.locals.user.id, orderId, productId);
    try {
      response.attachment(filename).type("application/octet-stream").set({
        "Content-Length": String(size),
        "X-Content-Type-Options": "nosniff",
        "Cross-Origin-Resource-Policy": "same-origin",
      });
      if (request.method === "HEAD") response.end();
      else await pipeline(file.createReadStream({ autoClose: false }), response);
    } catch (error) {
      if (!response.destroyed) throw error;
    } finally {
      await file.close();
    }
  });
  router.use(handlePurchaseError);
  return router;
}
