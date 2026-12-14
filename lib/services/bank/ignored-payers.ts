/**
 * **Ignorar sempre**: money that is not rent from a payer who sends it again (a card payment, the
 * owner's own transfers) is ignored once and for every movement after. It is a reconciliation rule
 * with the `ignore` action, keyed by who paid, never by their name in clear:
 *
 * - the account's keyed hash, where the bank sent one (`iban_hash`);
 * - else the payer's name, read from the text for Millennium BCP, as its keyed hash (`payer_key`,
 *   the same key `PayerName` matches by);
 * - else the bank's text itself, digits left out (a card number, a date), as a keyed hash
 *   (`text_key`): "PAGAMENTO CARTAO DE CREDITO" names no payer at all.
 *
 * What the owner sees in the list is the name or text of the movement they ignored, encrypted in
 * the rule's action. The rule's own `name` is a fixed word, since the import writes it into a
 * movement's reasons and the audit trail. Forgetting it stops ignoring; the movements it ignored
 * stay ignored, and each can be restored.
 */

import { getPrismaClient } from "@/lib/services/database/database";
import { logAudit } from "@/lib/services/audit-log";
import { normalizeText } from "@/lib/services/matching/engine";
import { decryptPII, encryptPII, readablePII } from "@/lib/utils/pii-encryption";
import { ConflictError, ResourceNotFoundError } from "@/lib/utils/error-handling";
import { payerNameKey } from "./payer-names";

export const IGNORE_ALWAYS_RULE = "ignorar-sempre";

export interface IgnoreCondition {
  field: "iban_hash" | "payer_key" | "text_key";
  op: "equals";
  value: string;
  /** Money coming in or going out: a payer ignored is never a payee of the same name. */
  direction?: "in" | "out";
}

interface Movement {
  amount?: number;
  counterpartyIbanHash?: string | null;
  counterpartyName?: string | null;
  reference?: string | null;
}

/** The key of a movement's text, digits left out: a card number or a date changes each time. */
export function textKey(reference: string | null | undefined): string | null {
  const words = normalizeText((reference ?? "").replace(/\d+/g, " "));
  return words ? payerNameKey(`text:${words}`) : null;
}

/** Who a movement is from, as an ignore rule names them; null when it says nothing at all. */
export function ignoreConditionFor(movement: Movement): IgnoreCondition | null {
  const direction = directionOf(movement);
  if (movement.counterpartyIbanHash) {
    return { field: "iban_hash", op: "equals", value: movement.counterpartyIbanHash, direction };
  }
  const nameKey = payerNameKey(movement.counterpartyName);
  if (nameKey) return { field: "payer_key", op: "equals", value: nameKey, direction };
  const key = textKey(movement.reference);
  return key ? { field: "text_key", op: "equals", value: key, direction } : null;
}

function directionOf(movement: Movement): "in" | "out" {
  return (movement.amount ?? 0) > 0 ? "in" : "out";
}

/** Whether an ignore rule's condition names this movement's payer. */
export function ignoreConditionMatches(condition: IgnoreCondition, movement: Movement): boolean {
  if (condition.direction && condition.direction !== directionOf(movement)) return false;
  switch (condition.field) {
    case "iban_hash":
      return !!movement.counterpartyIbanHash && movement.counterpartyIbanHash === condition.value;
    case "payer_key":
      return (
        !movement.counterpartyIbanHash &&
        payerNameKey(movement.counterpartyName) === condition.value
      );
    case "text_key":
      return (
        !movement.counterpartyIbanHash &&
        !payerNameKey(movement.counterpartyName) &&
        textKey(movement.reference) === condition.value
      );
    default:
      return false;
  }
}

export interface IgnoredPayer {
  id: string;
  /** The name or text of the movement the owner ignored, as they saw it. */
  label: string | null;
  timesApplied: number;
  createdAt: Date;
}

const WAITING = ["imported", "needs_review"];

/**
 * Ignore this movement and every one from the same payer: those waiting now, and those the import
 * brings later. A movement with a receipt is refused, as a plain ignore is.
 */
export async function ignoreAlways(
  userId: string,
  transactionId: string,
): Promise<{ ruleId: string; ignored: number }> {
  const prisma = getPrismaClient();
  const txn = await prisma.bankTransaction.findFirst({ where: { id: transactionId, userId } });
  if (!txn) throw new ResourceNotFoundError("Bank movement");
  if (txn.receiptId) {
    throw new ConflictError(
      "A movement with a receipt cannot be ignored",
      "bank_movement_has_receipt",
    );
  }
  const condition = ignoreConditionFor(txn);
  if (!condition) {
    throw new ConflictError("This movement names no payer to ignore", "bank_movement_no_payer");
  }

  // One rule per payer: asking twice keeps the first.
  const rules = await prisma.reconciliationRule.findMany({
    where: { userId, name: IGNORE_ALWAYS_RULE },
    select: { id: true, condition: true },
  });
  let ruleId = rules.find((r) => sameCondition(r.condition, condition))?.id;
  if (!ruleId) {
    const label = (txn.counterpartyName || txn.reference || "").slice(0, 120);
    const rule = await prisma.reconciliationRule.create({
      data: {
        userId,
        name: IGNORE_ALWAYS_RULE,
        // Before the rules the owner may write, so a payer ignored stays ignored.
        priority: 10,
        condition: JSON.stringify(condition),
        action: JSON.stringify({ type: "ignore", label: label ? encryptPII(label) : null }),
      },
      select: { id: true },
    });
    ruleId = rule.id;
  }

  // The movements from that payer still waiting, this one with them. Read and compared here: the
  // payer's name and the text are encrypted, so no query can pick them out.
  const waiting = await prisma.bankTransaction.findMany({
    where: { userId, status: { in: WAITING }, receiptId: null, expenseId: null },
    select: {
      id: true,
      amount: true,
      counterpartyIbanHash: true,
      counterpartyName: true,
      reference: true,
    },
  });
  const ids = waiting.filter((m) => ignoreConditionMatches(condition, m)).map((m) => m.id);
  if (txn.status !== "ignored" && !ids.includes(txn.id)) ids.push(txn.id);
  if (ids.length > 0) {
    await prisma.bankTransaction.updateMany({
      where: { userId, id: { in: ids }, receiptId: null },
      data: { status: "ignored" },
    });
  }

  await logAudit({
    userId,
    action: "IGNORE_PAYER_ALWAYS",
    resourceType: "reconciliation_rule",
    resourceId: ruleId,
    details: { transactionId: txn.id, field: condition.field, ignored: ids.length },
  });
  return { ruleId, ignored: ids.length };
}

function sameCondition(stored: string, condition: IgnoreCondition): boolean {
  try {
    const parsed = JSON.parse(stored) as Partial<IgnoreCondition>;
    return (
      parsed.field === condition.field &&
      parsed.value === condition.value &&
      parsed.direction === condition.direction
    );
  } catch {
    return false;
  }
}

/** The payers the owner ignores always, newest first. */
export async function ignoredPayers(userId: string): Promise<IgnoredPayer[]> {
  const rules = await getPrismaClient().reconciliationRule.findMany({
    where: { userId, name: IGNORE_ALWAYS_RULE },
    orderBy: { createdAt: "desc" },
    select: { id: true, action: true, timesApplied: true, createdAt: true },
  });
  return rules.map((rule) => {
    let label: string | null = null;
    try {
      const action = JSON.parse(rule.action) as { label?: string | null };
      label = action.label ? readablePII(decryptPII(action.label)) : null;
    } catch {
      label = null;
    }
    return { id: rule.id, label, timesApplied: rule.timesApplied, createdAt: rule.createdAt };
  });
}

/** Stop ignoring a payer. The movements already ignored stay so; each can be restored. */
export async function forgetIgnoredPayer(userId: string, ruleId: string): Promise<void> {
  const prisma = getPrismaClient();
  const { count } = await prisma.reconciliationRule.deleteMany({
    where: { id: ruleId, userId, name: IGNORE_ALWAYS_RULE },
  });
  if (count === 0) throw new ResourceNotFoundError("Ignored payer");
  await logAudit({
    userId,
    action: "FORGET_IGNORED_PAYER",
    resourceType: "reconciliation_rule",
    resourceId: ruleId,
  });
}
