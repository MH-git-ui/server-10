import { rm } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import type { Collection, ObjectId } from "mongodb";
import type { Product } from "../catalog/products.ts";
import { ManagementInputError, productRevisionFilter, readProductRevision } from "./management.ts";
import { writePrivateProductFile } from "./private-storage.ts";
import { ProductInputError, validateProductDetails, validateProductFile } from "./validation.ts";

type Revision = ReturnType<typeof readProductRevision>;
type ProductDetails = ReturnType<typeof validateProductDetails>;

export async function updateSellerProduct(products: Collection<Product>, id: ObjectId, sellerId: string, revision: Revision, details: ProductDetails, file: Express.Multer.File | undefined, storageDir: string) {
  const filter = productRevisionFilter(id, revision, sellerId);
  const current = await products.findOne(filter);
  if (!current) return null;
  if (!file && !current.storageKey) throw new ProductInputError("Choose a digital product file for this listing.");

  const previousDetails = {
    name: current.name,
    category: current.category,
    shortDescription: current.shortDescription,
    description: current.description,
    thumbnailUrl: current.thumbnailUrl,
    previewImageUrls: current.previewImageUrls ?? [],
    priceInMinorUnits: current.priceInMinorUnits,
    discountPriceInMinorUnits: current.discountPriceInMinorUnits ?? null,
    tags: current.tags ?? [],
    software: current.software ?? [],
  };
  if (!file && isDeepStrictEqual(previousDetails, details)) {
    return { id: id.toHexString(), name: current.name, status: current.status, revision: revision.expectedRevision, changed: false };
  }

  const now = new Date();
  const fileInfo = file ? validateProductFile(file) : undefined;
  const replacement = file ? await writePrivateProductFile(storageDir, file.buffer) : undefined;
  const history = replacement && current.storageKey ? {
    storageKey: current.storageKey, originalFileName: current.originalFileName,
    fileType: current.fileType, fileSizeBytes: current.fileSizeBytes,
    revision: revision.expectedRevision, replacedAt: now,
  } : undefined;

  // Keep the previous file for existing purchases. A new file is removed only
  // when the conditional write definitively failed to match the listing.
  const updated = await products.findOneAndUpdate(filter, {
    $set: {
      ...details, ...fileInfo,
      ...(replacement ? { storageKey: replacement.storageKey } : {}),
      status: "pending", revision: revision.expectedRevision + 1, updatedAt: now,
    },
    $unset: { rejectionReason: "", moderatedAt: "", moderatedBy: "" },
    ...(history ? { $push: { fileHistory: history } } : {}),
  }, { returnDocument: "after", projection: { _id: 1, name: 1, status: 1, revision: 1 } });

  if (!updated) {
    if (replacement) await rm(replacement.filePath, { force: true });
    return null;
  }
  return { id: id.toHexString(), name: updated.name, status: updated.status, revision: updated.revision, changed: true };
}

export function readSellerDecision(body: unknown) {
  if (!body || typeof body !== "object") throw new ManagementInputError("Choose a product action.");
  const input = body as Record<string, unknown>;
  const { action } = input;
  if (action !== "archive" && action !== "delete") throw new ManagementInputError("Choose archive or delete.");
  return { ...readProductRevision(input), action };
}

export async function manageSellerProduct(products: Collection<Product>, id: ObjectId, sellerId: string, input: ReturnType<typeof readSellerDecision>) {
  if (input.action === "archive" && input.expectedStatus === "archived") throw new ManagementInputError("This product is already archived.");
  const now = new Date();
  const updated = await products.findOneAndUpdate(productRevisionFilter(id, input, sellerId), {
    $set: {
      status: "archived", revision: input.expectedRevision + 1, updatedAt: now,
      ...(input.action === "delete" ? { deletedAt: now, deletedBy: sellerId } : {}),
    },
  }, { returnDocument: "after", projection: { _id: 1, status: 1, revision: 1, deletedAt: 1 } });
  return updated ? { id: id.toHexString(), status: updated.status, revision: updated.revision, deleted: Boolean(updated.deletedAt) } : null;
}
