import { NextRequest } from "next/server";

import { handleOptions, requireOwnerAccess } from "@/lib/services/auth/auth-middleware";
import { createSuccessResponse, withErrorHandler } from "@/lib/utils/error-handling";
import { withRateLimit } from "@/lib/utils/rate-limit";
import { ignoredPayers } from "@/lib/services/bank/ignored-payers";

export const runtime = "nodejs";

// GET /api/bank/ignored-payers — the payers the owner ignores always ("Ignorar sempre").
async function handleGet(request: NextRequest): Promise<Response> {
  const authResult = await requireOwnerAccess(request);
  if (authResult instanceof Response) return authResult;
  return createSuccessResponse(await ignoredPayers(authResult.scopeUserId));
}

export const GET = withErrorHandler(withRateLimit(handleGet));
export const OPTIONS = handleOptions;
