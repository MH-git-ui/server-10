import { Router } from "express";
import type { Authentication } from "../auth.ts";
import { verifyAdmin, verifyBuyer, verifySeller, verifyToken } from "../authorization.ts";
import type { RequestHandler } from "express";

const sendUser: RequestHandler = (_request, response) => {
  response.json({ user: response.locals.user });
};

export function createDashboardRouter(authentication?: Authentication) {
  const router = Router();
  router.use(verifyToken(authentication));
  router.get("/session", sendUser);
  router.get("/buyer", verifyBuyer, sendUser);
  router.get("/seller", verifySeller, sendUser);
  router.get("/admin", verifyAdmin, sendUser);
  return router;
}
