/**
 * The payers' names the owner has confirmed pay a tenant's rent.
 *
 * Millennium BCP sends no payer account on money coming in, only a name in the transfer's text
 * (`payer-name.ts`), so an account can never be remembered there. A name is remembered instead,
 * by the same rule: the owner confirmed, assigned or linked a movement from it to that tenant.
 * Nothing is learned from a guess. The next transfer from that name for what the month owes is
 * then matched on its own (`learned_name`, lib/services/matching/engine.ts).
 *
 * A bank writes one payer the same way every time, cut at the same letter, so the name is
 * recognised exactly: by a keyed hash of its normalised form, the way an IBAN is (`hashIban`), so
 * the column alone cannot be read back. The name itself is kept to show the owner, and the Prisma
 * extension encrypts it (`PII_FIELDS.PayerName`). The owner can forget one.
 */

import crypto from "crypto";

import { getPrismaClient } from "@/lib/services/database/database";
import { logAudit } from "@/lib/services/audit-log";
import { normalizeText } from "@/lib/services/matching/engine";
import { keyedIbanHash } from "@/lib/utils/iban-hash";
import { ResourceNotFoundError } from "@/lib/utils/error-handling";

/** What the owner sees of a remembered name. */
export interface PayerNameSummary {
  id: string;
  name: string;
  createdAt: Date;
}

/** The movement a confirmation is about, as stored. */
export interface ConfirmedPayer {
  id: string;
  counterpartyName: string | null;
}

/**
 * The key a payer's name is matched by, or null for a name with nothing in it. Accents, case and
 * punctuation do not change it. Keyed with the PII key, as an IBAN's hash is, and kept apart from
 * an IBAN's by what is hashed.
 */
export function payerNameKey(name: string | null | undefined): string | null {
  const normalized = name ? normalizeText(name) : "";
  if (!normalized) return null;
  const plain = crypto.createHash("sha256").update(`payer-name:${normalized}`).digest("hex");
  return keyedIbanHash(plain);
}

function isUniqueViolation(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === "P2002";
}

/**
 * Remember the name a confirmed movement came from, for the tenant it was confirmed as. True when the
 * name is new for that tenant, false when it was known already or the movement names nobody. A
 * tenant that is not the caller's is not touched.
 */
export async function rememberPayerName(
  userId: string,
  tenantId: string,
  movement: ConfirmedPayer,
): Promise<boolean> {
  const name = movement.counterpartyName?.trim();
  const nameKey = payerNameKey(name);
  if (!name || !nameKey) return false;
  const prisma = getPrismaClient();

  const tenant = await prisma.tenant.findFirst({
    where: { id: tenantId, userId },
    select: { id: true },
  });
  if (!tenant) return false;

  let created: { id: string };
  try {
    created = await prisma.payerName.create({
      data: { userId, tenantId, nameKey, name, sourceTransactionId: movement.id },
      select: { id: true },
    });
  } catch (error) {
    // The unique key is the tenant and the name: a second confirmation of it teaches nothing.
    if (isUniqueViolation(error)) return false;
    throw error;
  }

  await logAudit({
    userId,
    action: "REMEMBER_PAYER_NAME",
    resourceType: "payer_name",
    resourceId: created.id,
    details: { tenantId, transactionId: movement.id },
  });
  return true;
}

/** The names remembered for one tenant of the caller's, oldest first. */
export async function payerNamesFor(userId: string, tenantId: string): Promise<PayerNameSummary[]> {
  return getPrismaClient().payerName.findMany({
    where: { userId, tenantId },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: { id: true, name: true, createdAt: true },
  });
}

/**
 * Forget one name of one tenant. It is one 404 whether the name is not there, belongs to another
 * tenant or to another account of the instance, so the answer says nothing about which.
 */
export async function forgetPayerName(
  userId: string,
  tenantId: string,
  nameId: string,
): Promise<void> {
  const prisma = getPrismaClient();
  const row = await prisma.payerName.findFirst({
    where: { id: nameId, tenantId, userId },
    select: { id: true },
  });
  if (!row) throw new ResourceNotFoundError("Payer name");

  const { count } = await prisma.payerName.deleteMany({ where: { id: row.id, tenantId, userId } });
  // Gone between the read and the delete: someone else forgot it, which is what was asked.
  if (count === 0) return;

  await logAudit({
    userId,
    action: "FORGET_PAYER_NAME",
    resourceType: "payer_name",
    resourceId: row.id,
    details: { tenantId },
  });
}

/** The keys of the names remembered for each of the caller's tenants, for the matching engine. */
export async function learnedNameKeysByTenant(userId: string): Promise<Map<string, string[]>> {
  const rows = await getPrismaClient().payerName.findMany({
    where: { userId },
    select: { tenantId: true, nameKey: true },
  });
  const byTenant = new Map<string, string[]>();
  for (const { tenantId, nameKey } of rows) {
    byTenant.set(tenantId, [...(byTenant.get(tenantId) ?? []), nameKey]);
  }
  return byTenant;
}
