"use client";

import * as React from "react";
import { useLocale, useTranslations } from "next-intl";
import { useCallback, useEffect, useState } from "react";

import { Button } from "@/components/ui/button";
import { useCsrf } from "@/lib/contexts/csrf-context";
import { useToast } from "@/lib/contexts/toast-context";
import { apiFetch } from "@/lib/utils/api-client";
import { useApiError } from "@/lib/utils/api-error";
import { formatDate } from "@/lib/utils/format-date";

/** One payer the owner ignores always, as `GET /api/bank/ignored-payers` lists it. */
export interface IgnoredPayer {
  id: string;
  label: string | null;
  timesApplied: number;
  createdAt: string;
}

interface Props {
  /** Bumped by the inbox after an "Ignorar sempre", so the list reads the new payer. */
  version: number;
}

/**
 * The payers the owner chose to ignore always, shown above the Ignorados filter, each with
 * "Deixar de ignorar". Nothing shows while there are none.
 */
export function IgnoredPayers({ version }: Props): React.ReactElement | null {
  const t = useTranslations("financial.bank");
  const locale = useLocale();
  const apiError = useApiError();
  const toast = useToast();
  const { token: csrfToken } = useCsrf();
  const [payers, setPayers] = useState<IgnoredPayer[]>([]);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const list = await apiFetch<IgnoredPayer[]>("/api/bank/ignored-payers");
      setPayers(Array.isArray(list) ? list : []);
      setError(null);
    } catch (err) {
      setError(apiError(err));
    }
  }, [apiError]);

  useEffect(() => {
    void load();
  }, [load, version]);

  const forget = async (payer: IgnoredPayer) => {
    setBusyId(payer.id);
    setError(null);
    try {
      await apiFetch(`/api/bank/ignored-payers/${payer.id}`, csrfToken, "DELETE");
      toast.success(t("ignoredPayers.forgotten"));
      await load();
    } catch (err) {
      setError(apiError(err));
    } finally {
      setBusyId(null);
    }
  };

  if (payers.length === 0 && !error) return null;

  return (
    <section
      aria-labelledby="ignored-payers-title"
      className="border-b border-[var(--color-border)] px-4 py-3"
    >
      <h3 id="ignored-payers-title" className="text-sm font-medium">
        {t("ignoredPayers.title")}
      </h3>
      <p className="mt-0.5 text-xs text-[var(--color-muted-foreground)]">
        {t("ignoredPayers.help")}
      </p>
      {error ? (
        <p role="alert" className="mt-2 text-xs text-[var(--semantic-danger-readable)]">
          {error}
        </p>
      ) : null}
      <ul className="mt-2 divide-y divide-[var(--color-border)]">
        {payers.map((payer) => (
          <li key={payer.id} className="flex flex-wrap items-center justify-between gap-2 py-1.5">
            <div className="min-w-0">
              <p className="truncate text-sm">{payer.label ?? t("ignoredPayers.noLabel")}</p>
              <p className="text-xs text-[var(--color-muted-foreground)]">
                {formatDate(payer.createdAt, locale)} ·{" "}
                {t("ignoredPayers.applied", { count: payer.timesApplied })}
              </p>
            </div>
            <Button
              variant="ghost"
              size="sm"
              className="h-7 px-2 text-xs"
              onClick={() => void forget(payer)}
              disabled={busyId === payer.id}
            >
              {t("ignoredPayers.forget")}
            </Button>
          </li>
        ))}
      </ul>
    </section>
  );
}
