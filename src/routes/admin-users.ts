import express, { Router } from "express";
import type { ErrorRequestHandler, RequestHandler } from "express";
import { MongoNetworkError, MongoOperationTimeoutError, MongoServerError, MongoServerSelectionError, ObjectId } from "mongodb";
import type { Db } from "mongodb";
import type { Authentication } from "../auth.ts";
import { verifyAdmin, verifyToken } from "../authorization.ts";
import { changeUserRole, changeUserStatus, getUserDetails, listUsers, readRoleChange, readStatusChange, readUserId, readUsersQuery, UserManagementError } from "../admin/users.ts";

const unavailable = { error: "User management is temporarily unavailable." };
const missingUser = { error: "User not found." };

const handleUserManagementError: ErrorRequestHandler = (error, _request, response, next) => {
  if (error instanceof UserManagementError) {
    response.status(error.status).json({ error: error.message, code: error.code });
    return;
  }
  if (error?.type === "entity.parse.failed" || error?.type === "entity.too.large") {
    response.status(error.status).json({ error: "Invalid account change request body." });
    return;
  }
  if (error instanceof MongoNetworkError || error instanceof MongoServerSelectionError || error instanceof MongoOperationTimeoutError || (error instanceof MongoServerError && error.codeName === "MaxTimeMSExpired")) {
    response.status(503).json(unavailable);
    return;
  }
  next(error);
};

export function createAdminUsersRouter(clientOrigin: string, database: Db | null, authentication?: Authentication) {
  const router = Router();
  const requireJson: RequestHandler = (request, response, next) => {
    const origin = request.get("origin");
    if (origin && origin !== clientOrigin) { response.status(403).json({ error: "Request origin is not allowed." }); return; }
    if (!request.is("application/json")) { response.status(415).json({ error: "Send the account change as JSON." }); return; }
    next();
  };

  router.use(verifyToken(authentication), verifyAdmin);

  router.get("/", async (request, response) => {
    if (!database) { response.status(503).json(unavailable); return; }
    response.json(await listUsers(database, readUsersQuery(request.query)));
  });

  router.get("/:id", async (request, response) => {
    if (!database) { response.status(503).json(unavailable); return; }
    const user = await getUserDetails(database, readUserId(request.params.id));
    if (!user) { response.status(404).json(missingUser); return; }
    response.json({ user });
  });

  router.patch("/:id/status", requireJson, express.json({ limit: "8kb" }), async (request, response) => {
    if (!database) { response.status(503).json(unavailable); return; }
    const id = readUserId(request.params.id);
    const input = readStatusChange(request.body ?? {});
    const user = await changeUserStatus(database, id, new ObjectId(response.locals.user.id), input);
    if (!user) { response.status(404).json(missingUser); return; }
    response.json({ user });
  });

  router.patch("/:id/role", requireJson, express.json({ limit: "8kb" }), async (request, response) => {
    if (!database) { response.status(503).json(unavailable); return; }
    const id = readUserId(request.params.id);
    const adminId = new ObjectId(response.locals.user.id);
    const input = readRoleChange(request.body ?? {});
    const user = await changeUserRole(database, id, adminId, input);
    if (!user) { response.status(404).json(missingUser); return; }
    response.json({ user, ownAccount: id.equals(adminId) });
  });

  router.use(handleUserManagementError);
  return router;
}
