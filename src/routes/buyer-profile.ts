import express, { Router } from "express";
import type { ErrorRequestHandler } from "express";
import { MongoNetworkError, MongoOperationTimeoutError, MongoServerError, MongoServerSelectionError } from "mongodb";
import type { Db } from "mongodb";
import type { Authentication } from "../auth.ts";
import { verifyBuyer, verifyToken } from "../authorization.ts";
import { BuyerProfileError, getBuyerProfile, updateBuyerProfile } from "../buyers/profile.ts";

const unavailable = { error: "Your buyer profile is temporarily unavailable." };
const forbidden = { error: "Buyer access is required." };

const handleProfileError: ErrorRequestHandler = (error, _request, response, next) => {
  if (error instanceof BuyerProfileError) { response.status(error.status).json({ error: error.message }); return; }
  if (error?.type === "entity.parse.failed" || error?.type === "entity.too.large") {
    response.status(error.status).json({ error: "Invalid profile request body." });
    return;
  }
  if (error instanceof MongoNetworkError || error instanceof MongoOperationTimeoutError || error instanceof MongoServerSelectionError || (error instanceof MongoServerError && error.codeName === "MaxTimeMSExpired")) {
    response.status(503).json(unavailable);
    return;
  }
  next(error);
};

export function createBuyerProfileRouter(clientOrigin: string, database: Db | null, authentication?: Authentication) {
  const router = Router();
  router.use(verifyToken(authentication), verifyBuyer);
  router.get("/", async (_request, response) => {
    if (!database) { response.status(503).json(unavailable); return; }
    const profile = await getBuyerProfile(database, response.locals.user.id);
    if (!profile) { response.status(403).json(forbidden); return; }
    response.json({ profile });
  });
  router.patch("/", (request, response, next) => {
    const origin = request.get("Origin");
    if (origin && origin !== clientOrigin) { response.status(403).json({ error: "Invalid request origin." }); return; }
    if (!request.is("application/json")) { response.status(415).json({ error: "Expected a JSON request body." }); return; }
    next();
  }, express.json({ limit: "20kb" }), async (request, response) => {
    if (!database) { response.status(503).json(unavailable); return; }
    const profile = await updateBuyerProfile(database, response.locals.user.id, request.body);
    if (!profile) { response.status(403).json(forbidden); return; }
    response.json({ profile });
  });
  router.use(handleProfileError);
  return router;
}
