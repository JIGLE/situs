/**
 * Payments the owner recorded by hand that a bank movement may be the same money as.
 *
 * Nothing linked a movement to a payment it did not create, so a payment recorded by hand and then
 * seen in the bank was allocated a second time: the waterfall filled the next open month, and the
 * month that was really paid could never be called reconciled. The import and the inbox ask this
 * before they allocate anything. The match itself is pure (`findRecordedPayments`); this reads the
 * receipts it is given, always one account's.
 */

import type { Prisma } from "@prisma/client";

import { getPrismaClient } from "@/lib/services/database/database";
import {
  RECIBO_MONTHS_AFTER,
  RECIBO_MONTHS_BEFORE,
  RECORDED_PAYMENT_WINDOW_DAYS,
  findRecibos,
  findRecordedPayments,
  type RecordedPayment,
} from "@/lib/services/matching/engine";

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * What can be the other half of a movement: rent that was paid and still counts on the ledger (it
 * has live allocations, so it is not a draft nobody allocated, nor a voided one), and that no
 * movement is linked to. A payment that came from the bank has its movement, so it is never one.
 */
function recordedRent(userId: string): Prisma.ReceiptWhereInput {
  return {
    userId,
    type: "rent",
    status: "paid",
    lifecycle: { not: "voided" },
    bankTransactions: { none: {} },
    allocations: { some: { reversedAt: null } },
  };
}

/** A recorded payment as the inbox shows it: its id, the day it was recorded for, and its amount. */
export interface RecordedPaymentSummary {
  id: string;
  date: string;
  amount: number;
}

export function summarizeRecordedPayment(payment: RecordedPayment): RecordedPaymentSummary {
  return {
    id: payment.id,
    date: payment.date.toISOString().slice(0, 10),
    amount: payment.amount,
  };
}

export interface MovementFigures {
  amount: number;
  bookingDate: Date;
}

export interface MovementToCheck extends MovementFigures {
  id: string;
  suggestedLeaseId: string | null;
}

/** `source` of a receipt an uploaded recibo created (`FINANCAS_SOURCE` in financas-receipts.ts). */
const RECIBO_SOURCE = "financas";

/** "YYYY-MM" of the month `offset` months from a date's. */
function monthKeyFrom(date: Date, offset: number): string {
  const at = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + offset, 1));
  return `${at.getUTCFullYear()}-${String(at.getUTCMonth() + 1).padStart(2, "0")}`;
}

/** The months a recibo's payment may be for, around a set of booking dates. */
function reciboMonths(dates: Date[]): string[] {
  const keys = new Set<string>();
  for (const date of dates) {
    for (let offset = -RECIBO_MONTHS_BEFORE; offset <= RECIBO_MONTHS_AFTER; offset++) {
      keys.add(monthKeyFrom(date, offset));
    }
  }
  return [...keys];
}

/**
 * A movement's candidates, nearest first: payments recorded by hand around its date, then the
 * recibos for a month around it (`findRecibos`), each once.
 */
function matchesFor(movement: MovementFigures, receipts: RecordedPayment[]): RecordedPayment[] {
  const byHand = receipts.filter((receipt) => !receipt.referenceMonth);
  const recibos = receipts.filter((receipt) => receipt.referenceMonth);
  const found = [...findRecordedPayments(movement, byHand), ...findRecibos(movement, recibos)];
  return [...new Map(found.map((payment) => [payment.id, payment])).values()];
}

/** Recorded rent a movement around these dates may be: by hand around them, or a recibo's month. */
function aroundWhere(userId: string, dates: Date[]): Prisma.ReceiptWhereInput {
  const around = RECORDED_PAYMENT_WINDOW_DAYS * DAY_MS;
  const times = dates.map((date) => date.getTime());
  return {
    ...recordedRent(userId),
    OR: [
      {
        source: { not: RECIBO_SOURCE },
        date: {
          gte: new Date(Math.min(...times) - around),
          lte: new Date(Math.max(...times) + around),
        },
      },
      { source: RECIBO_SOURCE, referenceMonth: { in: reciboMonths(dates) } },
    ],
  };
}

/** Read a receipt as a candidate: a recibo's carries its month, one recorded by hand does not. */
function asRecorded(receipt: {
  id: string;
  amount: number;
  date: Date;
  source: string | null;
  referenceMonth: string | null;
}): RecordedPayment {
  return {
    id: receipt.id,
    amount: receipt.amount,
    date: receipt.date,
    referenceMonth: receipt.source === RECIBO_SOURCE ? receipt.referenceMonth : null,
  };
}

/** The payments recorded on one lease that this movement may be, nearest first. */
export async function recordedPaymentsFor(
  userId: string,
  leaseId: string,
  movement: MovementFigures,
): Promise<RecordedPayment[]> {
  const receipts = await getPrismaClient().receipt.findMany({
    where: { ...aroundWhere(userId, [movement.bookingDate]), leaseId },
    select: { id: true, amount: true, date: true, source: true, referenceMonth: true },
  });
  return matchesFor(movement, receipts.map(asRecorded));
}

/**
 * The same for a list of movements, in one query: each movement's id, and the payments recorded on
 * its suggested lease that it may be. A movement with nothing to check, or nothing found, is absent.
 */
export async function recordedPaymentsForMovements(
  userId: string,
  movements: MovementToCheck[],
): Promise<Map<string, RecordedPayment[]>> {
  const found = new Map<string, RecordedPayment[]>();
  const checkable = movements.filter(
    (movement) => movement.suggestedLeaseId && movement.amount > 0,
  );
  if (checkable.length === 0) return found;

  const receipts = await getPrismaClient().receipt.findMany({
    where: {
      ...aroundWhere(
        userId,
        checkable.map((movement) => movement.bookingDate),
      ),
      leaseId: {
        in: [...new Set(checkable.map((movement) => movement.suggestedLeaseId as string))],
      },
    },
    select: {
      id: true,
      leaseId: true,
      amount: true,
      date: true,
      source: true,
      referenceMonth: true,
    },
  });

  for (const movement of checkable) {
    const onLease = receipts
      .filter((receipt) => receipt.leaseId === movement.suggestedLeaseId)
      .map(asRecorded);
    const matches = matchesFor(movement, onLease);
    if (matches.length > 0) found.set(movement.id, matches);
  }
  return found;
}
