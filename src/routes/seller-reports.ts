import { Router } from "express";
import type { ErrorRequestHandler, RequestHandler } from "express";
import { MongoNetworkError, MongoServerError, MongoServerSelectionError } from "mongodb";
import type { Db } from "mongodb";
import type { Authentication } from "../auth.ts";
import { verifySeller, verifyToken } from "../authorization.ts";
import { getApprovedStore } from "../products/submission.ts";
import { getSellerEarnings, listSellerSales } from "../sellers/sales.ts";

const unavailable = { error: "Seller reports are temporarily unavailable." };

const handleReportsError: ErrorRequestHandler = (error, _request, response, next) => {
  if (error instanceof MongoNetworkError || error instanceof MongoServerSelectionError || (error instanceof MongoServerError && error.codeName === "MaxTimeMSExpired")) {
    response.status(503).json(unavailable);
    return;
  }
  next(error);
};

export function createSellerReportsRouter(database: Db | null, authentication?: Authentication) {
  const router = Router();
  const report = (read: typeof listSellerSales | typeof getSellerEarnings): RequestHandler => async (request, response) => {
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
    response.json(await read(database, sellerId, Number(page)));
  };

  router.get("/sales", verifyToken(authentication), verifySeller, report(listSellerSales));
  router.get("/earnings", verifyToken(authentication), verifySeller, report(getSellerEarnings));
  router.use(handleReportsError);
  return router;
}
