import { ObjectId } from "mongodb";
import type { Db, Filter } from "mongodb";
import { orderStatuses } from "../buyers/checkout.ts";
import type { Order } from "../buyers/checkout.ts";

const pageSize = 12;

export class OrderManagementError extends Error {}

export function readOrdersQuery({ status = "all", q = "", page = "1" }: Record<string, unknown>) {
  const selected = orderStatuses.find((value) => value === status);
  if (status !== "all" && !selected) throw new OrderManagementError("Invalid order status.");
  if (typeof q !== "string" || q.trim().length > 254) throw new OrderManagementError("Search must be at most 254 characters.");
  if (typeof page !== "string" || !/^[1-9]\d{0,5}$/.test(page)) throw new OrderManagementError("Invalid order page.");
  return { status: selected, q: q.trim(), page: Number(page) };
}

export function readOrderId(value: string) {
  if (!ObjectId.isValid(value)) throw new OrderManagementError("Invalid order ID.");
  return new ObjectId(value);
}

const orderFields = {
  "buyer.name": 1,
  "buyer.email": 1,
  currency: 1,
  status: 1,
  paymentStatus: 1,
  createdAt: 1,
};

export async function listOrders(db: Db, { status, q, page }: ReturnType<typeof readOrdersQuery>) {
  const match: Filter<Order> = {};
  if (status) match.status = status;
  if (q) {
    if (ObjectId.isValid(q)) match._id = new ObjectId(q);
    else match["buyer.email"] = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
  }

  const result = await db.collection<Order>("orders").aggregate([
    { $match: match },
    { $project: {
      ...orderFields,
      totalInMinorUnits: "$totals.totalInMinorUnits",
      productCount: { $size: { $ifNull: ["$items", []] } },
      products: { $slice: [{ $ifNull: ["$items.name", []] }, 2] },
    } },
    { $facet: {
      orders: [
        { $sort: { createdAt: -1, _id: -1 } },
        { $skip: (page - 1) * pageSize },
        { $limit: pageSize },
        { $set: { id: { $toString: "$_id" } } },
        { $unset: "_id" },
      ],
      count: [{ $count: "total" }],
    } },
  ], { maxTimeMS: 3_000 }).next();
  const total: number = result?.count[0]?.total ?? 0;

  return { orders: result?.orders ?? [], pagination: { page, pageSize, total, totalPages: Math.ceil(total / pageSize) } };
}

export async function getOrderDetails(db: Db, id: ObjectId) {
  return db.collection<Order>("orders").aggregate([
    { $match: { _id: id } },
    { $project: {
      ...orderFields,
      _id: 0,
      id: { $toString: "$_id" },
      "buyer.id": 1,
      "items.productId": 1,
      "items.name": 1,
      "items.seller.displayName": 1,
      "items.quantity": 1,
      "items.priceInMinorUnits": 1,
      "items.discountInMinorUnits": 1,
      "items.totalInMinorUnits": 1,
      "totals.subtotalInMinorUnits": 1,
      "totals.discountInMinorUnits": 1,
      "totals.totalInMinorUnits": 1,
      source: 1,
      updatedAt: 1,
      fulfilledAt: 1,
      "payment.gateway": 1,
      "payment.state": 1,
      "payment.verifiedAt": 1,
    } },
  ], { maxTimeMS: 3_000 }).next();
}
