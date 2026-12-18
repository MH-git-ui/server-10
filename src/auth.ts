import { mongodbAdapter } from "@better-auth/mongo-adapter";
import { betterAuth } from "better-auth";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { fromNodeHeaders, toNodeHandler } from "better-auth/node";
import type { IncomingHttpHeaders } from "node:http";
import type { Db, MongoClient } from "mongodb";
import { isActiveAccount } from "./authorization.ts";
import type { readConfig } from "./config.ts";

type AuthConfig = Pick<ReturnType<typeof readConfig>, "clientOrigin" | "google"> & { secret: string };

export function createAuthentication(database: Db, config: AuthConfig, transactionClient?: MongoClient) {
  const auth = betterAuth({
    appName: "PixelMart",
    database: mongodbAdapter(database, { client: transactionClient }),
    baseURL: config.clientOrigin,
    secret: config.secret,
    trustedOrigins: [config.clientOrigin],
    advanced: {
      cookiePrefix: "pixelmart",
      ipAddress: { ipAddressHeaders: ["x-pixelmart-client-ip"] },
    },
    emailAndPassword: { enabled: true, minPasswordLength: 6, maxPasswordLength: 128 },
    session: { cookieCache: { enabled: false } },
    user: {
      additionalFields: {
        role: {
          type: ["buyer", "seller", "admin"],
          defaultValue: "buyer",
          input: false,
          required: false,
        },
        accountStatus: {
          type: ["active", "blocked"],
          defaultValue: "active",
          input: false,
          required: false,
        },
      },
    },
    databaseHooks: {
      session: {
        create: {
          before: async (session, context) => {
            if (!context) throw new APIError("INTERNAL_SERVER_ERROR", { message: "Unable to verify the account." });
            const user = await context.context.internalAdapter.findUserById(session.userId);
            const status = user && "accountStatus" in user ? user.accountStatus : undefined;
            if (!user || !isActiveAccount(status)) {
              throw new APIError("FORBIDDEN", { code: "ACCOUNT_BLOCKED", message: "Your account is blocked." });
            }
          },
        },
      },
    },
    account: { accountLinking: { enabled: false } },
    socialProviders: config.google ? { google: config.google } : {},
    hooks: {
      before: createAuthMiddleware(async (context) => {
        if (context.path !== "/sign-up/email") return;

        const { name, image, password } = context.body;
        if (typeof name !== "string" || !name.trim() || name.trim().length > 80) {
          throw new APIError("BAD_REQUEST", { message: "Enter a name of up to 80 characters." });
        }

        const photo = typeof image === "string" && image.length <= 2048 ? URL.parse(image.trim()) : null;
        if (!photo || !["https:", "http:"].includes(photo.protocol) || photo.username || photo.password) {
          throw new APIError("BAD_REQUEST", { message: "Enter a valid HTTP or HTTPS profile photo URL." });
        }

        if (typeof password !== "string" || !/[A-Z]/.test(password) || !/[a-z]/.test(password)) {
          throw new APIError("BAD_REQUEST", { message: "Use at least one uppercase and one lowercase letter in your password." });
        }

        return { context: { body: { ...context.body, name: name.trim(), image: photo.href } } };
      }),
    },
  });

  return {
    handler: toNodeHandler(auth),
    googleEnabled: Boolean(config.google),
    getSession: (headers: IncomingHttpHeaders) => auth.api.getSession({
      headers: fromNodeHeaders(headers),
      query: { disableCookieCache: true, disableRefresh: true },
    }),
  };
}

export type Authentication = ReturnType<typeof createAuthentication>;
