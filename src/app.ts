import cors from "cors";
import express from "express";
import type { ErrorRequestHandler } from "express";
import type { Db } from "mongodb";
import type { Authentication } from "./auth.ts";
import { isActiveAccount } from "./authorization.ts";
import { createDiskProductStorage, createMongoProductStorage } from "./products/private-storage.ts";
import { createCatalogRouter } from "./routes/catalog.ts";
import { createRecommendationsRouter } from "./routes/recommendations.ts";
import { createDashboardRouter } from "./routes/dashboard.ts";
import { createHealthRouter } from "./routes/health.ts";
import { createSellerApplicationsRouter } from "./routes/seller-applications.ts";
import { createSellerProductsRouter } from "./routes/seller-products.ts";
import { createSellerReportsRouter } from "./routes/seller-reports.ts";
import { createPublicStoreRouter, createSellerProfileRouter } from "./routes/seller-profile.ts";
import { createAdminProductsRouter } from "./routes/admin-products.ts";
import { createAdminOverviewRouter } from "./routes/admin-overview.ts";
import { createAdminCategoriesRouter } from "./routes/admin-categories.ts";
import { createAdminUsersRouter } from "./routes/admin-users.ts";
import { createAdminOrdersRouter } from "./routes/admin-orders.ts";
import { createAdminPaymentsRouter } from "./routes/admin-payments.ts";
import { createAdminReviewsRouter } from "./routes/admin-reviews.ts";
import { createBuyerCheckoutRouter } from "./routes/buyer-checkout.ts";
import { createBuyerPurchasesRouter } from "./routes/buyer-purchases.ts";
import { createBuyerReviewsRouter } from "./routes/buyer-reviews.ts";
import { createBuyerProfileRouter } from "./routes/buyer-profile.ts";
import { createStripePayments } from "./payments/stripe-payments.ts";
import type { StripeGateway } from "./payments/stripe-payments.ts";
import { createStripeWebhookRouter } from "./routes/stripe-webhook.ts";

const handleError: ErrorRequestHandler = (error, _request, response, next) => {
  if (response.headersSent) {
    next(error);
    return;
  }

  console.error("Unhandled request error", error instanceof Error ? error.name : "UnknownError");
  response.status(500).json({ error: "Internal server error" });
};

export function createApp(clientOrigin: string, database: Db | null, authentication?: Authentication, productStorageDir = "private-products", currency = "USD", gateway?: StripeGateway, productStorage: "disk" | "mongodb" = "disk") {
  const app = express();
  const storage = productStorage === "mongodb"
    ? database && createMongoProductStorage(database)
    : createDiskProductStorage(productStorageDir);
  app.disable("x-powered-by");
  app.use(cors({
    origin: (origin, callback) => callback(null, origin === clientOrigin),
    credentials: true,
  }));

  app.use(createHealthRouter(database));
  app.use("/api/products", createCatalogRouter(database));
  app.use("/api/recommendations", createRecommendationsRouter(clientOrigin, database, currency));
  app.use("/api/dashboard", createDashboardRouter(authentication));
  app.use("/api/seller-applications", createSellerApplicationsRouter(clientOrigin, database, authentication));
  app.use("/api/seller/products", createSellerProductsRouter(clientOrigin, database, storage, authentication));
  app.use("/api/seller/profile", createSellerProfileRouter(clientOrigin, database, authentication));
  app.use("/api/seller", createSellerReportsRouter(database, authentication));
  app.use("/api/stores", createPublicStoreRouter(database));
  app.use("/api/admin/overview", createAdminOverviewRouter(database, authentication));
  app.use("/api/admin/categories", createAdminCategoriesRouter(clientOrigin, database, authentication));
  app.use("/api/admin/products", createAdminProductsRouter(clientOrigin, database, authentication));
  app.use("/api/admin/users", createAdminUsersRouter(clientOrigin, database, authentication));
  app.use("/api/admin/orders", createAdminOrdersRouter(database, authentication));
  app.use("/api/admin/payments", createAdminPaymentsRouter(database, authentication));
  app.use("/api/admin/reviews", createAdminReviewsRouter(clientOrigin, database, authentication));
  const payments = database && gateway ? createStripePayments(database, gateway, clientOrigin) : undefined;
  app.use("/api/payments", createStripeWebhookRouter(payments));
  app.use("/api/buyer/purchases", createBuyerPurchasesRouter(database, storage, authentication));
  app.use("/api/buyer/reviews", createBuyerReviewsRouter(clientOrigin, database, authentication));
  app.use("/api/buyer/profile", createBuyerProfileRouter(clientOrigin, database, authentication));
  app.use("/api/buyer", createBuyerCheckoutRouter(clientOrigin, database, currency, authentication, payments));
  app.get("/api/auth/settings", (_request, response) => {
    response.set("Cache-Control", "no-store").json({ googleEnabled: authentication?.googleEnabled ?? false });
  });
  app.all("/api/auth/*splat", async (request, response) => {
    response.set("Cache-Control", "no-store");
    if (!authentication) {
      response.status(503).json({ message: "Authentication is temporarily unavailable." });
      return;
    }

    if (request.headers.cookie && request.path !== "/api/auth/sign-out") {
      try {
        const session = await authentication.getSession(request.headers);
        if (session?.user && !isActiveAccount(session.user.accountStatus)) {
          response.status(403).json({ code: "ACCOUNT_BLOCKED", message: "Your account is blocked." });
          return;
        }
      } catch {
        response.status(503).json({ message: "Authentication is temporarily unavailable." });
        return;
      }
    }

    request.headers["x-pixelmart-client-ip"] = request.socket.remoteAddress ?? "";
    return authentication.handler(request, response);
  });
  app.use((_request, response) => {
    response.status(404).json({ error: "Route not found" });
  });
  app.use(handleError);

  return app;
}
