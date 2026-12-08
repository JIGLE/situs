/**
 * The link between a receipt and its archived PDF: a convention, not a foreign key. The archive's
 * `Document.description` is `${ARCHIVE_MARKER_PREFIX}${receiptId}`. Kept apart from the receipt
 * service so a read model can resolve it without loading the PDF writer.
 */

import { getPrismaClient } from "@/lib/services/database/database";

/** Exported for the recibo upload, which files the uploaded PDF as the archive. */
export const ARCHIVE_MARKER_PREFIX = "situs-receipt-archive:";

/**
 * Resolve a receipt's archived PDF, if one was ever written.
 *
 * The link is a convention, not a foreign key: `archiveReceiptPdf` writes
 * `${ARCHIVE_MARKER_PREFIX}${receipt.id}` into `Document.description`, and this reads it back.
 * Exported so the API layer resolves it through the same constant rather than rebuilding the
 * marker at a second call site — the marker is the only thing tying a receipt to its proof of
 * emission, and two spellings of it would be two chances to lose that.
 */
export async function findExistingArchive(
  userId: string,
  receiptId: string,
): Promise<string | null> {
  const prisma = getPrismaClient();
  const existing = await prisma.document.findFirst({
    where: { userId, type: "receipt", description: `${ARCHIVE_MARKER_PREFIX}${receiptId}` },
    // Newest first: a recibo uploaded from Finanças after a generated copy is the one that counts.
    orderBy: { createdAt: "desc" },
    select: { id: true },
  });
  return existing?.id ?? null;
}

/**
 * `findExistingArchive` for many receipts in one query: receipt id → its archive's document id,
 * the newest when there are several. A receipt with none is left out.
 */
export async function findExistingArchives(
  userId: string,
  receiptIds: string[],
): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  if (receiptIds.length === 0) return found;
  const prisma = getPrismaClient();
  const archives = await prisma.document.findMany({
    where: {
      userId,
      type: "receipt",
      description: { in: receiptIds.map((id) => `${ARCHIVE_MARKER_PREFIX}${id}`) },
    },
    orderBy: { createdAt: "desc" },
    select: { id: true, description: true },
  });
  for (const archive of archives) {
    const receiptId = archive.description?.slice(ARCHIVE_MARKER_PREFIX.length);
    if (receiptId && !found.has(receiptId)) found.set(receiptId, archive.id);
  }
  return found;
}
