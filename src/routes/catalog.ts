import { Router } from "express";
import type { ErrorRequestHandler } from "express";
import { MongoNetworkError, MongoOperationTimeoutError, MongoServerError, MongoServerSelectionError, ObjectId } from "mongodb";
import type { Db } from "mongodb";
import { getProduct, listProducts } from "../catalog/products.ts";
import type { Product } from "../catalog/products.ts";
import { CatalogQueryError, parseCatalogQuery } from "../catalog/query.ts";
import { createProductCategories } from "../products/categories.ts";
import { listProductReviews, readReviewProductId, readReviewsPage, ReviewError } from "../reviews/product-reviews.ts";

const unavailable = { error: "Product catalog is temporarily unavailable" };

const handleCatalogError: ErrorRequestHandler = (error, _request, response, next) => {
  if (error instanceof ReviewError) {
    response.status(error.status).json({ error: error.message });
    return;
  }
  if (error instanceof CatalogQueryError) {
    response.status(400).json({ error: error.message });
    return;
  }

  if (
    error instanceof MongoServerSelectionError ||
    error instanceof MongoNetworkError ||
    error instanceof MongoOperationTimeoutError ||
    (error instanceof MongoServerError && error.codeName === "MaxTimeMSExpired")
  ) {
    response.status(503).json(unavailable);
    return;
  }

  next(error);
};

export function createCatalogRouter(database: Db | null) {
  const router = Router();
  const products = database?.collection<Product>("products");
  const categories = database ? createProductCategories(database) : null;

  router.get("/", async (request, response) => {
    const query = parseCatalogQuery(request.query);
    if (!products) {
      response.status(503).json(unavailable);
      return;
    }

    response.json(await listProducts(products, query));
  });

  router.get("/categories", async (_request, response) => {
    response.set("Cache-Control", "no-store");
    if (!categories) { response.status(503).json(unavailable); return; }
    response.json({ categories: await categories.listActive() });
  });

  router.get("/:id/reviews", async (request, response) => {
    if (!database) { response.status(503).json(unavailable); return; }
    response.json(await listProductReviews(database, readReviewProductId(request.params.id), readReviewsPage(request.query.page)));
  });

  router.get("/:id", async (request, response) => {
    const { id } = request.params;
    if (!ObjectId.isValid(id)) throw new CatalogQueryError("Product ID must be a MongoDB ObjectId.");
    if (!products) {
      response.status(503).json(unavailable);
      return;
    }

    const product = await getProduct(products, new ObjectId(id));
    if (!product) {
      response.status(404).json({ error: "Product not found" });
      return;
    }

    response.json({ product });
  });

  router.use(handleCatalogError);
  return router;
}
