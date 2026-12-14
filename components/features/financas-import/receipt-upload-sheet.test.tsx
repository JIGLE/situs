import { beforeEach, describe, expect, it, vi } from "vitest";
import userEvent from "@testing-library/user-event";

import { renderWithProviders, screen, waitFor } from "@/tests/helpers/render-with-providers";
import type { ParsedRentReceipt } from "@/lib/services/financas-import/rent-receipt";
import { ReceiptUploadSheet } from "./receipt-upload-sheet";

/**
 * A recibo put on the wrong payment would read as settled. The sheet keeps a recibo to the month
 * it states and attaches it to a payment that does not look like its own only once the owner ticks
 * that it is. (A contract whose tenant it does not name is refused by the server, tested there.)
 */

const { docs } = vi.hoisted(() => ({
  docs: { readRentReceipt: vi.fn(), registerRentReceipt: vi.fn() },
}));

vi.mock("./read-document", () => docs);
vi.mock("@/lib/contexts/app-context", () => ({
  useApp: () => ({
    state: {
      leases: [
        { id: "lease-ana", tenantId: "t-ana", propertyId: "p-1", status: "active" },
        { id: "lease-rui", tenantId: "t-rui", propertyId: "p-2", status: "active" },
      ],
      tenants: [
        { id: "t-ana", name: "Ana Costa" },
        { id: "t-rui", name: "Rui Lopes" },
      ],
      properties: [
        { id: "p-1", name: "Rua Augusta 12" },
        { id: "p-2", name: "Rua do Ouro 3" },
      ],
    },
  }),
}));
vi.mock("@/lib/contexts/toast-context", () => ({
  useToast: () => ({ success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() }),
}));

const RECIBO: ParsedRentReceipt = {
  recognised: true,
  number: "77",
  issuedOn: "2026-03-05",
  receivedOn: "2026-03-04",
  periodStart: "2026-03-01",
  periodEnd: "2026-03-31",
  rent: 800,
  withheld: null,
  received: 800,
  taxIds: ["123456789", "234567899"],
  article: null,
  fraction: null,
};

const proposal = (fields: Record<string, unknown> = {}) => ({
  leaseId: "lease-ana",
  candidates: [
    {
      leaseId: "lease-ana",
      tenantName: "Ana Costa",
      propertyName: "Rua Augusta 12",
      monthlyRent: 800,
    },
  ],
  month: { year: 2026, month: 3 },
  outcome: "attach",
  dueAmount: null,
  paidAmount: null,
  paidOn: null,
  term: null,
  inactive: false,
  leaseStart: "2026-01-01",
  leaseEnd: "2026-12-31",
  ...fields,
});

async function upload(fields: Record<string, unknown> = {}) {
  docs.readRentReceipt.mockResolvedValue({ receipt: RECIBO, proposal: proposal(fields) });
  const user = userEvent.setup();
  renderWithProviders(<ReceiptUploadSheet open onOpenChange={() => {}} onRegistered={() => {}} />, {
    initialLocale: "pt",
  });
  const input = document.getElementById("financas-recibos") as HTMLInputElement;
  await user.upload(input, new File(["%PDF"], "recibo.pdf", { type: "application/pdf" }));
  await screen.findByText(/n\.º 77/);
  return user;
}

describe("ReceiptUploadSheet: a recibo on the right payment", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    docs.registerRentReceipt.mockResolvedValue({ outcome: "attach", receiptIds: ["r-1"] });
  });

  it("keeps the recibo to the month it states", async () => {
    await upload();
    expect(screen.getByLabelText("Mês")).toBeDisabled();
  });

  it("attaches to a payment of another amount only after the owner ticks that it is this recibo's", async () => {
    const user = await upload({ paidAmount: 650 });

    expect(screen.getByText(/já registado neste mês é de 650,00/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Registar/ })).toBeDisabled();

    await user.click(screen.getByRole("checkbox", { name: /Confirmo que este recibo/ }));
    await user.click(screen.getByRole("button", { name: /Registar/ }));

    await waitFor(() =>
      expect(docs.registerRentReceipt).toHaveBeenCalledWith(
        expect.any(File),
        "lease-ana",
        "2026-03",
        false,
        true,
      ),
    );
  });

  it("asks the same when the payment was made far from the day the recibo names", async () => {
    await upload({ paidOn: ["2026-03-25"] });
    expect(screen.getByText(/foi a 25\/03\/2026/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Registar/ })).toBeDisabled();
  });

  it("asks nothing when the payment on the month is the recibo's", async () => {
    const user = await upload();
    expect(screen.queryByRole("checkbox", { name: /Confirmo que este recibo/ })).toBeNull();
    await user.click(screen.getByRole("button", { name: /Registar/ }));
    await waitFor(() =>
      expect(docs.registerRentReceipt).toHaveBeenCalledWith(
        expect.any(File),
        "lease-ana",
        "2026-03",
        false,
        false,
      ),
    );
  });
});
