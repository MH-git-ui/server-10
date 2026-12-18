import express, { Router } from "express";
import { CheckoutError } from "../buyers/checkout.ts";
import type { StripePayments } from "../payments/stripe-payments.ts";

export function createStripeWebhookRouter(payments?: StripePayments) {
  const router = Router();
  router.post("/stripe/webhook", express.raw({ type: "application/json", limit: "256kb" }), async (request, response) => {
    response.set("Cache-Control", "no-store");
    if (!payments) { response.status(503).json({ error: "Payment gateway is not configured." }); return; }
    const signature = request.get("stripe-signature");
    if (!signature || !Buffer.isBuffer(request.body)) { response.status(400).json({ error: "Invalid Stripe webhook." }); return; }
    try {
      await payments.webhook(request.body, signature);
      response.json({ received: true });
    } catch (error) {
      if (error instanceof CheckoutError && error.status === 400) { response.status(400).json({ error: error.message }); return; }
      // Stripe will retry a webhook when verification or persistence is unavailable.
      response.status(503).json({ error: "Payment verification could not be completed." });
    }
  });
  return router;
}
