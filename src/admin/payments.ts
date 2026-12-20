import { ObjectId } from "mongodb";
import type { Db, Document, Filter } from "mongodb";
import type { Order, OrderPayment } from "../buyers/checkout.ts";

const pageSize = 12;
const pendingStates = ["reserved", "creating", "open", "processing"] satisfies OrderPayment["state"][];
const finalStates = ["paid", "failed", "cancelled"] satisfies OrderPayment["state"][];
const paymentStatuses = ["pending", ...finalStates] as const satisfies readonly Order["paymentStatus"][];

export class PaymentManagementError extends Error {}

export function readPaymentsQuery({ status = "all", q = "", page = "1" }: Record<string, unknown>) {
  const selected = paymentStatuses.find((value) => value === status);
  if (status !== "all" && !selected) throw new PaymentManagementError("Invalid payment status.");
  if (typeof q !== "string" || q.trim().length > 255) throw new PaymentManagementError("Transaction ID must be at most 255 characters.");
  if (typeof page !== "string" || !/^[1-9]\d{0,5}$/.test(page)) throw new PaymentManagementError("Invalid payment page.");
  return { status: selected, q: q.trim(), page: Number(page) };
}

export function readPaymentKey(orderId: string, attemptId: string) {
  if (!ObjectId.isValid(orderId)) throw new PaymentManagementError("Invalid order ID.");
  if (!/^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/i.test(attemptId)) {
    throw new PaymentManagementError("Invalid payment attempt ID.");
  }
  return { orderId: new ObjectId(orderId), attemptId: attemptId.toLowerCase() };
}

function paymentAttempts(match: Filter<Order>): Document[] {
  return [
    { $match: match },
    { $project: {
      _id: 0,
      orderId: { $toString: "$_id" },
      "buyer.name": 1,
      "buyer.email": 1,
      orderAmountInMinorUnits: "$totals.totalInMinorUnits",
      orderCurrency: "$currency",
      currentAttemptId: "$payment.attemptId",
      attempt: { $concatArrays: [
        { $ifNull: ["$paymentHistory", []] },
        { $cond: [{ $ifNull: ["$payment", false] }, ["$payment"], []] },
      ] },
    } },
    { $unwind: "$attempt" },
  ];
}

const paymentFields = {
  orderId: 1,
  "buyer.name": 1,
  "buyer.email": 1,
  attemptId: "$attempt.attemptId",
  transactionId: { $ifNull: ["$attempt.paymentIntentId", "$attempt.sessionId", null] },
  gateway: "$attempt.gateway",
  paymentStatus: { $cond: [{ $in: ["$attempt.state", finalStates] }, "$attempt.state", "pending"] },
  amountInMinorUnits: "$attempt.amountInMinorUnits",
  currency: "$attempt.currency",
  startedAt: "$attempt.startedAt",
  validatedAt: { $ifNull: ["$attempt.verifiedAt", null] },
};

export async function listPayments(db: Db, { status, q, page }: ReturnType<typeof readPaymentsQuery>) {
  const orderMatch: Filter<Order> = q ? {
    $or: [
      { "payment.paymentIntentId": q }, { "payment.sessionId": q },
      { "paymentHistory.paymentIntentId": q }, { "paymentHistory.sessionId": q },
    ],
  } : {
    $or: [{ "payment.attemptId": { $exists: true } }, { "paymentHistory.attemptId": { $exists: true } }],
  };
  const attemptMatch: Document = { "attempt.attemptId": { $type: "string" } };
  if (status) attemptMatch["attempt.state"] = status === "pending" ? { $in: pendingStates } : status;
  if (q) attemptMatch.$or = [{ "attempt.paymentIntentId": q }, { "attempt.sessionId": q }];

  const result = await db.collection<Order>("orders").aggregate([
    ...paymentAttempts(orderMatch),
    { $match: attemptMatch },
    { $project: paymentFields },
    { $facet: {
      payments: [
        { $sort: { startedAt: -1, orderId: -1, attemptId: -1 } },
        { $skip: (page - 1) * pageSize },
        { $limit: pageSize },
      ],
      count: [{ $count: "total" }],
    } },
  ], { maxTimeMS: 3_000 }).next();
  const total: number = result?.count[0]?.total ?? 0;
  return { payments: result?.payments ?? [], pagination: { page, pageSize, total, totalPages: Math.ceil(total / pageSize) } };
}

export async function getPaymentDetails(db: Db, { orderId, attemptId }: ReturnType<typeof readPaymentKey>) {
  return db.collection<Order>("orders").aggregate([
    ...paymentAttempts({ _id: orderId }),
    { $match: { "attempt.attemptId": attemptId } },
    { $project: {
      ...paymentFields,
      orderAmountInMinorUnits: 1,
      orderCurrency: 1,
      state: "$attempt.state",
      sessionId: { $ifNull: ["$attempt.sessionId", null] },
      paymentIntentId: { $ifNull: ["$attempt.paymentIntentId", null] },
      failureReason: { $ifNull: ["$attempt.failureReason", null] },
      current: { $eq: ["$attempt.attemptId", "$currentAttemptId"] },
    } },
  ], { maxTimeMS: 3_000 }).next();
}
