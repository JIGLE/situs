"use client";

import { Eye } from "lucide-react";
import { useTranslations } from "next-intl";

import { Button } from "@/components/ui/button";
import { useToast } from "@/lib/contexts/toast-context";
import { apiFetch } from "@/lib/utils/api-client";

/** Where a stored PDF is shown in the browser rather than saved. */
export const reciboViewUrl = (documentId: string) =>
  `/api/documents/${documentId}/download?inline=1`;

/**
 * **Ver recibo** for a receipt whose recibo PDF is not known yet: it asks for the receipt's archive
 * and shows it in a new tab. The tab is opened on the tap itself, before the answer, since a
 * browser blocks a tab a page opens later.
 */
export function ReciboLink({ receiptId }: { receiptId: string }) {
  const t = useTranslations("financial.matrix");
  const toast = useToast();

  const open = async () => {
    const tab = window.open("", "_blank");
    try {
      const { documentId } = await apiFetch<{ documentId: string }>(
        `/api/receipts/${receiptId}/archive`,
      );
      if (tab) tab.location.href = reciboViewUrl(documentId);
      else window.location.href = reciboViewUrl(documentId);
    } catch {
      tab?.close();
      toast.error(t("reciboMissing"));
    }
  };

  return (
    <Button variant="ghost" size="sm" onClick={open}>
      <Eye className="mr-1.5 h-3.5 w-3.5" aria-hidden />
      {t("viewRecibo")}
    </Button>
  );
}
