import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execSync } from "node:child_process";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

/**
 * A movement's payer name and text are personal data: Millennium BCP names the payer only in the
 * text. New ones are written encrypted, and those an earlier version stored in clear are encrypted
 * at start. Asked of a real SQLite file, since what matters is what the file holds.
 */
describe("payer names and bank text encrypted at rest — real Prisma client + real SQLite file", () => {
  let tempDir: string;
  let prisma: Awaited<ReturnType<typeof loadClient>>;
  let encryptPayerText: typeof import("./payer-text-encryption").encryptPayerText;
  let importBankRows: typeof import("./import").importBankRows;
  let counter = 0;

  async function loadClient() {
    const { getPrismaClient, resetPrismaClientForTests } =
      await import("@/lib/services/database/database");
    resetPrismaClientForTests();
    return getPrismaClient();
  }

  type Stored = {
    counterpartyName: string | null;
    reference: string | null;
    rawData: string | null;
  };
  const stored = async (id: string) =>
    (
      await prisma.$queryRawUnsafe<Stored[]>(
        "SELECT counterpartyName, reference, rawData FROM bank_transactions WHERE id = ?",
        id,
      )
    )[0];

  async function owner() {
    const user = await prisma.user.create({
      data: { email: `text-${Date.now()}-${counter++}@example.com` },
    });
    const connection = await prisma.bankConnection.create({
      data: { userId: user.id, institutionName: "Millennium BCP" },
    });
    const account = await prisma.bankAccount.create({
      data: { connectionId: connection.id, userId: user.id, label: "Conta à ordem" },
    });
    return { user, account };
  }

  beforeAll(async () => {
    tempDir = mkdtempSync(path.join(tmpdir(), "situs-movement-text-test-"));
    const dbUrl = `file:${path.join(tempDir, "test.db")}`;
    execSync(`npx prisma db push --url="${dbUrl}"`, {
      cwd: process.cwd(),
      env: { ...process.env, DATABASE_URL: dbUrl },
      stdio: "pipe",
    });
    process.env.DATABASE_URL = dbUrl;
    process.env.PII_ENCRYPTION_KEY = "e".repeat(64);
    prisma = await loadClient();
    ({ encryptPayerText } = await import("./payer-text-encryption"));
    ({ importBankRows } = await import("./import"));
  }, 90_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    const { resetPrismaClientForTests } = await import("@/lib/services/database/database");
    resetPrismaClientForTests();
    if (tempDir && existsSync(tempDir)) rmSync(tempDir, { recursive: true, force: true });
  });

  it("writes a new movement's payer and text encrypted, and reads them back", async () => {
    const { user } = await owner();
    await importBankRows(
      user.id,
      [{ bookingDate: "2026-12-03", amount: 466, reference: "TRF. P O RUBEN ALEXANDRE DO" }],
      "manual_entry",
    );
    const movement = await prisma.bankTransaction.findFirstOrThrow({ where: { userId: user.id } });

    expect(movement.counterpartyName).toBe("RUBEN ALEXANDRE DO");
    expect(movement.reference).toBe("TRF. P O RUBEN ALEXANDRE DO");
    const raw = await stored(movement.id);
    for (const value of [raw.counterpartyName, raw.reference, raw.rawData]) {
      expect(value).toMatch(/^enc:/);
      expect(value).not.toContain("RUBEN");
    }
  });

  it("encrypts what an earlier version stored in clear, once", async () => {
    const { user, account } = await owner();
    const id = `old-${counter++}`;
    await prisma.$executeRawUnsafe(
      `INSERT INTO bank_transactions (id, userId, bankAccountId, fingerprint, bookingDate, amount,
         currency, counterpartyName, reference, rawData, status, createdAt, updatedAt)
       VALUES (?, ?, ?, ?, ?, 653, 'EUR', 'SOFIA PAULA', 'TRF DE SOFIA PAULA', '{"amount":653}',
         'needs_review', ?, ?)`,
      id,
      user.id,
      account.id,
      `fp-${id}`,
      new Date("2026-12-03").getTime(),
      Date.now(),
      Date.now(),
    );

    const first = await encryptPayerText();

    expect(first.bankTransaction).toBeGreaterThanOrEqual(1);
    const raw = await stored(id);
    expect(raw.counterpartyName).toMatch(/^enc:/);
    expect(raw.reference).toMatch(/^enc:/);
    expect(raw.rawData).toMatch(/^enc:/);
    const read = await prisma.bankTransaction.findUniqueOrThrow({ where: { id } });
    expect(read.counterpartyName).toBe("SOFIA PAULA");
    expect(read.reference).toBe("TRF DE SOFIA PAULA");
    expect(read.rawData).toBe('{"amount":653}');

    expect(await encryptPayerText()).toMatchObject({ bankTransaction: 0, payerAccount: 0 });
  });

  it("encrypts the name kept with an account the owner confirmed", async () => {
    const { user } = await owner();
    const tenant = await prisma.tenant.create({
      data: {
        userId: user.id,
        name: "Ana Costa",
        rent: 500,
        leaseStart: new Date("2026-01-01"),
        leaseEnd: new Date("2026-12-31"),
      },
    });
    const id = `payer-${counter++}`;
    await prisma.$executeRawUnsafe(
      `INSERT INTO payer_accounts (id, userId, tenantId, ibanHash, ibanLast4, holderName, createdAt)
       VALUES (?, ?, ?, ?, '1234', 'ANA COSTA', ?)`,
      id,
      user.id,
      tenant.id,
      `v2:hash-${id}`,
      Date.now(),
    );

    await encryptPayerText();

    const raw = await prisma.$queryRawUnsafe<{ holderName: string }[]>(
      "SELECT holderName FROM payer_accounts WHERE id = ?",
      id,
    );
    expect(raw[0].holderName).toMatch(/^enc:/);
    const read = await prisma.payerAccount.findUniqueOrThrow({ where: { id } });
    expect(read.holderName).toBe("ANA COSTA");
  });
});
