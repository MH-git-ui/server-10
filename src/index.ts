import { createApp } from "./app.ts";
import { createAuthentication } from "./auth.ts";
import { readConfig } from "./config.ts";
import { createMongoClient } from "./database.ts";
import Stripe from "stripe";

const config = readConfig(process.env);
const mongoClient = createMongoClient(config.mongoUri);
const database = mongoClient?.db(config.mongoDatabase) ?? null;
const authentication = database && config.authSecret ? createAuthentication(database, {
  clientOrigin: config.clientOrigin,
  google: config.google,
  secret: config.authSecret,
}, config.authTransactions ? mongoClient ?? undefined : undefined) : undefined;
const gateway = config.stripe ? {
  stripe: new Stripe(config.stripe.secretKey, { maxNetworkRetries: 1, timeout: 10_000 }),
  webhookSecret: config.stripe.webhookSecret,
} : undefined;
const app = createApp(config.clientOrigin, database, authentication, config.productStorageDir, config.currency, gateway, config.productStorage);

const server = app.listen(config.port, config.host, () => {
  console.info(`PixelMart API listening on ${config.host}:${config.port}`);
});

server.once("error", (error) => {
  console.error("PixelMart could not start the HTTP server", error.message);
  process.exitCode = 1;
});

let shuttingDown = false;

function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;

  const deadline = setTimeout(() => server.closeAllConnections(), 10_000);
  deadline.unref();

  server.close(async (error) => {
    clearTimeout(deadline);
    if (error) process.exitCode = 1;

    try {
      await mongoClient?.close();
    } catch {
      console.error("PixelMart could not close the MongoDB client.");
      process.exitCode = 1;
    }
  });
}

process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
