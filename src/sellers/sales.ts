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
  const gross = Number(grossInMinorUnits.toString());
  const commission = Number(commissionInMinorUnits.toString());
  const net = Number(netInMinorUnits.toString());
  if (![gross, commission, net].every(Number.isSafeInteger)) throw new Error("Seller amounts exceed the safe reporting range.");
  return { grossInMinorUnits: gross, commissionInMinorUnits: commission, netInMinorUnits: net };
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
