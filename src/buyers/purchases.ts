import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import { ObjectId } from "mongodb";
import type { Db } from "mongodb";
import { CheckoutError, publicOrder } from "./checkout.ts";
import type { Order, OrderItem } from "./checkout.ts";

const pageSize = 10;
const storageKeyPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function readPurchasePage(value: unknown) {
  const page = value === undefined ? 1 : typeof value === "string" && /^\d{1,6}$/.test(value) ? Number(value) : 0;
  if (page < 1) throw new CheckoutError("Invalid purchases page.");
  return page;
}

export async function listBuyerPurchases(database: Db, buyerId: string, page: number) {
  const orders = await database.collection<Order>("orders").find({ "buyer.id": buyerId })
    .sort({ createdAt: -1, _id: -1 }).skip((page - 1) * pageSize).limit(pageSize + 1).toArray();
  return { orders: orders.slice(0, pageSize).map(publicOrder), page, hasNext: orders.length > pageSize };
}

function downloadName(item: OrderItem) {
  const extension = /^[a-z0-9]{1,8}$/i.test(item.fileType) ? item.fileType.toLowerCase() : "bin";
  const original = item.originalFileName?.split(/[\\/]/).at(-1)
    ?.replace(/[\p{Cs}\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069<>:"|?*]/gu, "").trim();
  const suffix = `.${extension}`;
  if (original?.toLowerCase().endsWith(suffix) && original.length > suffix.length) return Array.from(original.slice(0, -suffix.length)).slice(0, 160).join("") + suffix;
  return `pixelmart-${item.productId}.${extension}`;
}

export async function openPurchaseDownload(database: Db, directory: string, buyerId: string, orderId: string, productId: string) {
  const order = await database.collection<Order>("orders").findOne({
    _id: new ObjectId(orderId), "buyer.id": buyerId, "items.productId": productId,
  }, { projection: { status: 1, paymentStatus: 1, items: { $elemMatch: { productId } } } });
  const item = order?.items?.[0];
  if (!item || !order) throw new CheckoutError("Download not found.", 404);
  if (order.status !== "completed" || order.paymentStatus !== "paid") {
    throw new CheckoutError("Downloads are available after payment is verified.", 403);
  }
  const missing = () => new CheckoutError("The purchased file is unavailable.", 404);
  if (!storageKeyPattern.test(item.storageKey)) throw missing();

  try {
    const root = await realpath(directory);
    const path = join(root, item.storageKey);
    const entry = await lstat(path);
    if (!entry.isFile() || dirname(await realpath(path)) !== root) throw missing();
    const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const info = await file.stat();
      if (!info.isFile() || info.ino !== entry.ino || info.dev !== entry.dev || info.size !== item.fileSizeBytes) throw missing();
      return { file, size: info.size, filename: downloadName(item) };
    } catch (error) {
      await file.close();
      throw error;
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP") throw missing();
    throw error;
  }
}
