import express, { Router } from "express";
import type { ErrorRequestHandler, RequestHandler } from "express";
import { MongoNetworkError, MongoServerError, MongoServerSelectionError, ObjectId } from "mongodb";
import type { Db } from "mongodb";
import type { Authentication } from "../auth.ts";
import { verifyAdmin, verifyToken } from "../authorization.ts";
import type { VerifiedUser } from "../authorization.ts";
import type { Product } from "../catalog/products.ts";
import { getManagedProduct, listManagedProducts, ManagementInputError, moderateProduct, readManagementQuery, readModerationRequest } from "../products/management.ts";

const unavailable = { error: "Product management is temporarily unavailable." };

const handleManagementError: ErrorRequestHandler = (error, _request, response, next) => {
  if (error instanceof ManagementInputError || error?.type === "entity.parse.failed") {
    response.status(400).json({ error: error instanceof ManagementInputError ? error.message : "Invalid JSON request." });
    return;
  }
  if (error?.type === "entity.too.large") { response.status(413).json({ error: "Product decision is too large." }); return; }
  if (error instanceof MongoNetworkError || error instanceof MongoServerSelectionError || (error instanceof MongoServerError && error.codeName === "MaxTimeMSExpired")) {
    response.status(503).json(unavailable);
    return;
  }
  next(error);
};

export function createAdminProductsRouter(clientOrigin: string, database: Db | null, authentication?: Authentication) {
  const router = Router();
  const products = database?.collection<Product>("products");
  const requireJson: RequestHandler = (request, response, next) => {
    const origin = request.get("Origin");
    if (origin && origin !== clientOrigin) { response.status(403).json({ error: "Request origin is not allowed." }); return; }
    if (!request.is("application/json")) { response.status(415).json({ error: "Send the product decision as JSON." }); return; }
    next();
  };

  router.use(verifyToken(authentication), verifyAdmin);

  router.get("/", async (request, response) => {
    if (!products) { response.status(503).json(unavailable); return; }
    response.json(await listManagedProducts(products, readManagementQuery(request.query)));
  });

  router.get("/:id", async (request, response) => {
    const { id } = request.params;
    if (!ObjectId.isValid(id)) throw new ManagementInputError("Invalid product ID.");
    if (!products) { response.status(503).json(unavailable); return; }
    const product = await getManagedProduct(products, new ObjectId(id));
    if (!product) { response.status(404).json({ error: "Product not found." }); return; }
    response.json({ product });
  });

  router.post("/:id/moderate", requireJson, express.json({ limit: "8kb" }), async (request, response) => {
    const { id } = request.params;
    if (typeof id !== "string" || !ObjectId.isValid(id)) throw new ManagementInputError("Invalid product ID.");
    if (!products) { response.status(503).json(unavailable); return; }

    const input = readModerationRequest(request.body);
    const admin: VerifiedUser = response.locals.user;
    const result = await moderateProduct(products, new ObjectId(id), admin.id, input);
    if (!result) {
      const current = await products.findOne({ _id: new ObjectId(id), deletedAt: { $exists: false } }, { projection: { _id: 1 } });
      if (!current) { response.status(404).json({ error: "Product not found." }); return; }
      response.status(409).json({ error: "This product changed since you opened it. Refresh and review its latest information." });
      return;
    }
    response.json({ product: result });
  });

  router.use(handleManagementError);
  return router;
}
