import { randomUUID } from "node:crypto";
import { ObjectId } from "mongodb";
import type { Db, Document, Filter } from "mongodb";
import type { VerifiedUser } from "../authorization.ts";
import type { Order } from "../buyers/checkout.ts";
import { publicProductFilter } from "../catalog/products.ts";
import type { Product, ProductReview } from "../catalog/products.ts";

const pageSize = 6;
export const maxReviewLength = 1000;

export class ReviewError extends Error {
  readonly status: number;

  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

export function readReviewsPage(value: unknown) {
  const page = value === undefined ? 1 : typeof value === "string" && /^[1-9]\d{0,5}$/.test(value) ? Number(value) : 0;
  if (page < 1) throw new ReviewError("Invalid reviews page.");
  return page;
}

export function readReviewProductId(value: unknown) {
  if (typeof value !== "string" || !ObjectId.isValid(value)) throw new ReviewError("Invalid product ID.");
  return new ObjectId(value);
}

function publicReview(review: ProductReview) {
  const { id, reviewerName, rating, comment, createdAt, updatedAt } = review;
  return { id, reviewerName, rating, comment, createdAt, updatedAt };
}

function ownReview(review: ProductReview) {
  return { ...publicReview(review), revision: review.revision };
}

type ReviewProduct = { productId: string; name: string; thumbnailUrl: string; listed: boolean };
const reviewProductIdentity = { _id: 0, productId: { $toString: "$_id" }, name: 1, thumbnailUrl: 1 };
const reviewProductProjection = {
  ...reviewProductIdentity,
  listed: { $and: [{ $eq: ["$status", "approved"] }, { $eq: [{ $type: "$deletedAt" }, "missing"] }] },
};

function myReviewProjection(buyerId: string) {
  return { $first: { $filter: { input: { $ifNull: ["$reviews", []] }, as: "review", cond: { $eq: ["$$review.buyerId", buyerId] }, limit: 1 } } };
}

async function hasPaidPurchase(database: Db, buyerId: string, productId: ObjectId) {
  const paid = await database.collection<Order>("orders").findOne({
    "buyer.id": buyerId, status: "completed", paymentStatus: "paid",
    items: { $elemMatch: { productId: productId.toHexString(), "seller.id": { $ne: buyerId } } },
  }, { projection: { _id: 1 }, maxTimeMS: 3_000 });
  return Boolean(paid);
}

export async function listProductReviews(database: Db, productId: ObjectId, page: number) {
  const skip = (page - 1) * pageSize;
  const result = await database.collection<Product>("products").aggregate<{ reviews: ProductReview[]; total: number }>([
    { $match: { _id: productId, ...publicProductFilter } },
    { $project: {
      _id: 0,
      total: { $size: { $ifNull: ["$reviews", []] } },
      reviews: { $slice: [{ $sortArray: { input: { $ifNull: ["$reviews", []] }, sortBy: { createdAt: -1, id: -1 } } }, skip, pageSize] },
    } },
  ], { maxTimeMS: 3_000 }).next();
  if (!result) throw new ReviewError("Product not found.", 404);
  return { reviews: result.reviews.map(publicReview), page, total: result.total, hasNext: skip + pageSize < result.total };
}

export async function listBuyerReviews(database: Db, buyerId: string, page: number) {
  const rows = await database.collection<Product>("products").aggregate<ReviewProduct & { review: ProductReview }>([
    { $match: { "reviews.buyerId": buyerId } },
    { $project: { ...reviewProductProjection, review: myReviewProjection(buyerId) } },
    { $sort: { "review.updatedAt": -1, productId: -1 } },
    { $skip: (page - 1) * pageSize },
    { $limit: pageSize + 1 },
  ], { maxTimeMS: 3_000 }).toArray();
  return { reviews: rows.slice(0, pageSize).map(({ review, ...product }) => ({ ...product, review: ownReview(review) })), page, hasNext: rows.length > pageSize };
}

export function readSellerReviewFilters(query: Record<string, unknown>) {
  const productId = query.product === undefined || query.product === "" ? undefined : readReviewProductId(query.product);
  const value = query.rating;
  if (value !== undefined && value !== "" && (typeof value !== "string" || !/^[1-5]$/.test(value))) {
    throw new ReviewError("Rating must be a whole number between 1 and 5.");
  }
  return { productId, rating: value ? Number(value) : undefined };
}

export async function listSellerReviews(database: Db, sellerId: string, page: number, filters: ReturnType<typeof readSellerReviewFilters>) {
  const products = database.collection<Product>("products");
  const ownedProducts: Filter<Product> = { "seller.id": sellerId, deletedAt: { $exists: false } };
  const [options, result] = await Promise.all([
    products.find(ownedProducts, { projection: { name: 1, status: 1 }, maxTimeMS: 3_000 }).sort({ name: 1, _id: 1 }).toArray(),
    products.aggregate<{ rows: (Omit<ReviewProduct, "listed"> & { status: Product["status"]; review: ProductReview })[]; count: { total: number }[] }>([
      { $match: { ...ownedProducts, ...(filters.productId ? { _id: filters.productId } : {}) } },
      { $project: { ...reviewProductIdentity, status: 1, review: "$reviews" } },
      { $unwind: "$review" },
      ...(filters.rating === undefined ? [] : [{ $match: { "review.rating": filters.rating } }]),
      { $facet: {
        rows: [{ $sort: { "review.createdAt": -1, productId: 1, "review.id": 1 } }, { $skip: (page - 1) * pageSize }, { $limit: pageSize }],
        count: [{ $count: "total" }],
      } },
    ], { maxTimeMS: 3_000 }).next(),
  ]);
  const total = result?.count[0]?.total ?? 0;
  return {
    products: options.map((product) => ({ productId: product._id.toHexString(), name: product.name, status: product.status })),
    reviews: (result?.rows ?? []).map(({ review, ...product }) => ({ ...product, review: publicReview(review) })),
    page, total, hasNext: page * pageSize < total,
  };
}

export async function getBuyerReview(database: Db, buyerId: string, productId: ObjectId) {
  const [record, paid] = await Promise.all([
    database.collection<Product>("products").aggregate<ReviewProduct & { sellerId: string; review?: ProductReview }>([
      { $match: { _id: productId } },
      { $project: { ...reviewProductProjection, sellerId: "$seller.id", review: myReviewProjection(buyerId) } },
    ], { maxTimeMS: 3_000 }).next(),
    hasPaidPurchase(database, buyerId, productId),
  ]);
  if (!record) throw new ReviewError("Product not found.", 404);
  const { sellerId, review, ...product } = record;
  if (!product.listed && !paid && !review) throw new ReviewError("Product not found.", 404);
  return { product, review: review ? ownReview(review) : null, eligible: paid && sellerId !== buyerId };
}

type ReviewAction = "create" | "edit" | "delete";

function readReviewFields(body: Record<string, unknown>) {
  const rating = body.rating;
  const comment = typeof body.comment === "string" ? body.comment.trim() : "";
  if (typeof rating !== "number" || !Number.isInteger(rating) || rating < 1 || rating > 5) throw new ReviewError("Choose a rating from 1 to 5.");
  if (!comment || comment.length > maxReviewLength) throw new ReviewError(`Enter a comment of up to ${maxReviewLength} characters.`);
  return { rating, comment };
}

export const ratingUpdate = {
  $set: { ratingCount: { $size: "$reviews" }, averageRating: { $ifNull: [{ $avg: "$reviews.rating" }, 0] } },
};

export function reviewsWithout(reviewId: string) {
  return { $filter: { input: "$reviews", as: "review", cond: { $ne: ["$$review.id", reviewId] } } };
}

export async function changeBuyerReview(database: Db, buyer: VerifiedUser, productId: ObjectId, action: ReviewAction, body: Record<string, unknown>) {
  const products = database.collection<Product>("products");
  const { eligible, review } = await getBuyerReview(database, buyer.id, productId);
  if (action !== "delete" && !eligible) throw new ReviewError("A verified purchase is required to review this product.", 403);

  const filter: Filter<Product> = { _id: productId };
  let nextReviews: Document;
  if (action === "create") {
    if (review) throw new ReviewError("You already reviewed this product. Edit your existing review.", 409);
    const now = new Date();
    const entry: ProductReview = {
      ...readReviewFields(body), id: randomUUID(), buyerId: buyer.id, reviewerName: buyer.name,
      revision: 0, createdAt: now, updatedAt: now,
    };
    filter["seller.id"] = { $ne: buyer.id };
    filter.reviews = { $not: { $elemMatch: { buyerId: buyer.id } } };
    nextReviews = { $concatArrays: [{ $ifNull: ["$reviews", []] }, { $literal: [entry] }] };
  } else {
    if (!review) throw new ReviewError("Review not found.", 404);
    if (body.id !== review.id || body.revision !== review.revision) throw new ReviewError("Your review has changed. Reload it and try again.", 409);
    filter.reviews = { $elemMatch: { id: review.id, buyerId: buyer.id, revision: review.revision } };
    if (action === "delete") {
      nextReviews = reviewsWithout(review.id);
    } else {
      filter["seller.id"] = { $ne: buyer.id };
      const changes = { ...readReviewFields(body), revision: review.revision + 1, updatedAt: new Date() };
      nextReviews = { $map: {
        input: "$reviews", as: "review",
        in: { $cond: [{ $eq: ["$$review.id", review.id] }, { $mergeObjects: ["$$review", { $literal: changes }] }, "$$review"] },
      } };
    }
  }

  // Keep the review and its catalog rating in the same atomic product update.
  const result = await products.updateOne(filter, [{ $set: { reviews: nextReviews } }, ratingUpdate]);
  if (!result.matchedCount) throw new ReviewError("Your review has changed. Reload it and try again.", 409);
}
