import { Router } from "express";
import type { ErrorRequestHandler, RequestHandler } from "express";
import { MongoNetworkError, MongoOperationTimeoutError, MongoServerError, MongoServerSelectionError } from "mongodb";
import type { Db } from "mongodb";
import type { Authentication } from "../auth.ts";
import { verifySeller, verifyToken } from "../authorization.ts";
import { getApprovedStore } from "../products/submission.ts";
import { getSellerEarnings, getSellerOverview, listSellerSales } from "../sellers/sales.ts";
import { listSellerReviews, readSellerReviewFilters, ReviewError } from "../reviews/product-reviews.ts";

const unavailable = { error: "Seller reports are temporarily unavailable." };

const handleReportsError: ErrorRequestHandler = (error, _request, response, next) => {
  if (error instanceof ReviewError) { response.status(error.status).json({ error: error.message }); return; }
  if (error instanceof MongoNetworkError || error instanceof MongoOperationTimeoutError || error instanceof MongoServerSelectionError || (error instanceof MongoServerError && error.codeName === "MaxTimeMSExpired")) {
    response.status(503).json(unavailable);
    return;
  }
  next(error);
};

export function createSellerReportsRouter(database: Db | null, authentication?: Authentication) {
  const router = Router();
  const report = (read: (db: Db, sellerId: string, page: number, query: Record<string, unknown>) => Promise<unknown>): RequestHandler => async (request, response) => {
    if (!database) { response.status(503).json(unavailable); return; }
    const sellerId: string = response.locals.user.id;
    if (!await getApprovedStore(database, sellerId)) {
      response.status(403).json({ error: "An approved seller application is required." });
      return;
    }
    const page = request.query.page ?? "1";
    if (typeof page !== "string" || !/^[1-9]\d{0,5}$/.test(page)) {
      response.status(400).json({ error: "Invalid report page." });
      return;
    }
    response.json(await read(database, sellerId, Number(page), request.query));
  };

  const sellerAccess = [verifyToken(authentication), verifySeller];
  router.get("/overview", sellerAccess, report((db, sellerId) => getSellerOverview(db, sellerId)));
  router.get("/sales", sellerAccess, report(listSellerSales));
  router.get("/earnings", sellerAccess, report(getSellerEarnings));
  router.get("/reviews", sellerAccess, report((db, sellerId, page, query) => listSellerReviews(db, sellerId, page, readSellerReviewFilters(query))));
  router.use(handleReportsError);
  return router;
}
