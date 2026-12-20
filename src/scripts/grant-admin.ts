import { readConfig } from "../config.ts";
import { createMongoClient } from "../database.ts";

const email = process.argv[2]?.trim().toLowerCase();
if (!email || process.argv.length !== 3) throw new Error("Usage: pnpm grant-admin <existing-account-email>");

const config = readConfig(process.env);
const client = createMongoClient(config.mongoUri);
if (!client) throw new Error("Set MONGODB_URI before running this command.");

try {
  const users = client.db(config.mongoDatabase).collection("user");
  const activeFilter = { email, accountStatus: { $in: ["active", null] } };
  const result = await users.updateOne({ ...activeFilter, role: { $in: ["buyer", "seller"] } }, {
    $set: { role: "admin", updatedAt: new Date() },
    $inc: { accountStatusRevision: 1 },
  });

  if (result.modifiedCount === 1) console.info("Admin access granted to the selected account.");
  else if (await users.findOne({ ...activeFilter, role: "admin" })) console.info("The selected account already has Admin access.");
  else throw new Error("No active Buyer or Seller account matches that email.");
} finally {
  await client.close();
}
