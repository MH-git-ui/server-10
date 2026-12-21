import express, { Router } from "express";
import type { ErrorRequestHandler, RequestHandler, Response } from "express";
import multer from "multer";
import { MongoNetworkError, MongoServerError, MongoServerSelectionError, ObjectId } from "mongodb";
import type { Collection, Db } from "mongodb";
import type { Product } from "../catalog/products.ts";
import type { Authentication } from "../auth.ts";
import { verifySeller, verifyToken } from "../authorization.ts";
import type { VerifiedUser } from "../authorization.ts";
import { createProductCategories } from "../products/categories.ts";
import type { PrivateProductStorage } from "../products/private-storage.ts";
import { getApprovedStore, persistSubmission } from "../products/submission.ts";
import { allowedFileTypes, maxProductBytes, ProductInputError, productFileType, validateProductDetails, validateProductFields } from "../products/validation.ts";
import { getManagedProduct, listManagedProducts, ManagementInputError, readManagementQuery, readProductRevision } from "../products/management.ts";
import { manageSellerProduct, readSellerDecision, updateSellerProduct } from "../products/seller-management.ts";

const unavailable = { error: "Product submission is temporarily unavailable." };

const handleUploadError: ErrorRequestHandler = (error, _request, response, next) => {
  if (error instanceof ProductInputError || error instanceof ManagementInputError) { response.status(400).json({ error: error.message }); return; }
  if (error?.type === "entity.parse.failed") { response.status(400).json({ error: "Invalid JSON request." }); return; }
  if (error?.type === "entity.too.large") { response.status(413).json({ error: "Product decision is too large." }); return; }
  if (error instanceof multer.MulterError) {
    const tooLarge = error.code === "LIMIT_FILE_SIZE";
    response.status(tooLarge ? 413 : 400).json({ error: tooLarge ? "The digital product file must be at most 10 MB." : "Invalid product upload or too many fields." });
    return;
  }
  if (error instanceof MongoNetworkError || error instanceof MongoServerSelectionError || (error instanceof MongoServerError && error.codeName === "MaxTimeMSExpired")) {
    response.status(503).json(unavailable);
    return;
  }
  next(error);
};

async function respondToConflict(products: Collection<Product>, id: ObjectId, sellerId: string, response: Response) {
  const current = await products.findOne({ _id: id, "seller.id": sellerId, deletedAt: { $exists: false } }, { projection: { _id: 1 } });
  if (!current) { response.status(404).json({ error: "Product not found." }); return; }
  response.status(409).json({ error: "This product changed since you opened it. Refresh and review its latest information." });
}

export function createSellerProductsRouter(clientOrigin: string, database: Db | null, storage: PrivateProductStorage | null, authentication?: Authentication) {
  const router = Router();
  const categories = database ? createProductCategories(database) : null;
  const products = database?.collection<Product>("products");
  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { files: 1, fileSize: maxProductBytes + 1, fields: 12, fieldSize: 16_384, parts: 14 },
    fileFilter: (_request, file, callback) => {
      try { productFileType(file.originalname); callback(null, true); }
      catch (error) { callback(error as Error); }
    },
  });
  const requireMultipart: RequestHandler = (request, response, next) => {
    const origin = request.get("Origin");
    if (origin && origin !== clientOrigin) { response.status(403).json({ error: "Request origin is not allowed." }); return; }
    if (!request.is("multipart/form-data")) { response.status(415).json({ error: "Send product data as multipart form data." }); return; }
    next();
  };
  const requireJson: RequestHandler = (request, response, next) => {
    const origin = request.get("Origin");
    if (origin && origin !== clientOrigin) { response.status(403).json({ error: "Request origin is not allowed." }); return; }
    if (!request.is("application/json")) { response.status(415).json({ error: "Send the product decision as JSON." }); return; }
    next();
  };

  router.use(verifyToken(authentication), verifySeller);

  router.get("/options", async (_request, response) => {
    if (!categories || !database) { response.status(503).json(unavailable); return; }
    const seller = response.locals.user as VerifiedUser;
    if (!await getApprovedStore(database, seller.id)) { response.status(403).json({ error: "An approved seller application is required." }); return; }
    response.json({ categories: await categories.listActive(), allowedFileTypes, maxProductBytes });
  });

  router.get("/", async (request, response) => {
    if (!database) { response.status(503).json(unavailable); return; }
    const user: VerifiedUser = response.locals.user;
    if (!await getApprovedStore(database, user.id)) { response.status(403).json({ error: "An approved seller application is required." }); return; }
    response.json(await listManagedProducts(database, readManagementQuery(request.query), user.id));
  });

  router.get("/:id", async (request, response) => {
    const { id } = request.params;
    if (!ObjectId.isValid(id)) throw new ManagementInputError("Invalid product ID.");
    if (!products || !database) { response.status(503).json(unavailable); return; }
    const user: VerifiedUser = response.locals.user;
    if (!await getApprovedStore(database, user.id)) { response.status(403).json({ error: "An approved seller application is required." }); return; }
    const product = await getManagedProduct(products, new ObjectId(id), user.id);
    if (!product) { response.status(404).json({ error: "Product not found." }); return; }
    response.json({ product });
  });

  router.post("/", requireMultipart, upload.single("productFile"), async (request, response) => {
    if (!categories || !database || !storage) { response.status(503).json(unavailable); return; }
    const user = response.locals.user as VerifiedUser;
    const displayName = await getApprovedStore(database, user.id);
    if (!displayName) { response.status(403).json({ error: "An approved seller application is required." }); return; }

    const fields = validateProductFields(request.body ?? {});
    if (!await categories.isActive(fields.category)) throw new ProductInputError("Select an active category.");
    if (!request.file) throw new ProductInputError("Choose a digital product file.");
    const product = await persistSubmission(database, storage, { id: user.id, displayName }, fields, request.file);
    response.status(product.created ? 201 : 200).json({ product: { id: product.id, name: product.name, status: product.status } });
  });

  router.patch("/:id", requireMultipart, upload.single("productFile"), async (request, response) => {
    const { id } = request.params;
    if (typeof id !== "string" || !ObjectId.isValid(id)) throw new ManagementInputError("Invalid product ID.");
    if (!products || !categories || !database || !storage) { response.status(503).json(unavailable); return; }
    const user: VerifiedUser = response.locals.user;
    if (!await getApprovedStore(database, user.id)) { response.status(403).json({ error: "An approved seller application is required." }); return; }
    const body = request.body ?? {};
    const revision = readProductRevision({
      expectedStatus: body.expectedStatus,
      expectedRevision: typeof body.expectedRevision === "string" && /^\d+$/.test(body.expectedRevision) ? Number(body.expectedRevision) : undefined,
    });
    const details = validateProductDetails(body);
    if (!await categories.isActive(details.category)) throw new ProductInputError("Select an active category.");
    const productId = new ObjectId(id);
    const result = await updateSellerProduct(products, productId, user.id, revision, details, request.file, storage);
    if (!result) { await respondToConflict(products, productId, user.id, response); return; }
    response.json({ product: result });
  });

  router.post("/:id/manage", requireJson, express.json({ limit: "8kb" }), async (request, response) => {
    const { id } = request.params;
    if (typeof id !== "string" || !ObjectId.isValid(id)) throw new ManagementInputError("Invalid product ID.");
    if (!products || !database) { response.status(503).json(unavailable); return; }
    const user: VerifiedUser = response.locals.user;
    if (!await getApprovedStore(database, user.id)) { response.status(403).json({ error: "An approved seller application is required." }); return; }
    const productId = new ObjectId(id);
    const result = await manageSellerProduct(products, productId, user.id, readSellerDecision(request.body));
    if (!result) { await respondToConflict(products, productId, user.id, response); return; }
    response.json({ product: result });
  });

  router.use(handleUploadError);
  return router;
}
