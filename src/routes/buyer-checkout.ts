import express, { Router } from "express";
import type { ErrorRequestHandler, RequestHandler } from "express";
import { MongoNetworkError, MongoServerError, MongoServerSelectionError } from "mongodb";
import type { Db } from "mongodb";
import type { Authentication } from "../auth.ts";
import Stripe from "stripe";
import { verifyBuyer, verifyToken } from "../authorization.ts";
import { addCartItem, CheckoutError, getBuyerOrder, getCheckout, prepareOrder, readProductId, removeCartItem } from "../buyers/checkout.ts";
import { PaymentError } from "../payments/stripe-payments.ts";
import type { StripePayments } from "../payments/stripe-payments.ts";

const unavailable = { error: "Checkout is temporarily unavailable." };

const handleCheckoutError: ErrorRequestHandler = (error, _request, response, next) => {
  if (error instanceof PaymentError) { response.status(error.status).json({ error: error.message, activeOrderId: error.activeOrderId }); return; }
  if (error instanceof CheckoutError) { response.status(error.status).json({ error: error.message }); return; }
  if (error instanceof Stripe.errors.StripeInvalidRequestError) { response.status(409).json({ error: "Stripe could not verify this payment session." }); return; }
  if (error instanceof Stripe.errors.StripeError) { response.status(503).json({ error: "Stripe is temporarily unavailable. Try again." }); return; }
  if (error?.type === "entity.parse.failed") { response.status(400).json({ error: "Invalid JSON request." }); return; }
  if (error?.type === "entity.too.large") { response.status(413).json({ error: "Checkout request is too large." }); return; }
  if (error instanceof MongoNetworkError || error instanceof MongoServerSelectionError || (error instanceof MongoServerError && error.codeName === "MaxTimeMSExpired")) {
    response.status(503).json(unavailable);
    return;
  }
  next(error);
};

export function createBuyerCheckoutRouter(clientOrigin: string, database: Db | null, currency: string, authentication?: Authentication, payments?: StripePayments) {
  const router = Router();
  const requireOrigin: RequestHandler = (request, response, next) => {
    const origin = request.get("Origin");
    if (origin && origin !== clientOrigin) { response.status(403).json({ error: "Request origin is not allowed." }); return; }
    if (request.method === "POST" && !request.is("application/json")) { response.status(415).json({ error: "Send checkout data as JSON." }); return; }
    next();
  };

  router.use(verifyToken(authentication), verifyBuyer);
  router.get("/cart", async (_request, response) => {
    if (!database) { response.status(503).json(unavailable); return; }
    response.json(await getCheckout(database, response.locals.user.id, currency));
  });
  router.post("/cart/items", requireOrigin, express.json({ limit: "8kb" }), async (request, response) => {
    if (!database) { response.status(503).json(unavailable); return; }
    await addCartItem(database, response.locals.user.id, readProductId(request.body?.productId), currency);
    response.json({ added: true });
  });
  router.delete("/cart/items/:id", requireOrigin, async (request, response) => {
    if (!database) { response.status(503).json(unavailable); return; }
    await removeCartItem(database, response.locals.user.id, readProductId(request.params.id));
    response.json({ removed: true });
  });
  router.get("/checkout", async (request, response) => {
    if (!database) { response.status(503).json(unavailable); return; }
    const productId = request.query.product === undefined ? undefined : readProductId(request.query.product);
    response.json(await getCheckout(database, response.locals.user.id, currency, productId));
  });
  router.post("/checkout", requireOrigin, express.json({ limit: "8kb" }), async (request, response) => {
    if (!database) { response.status(503).json(unavailable); return; }
    const productId = request.body?.product === undefined ? undefined : readProductId(request.body.product);
    const order = await prepareOrder(database, response.locals.user, currency, request.body?.quote, productId);
    response.json({ order });
  });
  router.get("/checkout/orders/:id", async (request, response) => {
    if (!database) { response.status(503).json(unavailable); return; }
    response.json({ order: await getBuyerOrder(database, response.locals.user.id, readProductId(request.params.id)) });
  });
  router.post("/checkout/orders/:id/pay", requireOrigin, express.json({ limit: "8kb" }), async (request, response) => {
    if (!payments) { response.status(503).json({ error: "Payment gateway is not configured." }); return; }
    response.json(await payments.start(readProductId(request.params.id), response.locals.user.id));
  });
  router.post("/checkout/orders/:id/verify", requireOrigin, express.json({ limit: "8kb" }), async (request, response) => {
    if (!payments) { response.status(503).json({ error: "Payment gateway is not configured." }); return; }
    const sessionId = request.body?.sessionId;
    if (typeof sessionId !== "string" || !/^cs_[A-Za-z0-9_]{1,250}$/.test(sessionId)) throw new CheckoutError("Invalid payment session.");
    response.json(await payments.verify(readProductId(request.params.id), response.locals.user.id, sessionId));
  });
  router.post("/checkout/orders/:id/cancel", requireOrigin, express.json({ limit: "8kb" }), async (request, response) => {
    if (!payments) { response.status(503).json({ error: "Payment gateway is not configured." }); return; }
    const attemptId = request.body?.attemptId;
    if (typeof attemptId !== "string" || !/^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i.test(attemptId)) throw new CheckoutError("Invalid payment attempt.");
    response.json(await payments.cancel(readProductId(request.params.id), response.locals.user.id, attemptId));
  });
  router.use(handleCheckoutError);
  return router;
}
