import express, { Router } from "express";
import type { ErrorRequestHandler, RequestHandler } from "express";
import { MongoNetworkError, MongoOperationTimeoutError, MongoServerError, MongoServerSelectionError } from "mongodb";
import type { Db } from "mongodb";
import type { Authentication } from "../auth.ts";
import { verifyAdmin, verifyToken } from "../authorization.ts";
import { CategoryError, createProductCategories } from "../products/categories.ts";

const unavailable = { error: "Category management is temporarily unavailable." };

const handleCategoryError: ErrorRequestHandler = (error, _request, response, next) => {
  if (error instanceof CategoryError) { response.status(error.status).json({ error: error.message }); return; }
  if (error?.type === "entity.parse.failed" || error?.type === "entity.too.large") {
    response.status(error.status).json({ error: "Invalid category request body." });
    return;
  }
  if (error instanceof MongoNetworkError || error instanceof MongoOperationTimeoutError || error instanceof MongoServerSelectionError || (error instanceof MongoServerError && error.codeName === "MaxTimeMSExpired")) {
    response.status(503).json(unavailable);
    return;
  }
  next(error);
};

export function createAdminCategoriesRouter(clientOrigin: string, database: Db | null, authentication?: Authentication) {
  const router = Router();
  const categories = database ? createProductCategories(database) : null;
  const requireJson: RequestHandler = (request, response, next) => {
    const origin = request.get("Origin");
    if (origin && origin !== clientOrigin) { response.status(403).json({ error: "Invalid request origin." }); return; }
    if (!request.is("application/json")) { response.status(415).json({ error: "Expected a JSON request body." }); return; }
    next();
  };
  const json = express.json({ limit: "4kb" });

  router.use(verifyToken(authentication), verifyAdmin);
  router.get("/", async (_request, response) => {
    if (!categories) { response.status(503).json(unavailable); return; }
    response.json({ categories: await categories.listAll() });
  });
  router.post("/", requireJson, json, async (request, response) => {
    if (!categories) { response.status(503).json(unavailable); return; }
    response.status(201).json({ category: await categories.create(request.body ?? {}) });
  });
  router.patch("/:slug", requireJson, json, async (request, response) => {
    if (!categories) { response.status(503).json(unavailable); return; }
    response.json({ category: await categories.update(request.params.slug, request.body ?? {}) });
  });
  router.use(handleCategoryError);
  return router;
}
