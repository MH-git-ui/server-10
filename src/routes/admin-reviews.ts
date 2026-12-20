import express, { Router } from "express";
import type { ErrorRequestHandler, RequestHandler } from "express";
import { MongoNetworkError, MongoOperationTimeoutError, MongoServerError, MongoServerSelectionError } from "mongodb";
import type { Db } from "mongodb";
import type { Authentication } from "../auth.ts";
import { verifyAdmin, verifyToken } from "../authorization.ts";
import { listAdminReviews, readAdminReviewQuery, readReviewRemoval, removeAdminReview } from "../reviews/admin-reviews.ts";
import { readReviewProductId, ReviewError } from "../reviews/product-reviews.ts";

const unavailable = { error: "Review management is temporarily unavailable." };

const handleAdminReviewsError: ErrorRequestHandler = (error, _request, response, next) => {
  if (error instanceof ReviewError) {
    response.status(error.status).json({ error: error.message });
    return;
  }
  if (error?.type === "entity.parse.failed" || error?.type === "entity.too.large") {
    response.status(error.status).json({ error: "Invalid review removal request body." });
    return;
  }
  if (error instanceof MongoNetworkError || error instanceof MongoServerSelectionError || error instanceof MongoOperationTimeoutError || (error instanceof MongoServerError && error.codeName === "MaxTimeMSExpired")) {
    response.status(503).json(unavailable);
    return;
  }
  next(error);
};

export function createAdminReviewsRouter(clientOrigin: string, database: Db | null, authentication?: Authentication) {
  const router = Router();
  const requireJson: RequestHandler = (request, response, next) => {
    const origin = request.get("origin");
    if (origin && origin !== clientOrigin) { response.status(403).json({ error: "Request origin is not allowed." }); return; }
    if (!request.is("application/json")) { response.status(415).json({ error: "Send the removal reason as JSON." }); return; }
    next();
  };

  router.use(verifyToken(authentication), verifyAdmin);
  router.get("/", async (request, response) => {
    if (!database) { response.status(503).json(unavailable); return; }
    response.json(await listAdminReviews(database, readAdminReviewQuery(request.query)));
  });

  router.post("/:productId/:reviewId/remove", requireJson, express.json({ limit: "8kb" }), async (request, response) => {
    if (!database) { response.status(503).json(unavailable); return; }
    const productId = readReviewProductId(request.params.productId);
    const input = readReviewRemoval(request.params.reviewId, request.body ?? {});
    response.json(await removeAdminReview(database, response.locals.user.id, productId, input));
  });

  router.use(handleAdminReviewsError);
  return router;
}
