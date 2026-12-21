import type { Collection, Db, Document, Filter, ObjectId, Sort } from "mongodb";
import { findCategorySlugsByName } from "../products/categories.ts";
import type { CatalogQuery, CatalogSort } from "./query.ts";

export const productStatuses = ["pending", "approved", "rejected", "archived"] as const;
export type ProductStatus = (typeof productStatuses)[number];

export type ProductReview = {
  id: string;
  buyerId: string;
  reviewerName: string;
  rating: number;
  comment: string;
  revision: number;
  createdAt: Date;
  updatedAt: Date;
};

type RemovedProductReview = ProductReview & {
  removal: { reason: string; removedAt: Date; removedBy: string };
};

export interface Product {
  name: string;
  category: string;
  shortDescription: string;
  description: string;
  thumbnailUrl: string;
  previewImageUrls?: string[];
  priceInMinorUnits: number;
  discountPriceInMinorUnits?: number | null;
  seller: { id: string; displayName: string };
  fileType: string;
  fileSizeBytes: number;
  storageKey?: string;
  originalFileName?: string;
  fileHistory?: { storageKey: string; originalFileName?: string; fileType: string; fileSizeBytes: number; revision: number; replacedAt: Date }[];
  tags?: string[];
  software?: string[];
  averageRating?: number;
  ratingCount?: number;
  reviews?: ProductReview[];
  removedReviews?: RemovedProductReview[];
  totalSales?: number;
  appliedSaleOrderIds?: string[];
  status: ProductStatus;
  revision?: number;
  rejectionReason?: string;
  moderatedAt?: Date;
  moderatedBy?: string;
  deletedAt?: Date;
  deletedBy?: string;
  createdAt: Date;
  updatedAt?: Date;
}

export const publicProductFilter = { status: "approved", deletedAt: { $exists: false } } satisfies Filter<Product>;

export type ProductCard = Pick<Product, "name" | "category" | "shortDescription" | "thumbnailUrl" | "priceInMinorUnits" | "seller" | "fileType" | "createdAt"> & {
  id: string;
  discountPriceInMinorUnits: number | null;
  effectivePriceInMinorUnits: number;
  averageRating: number;
  ratingCount: number;
  totalSales: number;
};

export type ProductDetail = ProductCard & Pick<Product, "description" | "fileSizeBytes"> & {
  previewImageUrls: string[];
  tags: string[];
  software: string[];
  updatedAt: Date | null;
};

export type ManagedCategoryName = { categoryName: string | null };

export const categoryNameStages: Document[] = [
  { $lookup: {
    from: "categories",
    localField: "category",
    foreignField: "_id",
    pipeline: [{ $project: { _id: 0, name: 1 } }],
    as: "managedCategory",
  } },
  { $set: { categoryName: { $ifNull: [{ $first: "$managedCategory.name" }, null] } } },
  { $unset: "managedCategory" },
];

export const cardProjection = {
  id: { $toString: "$_id" },
  name: 1,
  category: 1,
  shortDescription: 1,
  thumbnailUrl: 1,
  priceInMinorUnits: 1,
  discountPriceInMinorUnits: { $ifNull: ["$discountPriceInMinorUnits", null] },
  effectivePriceInMinorUnits: { $ifNull: ["$discountPriceInMinorUnits", "$priceInMinorUnits"] },
  seller: { id: "$seller.id", displayName: "$seller.displayName" },
  fileType: 1,
  averageRating: { $ifNull: ["$averageRating", 0] },
  ratingCount: { $ifNull: ["$ratingCount", 0] },
  totalSales: { $ifNull: ["$totalSales", 0] },
  createdAt: 1,
};

export const detailProjection = {
  ...cardProjection,
  description: 1,
  fileSizeBytes: 1,
  previewImageUrls: { $ifNull: ["$previewImageUrls", []] },
  tags: { $ifNull: ["$tags", []] },
  software: { $ifNull: ["$software", []] },
  updatedAt: { $ifNull: ["$updatedAt", null] },
};

const sortOrders: Record<CatalogSort, Sort> = {
  newest: { createdAt: -1, _id: -1 },
  "price-asc": { effectivePriceInMinorUnits: 1, _id: 1 },
  "price-desc": { effectivePriceInMinorUnits: -1, _id: -1 },
  "best-selling": { totalSales: -1, _id: -1 },
};

const searchableFields = ["name", "description", "shortDescription", "tags", "seller.displayName", "software", "category", "fileType"];

export async function productKeywordFilters(database: Db, keyword: string, fields: readonly string[]): Promise<Filter<Product>[]> {
  const literal = keyword.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(literal, "i");
  const matchingCategories = await findCategorySlugsByName(database, pattern);
  const conditions: Filter<Product>[] = fields.map((field) => ({ [field]: pattern }));
  if (matchingCategories.length) conditions.push({ category: { $in: matchingCategories } });
  return conditions;
}

async function catalogMatch(database: Db, query: CatalogQuery): Promise<Filter<Product>> {
  const match: Filter<Product> = { ...publicProductFilter };
  if (query.category) match.category = query.category;
  if (query.fileType) match.fileType = query.fileType;
  if (query.minRating > 0) match.averageRating = { $gte: query.minRating };

  if (query.keyword) {
    match.$or = await productKeywordFilters(database, query.keyword, searchableFields);
  }

  return match;
}

export async function listProducts(database: Db, query: CatalogQuery, sellerId?: string) {
  const products = database.collection<Product>("products");
  const match = await catalogMatch(database, query);
  if (sellerId) match["seller.id"] = sellerId;
  const pipeline: Document[] = [
    { $match: match },
    { $project: cardProjection },
  ];

  const priceRange: { $gte?: number; $lte?: number } = {};
  if (query.minPrice !== undefined) priceRange.$gte = query.minPrice;
  if (query.maxPrice !== undefined) priceRange.$lte = query.maxPrice;
  if (query.minPrice !== undefined || query.maxPrice !== undefined) {
    pipeline.push({ $match: { effectivePriceInMinorUnits: priceRange } });
  }

  pipeline.push({
    $facet: {
      products: [
        { $sort: sortOrders[query.sort] },
        { $skip: query.offset },
        { $limit: query.pageSize },
        { $unset: "_id" },
        ...categoryNameStages,
      ],
      count: [{ $count: "total" }],
    },
  });

  const result = await products.aggregate<{ products: (ProductCard & ManagedCategoryName)[]; count: { total: number }[] }>(pipeline, {
    maxTimeMS: 3_000,
  }).next();
  const total = result?.count[0]?.total ?? 0;

  return {
    products: result?.products ?? [],
    pagination: { page: query.page, pageSize: query.pageSize, total, totalPages: Math.ceil(total / query.pageSize) },
  };
}

export function getProduct(products: Collection<Product>, id: ObjectId) {
  return products.aggregate<ProductDetail & ManagedCategoryName>([
    { $match: { _id: id, ...publicProductFilter } },
    { $project: {
      ...detailProjection,
      _id: 0,
    } },
    ...categoryNameStages,
  ], { maxTimeMS: 3_000 }).next();
}
