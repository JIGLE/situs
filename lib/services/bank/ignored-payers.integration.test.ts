import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execSync } from "node:child_process";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

/**
 * "Ignorar sempre": the owner ignores a payer once, and every movement from them, waiting now or
 * arriving later, is ignored. Asked of a real SQLite file through the real import, since the payer's
 * name and text are encrypted at rest and the rule has to find them anyway.
 */
describe("Ignorar sempre — real Prisma client + real SQLite file", () => {
  let tempDir: string;
  let prisma: Awaited<ReturnType<typeof loadClient>>;
  let importBankRows: typeof import("./import").importBankRows;
  let svc: typeof import("./ignored-payers");
  let counter = 0;

  async function loadClient() {
    const { getPrismaClient, resetPrismaClientForTests } =
      await import("@/lib/services/database/database");
    resetPrismaClientForTests();
    return getPrismaClient();
  }

  async function owner() {
    return prisma.user.create({
      data: { email: `ignore-${Date.now()}-${counter++}@example.com` },
    });
  }

  async function movement(
    userId: string,
    row: {
      reference?: string;
      amount: number;
      counterpartyIban?: string;
      counterpartyName?: string;
    },
    when = "2026-12-03",
  ) {
    await importBankRows(userId, [{ bookingDate: when, ...row }], "manual_entry");
    const all = await prisma.bankTransaction.findMany({ where: { userId } });
    return all.find(
      (t) =>
        (t.reference ?? undefined) === row.reference &&
        t.amount === row.amount &&
        t.bookingDate.toISOString().startsWith(when),
    )!;
  }

  beforeAll(async () => {
    tempDir = mkdtempSync(path.join(tmpdir(), "situs-ignored-payers-test-"));
    const dbUrl = `file:${path.join(tempDir, "test.db")}`;
    execSync(`npx prisma db push --url="${dbUrl}"`, {
      cwd: process.cwd(),
      env: { ...process.env, DATABASE_URL: dbUrl },
      stdio: "pipe",
    });
    process.env.DATABASE_URL = dbUrl;
    process.env.PII_ENCRYPTION_KEY = "e".repeat(64);
    prisma = await loadClient();
    ({ importBankRows } = await import("./import"));
    svc = await import("./ignored-payers");
  }, 90_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    const { resetPrismaClientForTests } = await import("@/lib/services/database/database");
    resetPrismaClientForTests();
    if (tempDir && existsSync(tempDir)) rmSync(tempDir, { recursive: true, force: true });
  });

  it("ignores the payer read from BCP's text: those waiting now and the next one", async () => {
    const user = await owner();
    const first = await movement(user.id, { reference: "TRF DE JOSE BARROS DAVID", amount: 250 });
    const second = await movement(
      user.id,
      { reference: "TRF DE JOSE BARROS DAVID", amount: 100 },
      "2026-12-05",
    );
    const other = await movement(user.id, { reference: "TRF DE ANA MARIA SOUSA", amount: 250 });
    expect(first.status).toBe("needs_review");

    const result = await svc.ignoreAlways(user.id, first.id);
    expect(result.ignored).toBe(2);

    const after = await prisma.bankTransaction.findMany({ where: { userId: user.id } });
    const status = (id: string) => after.find((t) => t.id === id)?.status;
    expect(status(first.id)).toBe("ignored");
    expect(status(second.id)).toBe("ignored");
    expect(status(other.id)).toBe("needs_review");

    // The next one from the same payer arrives ignored.
    const next = await movement(
      user.id,
      { reference: "TRF DE JOSE BARROS DAVID", amount: 300 },
      "2027-01-04",
    );
    expect(next.status).toBe("ignored");
    expect(JSON.parse(next.matchReasons ?? "{}").rule).toBe(svc.IGNORE_ALWAYS_RULE);

    // The list names the payer, and the name is not stored in clear.
    const [listed] = await svc.ignoredPayers(user.id);
    expect(listed.label).toBe("JOSE BARROS DAVID");
    expect(listed.timesApplied).toBe(1);
    const [raw] = await prisma.$queryRawUnsafe<{ action: string; condition: string }[]>(
      `SELECT action, condition FROM reconciliation_rules WHERE id = ?`,
      result.ruleId,
    );
    expect(raw.action).not.toContain("JOSE");
    expect(raw.condition).not.toContain("JOSE");

    // Asking again keeps one rule.
    await svc.ignoreAlways(user.id, second.id);
    expect(await svc.ignoredPayers(user.id)).toHaveLength(1);
  });

  it("ignores a text that names no payer, whatever its digits, and never money going the other way", async () => {
    const user = await owner();
    const card = await movement(user.id, {
      reference: "PAGAMENTO CARTAO DE CREDITO 4321",
      amount: 80,
    });
    await svc.ignoreAlways(user.id, card.id);

    const again = await movement(
      user.id,
      { reference: "PAGAMENTO CARTAO DE CREDITO 9876", amount: 120 },
      "2027-01-10",
    );
    expect(again.status).toBe("ignored");

    // The same words going out are another payee: still waiting.
    const out = await movement(
      user.id,
      { reference: "PAGAMENTO CARTAO DE CREDITO 4321", amount: -80 },
      "2027-01-11",
    );
    expect(out.status).toBe("needs_review");
  });

  it("ignores an account by its keyed hash, money going out included", async () => {
    const user = await owner();
    const out = await movement(user.id, {
      reference: "Seguro casa",
      amount: -42,
      counterpartyIban: "PT50000201231234567890154",
      counterpartyName: "SEGURADORA SA",
    });
    await svc.ignoreAlways(user.id, out.id);
    const next = await movement(
      user.id,
      {
        reference: "Seguro casa fevereiro",
        amount: -42,
        counterpartyIban: "PT50000201231234567890154",
        counterpartyName: "SEGURADORA SA",
      },
      "2027-02-01",
    );
    expect(next.status).toBe("ignored");
  });

  it("forgets a payer: the next one waits again, the ones ignored stay ignored", async () => {
    const user = await owner();
    const first = await movement(user.id, { reference: "TRF. P O RUI COSTA", amount: 50 });
    const { ruleId } = await svc.ignoreAlways(user.id, first.id);

    const stranger = await owner();
    await expect(svc.forgetIgnoredPayer(stranger.id, ruleId)).rejects.toThrow();

    await svc.forgetIgnoredPayer(user.id, ruleId);
    expect(await svc.ignoredPayers(user.id)).toEqual([]);
    const next = await movement(
      user.id,
      { reference: "TRF. P O RUI COSTA", amount: 50 },
      "2027-01-02",
    );
    expect(next.status).toBe("needs_review");
    const kept = await prisma.bankTransaction.findUnique({ where: { id: first.id } });
    expect(kept?.status).toBe("ignored");
  });

  it("refuses a movement that names nothing to recognise it by", async () => {
    const user = await owner();
    const bare = await movement(user.id, { amount: 10 });
    await expect(svc.ignoreAlways(user.id, bare.id)).rejects.toMatchObject({
      reason: "bank_movement_no_payer",
    });
  });
});
