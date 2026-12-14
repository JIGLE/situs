import { NextRequest } from "next/server";

import { handleOptions, requireOwnerAccess } from "@/lib/services/auth/auth-middleware";
import {
  createErrorResponse,
  createSuccessResponse,
  parseBody,
  withErrorHandler,
  readJson,
} from "@/lib/utils/error-handling";
import { withRateLimit } from "@/lib/utils/rate-limit";
import { bankTransactionActionSchema } from "@/lib/schemas/bank.schema";
import { applyTransactionAction } from "@/lib/services/bank/import";
import {
  linkMovementToExpense,
  unlinkMovementFromExpense,
} from "@/lib/services/expenses/bank-expenses";
import { ignoreAlways } from "@/lib/services/bank/ignored-payers";

export const runtime = "nodejs";

// PUT /api/bank/transactions/[id] — confirm | reassign | ignore | ignore_always | restore | link a
// movement, or link_expense | unlink_expense for money going out.
async function handlePut(
  request: NextRequest,
  context?: { params?: Record<string, string> | Promise<Record<string, string>> },
): Promise<Response> {
  const authResult = await requireOwnerAccess(request);
  if (authResult instanceof Response) return authResult;
  const { scopeUserId } = authResult;

  let id: string | undefined;
  if (context?.params) {
    const resolved = context.params instanceof Promise ? await context.params : context.params;
    id = resolved?.id;
  }
  if (!id) return createErrorResponse(new Error("Invalid request: missing id"), 400, request);

  const body = parseBody(await readJson(request), bankTransactionActionSchema);

  // The schema requires an expense for link_expense.
  if (body.action === "link_expense") {
    return createSuccessResponse(
      await linkMovementToExpense(scopeUserId, id, body.expenseId ?? ""),
    );
  }
  if (body.action === "ignore_always") {
    return createSuccessResponse(await ignoreAlways(scopeUserId, id));
  }
  if (body.action === "unlink_expense") {
    return createSuccessResponse(await unlinkMovementFromExpense(scopeUserId, id));
  }

  // The service refuses with typed errors (404, or 409 with a `reason`), which
  // `withErrorHandler` answers as themselves. Catching them here and answering 400 turned
  // every refusal into "Internal server error", and the inbox into "no connection".
  const result = await applyTransactionAction(scopeUserId, id, body.action, body.leaseId, {
    receiptId: body.receiptId,
    newPayment: body.newPayment,
    referenceMonth: body.referenceMonth,
  });
  return createSuccessResponse(result);
}

export const PUT = withErrorHandler(withRateLimit(handlePut));
export const OPTIONS = handleOptions;
