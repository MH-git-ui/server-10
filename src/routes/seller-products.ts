import { Router } from "express";
import type { ErrorRequestHandler, RequestHandler } from "express";
import multer from "multer";
import { MongoNetworkError, MongoServerError, MongoServerSelectionError, ObjectId } from "mongodb";
import type { Db } from "mongodb";
import type { Product } from "../catalog/products.ts";
import type { Authentication } from "../auth.ts";
import { verifySeller, verifyToken } from "../authorization.ts";
import type { VerifiedUser } from "../authorization.ts";
import { createProductCategories } from "../products/categories.ts";
import { getApprovedStore, persistSubmission } from "../products/submission.ts";
import { allowedFileTypes, maxProductBytes, ProductInputError, productFileType, validateProductFields } from "../products/validation.ts";
import { getManagedProduct, listManagedProducts, ManagementInputError, readManagementQuery } from "../products/management.ts";

const unavailable = { error: "Product submission is temporarily unavailable." };

const handleUploadError: ErrorRequestHandler = (error, _request, response, next) => {
  if (error instanceof ProductInputError || error instanceof ManagementInputError) { response.status(400).json({ error: error.message }); return; }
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

export function createSellerProductsRouter(clientOrigin: string, database: Db | null, storageDir: string, authentication?: Authentication) {
  const router = Router();
  const categories = database ? createProductCategories(database) : null;
  const products = database?.collection<Product>("products");
  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { files: 1, fileSize: maxProductBytes + 1, fields: 12, fieldSize: 16_384, parts: 13 },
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

  router.use(verifyToken(authentication), verifySeller);

  router.get("/options", async (_request, response) => {
    if (!categories || !database) { response.status(503).json(unavailable); return; }
    const seller = response.locals.user as VerifiedUser;
    if (!await getApprovedStore(database, seller.id)) { response.status(403).json({ error: "An approved seller application is required." }); return; }
    response.json({ categories: await categories.listActive(), allowedFileTypes, maxProductBytes });
  });

  router.get("/", async (request, response) => {
    if (!products || !database) { response.status(503).json(unavailable); return; }
    const user: VerifiedUser = response.locals.user;
    if (!await getApprovedStore(database, user.id)) { response.status(403).json({ error: "An approved seller application is required." }); return; }
    response.json(await listManagedProducts(products, readManagementQuery(request.query), user.id));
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
    if (!categories || !database) { response.status(503).json(unavailable); return; }
    const user = response.locals.user as VerifiedUser;
    const displayName = await getApprovedStore(database, user.id);
    if (!displayName) { response.status(403).json({ error: "An approved seller application is required." }); return; }

    const fields = validateProductFields(request.body ?? {});
    if (!await categories.isActive(fields.category)) throw new ProductInputError("Select an active category.");
    if (!request.file) throw new ProductInputError("Choose a digital product file.");
    const product = await persistSubmission(database, storageDir, { id: user.id, displayName }, fields, request.file);
    response.status(product.created ? 201 : 200).json({ product: { id: product.id, name: product.name, status: product.status } });
  });

  router.use(handleUploadError);
  return router;
}
