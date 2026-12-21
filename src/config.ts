import { resolve } from "node:path";

function readProductStorage(value: string | undefined): "disk" | "mongodb" {
  const storage = value?.trim() || "disk";
  if (storage !== "disk" && storage !== "mongodb") {
    throw new Error("PRIVATE_PRODUCT_STORAGE must be disk or mongodb.");
  }
  return storage;
}

export function readConfig(env: NodeJS.ProcessEnv) {
  const portValue = env.PORT?.trim() || "5000";
  const port = Number(portValue);
  if (!/^\d+$/.test(portValue) || port < 1 || port > 65535) {
    throw new Error("PORT must be a whole number between 1 and 65535.");
  }

  const clientUrl = URL.parse(env.CLIENT_ORIGIN?.trim() || "http://localhost:3000");
  if (
    !clientUrl ||
    !["http:", "https:"].includes(clientUrl.protocol) ||
    clientUrl.pathname !== "/" ||
    clientUrl.search ||
    clientUrl.hash ||
    clientUrl.username ||
    clientUrl.password
  ) {
    throw new Error("CLIENT_ORIGIN must be an HTTP or HTTPS origin such as http://localhost:3000.");
  }

  const authSecret = env.BETTER_AUTH_SECRET?.trim();
  if (authSecret && authSecret.length < 32) {
    throw new Error("BETTER_AUTH_SECRET must be at least 32 characters.");
  }

  const googleClientId = env.GOOGLE_CLIENT_ID?.trim();
  const googleClientSecret = env.GOOGLE_CLIENT_SECRET?.trim();
  const currency = env.PIXELMART_CURRENCY?.trim().toUpperCase() || "USD";
  if (!/^[A-Z]{3}$/.test(currency)) throw new Error("PIXELMART_CURRENCY must be a three-letter currency code.");
  const stripeSecretKey = env.STRIPE_SECRET_KEY?.trim();
  const stripeWebhookSecret = env.STRIPE_WEBHOOK_SECRET?.trim();

  return {
    host: env.HOST?.trim() || "127.0.0.1",
    port,
    clientOrigin: clientUrl.origin,
    mongoUri: env.MONGODB_URI?.trim() || null,
    mongoDatabase: env.MONGODB_DB?.trim() || "pixelmart",
    productStorageDir: resolve(env.PRIVATE_PRODUCT_DIR?.trim() || "private-products"),
    productStorage: readProductStorage(env.PRIVATE_PRODUCT_STORAGE),
    currency,
    stripe: stripeSecretKey && stripeWebhookSecret ? { secretKey: stripeSecretKey, webhookSecret: stripeWebhookSecret } : undefined,
    authSecret,
    authTransactions: env.MONGODB_AUTH_TRANSACTIONS === "true",
    google: googleClientId && googleClientSecret ? { clientId: googleClientId, clientSecret: googleClientSecret } : undefined,
  };
}
