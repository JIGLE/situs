import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execSync } from "node:child_process";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

/**
 * A company tenant withholds 25% IRS and transfers 75% of the rent. Jose's rule (2026-12-14): the
 * month reads paid in full, and the quarter is recorded as IRS withheld, never chased. Asked of a
 * real SQLite file, since the NIF is encrypted at rest and the month's status is what is stored.
 */
describe("allocateReceipt: IRS an entity withheld — real Prisma client + real SQLite file", () => {
  let tempDir: string;
  let prisma: Awaited<ReturnType<typeof loadClient>>;
  let allocation: typeof import("./service");
  let counter = 0;

  async function loadClient() {
    const { getPrismaClient, resetPrismaClientForTests } =
      await import("@/lib/services/database/database");
    resetPrismaClientForTests();
    return getPrismaClient();
  }

  /** A tenancy at 800 € a month from August 2026, and a payment of `amount` made on 2 August. */
  async function paying(taxId: string | null, amount: number) {
    const stamp = `${Date.now()}-${counter++}`;
    const user = await prisma.user.create({ data: { email: `irs-${stamp}@example.com` } });
    const property = await prisma.property.create({
      data: {
        userId: user.id,
        name: `Loja ${stamp}`,
        address: `Rua ${stamp}, Lisboa`,
        type: "commercial",
        rent: 800,
        status: "occupied",
      },
    });
    const tenant = await prisma.tenant.create({
      data: {
        userId: user.id,
        name: "Singh e Sharma Lda",
        taxId,
        rent: 800,
        leaseStart: new Date("2026-08-01"),
        leaseEnd: new Date("2027-07-31"),
      },
    });
    const lease = await prisma.lease.create({
      data: {
        userId: user.id,
        propertyId: property.id,
        tenantId: tenant.id,
        startDate: new Date("2026-08-01"),
        endDate: new Date("2027-07-31"),
        monthlyRent: 800,
        status: "active",
      },
    });
    const receipt = await prisma.receipt.create({
      data: {
        userId: user.id,
        tenantId: tenant.id,
        propertyId: property.id,
        leaseId: lease.id,
        amount,
        date: new Date("2026-08-02"),
        type: "rent",
        status: "paid",
        source: "automation",
        lifecycle: "draft",
      },
    });
    await allocation.allocateReceipt(receipt.id);
    const august = await prisma.rentPeriod.findUniqueOrThrow({
      where: { leaseId_year_month: { leaseId: lease.id, year: 2026, month: 8 } },
    });
    const rows = await prisma.paymentAllocation.findMany({
      where: { receiptId: receipt.id, reversedAt: null },
      orderBy: { amount: "desc" },
      select: { amount: true, type: true, rentPeriodId: true },
    });
    return { receipt, august, rows };
  }

  beforeAll(async () => {
    tempDir = mkdtempSync(path.join(tmpdir(), "situs-withholding-test-"));
    const dbUrl = `file:${path.join(tempDir, "test.db")}`;
    execSync(`npx prisma db push --url="${dbUrl}"`, {
      cwd: process.cwd(),
      env: { ...process.env, DATABASE_URL: dbUrl },
      stdio: "pipe",
    });
    process.env.DATABASE_URL = dbUrl;
    process.env.PII_ENCRYPTION_KEY = "e".repeat(64);
    prisma = await loadClient();
    allocation = await import("./service");
  }, 90_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    const { resetPrismaClientForTests } = await import("@/lib/services/database/database");
    resetPrismaClientForTests();
    if (tempDir && existsSync(tempDir)) rmSync(tempDir, { recursive: true, force: true });
  });

  it("a company's 75% pays the month in full, the quarter as IRS withheld", async () => {
    const { august, rows } = await paying("500100144", 600);

    expect(august.allocatedAmount).toBe(800);
    expect(["paid", "paid_late"]).toContain(august.status);
    expect(rows.map(({ amount, type }) => ({ amount, type }))).toEqual([
      { amount: 600, type: "rent" },
      { amount: 200, type: "withholding" },
    ]);
    expect(rows.every((r) => r.rentPeriodId === august.id)).toBe(true);
  });

  it("a person's 75% is a part payment, as before", async () => {
    const { august, rows } = await paying("123456789", 600);

    expect(august.allocatedAmount).toBe(600);
    expect(rows.map((r) => r.type)).toEqual(["partial"]);
  });

  it("a company's full rent withholds nothing", async () => {
    const { august, rows } = await paying("500100144", 800);

    expect(august.allocatedAmount).toBe(800);
    expect(rows.map((r) => r.type)).toEqual(["rent"]);
  });

  it("reversing the payment takes the IRS withheld with it", async () => {
    const { receipt, august } = await paying("500100144", 600);

    await allocation.reverseAllocationsForReceipt(receipt.id, "voided");

    const after = await prisma.rentPeriod.findUniqueOrThrow({ where: { id: august.id } });
    expect(after.allocatedAmount).toBe(0);
  });
});
