import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { execSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// The lifecycle's own PDF writer (puppeteer, optional) is never reached: an uploaded recibo is the
// archive, found before any is generated.
vi.mock("@/lib/services/pdf-generator", () => ({
  pdfGenerator: {
    generateFromHTML: vi.fn(async () => {
      throw new Error("a generated PDF was not expected");
    }),
  },
}));

import type { ParsedRentReceipt } from "@/lib/services/financas-import/rent-receipt";

/**
 * Uploading a recibo de renda puts the month it names on the ledger, whatever else is open, takes
 * its number onto a payment already there instead of adding money, and does nothing twice. These
 * are questions about rows (periods, allocations, receipts, archives), so they are asked of a real
 * SQLite file.
 */
describe("recibos de renda uploaded — real Prisma client + real SQLite file", () => {
  let tempDir: string;
  let prisma: Awaited<ReturnType<typeof loadClient>>;
  let lib: typeof import("./financas-receipts");
  let allocation: typeof import("@/lib/services/allocation/service");
  let findExistingArchive: typeof import("./service").findExistingArchive;

  async function loadClient() {
    const { getPrismaClient, resetPrismaClientForTests } =
      await import("@/lib/services/database/database");
    resetPrismaClientForTests();
    return getPrismaClient();
  }

  const RENT = 750;
  const TENANT_NIF = "234567899";
  let counter = 0;
  const PDF = Buffer.from("%PDF-1.4 recibo");

  async function world(tag: string) {
    const stamp = `${tag}-${Date.now()}-${counter++}`;
    const user = await prisma.user.create({ data: { email: `recibo-${stamp}@example.com` } });
    const property = await prisma.property.create({
      data: {
        userId: user.id,
        name: `Rua ${stamp}`,
        address: `Rua ${stamp}, Lisboa`,
        type: "apartment",
        rent: RENT,
        status: "occupied",
        cadasterReference: "1234",
        fraction: "C",
      },
    });
    const tenant = await prisma.tenant.create({
      data: {
        userId: user.id,
        name: `Ana ${stamp}`,
        rent: RENT,
        taxId: TENANT_NIF,
        leaseStart: new Date("2026-01-01"),
        leaseEnd: new Date("2026-12-31"),
      },
    });
    const lease = await prisma.lease.create({
      data: {
        userId: user.id,
        propertyId: property.id,
        tenantId: tenant.id,
        startDate: new Date("2026-01-01"),
        endDate: new Date("2026-12-31"),
        monthlyRent: RENT,
      },
    });
    await allocation.generateRentPeriods(lease.id);
    return { user, property, tenant, lease };
  }

  const recibo = (
    month: string,
    overrides: Partial<ParsedRentReceipt> = {},
  ): ParsedRentReceipt => ({
    recognised: true,
    number: `n-${month}`,
    issuedOn: `${month}-05`,
    receivedOn: `${month}-04`,
    periodStart: `${month}-01`,
    periodEnd: `${month}-28`,
    rent: RENT,
    withheld: null,
    received: RENT,
    taxIds: ["123456789", TENANT_NIF],
    article: "1234",
    fraction: "C",
    ...overrides,
  });

  const monthRow = (leaseId: string, month: number) =>
    prisma.rentPeriod.findFirstOrThrow({ where: { leaseId, year: 2026, month } });

  beforeAll(async () => {
    tempDir = mkdtempSync(path.join(tmpdir(), "situs-recibo-test-"));
    const dbUrl = `file:${path.join(tempDir, "test.db")}`;
    execSync(`npx prisma db push --url="${dbUrl}"`, {
      cwd: process.cwd(),
      env: { ...process.env, DATABASE_URL: dbUrl },
      stdio: "pipe",
    });
    process.env.DATABASE_URL = dbUrl;
    process.env.PII_ENCRYPTION_KEY = "d".repeat(64);
    process.env.DOCUMENT_STORAGE_PATH = path.join(tempDir, "documents");
    prisma = await loadClient();
    lib = await import("./financas-receipts");
    allocation = await import("@/lib/services/allocation/service");
    ({ findExistingArchive } = await import("./service"));
  }, 90_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    const { resetPrismaClientForTests } = await import("@/lib/services/database/database");
    resetPrismaClientForTests();
    if (tempDir && existsSync(tempDir)) rmSync(tempDir, { recursive: true, force: true });
  });

  it("finds the contract by the tenant's NIF and proposes the month the recibo names", async () => {
    const w = await world("propose");

    const proposal = await lib.proposeReceipt(w.user.id, recibo("2026-03"));

    expect(proposal).toMatchObject({
      leaseId: w.lease.id,
      month: { year: 2026, month: 3 },
      outcome: "create",
      dueAmount: null,
    });
  });

  it("pays the month it names, not the oldest one open, and files the recibo as its archive", async () => {
    const w = await world("create");

    const result = await lib.registerReceipt(w.user.id, {
      leaseId: w.lease.id,
      month: { year: 2026, month: 3 },
      parsed: recibo("2026-03"),
      pdf: PDF,
      fileName: "recibo.pdf",
    });

    expect(result.outcome).toBe("create");
    expect((await monthRow(w.lease.id, 3)).allocatedAmount).toBe(RENT);
    expect((await monthRow(w.lease.id, 1)).allocatedAmount).toBe(0);
    const receipt = await prisma.receipt.findUniqueOrThrow({ where: { id: result.receiptIds[0] } });
    expect(receipt).toMatchObject({
      lifecycle: "emitted",
      status: "paid",
      financasNumber: "n-2026-03",
      referenceMonth: "2026-03",
    });
    expect(await findExistingArchive(w.user.id, receipt.id)).not.toBeNull();
  });

  it("does nothing the second time the same recibo is uploaded", async () => {
    const w = await world("duplicate");
    const input = {
      leaseId: w.lease.id,
      month: { year: 2026, month: 2 },
      parsed: recibo("2026-02"),
      pdf: PDF,
      fileName: "recibo.pdf",
    };
    await lib.registerReceipt(w.user.id, input);

    expect((await lib.registerReceipt(w.user.id, input)).outcome).toBe("duplicate");
    expect((await monthRow(w.lease.id, 2)).allocatedAmount).toBe(RENT);
    expect(await prisma.receipt.count({ where: { leaseId: w.lease.id } })).toBe(1);
  });

  it("gives a payment already on the month the recibo's number instead of adding money", async () => {
    const w = await world("attach");
    const fromBank = await prisma.receipt.create({
      data: {
        userId: w.user.id,
        tenantId: w.tenant.id,
        propertyId: w.property.id,
        leaseId: w.lease.id,
        amount: RENT,
        date: new Date("2026-01-03"),
        type: "rent",
        status: "paid",
        lifecycle: "draft",
        source: "automation",
      },
    });
    await allocation.allocateReceipt(fromBank.id);

    const proposal = await lib.proposeReceipt(w.user.id, recibo("2026-01"));
    expect(proposal.outcome).toBe("attach");

    const result = await lib.registerReceipt(w.user.id, {
      leaseId: w.lease.id,
      month: { year: 2026, month: 1 },
      parsed: recibo("2026-01"),
      pdf: PDF,
      fileName: "recibo.pdf",
    });

    expect(result).toEqual({ outcome: "attach", receiptIds: [fromBank.id] });
    expect((await monthRow(w.lease.id, 1)).allocatedAmount).toBe(RENT);
    expect(await prisma.receipt.findUniqueOrThrow({ where: { id: fromBank.id } })).toMatchObject({
      financasNumber: "n-2026-01",
      lifecycle: "emitted",
    });
  });

  it("brings back a month waived when tracking began", async () => {
    const w = await world("waived");
    const row = await monthRow(w.lease.id, 1);
    await prisma.rentPeriod.update({ where: { id: row.id }, data: { status: "waived" } });

    await lib.registerReceipt(w.user.id, {
      leaseId: w.lease.id,
      month: { year: 2026, month: 1 },
      parsed: recibo("2026-01"),
      pdf: PDF,
      fileName: "recibo.pdf",
    });

    const after = await monthRow(w.lease.id, 1);
    expect(after.allocatedAmount).toBe(RENT);
    expect(after.status).not.toBe("waived");
    expect((await monthRow(w.lease.id, 2)).allocatedAmount).toBe(0);
  });

  it("adds no money to a month already paid with no receipt to take the recibo", async () => {
    const w = await world("settled");
    const row = await monthRow(w.lease.id, 3);
    await prisma.rentPeriod.update({
      where: { id: row.id },
      data: { allocatedAmount: RENT, status: "paid" },
    });

    expect((await lib.proposeReceipt(w.user.id, recibo("2026-03"))).outcome).toBe("paid");
    const result = await lib.registerReceipt(w.user.id, {
      leaseId: w.lease.id,
      month: { year: 2026, month: 3 },
      parsed: recibo("2026-03"),
      pdf: PDF,
      fileName: "recibo.pdf",
    });

    expect(result).toEqual({ outcome: "paid", receiptIds: [] });
    expect((await monthRow(w.lease.id, 4)).allocatedAmount).toBe(0);
    expect(await prisma.receipt.count({ where: { leaseId: w.lease.id } })).toBe(0);
  });

  it("moves an active contract's start back to an older recibo's month only when the owner ticks it", async () => {
    const w = await world("before-start");

    const proposal = await lib.proposeReceipt(w.user.id, recibo("2025-10", { rent: 700 }));
    expect(proposal).toMatchObject({
      leaseId: w.lease.id,
      outcome: "extend",
      term: { startDate: "2025-10-01", endDate: null },
      leaseStart: "2026-01-01",
    });

    // Without the owner's tick, nothing about the contract changes.
    await expect(
      lib.registerReceipt(w.user.id, {
        leaseId: w.lease.id,
        month: { year: 2025, month: 10 },
        parsed: recibo("2025-10", { rent: 700, received: 700 }),
        pdf: PDF,
        fileName: "recibo.pdf",
      }),
    ).rejects.toMatchObject({ reason: "receipt_month_untracked" });
    const untouched = await prisma.lease.findUniqueOrThrow({ where: { id: w.lease.id } });
    expect(untouched.startDate.toISOString().slice(0, 10)).toBe("2026-01-01");
    expect(await prisma.receipt.count({ where: { leaseId: w.lease.id } })).toBe(0);

    const result = await lib.registerReceipt(w.user.id, {
      leaseId: w.lease.id,
      month: { year: 2025, month: 10 },
      parsed: recibo("2025-10", { rent: 700, received: 700 }),
      pdf: PDF,
      fileName: "recibo.pdf",
      allowTermChange: true,
    });

    expect(result.outcome).toBe("create");
    const lease = await prisma.lease.findUniqueOrThrow({ where: { id: w.lease.id } });
    expect(lease.startDate.toISOString().slice(0, 10)).toBe("2025-10-01");
    const months = await prisma.rentPeriod.findMany({
      where: { leaseId: w.lease.id, year: 2025 },
      orderBy: { month: "asc" },
    });
    expect(months.map((m) => [m.month, m.status, m.allocatedAmount])).toEqual([
      [10, "paid_late", 700],
      [11, "waived", 0],
      [12, "waived", 0],
    ]);
    // Received on the 4th, so paid late; and the recibo's rent is what that month owed, so it reads
    // as paid, not part-paid.
    expect(months[0].dueAmount).toBe(700);
    expect((await monthRow(w.lease.id, 1)).allocatedAmount).toBe(0);

    // A recibo for a month it waived on the way pays that month, at its own rent.
    await lib.registerReceipt(w.user.id, {
      leaseId: w.lease.id,
      month: { year: 2025, month: 11 },
      parsed: recibo("2025-11", { rent: 700, received: 700 }),
      pdf: PDF,
      fileName: "recibo.pdf",
    });
    const november = await prisma.rentPeriod.findFirstOrThrow({
      where: { leaseId: w.lease.id, year: 2025, month: 11 },
    });
    expect([november.status, november.allocatedAmount, november.dueAmount]).toEqual([
      "paid_late",
      700,
      700,
    ]);
    expect(await prisma.receipt.count({ where: { leaseId: w.lease.id } })).toBe(2);
  });

  it("carries a lapsed term forward a year at a time, with no tick: the contract renews on its own", async () => {
    const w = await world("after-end");

    expect((await lib.proposeReceipt(w.user.id, recibo("2027-02"))).term).toEqual({
      startDate: null,
      endDate: "2027-12-31",
    });
    await lib.registerReceipt(w.user.id, {
      leaseId: w.lease.id,
      month: { year: 2027, month: 2 },
      parsed: recibo("2027-02"),
      pdf: PDF,
      fileName: "recibo.pdf",
    });

    const lease = await prisma.lease.findUniqueOrThrow({ where: { id: w.lease.id } });
    expect(lease.endDate.toISOString().slice(0, 10)).toBe("2027-12-31");
    const february = await prisma.rentPeriod.findFirstOrThrow({
      where: { leaseId: w.lease.id, year: 2027, month: 2 },
    });
    expect([february.status, february.allocatedAmount]).toEqual(["paid_late", RENT]);
  });

  it("refuses a month a contract that is not active has no rent for", async () => {
    const w = await world("outside");
    await prisma.lease.update({ where: { id: w.lease.id }, data: { status: "terminated" } });

    expect(await lib.proposeReceipt(w.user.id, recibo("2025-12"))).toMatchObject({
      outcome: "no_month",
      inactive: true,
    });
    await expect(
      lib.registerReceipt(w.user.id, {
        leaseId: w.lease.id,
        month: { year: 2025, month: 12 },
        parsed: recibo("2025-12"),
        pdf: PDF,
        fileName: "recibo.pdf",
      }),
    ).rejects.toMatchObject({ reason: "receipt_month_untracked" });
  });

  it("refuses another owner's contract as one that does not exist", async () => {
    const w = await world("mine");
    const other = await world("theirs");

    await expect(
      lib.registerReceipt(other.user.id, {
        leaseId: w.lease.id,
        month: { year: 2026, month: 1 },
        parsed: recibo("2026-01"),
        pdf: PDF,
        fileName: "recibo.pdf",
      }),
    ).rejects.toThrow(/not found/i);
    expect(await lib.proposeReceipt(other.user.id, recibo("2026-01"))).toMatchObject({
      leaseId: other.lease.id,
    });
  });

  const upload = (w: Awaited<ReturnType<typeof world>>, month: number) =>
    lib.registerReceipt(w.user.id, {
      leaseId: w.lease.id,
      month: { year: 2026, month },
      parsed: recibo(`2026-${String(month).padStart(2, "0")}`),
      pdf: PDF,
      fileName: "recibo.pdf",
    });

  it("takes a payment back off the month when its PDF cannot be stored, so a retry starts clean", async () => {
    const w = await world("no-storage");
    const { documentService } = await import("@/lib/services/document-service");
    const create = vi
      .spyOn(documentService, "create")
      .mockRejectedValueOnce(
        Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" }),
      );

    await expect(upload(w, 12)).rejects.toThrow(/EACCES/);
    create.mockRestore();

    expect(await prisma.receipt.count({ where: { leaseId: w.lease.id } })).toBe(0);
    expect((await monthRow(w.lease.id, 12)).allocatedAmount).toBe(0);
    expect((await upload(w, 12)).outcome).toBe("create");
  });

  it("answers a storage folder it cannot write with a reason, and writes nothing", async () => {
    const w = await world("blocked-storage");
    // A file where the owner's folder should be: creating the folder fails, as a volume the
    // server cannot write does.
    const base = process.env.DOCUMENT_STORAGE_PATH as string;
    mkdirSync(base, { recursive: true });
    const blocked = path.join(base, w.user.id);
    writeFileSync(blocked, "");

    await expect(upload(w, 12)).rejects.toMatchObject({
      name: "ServiceUnavailableError",
      reason: "document_storage_unavailable",
    });
    expect(await prisma.receipt.count({ where: { leaseId: w.lease.id } })).toBe(0);
    expect((await monthRow(w.lease.id, 12)).allocatedAmount).toBe(0);

    rmSync(blocked);
    expect((await upload(w, 12)).outcome).toBe("create");
  });

  it("files the PDF of a recibo already on file without one when it is uploaded again", async () => {
    const w = await world("re-archive");
    const first = await upload(w, 5);
    const archive = await findExistingArchive(w.user.id, first.receiptIds[0]);
    await prisma.document.delete({ where: { id: archive! } });

    expect((await upload(w, 5)).outcome).toBe("duplicate");
    expect(await findExistingArchive(w.user.id, first.receiptIds[0])).not.toBeNull();
    expect(await prisma.receipt.count({ where: { leaseId: w.lease.id } })).toBe(1);
  });

  it("removes a recibo that paid the month: the payment and its PDF go, the month is owed again", async () => {
    const w = await world("remove-create");
    const { receiptIds } = await upload(w, 4);

    expect(await lib.removeRecibo(w.user.id, receiptIds[0])).toEqual({
      deleted: receiptIds,
      detached: [],
    });

    expect(await prisma.receipt.count({ where: { leaseId: w.lease.id } })).toBe(0);
    const april = await monthRow(w.lease.id, 4);
    expect(april.allocatedAmount).toBe(0);
    expect(april.status).not.toMatch(/paid/);
    expect(await findExistingArchive(w.user.id, receiptIds[0])).toBeNull();
    // And it can be uploaded again.
    expect((await upload(w, 4)).outcome).toBe("create");
  });

  it("removing a recibo keeps the payment that was there before it, and its stage", async () => {
    const w = await world("remove-attach");
    const fromBank = await prisma.receipt.create({
      data: {
        userId: w.user.id,
        tenantId: w.tenant.id,
        propertyId: w.property.id,
        leaseId: w.lease.id,
        amount: RENT,
        date: new Date("2026-01-03"),
        type: "rent",
        status: "paid",
        lifecycle: "draft",
        source: "automation",
      },
    });
    await allocation.allocateReceipt(fromBank.id);
    await upload(w, 1);

    expect(await lib.removeRecibo(w.user.id, fromBank.id)).toEqual({
      deleted: [],
      detached: [fromBank.id],
    });

    expect(await prisma.receipt.findUniqueOrThrow({ where: { id: fromBank.id } })).toMatchObject({
      financasNumber: null,
      lifecycle: "draft",
    });
    expect((await monthRow(w.lease.id, 1)).allocatedAmount).toBe(RENT);
    expect(await findExistingArchive(w.user.id, fromBank.id)).toBeNull();
  });

  it("waives again a month a removed recibo had brought back", async () => {
    const w = await world("remove-waived");
    const row = await monthRow(w.lease.id, 1);
    await prisma.rentPeriod.update({ where: { id: row.id }, data: { status: "waived" } });
    const { receiptIds } = await upload(w, 1);

    await lib.removeRecibo(w.user.id, receiptIds[0]);

    expect(await monthRow(w.lease.id, 1)).toMatchObject({ status: "waived", allocatedAmount: 0 });
  });

  it("removes an older recibo (made before receipts said where they came from) as one it created", async () => {
    const w = await world("remove-legacy");
    const { receiptIds } = await upload(w, 6);
    await prisma.receipt.update({ where: { id: receiptIds[0] }, data: { source: "manual" } });

    expect((await lib.removeRecibo(w.user.id, receiptIds[0])).deleted).toEqual(receiptIds);
    expect((await monthRow(w.lease.id, 6)).allocatedAmount).toBe(0);
  });

  it("refuses to remove another owner's recibo, or a receipt with none", async () => {
    const w = await world("remove-mine");
    const other = await world("remove-theirs");
    const { receiptIds } = await upload(w, 7);

    await expect(lib.removeRecibo(other.user.id, receiptIds[0])).rejects.toThrow(/not found/i);
    const plain = await prisma.receipt.create({
      data: {
        userId: w.user.id,
        tenantId: w.tenant.id,
        propertyId: w.property.id,
        leaseId: w.lease.id,
        amount: RENT,
        date: new Date("2026-08-03"),
        type: "rent",
        status: "paid",
      },
    });
    await expect(lib.removeRecibo(w.user.id, plain.id)).rejects.toMatchObject({
      reason: "receipt_no_recibo",
    });
  });

  /** A rent payment the bank brought in on `day`, allocated by the waterfall (oldest month first). */
  async function bankPayment(w: Awaited<ReturnType<typeof world>>, day: string, amount = RENT) {
    const receipt = await prisma.receipt.create({
      data: {
        userId: w.user.id,
        tenantId: w.tenant.id,
        propertyId: w.property.id,
        leaseId: w.lease.id,
        amount,
        date: new Date(`${day}T00:00:00.000Z`),
        type: "rent",
        status: "paid",
        lifecycle: "draft",
        source: "automation",
      },
    });
    const connection = await prisma.bankConnection.create({
      data: { userId: w.user.id, institutionName: "Banco Teste" },
    });
    const account = await prisma.bankAccount.create({
      data: { connectionId: connection.id, userId: w.user.id, label: "Conta" },
    });
    await prisma.bankTransaction.create({
      data: {
        userId: w.user.id,
        bankAccountId: account.id,
        fingerprint: `fp-${receipt.id}`,
        amount,
        bookingDate: new Date(`${day}T00:00:00.000Z`),
        status: "auto_matched",
        receiptId: receipt.id,
      },
    });
    await allocation.allocateReceipt(receipt.id);
    return receipt;
  }

  /** Every month before `upTo` paid by hand, so the waterfall's oldest open month is `upTo`. */
  async function payBefore(w: Awaited<ReturnType<typeof world>>, upTo: number) {
    for (let month = 1; month < upTo; month++) {
      const r = await prisma.receipt.create({
        data: {
          userId: w.user.id,
          tenantId: w.tenant.id,
          propertyId: w.property.id,
          leaseId: w.lease.id,
          amount: RENT,
          date: new Date(Date.UTC(2026, month - 1, 2)),
          type: "rent",
          status: "paid",
          referenceMonth: `2026-${String(month).padStart(2, "0")}`,
        },
      });
      await allocation.allocateReceipt(r.id);
    }
  }

  it("moves a bank payment the waterfall put on an older month to the month its recibo names", async () => {
    const w = await world("move");
    await payBefore(w, 10);
    // October is unpaid, so November's transfer filled October.
    const fromBank = await bankPayment(w, "2026-11-03");
    expect((await monthRow(w.lease.id, 10)).allocatedAmount).toBe(RENT);

    const proposal = await lib.proposeReceipt(w.user.id, recibo("2026-11"));
    expect(proposal.outcome).toBe("move");

    const result = await lib.registerReceipt(w.user.id, {
      leaseId: w.lease.id,
      month: { year: 2026, month: 11 },
      parsed: recibo("2026-11"),
      pdf: PDF,
      fileName: "recibo.pdf",
    });

    expect(result).toEqual({ outcome: "move", receiptIds: [fromBank.id], movedFrom: ["2026-10"] });
    // One payment, now on November; October owes again (delayed, never skipped).
    expect((await monthRow(w.lease.id, 11)).allocatedAmount).toBe(RENT);
    expect((await monthRow(w.lease.id, 10)).allocatedAmount).toBe(0);
    expect(await prisma.receipt.count({ where: { leaseId: w.lease.id, source: "financas" } })).toBe(
      0,
    );
    expect(await prisma.receipt.findUniqueOrThrow({ where: { id: fromBank.id } })).toMatchObject({
      financasNumber: "n-2026-11",
      lifecycle: "emitted",
      referenceMonth: "2026-11",
    });
    expect(await findExistingArchive(w.user.id, fromBank.id)).not.toBeNull();

    // Removing the recibo puts the payment back where it was.
    expect(await lib.removeRecibo(w.user.id, fromBank.id)).toEqual({
      deleted: [],
      detached: [fromBank.id],
    });
    expect((await monthRow(w.lease.id, 10)).allocatedAmount).toBe(RENT);
    expect((await monthRow(w.lease.id, 11)).allocatedAmount).toBe(0);
    expect(await prisma.receipt.findUniqueOrThrow({ where: { id: fromBank.id } })).toMatchObject({
      financasNumber: null,
      lifecycle: "draft",
    });
  });

  it("moves no payment of another amount, or booked far from the recibo's month", async () => {
    const w = await world("no-move");
    await payBefore(w, 6);
    await bankPayment(w, "2026-06-03", RENT - 50);
    await bankPayment(w, "2026-06-04", 50);
    // A transfer booked in March paid nothing of November.
    const far = await world("no-move-far");
    await bankPayment(far, "2026-03-02");

    expect((await lib.proposeReceipt(w.user.id, recibo("2026-07"))).outcome).toBe("create");
    expect((await lib.proposeReceipt(far.user.id, recibo("2026-11"))).outcome).toBe("create");
  });

  it("overwrites a recibo uploaded again with another amount or date, and changes nothing when it is the same", async () => {
    const w = await world("update");
    await payBefore(w, 4);
    const first = await upload(w, 4);
    const [receiptId] = first.receiptIds;
    const oldArchive = await findExistingArchive(w.user.id, receiptId);

    const same = await lib.registerReceipt(w.user.id, {
      leaseId: w.lease.id,
      month: { year: 2026, month: 4 },
      parsed: recibo("2026-04"),
      pdf: PDF,
      fileName: "recibo.pdf",
    });
    expect(same.outcome).toBe("duplicate");
    expect(await findExistingArchive(w.user.id, receiptId)).toBe(oldArchive);

    const corrected = recibo("2026-04", { rent: 700, received: 700, receivedOn: "2026-04-08" });
    expect((await lib.proposeReceipt(w.user.id, corrected)).outcome).toBe("update");
    const updated = await lib.registerReceipt(w.user.id, {
      leaseId: w.lease.id,
      month: { year: 2026, month: 4 },
      parsed: corrected,
      pdf: Buffer.from("%PDF-1.4 recibo corrigido"),
      fileName: "recibo.pdf",
    });

    expect(updated).toEqual({ outcome: "update", receiptIds: [receiptId] });
    expect(await prisma.receipt.count({ where: { leaseId: w.lease.id, source: "financas" } })).toBe(
      1,
    );
    const receipt = await prisma.receipt.findUniqueOrThrow({ where: { id: receiptId } });
    expect(receipt.amount).toBe(700);
    expect(receipt.date.toISOString().slice(0, 10)).toBe("2026-04-08");
    expect((await monthRow(w.lease.id, 4)).allocatedAmount).toBe(700);
    const newArchive = await findExistingArchive(w.user.id, receiptId);
    expect(newArchive).not.toBe(oldArchive);
    expect(
      await prisma.document.count({
        where: { userId: w.user.id, description: { endsWith: receiptId } },
      }),
    ).toBe(1);
  });

  describe("guards against a recibo on the wrong payment", () => {
    const register = (
      w: Awaited<ReturnType<typeof world>>,
      month: number,
      parsed: ParsedRentReceipt,
      extra: { acceptAmountDifference?: boolean } = {},
    ) =>
      lib.registerReceipt(w.user.id, {
        leaseId: w.lease.id,
        month: { year: 2026, month },
        parsed,
        pdf: PDF,
        fileName: "recibo.pdf",
        ...extra,
      });

    it("refuses a month other than the one the recibo states", async () => {
      const w = await world("guard-month");
      await expect(register(w, 4, recibo("2026-03"))).rejects.toMatchObject({
        reason: "recibo_other_month",
      });
      expect(await prisma.receipt.count({ where: { leaseId: w.lease.id } })).toBe(0);
    });

    it("refuses a contract none of whose tenants the recibo names", async () => {
      const w = await world("guard-tenant");
      await expect(
        register(w, 3, recibo("2026-03", { taxIds: ["123456789", "999999990"] })),
      ).rejects.toMatchObject({ reason: "recibo_other_tenant" });
      expect(await prisma.receipt.count({ where: { leaseId: w.lease.id } })).toBe(0);
    });

    it("attaches to a payment of another amount only on the owner's tick", async () => {
      const w = await world("guard-amount");
      await payBefore(w, 3);
      const fromBank = await bankPayment(w, "2026-03-03", RENT - 100);

      const proposal = await lib.proposeReceipt(w.user.id, recibo("2026-03"));
      expect(proposal).toMatchObject({ outcome: "attach", paidAmount: RENT - 100, paidOn: null });

      await expect(register(w, 3, recibo("2026-03"))).rejects.toMatchObject({
        reason: "recibo_amount_differs",
      });
      expect(
        (await prisma.receipt.findUniqueOrThrow({ where: { id: fromBank.id } })).financasNumber,
      ).toBeNull();

      expect(
        await register(w, 3, recibo("2026-03"), { acceptAmountDifference: true }),
      ).toMatchObject({ outcome: "attach", receiptIds: [fromBank.id] });
    });

    it("takes what was received after withholding as the recibo's amount", async () => {
      const w = await world("guard-withheld");
      await payBefore(w, 3);
      await bankPayment(w, "2026-03-03", 562.5);

      const proposal = await lib.proposeReceipt(
        w.user.id,
        recibo("2026-03", { withheld: 187.5, received: 562.5 }),
      );
      expect(proposal).toMatchObject({ outcome: "attach", paidAmount: null });
    });

    it("asks too when the payment on the month is far from the day the recibo says it was received", async () => {
      const w = await world("guard-day");
      await payBefore(w, 3);
      await bankPayment(w, "2026-03-25");

      const proposal = await lib.proposeReceipt(w.user.id, recibo("2026-03"));
      expect(proposal).toMatchObject({
        outcome: "attach",
        paidAmount: null,
        paidOn: ["2026-03-25"],
      });
      await expect(register(w, 3, recibo("2026-03"))).rejects.toMatchObject({
        reason: "recibo_amount_differs",
      });
    });

    it("moves the bank payment made on the day the recibo names, not just the nearest to the month", async () => {
      const w = await world("guard-move-day");
      await payBefore(w, 10);
      // Two transfers of the rent: one fills October, one November.
      const early = await bankPayment(w, "2026-11-02");
      await bankPayment(w, "2026-12-03");

      // December's recibo says its rent was received early, on 2 November.
      const result = await register(w, 12, recibo("2026-12", { receivedOn: "2026-11-02" }));
      expect(result).toMatchObject({ outcome: "move", receiptIds: [early.id] });
    });
  });
});
