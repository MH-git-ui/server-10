import { ObjectId } from "mongodb";
import type { ClientSession, Db, Filter } from "mongodb";
import { isActiveAccount, roles } from "../authorization.ts";
import type { Role } from "../authorization.ts";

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
  createdAt?: Date;
  updatedAt?: Date;
};

const userProjection = { name: 1, email: 1, role: 1, accountStatus: 1, accountStatusRevision: 1, createdAt: 1 };
const detailProjection = { ...userProjection, emailVerified: 1, updatedAt: 1 };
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
  return user ? { ...userRow(user), emailVerified: user.emailVerified === true, updatedAt: user.updatedAt ?? null } : null;
}

export function readStatusChange(body: Record<string, unknown>): { status: AccountStatus; revision: number } {
  const { status, revision } = body;
  if (status !== "active" && status !== "blocked") throw new UserManagementError(400, "Choose Active or Blocked.");
  if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 0 || revision === Number.MAX_SAFE_INTEGER) {
    throw new UserManagementError(400, "Reload the user’s details before changing the status.");
  }
  return { status, revision };
}

function statusChanged() {
  return new UserManagementError(409, "This account changed since you opened it. Review its current status.", "STATUS_CHANGED");
}

export async function changeUserStatus(db: Db, id: ObjectId, adminId: ObjectId, change: ReturnType<typeof readStatusChange>) {
  const users = db.collection<User>("user");
  const target = await users.findOne({ _id: id, ...supportedUsers }, { projection: userProjection, maxTimeMS: 3_000 });
  if (!target) return null;
  const before = userRow(target);
  if (before.revision !== change.revision) throw statusChanged();
  if (before.accountStatus === change.status) return before;
  if (id.equals(adminId)) throw new UserManagementError(409, "An Admin cannot block their own account.");

  const update = async (session?: ClientSession) => {
    const updated = await users.findOneAndUpdate({
      _id: id,
      role: before.role,
      accountStatus: before.accountStatus === "active" ? activeAccount.accountStatus : target.accountStatus,
      ...(change.revision === 0
        ? { $or: [{ accountStatusRevision: 0 }, { accountStatusRevision: { $exists: false } }] }
        : { accountStatusRevision: change.revision }),
    }, {
      $set: { accountStatus: change.status, updatedAt: new Date() },
      $inc: { accountStatusRevision: 1 },
    }, { session, projection: userProjection, returnDocument: "after", maxTimeMS: 3_000 });
    if (!updated) throw statusChanged();
    return userRow(updated);
  };

  if (target.role !== "admin" || change.status === "active") return update();

  const deployment = await db.admin().command({ hello: 1 }, { timeoutMS: 2_000 });
  if (!deployment.setName && deployment.msg !== "isdbgrid") {
    throw new UserManagementError(409, "Blocking another Admin requires a MongoDB replica set or sharded cluster.");
  }

  return db.client.withSession((session) => session.withTransaction(async () => {
    // Writing the acting Admin and target in one transaction makes competing blocks conflict.
    const actor = await users.updateOne({ _id: adminId, role: "admin", ...activeAccount }, {
      $inc: { adminModerationSequence: 1 },
    }, { session, maxTimeMS: 3_000 });
    if (!actor.matchedCount) throw new UserManagementError(403, "An active Admin account is required.", "FORBIDDEN");
    return update(session);
  }, { timeoutMS: 6_000 }));
}
