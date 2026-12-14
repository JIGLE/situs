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
  let applyTransactionAction: typeof import("./import").applyTransactionAction;
  let names: typeof import("./payer-names");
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
    const sofia = await tenancy("Sofia Paula Valadas Ferreira", 653);
    return { user, ruben, joana, sofia };
  }

  /** A row as Enable Banking maps a BCP transfer: no name, no IBAN, only the text. */
  async function bcp(userId: string, reference: string, amount: number, when = "2026-12-03") {
    const summary = await importBankRows(
      userId,
      [{ bookingDate: when, amount, reference }],
      "manual_entry",
    );
    // The text is encrypted at rest: a movement is found by reading it, not by a query on it.
    const movement = (await prisma.bankTransaction.findMany({ where: { userId: userId } })).find(
      (t) => t.reference === reference && t.bookingDate.toISOString().startsWith(when),
    )!;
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
    ({ importBankRows, rescoreWaitingMovements, applyTransactionAction } =
      await import("./import"));
    names = await import("./payer-names");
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

  describe("a payer's name the owner confirmed", () => {
    /** The owner confirms a waiting movement as a lease's rent: the one thing that teaches a name. */
    async function confirm(userId: string, movementId: string, leaseId: string) {
      const result = await applyTransactionAction(userId, movementId, "confirm", leaseId);
      expect(result.status).toBe("matched_confirmed");
      return result;
    }

    it("is remembered on a confirmation, encrypted, and the next rent from it is marked on its own", async () => {
      const w = await world();
      const { movement } = await bcp(w.user.id, "TRF. P O RUBEN ALEXANDRE DO", 466, "2026-11-03");
      expect(movement.status, "the first payment from a name waits").toBe("needs_review");

      const confirmed = await confirm(w.user.id, movement.id, w.ruben.id);

      expect(confirmed.remembered).toBe(true);
      const listed = await names.payerNamesFor(w.user.id, w.ruben.tenantId);
      expect(listed.map((row) => row.name)).toEqual(["RUBEN ALEXANDRE DO"]);
      const raw = await prisma.$queryRawUnsafe<{ name: string; nameKey: string }[]>(
        "SELECT name, nameKey FROM payer_names WHERE tenantId = ?",
        w.ruben.tenantId,
      );
      expect(raw[0].name).not.toContain("RUBEN");
      expect(raw[0].nameKey).not.toContain("ruben");

      const { movement: next } = await bcp(
        w.user.id,
        "TRF. P O RUBEN ALEXANDRE DO",
        466,
        "2026-12-03",
      );

      expect(next.status).toBe("auto_matched");
      expect(next.suggestedLeaseId).toBe(w.ruben.id);
      expect(reasons(next).reasons).toEqual(["learned_name", "amount_exact"]);
      expect(next.receiptId).not.toBeNull();
    });

    it("any other amount from it waits, suggested", async () => {
      const w = await world();
      const { movement } = await bcp(w.user.id, "TRF DE RUBEN ALEXANDRE DO", 466, "2026-11-03");
      await confirm(w.user.id, movement.id, w.ruben.id);

      const { movement: next } = await bcp(
        w.user.id,
        "TRF DE RUBEN ALEXANDRE DO",
        300,
        "2026-12-03",
      );

      expect(next.status).toBe("needs_review");
      expect(next.suggestedLeaseId).toBe(w.ruben.id);
      expect(next.receiptId).toBeNull();
    });

    it("rent sent in two transfers: the second completes the month on its own", async () => {
      const w = await world();
      const name = "TRF. P O Sofia Paula Valadas Ferrei";
      const { movement: taught } = await bcp(w.user.id, name, 653, "2026-11-02");
      await confirm(w.user.id, taught.id, w.sofia.id);
      // December arrives in two parts. The first is not the rent, so the owner confirms it.
      const { movement: part } = await bcp(w.user.id, name, 582.7, "2026-12-07");
      expect(part.status).toBe("needs_review");
      await confirm(w.user.id, part.id, w.sofia.id);

      const { movement: rest } = await bcp(w.user.id, name, 70.3, "2026-12-08");

      expect(rest.status).toBe("auto_matched");
      expect(reasons(rest).reasons).toEqual(["learned_name", "amount_remainder"]);
    });

    it("forgotten, its payments wait again", async () => {
      const w = await world();
      const { movement } = await bcp(w.user.id, "TRF DE JOANA FILIPA DA COST", 466, "2026-11-03");
      await confirm(w.user.id, movement.id, w.joana.id);
      const [row] = await names.payerNamesFor(w.user.id, w.joana.tenantId);

      await names.forgetPayerName(w.user.id, w.joana.tenantId, row.id);

      const { movement: next } = await bcp(
        w.user.id,
        "TRF DE JOANA FILIPA DA COST",
        466,
        "2026-12-03",
      );
      expect(next.status).toBe("needs_review");
      expect(next.suggestedLeaseId).toBe(w.joana.id);
      expect(
        await prisma.auditLog.count({ where: { userId: w.user.id, action: "FORGET_PAYER_NAME" } }),
      ).toBe(1);
    });

    it("one name confirmed for two tenants at one rent is too close to call", async () => {
      const w = await world();
      const name = "TRF DE MOHAMMAD MAHABUB";
      // Both arrive before either is confirmed, so neither is matched on its own.
      const { movement: a } = await bcp(w.user.id, name, 466, "2026-10-03");
      const { movement: b } = await bcp(w.user.id, name, 466, "2026-11-03");
      await confirm(w.user.id, a.id, w.ruben.id);
      await confirm(w.user.id, b.id, w.joana.id);

      const { movement: next } = await bcp(w.user.id, name, 466, "2026-12-03");

      expect(next.status).toBe("needs_review");
      expect(reasons(next).warnings).toContain("ambiguous_candidates");
    });

    it("is not learned, nor trusted, where the bank sent an account", async () => {
      const w = await world();
      const reference = "TRF DE RUBEN ALEXANDRE DO";
      await importBankRows(
        w.user.id,
        [
          {
            bookingDate: "2026-11-03",
            amount: 466,
            reference,
            counterpartyIban: "PT50000201231234567890154",
          },
        ],
        "manual_entry",
      );
      // The text is encrypted at rest: a movement is found by reading it, not by a query on it.
      const movement = (
        await prisma.bankTransaction.findMany({ where: { userId: w.user.id } })
      ).find((t) => t.reference === reference)!;
      await confirm(w.user.id, movement.id, w.ruben.id);

      expect(await names.payerNamesFor(w.user.id, w.ruben.tenantId)).toEqual([]);
    });
  });
});
