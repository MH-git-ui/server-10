import { createHash, randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { MongoServerError, ObjectId } from "mongodb";
import type { Db } from "mongodb";
import type { Product } from "../catalog/products.ts";
import { validateProductFile, validateProductFields } from "./validation.ts";

type SubmittedProduct = Product & { storageKey: string; originalFileName: string };

export async function getApprovedStore(database: Db, userId: string) {
  const seller = await database.collection("user").findOne({
    _id: new ObjectId(userId), role: "seller", accountStatus: { $in: ["active", null] }, "sellerApplication.status": "approved",
  }, { projection: { "sellerApplication.storeName": 1 } });
  const name = seller?.sellerApplication?.storeName;
  return typeof name === "string" && name.trim() ? name : undefined;
}

type SubmissionFields = ReturnType<typeof validateProductFields>;

export async function persistSubmission(database: Db, storageDir: string, seller: { id: string; displayName: string }, fields: SubmissionFields, file: Express.Multer.File) {
  const { submissionKey, ...details } = fields;
  const fileInfo = validateProductFile(file);
  const id = new ObjectId(createHash("sha256").update(`${seller.id}:${submissionKey.toLowerCase()}`).digest("hex").slice(0, 24));
  const products = database.collection<SubmittedProduct>("products");
  const lookup = () => products.findOne({ _id: id }, { projection: { name: 1, status: 1, seller: 1, storageKey: 1 } });
  const existing = await lookup();
  if (existing) {
    if (existing.seller.id !== seller.id) throw new Error("Product identifier collision.");
    return { id: id.toHexString(), name: existing.name, status: existing.status, created: false };
  }

  const storageKey = randomUUID();
  await mkdir(storageDir, { recursive: true, mode: 0o700 });
  const filePath = join(storageDir, storageKey);
  // The private file is written using a server-generated name, outside any static route.
  try {
    await writeFile(filePath, file.buffer, { flag: "wx", mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") await rm(filePath, { force: true }).catch(() => undefined);
    throw error;
  }

  const now = new Date();
  const record: SubmittedProduct & { _id: ObjectId } = {
    _id: id,
    ...details,
    ...fileInfo,
    seller,
    storageKey,
    status: "pending",
    revision: 0,
    averageRating: 0,
    ratingCount: 0,
    totalSales: 0,
    createdAt: now,
    updatedAt: now,
  };

  try {
    await products.insertOne(record);
  } catch (error) {
    // Reconcile retries and concurrent submissions. A file that may belong to a
    // successful but unacknowledged write is kept private until it can be reconciled.
    const saved = await lookup().catch(() => undefined);
    if (saved) {
      if (saved.storageKey !== storageKey) await rm(filePath, { force: true });
      if (saved.seller.id === seller.id) return { id: id.toHexString(), name: saved.name, status: saved.status, created: false };
    } else if (error instanceof MongoServerError && error.code === 11000) {
      await rm(filePath, { force: true });
    }
    throw error;
  }

  return { id: id.toHexString(), name: record.name, status: record.status, created: true };
}
