/**
 * The rent ledger read the way the owner asks it: who has paid, month by month.
 *
 * Each month's status is worked out when it is read, with the pure `derivePeriodStatus`. The
 * stored status changes only when money is allocated or reversed, so a month nobody paid stayed
 * "upcoming" after its due date, and the matrix showed a debt as not yet due. The stored value is
 * right for the writes that keep it; it is just not a clock.
 */

import { getPrismaClient } from "@/lib/services/database/database";
import { findExistingArchives } from "@/lib/services/receipts/archive";
import { MONEY_EPSILON, round2 } from "@/lib/utils/money";
import { derivePeriodStatus } from "./engine";
import type { RentPeriodStatus } from "./types";

interface PeriodFigures {
  status: string;
  dueDate: Date;
  dueAmount: number;
  allocatedAmount: number;
  paidAt: Date | null;
}

/** A period's status as of `now`. `waived` is a decision rather than a date, so it stays. */
export function periodStatusAt(period: PeriodFigures, now: Date): RentPeriodStatus {
  if (period.status === "waived") return "waived";
  return derivePeriodStatus(
    {
      dueDate: period.dueDate,
      dueAmount: period.dueAmount,
      allocatedAmount: period.allocatedAmount,
      fullyPaidAt: period.paidAt,
    },
    now,
  );
}

/** What is still owed for a period: nothing once it is paid or waived. */
function outstandingOf(period: PeriodFigures): number {
  if (period.status === "waived") return 0;
  return Math.max(0, round2(period.dueAmount - period.allocatedAmount));
}

export interface RentMatrixCell {
  status: string;
  dueAmount: number;
  allocatedAmount: number;
  outstanding: number;
  /**
   * Every payment on the month has its recibo from Finanças on file (`Receipt.financasNumber`).
   * The matrix shows a paid month in two tones: payment recorded, and recibo on file too.
   */
  receiptOnFile: boolean;
}

export interface MoneyTotals {
  /** Rent owed, waived months left out. */
  expected: number;
  /** Rent allocated to those months, whenever it arrived. */
  received: number;
}

export interface RentMatrixRow {
  leaseId: string;
  tenantId: string;
  propertyId: string;
  tenantName: string;
  propertyName: string;
  leaseStatus: string;
  /** Keyed by month, 1–12. A month the lease has no period for is absent. */
  months: Record<number, RentMatrixCell>;
  totals: MoneyTotals;
}

export interface RentMatrix {
  year: number;
  rows: RentMatrixRow[];
  totals: MoneyTotals & { months: Record<number, MoneyTotals> };
}

function addTo(totals: MoneyTotals, period: PeriodFigures): void {
  if (period.status === "waived") return;
  totals.expected = round2(totals.expected + period.dueAmount);
  totals.received = round2(totals.received + period.allocatedAmount);
}

/** Every lease's twelve months of `year`, sorted by tenant, with totals per row and per month. */
export async function getRentMatrix(
  userId: string,
  year: number,
  now: Date = new Date(),
): Promise<RentMatrix> {
  const periods = await getPrismaClient().rentPeriod.findMany({
    where: { userId, year },
    select: {
      leaseId: true,
      tenantId: true,
      propertyId: true,
      month: true,
      status: true,
      dueDate: true,
      dueAmount: true,
      allocatedAmount: true,
      paidAt: true,
      tenant: { select: { name: true } },
      property: { select: { name: true } },
      lease: { select: { status: true } },
      allocations: {
        where: { reversedAt: null },
        select: { receipt: { select: { financasNumber: true } } },
      },
    },
    orderBy: [{ leaseId: "asc" }, { month: "asc" }],
  });

  const rows = new Map<string, RentMatrixRow>();
  const totals: RentMatrix["totals"] = { expected: 0, received: 0, months: {} };

  for (const period of periods) {
    let row = rows.get(period.leaseId);
    if (!row) {
      row = {
        leaseId: period.leaseId,
        tenantId: period.tenantId,
        propertyId: period.propertyId,
        tenantName: period.tenant.name,
        propertyName: period.property.name,
        leaseStatus: period.lease.status,
        months: {},
        totals: { expected: 0, received: 0 },
      };
      rows.set(period.leaseId, row);
    }
    row.months[period.month] = {
      status: periodStatusAt(period, now),
      dueAmount: period.dueAmount,
      allocatedAmount: period.allocatedAmount,
      outstanding: outstandingOf(period),
      receiptOnFile:
        period.allocations.length > 0 &&
        period.allocations.every((a) => a.receipt?.financasNumber != null),
    };
    addTo(row.totals, period);
    addTo((totals.months[period.month] ??= { expected: 0, received: 0 }), period);
    addTo(totals, period);
  }

  const sorted = [...rows.values()].sort(
    (a, b) =>
      a.tenantName.localeCompare(b.tenantName, "pt") ||
      a.propertyName.localeCompare(b.propertyName, "pt"),
  );
  return { year, rows: sorted, totals };
}

/** The bank movement a payment's receipt is linked to: where the money came from. */
export interface RentMonthMovement {
  /** The day the bank booked it, which is the receipt's date unless the owner recorded it first. */
  bookingDate: string;
  counterpartyName: string | null;
  reference: string | null;
  accountLabel: string;
}

export interface RentMonthPayment {
  /** The money received, for this month. */
  amount: number;
  /** The IRS an entity tenant withheld from this payment, which the month counts as paid; 0 when none. */
  withheld: number;
  allocatedAt: string;
  receipt: {
    id: string;
    date: string;
    amount: number;
    lifecycle: string;
    source: string;
    /** The recibo's number on the Portal when it was uploaded; "" when on file but unread. */
    financasNumber: string | null;
    /** The uploaded recibo's PDF (`Document` id), for "Ver recibo"; null when none is on file. */
    reciboDocumentId: string | null;
  } | null;
  /** Empty for a payment recorded by hand, which no bank movement is linked to. */
  movements: RentMonthMovement[];
}

export interface RentMonth {
  lease: {
    id: string;
    tenantId: string;
    propertyId: string;
    tenantName: string;
    propertyName: string;
    status: string;
    monthlyRent: number;
  };
  /** Null when the lease has no period for that month: before it started, or never generated. */
  period: {
    year: number;
    month: number;
    status: string;
    dueDate: string;
    dueAmount: number;
    allocatedAmount: number;
    outstanding: number;
    paidAt: string | null;
  } | null;
  /** The live allocations that paid it, oldest first. */
  payments: RentMonthPayment[];
  /**
   * The lease's oldest earlier month still owed. A payment recorded now fills that one first:
   * the waterfall always settles the oldest open month, whichever month the owner tapped.
   */
  olderUnpaid: { year: number; month: number } | null;
}

/** One lease's month, for the month sheet. Null when the lease is not the caller's. */
export async function getRentMonth(
  userId: string,
  leaseId: string,
  year: number,
  month: number,
  now: Date = new Date(),
): Promise<RentMonth | null> {
  const prisma = getPrismaClient();
  const lease = await prisma.lease.findFirst({
    where: { id: leaseId, userId },
    select: {
      id: true,
      tenantId: true,
      propertyId: true,
      status: true,
      monthlyRent: true,
      tenant: { select: { name: true } },
      property: { select: { name: true } },
    },
  });
  if (!lease) return null;

  const periods = await prisma.rentPeriod.findMany({
    where: {
      leaseId,
      userId,
      OR: [{ year: { lt: year } }, { year, month: { lte: month } }],
    },
    select: {
      id: true,
      year: true,
      month: true,
      status: true,
      dueDate: true,
      dueAmount: true,
      allocatedAmount: true,
      paidAt: true,
    },
    orderBy: [{ year: "asc" }, { month: "asc" }],
  });

  const target = periods.find((p) => p.year === year && p.month === month) ?? null;
  const older = periods.find((p) => p !== target && outstandingOf(p) > MONEY_EPSILON);

  const allocations = target
    ? await prisma.paymentAllocation.findMany({
        where: { rentPeriodId: target.id, userId, reversedAt: null },
        orderBy: { allocatedAt: "asc" },
        select: {
          amount: true,
          type: true,
          allocatedAt: true,
          receipt: {
            select: {
              id: true,
              date: true,
              amount: true,
              lifecycle: true,
              source: true,
              financasNumber: true,
            },
          },
        },
      })
    : [];

  // The movements behind those receipts, in one query. A receipt is the caller's through the
  // allocation it came from, and the movement, and the account it names, are scoped to the caller
  // all the same: nothing here rests on the links between them being consistent.
  const receiptIds = [...new Set(allocations.flatMap((a) => (a.receipt ? [a.receipt.id] : [])))];
  const movements = receiptIds.length
    ? await prisma.bankTransaction.findMany({
        where: { userId, receiptId: { in: receiptIds }, bankAccount: { userId } },
        orderBy: [{ bookingDate: "asc" }, { createdAt: "asc" }],
        select: {
          receiptId: true,
          bookingDate: true,
          counterpartyName: true,
          reference: true,
          bankAccount: { select: { label: true } },
        },
      })
    : [];
  // The recibos' PDFs, for the receipts that carry one.
  const recibos = await findExistingArchives(userId, [
    ...new Set(
      allocations.flatMap((a) =>
        a.receipt && a.receipt.financasNumber != null ? [a.receipt.id] : [],
      ),
    ),
  ]);
  const movementsOf = (receiptId: string): RentMonthMovement[] =>
    movements
      .filter((m) => m.receiptId === receiptId)
      .map((m) => ({
        bookingDate: m.bookingDate.toISOString().slice(0, 10),
        counterpartyName: m.counterpartyName,
        reference: m.reference,
        accountLabel: m.bankAccount.label,
      }));

  return {
    lease: {
      id: lease.id,
      tenantId: lease.tenantId,
      propertyId: lease.propertyId,
      tenantName: lease.tenant.name,
      propertyName: lease.property.name,
      status: lease.status,
      monthlyRent: lease.monthlyRent,
    },
    period: target
      ? {
          year: target.year,
          month: target.month,
          status: periodStatusAt(target, now),
          dueDate: target.dueDate.toISOString(),
          dueAmount: target.dueAmount,
          allocatedAmount: target.allocatedAmount,
          outstanding: outstandingOf(target),
          paidAt: target.paidAt ? target.paidAt.toISOString() : null,
        }
      : null,
    // The IRS withheld from a payment is a row of its own on the ledger: shown with that payment.
    payments: allocations
      .filter((a) => a.type !== "withholding")
      .map((a) => ({
        amount: a.amount,
        withheld: round2(
          allocations
            .filter((w) => w.type === "withholding" && w.receipt && w.receipt.id === a.receipt?.id)
            .reduce((sum, w) => sum + w.amount, 0),
        ),
        allocatedAt: a.allocatedAt.toISOString(),
        receipt: a.receipt
          ? {
              id: a.receipt.id,
              date: a.receipt.date.toISOString().slice(0, 10),
              amount: a.receipt.amount,
              lifecycle: a.receipt.lifecycle,
              source: a.receipt.source,
              financasNumber: a.receipt.financasNumber,
              reciboDocumentId:
                a.receipt.financasNumber != null ? (recibos.get(a.receipt.id) ?? null) : null,
            }
          : null,
        movements: a.receipt ? movementsOf(a.receipt.id) : [],
      })),
    olderUnpaid: older ? { year: older.year, month: older.month } : null,
  };
}
