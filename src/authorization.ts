import { isAPIError } from "better-auth/api";
import type { RequestHandler } from "express";
import type { Authentication } from "./auth.ts";

export const roles = ["buyer", "seller", "admin"] as const;
export type Role = (typeof roles)[number];

function isRole(role: unknown): role is Role {
  return roles.some((allowedRole) => allowedRole === role);
}

export function isActiveAccount(status: unknown) {
  // Accounts created before accountStatus was introduced are active.
  return status === undefined || status === null || status === "active";
}

export type VerifiedUser = {
  id: string;
  name: string;
  email: string;
  image?: string | null;
  role: Role;
};

export function verifyToken(authentication?: Authentication): RequestHandler {
  return async (request, response, next) => {
    response.set("Cache-Control", "private, no-store");

    if (!authentication) {
      response.status(503).json({ error: "Authentication is temporarily unavailable" });
      return;
    }

    let session: Awaited<ReturnType<Authentication["getSession"]>>;
    try {
      session = await authentication.getSession(request.headers);
    } catch (error) {
      if (isAPIError(error) && error.statusCode === 401) {
        response.status(401).json({ error: "Sign in required" });
      } else {
        response.status(503).json({ error: "Authentication is temporarily unavailable" });
      }
      return;
    }

    if (!session?.user) {
      response.status(401).json({ error: "Sign in required" });
      return;
    }

    const { id, name, email, image, role, accountStatus } = session.user;
    if (!isActiveAccount(accountStatus)) {
      response.status(403).json({ code: "ACCOUNT_BLOCKED", error: "Your account is blocked" });
      return;
    }
    if (!isRole(role)) {
      response.status(403).json({ code: "FORBIDDEN", error: "Account role is not authorized" });
      return;
    }

    const user: VerifiedUser = { id, name, email, image, role };
    response.locals.user = user;
    next();
  };
}

function verifyRole(role: Role): RequestHandler {
  return (_request, response, next) => {
    const user: VerifiedUser | undefined = response.locals.user;
    if (!user) {
      response.status(401).json({ error: "Sign in required" });
      return;
    }
    if (user.role !== role) {
      response.status(403).json({ code: "FORBIDDEN", error: "You do not have access to this resource" });
      return;
    }
    next();
  };
}

export const verifyBuyer = verifyRole("buyer");
export const verifySeller = verifyRole("seller");
export const verifyAdmin = verifyRole("admin");
