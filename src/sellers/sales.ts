import { Decimal128 } from "mongodb";
import type { Db, Document } from "mongodb";
import type { Order } from "../buyers/checkout.ts";

export const sellerCommissionPercent = 10;
const commissionRate = Decimal128.fromString(String(sellerCommissionPercent / 100));
const halfMinorUnit = Decimal128.fromString("0.5");
const pageSize = 12;

type Amounts = { grossInMinorUnits: Decimal128; commissionInMinorUnits: Decimal128; netInMinorUnits: Decimal128 };
type Sale = Amounts & { orderId: string; productId: string; productName: string; quantity: number; paidAt: Date; currency: string };
type Earnings = Amounts & { currency: string; unitsSold: number };
type MonthlyEarnings = Earnings & { month: string };

function saleAmounts({ grossInMinorUnits, commissionInMinorUnits, netInMinorUnits }: Amounts) {
  return {
    grossInMinorUnits: readMinorUnits(grossInMinorUnits),
    commissionInMinorUnits: readMinorUnits(commissionInMinorUnits),
    netInMinorUnits: readMinorUnits(netInMinorUnits),
  };
}

function readMinorUnits(amount: Decimal128) {
  const value = Number(amount.toString());
  if (!Number.isSafeInteger(value)) throw new Error("Seller amounts exceed the safe reporting range.");
  return value;
}

function sellerSaleItems(sellerId: string): Document[] {
  return [
    { $match: {
      status: "completed", paymentStatus: "paid", "payment.state": "paid",
      "payment.verifiedAt": { $type: "date" }, "items.seller.id": sellerId,
    } },
    { $unwind: "$items" },
    // A checkout can contain many Sellers' products. Scope the individual lines.
    { $match: { "items.seller.id": sellerId } },
    { $project: {
      _id: 0, orderId: { $toString: "$_id" }, productId: "$items.productId", productName: "$items.name",
      quantity: "$items.quantity", paidAt: "$payment.verifiedAt", currency: 1,
      grossInMinorUnits: { $toDecimal: "$items.totalInMinorUnits" },
    } },
    // Round the commission per order line to the nearest minor unit, with half rounding up.
    { $set: { commissionInMinorUnits: { $floor: { $add: [{ $multiply: ["$grossInMinorUnits", commissionRate] }, halfMinorUnit] } } } },
    { $set: { netInMinorUnits: { $subtract: ["$grossInMinorUnits", "$commissionInMinorUnits"] } } },
  ];
}

export async function listSellerSales(database: Db, sellerId: string, page: number) {
  const rows = await database.collection<Order>("orders").aggregate<Sale>([
    ...sellerSaleItems(sellerId),
    { $sort: { paidAt: -1, orderId: -1, productId: 1 } },
    { $skip: (page - 1) * pageSize },
    { $limit: pageSize + 1 },
  ], { maxTimeMS: 4_000 }).toArray();
  return { sales: rows.slice(0, pageSize).map((sale) => ({ ...sale, ...saleAmounts(sale) })), page, hasNext: rows.length > pageSize, commissionPercent: sellerCommissionPercent };
}

const sumAmounts = {
  grossInMinorUnits: { $sum: "$grossInMinorUnits" },
  commissionInMinorUnits: { $sum: "$commissionInMinorUnits" },
  netInMinorUnits: { $sum: "$netInMinorUnits" },
};

export async function getSellerEarnings(database: Db, sellerId: string, page: number) {
  const result = await database.collection<Order>("orders").aggregate<{ totals: Earnings[]; history: MonthlyEarnings[] }>([
    ...sellerSaleItems(sellerId),
    { $group: {
      _id: { month: { $dateToString: { format: "%Y-%m", date: "$paidAt", timezone: "UTC" } }, currency: "$currency" },
      unitsSold: { $sum: "$quantity" },
      ...sumAmounts,
    } },
    { $facet: {
      totals: [
        { $group: { _id: "$_id.currency", unitsSold: { $sum: "$unitsSold" }, ...sumAmounts } },
        { $sort: { _id: 1 } },
        { $project: { _id: 0, currency: "$_id", grossInMinorUnits: 1, commissionInMinorUnits: 1, netInMinorUnits: 1, unitsSold: 1 } },
      ],
      history: [
        { $sort: { "_id.month": -1, "_id.currency": 1 } },
        { $skip: (page - 1) * pageSize },
        { $limit: pageSize + 1 },
        { $project: { _id: 0, month: "$_id.month", currency: "$_id.currency", grossInMinorUnits: 1, commissionInMinorUnits: 1, netInMinorUnits: 1, unitsSold: 1 } },
      ],
    } },
  ], { maxTimeMS: 4_000 }).next();
  const history = result?.history ?? [];
  return {
    totals: (result?.totals ?? []).map((total) => ({ ...total, ...saleAmounts(total) })),
    history: history.slice(0, pageSize).map((month) => ({ ...month, ...saleAmounts(month) })),
    page, hasNext: history.length > pageSize, commissionPercent: sellerCommissionPercent,
  };
}

type ProductStatistics = {
  total: number;
  approved: number;
  pending: number;
  rejected: number;
  averageRating: number | null;
};
type BestSeller = { _id: string; name: string; unitsSold: number };
type OverviewEarnings = { _id: string; unitsSold: number; net: Decimal128 };
type MonthlyOverviewEarnings = { _id: { currency: string; month: string }; unitsSold: number; net: Decimal128 };

export async function getSellerOverview(database: Db, sellerId: string, now = new Date()) {
  const monthCount = 6;
  const months = Array.from({ length: monthCount }, (_, index) =>
    new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - monthCount + 1 + index, 1)).toISOString().slice(0, 7),
  );
  const options = { maxTimeMS: 4_000 };
  const [products, sales] = await Promise.all([
    database.collection("products").aggregate<ProductStatistics>([
      { $match: { "seller.id": sellerId, deletedAt: { $exists: false } } },
      { $group: {
        _id: null,
        total: { $sum: 1 },
        approved: { $sum: { $cond: [{ $eq: ["$status", "approved"] }, 1, 0] } },
        pending: { $sum: { $cond: [{ $eq: ["$status", "pending"] }, 1, 0] } },
        rejected: { $sum: { $cond: [{ $eq: ["$status", "rejected"] }, 1, 0] } },
        averageRating: { $avg: { $cond: [{ $gt: ["$ratingCount", 0] }, "$averageRating", null] } },
      } },
      { $project: { _id: 0 } },
    ], options).next(),
    database.collection<Order>("orders").aggregate<{
      totals: OverviewEarnings[];
      monthly: MonthlyOverviewEarnings[];
      bestSellers: BestSeller[];
    }>([
      ...sellerSaleItems(sellerId),
      { $facet: {
        totals: [
          { $group: { _id: "$currency", unitsSold: { $sum: "$quantity" }, net: { $sum: "$netInMinorUnits" } } },
          { $sort: { _id: 1 } },
        ],
        monthly: [
          { $match: { paidAt: { $gte: new Date(`${months[0]}-01T00:00:00Z`), $lte: now } } },
          { $group: {
            _id: { currency: "$currency", month: { $dateToString: { date: "$paidAt", format: "%Y-%m", timezone: "UTC" } } },
            unitsSold: { $sum: "$quantity" },
            net: { $sum: "$netInMinorUnits" },
          } },
        ],
        bestSellers: [
          { $group: {
            _id: "$productId",
            name: { $top: { sortBy: { paidAt: -1, orderId: -1 }, output: "$productName" } },
            unitsSold: { $sum: "$quantity" },
          } },
          { $sort: { unitsSold: -1, _id: 1 } },
          { $limit: 5 },
        ],
      } },
    ], options).next(),
  ]);

  const totals = sales?.totals ?? [];
  const monthly = sales?.monthly ?? [];
  return {
    products: products ?? { total: 0, approved: 0, pending: 0, rejected: 0, averageRating: null },
    totalSales: totals.reduce((sum, total) => sum + total.unitsSold, 0),
    monthlySales: months.map((month) => ({
      month,
      unitsSold: monthly.filter((row) => row._id.month === month).reduce((sum, row) => sum + row.unitsSold, 0),
    })),
    earnings: totals.map(({ _id: currency, net }) => ({
      currency,
      netInMinorUnits: readMinorUnits(net),
      monthly: months.map((month) => {
        const row = monthly.find(({ _id }) => _id.currency === currency && _id.month === month);
        return { month, netInMinorUnits: row ? readMinorUnits(row.net) : 0 };
      }),
    })),
    bestSellers: (sales?.bestSellers ?? []).map(({ _id, name, unitsSold }) => ({ productId: _id, name, unitsSold })),
    commissionPercent: sellerCommissionPercent,
  };
}
