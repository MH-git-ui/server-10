import { ObjectId } from "mongodb";
import type { Collection, Filter } from "mongodb";
import { cardProjection, categoryNameStages, detailProjection, productStatuses } from "../catalog/products.ts";
import type { ManagedCategoryName, Product, ProductCard, ProductDetail, ProductStatus } from "../catalog/products.ts";

export const moderationActions = ["approve", "reject", "archive", "delete"] as const;
export type ModerationAction = (typeof moderationActions)[number];

type ManagementFields = ManagedCategoryName & { status: ProductStatus; revision: number; rejectionReason: string | null; moderatedAt: Date | null };
type ManagedCard = ProductCard & ManagementFields;
type ManagedDetail = ProductDetail & ManagementFields & { hasProductFile: boolean };

const managementProjection = {
  status: 1,
  revision: { $ifNull: ["$revision", 0] },
  rejectionReason: { $ifNull: ["$rejectionReason", null] },
  moderatedAt: { $ifNull: ["$moderatedAt", null] },
};

export class ManagementInputError extends Error {}

export function readManagementQuery(query: Record<string, unknown>): { status: ProductStatus | "all"; keyword: string; page: number } {
  const rawStatus = query.status ?? "all";
  const status = rawStatus === "all" ? "all" : productStatuses.find((value) => value === rawStatus);
  if (!status) throw new ManagementInputError("Choose a valid product status.");

  const q = query.q ?? "";
  if (typeof q !== "string" || q.length > 120) throw new ManagementInputError("Search must be at most 120 characters.");
  const rawPage = query.page ?? "1";
  const page = typeof rawPage === "string" && /^\d+$/.test(rawPage) ? Number(rawPage) : 0;
  if (!Number.isSafeInteger(page) || page < 1 || page > 1_000_000) throw new ManagementInputError("Invalid page number.");
  return { status, keyword: q.trim(), page };
}

export type ManagementQuery = ReturnType<typeof readManagementQuery>;

function managementFilter(sellerId?: string): Filter<Product> {
  return { deletedAt: { $exists: false }, ...(sellerId ? { "seller.id": sellerId } : {}) };
}

export async function listManagedProducts(products: Collection<Product>, query: ManagementQuery, sellerId?: string) {
  const match = managementFilter(sellerId);
  if (query.status !== "all") match.status = query.status;
  if (query.keyword) {
    const escaped = query.keyword.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const pattern = new RegExp(escaped, "i");
    match.$or = [{ name: pattern }, { "seller.displayName": pattern }, { category: pattern }];
  }

  const pageSize = 12;
  const result = await products.aggregate<{ rows: ManagedCard[]; count: { total: number }[] }>([
    { $match: match },
    { $project: { ...cardProjection, ...managementProjection } },
    { $facet: {
      rows: [
        { $sort: { createdAt: -1, _id: -1 } },
        { $skip: (query.page - 1) * pageSize },
        { $limit: pageSize },
        { $unset: "_id" },
        ...categoryNameStages,
      ],
      count: [{ $count: "total" }],
    } },
  ], { maxTimeMS: 3_000 }).next();

  const total = result?.count[0]?.total ?? 0;
  return { products: result?.rows ?? [], pagination: { page: query.page, pageSize, total, totalPages: Math.ceil(total / pageSize) } };
}

export function getManagedProduct(products: Collection<Product>, id: ObjectId, sellerId?: string) {
  return products.aggregate<ManagedDetail>([
    { $match: { _id: id, ...managementFilter(sellerId) } },
    { $project: { ...detailProjection, ...managementProjection, hasProductFile: { $ne: [{ $ifNull: ["$storageKey", ""] }, ""] }, _id: 0 } },
    ...categoryNameStages,
  ], { maxTimeMS: 3_000 }).next();
}

export type ModerationRequest = { action: ModerationAction; expectedRevision: number; expectedStatus: ProductStatus; reason?: string };

export function readProductRevision(body: Record<string, unknown>) {
  const { expectedRevision, expectedStatus: rawStatus } = body;
  const expectedStatus = productStatuses.find((value) => value === rawStatus);
  if (!expectedStatus || typeof expectedRevision !== "number" || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0 || expectedRevision >= Number.MAX_SAFE_INTEGER) {
    throw new ManagementInputError("Invalid product revision. Refresh the product and try again.");
  }
  return { expectedStatus, expectedRevision };
}

export function productRevisionFilter(id: ObjectId, input: ReturnType<typeof readProductRevision>, sellerId?: string): Filter<Product> {
  const filter: Filter<Product> = { _id: id, ...managementFilter(sellerId), status: input.expectedStatus };
  if (input.expectedRevision === 0) filter.$or = [{ revision: 0 }, { revision: { $exists: false } }];
  else filter.revision = input.expectedRevision;
  return filter;
}

export function readModerationRequest(body: unknown): ModerationRequest {
  if (!body || typeof body !== "object") throw new ManagementInputError("Choose a moderation action.");
  const { action: rawAction, expectedRevision, expectedStatus: rawStatus, reason: rawReason } = body as Record<string, unknown>;
  const action = moderationActions.find((value) => value === rawAction);
  const expectedStatus = productStatuses.find((value) => value === rawStatus);
  if (!action || !expectedStatus || typeof expectedRevision !== "number" || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0 || expectedRevision >= Number.MAX_SAFE_INTEGER) {
    throw new ManagementInputError("Invalid product decision. Refresh the product and try again.");
  }

  let reason: string | undefined;
  if (action === "reject") {
    reason = typeof rawReason === "string" ? rawReason.trim() : "";
    if (reason.length < 3 || reason.length > 500) throw new ManagementInputError("Enter a rejection reason between 3 and 500 characters.");
  }

  return { action, expectedRevision, expectedStatus, reason };
}

const targetStatus: Record<ModerationAction, ProductStatus> = { approve: "approved", reject: "rejected", archive: "archived", delete: "archived" };

export async function moderateProduct(products: Collection<Product>, id: ObjectId, adminId: string, input: ModerationRequest) {
  const status = targetStatus[input.action];
  if (input.action !== "delete" && input.expectedStatus === status) throw new ManagementInputError("This product already has the selected status.");

  const now = new Date();
  const filter = productRevisionFilter(id, input);

  const updated = await products.findOneAndUpdate(filter, {
    $set: {
      status,
      revision: input.expectedRevision + 1,
      moderatedAt: now,
      moderatedBy: adminId,
      updatedAt: now,
      ...(input.action === "reject" ? { rejectionReason: input.reason } : {}),
      ...(input.action === "delete" ? { deletedAt: now, deletedBy: adminId } : {}),
    },
    ...(input.action === "reject" ? {} : { $unset: { rejectionReason: "" } }),
  }, { returnDocument: "after", projection: { _id: 1, status: 1, revision: 1, deletedAt: 1 } });

  if (updated) return { id: id.toHexString(), status: updated.status, revision: updated.revision, deleted: Boolean(updated.deletedAt) };
  return null;
}
