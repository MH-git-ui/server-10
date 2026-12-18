import { randomUUID } from "node:crypto";
import { MongoServerError, ObjectId } from "mongodb";
import type { Db, WithId } from "mongodb";
import Stripe from "stripe";
import { CheckoutError, validateOrderForPayment } from "../buyers/checkout.ts";
import type { Order, OrderPayment } from "../buyers/checkout.ts";
import type { Product } from "../catalog/products.ts";

export class PaymentError extends CheckoutError {
  readonly activeOrderId?: string;

  constructor(message: string, status: number, activeOrderId?: string) {
    super(message, status);
    this.activeOrderId = activeOrderId;
  }
}

export type StripeGateway = { stripe: Stripe; webhookSecret: string };

const terminal = new Set<OrderPayment["state"]>(["paid", "failed", "cancelled"]);
const checkoutEvents = new Set(["checkout.session.completed", "checkout.session.async_payment_succeeded", "checkout.session.async_payment_failed", "checkout.session.expired"]);

function orderResponse(order: WithId<Order>, url?: string) {
  return { orderId: order._id.toHexString(), paymentStatus: order.paymentStatus, paymentState: order.payment?.state ?? null, ...(url ? { url } : {}) };
}

export function createStripePayments(database: Db, gateway: StripeGateway, clientOrigin: string) {
  const { stripe, webhookSecret } = gateway;
  const orders = database.collection<Order>("orders");
  let activeIndex: Promise<string> | undefined;

  function ensureActiveIndex() {
    activeIndex ??= orders.createIndex({ "buyer.id": 1 }, {
      name: "one_active_payment_per_buyer", unique: true, partialFilterExpression: { paymentActive: true },
    }).catch((error) => { activeIndex = undefined; throw error; });
    return activeIndex;
  }

  async function ownedOrder(id: string, buyerId: string) {
    const order = await orders.findOne({ _id: new ObjectId(id), "buyer.id": buyerId });
    if (!order) throw new CheckoutError("Order not found.", 404);
    return order;
  }

  async function fulfillPaidOrder(order: WithId<Order>) {
    if (order.paymentStatus !== "paid" || order.fulfilledAt) return;
    const orderId = order._id.toHexString();
    const products = database.collection<Product>("products");
    for (const item of order.items) {
      // Both operations happen in one product update, so a webhook or return
      // page retry cannot increment this sale twice.
      await products.updateOne({ _id: new ObjectId(item.productId), appliedSaleOrderIds: { $ne: orderId } }, {
        $inc: { totalSales: item.quantity }, $addToSet: { appliedSaleOrderIds: orderId },
      });
    }
    await database.collection<{ _id: ObjectId; cartProductIds?: string[] }>("user").updateOne(
      { _id: new ObjectId(order.buyer.id) }, { $pull: { cartProductIds: { $in: order.items.map((item) => item.productId) } } },
    );
    await orders.updateOne({ _id: order._id, paymentStatus: "paid", fulfilledAt: { $exists: false } }, { $set: { fulfilledAt: new Date() } });
  }

  async function markUnstarted(order: WithId<Order>, state: "failed" | "cancelled", reason: string, expectedState: "reserved" | "creating") {
    return orders.findOneAndUpdate({
      _id: order._id, "payment.attemptId": order.payment?.attemptId, "payment.state": expectedState, "payment.sessionId": { $exists: false },
    }, { $set: {
      paymentActive: false, paymentStatus: state, status: state === "cancelled" ? "cancelled" : "pending",
      "payment.state": state, "payment.failureReason": reason, updatedAt: new Date(),
    } }, { returnDocument: "after" });
  }

  async function reservePayment(order: WithId<Order>) {
    if (order.paymentActive || order.paymentStatus === "paid") return order;
    // Prices in PixelMart use two decimals. Reject incompatible currencies
    // before Stripe can interpret the amount using a different denomination.
    const decimals = new Intl.NumberFormat("en", { style: "currency", currency: order.currency }).resolvedOptions().maximumFractionDigits;
    if (decimals !== 2) throw new CheckoutError("This currency is not supported by the current checkout configuration.", 409);
    await ensureActiveIndex();
    const now = new Date();
    const payment: OrderPayment = {
      gateway: "stripe", attemptId: randomUUID(), state: "reserved",
      amountInMinorUnits: order.totals.totalInMinorUnits, currency: order.currency, startedAt: now,
    };
    try {
      const reserved = await orders.findOneAndUpdate({
        _id: order._id, paymentStatus: { $ne: "paid" }, paymentActive: { $ne: true },
        ...(order.payment ? { "payment.attemptId": order.payment.attemptId } : { payment: { $exists: false } }),
      }, {
        $set: { payment, paymentActive: true, paymentStatus: "pending", status: "pending", updatedAt: now },
        ...(order.payment ? { $push: { paymentHistory: order.payment } } : {}),
      }, { returnDocument: "after" });
      return reserved ?? await ownedOrder(order._id.toHexString(), order.buyer.id);
    } catch (error) {
      if (!(error instanceof MongoServerError) || error.code !== 11000) throw error;
      const active = await orders.findOne({ "buyer.id": order.buyer.id, paymentActive: true }, { projection: { _id: 1 } });
      if (active) throw new PaymentError("You have another payment in progress. Finish or cancel that order first.", 409, active._id.toHexString());
      throw new CheckoutError("Your checkout changed. Please try again.", 409);
    }
  }

  function verifySession(order: WithId<Order>, session: Stripe.Checkout.Session) {
    const payment = order.payment;
    if (!payment || session.mode !== "payment" || session.client_reference_id !== order._id.toHexString() ||
      session.metadata?.pixelmart_order_id !== order._id.toHexString() || session.metadata.pixelmart_buyer_id !== order.buyer.id ||
      session.metadata.pixelmart_attempt_id !== payment.attemptId || (payment.sessionId && payment.sessionId !== session.id) ||
      session.amount_total !== payment.amountInMinorUnits || session.amount_total !== order.totals.totalInMinorUnits ||
      session.currency?.toUpperCase() !== payment.currency || payment.currency !== order.currency) {
      throw new CheckoutError("Payment session could not be matched to this order.", 409);
    }
  }

  async function applySession(order: WithId<Order>, session: Stripe.Checkout.Session, eventType?: string): Promise<WithId<Order>> {
    verifySession(order, session);
    const payment = order.payment!;
    if (payment.state === "paid") {
      await fulfillPaidOrder(order);
      return order;
    }
    if (terminal.has(payment.state)) return order;

    let state: OrderPayment["state"] = "open";
    if (session.status === "complete" && (session.payment_status === "paid" || (session.payment_status === "no_payment_required" && session.amount_total === 0))) state = "paid";
    else if (session.status === "expired") state = "cancelled";
    else if (session.status === "complete" && eventType === "checkout.session.async_payment_failed") state = "failed";
    else if (session.status === "complete") state = "processing";
    // A delayed "open" response must never move a completed checkout backwards.
    if (payment.state === "processing" && state === "open") return order;
    const paymentStatus = state === "paid" || state === "failed" || state === "cancelled" ? state : "pending";
    const now = new Date();
    const updated = await orders.findOneAndUpdate({
      _id: order._id, "payment.attemptId": payment.attemptId, "payment.state": payment.state,
      $or: [{ "payment.sessionId": { $exists: false } }, { "payment.sessionId": session.id }],
    }, { $set: {
      "payment.sessionId": session.id, "payment.state": state,
      ...(typeof session.payment_intent === "string" ? { "payment.paymentIntentId": session.payment_intent } : {}),
      ...(terminal.has(state) ? { "payment.verifiedAt": now } : {}),
      ...(state === "failed" ? { "payment.failureReason": "Stripe reported an unsuccessful payment." } : {}),
      paymentActive: !terminal.has(state), paymentStatus,
      status: state === "paid" ? "completed" : state === "cancelled" ? "cancelled" : "pending",
      updatedAt: now,
    } }, { returnDocument: "after" });
    if (!updated) {
      const current = await ownedOrder(order._id.toHexString(), order.buyer.id);
      if (current.payment?.attemptId === payment.attemptId && !terminal.has(current.payment.state) && current.payment.state !== payment.state) {
        return applySession(current, session, eventType);
      }
      await fulfillPaidOrder(current);
      return current;
    }
    await fulfillPaidOrder(updated);
    return updated;
  }

  async function createSession(order: WithId<Order>) {
    const payment = order.payment!;
    const id = order._id.toHexString();
    // The attempt ID and all submitted parameters are persisted before the
    // remote call, so an interrupted request can safely retry the same session.
    let session: Stripe.Checkout.Session;
    try {
      session = await stripe.checkout.sessions.create({
        mode: "payment",
        client_reference_id: id,
        customer_email: order.buyer.email,
        customer_creation: "always",
        payment_method_collection: "if_required",
        adaptive_pricing: { enabled: false },
        line_items: order.items.map((item) => ({
          quantity: item.quantity,
          price_data: { currency: order.currency.toLowerCase(), unit_amount: item.totalInMinorUnits, product_data: { name: item.name } },
        })),
        metadata: { pixelmart_order_id: id, pixelmart_buyer_id: order.buyer.id, pixelmart_attempt_id: payment.attemptId },
        success_url: `${clientOrigin}/payment/success?order=${id}&session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `${clientOrigin}/payment/cancelled?order=${id}&attempt=${payment.attemptId}`,
      }, { idempotencyKey: `pixelmart-${id}-${payment.attemptId}` });
    } catch (error) {
      if (error instanceof Stripe.errors.StripeInvalidRequestError && error.code !== "idempotency_key_in_use") {
        const failed = await markUnstarted(order, "failed", "Stripe could not create a session for this order.", "creating");
        if (failed) return { order: failed };
      }
      throw new CheckoutError("Payment could not be started. Please try again.", 503);
    }
    const current = await applySession(order, session);
    return { order: current, session };
  }

  async function openPayment(order: WithId<Order>) {
    if (order.payment?.state === "reserved") {
      try { await validateOrderForPayment(database, order); }
      catch (error) {
        if (!(error instanceof CheckoutError)) throw error;
        const failed = await markUnstarted(order, "failed", error.message, "reserved");
        if (failed) throw error;
      }
      order = await orders.findOneAndUpdate({
        _id: order._id, "payment.attemptId": order.payment.attemptId, "payment.state": "reserved",
      }, { $set: { "payment.state": "creating", updatedAt: new Date() } }, { returnDocument: "after" }) ?? await ownedOrder(order._id.toHexString(), order.buyer.id);
    }
    if (!order.paymentActive || !order.payment) return { order };
    if (order.payment.sessionId) {
      const session = await stripe.checkout.sessions.retrieve(order.payment.sessionId);
      return { order: await applySession(order, session), session };
    }
    if (order.payment.state !== "creating") throw new CheckoutError("Payment state changed. Please try again.", 409);
    return createSession(order);
  }

  async function start(id: string, buyerId: string) {
    const initial = await ownedOrder(id, buyerId);
    if (initial.paymentStatus === "paid") { await fulfillPaidOrder(initial); return orderResponse(initial); }
    const reserved = await reservePayment(initial);
    const { order, session } = await openPayment(reserved);
    return orderResponse(order, order.payment?.state === "open" && session?.status === "open" && order.payment.sessionId === session.id ? session.url ?? undefined : undefined);
  }

  async function verify(id: string, buyerId: string, sessionId: string) {
    const order = await ownedOrder(id, buyerId);
    if (!order.payment || (order.payment.sessionId && order.payment.sessionId !== sessionId)) throw new CheckoutError("Payment session could not be matched to this order.", 409);
    const session = await stripe.checkout.sessions.retrieve(sessionId);
    return orderResponse(await applySession(order, session));
  }

  async function cancel(id: string, buyerId: string, attemptId: string) {
    let order = await ownedOrder(id, buyerId);
    if (!order.payment || order.payment.attemptId !== attemptId || !order.paymentActive) return orderResponse(order);
    if (order.payment.state === "reserved") {
      const cancelled = await markUnstarted(order, "cancelled", "Checkout cancelled.", "reserved");
      if (cancelled) return orderResponse(cancelled);
      order = await ownedOrder(id, buyerId);
    }
    if (order.payment?.attemptId !== attemptId || !order.paymentActive) return orderResponse(order);
    const opened = await openPayment(order);
    if (opened.order.payment?.attemptId !== attemptId || opened.order.payment?.state !== "open" || !opened.session) return orderResponse(opened.order);
    let session;
    try { session = await stripe.checkout.sessions.expire(opened.session.id); }
    catch (error) {
      session = await stripe.checkout.sessions.retrieve(opened.session.id);
      if (session.status === "open") throw error;
    }
    return orderResponse(await applySession(opened.order, session));
  }

  async function webhook(body: Buffer, signature: string) {
    let event: Stripe.Event;
    try { event = stripe.webhooks.constructEvent(body, signature, webhookSecret); }
    catch { throw new CheckoutError("Invalid Stripe webhook signature.", 400); }
    if (!checkoutEvents.has(event.type)) return;
    const eventSession = event.data.object as Stripe.Checkout.Session;
    const id = eventSession.metadata?.pixelmart_order_id;
    if (typeof id !== "string" || !ObjectId.isValid(id)) return;
    const order = await orders.findOne({ _id: new ObjectId(id) });
    if (!order) return;
    if (order.payment?.attemptId !== eventSession.metadata?.pixelmart_attempt_id) return;
    const session = await stripe.checkout.sessions.retrieve(eventSession.id);
    await applySession(order, session, event.type);
  }

  return { start, verify, cancel, webhook };
}

export type StripePayments = ReturnType<typeof createStripePayments>;
