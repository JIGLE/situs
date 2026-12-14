/**
 * Situs bank import service — Prisma orchestration around the pure matching
 * engine (lib/services/matching/engine).
 *
 * Pipeline per imported row:
 *   fingerprint dedupe (exact) → fuzzy-duplicate check → reconciliation rules
 *   → confidence scoring → auto-match (create automation Receipt → existing
 *   allocation waterfall) or needs_review.
 *
 * IBANs are stored AES-256-GCM encrypted (repo PII pattern) with a keyed-hash
 * column (`lib/utils/iban-hash.ts`) so matching and dedupe never require
 * decryption. A month token
 * in the remittance text never silently overrides the waterfall: when it
 * disagrees with the oldest-unpaid target the row goes to review showing both.
 */

import crypto from "crypto";

import { getPrismaClient } from "@/lib/services/database/database";
import { logAudit } from "@/lib/services/audit-log";
import { ConflictError, ResourceNotFoundError } from "@/lib/utils/error-handling";
import { logger } from "@/lib/utils/logger";
import { hashIban } from "@/lib/utils/iban-hash";
import { encryptPII } from "@/lib/utils/pii-encryption";
import { isEntityNif } from "@/lib/utils/tax-id-validation";
import { allocateReceipt } from "@/lib/services/allocation/service";
import { isTestConnection } from "@/lib/services/bank/metadata";
import { linkSureRecurringPayments } from "@/lib/services/expenses/bank-expenses";
import { payerName } from "@/lib/services/bank/payer-name";
import { IGNORE_ALWAYS_RULE, ignoreConditionMatches } from "@/lib/services/bank/ignored-payers";
import {
  learnedNameKeysByTenant,
  payerNameKey,
  rememberPayerName,
} from "@/lib/services/bank/payer-names";
import {
  learnedHashesByTenant,
  rememberPayerAccount,
  type ConfirmedMovement,
} from "@/lib/services/bank/payer-accounts";
import {
  recordedPaymentsFor,
  summarizeRecordedPayment,
  type RecordedPaymentSummary,
} from "@/lib/services/bank/recorded-payments";
import { redactRowForStorage } from "@/lib/services/bank/rows";
import {
  classifyMatch,
  findPossibleDuplicate,
  normalizeText,
  parseReferenceMonth,
  type LeaseCandidate,
  type TransactionInput,
} from "@/lib/services/matching/engine";
import type { BankRow } from "./rows";

const EPSILON = 0.005;

export interface ImportSummary {
  jobId: string;
  imported: number;
  duplicates: number;
  autoMatched: number;
  needsReview: number;
  errors: string[];
}

export interface RuleCondition {
  // `payer_key` and `text_key` are the keyed hashes "Ignorar sempre" names a payer by
  // (`ignored-payers.ts`).
  field:
    | "iban_hash"
    | "counterparty_name"
    | "reference_regex"
    | "amount_range"
    | "payer_key"
    | "text_key";
  op: "equals" | "contains" | "matches" | "between";
  value: string | { min: number; max: number };
  direction?: "in" | "out";
}

export interface RuleAction {
  type: "assign_lease" | "ignore";
  leaseId?: string;
}

export { hashIban };

/**
 * Deterministic identity of an imported movement — an exact re-import of the
 * same statement hits the unique constraint before any matching runs.
 */
export function computeFingerprint(input: {
  bankAccountId: string;
  amount: number;
  bookingDate: string; // ISO date
  counterpartyIbanHash?: string | null;
  counterpartyName?: string | null;
  reference?: string | null;
}): string {
  const counterparty =
    input.counterpartyIbanHash ?? normalizeText(input.counterpartyName ?? "unknown");
  const material = [
    input.bankAccountId,
    input.amount.toFixed(2),
    input.bookingDate,
    counterparty,
    normalizeText(input.reference ?? ""),
  ].join("|");
  return crypto.createHash("sha256").update(material).digest("hex");
}

/** Find-or-create the default manual connection + account for a user. */
export async function ensureManualAccount(
  userId: string,
): Promise<{ connectionId: string; bankAccountId: string }> {
  const prisma = getPrismaClient();
  let connection = await prisma.bankConnection.findFirst({
    where: { userId, provider: "manual" },
  });
  if (!connection) {
    connection = await prisma.bankConnection.create({
      data: { userId, provider: "manual", institutionName: "Manual import", status: "active" },
    });
  }
  let account = await prisma.bankAccount.findFirst({
    where: { connectionId: connection.id, isActive: true },
  });
  if (!account) {
    account = await prisma.bankAccount.create({
      data: { connectionId: connection.id, userId, label: "Manual import" },
    });
  }
  return { connectionId: connection.id, bankAccountId: account.id };
}

/**
 * Build the matching-engine candidate snapshots for a user's active leases:
 * known counterparty IBAN hashes come from previously matched movements,
 * the outstanding remainder from the oldest partially paid period, and
 * property tokens from the property name/address.
 */
export async function buildLeaseCandidates(userId: string): Promise<LeaseCandidate[]> {
  const prisma = getPrismaClient();

  const leases = await prisma.lease.findMany({
    where: { userId, status: "active" },
    select: {
      id: true,
      tenantId: true,
      monthlyRent: true,
      tenant: { select: { name: true } },
      property: { select: { name: true, address: true } },
    },
  });
  if (leases.length === 0) return [];

  // The accounts the owner confirmed, by tenant: a tenant's new lease inherits them.
  const learnedByTenant = await learnedHashesByTenant(userId);
  const learnedNamesByTenant = await learnedNameKeysByTenant(userId);

  const knownTxns = await prisma.bankTransaction.findMany({
    where: {
      userId,
      status: { in: ["auto_matched", "matched_confirmed"] },
      counterpartyIbanHash: { not: null },
    },
    select: {
      counterpartyIbanHash: true,
      suggestedLeaseId: true,
      receipt: { select: { leaseId: true } },
    },
  });
  const ibansByLease = new Map<string, Set<string>>();
  for (const txn of knownTxns) {
    const leaseId = txn.receipt?.leaseId ?? txn.suggestedLeaseId;
    if (!leaseId || !txn.counterpartyIbanHash) continue;
    if (!ibansByLease.has(leaseId)) ibansByLease.set(leaseId, new Set());
    ibansByLease.get(leaseId)!.add(txn.counterpartyIbanHash);
  }

  // A month part paid, by its figures: the stored status read "partially_paid" only when the part
  // payment landed before the due date, and "overdue" when it landed after, which hid the balance.
  const partials = await prisma.rentPeriod.findMany({
    where: {
      userId,
      status: { not: "waived" },
      allocatedAmount: { gt: EPSILON },
      leaseId: { in: leases.map((l) => l.id) },
    },
    orderBy: [{ year: "asc" }, { month: "asc" }],
    select: { leaseId: true, dueAmount: true, allocatedAmount: true },
  });
  // What the months now owed come to: a yearly update pending from a month on makes that month
  // owe its rent while the lease still names the old one. Months up to the next one's due date.
  const horizon = new Date(Date.now() + 40 * 24 * 60 * 60 * 1000);
  const owed = await prisma.rentPeriod.findMany({
    where: {
      userId,
      status: { not: "waived" },
      dueDate: { lte: horizon },
      leaseId: { in: leases.map((l) => l.id) },
    },
    select: { leaseId: true, dueAmount: true, allocatedAmount: true },
  });
  const owedByLease = new Map<string, Set<number>>();
  for (const p of owed) {
    if (p.allocatedAmount >= p.dueAmount - EPSILON) continue;
    if (!owedByLease.has(p.leaseId)) owedByLease.set(p.leaseId, new Set());
    owedByLease.get(p.leaseId)!.add(p.dueAmount);
  }

  // An entity tenant withholds 25% IRS. The NIF is read through the tenant's own model, which
  // decrypts it: a nested select would hand back the ciphertext.
  const tenants = await prisma.tenant.findMany({
    where: { userId, id: { in: leases.map((l) => l.tenantId) } },
    select: { id: true, taxId: true },
  });
  const entityTenants = new Set(tenants.filter((t) => isEntityNif(t.taxId)).map((t) => t.id));

  const remainderByLease = new Map<string, number>();
  for (const p of partials) {
    if (p.allocatedAmount >= p.dueAmount - EPSILON) continue;
    if (!remainderByLease.has(p.leaseId)) {
      remainderByLease.set(p.leaseId, Math.round((p.dueAmount - p.allocatedAmount) * 100) / 100);
    }
  }

  return leases.map((lease) => ({
    leaseId: lease.id,
    tenantName: lease.tenant.name,
    monthlyRent: lease.monthlyRent,
    knownIbanHashes: [...(ibansByLease.get(lease.id) ?? [])],
    learnedIbanHashes: learnedByTenant.get(lease.tenantId) ?? [],
    learnedNameKeys: learnedNamesByTenant.get(lease.tenantId) ?? [],
    knownRemainder: remainderByLease.get(lease.id),
    owedAmounts: [...(owedByLease.get(lease.id) ?? [])].filter(
      (amount) => Math.abs(amount - lease.monthlyRent) > EPSILON,
    ),
    withholds: entityTenants.has(lease.tenantId),
    propertyTokens: [lease.property.name, lease.property.address]
      .filter(Boolean)
      .flatMap((text) => normalizeText(text).split(" "))
      .filter((token) => token.length > 3),
  }));
}

function evaluateRuleCondition(
  condition: RuleCondition,
  txn: {
    amount: number;
    counterpartyIbanHash?: string | null;
    counterpartyName?: string | null;
    reference?: string | null;
  },
): boolean {
  if (condition.direction && condition.direction !== (txn.amount > 0 ? "in" : "out")) return false;
  switch (condition.field) {
    case "iban_hash":
      return !!txn.counterpartyIbanHash && txn.counterpartyIbanHash === condition.value;
    case "counterparty_name":
      return (
        !!txn.counterpartyName &&
        typeof condition.value === "string" &&
        normalizeText(txn.counterpartyName).includes(normalizeText(condition.value))
      );
    case "reference_regex":
      if (!txn.reference || typeof condition.value !== "string") return false;
      if (condition.value.length > 100) return false; // bound ReDoS blast radius
      try {
        // Pattern is the account owner's own reconciliation rule (requireOwnerAccess),
        // never third-party input; malformed/pathological patterns are caught, not run unbounded.
        // eslint-disable-next-line security/detect-non-literal-regexp
        return new RegExp(condition.value, "i").test(txn.reference);
      } catch {
        return false; // malformed user regex never crashes an import
      }
    case "amount_range":
      return (
        typeof condition.value === "object" &&
        txn.amount >= condition.value.min &&
        txn.amount <= condition.value.max
      );
    case "payer_key":
    case "text_key":
      return (
        typeof condition.value === "string" &&
        ignoreConditionMatches(
          {
            field: condition.field,
            op: "equals",
            value: condition.value,
            direction: condition.direction,
          },
          txn,
        )
      );
    default:
      return false;
  }
}

/**
 * The waterfall's next target for a lease: its oldest not-fully-allocated
 * period. Used only to detect reference-month disagreement — allocation
 * itself always goes through the engine.
 */
async function oldestOpenPeriod(leaseId: string): Promise<{ year: number; month: number } | null> {
  const prisma = getPrismaClient();
  const periods = await prisma.rentPeriod.findMany({
    where: { leaseId, status: { not: "waived" } },
    orderBy: [{ year: "asc" }, { month: "asc" }],
    select: { year: true, month: true, dueAmount: true, allocatedAmount: true },
  });
  for (const p of periods) {
    if (p.allocatedAmount < p.dueAmount - EPSILON) return { year: p.year, month: p.month };
  }
  return null;
}

/** Create the automation Receipt for a matched movement and run the waterfall. */
async function createReceiptAndAllocate(
  userId: string,
  leaseId: string,
  txn: { id: string; amount: number; bookingDate: Date; counterpartyName?: string | null },
  referenceMonth?: string,
): Promise<string> {
  const prisma = getPrismaClient();
  const lease = await prisma.lease.findUniqueOrThrow({
    where: { id: leaseId },
    select: { tenantId: true, propertyId: true },
  });
  const receipt = await prisma.receipt.create({
    data: {
      userId,
      tenantId: lease.tenantId,
      propertyId: lease.propertyId,
      leaseId,
      amount: txn.amount,
      date: txn.bookingDate,
      type: "rent",
      status: "paid",
      lifecycle: "draft", // the PR-8 receipt queue reviews automation drafts
      source: "automation",
      // A month the owner named: allocation fills it first (`startAt`).
      ...(referenceMonth ? { referenceMonth } : {}),
      description: txn.counterpartyName
        ? `Bank movement — ${txn.counterpartyName}`
        : "Bank movement",
    },
  });
  // The movement takes the receipt only if it still has none: a link, or another confirmation, may
  // have settled it since this request read it, and its receipt would then count beside this one.
  const { count } = await prisma.bankTransaction.updateMany({
    where: { id: txn.id, receiptId: null },
    data: { receiptId: receipt.id },
  });
  if (count !== 1) {
    await prisma.receipt.delete({ where: { id: receipt.id } });
    throw new ConflictError("This movement already has a receipt", "bank_movement_has_receipt");
  }
  await allocateReceipt(receipt.id);
  return receipt.id;
}

/** Where imported rows land. Omitted for manual entry, which uses one synthetic account. */
export interface ImportTarget {
  connectionId: string;
  bankAccountId: string;
}

/**
 * Import rows into the movements inbox. Idempotent: exact duplicates are
 * counted and skipped via the fingerprint unique constraint.
 *
 * `target` is what lets a live provider sync reuse this whole pipeline. Without it the rows go to
 * the find-or-created "Manual import" connection, as manual entry always has (in development and
 * E2E, through `/api/debug/bank/movements`); with it they are attributed to the connection and
 * account the movements actually came from. Nothing else differs — a synced movement gets the same
 * fingerprint dedupe, reconciliation rules, confidence scoring and 0.85 auto-allocation threshold
 * as a manually entered one.
 */
export async function importBankRows(
  userId: string,
  rows: BankRow[],
  jobType: "manual_entry" | "api_sync" = "manual_entry",
  target?: ImportTarget,
): Promise<ImportSummary> {
  const prisma = getPrismaClient();
  const { connectionId, bankAccountId } = target ?? (await ensureManualAccount(userId));

  /**
   * Whether these rows arrive through a connection the operator created to prove the chain works.
   *
   * Read from the connection row, not passed in: a caller that forgot the flag would silently
   * allocate sandbox money, and this is the one property of the import that must not depend on
   * every call site remembering it.
   *
   * A test connection imports identically — same fingerprint dedupe, same fuzzy-duplicate window,
   * same reconciliation rules, same confidence scoring, and the rows land in the same inbox. The
   * single thing it may not do is cross the allocation boundary: auto-creating a `Receipt` and
   * `PaymentAllocation` rows against a REAL lease out of sandbox money is not a test, it is a
   * corrupted ledger — and an irreversible one, because deleting the connection cascades to the
   * `BankTransaction` and leaves the `Receipt` behind.
   *
   * The confidence and reasons are still recorded, so the inbox can show that a row *would* have
   * matched at 0.91. That is the evidence the test is for; acting on it is not.
   */
  const quarantineFromAllocation = isTestConnection(
    (
      await prisma.bankConnection.findUnique({
        where: { id: connectionId },
        select: { metadata: true },
      })
    )?.metadata ?? null,
  );

  const job = await prisma.bankSyncJob.create({
    data: { userId, connectionId, type: jobType, status: "running" },
  });

  const summary: ImportSummary = {
    jobId: job.id,
    imported: 0,
    duplicates: 0,
    autoMatched: 0,
    needsReview: 0,
    errors: [],
  };

  const candidates = await buildLeaseCandidates(userId);
  const rules = await prisma.reconciliationRule.findMany({
    where: { userId, isActive: true },
    orderBy: { priority: "asc" },
  });

  // Fuzzy-duplicate window: recent movements around the batch's date range.
  const recentTxns = await prisma.bankTransaction.findMany({
    where: { userId, status: { notIn: ["ignored", "duplicate"] } },
    orderBy: { bookingDate: "desc" },
    take: 500,
    select: {
      id: true,
      amount: true,
      bookingDate: true,
      counterpartyIbanHash: true,
      counterpartyName: true,
      reference: true,
    },
  });
  const knownInputs: TransactionInput[] = recentTxns.map((t) => ({ ...t }));

  for (const row of rows) {
    try {
      const counterpartyIbanHash = row.counterpartyIban ? hashIban(row.counterpartyIban) : null;
      const fingerprint = computeFingerprint({
        bankAccountId,
        amount: row.amount,
        bookingDate: row.bookingDate,
        counterpartyIbanHash,
        counterpartyName: row.counterpartyName,
        reference: row.reference,
      });

      const existing = await prisma.bankTransaction.findUnique({ where: { fingerprint } });
      if (existing) {
        summary.duplicates += 1;
        continue;
      }

      const bookingDate = new Date(`${row.bookingDate}T00:00:00.000Z`);
      // A bank that names no payer (Millennium BCP) names them in the transfer's text. Read after
      // the fingerprint, which stays the bank's row as sent, so a movement seen again still dedupes.
      // Money going out names a payee, never a payer, so only money coming in is read.
      const counterpartyName =
        row.amount > 0
          ? payerName(row.counterpartyName, row.reference)
          : (row.counterpartyName ?? null);
      const txnInput: TransactionInput = {
        id: fingerprint, // engine only needs a distinct id pre-insert
        amount: row.amount,
        bookingDate,
        counterpartyIbanHash,
        counterpartyName,
        reference: row.reference ?? null,
        payerNameKey: payerNameKey(counterpartyName),
      };

      const warnings: string[] = [];
      let status = "needs_review";
      let suggestedLeaseId: string | null = null;
      let matchConfidence: number | null = null;
      let reasons: string[] = [];
      let appliedRule: { id: string; name: string } | null = null;
      let reciboToLink: string | null = null;
      let ignored = false;

      const duplicateOfId = findPossibleDuplicate(txnInput, knownInputs);
      if (duplicateOfId) warnings.push("possible_duplicate");

      if (row.amount <= 0) {
        // Outflows/reversals are never auto-matched — PR 8 wires the
        // confirm-side reversal flow.
        warnings.push("negative_amount");
        // Only "Ignorar sempre" reaches money going out: a payee the owner ignores stays ignored.
        for (const rule of rules) {
          if (rule.name !== IGNORE_ALWAYS_RULE) continue;
          let condition: RuleCondition;
          try {
            condition = JSON.parse(rule.condition) as RuleCondition;
          } catch {
            continue;
          }
          if (!evaluateRuleCondition(condition, txnInput)) continue;
          appliedRule = { id: rule.id, name: rule.name };
          ignored = true;
          break;
        }
      } else {
        for (const rule of rules) {
          let condition: RuleCondition;
          let action: RuleAction;
          try {
            condition = JSON.parse(rule.condition) as RuleCondition;
            action = JSON.parse(rule.action) as RuleAction;
          } catch {
            continue;
          }
          if (!evaluateRuleCondition(condition, txnInput)) continue;
          appliedRule = { id: rule.id, name: rule.name };
          if (action.type === "ignore") {
            ignored = true;
          } else if (action.type === "assign_lease" && action.leaseId) {
            suggestedLeaseId = action.leaseId;
            matchConfidence = 1;
            reasons = [`rule:${rule.name}`];
          }
          break;
        }

        if (!appliedRule) {
          const result = classifyMatch(txnInput, candidates);
          if (result.suggested) {
            suggestedLeaseId = result.suggested.leaseId;
            matchConfidence = result.suggested.confidence;
            reasons = [...result.suggested.reasons];
          }
          if (result.ambiguous) warnings.push("ambiguous_candidates");
          status = result.status;
        } else if (!ignored) {
          status = "auto_matched";
        }

        // A reference month never silently overrides the waterfall.
        if (suggestedLeaseId && row.reference) {
          const parsed = parseReferenceMonth(row.reference);
          if (parsed) {
            const target = await oldestOpenPeriod(suggestedLeaseId);
            if (target && (target.year !== parsed.year || target.month !== parsed.month)) {
              warnings.push(
                `reference_conflict:${parsed.year}-${String(parsed.month).padStart(2, "0")}` +
                  `≠${target.year}-${String(target.month).padStart(2, "0")}`,
              );
            }
          }
        }
      }

      if (ignored) status = "ignored";
      else if (
        row.amount <= 0 ||
        duplicateOfId ||
        warnings.some((w) => w.startsWith("reference_conflict"))
      ) {
        status = "needs_review";
      }

      // Applied last, and to `status` itself rather than only to the branch below, so the row
      // that is written and the action that is taken can never disagree about what happened.
      if (quarantineFromAllocation && status === "auto_matched") {
        status = "needs_review";
        warnings.push("test_connection_not_allocated");
      }

      // A payment the owner already recorded by hand is not allocated a second time: the waterfall
      // would pay the next month with it. The row waits and the inbox asks which payment it is.
      // After the quarantine, so a test connection's sandbox money never reads real receipts.
      if (status === "auto_matched" && suggestedLeaseId) {
        const recorded = await recordedPaymentsFor(userId, suggestedLeaseId, {
          amount: row.amount,
          bookingDate,
        });
        if (recorded.length > 0) {
          status = "needs_review";
          warnings.push("possible_recorded_payment");
          // One uploaded recibo for this money, and nothing else it could be: the recibo already
          // says the month was paid, so the movement is that payment, linked once it is stored.
          if (recorded.length === 1 && recorded[0].referenceMonth) reciboToLink = recorded[0].id;
        }
      }

      const txn = await prisma.bankTransaction.create({
        data: {
          userId,
          bankAccountId,
          syncJobId: job.id,
          fingerprint,
          amount: row.amount,
          bookingDate,
          valueDate: row.valueDate ? new Date(`${row.valueDate}T00:00:00.000Z`) : null,
          counterpartyName,
          counterpartyIban: row.counterpartyIban ? encryptPII(row.counterpartyIban) : null,
          counterpartyIbanHash,
          reference: row.reference ?? null,
          rawData: JSON.stringify(redactRowForStorage(row)),
          status,
          suggestedLeaseId,
          matchConfidence,
          matchReasons: JSON.stringify({ reasons, warnings, rule: appliedRule?.name ?? null }),
          duplicateOfId,
        },
      });
      knownInputs.push({ ...txnInput, id: txn.id });

      if (appliedRule) {
        await prisma.reconciliationRule.update({
          where: { id: appliedRule.id },
          data: { timesApplied: { increment: 1 }, lastAppliedAt: new Date() },
        });
        await logAudit({
          userId,
          action: "APPLY_RECONCILIATION_RULE",
          resourceType: "bank_transaction",
          resourceId: txn.id,
          details: { rule: appliedRule.name, outcome: status },
        });
      }

      let linkedToRecibo = false;
      if (reciboToLink) {
        try {
          await linkToRecordedPayment(userId, txn, reciboToLink);
          linkedToRecibo = true;
        } catch (err) {
          // A link refused (another movement took that recibo first) leaves the row waiting,
          // with the recibo offered, which is where it was going without this.
          logger.warn("A movement could not be linked to its recibo", {
            transactionId: txn.id,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }

      if (status === "auto_matched" && suggestedLeaseId) {
        await createReceiptAndAllocate(userId, suggestedLeaseId, {
          id: txn.id,
          amount: row.amount,
          bookingDate,
          counterpartyName,
        });
        await logAudit({
          userId,
          action: "MATCH_PAYMENT",
          resourceType: "bank_transaction",
          resourceId: txn.id,
          details: { leaseId: suggestedLeaseId, confidence: matchConfidence, reasons },
        });
        summary.autoMatched += 1;
      } else if (linkedToRecibo) {
        // Reconciled with its recibo: nothing for the owner to do.
        summary.autoMatched += 1;
      } else if (status === "needs_review") {
        summary.needsReview += 1;
      }
      summary.imported += 1;
    } catch (err) {
      summary.errors.push(err instanceof Error ? err.message : "Import row failed");
    }
  }

  // Money going out that is surely this month of a recurring expense is linked to it. Sandbox
  // money pays nothing, so a test connection's movements wait.
  if (!quarantineFromAllocation && summary.imported > 0) {
    // Linked, so no longer waiting for the owner.
    summary.needsReview -= await linkSureRecurringPayments(userId, job.id);
  }

  await prisma.bankSyncJob.update({
    where: { id: job.id },
    data: {
      status: summary.errors.length === rows.length && rows.length > 0 ? "failed" : "completed",
      finishedAt: new Date(),
      stats: JSON.stringify({
        imported: summary.imported,
        duplicates: summary.duplicates,
        autoMatched: summary.autoMatched,
        needsReview: summary.needsReview,
        errors: summary.errors.length,
      }),
    },
  });

  await prisma.bankConnection.update({
    where: { id: connectionId },
    data: { lastSyncAt: new Date() },
  });

  // Movements imported before the payer could be read, or before a contract they pay existed, are
  // scored again. A failure here costs suggestions, never the import, so it is only logged.
  try {
    await rescoreWaitingMovements(userId);
  } catch (err) {
    logger.error("Re-scoring waiting bank movements failed", err);
  }

  await logAudit({
    userId,
    action: "IMPORT_BANK_TRANSACTIONS",
    resourceType: "bank_sync_job",
    resourceId: job.id,
    details: {
      type: jobType,
      imported: summary.imported,
      duplicates: summary.duplicates,
      autoMatched: summary.autoMatched,
      needsReview: summary.needsReview,
    },
  });

  return summary;
}

export type TransactionAction = "confirm" | "reassign" | "ignore" | "restore" | "link";

/** What an action carries besides the lease. */
export interface TransactionActionOptions {
  /** `link`: the payment the owner recorded that this movement is. */
  receiptId?: string;
  /** `confirm` and `reassign`: the owner says this is a new payment, whatever they recorded. */
  newPayment?: boolean;
  /**
   * `confirm` and `reassign`: the month ("YYYY-MM") the owner assigned the movement to, from that
   * month in the rent matrix. The payment fills it first rather than the oldest open month.
   */
  referenceMonth?: string;
}

export interface TransactionActionResult {
  status: string;
  receiptId: string | null;
  /**
   * Set when a confirm or a reassign waited instead of allocating: the payments the owner recorded
   * on that lease that this movement may be. Nothing was allocated.
   */
  recordedPayments?: RecordedPaymentSummary[];
  /**
   * True when this confirmation taught an account the owner had not confirmed for that tenant before:
   * from now on a payment from it for the same amount as the rent is matched on its own.
   */
  remembered?: boolean;
}

/**
 * Whether a movement came through a connection made to prove the chain works: sandbox money, which
 * never stands for a real payment. An account that is not there is refused rather than trusted.
 */
async function isTestMovement(userId: string, bankAccountId: string): Promise<boolean> {
  const account = await getPrismaClient().bankAccount.findFirst({
    where: { id: bankAccountId, userId },
    select: { connection: { select: { metadata: true } } },
  });
  if (!account) throw new ResourceNotFoundError("Bank account");
  return isTestConnection(account.connection.metadata);
}

/**
 * The owner has said which tenant this movement's payer is, so the account it came from is remembered
 * for that tenant. A test connection's movement cannot be confirmed at all, so it teaches nothing.
 * Learning never undoes a confirmation that is already made: a failure is logged, and the account is
 * learned the next time one is confirmed.
 */
async function learnFromConfirmation(
  userId: string,
  tenantId: string | null,
  txn: ConfirmedMovement & { bankAccountId: string },
): Promise<boolean> {
  if (!tenantId) return false;
  let remembered = false;
  // The account when the bank sent one; the payer's name when it sent none (Millennium BCP), the
  // only thing such a bank's next payment can be recognised by.
  if (txn.counterpartyIbanHash) {
    try {
      remembered = await rememberPayerAccount(userId, tenantId, txn);
    } catch (error) {
      logger.warn("A confirmed movement's account could not be remembered", {
        transactionId: txn.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  if (!txn.counterpartyIbanHash && txn.counterpartyName) {
    try {
      remembered = (await rememberPayerName(userId, tenantId, txn)) || remembered;
    } catch (error) {
      logger.warn("A confirmed movement's payer name could not be remembered", {
        transactionId: txn.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return remembered;
}

/**
 * The owner says this movement is a payment they recorded by hand. The movement is linked to that
 * receipt and nothing is allocated, because the receipt already counts: the month it paid is now
 * reconciled, and the money is not counted twice.
 *
 * Only a payment the inbox could have offered can be linked: on the movement's suggested lease, for
 * this amount, around this date. Anything else, another account's included, is one 404.
 */
async function linkToRecordedPayment(
  userId: string,
  txn: {
    id: string;
    amount: number;
    status: string;
    receiptId: string | null;
    suggestedLeaseId: string | null;
    bankAccountId: string;
    bookingDate: Date;
    counterpartyName: string | null;
    counterpartyIban: string | null;
    counterpartyIbanHash: string | null;
  },
  receiptId: string | undefined,
): Promise<TransactionActionResult> {
  const prisma = getPrismaClient();

  if (!receiptId) {
    throw new ConflictError("A recorded payment is required", "bank_payment_required");
  }
  if (txn.amount <= 0) {
    throw new ConflictError("Outflows cannot be linked to a payment", "bank_outflow_not_rent");
  }
  if (txn.receiptId) {
    // The same link asked for twice is done. Any other receipt is not ours to replace.
    if (txn.receiptId === receiptId) return { status: txn.status, receiptId };
    throw new ConflictError("This movement already has a receipt", "bank_movement_has_receipt");
  }
  if (txn.status !== "needs_review" && txn.status !== "imported") {
    throw new ConflictError(
      "Only a movement waiting for review can be linked",
      "bank_movement_not_waiting",
    );
  }
  const leaseId = txn.suggestedLeaseId;
  if (!leaseId) {
    throw new ConflictError("A lease is required to link this movement", "bank_lease_required");
  }
  if (await isTestMovement(userId, txn.bankAccountId)) {
    throw new ConflictError("A test connection's movement cannot be linked", "bank_test_movement");
  }

  const offered = await recordedPaymentsFor(userId, leaseId, {
    amount: txn.amount,
    bookingDate: txn.bookingDate,
  });
  const payment = offered.find((candidate) => candidate.id === receiptId);
  if (!payment) throw new ResourceNotFoundError("Recorded payment");

  await prisma.$transaction(async (tx) => {
    // Read again inside the transaction: two movements asking for one payment must not both get it.
    if ((await tx.bankTransaction.count({ where: { receiptId: payment.id } })) > 0) {
      throw new ConflictError(
        "That payment is already linked to a movement",
        "bank_payment_already_linked",
      );
    }
    // And the movement takes it only if it is still waiting with no receipt: a confirmation that
    // overlapped this request may have given it one.
    const { count } = await tx.bankTransaction.updateMany({
      where: {
        id: txn.id,
        userId,
        receiptId: null,
        status: { in: ["needs_review", "imported"] },
      },
      data: { receiptId: payment.id, status: "matched_confirmed" },
    });
    if (count !== 1) {
      throw new ConflictError("This movement already has a receipt", "bank_movement_has_receipt");
    }
  });
  await logAudit({
    userId,
    action: "LINK_PAYMENT",
    resourceType: "bank_transaction",
    resourceId: txn.id,
    details: { receiptId: payment.id, leaseId, amount: txn.amount },
  });

  // The owner has said this movement is their tenant's rent: so is the account it came from.
  const lease = await prisma.lease.findFirst({
    where: { id: leaseId, userId },
    select: { tenantId: true },
  });
  const remembered = await learnFromConfirmation(userId, lease?.tenantId ?? null, txn);

  return {
    status: "matched_confirmed",
    receiptId: payment.id,
    ...(remembered ? { remembered } : {}),
  };
}

/**
 * Inbox row actions. `confirm` accepts the suggestion; `reassign` overrides it
 * with an explicit lease (audited as OVERRIDE_MATCH); `ignore` parks the row;
 * `restore` takes an ignored row back to review. Confirm/reassign create the
 * automation Receipt and run the waterfall unless the movement already has one
 * (idempotent).
 *
 * Unless the lease already has a payment the owner recorded by hand for this amount around this
 * date: that money may be the one already counted, and allocating it again would pay the next
 * month. Then the movement waits with the lease the owner chose, and the answer carries the
 * recorded payments, for the owner to say `link` (it is that payment) or `newPayment: true`.
 *
 * A refusal is a typed error with a `reason`, so the inbox can say why in the
 * owner's language instead of reporting a lost connection.
 */
export async function applyTransactionAction(
  userId: string,
  transactionId: string,
  action: TransactionAction,
  leaseId?: string,
  options: TransactionActionOptions = {},
): Promise<TransactionActionResult> {
  const prisma = getPrismaClient();
  const txn = await prisma.bankTransaction.findFirst({
    where: { id: transactionId, userId },
  });
  if (!txn) throw new ResourceNotFoundError("Bank movement");

  if (action === "restore") {
    if (txn.status !== "ignored") {
      throw new ConflictError(
        "Only an ignored movement can go back to review",
        "bank_movement_not_ignored",
      );
    }
    // A receipt made from it would stay allocated behind a movement waiting for review again.
    if (txn.receiptId) {
      throw new ConflictError("This movement already has a receipt", "bank_movement_has_receipt");
    }
    await prisma.bankTransaction.update({
      where: { id: txn.id },
      data: { status: "needs_review" },
    });
    await logAudit({
      userId,
      action: "RESTORE_TRANSACTION",
      resourceType: "bank_transaction",
      resourceId: txn.id,
    });
    return { status: "needs_review", receiptId: null };
  }

  if (action === "ignore") {
    // Ignoring a movement that paid a receipt would leave that receipt allocated behind a
    // movement marked as nothing. Deleting the receipt sends the movement back to review first.
    if (txn.receiptId) {
      throw new ConflictError(
        "A movement with a receipt cannot be ignored",
        "bank_movement_has_receipt",
      );
    }
    if (txn.status === "ignored") return { status: "ignored", receiptId: null };
    await prisma.bankTransaction.update({
      where: { id: txn.id },
      data: { status: "ignored" },
    });
    await logAudit({
      userId,
      action: "IGNORE_TRANSACTION",
      resourceType: "bank_transaction",
      resourceId: txn.id,
      details: { previousStatus: txn.status },
    });
    return { status: "ignored", receiptId: null };
  }

  if (action === "link") return linkToRecordedPayment(userId, txn, options.receiptId);

  if (txn.status === "matched_confirmed") {
    return { status: txn.status, receiptId: txn.receiptId };
  }

  // Sandbox money never stands for a real payment: an import quarantines a test connection's
  // movements from allocation, and a Confirm or a Reassign would cross that line by hand, writing a
  // Receipt and allocations against a real lease that deleting the connection leaves behind.
  if (await isTestMovement(userId, txn.bankAccountId)) {
    throw new ConflictError(
      "A test connection's movement cannot be confirmed or reassigned",
      "bank_test_movement",
    );
  }

  const targetLeaseId = action === "reassign" ? leaseId : (leaseId ?? txn.suggestedLeaseId);
  if (!targetLeaseId) {
    throw new ConflictError("A lease is required to confirm this movement", "bank_lease_required");
  }
  if (txn.amount <= 0) {
    throw new ConflictError("Outflows cannot be allocated as rent", "bank_outflow_not_rent");
  }

  const lease = await prisma.lease.findFirst({
    where: { id: targetLeaseId, userId },
    select: { id: true, tenantId: true },
  });
  if (!lease) throw new ResourceNotFoundError("Lease");

  let receiptId = txn.receiptId;
  if (!receiptId && !options.newPayment) {
    const recorded = await recordedPaymentsFor(userId, targetLeaseId, {
      amount: txn.amount,
      bookingDate: txn.bookingDate,
    });
    if (recorded.length > 0) {
      await prisma.bankTransaction.update({
        where: { id: txn.id },
        data: { status: "needs_review", suggestedLeaseId: targetLeaseId },
      });
      return {
        status: "needs_review",
        receiptId: null,
        recordedPayments: recorded.map(summarizeRecordedPayment),
      };
    }
  }
  if (!receiptId) {
    receiptId = await createReceiptAndAllocate(
      userId,
      targetLeaseId,
      {
        id: txn.id,
        amount: txn.amount,
        bookingDate: txn.bookingDate,
        counterpartyName: txn.counterpartyName,
      },
      options.referenceMonth,
    );
  }

  const overridden = txn.suggestedLeaseId && txn.suggestedLeaseId !== targetLeaseId;
  await prisma.bankTransaction.update({
    where: { id: txn.id },
    data: { status: "matched_confirmed", suggestedLeaseId: targetLeaseId },
  });
  await logAudit({
    userId,
    action: overridden ? "OVERRIDE_MATCH" : "CONFIRM_MATCH",
    resourceType: "bank_transaction",
    resourceId: txn.id,
    details: {
      leaseId: targetLeaseId,
      previousSuggestion: txn.suggestedLeaseId,
      receiptId,
    },
  });

  // A movement that already had its receipt keeps it on that contract, so naming another one here
  // moves no money: an account is not remembered for the tenant of a contract it pays nothing on.
  const receiptStaysElsewhere = Boolean(txn.receiptId) && txn.suggestedLeaseId !== targetLeaseId;
  const remembered = receiptStaysElsewhere
    ? false
    : await learnFromConfirmation(userId, lease.tenantId, txn);
  return { status: "matched_confirmed", receiptId, ...(remembered ? { remembered } : {}) };
}

/** What a waiting movement's stored `matchReasons` holds. */
interface StoredMatchReasons {
  reasons?: string[];
  warnings?: string[];
  rule?: string | null;
}

function readMatchReasons(value: string | null): StoredMatchReasons {
  if (!value) return {};
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed && typeof parsed === "object" ? (parsed as StoredMatchReasons) : {};
  } catch {
    return {};
  }
}

/**
 * Score the movements still waiting for the owner again, against today's contracts: money coming in
 * that nobody confirmed, ignored, linked or put under a rule. A movement whose bank named no payer
 * takes the one its text names, as a new import does. Only the suggestion changes: nothing is
 * allocated here, whatever the score, because the owner has these in front of them and an
 * allocation they did not see would move the rent matrix under them. Returns how many changed.
 */
export async function rescoreWaitingMovements(userId: string): Promise<number> {
  const prisma = getPrismaClient();
  const waiting = await prisma.bankTransaction.findMany({
    where: {
      userId,
      status: "needs_review",
      amount: { gt: 0 },
      receiptId: null,
      expenseId: null,
    },
    select: {
      id: true,
      amount: true,
      bookingDate: true,
      counterpartyName: true,
      counterpartyIbanHash: true,
      reference: true,
      suggestedLeaseId: true,
      matchConfidence: true,
      matchReasons: true,
    },
  });
  if (waiting.length === 0) return 0;
  const candidates = await buildLeaseCandidates(userId);

  let changed = 0;
  for (const txn of waiting) {
    const stored = readMatchReasons(txn.matchReasons);
    // A rule decided this one; the owner wrote the rule.
    if (stored.rule) continue;

    const counterpartyName = payerName(txn.counterpartyName, txn.reference);
    const result =
      candidates.length > 0
        ? classifyMatch(
            { ...txn, counterpartyName, payerNameKey: payerNameKey(counterpartyName) },
            candidates,
          )
        : { suggested: null, ambiguous: false };
    const suggestion = result.suggested;
    const warnings = (stored.warnings ?? []).filter((w) => w !== "ambiguous_candidates");
    if (result.ambiguous) warnings.push("ambiguous_candidates");
    const reasons = suggestion ? [...suggestion.reasons] : [];
    const matchReasons = JSON.stringify({ reasons, warnings, rule: null });

    const same =
      txn.counterpartyName === counterpartyName &&
      txn.suggestedLeaseId === (suggestion?.leaseId ?? null) &&
      txn.matchConfidence === (suggestion?.confidence ?? null) &&
      txn.matchReasons === matchReasons;
    if (same) continue;

    // Only while it still waits: the owner may have acted on it since it was read.
    const { count } = await prisma.bankTransaction.updateMany({
      where: { id: txn.id, userId, status: "needs_review", receiptId: null },
      data: {
        counterpartyName,
        suggestedLeaseId: suggestion?.leaseId ?? null,
        matchConfidence: suggestion?.confidence ?? null,
        matchReasons,
      },
    });
    changed += count;
  }
  return changed;
}
