import { ObjectId } from "mongodb";
import type { Db } from "mongodb";
import { approvedSellerFilter } from "./applications.ts";

type ProfileFields = {
  bio: string;
  contactEmail: string;
  contactPhone: string;
  websiteUrl: string;
  revision: number;
};

type Seller = {
  _id: ObjectId;
  name: string;
  image?: string | null;
  role: string;
  accountStatus?: string | null;
  sellerApplication?: { status: string; storeName: string; description: string };
  sellerProfile?: ProfileFields;
  updatedAt: Date;
};

const storeProjection = {
  image: 1,
  "sellerApplication.storeName": 1,
  "sellerApplication.description": 1,
  "sellerProfile.bio": 1,
  "sellerProfile.contactEmail": 1,
  "sellerProfile.contactPhone": 1,
  "sellerProfile.websiteUrl": 1,
};
const editorProjection = { ...storeProjection, name: 1, "sellerProfile.revision": 1 };

export class SellerProfileError extends Error {
  readonly status: number;

  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

function readText(value: unknown, label: string, max: number) {
  if (value == null) return "";
  if (typeof value !== "string" || value.trim().length > max) {
    throw new SellerProfileError(`${label} must be at most ${max} characters.`);
  }
  return value.trim();
}

function webUrl(value: string) {
  if (!/^https?:\/\//i.test(value)) return undefined;
  try {
    const url = new URL(value);
    if (!url.username && !url.password) return url.href;
  } catch {
    return undefined;
  }
}

function readWebUrl(value: unknown, label: string) {
  const text = readText(value, label, 2_048);
  if (!text) return "";
  const url = webUrl(text);
  if (!url || url.length > 2_048) throw new SellerProfileError(`${label} must be a valid HTTP or HTTPS URL.`);
  return url;
}

function validateProfile(body: Record<string, unknown>) {
  const { revision } = body;
  if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 0 || revision === Number.MAX_SAFE_INTEGER) {
    throw new SellerProfileError("Reload the profile before editing.");
  }
  const name = readText(body.name, "Account display name", 80);
  if (!name) throw new SellerProfileError("Enter an account display name.");
  const image = readWebUrl(body.image, "Profile photo URL");
  const bioText = typeof body.bio === "string" ? body.bio.replace(/\r\n?/g, "\n") : body.bio;
  const bio = readText(bioText, "Bio", 1_500);
  const contactEmail = readText(body.contactEmail, "Public email", 254);
  if (contactEmail && !/^[\w.!#$%&'*+\/=?^`{|}~-]+@[a-z\d-]+(?:\.[a-z\d-]+)+$/i.test(contactEmail)) {
    throw new SellerProfileError("Enter a valid public email address.");
  }
  const contactPhone = readText(body.contactPhone, "Public phone", 32);
  if (contactPhone && (!/^\+?[\d(). -]+$/.test(contactPhone) || !/^\d{7,15}$/.test(contactPhone.replace(/\D/g, "")))) {
    throw new SellerProfileError("Enter a valid public phone number.");
  }
  const websiteUrl = readWebUrl(body.websiteUrl, "Website URL");
  return { name, image, revision, bio, contactEmail, contactPhone, websiteUrl };
}

function publicStore(seller: Seller | null) {
  const storeName = seller?.sellerApplication?.storeName?.trim();
  if (!seller || !storeName) return null;
  return {
    id: seller._id.toHexString(),
    storeName,
    image: webUrl(seller.image ?? "") ?? "",
    bio: seller.sellerProfile?.bio ?? seller.sellerApplication?.description ?? "",
    contactEmail: seller.sellerProfile?.contactEmail ?? "",
    contactPhone: seller.sellerProfile?.contactPhone ?? "",
    websiteUrl: webUrl(seller.sellerProfile?.websiteUrl ?? "") ?? "",
  };
}

function editorProfile(seller: Seller | null) {
  const store = publicStore(seller);
  if (!store || !seller) return null;
  return { ...store, name: seller.name, revision: seller.sellerProfile?.revision ?? 0 };
}

export async function getPublicStore(db: Db, sellerId: ObjectId) {
  const seller = await db.collection<Seller>("user").findOne(approvedSellerFilter(sellerId), {
    projection: storeProjection,
    maxTimeMS: 3_000,
  });
  return publicStore(seller);
}

export async function getSellerProfile(db: Db, sellerId: string) {
  const seller = await db.collection<Seller>("user").findOne(approvedSellerFilter(new ObjectId(sellerId)), {
    projection: editorProjection,
    maxTimeMS: 3_000,
  });
  return editorProfile(seller);
}

export async function updateSellerProfile(db: Db, sellerId: string, body: Record<string, unknown>) {
  const { name, image, revision, ...details } = validateProfile(body);
  const filter = {
    ...approvedSellerFilter(new ObjectId(sellerId)),
    "sellerApplication.storeName": { $type: "string" as const, $regex: /\S/ },
    ...(revision === 0
      ? { $or: [{ "sellerProfile.revision": 0 }, { "sellerProfile.revision": { $exists: false } }] }
      : { "sellerProfile.revision": revision }),
  };
  const seller = await db.collection<Seller>("user").findOneAndUpdate(filter, {
    $set: { name, image: image || null, updatedAt: new Date(), sellerProfile: { ...details, revision: revision + 1 } },
  }, { returnDocument: "after", projection: editorProjection, maxTimeMS: 3_000 });
  const profile = editorProfile(seller);
  if (profile) return profile;
  if (!await getSellerProfile(db, sellerId)) return null;
  throw new SellerProfileError("This profile changed since you opened it. Reload the page before saving.", 409);
}
