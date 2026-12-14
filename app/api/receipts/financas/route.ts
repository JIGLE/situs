import { NextRequest } from "next/server";
import { z } from "zod";

import { handleOptions, requireOwnerAccess } from "@/lib/services/auth/auth-middleware";
import { createSuccessResponse, parseBody, withErrorHandler } from "@/lib/utils/error-handling";
import { withRateLimit } from "@/lib/utils/rate-limit";
import { parseRentReceipt } from "@/lib/services/financas-import/rent-receipt";
import { readUploadedPdf } from "@/lib/services/financas-import/read-upload";
import { registerReceipt, removeRecibo } from "@/lib/services/receipts/financas-receipts";

export const runtime = "nodejs";

const querySchema = z.object({
  leaseId: z.string().min(1).max(64),
  month: z.string().regex(/^\d{4}-(?:0[1-9]|1[0-2])$/),
  name: z.string().max(200),
  allowTermChange: z.enum(["0", "1"]),
  acceptAmountDifference: z.enum(["0", "1"]),
});

/**
 * POST /api/receipts/financas?leaseId=&month=YYYY-MM&name= — put an uploaded recibo de renda on
 * the ledger, for the contract and month the owner confirmed. The body is the PDF; it is read again
 * here rather than trusted from the screen, so the amount, dates and number are the recibo's own.
 * Answers what it did: `create` (the recibo paid the month), `attach` (a payment already there
 * took its number) or `duplicate` (already on file). `allowTermChange=1` is the owner's tick to move
 * the contract's dates to take a month outside them; without it such a month is a 409.
 * `acceptAmountDifference=1` is the tick that the payment already on the month is this recibo's
 * though the amounts differ (409 `recibo_amount_differs` without it). A month other than the one
 * the recibo states (`recibo_other_month`) and a contract none of whose tenants it names
 * (`recibo_other_tenant`) are refused outright.
 */
async function handlePost(request: NextRequest): Promise<Response> {
  const authResult = await requireOwnerAccess(request);
  if (authResult instanceof Response) return authResult;
  const { scopeUserId } = authResult;

  const params = new URL(request.url).searchParams;
  const query = parseBody(
    {
      leaseId: params.get("leaseId") ?? "",
      month: params.get("month") ?? "",
      name: params.get("name") ?? "",
      allowTermChange: params.get("allowTermChange") ?? "0",
      acceptAmountDifference: params.get("acceptAmountDifference") ?? "0",
    },
    querySchema,
  );

  const upload = await readUploadedPdf(request);
  if (upload instanceof Response) return upload;

  const [year, month] = query.month.split("-").map(Number);
  const result = await registerReceipt(scopeUserId, {
    leaseId: query.leaseId,
    month: { year, month },
    parsed: parseRentReceipt(upload.pdf.pages),
    pdf: upload.bytes,
    fileName: query.name,
    allowTermChange: query.allowTermChange === "1",
    acceptAmountDifference: query.acceptAmountDifference === "1",
  });
  return createSuccessResponse(result);
}

const removeSchema = z.object({ receiptId: z.string().min(1).max(64) });

/**
 * DELETE /api/receipts/financas?receiptId= — take an uploaded recibo back off the ledger
 * (`removeRecibo`): a payment it created goes with the money it put on the month, a payment that
 * was there before keeps its money and loses only the recibo's number, and the PDF goes.
 */
async function handleDelete(request: NextRequest): Promise<Response> {
  const authResult = await requireOwnerAccess(request);
  if (authResult instanceof Response) return authResult;
  const { scopeUserId } = authResult;

  const params = new URL(request.url).searchParams;
  const { receiptId } = parseBody({ receiptId: params.get("receiptId") ?? "" }, removeSchema);
  return createSuccessResponse(await removeRecibo(scopeUserId, receiptId));
}

export const POST = withErrorHandler(withRateLimit(handlePost));
export const DELETE = withErrorHandler(withRateLimit(handleDelete));
export const OPTIONS = handleOptions;
