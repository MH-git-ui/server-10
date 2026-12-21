import { createHash } from "node:crypto";
import { MongoServerError, ObjectId } from "mongodb";
import type { Db } from "mongodb";
import type { VerifiedUser } from "../authorization.ts";
import type { Product } from "../catalog/products.ts";

const cartLimit = 50;
export const orderStatuses = ["pending", "completed", "cancelled"] as const;

export class CheckoutError extends Error {
  readonly status: number;

  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

type CartAccount = { _id: ObjectId; cartProductIds?: string[] };
export type OrderItem = {
  productId: string;
  productRevision: number;
  name: string;
  thumbnailUrl: string;
  seller: Product["seller"];
  quantity: 1;
  priceInMinorUnits: number;
  discountInMinorUnits: number;
  totalInMinorUnits: number;
  storageKey: string;
  originalFileName?: string;
  fileType: string;
  fileSizeBytes: number;
  lastDownloadedAt?: Date;
};
type Totals = { subtotalInMinorUnits: number; discountInMinorUnits: number; totalInMinorUnits: number };
export type OrderPayment = {
  gateway: "stripe";
  attemptId: string;
  state: "reserved" | "creating" | "open" | "processing" | "paid" | "failed" | "cancelled";
  amountInMinorUnits: number;
  currency: string;
  startedAt: Date;
  sessionId?: string;
  paymentIntentId?: string;
  verifiedAt?: Date;
  failureReason?: string;
};
export type Order = {
  buyer: Pick<VerifiedUser, "id" | "name" | "email">;
  items: OrderItem[];
  currency: string;
  totals: Totals;
  quote: string;
  source: "cart" | "buy-now";
  status: (typeof orderStatuses)[number];
  paymentStatus: "pending" | "paid" | "failed" | "cancelled";
  paymentActive?: boolean;
  payment?: OrderPayment;
  paymentHistory?: OrderPayment[];
  fulfilledAt?: Date;
  createdAt: Date;
  updatedAt: Date;
};

function activeBuyer(id: string) {
  return { _id: new ObjectId(id), role: "buyer", accountStatus: { $in: ["active", null] } };
}

export function readProductId(value: unknown) {
  if (typeof value !== "string" || !/^[a-f\d]{24}$/i.test(value)) throw new CheckoutError("Invalid product ID.");
  return value.toLowerCase();
}

async function cartIds(database: Db, buyerId: string) {
  const account = await database.collection<CartAccount>("user").findOne(activeBuyer(buyerId), { projection: { cartProductIds: 1 } });
  if (!account) throw new CheckoutError("Buyer access is required.", 403);
  return account.cartProductIds ?? [];
}

function publicItem(item: OrderItem) {
  const { productId, name, thumbnailUrl, seller, quantity, priceInMinorUnits, discountInMinorUnits, totalInMinorUnits } = item;
  return { productId, name, thumbnailUrl, seller, quantity, priceInMinorUnits, discountInMinorUnits, totalInMinorUnits };
}

function digest(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

async function buildQuote(database: Db, buyerId: string, ids: string[], currency: string, source: Order["source"]) {
  const products = await database.collection<Product>("products").find({
    _id: { $in: ids.map((id) => new ObjectId(id)) }, status: "approved", deletedAt: { $exists: false },
  }, { projection: { name: 1, thumbnailUrl: 1, "seller.id": 1, "seller.displayName": 1, revision: 1, priceInMinorUnits: 1, discountPriceInMinorUnits: 1, storageKey: 1, originalFileName: 1, fileType: 1, fileSizeBytes: 1 } }).toArray();
  const paid = await database.collection<Order>("orders").find({ "buyer.id": buyerId, paymentStatus: "paid", "items.productId": { $in: ids } }, { projection: { "items.productId": 1 } }).toArray();
  const owned = new Set(paid.flatMap((order) => order.items.map((item) => item.productId)));
  const byId = new Map(products.map((product) => [product._id.toHexString(), product]));
  const orderItems: OrderItem[] = [];
  const items = ids.map((productId) => {
    const product = byId.get(productId);
    if (!product) return { productId, name: "Unavailable product", unavailableReason: "This listing is no longer available." };
    const unavailable = (unavailableReason: string) => ({ productId, name: product.name, thumbnailUrl: product.thumbnailUrl, unavailableReason });
    if (owned.has(productId)) return unavailable("You already purchased this product.");
    if (product.seller.id === buyerId) return unavailable("You cannot purchase your own product.");
    const price = product.priceInMinorUnits;
    const final = product.discountPriceInMinorUnits ?? price;
    if (!product.storageKey || !Number.isSafeInteger(price) || !Number.isSafeInteger(final) || final < 0 || final > price) {
      return unavailable("This product is not ready for purchase.");
    }
    const item: OrderItem = {
      productId, productRevision: product.revision ?? 0, name: product.name, thumbnailUrl: product.thumbnailUrl,
      seller: { id: product.seller.id, displayName: product.seller.displayName }, quantity: 1, priceInMinorUnits: price, discountInMinorUnits: price - final, totalInMinorUnits: final,
      storageKey: product.storageKey, originalFileName: product.originalFileName, fileType: product.fileType, fileSizeBytes: product.fileSizeBytes,
    };
    orderItems.push(item);
    return { ...publicItem(item), unavailableReason: null };
  });
  const sums = orderItems.reduce<Totals>((total, item) => ({
    subtotalInMinorUnits: total.subtotalInMinorUnits + item.priceInMinorUnits,
    discountInMinorUnits: total.discountInMinorUnits + item.discountInMinorUnits,
    totalInMinorUnits: total.totalInMinorUnits + item.totalInMinorUnits,
  }), { subtotalInMinorUnits: 0, discountInMinorUnits: 0, totalInMinorUnits: 0 });
  const totals = Object.values(sums).every(Number.isSafeInteger) ? sums : null;
  const quote = totals && orderItems.length > 0 && orderItems.length === ids.length
    ? digest([buyerId, currency, source, [...orderItems].sort((a, b) => a.productId.localeCompare(b.productId))])
    : null;
  return { items, totals, currency, quote, orderItems };
}

export async function getCheckout(database: Db, buyerId: string, currency: string, productId?: string) {
  const ids = await cartIds(database, buyerId);
  const { orderItems: _privateItems, ...quote } = await buildQuote(database, buyerId, productId ? [productId] : ids, currency, productId ? "buy-now" : "cart");
  return quote;
}

export async function addCartItem(database: Db, buyerId: string, productId: string, currency: string) {
  const quote = await getCheckout(database, buyerId, currency, productId);
  if (!quote.quote) throw new CheckoutError(quote.items[0]?.unavailableReason ?? "This product is not available.", 409);
  const result = await database.collection<CartAccount>("user").updateOne({
    ...activeBuyer(buyerId),
    $or: [{ cartProductIds: productId }, { $expr: { $lt: [{ $size: { $ifNull: ["$cartProductIds", []] } }, cartLimit] } }],
  }, { $addToSet: { cartProductIds: productId } });
  if (!result.matchedCount) {
    await cartIds(database, buyerId);
    throw new CheckoutError(`Your cart can contain up to ${cartLimit} products.`, 409);
  }
}

export async function removeCartItem(database: Db, buyerId: string, productId: string) {
  const result = await database.collection<CartAccount>("user").updateOne(activeBuyer(buyerId), { $pull: { cartProductIds: productId } });
  if (!result.matchedCount) throw new CheckoutError("Buyer access is required.", 403);
}

export function publicOrder(order: Order & { _id: ObjectId }) {
  return {
    id: order._id.toHexString(),
    items: order.items.map((item) => ({ ...publicItem(item), fileType: item.fileType, fileSizeBytes: item.fileSizeBytes })),
    totals: order.totals, currency: order.currency,
    status: order.status, paymentStatus: order.paymentStatus, createdAt: order.createdAt, source: order.source,
    paymentActive: Boolean(order.paymentActive),
    paymentAttemptId: order.payment?.attemptId ?? null,
    paymentState: order.payment?.state ?? null,
    paymentGateway: order.payment?.gateway ?? null,
    transactionId: order.paymentStatus === "paid" ? (order.payment?.paymentIntentId ?? order.payment?.sessionId ?? null) : null,
    paymentVerifiedAt: order.payment?.verifiedAt ?? null,
  };
}

export async function validateOrderForPayment(database: Db, order: Order) {
  const quote = await buildQuote(database, order.buyer.id, order.items.map((item) => item.productId), order.currency, order.source);
  if (!quote.quote || quote.quote !== order.quote) throw new CheckoutError("Products or prices have changed. Review your checkout again.", 409);
}

export async function prepareOrder(database: Db, buyer: VerifiedUser, currency: string, expectedQuote: unknown, productId?: string) {
  if (typeof expectedQuote !== "string" || !/^[a-f\d]{64}$/.test(expectedQuote)) throw new CheckoutError("Review your order summary before continuing.");
  const ids = await cartIds(database, buyer.id);
  const source = productId ? "buy-now" : "cart";
  const quote = await buildQuote(database, buyer.id, productId ? [productId] : ids, currency, source);
  if (!quote.quote || !quote.totals || quote.quote !== expectedQuote) throw new CheckoutError("Your order has changed. Review the latest products and prices.", 409);

  const id = new ObjectId(digest([buyer.id, quote.quote]).slice(0, 24));
  const now = new Date();
  const record: Order = {
    buyer: { id: buyer.id, name: buyer.name, email: buyer.email },
    items: quote.orderItems, currency, totals: quote.totals, quote: quote.quote, source,
    status: "pending", paymentStatus: "pending", createdAt: now, updatedAt: now,
  };
  const orders = database.collection<Order>("orders");
  let order;
  try {
    order = await orders.findOneAndUpdate({ _id: id }, { $setOnInsert: record }, { upsert: true, returnDocument: "after" });
  } catch (error) {
    if (!(error instanceof MongoServerError) || error.code !== 11000) throw error;
    order = await orders.findOne({ _id: id });
  }
  if (!order || order.buyer.id !== buyer.id || order.quote !== expectedQuote) throw new Error("Order identifier collision.");
  return publicOrder(order);
}

export async function getBuyerOrder(database: Db, buyerId: string, id: string) {
  const order = await database.collection<Order>("orders").findOne({ _id: new ObjectId(id), "buyer.id": buyerId });
  if (!order) throw new CheckoutError("Order not found.", 404);
  return publicOrder(order);
}
