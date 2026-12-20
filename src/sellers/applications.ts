import { ObjectId } from "mongodb";
import type { Collection, Db, Filter } from "mongodb";

export const applicationStatuses = ["pending", "approved", "rejected"] as const;
export type ApplicationStatus = (typeof applicationStatuses)[number];

type StoreDetails = { storeName: string; description: string; portfolioUrl?: string };

export type SellerApplication = StoreDetails & {
  id: string;
  status: ApplicationStatus;
  submittedAt: Date;
  reviewedAt?: Date;
  reviewedBy?: string;
  rejectionReason?: string;
  source?: "admin";
};

type Applicant = {
  _id: ObjectId;
  name: string;
  email: string;
  role: string;
  accountStatus?: string | null;
  sellerApplication?: SellerApplication;
};

const applicationProjection = { _id: 1, name: 1, email: 1, role: 1, accountStatus: 1, sellerApplication: 1 };

export function applicantsCollection(database: Db) {
  return database.collection<Applicant>("user");
}

export function approvedSellerFilter(id: ObjectId) {
  return {
    _id: id,
    role: "seller",
    accountStatus: { $in: ["active", null] },
    "sellerApplication.status": "approved",
  };
}

function publicApplication(application: SellerApplication) {
  const { id, storeName, description, portfolioUrl, status, submittedAt, reviewedAt, rejectionReason, source } = application;
  return { id, storeName, description, portfolioUrl, status, submittedAt, reviewedAt, rejectionReason, source };
}

function adminApplication(record: Applicant) {
  if (!record.sellerApplication) return null;
  return {
    applicant: { id: record._id.toHexString(), name: record.name, email: record.email, role: record.role, accountStatus: record.accountStatus ?? "active" },
    application: publicApplication(record.sellerApplication),
  };
}

export async function getMyApplication(users: Collection<Applicant>, userId: string) {
  const record = await users.findOne({ _id: new ObjectId(userId) }, { projection: applicationProjection });
  if (!record) return null;
  return { role: record.role, accountStatus: record.accountStatus, application: record.sellerApplication ? publicApplication(record.sellerApplication) : null };
}

export async function submitApplication(users: Collection<Applicant>, userId: string, details: StoreDetails) {
  const submittedAt = new Date();
  const application: SellerApplication = { ...details, id: new ObjectId().toHexString(), status: "pending", submittedAt };
  const record = await users.findOneAndUpdate({
    _id: new ObjectId(userId),
    role: "buyer",
    accountStatus: { $in: ["active", null] },
    $or: [{ sellerApplication: { $exists: false } }, { "sellerApplication.status": "rejected" }],
  }, { $set: { sellerApplication: application, updatedAt: submittedAt } }, {
    returnDocument: "after",
    projection: applicationProjection,
  });

  return record?.sellerApplication ? publicApplication(record.sellerApplication) : null;
}

export async function listApplications(users: Collection<Applicant>, status: ApplicationStatus | "all", page: number) {
  const pageSize = 12;
  const match: Filter<Applicant> = {
    "sellerApplication.status": status === "all" ? { $in: [...applicationStatuses] } : status,
    "sellerApplication.source": { $ne: "admin" },
  };
  const result = await users.aggregate<{ rows: Applicant[]; count: { total: number }[] }>([
    { $match: match },
    { $project: applicationProjection },
    { $facet: {
      rows: [{ $sort: { "sellerApplication.submittedAt": -1, _id: -1 } }, { $skip: (page - 1) * pageSize }, { $limit: pageSize }],
      count: [{ $count: "total" }],
    } },
  ], { maxTimeMS: 3_000 }).next();

  const total = result?.count[0]?.total ?? 0;
  return {
    applications: (result?.rows ?? []).map(adminApplication).filter((item) => item !== null),
    pagination: { page, pageSize, total, totalPages: Math.ceil(total / pageSize) },
  };
}

export async function reviewApplication(
  users: Collection<Applicant>,
  applicantId: string,
  applicationId: string,
  adminId: string,
  decision: "approved" | "rejected",
  reason?: string,
) {
  const reviewedAt = new Date();
  const record = await users.findOneAndUpdate({
    _id: new ObjectId(applicantId),
    role: "buyer",
    accountStatus: { $in: ["active", null] },
    "sellerApplication.id": applicationId,
    "sellerApplication.status": "pending",
  }, {
    $set: {
      "sellerApplication.status": decision,
      "sellerApplication.reviewedAt": reviewedAt,
      "sellerApplication.reviewedBy": adminId,
      updatedAt: reviewedAt,
      ...(decision === "approved" ? { role: "seller" } : { "sellerApplication.rejectionReason": reason }),
    },
    ...(decision === "approved" ? { $inc: { accountStatusRevision: 1 } } : {}),
  }, { returnDocument: "after", projection: applicationProjection });
  return record ? adminApplication(record) : null;
}
