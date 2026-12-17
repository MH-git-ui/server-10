import { MongoClient } from "mongodb";

export function createMongoClient(uri: string | null) {
  if (!uri) return null;

  try {
    return new MongoClient(uri, {
      serverSelectionTimeoutMS: 2_000,
      connectTimeoutMS: 2_000,
      waitQueueTimeoutMS: 2_000,
      socketTimeoutMS: 5_000,
    });
  } catch {
    throw new Error("MONGODB_URI must contain a valid MongoDB connection string.");
  }
}
