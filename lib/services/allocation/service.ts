/**
 * Situs allocation service — Prisma orchestration around the pure engine.
 *
 * Responsibilities the engine deliberately does NOT have:
 *  - generating a lease's rent periods (idempotent upserts)
 *  - idempotency for a payment source (skip if live allocations exist)
 *  - applying a plan transactionally: allocation rows, period totals/statuses,
 *    receipt back-links, derived tenant status, audit entry
 */

import { getPrismaClient } from "@/lib/services/database/database";
import { logAudit } from "@/lib/services/audit-log";

import {
  derivePeriodStatus,
  deriveTenantStatus,
  periodDueDate,
  planAllocation,
  withheldFrom,
} from "./engine";
import { isEntityNif } from "@/lib/utils/tax-id-validation";
import { MONEY_EPSILON } from "@/lib/utils/money";
import { rentForMonth, type PendingIncrease } from "@/lib/utils/rent-increase";
import type { AllocationPlan, PeriodSnapshot, RentPeriodStatus } from "./types";

const HORIZON_MONTHS = 12;

/**
 * The client handed to a `$transaction` callback: a PrismaClient minus the methods that
 * cannot be called inside a transaction. Derived from the callback's own parameter so it
 * tracks the Prisma version rather than being hand-maintained.
 */
type PrismaTransactionClient = Parameters<
  Parameters<ReturnType<typeof getPrismaClient>["$transaction"]>[0]
>[0];

/** A client that reads and writes: the base client, or a transaction's. */
type LedgerClient = PrismaTransactionClient | ReturnType<typeof getPrismaClient>;

/** The first day of the month a date falls in, UTC. */
function monthStart(date: Date): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1));
}

/**
 * The lease's rent increases that have not taken effect yet. The months from each one's start on
 * are owed at its new rent while the lease still carries the old one.
 */
async function pendingIncreases(leaseId: string, client: LedgerClient): Promise<PendingIncrease[]> {
  return client.rentIncrease.findMany({
    where: { leaseId, appliedAt: null },
    select: { effectiveFrom: true, newRent: true },
  });
}

/**
 * Ensure an ACTIVE lease has RentPeriod rows from its start date through
 * min(endDate, now + horizon). Idempotent — existing periods are left alone
 * (their dueAmount snapshot must survive rent adjustments).
 *
 * A draft, pending or ended lease gets none: nobody owes rent on a contract that has not started
 * or has stopped, and every month generated here is chased by the dashboard and the overdue
 * reminders once its due date passes. Activating the lease (`syncLeasePeriods`) generates them.
 */
export async function generateRentPeriods(leaseId: string): Promise<number> {
  const created = await createMissingPeriods(leaseId, getPrismaClient());
  if (created) await auditGenerated(created);
  return created?.count ?? 0;
}

interface CreatedPeriods {
  userId: string;
  leaseId: string;
  count: number;
}

/** The audit line for months created, written after (never inside) the transaction. */
async function auditGenerated(created: CreatedPeriods): Promise<void> {
  await logAudit({
    userId: created.userId,
    action: "GENERATE_RENT_PERIODS",
    resourceType: "lease",
    resourceId: created.leaseId,
    details: { created: created.count },
  });
}

/**
 * The write half of `generateRentPeriods`, on the client it is given. It writes no audit line:
 * inside a transaction that would be a second writer on the SQLite file while the transaction
 * holds it. Callers audit the result once their transaction has committed.
 */
async function createMissingPeriods(
  leaseId: string,
  client: LedgerClient,
): Promise<CreatedPeriods | null> {
  const lease = await client.lease.findUnique({ where: { id: leaseId } });
  if (!lease || lease.status !== "active") return null;

  const start = new Date(lease.startDate);
  const horizon = new Date();
  horizon.setUTCMonth(horizon.getUTCMonth() + HORIZON_MONTHS);
  const end = new Date(Math.min(new Date(lease.endDate).getTime(), horizon.getTime()));

  const wanted: { year: number; month: number }[] = [];
  const cursor = monthStart(start);
  while (cursor.getTime() <= end.getTime()) {
    wanted.push({ year: cursor.getUTCFullYear(), month: cursor.getUTCMonth() + 1 });
    cursor.setUTCMonth(cursor.getUTCMonth() + 1);
  }
  if (wanted.length === 0) return null;

  const existing = await client.rentPeriod.findMany({
    where: { leaseId },
    select: { year: true, month: true },
  });
  const have = new Set(existing.map((p) => `${p.year}-${p.month}`));
  const missing = wanted.filter((p) => !have.has(`${p.year}-${p.month}`));
  if (missing.length === 0) return null;

  const now = new Date();
  const pending = await pendingIncreases(leaseId, client);
  await client.rentPeriod.createMany({
    data: missing.map((p) => {
      const dueDate = periodDueDate(p);
      const dueAmount = rentForMonth(lease.monthlyRent, pending, dueDate);
      return {
        userId: lease.userId,
        leaseId,
        tenantId: lease.tenantId,
        propertyId: lease.propertyId,
        year: p.year,
        month: p.month,
        dueDate,
        dueAmount,
        allocatedAmount: 0,
        status: derivePeriodStatus({ dueDate, dueAmount, allocatedAmount: 0 }, now),
        updatedAt: now,
      };
    }),
  });

  return { userId: lease.userId, leaseId, count: missing.length };
}

export interface LeasePeriodSync {
  created: number;
  /** Months removed: outside the lease's term, never paid, with no allocation history. */
  removed: number;
  /** Months outside the term that keep reversed allocation history, marked waived instead. */
  waived: number;
  /** Future unpaid months whose due amount took the lease's new rent. */
  repriced: number;
}

/**
 * Bring a lease's rent months in step with its terms, after the lease changed.
 *
 * - Months OUTSIDE what the lease now owes are taken off the ledger: before its start, after its
 *   end, after today for a terminated lease, and all of them for a draft or pending one. A month
 *   with no allocation rows at all is deleted; a month whose only allocations were reversed is
 *   marked `waived`, so its history stays; a month with live money on it is left alone, since
 *   that money has to be dealt with by a person (void the receipt) rather than by this.
 * - Future months with nothing allocated take the lease's current rent: they were generated up
 *   to a year ahead with the rent of that day, and a rent update has to reach them. A month on or
 *   after a pending increase's start takes that increase's rent instead (`RentIncrease`). Past
 *   months keep their snapshot — what was owed then does not change after the fact.
 * - An active lease then gets its missing months (`generateRentPeriods`).
 *
 * Runs on the client it is given so the lease write and this land together.
 */
export async function syncLeasePeriods(
  leaseId: string,
  client: LedgerClient = getPrismaClient(),
  now: Date = new Date(),
): Promise<LeasePeriodSync> {
  const result: LeasePeriodSync = { created: 0, removed: 0, waived: 0, repriced: 0 };
  const lease = await client.lease.findUnique({ where: { id: leaseId } });
  if (!lease) return result;

  const firstOwed = monthStart(new Date(lease.startDate)).getTime();
  const lastOwed =
    lease.status === "terminated"
      ? Math.min(new Date(lease.endDate).getTime(), now.getTime())
      : new Date(lease.endDate).getTime();
  const owesNothing = lease.status === "draft" || lease.status === "pending";

  const periods = await client.rentPeriod.findMany({
    where: { leaseId },
    select: {
      id: true,
      dueDate: true,
      dueAmount: true,
      status: true,
      allocations: { select: { reversedAt: true } },
    },
  });

  const pending = await pendingIncreases(leaseId, client);

  for (const period of periods) {
    const due = period.dueDate.getTime();
    const outside = owesNothing || due < firstOwed || due > lastOwed;
    const live = period.allocations.some((a) => a.reversedAt === null);

    if (outside) {
      if (live) continue;
      if (period.allocations.length === 0) {
        await client.rentPeriod.delete({ where: { id: period.id } });
        result.removed += 1;
      } else if (period.status !== "waived") {
        await client.rentPeriod.update({ where: { id: period.id }, data: { status: "waived" } });
        result.waived += 1;
      }
      continue;
    }

    const rent = rentForMonth(lease.monthlyRent, pending, period.dueDate);
    if (
      due > now.getTime() &&
      period.allocations.length === 0 &&
      Math.abs(period.dueAmount - rent) > MONEY_EPSILON
    ) {
      await client.rentPeriod.update({
        where: { id: period.id },
        data: { dueAmount: rent },
      });
      result.repriced += 1;
    }
  }

  const created = await createMissingPeriods(leaseId, client);
  result.created = created?.count ?? 0;
  return result;
}

/** The audit line for a `syncLeasePeriods` that changed anything, written after its transaction. */
export async function auditLeasePeriodSync(
  userId: string,
  leaseId: string,
  sync: LeasePeriodSync,
): Promise<void> {
  if (sync.created + sync.removed + sync.waived + sync.repriced === 0) return;
  await logAudit({
    userId,
    action: "GENERATE_RENT_PERIODS",
    resourceType: "lease",
    resourceId: leaseId,
    details: { ...sync },
  });
}

/**
 * The month a receipt says it pays, written on it before it is allocated: an uploaded recibo
 * (`lib/services/receipts/financas-receipts.ts`) or a movement the owner assigned to a month.
 */
function namedMonth(referenceMonth: string | null): { year: number; month: number } | undefined {
  const match = referenceMonth ? /^(\d{4})-(\d{2})$/.exec(referenceMonth) : null;
  if (!match) return undefined;
  const month = Number(match[2]);
  return month >= 1 && month <= 12 ? { year: Number(match[1]), month } : undefined;
}

/**
 * Allocate a rent Receipt to reference months via the waterfall. A receipt that already names its
 * `referenceMonth` fills that month first (`startAt`). Idempotent:
 * a receipt with live (non-reversed) allocations is skipped. Returns the plan
 * that was applied, or null when skipped/not applicable.
 *
 * Only money that arrived is allocated: a `pending` receipt records a payment promised, and
 * allocating it marked the month paid and stopped the overdue reminders for rent nobody had paid.
 *
 * The idempotency check, the read of the lease's months and the plan all happen inside the
 * transaction that writes the allocations. They used to run before it, so two allocations racing
 * on one lease (a bank sync and a Confirm, or a double click) each planned against the same open
 * month, and both landed: the month ended up allocated past its rent, or one receipt was credited
 * twice.
 */
export async function allocateReceipt(receiptId: string): Promise<AllocationPlan | null> {
  const prisma = getPrismaClient();

  const receipt = await prisma.receipt.findUnique({ where: { id: receiptId } });
  if (!receipt || receipt.type !== "rent" || receipt.status !== "paid") return null;

  // Resolve the lease: explicit link first, else the tenant's single active lease on the
  // receipt's property. A lease on another property would put the payment on a ledger the
  // receipt does not name.
  let leaseId = receipt.leaseId;
  if (leaseId) {
    const lease = await prisma.lease.findUnique({
      where: { id: leaseId },
      select: { tenantId: true, propertyId: true },
    });
    if (!lease || lease.tenantId !== receipt.tenantId || lease.propertyId !== receipt.propertyId) {
      return null;
    }
  } else {
    const leases = await prisma.lease.findMany({
      where: { tenantId: receipt.tenantId, propertyId: receipt.propertyId, status: "active" },
      select: { id: true },
      take: 2,
    });
    if (leases.length !== 1) return null; // ambiguous or none — needs review, not guesswork
    leaseId = leases[0].id;
  }
  const resolvedLeaseId = leaseId;

  // An entity tenant withholds 25% IRS. Its NIF is read through the tenant's own model, which
  // decrypts it, before the transaction.
  const payer = await prisma.tenant.findUnique({
    where: { id: receipt.tenantId },
    select: { taxId: true },
  });
  const withholds = isEntityNif(payer?.taxId);

  const now = new Date();

  const outcome = await prisma.$transaction(async (tx) => {
    const existing = await tx.paymentAllocation.count({
      where: { receiptId, reversedAt: null },
    });
    if (existing > 0) return null; // idempotency

    const created = await createMissingPeriods(resolvedLeaseId, tx);

    const periods = await tx.rentPeriod.findMany({ where: { leaseId: resolvedLeaseId } });
    // A waived month owes nothing: it reads as settled, so the waterfall passes over it rather
    // than filling it, and still counts it when it works out which month comes next.
    const snapshots: PeriodSnapshot[] = periods.map((p) => ({
      id: p.id,
      year: p.year,
      month: p.month,
      dueAmount: p.dueAmount,
      allocatedAmount: p.status === "waived" ? p.dueAmount : p.allocatedAmount,
    }));

    const startAt = namedMonth(receipt.referenceMonth);
    // Three quarters of the month from an entity: the month is paid, the rest as IRS withheld.
    const withheld = withholds ? withheldFrom(receipt.amount, snapshots, startAt) : 0;
    const plan = planAllocation({
      payment: { id: receipt.id, amount: receipt.amount + withheld, bookingDate: receipt.date },
      periods: snapshots,
      horizonMonths: HORIZON_MONTHS,
      startAt,
    });
    if (plan.entries.length === 0) return { plan, lease: null, created, withheld: 0 };

    const lease = await tx.lease.findUniqueOrThrow({ where: { id: resolvedLeaseId } });

    // The row id the receipt is back-linked to, captured as the first entry resolves. It cannot be
    // read off `plan.entries[0].period` afterwards: an engine-created future period carries no `id`
    // until the loop below inserts it, so a receipt whose first entry is one of those — a tenant
    // paying a month ahead, where no existing period is short — would take `undefined` and leave
    // `Receipt.rentPeriodId` null while `referenceMonth` was set.
    let primaryPeriodId: string | undefined;

    for (const entry of plan.entries) {
      // Engine-created future periods materialize here.
      let periodId = entry.period.id;
      let periodRow;
      if (!periodId) {
        periodRow = await tx.rentPeriod.create({
          data: {
            userId: lease.userId,
            leaseId: resolvedLeaseId,
            tenantId: lease.tenantId,
            propertyId: lease.propertyId,
            year: entry.period.year,
            month: entry.period.month,
            dueDate: periodDueDate(entry.period),
            dueAmount: lease.monthlyRent,
            allocatedAmount: 0,
            status: "upcoming",
            updatedAt: now,
          },
        });
        periodId = periodRow.id;
      } else {
        periodRow = await tx.rentPeriod.findUniqueOrThrow({ where: { id: periodId } });
      }
      primaryPeriodId ??= periodId;

      // The month the IRS was withheld from takes it as its own row beside the money received,
      // so the receipt's allocations add up to the month's rent and reverse with it.
      const isWithheldMonth = withheld > 0 && primaryPeriodId === periodId;
      await tx.paymentAllocation.create({
        data: {
          userId: lease.userId,
          rentPeriodId: periodId,
          receiptId: receipt.id,
          amount: isWithheldMonth
            ? Math.round((entry.amount - withheld) * 100) / 100
            : entry.amount,
          type: entry.type,
          allocatedAt: receipt.date,
          createdBy: "system",
        },
      });
      if (isWithheldMonth) {
        await tx.paymentAllocation.create({
          data: {
            userId: lease.userId,
            rentPeriodId: periodId,
            receiptId: receipt.id,
            amount: withheld,
            type: "withholding",
            allocatedAt: receipt.date,
            createdBy: "system",
          },
        });
      }

      const allocatedAmount = periodRow.allocatedAmount + entry.amount;
      const fullyPaid = allocatedAmount >= periodRow.dueAmount - 0.005;
      await tx.rentPeriod.update({
        where: { id: periodId },
        data: {
          allocatedAmount,
          paidAt: fullyPaid ? receipt.date : null,
          status: derivePeriodStatus(
            {
              dueDate: periodRow.dueDate,
              dueAmount: periodRow.dueAmount,
              allocatedAmount,
              fullyPaidAt: fullyPaid ? receipt.date : null,
            },
            now,
          ),
        },
      });
    }

    // Back-link the receipt to its primary reference month.
    const primary = plan.entries[0].period;
    await tx.receipt.update({
      where: { id: receipt.id },
      data: {
        leaseId: resolvedLeaseId,
        rentPeriodId: primaryPeriodId,
        referenceMonth: `${primary.year}-${String(primary.month).padStart(2, "0")}`,
      },
    });

    // Tenant.paymentStatus becomes DERIVED from the ledger.
    const statuses = await tx.rentPeriod.findMany({
      where: { tenantId: lease.tenantId },
      select: { status: true },
    });
    await tx.tenant.update({
      where: { id: lease.tenantId },
      data: {
        paymentStatus: deriveTenantStatus(statuses.map((s) => s.status as RentPeriodStatus)),
        lastPayment: receipt.date,
      },
    });

    return { plan, lease, created, withheld };
  });

  if (!outcome) return null;
  const { plan, lease, created, withheld } = outcome;
  if (created) await auditGenerated(created);
  if (!lease) return plan;

  await logAudit({
    userId: lease.userId,
    action: "ALLOCATE_PAYMENT",
    resourceType: "receipt",
    resourceId: receipt.id,
    details: {
      leaseId: resolvedLeaseId,
      entries: plan.entries.map((e) => ({
        period: `${e.period.year}-${e.period.month}`,
        amount: e.amount,
        type: e.type,
      })),
      warnings: plan.warnings,
      ...(withheld > 0 ? { withheld } : {}),
    },
  });

  return plan;
}

/**
 * Soft-reverse every live allocation for a receipt (e.g. the receipt is
 * voided): marks allocations reversed, regresses the affected periods'
 * allocated totals + statuses, and recomputes tenant status. History
 * survives — rows are never deleted.
 */
export async function reverseAllocationsForReceipt(
  receiptId: string,
  reason: string,
  /**
   * Join an existing transaction instead of opening one.
   *
   * The receipt lifecycle needs the reversal and the `receipt.lifecycle` write to succeed or
   * fail together: without this, a failure between them left allocations reversed while the
   * receipt still read "emitted" — the rent period says unpaid and the receipt disagrees.
   * Prisma cannot nest `$transaction`, so the caller passes its `tx` down rather than
   * wrapping a function that opens its own.
   */
  existingTx?: PrismaTransactionClient,
): Promise<number> {
  const prisma = getPrismaClient();
  const allocations = await prisma.paymentAllocation.findMany({
    where: { receiptId, reversedAt: null },
  });
  if (allocations.length === 0) return 0;

  const now = new Date();
  const receipt = await prisma.receipt.findUniqueOrThrow({ where: { id: receiptId } });

  const applyReversal = async (tx: PrismaTransactionClient) => {
    for (const allocation of allocations) {
      await tx.paymentAllocation.update({
        where: { id: allocation.id },
        data: { reversedAt: now, reversalReason: reason },
      });

      const period = await tx.rentPeriod.findUniqueOrThrow({
        where: { id: allocation.rentPeriodId },
      });
      const allocatedAmount = Math.max(0, period.allocatedAmount - allocation.amount);
      const fullyPaid = allocatedAmount >= period.dueAmount - 0.005;
      await tx.rentPeriod.update({
        where: { id: period.id },
        data: {
          allocatedAmount,
          paidAt: fullyPaid ? period.paidAt : null,
          status: derivePeriodStatus(
            {
              dueDate: period.dueDate,
              dueAmount: period.dueAmount,
              allocatedAmount,
              fullyPaidAt: fullyPaid ? period.paidAt : null,
            },
            now,
          ),
        },
      });
    }

    const statuses = await tx.rentPeriod.findMany({
      where: { tenantId: receipt.tenantId },
      select: { status: true },
    });
    await tx.tenant.update({
      where: { id: receipt.tenantId },
      data: {
        paymentStatus: deriveTenantStatus(statuses.map((s) => s.status as RentPeriodStatus)),
      },
    });
  };

  if (existingTx) {
    await applyReversal(existingTx);
  } else {
    await prisma.$transaction(applyReversal);
  }

  // Deliberately outside the transaction. An audit write failing should not roll back a
  // correct financial reversal — the money state is the thing that must not be left
  // half-applied. A missing audit row is recoverable; a half-reversed ledger is not.
  await logAudit({
    userId: receipt.userId,
    action: "REVERSE_ALLOCATION",
    resourceType: "receipt",
    resourceId: receiptId,
    details: { reason, count: allocations.length },
  });

  return allocations.length;
}

/** Recompute a tenant's derived payment status outside an allocation flow. */
export async function recomputeTenantStatus(tenantId: string): Promise<void> {
  const prisma = getPrismaClient();
  const statuses = await prisma.rentPeriod.findMany({
    where: { tenantId },
    select: { status: true },
  });
  if (statuses.length === 0) return; // no ledger yet — leave the manual value alone
  await prisma.tenant.update({
    where: { id: tenantId },
    data: { paymentStatus: deriveTenantStatus(statuses.map((s) => s.status as RentPeriodStatus)) },
  });
}
