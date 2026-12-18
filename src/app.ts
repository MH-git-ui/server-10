import cors from "cors";
import express from "express";
import type { ErrorRequestHandler } from "express";
import type { Db } from "mongodb";
import type { Authentication } from "./auth.ts";
import { createCatalogRouter } from "./routes/catalog.ts";
import { createHealthRouter } from "./routes/health.ts";

const handleError: ErrorRequestHandler = (error, _request, response, next) => {
  if (response.headersSent) {
    next(error);
    return;
  }

  console.error("Unhandled request error", error instanceof Error ? error.name : "UnknownError");
  response.status(500).json({ error: "Internal server error" });
};

export function createApp(clientOrigin: string, database: Db | null, authentication?: Authentication) {
  const app = express();
  app.disable("x-powered-by");
  app.use(cors({
    origin: (origin, callback) => callback(null, origin === clientOrigin),
    credentials: true,
  }));

  app.use(createHealthRouter(database));
  app.use("/api/products", createCatalogRouter(database));
  app.get("/api/auth/settings", (_request, response) => {
    response.set("Cache-Control", "no-store").json({ googleEnabled: authentication?.googleEnabled ?? false });
  });
  app.all("/api/auth/*splat", (request, response) => {
    response.set("Cache-Control", "no-store");
    if (!authentication) {
      response.status(503).json({ message: "Authentication is temporarily unavailable." });
      return;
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
