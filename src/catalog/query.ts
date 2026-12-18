const sortOptions = ["newest", "price-asc", "price-desc", "best-selling"] as const;

export type CatalogSort = (typeof sortOptions)[number];

type Query = Record<string, unknown>;

export class CatalogQueryError extends Error {}

function readValue(query: Query, key: string) {
  const value = query[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    throw new CatalogQueryError(`${key} must be supplied once.`);
  }
  return value.trim() || undefined;
}

function readPositiveInteger(query: Query, key: string, defaultValue: number) {
  const value = readValue(query, key);
  if (value === undefined) return defaultValue;

  const number = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(number) || number < 1) {
    throw new CatalogQueryError(`${key} must be a positive whole number.`);
  }
  return number;
}

function readPrice(query: Query, key: string) {
  const value = readValue(query, key);
  if (value === undefined) return undefined;

  const [whole, fraction = ""] = value.split(".");
  const price = Number(whole) * 100 + Number(fraction.padEnd(2, "0"));
  if (!/^\d+(\.\d{1,2})?$/.test(value) || !Number.isSafeInteger(price)) {
    throw new CatalogQueryError(`${key} must be a nonnegative amount with at most two decimal places.`);
  }
  return price;
}

function readFilter(query: Query, key: string) {
  const value = readValue(query, key)?.toLowerCase();
  if (value && (value.length > 64 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value))) {
    throw new CatalogQueryError(`${key} must contain letters, digits, or hyphens.`);
  }
  return value;
}

export function parseCatalogQuery(query: Query) {
  const keyword = readValue(query, "q");
  if (keyword && keyword.length > 120) {
    throw new CatalogQueryError("q must be at most 120 characters.");
  }

  const minPrice = readPrice(query, "minPrice");
  const maxPrice = readPrice(query, "maxPrice");
  if (minPrice !== undefined && maxPrice !== undefined && minPrice > maxPrice) {
    throw new CatalogQueryError("minPrice must be less than or equal to maxPrice.");
  }

  const ratingValue = readValue(query, "minRating") ?? "0";
  const minRating = Number(ratingValue);
  if (!/^\d+(\.\d{1,2})?$/.test(ratingValue) || minRating > 5) {
    throw new CatalogQueryError("minRating must be between 0 and 5 with at most two decimal places.");
  }

  const requestedSort = readValue(query, "sort") ?? "newest";
  const sort = sortOptions.find((option) => option === requestedSort);
  if (!sort) {
    throw new CatalogQueryError(`sort must be one of ${sortOptions.join(", ")}.`);
  }

  const page = readPositiveInteger(query, "page", 1);
  const pageSize = readPositiveInteger(query, "pageSize", 12);
  if (pageSize > 50) throw new CatalogQueryError("pageSize must be at most 50.");

  const offset = (page - 1) * pageSize;
  if (!Number.isSafeInteger(offset)) throw new CatalogQueryError("The requested page is too large.");

  return {
    keyword,
    category: readFilter(query, "category"),
    fileType: readFilter(query, "fileType"),
    minPrice,
    maxPrice,
    minRating,
    sort,
    page,
    pageSize,
    offset,
  };
}

export type CatalogQuery = ReturnType<typeof parseCatalogQuery>;
