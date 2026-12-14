import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execSync } from "node:child_process";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

/**
 * What the matcher is told a contract's rent may be: the rent the months now owed come to (a
 * pending yearly update makes them owe the new one while the lease still names the old), and
 * whether the tenant is an entity, which withholds 25% IRS. The NIF is encrypted at rest, so it
 * is asked of a real SQLite file through the real client and its PII extension.
 */
describe("buildLeaseCandidates — real Prisma client + real SQLite file", () => {
  let tempDir: string;
  let prisma: Awaited<ReturnType<typeof loadClient>>;
  let buildLeaseCandidates: typeof import("./import").buildLeaseCandidates;
  let counter = 0;

  async function loadClient() {
    const { getPrismaClient, resetPrismaClientForTests } =
      await import("@/lib/services/database/database");
    resetPrismaClientForTests();
    return getPrismaClient();
  }

  async function tenancy(taxId: string | null, rent: number) {
    const stamp = `${Date.now()}-${counter++}`;
    const user = await prisma.user.create({ data: { email: `owed-${stamp}@example.com` } });
    const property = await prisma.property.create({
      data: {
        userId: user.id,
        name: `Apartamento ${stamp}`,
        address: `Rua ${stamp}, Lisboa`,
        type: "apartment",
        rent,
        status: "occupied",
      },
    });
    const tenant = await prisma.tenant.create({
      data: {
        userId: user.id,
        name: taxId ? "Singh e Sharma Lda" : "Ana Costa",
        taxId,
        rent,
        leaseStart: new Date("2026-01-01"),
        leaseEnd: new Date("2027-12-31"),
      },
    });
    const lease = await prisma.lease.create({
      data: {
        userId: user.id,
        propertyId: property.id,
        tenantId: tenant.id,
        startDate: new Date("2026-01-01"),
        endDate: new Date("2027-12-31"),
        monthlyRent: rent,
      },
    });
    const month = async (offsetDays: number, dueAmount: number, allocatedAmount = 0) => {
      const due = new Date(Date.now() + offsetDays * 86_400_000);
      await prisma.rentPeriod.create({
        data: {
          userId: user.id,
          leaseId: lease.id,
          tenantId: tenant.id,
          propertyId: property.id,
          // The reference month is a label here: only the due date and amounts are read.
          year: 2030 + counter++,
          month: 1,
          dueDate: due,
          dueAmount,
          allocatedAmount,
        },
      });
    };
    return { user, lease, month };
  }

  beforeAll(async () => {
    tempDir = mkdtempSync(path.join(tmpdir(), "situs-lease-candidates-test-"));
    const dbUrl = `file:${path.join(tempDir, "test.db")}`;
    execSync(`npx prisma db push --url="${dbUrl}"`, {
      cwd: process.cwd(),
      env: { ...process.env, DATABASE_URL: dbUrl },
      stdio: "pipe",
    });
    process.env.DATABASE_URL = dbUrl;
    process.env.PII_ENCRYPTION_KEY = "e".repeat(64);
    prisma = await loadClient();
    ({ buildLeaseCandidates } = await import("./import"));
  }, 90_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    const { resetPrismaClientForTests } = await import("@/lib/services/database/database");
    resetPrismaClientForTests();
    if (tempDir && existsSync(tempDir)) rmSync(tempDir, { recursive: true, force: true });
  });

  it("names the rent a pending yearly update makes the coming month owe", async () => {
    const t = await tenancy(null, 800);
    await t.month(-20, 800, 800); // paid: says nothing
    await t.month(10, 818.4); // the update's first month

    const [candidate] = await buildLeaseCandidates(t.user.id);

    expect(candidate.monthlyRent).toBe(800);
    expect(candidate.owedAmounts).toEqual([818.4]);
    expect(candidate.withholds).toBe(false);
  });

  it("leaves out months too far ahead, and months that owe the lease's own rent", async () => {
    const t = await tenancy(null, 800);
    await t.month(5, 800);
    await t.month(80, 818.4);

    const [candidate] = await buildLeaseCandidates(t.user.id);

    expect(candidate.owedAmounts).toEqual([]);
  });

  it("knows an entity tenant by its NIF, read through the PII extension", async () => {
    const company = await tenancy("500100144", 1000);
    const [candidate] = await buildLeaseCandidates(company.user.id);
    expect(candidate.withholds).toBe(true);

    const stored = await prisma.$queryRawUnsafe<{ taxId: string }[]>(
      `SELECT taxId FROM tenants WHERE userId = ?`,
      company.user.id,
    );
    expect(stored[0].taxId).not.toBe("500100144");
  });
});
