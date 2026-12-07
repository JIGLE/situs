"use client";

import { useCallback, useEffect, useState } from "react";
import { useLocale, useTranslations } from "next-intl";

import { Button } from "@/components/ui/button";
import { useCsrf } from "@/lib/contexts/csrf-context";
import { useToast } from "@/lib/contexts/toast-context";
import { apiFetch } from "@/lib/utils/api-client";
import { useApiError } from "@/lib/utils/api-error";
import { formatDate } from "@/lib/utils/format-date";

interface PayerAccountRow {
  id: string;
  ibanLast4: string | null;
  holderName: string | null;
  createdAt: string;
}

interface PayerNameRow {
  id: string;
  name: string;
  createdAt: string;
}

/** One thing remembered, account or name, as the list draws it. */
interface RememberedRow {
  id: string;
  kind: "account" | "name";
  label: string;
  detail: string | null;
  createdAt: string;
}

interface Props {
  tenantId: string;
  tenantName: string;
}

/**
 * The accounts and the payers' names the owner confirmed pay this tenant's rent, and **Esquecer**
 * for each. A payment from one of them for what the month owes is matched to the tenant on its own,
 * so the owner can see what that rests on and take it back: the payments then wait for them again.
 * A bank that sends no account (Millennium BCP) only ever teaches names.
 *
 * Nothing is drawn while there is nothing remembered: there is nothing to manage.
 */
export function PayerAccountsPanel({ tenantId, tenantName }: Props) {
  const t = useTranslations("tenants.payerAccounts");
  const locale = useLocale();
  const apiError = useApiError();
  const toast = useToast();
  const { token: csrfToken } = useCsrf();
  const [rows, setRows] = useState<RememberedRow[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [forgetting, setForgetting] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const [accounts, names] = await Promise.all([
        apiFetch<PayerAccountRow[]>(`/api/tenants/${tenantId}/payer-accounts`),
        apiFetch<PayerNameRow[]>(`/api/tenants/${tenantId}/payer-names`),
      ]);
      setRows([
        ...accounts.map((account): RememberedRow => ({
          id: account.id,
          kind: "account",
          label: [
            account.holderName,
            account.ibanLast4 ? t("ending", { last4: account.ibanLast4 }) : t("account"),
          ]
            .filter(Boolean)
            .join(" · "),
          detail: null,
          createdAt: account.createdAt,
        })),
        ...names.map((row): RememberedRow => ({
          id: row.id,
          kind: "name",
          label: row.name,
          detail: t("nameLabel"),
          createdAt: row.createdAt,
        })),
      ]);
      setError(null);
    } catch (err) {
      setRows([]);
      setError(apiError(err));
    }
  }, [tenantId, apiError, t]);

  useEffect(() => {
    void load();
  }, [load]);

  async function forget(row: RememberedRow) {
    setForgetting(row.id);
    const path = row.kind === "account" ? "payer-accounts" : "payer-names";
    try {
      await apiFetch(`/api/tenants/${tenantId}/${path}/${row.id}`, csrfToken, "DELETE");
      toast.success(t("forgotten"));
      await load();
    } catch (err) {
      toast.error(apiError(err));
    } finally {
      setForgetting(null);
    }
  }

  if (error) {
    return (
      <p role="alert" className="mt-4 text-sm text-[var(--semantic-danger-readable)]">
        {error}
      </p>
    );
  }
  if (rows.length === 0) return null;

  return (
    <section className="mt-4 space-y-2">
      <h3 className="text-sm font-medium text-[var(--color-foreground)]">{t("title")}</h3>
      <p className="text-xs text-[var(--color-muted-foreground)]">
        {t("description", { tenant: tenantName })}
      </p>
      <ul className="divide-y divide-[var(--color-border)] border border-[var(--color-border)] bg-[var(--color-card)]">
        {rows.map((row) => {
          const since = t("since", { date: formatDate(row.createdAt, locale) });
          return (
            <li
              key={`${row.kind}-${row.id}`}
              className="flex items-center justify-between gap-3 px-3 py-2.5"
            >
              <div className="min-w-0">
                <p className="break-words text-sm font-medium text-[var(--color-foreground)]">
                  {row.label}
                </p>
                <p className="text-xs text-[var(--color-muted-foreground)]">
                  {row.detail ? `${row.detail} · ${since}` : since}
                </p>
              </div>
              <Button
                variant="outline"
                size="sm"
                className="shrink-0"
                disabled={forgetting === row.id}
                aria-label={t("forgetAccount", { account: row.label })}
                onClick={() => void forget(row)}
              >
                {t("forget")}
              </Button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
