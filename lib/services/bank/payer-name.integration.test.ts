import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execSync } from "node:child_process";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

/**
 * Millennium BCP sends no payer on an incoming transfer: the payer is only in its text,
 * "TRF. P O RUBEN ALEXANDRE DO". The import reads it, suggests that tenant's contract, and the
 * movements that were waiting before it could are read again at the next sync. Asked of a real
 * SQLite file through the real import, since what matters is what is stored and what is not
 * allocated.
 */
describe("payer read from the transfer text — real Prisma client + real SQLite file", () => {
  let tempDir: string;
  let prisma: Awaited<ReturnType<typeof loadClient>>;
  let importBankRows: typeof import("./import").importBankRows;
  let rescoreWaitingMovements: typeof import("./import").rescoreWaitingMovements;
  let counter = 0;

  async function loadClient() {
    const { getPrismaClient, resetPrismaClientForTests } =
      await import("@/lib/services/database/database");
    resetPrismaClientForTests();
    return getPrismaClient();
  }

  /** An owner with two tenants who pay the same rent, as Ruben and Joana do. */
  async function world() {
    const stamp = `${Date.now()}-${counter++}`;
    const user = await prisma.user.create({ data: { email: `bcp-${stamp}@example.com` } });
    async function tenancy(name: string, rent: number) {
      const property = await prisma.property.create({
        data: {
          userId: user.id,
          name: `Apartamento ${rent} ${counter++}`,
          address: `Rua ${stamp}, Lisboa`,
          type: "apartment",
          rent,
          status: "occupied",
        },
      });
      const tenant = await prisma.tenant.create({
        data: {
          userId: user.id,
          name,
          rent,
          leaseStart: new Date("2026-01-01"),
          leaseEnd: new Date("2026-12-31"),
        },
      });
      return prisma.lease.create({
        data: {
          userId: user.id,
          propertyId: property.id,
          tenantId: tenant.id,
          startDate: new Date("2026-01-01"),
          endDate: new Date("2026-12-31"),
          monthlyRent: rent,
        },
      });
    }
    const ruben = await tenancy("Ruben Alexandre Dores", 466);
    const joana = await tenancy("Joana Filipa da Costa", 466);
    return { user, ruben, joana };
  }

  /** A row as Enable Banking maps a BCP transfer: no name, no IBAN, only the text. */
  async function bcp(userId: string, reference: string, amount: number, when = "2026-12-03") {
    const summary = await importBankRows(
      userId,
      [{ bookingDate: when, amount, reference }],
      "manual_entry",
    );
    const movement = await prisma.bankTransaction.findFirstOrThrow({
      where: { userId, reference, bookingDate: new Date(`${when}T00:00:00.000Z`) },
    });
    return { summary, movement };
  }

  const reasons = (m: { matchReasons: string | null }) =>
    JSON.parse(m.matchReasons ?? "{}") as { reasons?: string[]; warnings?: string[] };

  beforeAll(async () => {
    tempDir = mkdtempSync(path.join(tmpdir(), "situs-payer-name-test-"));
    const dbUrl = `file:${path.join(tempDir, "test.db")}`;
    execSync(`npx prisma db push --url="${dbUrl}"`, {
      cwd: process.cwd(),
      env: { ...process.env, DATABASE_URL: dbUrl },
      stdio: "pipe",
    });
    process.env.DATABASE_URL = dbUrl;
    process.env.PII_ENCRYPTION_KEY = "e".repeat(64);
    prisma = await loadClient();
    ({ importBankRows, rescoreWaitingMovements } = await import("./import"));
  }, 90_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    const { resetPrismaClientForTests } = await import("@/lib/services/database/database");
    resetPrismaClientForTests();
    if (tempDir && existsSync(tempDir)) rmSync(tempDir, { recursive: true, force: true });
  });

  it("names the payer from the text and suggests their contract, allocating nothing", async () => {
    const w = await world();

    const { movement } = await bcp(w.user.id, "TRF. P O RUBEN ALEXANDRE DO", 466);

    expect(movement.counterpartyName).toBe("RUBEN ALEXANDRE DO");
    expect(movement.status).toBe("needs_review");
    expect(movement.suggestedLeaseId).toBe(w.ruben.id);
    expect(reasons(movement).reasons).toEqual(["name_match", "amount_exact"]);
    expect(reasons(movement).warnings ?? []).not.toContain("ambiguous_candidates");
    expect(movement.receiptId).toBeNull();
    expect(await prisma.receipt.count({ where: { userId: w.user.id } })).toBe(0);
  });

  it("a payer nobody rents to, for a rent two tenants pay, is not 'more than one possible'", async () => {
    const w = await world();

    const { movement } = await bcp(w.user.id, "PAGAMENTO CARTAO DE CREDITO", 466);

    expect(movement.counterpartyName).toBeNull();
    expect(movement.suggestedLeaseId).toBeNull();
    expect(reasons(movement).warnings ?? []).not.toContain("ambiguous_candidates");
  });

  it("the same bank row seen again is still the same movement", async () => {
    const w = await world();
    await bcp(w.user.id, "TRF DE JOANA FILIPA DA COST", 466, "2026-12-04");

    const { summary } = await bcp(w.user.id, "TRF DE JOANA FILIPA DA COST", 466, "2026-12-04");

    expect(summary.duplicates).toBe(1);
    expect(summary.imported).toBe(0);
  });

  it("reads again the movements that waited before the payer could be read", async () => {
    const w = await world();
    const { movement: first } = await bcp(
      w.user.id,
      "TRF DE JOANA FILIPA DA COST",
      466,
      "2026-11-03",
    );
    // As the import stored it before: no payer, no suggestion, a tie reported as ambiguity.
    await prisma.bankTransaction.update({
      where: { id: first.id },
      data: {
        counterpartyName: null,
        suggestedLeaseId: null,
        matchConfidence: null,
        matchReasons: JSON.stringify({
          reasons: [],
          warnings: ["ambiguous_candidates"],
          rule: null,
        }),
      },
    });

    // The next sync re-reads it.
    await bcp(w.user.id, "TRF. P O RUBEN ALEXANDRE DO", 466, "2026-12-03");

    const after = await prisma.bankTransaction.findUniqueOrThrow({ where: { id: first.id } });
    expect(after.counterpartyName).toBe("JOANA FILIPA DA COST");
    expect(after.suggestedLeaseId).toBe(w.joana.id);
    expect(after.status).toBe("needs_review");
    expect(after.receiptId).toBeNull();
    expect(reasons(after).warnings ?? []).not.toContain("ambiguous_candidates");
    // Nothing left to change.
    expect(await rescoreWaitingMovements(w.user.id)).toBe(0);
  });

  it("leaves alone a movement the owner already dealt with", async () => {
    const w = await world();
    const { movement } = await bcp(w.user.id, "TRF DE JOANA FILIPA DA COST", 466, "2026-10-03");
    await prisma.bankTransaction.update({
      where: { id: movement.id },
      data: { status: "ignored", counterpartyName: null, suggestedLeaseId: null },
    });

    await rescoreWaitingMovements(w.user.id);

    const after = await prisma.bankTransaction.findUniqueOrThrow({ where: { id: movement.id } });
    expect(after.counterpartyName).toBeNull();
    expect(after.suggestedLeaseId).toBeNull();
  });
});
