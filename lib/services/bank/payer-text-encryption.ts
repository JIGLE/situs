/**
 * Encrypts the payer names and bank text earlier versions stored in clear: a movement's payer
 * (`BankTransaction.counterpartyName`), the bank's text, which for Millennium BCP is where the payer
 * is named ("TRF DE <name>", `reference`), the row as imported (`rawData`), and the name kept with
 * an account the owner confirmed (`PayerAccount.holderName`). They joined `PII_FIELDS`, so every new
 * write is encrypted by the Prisma extension and every read decrypts; a value already stored in
 * clear reads as it is (`decryptPII` passes it through), and this turns it into ciphertext.
 *
 * Run at every start, beside the IBAN-hash conversion (`instrumentation.ts`): idempotent, since it
 * picks only values that do not carry the encrypted prefix, and it is what encrypts a backup
 * restored from before. Without a key it does nothing: encrypting would write the same plaintext.
 */

import { getPrismaClient } from "@/lib/services/database/database";
import { encryptPII, isEncrypted } from "@/lib/utils/pii-encryption";
import { logger } from "@/lib/utils/logger";
import { scrubOldValues } from "./iban-hash-migration";

const BATCH = 200;

/** Each table, its delegate and the columns to encrypt: every one of them in `PII_FIELDS`. */
const TARGETS = [
  {
    table: "bank_transactions",
    model: "bankTransaction",
    fields: ["counterpartyName", "reference", "rawData"],
  },
  { table: "payer_accounts", model: "payerAccount", fields: ["holderName"] },
] as const;

export interface PayerTextEncryption {
  /** Rows whose text was rewritten encrypted, per delegate. */
  bankTransaction: number;
  payerAccount: number;
  /** No key: nothing could be encrypted. */
  skipped: boolean;
}

type Delegate = {
  findUnique(args: unknown): Promise<Record<string, string | null> | null>;
  update(args: unknown): Promise<unknown>;
};

export async function encryptPayerText(): Promise<PayerTextEncryption> {
  const result: PayerTextEncryption = { bankTransaction: 0, payerAccount: 0, skipped: false };
  if (!isEncrypted(encryptPII("probe"))) return { ...result, skipped: true };

  const prisma = getPrismaClient();
  for (const { table, model, fields } of TARGETS) {
    const delegate = (prisma as unknown as Record<string, Delegate>)[model];
    // The column names are this module's own constants, never input.
    const inClear = fields
      .map((f) => `(${f} IS NOT NULL AND ${f} <> '' AND ${f} NOT LIKE 'enc:%')`)
      .join(" OR ");
    // The ids are read raw: through the client the values come back already decrypted, and a
    // value in clear could not be told from one that was not.
    for (;;) {
      const rows = await prisma.$queryRawUnsafe<{ id: string }[]>(
        `SELECT id FROM ${table} WHERE ${inClear} LIMIT ${BATCH}`,
      );
      if (rows.length === 0) break;
      for (const { id } of rows) {
        const select = Object.fromEntries(fields.map((f) => [f, true]));
        const row = await delegate.findUnique({ where: { id }, select });
        if (!row) continue;
        // Written back as read: the extension encrypts each on the way in.
        await delegate.update({ where: { id }, data: row });
        result[model] += 1;
      }
      if (rows.length < BATCH) break;
    }
  }
  return result;
}

/** The same, at server start. A failure is logged and does not stop the server. */
export async function runPayerTextEncryptionAtStart(): Promise<void> {
  try {
    const result = await encryptPayerText();
    if (result.bankTransaction + result.payerAccount > 0) {
      // The clear values the rewrite replaced stay in the file's free pages until it is rebuilt.
      const scrubbed = await scrubOldValues();
      logger.warn("Payer names and bank text encrypted", { ...result, scrubbed });
    }
  } catch (error) {
    logger.error("Payer names and bank text could not be encrypted", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
