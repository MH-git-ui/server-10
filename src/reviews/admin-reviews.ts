import type { Db, ObjectId } from "mongodb";
import type { Product } from "../catalog/products.ts";
import { ratingUpdate, readReviewsPage, ReviewError, reviewsWithout } from "./product-reviews.ts";

const pageSize = 10;
const maxReasonLength = 500;
const filters = ["all", "active", "removed"] as const;

export function readAdminReviewQuery(query: Record<string, unknown>) {
  const status = filters.find((value) => value === (query.status ?? "all"));
  if (!status) throw new ReviewError("Invalid review status.");
  return { status, page: readReviewsPage(query.page) };
}

export function readReviewRemoval(reviewId: unknown, body: Record<string, unknown>) {
  if (typeof reviewId !== "string" || !/^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/i.test(reviewId)) {
    throw new ReviewError("Invalid review ID.");
  }
  const reason = typeof body.reason === "string" ? body.reason.replace(/\r\n?/g, "\n").trim() : "";
  if (!reason || reason.length > maxReasonLength) {
    throw new ReviewError(`Enter a removal reason of up to ${maxReasonLength} characters.`);
  }
  const revision = body.revision;
  if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 0) {
    throw new ReviewError("Reload the review before removing it.");
  }
  return { reviewId: reviewId.toLowerCase(), reason, revision };
}

export async function listAdminReviews(database: Db, { status, page }: ReturnType<typeof readAdminReviewQuery>) {
  const activeMatch = { "reviews.0": { $exists: true } };
  const removedMatch = { "removedReviews.0": { $exists: true } };
  const activeReviews = { $ifNull: ["$reviews", []] };
  const removedReviews = { $ifNull: ["$removedReviews", []] };
  const match = status === "all" ? { $or: [activeMatch, removedMatch] } : status === "active" ? activeMatch : removedMatch;
  const review = status === "all" ? { $concatArrays: [activeReviews, removedReviews] } : status === "active" ? activeReviews : removedReviews;

  const result = await database.collection<Product>("products").aggregate([
    { $match: match },
    { $project: {
      _id: 0,
      productId: { $toString: "$_id" },
      productName: "$name",
      productStatus: "$status",
      productDeleted: { $ne: [{ $type: "$deletedAt" }, "missing"] },
      review,
    } },
    { $unwind: "$review" },
    { $project: {
      productId: 1,
      productName: 1,
      productStatus: 1,
      productDeleted: 1,
      "review.id": 1,
      "review.reviewerName": 1,
      "review.rating": 1,
      "review.comment": 1,
      "review.createdAt": 1,
      "review.updatedAt": 1,
      "review.revision": 1,
      "review.removal.reason": 1,
      "review.removal.removedAt": 1,
    } },
    { $facet: {
      reviews: [
        { $sort: { "review.createdAt": -1, productId: 1, "review.id": 1 } },
        { $skip: (page - 1) * pageSize },
        { $limit: pageSize },
      ],
      count: [{ $count: "total" }],
    } },
  ], { maxTimeMS: 3_000 }).next();
  const total: number = result?.count[0]?.total ?? 0;
  return { reviews: result?.reviews ?? [], pagination: { page, pageSize, total, totalPages: Math.ceil(total / pageSize) } };
}

export async function removeAdminReview(
  database: Db, adminId: string, productId: ObjectId, { reviewId, revision, reason }: ReturnType<typeof readReviewRemoval>,
) {
  const products = database.collection<Product>("products");
  const reviewed = { id: reviewId, revision };
  const removal = { reason, removedBy: adminId, removedAt: new Date() };
  const reviewToRemove = { $first: { $filter: {
    input: "$reviews", as: "review", cond: { $eq: ["$$review.id", reviewId] },
  } } };

  // Move the exact revision into the moderation history and update the rating in one product write.
  const result = await products.updateOne({ _id: productId, reviews: { $elemMatch: reviewed } }, [
    { $set: {
      reviews: reviewsWithout(reviewId),
      removedReviews: { $concatArrays: [
        { $ifNull: ["$removedReviews", []] },
        [{ $mergeObjects: [reviewToRemove, { $literal: { removal } }] }],
      ] },
    } },
    ratingUpdate,
  ]);
  if (result.matchedCount) return { removed: true, alreadyRemoved: false };

  const current = await products.findOne({ _id: productId }, {
    projection: { reviews: { $elemMatch: { id: reviewId } }, removedReviews: { $elemMatch: { id: reviewId } } },
    maxTimeMS: 3_000,
  });
  if (current?.removedReviews?.length) return { removed: true, alreadyRemoved: true };
  if (current?.reviews?.length) throw new ReviewError("This review has changed. Read the latest version before removing it.", 409);
  throw new ReviewError("Review not found.", 404);
}
