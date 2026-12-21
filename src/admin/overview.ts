import type { Db, Decimal128 } from "mongodb";
import { categoryNameStages } from "../catalog/products.ts";
import type { ManagedCategoryName } from "../catalog/products.ts";

const monthCount = 6;
const aggregateOptions = { maxTimeMS: 4_000 };
const paidOrder = {
  status: "completed",
  paymentStatus: "paid",
  "payment.gateway": "stripe",
  "payment.state": "paid",
  "payment.verifiedAt": { $type: "date" },
};

type Count = { count: number };
type MonthCount = Count & { _id: string };
type Revenue = { _id: string; amount: Decimal128 };
type MonthRevenue = { _id: { month: string; currency: string }; amount: Decimal128 };

function monthKey(field: string) {
  return { $dateToString: { date: field, format: "%Y-%m", timezone: "UTC" } };
}

function revenueInMinorUnits(amount: Decimal128) {
  const value = Number(amount.toString());
  if (!Number.isSafeInteger(value)) throw new Error("Revenue exceeds the safe reporting range.");
  return value;
}

export async function getAdminOverview(database: Db, now = new Date()) {
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth();
  const months = Array.from({ length: monthCount }, (_, index) =>
    new Date(Date.UTC(year, month - monthCount + 1 + index, 1)).toISOString().slice(0, 7),
  );
  const dates = { $gte: new Date(`${months[0]}-01T00:00:00Z`), $lte: now };

  const [users, categories, orders] = await Promise.all([
    database.collection("user").aggregate<{
      roles: (Count & { _id: string | null })[];
      applications: Count[];
      registrations: MonthCount[];
    }>([
      { $project: { role: 1, createdAt: 1, "sellerApplication.status": 1, "sellerApplication.source": 1 } },
      { $facet: {
        roles: [{ $group: { _id: "$role", count: { $sum: 1 } } }],
        applications: [
          { $match: { "sellerApplication.status": "pending", "sellerApplication.source": { $ne: "admin" } } },
          { $count: "count" },
        ],
        registrations: [
          { $match: { createdAt: dates } },
          { $group: { _id: monthKey("$createdAt"), count: { $sum: 1 } } },
        ],
      } },
    ], aggregateOptions).next(),
    database.collection("products").aggregate<Count & ManagedCategoryName & { category: string; pending: number }>([
      { $match: { deletedAt: { $exists: false } } },
      { $group: {
        _id: { $trim: { input: { $ifNull: ["$category", ""] } } },
        count: { $sum: 1 },
        pending: { $sum: { $cond: [{ $eq: ["$status", "pending"] }, 1, 0] } },
      } },
      { $sort: { count: -1, _id: 1 } },
      { $project: { _id: 0, category: "$_id", count: 1, pending: 1 } },
      ...categoryNameStages,
    ], aggregateOptions).toArray(),
    database.collection("orders").aggregate<{
      total: Count[];
      revenue: Revenue[];
      sales: MonthCount[];
      monthlyRevenue: MonthRevenue[];
    }>([
      { $project: { status: 1, paymentStatus: 1, "payment.gateway": 1, "payment.state": 1, "payment.verifiedAt": 1, "payment.currency": 1, "payment.amountInMinorUnits": 1 } },
      { $facet: {
        total: [{ $count: "count" }],
        revenue: [
          { $match: paidOrder },
          { $group: { _id: "$payment.currency", amount: { $sum: { $toDecimal: "$payment.amountInMinorUnits" } } } },
          { $sort: { _id: 1 } },
        ],
        sales: [
          { $match: { ...paidOrder, "payment.verifiedAt": { ...dates, $type: "date" } } },
          { $group: { _id: monthKey("$payment.verifiedAt"), count: { $sum: 1 } } },
        ],
        monthlyRevenue: [
          { $match: { ...paidOrder, "payment.verifiedAt": { ...dates, $type: "date" } } },
          { $group: {
            _id: { month: monthKey("$payment.verifiedAt"), currency: "$payment.currency" },
            amount: { $sum: { $toDecimal: "$payment.amountInMinorUnits" } },
          } },
        ],
      } },
    ], aggregateOptions).next(),
  ]);

  const roles = users?.roles ?? [];
  const pendingProducts = categories.reduce((sum, category) => sum + category.pending, 0);
  const pendingSellerApplications = users?.applications[0]?.count ?? 0;
  return {
    totals: {
      users: roles.reduce((sum, role) => sum + role.count, 0),
      sellers: roles.find((role) => role._id === "seller")?.count ?? 0,
      buyers: roles.find((role) => role._id === "buyer")?.count ?? 0,
      products: categories.reduce((sum, category) => sum + category.count, 0),
      pendingProducts,
      pendingSellerApplications,
      orders: orders?.total[0]?.count ?? 0,
      revenue: (orders?.revenue ?? []).map(({ _id, amount }) => ({
        currency: _id,
        amountInMinorUnits: revenueInMinorUnits(amount),
        monthly: months.map((month) => {
          const total = orders?.monthlyRevenue.find((row) => row._id.month === month && row._id.currency === _id);
          return total ? revenueInMinorUnits(total.amount) : 0;
        }),
      })),
    },
    monthly: months.map((month) => ({
      month,
      sales: orders?.sales.find((row) => row._id === month)?.count ?? 0,
      registrations: users?.registrations.find((row) => row._id === month)?.count ?? 0,
    })),
    categories: categories.map(({ category, categoryName, count }) => ({ category, categoryName, count })),
  };
}
