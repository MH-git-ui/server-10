import express, { Router } from "express";
import type { ErrorRequestHandler, RequestHandler } from "express";
import { MongoNetworkError, MongoServerError, MongoServerSelectionError, ObjectId } from "mongodb";
import type { Db } from "mongodb";
import type { Authentication } from "../auth.ts";
import { verifySeller, verifyToken } from "../authorization.ts";
import { listProducts } from "../catalog/products.ts";
import type { Product } from "../catalog/products.ts";
import { CatalogQueryError, parseCatalogQuery } from "../catalog/query.ts";
import { getPublicStore, getSellerProfile, SellerProfileError, updateSellerProfile } from "../sellers/profile.ts";

const unavailable = { error: "Store profiles are temporarily unavailable." };
const approvalRequired = { error: "An approved seller application is required." };

const handleProfileError: ErrorRequestHandler = (error, _request, response, next) => {
  if (error instanceof SellerProfileError || error instanceof CatalogQueryError) {
    response.status(error instanceof SellerProfileError ? error.status : 400).json({ error: error.message });
    return;
  }
  if (error.type === "entity.parse.failed" || error.type === "entity.too.large") {
    response.status(error.status).json({ error: "Invalid profile request body." });
    return;
  }
  if (error instanceof MongoNetworkError || error instanceof MongoServerSelectionError || (error instanceof MongoServerError && error.codeName === "MaxTimeMSExpired")) {
    response.status(503).json(unavailable);
    return;
  }
  next(error);
};

export function createSellerProfileRouter(clientOrigin: string, database: Db | null, authentication?: Authentication) {
  const router = Router();
  const requireJson: RequestHandler = (request, response, next) => {
    const origin = request.get("origin");
    if (origin && origin !== clientOrigin) { response.status(403).json({ error: "Invalid request origin." }); return; }
    if (!request.is("application/json")) { response.status(415).json({ error: "Expected a JSON request body." }); return; }
    next();
  };

  router.use(verifyToken(authentication), verifySeller);

  router.get("/", async (_request, response) => {
    if (!database) { response.status(503).json(unavailable); return; }
    const profile = await getSellerProfile(database, response.locals.user.id);
    if (!profile) { response.status(403).json(approvalRequired); return; }
    response.json({ profile });
  });

  router.patch("/", requireJson, express.json({ limit: "20kb" }), async (request, response) => {
    if (!database) { response.status(503).json(unavailable); return; }
    const profile = await updateSellerProfile(database, response.locals.user.id, request.body ?? {});
    if (!profile) { response.status(403).json(approvalRequired); return; }
    response.json({ profile });
  });

  router.use(handleProfileError);
  return router;
}

export function createPublicStoreRouter(database: Db | null) {
  const router = Router();
  router.get("/:sellerId", async (request, response) => {
    response.set("Cache-Control", "no-store");
    if (!ObjectId.isValid(request.params.sellerId)) throw new CatalogQueryError("Invalid store ID.");
    if (!database) { response.status(503).json(unavailable); return; }

    const query = parseCatalogQuery({ page: request.query.page });
    const store = await getPublicStore(database, new ObjectId(request.params.sellerId));
    if (!store) { response.status(404).json({ error: "Store not found." }); return; }
    const listings = await listProducts(database.collection<Product>("products"), query, store.id);
    response.json({ store, ...listings });
  });

  router.use(handleProfileError);
  return router;
}
