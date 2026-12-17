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

  return {
    host: env.HOST?.trim() || "127.0.0.1",
    port,
    clientOrigin: clientUrl.origin,
    mongoUri: env.MONGODB_URI?.trim() || null,
    mongoDatabase: env.MONGODB_DB?.trim() || "pixelmart",
  };
}
