import { ObjectId } from "mongodb";
import type { ClientSession, Db, Filter } from "mongodb";
import { isActiveAccount, roles } from "../authorization.ts";
import type { Role } from "../authorization.ts";
import type { SellerApplication } from "../sellers/applications.ts";

type AccountStatus = "active" | "blocked";

type User = {
  _id: ObjectId;
  name: string;
  email: string;
  emailVerified?: boolean;
  role: Role;
  accountStatus?: AccountStatus | null;
  accountStatusRevision?: number;
  adminModerationSequence?: number;
  sellerApplication?: SellerApplication;
  createdAt?: Date;
  updatedAt?: Date;
};

const userProjection = { name: 1, email: 1, role: 1, accountStatus: 1, accountStatusRevision: 1, createdAt: 1 };
const detailProjection = { ...userProjection, emailVerified: 1, updatedAt: 1, "sellerApplication.storeName": 1, "sellerApplication.status": 1 };
const supportedUsers = { role: { $in: [...roles] } };
const activeAccount = { accountStatus: { $in: ["active", null] as (AccountStatus | null)[] } };

export class UserManagementError extends Error {
  readonly status: number;
  readonly code?: string;

  constructor(status: number, message: string, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function readUserId(value: unknown) {
  if (typeof value !== "string" || !ObjectId.isValid(value)) throw new UserManagementError(400, "Invalid user ID.");
  return new ObjectId(value);
}

function userRow(user: User) {
  const accountStatus: AccountStatus = isActiveAccount(user.accountStatus) ? "active" : "blocked";
  return {
    id: user._id.toHexString(),
    name: user.name,
    email: user.email,
    role: user.role,
    accountStatus,
    revision: user.accountStatusRevision ?? 0,
    createdAt: user.createdAt ?? null,
  };
}

export function readUsersQuery({ q = "", page = "1" }: Record<string, unknown>) {
  if (typeof q !== "string" || q.trim().length > 120) throw new UserManagementError(400, "Search must be at most 120 characters.");
  if (typeof page !== "string" || !/^[1-9]\d{0,5}$/.test(page)) throw new UserManagementError(400, "Invalid page.");
  return { q: q.trim(), page: Number(page) };
}

export async function listUsers(db: Db, { q, page }: ReturnType<typeof readUsersQuery>) {
  const pageSize = 12;
  const match: Filter<User> = { ...supportedUsers };
  if (q) {
    const literal = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
    match.$or = [{ name: literal }, { email: literal }];
  }
  const result = await db.collection<User>("user").aggregate<{ users: User[]; count: { total: number }[] }>([
    { $match: match },
    { $project: userProjection },
    { $facet: {
      users: [{ $sort: { createdAt: -1, _id: -1 } }, { $skip: (page - 1) * pageSize }, { $limit: pageSize }],
      count: [{ $count: "total" }],
    } },
  ], { maxTimeMS: 3_000 }).next();
  const total = result?.count[0]?.total ?? 0;
  return {
    users: (result?.users ?? []).map(userRow),
    pagination: { page, pageSize, total, totalPages: Math.ceil(total / pageSize) },
  };
}

export async function getUserDetails(db: Db, id: ObjectId) {
  const user = await db.collection<User>("user").findOne({ _id: id, ...supportedUsers }, { projection: detailProjection, maxTimeMS: 3_000 });
  return user ? {
    ...userRow(user),
    emailVerified: user.emailVerified === true,
    updatedAt: user.updatedAt ?? null,
    sellerStoreName: existingStoreName(user),
    sellerStoreApproved: user.sellerApplication?.status === "approved" && Boolean(existingStoreName(user)),
  } : null;
}

function readRevision(value: unknown) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value === Number.MAX_SAFE_INTEGER) {
    throw new UserManagementError(400, "Reload the user’s details before making changes.");
  }
  return value;
}

export function readStatusChange(body: Record<string, unknown>): { status: AccountStatus; revision: number } {
  const { status, revision } = body;
  if (status !== "active" && status !== "blocked") throw new UserManagementError(400, "Choose Active or Blocked.");
  return { status, revision: readRevision(revision) };
}

export function readRoleChange(body: Record<string, unknown>) {
  const role = roles.find((allowed) => allowed === body.role);
  if (!role) throw new UserManagementError(400, "Choose Buyer, Seller, or Admin.");
  const storeName = body.storeName;
  if (storeName !== undefined && (role !== "seller" || typeof storeName !== "string" || storeName.trim().length < 2 || storeName.trim().length > 80)) {
    throw new UserManagementError(400, "A new Seller store name must be between 2 and 80 characters.");
  }
  return { role, revision: readRevision(body.revision), storeName: typeof storeName === "string" ? storeName.trim() : undefined };
}

function accountChanged() {
  return new UserManagementError(409, "This account changed since you opened it. Review the current role and status.", "STATUS_CHANGED");
}

function existingStoreName(user: User) {
  const name = user.sellerApplication?.storeName;
  return typeof name === "string" ? name.trim() : "";
}

async function readTarget(db: Db, id: ObjectId, revision: number, includeApplication = false) {
  const projection = includeApplication ? { ...userProjection, sellerApplication: 1 } : userProjection;
  const user = await db.collection<User>("user").findOne({ _id: id, ...supportedUsers }, { projection, maxTimeMS: 3_000 });
  if (user && (user.accountStatusRevision ?? 0) !== revision) throw accountChanged();
  return user;
}

type AccessUpdate = Partial<Pick<User, "role" | "accountStatus" | "sellerApplication">>;

async function writeAccess(db: Db, target: User, fields: AccessUpdate, match: Filter<User>, session?: ClientSession) {
  const revision = target.accountStatusRevision ?? 0;
  const updated = await db.collection<User>("user").findOneAndUpdate({
    ...match,
    _id: target._id,
    role: target.role,
    accountStatus: isActiveAccount(target.accountStatus) ? activeAccount.accountStatus : target.accountStatus,
    ...(revision === 0
      ? { $or: [{ accountStatusRevision: 0 }, { accountStatusRevision: { $exists: false } }] }
      : { accountStatusRevision: revision }),
  }, {
    $set: { ...fields, updatedAt: new Date() },
    $inc: { accountStatusRevision: 1 },
  }, { session, projection: userProjection, returnDocument: "after", maxTimeMS: 3_000 });
  if (!updated) throw accountChanged();
  return userRow(updated);
}

async function preserveActiveAdmin(
  db: Db, targetId: ObjectId, adminId: ObjectId, action: "Blocking another Admin" | "Changing an active Admin’s role",
  update: (session: ClientSession) => Promise<ReturnType<typeof userRow>>,
) {
  const users = db.collection<User>("user");
  const self = targetId.equals(adminId);
  const guard: Filter<User> = { _id: self ? { $ne: targetId } : adminId, role: "admin", ...activeAccount };
  const lastAdmin = () => new UserManagementError(409, "At least one active Admin must remain. Promote another active account before changing your role.", "LAST_ACTIVE_ADMIN");
  if (self && !await users.findOne(guard, { projection: { _id: 1 }, maxTimeMS: 3_000 })) throw lastAdmin();

  const deployment = await db.admin().command({ hello: 1 }, { timeoutMS: 2_000 });
  if (!deployment.setName && deployment.msg !== "isdbgrid") {
    throw new UserManagementError(409, `${action} requires a MongoDB replica set or sharded cluster.`);
  }

  return db.client.withSession((session) => session.withTransaction(async () => {
    // Updating a second active Admin in the same transaction makes competing demotions and blocks conflict.
    const retainedAdmin = await users.updateOne(guard, {
      $inc: { adminModerationSequence: 1 },
    }, { session, maxTimeMS: 3_000 });
    if (!retainedAdmin.matchedCount) {
      if (self) throw lastAdmin();
      throw new UserManagementError(403, "An active Admin account is required.", "FORBIDDEN");
    }
    return update(session);
  }, { timeoutMS: 6_000 }));
}

export async function changeUserStatus(db: Db, id: ObjectId, adminId: ObjectId, change: ReturnType<typeof readStatusChange>) {
  const target = await readTarget(db, id, change.revision);
  if (!target) return null;
  if (userRow(target).accountStatus === change.status) return userRow(target);
  if (id.equals(adminId)) throw new UserManagementError(409, "An Admin cannot block their own account.");

  const update = (session?: ClientSession) => writeAccess(db, target, { accountStatus: change.status }, {}, session);
  return target.role === "admin" && change.status === "blocked"
    ? preserveActiveAdmin(db, id, adminId, "Blocking another Admin", update)
    : update();
}

export async function changeUserRole(db: Db, id: ObjectId, adminId: ObjectId, change: ReturnType<typeof readRoleChange>) {
  const target = await readTarget(db, id, change.revision, true);
  if (!target) return null;
  if (target.role === change.role) return userRow(target);

  const fields: AccessUpdate = { role: change.role };
  const match: Filter<User> = {};
  const application = target.sellerApplication;
  if (change.role === "seller") {
    const currentName = existingStoreName(target);
    match["sellerApplication.id"] = application ? application.id : { $exists: false };
    match["sellerApplication.status"] = application ? application.status : { $exists: false };
    if (application?.status !== "approved" || !currentName) {
      const now = new Date();
      const accountName = target.name.trim().slice(0, 80);
      const storeName = currentName || change.storeName || (accountName.length >= 2 ? accountName : `${accountName} Store`.trim());
      if (application) {
        const { rejectionReason: _rejectionReason, ...details } = application;
        fields.sellerApplication = { ...details, storeName, status: "approved", reviewedAt: now, reviewedBy: adminId.toHexString() };
      } else {
        fields.sellerApplication = {
          id: new ObjectId().toHexString(), storeName, description: "", status: "approved", source: "admin",
          submittedAt: now, reviewedAt: now, reviewedBy: adminId.toHexString(),
        };
      }
    }
  }

  const update = (session?: ClientSession) => writeAccess(db, target, fields, match, session);
  return target.role === "admin" && isActiveAccount(target.accountStatus)
    ? preserveActiveAdmin(db, id, adminId, "Changing an active Admin’s role", update)
    : update();
}
