import express, { Router } from "express";
import type { ErrorRequestHandler, RequestHandler } from "express";
import { MongoNetworkError, MongoServerError, MongoServerSelectionError } from "mongodb";
import type { Db } from "mongodb";
import type { Authentication } from "../auth.ts";
import { verifyBuyer, verifyToken } from "../authorization.ts";
import { changeBuyerReview, getBuyerReview, listBuyerReviews, readReviewProductId, readReviewsPage, ReviewError } from "../reviews/product-reviews.ts";

const unavailable = { error: "Reviews are temporarily unavailable." };

const handleBuyerReviewError: ErrorRequestHandler = (error, _request, response, next) => {
  if (error instanceof ReviewError) { response.status(error.status).json({ error: error.message }); return; }
  if (error?.type === "entity.parse.failed") { response.status(400).json({ error: "Invalid review request." }); return; }
  if (error?.type === "entity.too.large") { response.status(413).json({ error: "The review request is too large." }); return; }
  if (error instanceof MongoNetworkError || error instanceof MongoServerSelectionError || (error instanceof MongoServerError && error.codeName === "MaxTimeMSExpired")) {
    response.status(503).json(unavailable);
    return;
  }
  next(error);
};

export function createBuyerReviewsRouter(clientOrigin: string, database: Db | null, authentication?: Authentication) {
  const router = Router();
  const requireJson: RequestHandler = (request, response, next) => {
    const origin = request.get("Origin");
    if (origin && origin !== clientOrigin) { response.status(403).json({ error: "Request origin is not allowed." }); return; }
    if (!request.is("application/json")) { response.status(415).json({ error: "Send the review as JSON." }); return; }
    next();
  };
  const body = express.json({ limit: "8kb" });
  const mutate = (action: "create" | "edit" | "delete"): RequestHandler => async (request, response) => {
    if (!database) { response.status(503).json(unavailable); return; }
    await changeBuyerReview(database, response.locals.user, readReviewProductId(request.params.productId), action, request.body ?? {});
    response.status(action === "create" ? 201 : 200).json({ saved: true });
  };

  router.use(verifyToken(authentication), verifyBuyer);
  router.get("/", async (request, response) => {
    if (!database) { response.status(503).json(unavailable); return; }
    response.json(await listBuyerReviews(database, response.locals.user.id, readReviewsPage(request.query.page)));
  });
  router.get("/:productId", async (request, response) => {
    if (!database) { response.status(503).json(unavailable); return; }
    response.json(await getBuyerReview(database, response.locals.user.id, readReviewProductId(request.params.productId)));
  });
  router.post("/:productId", requireJson, body, mutate("create"));
  router.patch("/:productId", requireJson, body, mutate("edit"));
  router.delete("/:productId", requireJson, body, mutate("delete"));
  router.use(handleBuyerReviewError);
  return router;
}
