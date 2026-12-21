import { ObjectId } from "mongodb";
import type { Db } from "mongodb";

type BuyerDetails = { phone: string; bio: string; revision: number };
type Buyer = {
  name: string;
  email: string;
  image?: string | null;
  role: string;
  accountStatus?: string | null;
  buyerProfile?: BuyerDetails;
  updatedAt: Date;
};
const projection = { _id: 0, name: 1, email: 1, image: 1, buyerProfile: 1 };
const profileFields = new Set(["name", "image", "phone", "bio", "revision"]);

export class BuyerProfileError extends Error {
  readonly status: number;

  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

function activeBuyer(buyerId: string) {
  return { _id: new ObjectId(buyerId), role: "buyer", accountStatus: { $in: ["active", null] } };
}

function profileDetails(buyer: Buyer | null) {
  if (!buyer) return null;
  return {
    name: buyer.name,
    email: buyer.email,
    image: buyer.image ?? "",
    phone: buyer.buyerProfile?.phone ?? "",
    bio: buyer.buyerProfile?.bio ?? "",
    revision: buyer.buyerProfile?.revision ?? 0,
  };
}

function readText(value: unknown, label: string, max: number) {
  if (typeof value !== "string" || value.trim().length > max) {
    throw new BuyerProfileError(`${label} must be text of up to ${max} characters.`);
  }
  return value.trim();
}

function validateProfile(body: Record<string, unknown>) {
  if (!body || Object.keys(body).some((field) => !profileFields.has(field))) {
    throw new BuyerProfileError("Only display name, profile photo, phone, and bio can be updated.");
  }
  const { revision } = body;
  if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 0 || revision === Number.MAX_SAFE_INTEGER) {
    throw new BuyerProfileError("Reload the profile before editing.");
  }
  const name = readText(body.name, "Display name", 80);
  if (!name) throw new BuyerProfileError("Enter a display name.");
  const image = readText(body.image, "Profile photo URL", 2_048);
  const url = image ? URL.parse(image) : null;
  if (image && (!url || !/^https?:\/\//i.test(image) || !["http:", "https:"].includes(url.protocol) || url.username || url.password || url.href.length > 2_048)) {
    throw new BuyerProfileError("Enter a valid HTTP or HTTPS profile photo URL.");
  }
  const phone = readText(body.phone, "Phone", 32);
  if (phone && (!/^\+?[\d(). -]+$/.test(phone) || !/^\d{7,15}$/.test(phone.replace(/\D/g, "")))) {
    throw new BuyerProfileError("Enter a valid phone number with 7 to 15 digits.");
  }
  const bio = readText(body.bio, "Bio", 1_500).replace(/\r\n?/g, "\n");
  return { revision, name, image: url?.href ?? null, phone, bio };
}

export async function getBuyerProfile(database: Db, buyerId: string) {
  return profileDetails(await database.collection<Buyer>("user").findOne(activeBuyer(buyerId), { projection, maxTimeMS: 3_000 }));
}

export async function updateBuyerProfile(database: Db, buyerId: string, body: Record<string, unknown>) {
  const { revision, name, image, phone, bio } = validateProfile(body);
  const account = activeBuyer(buyerId);
  const revisionFilter = revision === 0
    ? { $or: [{ "buyerProfile.revision": 0 }, { "buyerProfile.revision": { $exists: false } }] }
    : { "buyerProfile.revision": revision };
  const buyer = await database.collection<Buyer>("user").findOneAndUpdate(
    { ...account, ...revisionFilter },
    { $set: { name, image, updatedAt: new Date(), buyerProfile: { phone, bio, revision: revision + 1 } } },
    { projection, returnDocument: "after", maxTimeMS: 3_000 },
  );
  if (buyer) return profileDetails(buyer);
  if (!await getBuyerProfile(database, buyerId)) return null;
  throw new BuyerProfileError("Your profile changed since you opened it. Reload the page before saving.", 409);
}
