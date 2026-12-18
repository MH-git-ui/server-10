import express, { Router } from "express";
import type { ErrorRequestHandler, RequestHandler } from "express";
import { MongoNetworkError, MongoServerSelectionError, MongoServerError, ObjectId } from "mongodb";
import type { Db } from "mongodb";
import type { Authentication } from "../auth.ts";
import { isActiveAccount, verifyAdmin, verifyBuyer, verifyToken } from "../authorization.ts";
import type { VerifiedUser } from "../authorization.ts";
import { applicationStatuses, applicantsCollection, getMyApplication, listApplications, reviewApplication, submitApplication } from "../sellers/applications.ts";

class ApplicationError extends Error {}

function textField(value: unknown, label: string, min: number, max: number) {
  const text = typeof value === "string" ? value.trim() : "";
  if (text.length < min || text.length > max) {
    throw new ApplicationError(`${label} must be between ${min} and ${max} characters.`);
  }
  return text;
}

function storeDetails(body: unknown) {
  if (!body || typeof body !== "object") throw new ApplicationError("Enter your store details.");
  const { storeName, description, portfolioUrl } = body as Record<string, unknown>;
  const details = {
    storeName: textField(storeName, "Store name", 2, 80),
    description: textField(description, "Store description", 20, 1000),
  };

  if (portfolioUrl === undefined || portfolioUrl === "") return details;
  const url = typeof portfolioUrl === "string" && portfolioUrl.length <= 2048 ? URL.parse(portfolioUrl.trim()) : null;
  if (!url || !["https:", "http:"].includes(url.protocol) || url.username || url.password) {
    throw new ApplicationError("Enter a valid HTTP or HTTPS portfolio URL.");
  }
  return { ...details, portfolioUrl: url.href };
}

function validateDecision(body: unknown): { applicationId: string; decision: "approved" | "rejected"; reason?: string } {
  if (!body || typeof body !== "object") throw new ApplicationError("Choose an application decision.");
  const { decision, applicationId, reason } = body as Record<string, unknown>;
  if (typeof applicationId !== "string" || !ObjectId.isValid(applicationId)) throw new ApplicationError("Invalid application ID.");
  if (decision !== "approved" && decision !== "rejected") throw new ApplicationError("Choose approved or rejected.");
  return { applicationId, decision, reason: decision === "rejected" ? textField(reason, "Rejection reason", 3, 500) : undefined };
}

const unavailable = { error: "Seller applications are temporarily unavailable" };

const handleApplicationError: ErrorRequestHandler = (error, _request, response, next) => {
  if (error instanceof ApplicationError) {
    response.status(400).json({ error: error.message });
    return;
  }
  if (error?.type === "entity.too.large") {
    response.status(413).json({ error: "Application data is too large." });
    return;
  }
  if (error?.type === "entity.parse.failed") {
    response.status(400).json({ error: "Invalid JSON request." });
    return;
  }
  if (error instanceof MongoNetworkError || error instanceof MongoServerSelectionError || (error instanceof MongoServerError && error.codeName === "MaxTimeMSExpired")) {
    response.status(503).json(unavailable);
    return;
  }
  next(error);
};

export function createSellerApplicationsRouter(clientOrigin: string, database: Db | null, authentication?: Authentication) {
  const router = Router();
  const users = database ? applicantsCollection(database) : null;
  const requireJson: RequestHandler = (request, response, next) => {
    const origin = request.get("Origin");
    if (origin && origin !== clientOrigin) {
      response.status(403).json({ error: "Request origin is not allowed." });
      return;
    }
    if (!request.is("application/json")) {
      response.status(415).json({ error: "Send application data as JSON." });
      return;
    }
    next();
  };
  const parseJson = express.json({ limit: "16kb" });

  router.use(verifyToken(authentication));

  router.get("/me", async (_request, response) => {
    const user: VerifiedUser = response.locals.user;
    if (user.role !== "buyer" && user.role !== "seller") {
      response.status(403).json({ error: "Seller applications are available to Buyers and Sellers." });
      return;
    }
    if (!users) { response.status(503).json(unavailable); return; }
    const current = await getMyApplication(users, user.id);
    if (!current) { response.status(401).json({ error: "Sign in required" }); return; }
    if (!isActiveAccount(current.accountStatus) || (current.role !== "buyer" && current.role !== "seller")) {
      response.status(403).json({ error: "Seller application access is unavailable." });
      return;
    }
    response.json({ role: current.role, application: current.application });
  });

  router.post("/me", verifyBuyer, requireJson, parseJson, async (request, response) => {
    if (!users) { response.status(503).json(unavailable); return; }
    const user: VerifiedUser = response.locals.user;
    const application = await submitApplication(users, user.id, storeDetails(request.body));
    if (!application) {
      response.status(409).json({ error: "You already have an application or your account status changed. Refresh to see its status." });
      return;
    }
    response.status(201).json({ application });
  });

  router.get("/", verifyAdmin, async (request, response) => {
    if (!users) { response.status(503).json(unavailable); return; }
    const rawStatus = request.query.status ?? "pending";
    const status = rawStatus === "all" ? "all" : applicationStatuses.find((value) => value === rawStatus);
    if (!status) throw new ApplicationError("Choose a valid application status.");
    const rawPage = request.query.page ?? "1";
    const page = typeof rawPage === "string" && /^\d+$/.test(rawPage) ? Number(rawPage) : 0;
    if (!Number.isSafeInteger(page) || page < 1 || page > 1_000_000) throw new ApplicationError("Invalid page number.");
    response.json(await listApplications(users, status, page));
  });

  router.post("/:applicantId/decision", verifyAdmin, requireJson, parseJson, async (request, response) => {
    if (!users) { response.status(503).json(unavailable); return; }
    const { applicantId } = request.params;
    if (typeof applicantId !== "string" || !ObjectId.isValid(applicantId)) throw new ApplicationError("Invalid applicant ID.");
    const { applicationId, decision, reason } = validateDecision(request.body);
    const admin: VerifiedUser = response.locals.user;
    const result = await reviewApplication(users, applicantId, applicationId, admin.id, decision, reason);
    if (!result) {
      response.status(409).json({ error: "The application is no longer pending or the applicant is not an active Buyer. Refresh to see the latest status." });
      return;
    }
    response.json(result);
  });

  router.use(handleApplicationError);
  return router;
}
