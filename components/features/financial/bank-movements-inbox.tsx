"use client";

import * as React from "react";
import { useLocale, useTranslations } from "next-intl";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Check, Link2, Plus, Receipt, RotateCcw, Unlink, X } from "lucide-react";

import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { RenderTable } from "@/components/ui/table";
import { useApp } from "@/lib/contexts/app-context";
import { useCsrf } from "@/lib/contexts/csrf-context";
import { useToast } from "@/lib/contexts/toast-context";
import { apiFetch } from "@/lib/utils/api-client";
import { useApiError } from "@/lib/utils/api-error";
import {
  INBOX_FILTERS,
  INBOX_FILTER_COUNT,
  INBOX_FILTER_QUERY,
  formatMovementAmount,
  isInboxFilter,
  type BankInboxSummary,
  type InboxFilter,
} from "@/lib/utils/bank-inbox";
import { bankStatusKey, matchSignals, type MatchSignal } from "@/lib/utils/bank-labels";
import { formatDate } from "@/lib/utils/format-date";
import { cn } from "@/lib/utils/utils";
import { BankSyncStrip } from "./bank-sync-strip";
import { StatusMark } from "@/components/ui/status-mark";
import { movementStatus } from "@/lib/utils/status-tone";
import { expenseCategoryKey } from "@/lib/utils/expense-labels";
import { ExpenseDialog, useExpenseDialog, type BankPayment } from "./expense-dialog";
import { IgnoredPayers } from "./ignored-payers";

/**
 * Situs Bank Movements inbox: the owner's to-do list for money that arrived. It opens on the
 * movements waiting for a decision. Auto-matches already created a draft receipt through the
 * allocation waterfall; the rest wait here to be confirmed, assigned or ignored, and money going
 * out waits apart, since none of it can be rent. Confidence and fired signals are always shown
 * (explainability).
 */

interface InboxRow {
  id: string;
  amount: number;
  currency: string;
  bookingDate: string;
  valueDate: string | null;
  counterpartyName: string | null;
  reference: string | null;
  status: string;
  suggestedLeaseId: string | null;
  matchConfidence: number | null;
  matchReasons: string | null;
  duplicateOfId: string | null;
  receiptId: string | null;
  bankAccount: { label: string };
  suggestedLease: { tenantName: string; propertyName: string } | null;
  /** Payments the owner recorded by hand that this movement may be the same money as. */
  recordedPayments: { id: string; date: string; amount: number }[];
  /** The expense money going out paid, once linked. */
  expense: { id: string; date: string; category: string; propertyName: string } | null;
  /** For money going out that waits: the expenses it may have paid, surest first. */
  expenseSuggestions: {
    expenseId: string;
    confidence: number;
    reasons: string[];
    date: string;
    category: string;
    propertyId: string;
  }[];
  payee: BankPayment["payee"];
}

/** Picker values that are not a lease: they open the New tenancy sheet instead of assigning. */
const NEW_TENANCY = "new-tenancy";
const TENANT_PREFIX = "tenant:";

type InboxAction =
  | "confirm"
  | "reassign"
  | "ignore"
  | "ignore_always"
  | "restore"
  | "link"
  | "link_expense"
  | "unlink_expense";

/** What `PUT /api/bank/transactions/[id]` answers: `recordedPayments` is set when nothing was allocated. */
interface ActionResult {
  status: string;
  receiptId: string | null;
  recordedPayments?: InboxRow["recordedPayments"];
  /** The confirmation taught an account: the same amount as the rent from it is matched on its own. */
  remembered?: boolean;
  /** "Ignorar sempre": how many movements waiting from that payer it ignored, this one included. */
  ignored?: number;
}

/** Each filter's label, under `financial.bank`. */
const FILTER_LABEL_KEY = {
  review: "needsReview",
  outgoing: "outgoing",
  auto: "autoMatched",
  confirmed: "confirmed",
  ignored: "ignored",
  all: "allMovements",
} as const satisfies Record<InboxFilter, string>;

interface Props {
  /** The inbox's counts. The Finance page owns them, so its tab can show one too. */
  summary?: BankInboxSummary | null;
  /** Called after anything that changes the counts: an action, or a sync. */
  onChanged?: () => void;
}

export function BankMovementsInbox({ summary = null, onChanged }: Props): React.ReactElement {
  const apiError = useApiError();
  const t = useTranslations("financial.bank");
  const tForms = useTranslations("forms");
  const tCommon = useTranslations("common");
  const tCategories = useTranslations("financial.categories");
  const locale = useLocale();
  const toast = useToast();
  const { token: csrfToken } = useCsrf();
  const { state, refreshData } = useApp();
  const router = useRouter();
  const [rows, setRows] = useState<InboxRow[]>([]);
  const [filter, setFilter] = useState<InboxFilter>("review");
  // Bumped after an "Ignorar sempre", so the list of ignored payers reads it again.
  const [ignoredVersion, setIgnoredVersion] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [reassigningId, setReassigningId] = useState<string | null>(null);

  const leaseOptions = useMemo(
    () =>
      state.leases
        .filter((lease) => lease.status === "active")
        .map((lease) => {
          const tenant = state.tenants.find((t) => t.id === lease.tenantId);
          const property = state.properties.find((p) => p.id === lease.propertyId);
          return {
            id: lease.id,
            tenantName: tenant?.name ?? "—",
            label: `${tenant?.name ?? "—"} · ${property?.name ?? "—"}`,
          };
        }),
    [state.leases, state.tenants, state.properties],
  );

  // A payment is assigned to a lease, never to a bare tenant: the lease is what owes rent month by
  // month. A tenant added before there was a tenancy sheet (the property page's old "Add tenant",
  // or the tenant form with a property and a rent) has no lease at all, so the picker had nothing
  // to show for them and opened empty. They are listed now, and choosing one opens the New tenancy
  // sheet with that tenant (and their property) filled in; the movement waits here meanwhile.
  const tenantsWithoutLease = useMemo(
    () =>
      state.tenants
        .filter((tenant) => !state.leases.some((lease) => lease.tenantId === tenant.id))
        .map((tenant) => ({ id: tenant.id, name: tenant.name })),
    [state.leases, state.tenants],
  );

  const pickLease = (row: InboxRow, value: string) => {
    if (value === NEW_TENANCY) {
      router.push("/portfolio?tab=leases&action=create");
    } else if (value.startsWith(TENANT_PREFIX)) {
      const tenantId = value.slice(TENANT_PREFIX.length);
      router.push(`/portfolio?tab=leases&action=create&tenantId=${encodeURIComponent(tenantId)}`);
    } else {
      void act(row, "reassign", value);
    }
  };

  /** `quiet` keeps the current rows on screen while they refresh, after an action or a sync. */
  const load = useCallback(
    async (target: InboxFilter, quiet = false) => {
      if (!quiet) setLoading(true);
      setError(null);
      try {
        const data = await apiFetch<InboxRow[]>(
          `/api/bank/transactions${INBOX_FILTER_QUERY[target]}`,
        );
        setRows(
          Array.isArray(data)
            ? data.map((row) => ({
                ...row,
                recordedPayments: row.recordedPayments ?? [],
                expense: row.expense ?? null,
                expenseSuggestions: row.expenseSuggestions ?? [],
                payee: row.payee ?? null,
              }))
            : [],
        );
      } catch (err) {
        setError(apiError(err));
        if (!quiet) setRows([]);
      } finally {
        if (!quiet) setLoading(false);
      }
    },
    [apiError],
  );

  useEffect(() => {
    void load(filter);
  }, [filter, load]);

  // Registar como despesa: the expense form, filled from the movement. Its save links the two.
  const expenseDialog = useExpenseDialog(undefined, {
    onSaved: () => {
      void load(filter, true);
      onChanged?.();
    },
  });

  const categoryLabel = (raw: string) => {
    const key = expenseCategoryKey(raw);
    return key ? tCategories(key) : raw;
  };
  const propertyName = (id: string) =>
    state.properties.find((property) => property.id === id)?.name ?? "—";

  /** The tenant an action is about: the one of the lease the owner picked, else the suggested one. */
  function tenantOf(row: InboxRow, action: InboxAction, leaseId?: string): string {
    return action === "reassign"
      ? (leaseOptions.find((lease) => lease.id === leaseId)?.tenantName ?? "—")
      : (row.suggestedLease?.tenantName ?? "—");
  }

  /** What to tell the owner once an action has worked. */
  function doneMessage(
    row: InboxRow,
    action: InboxAction,
    leaseId?: string,
    remembered = false,
    ignored = 1,
  ): string {
    if (action === "ignore") return t("toast.ignored");
    if (action === "ignore_always") return t("toast.ignoredAlways", { count: ignored });
    if (action === "restore") return t("toast.restored");
    if (action === "link") return t(remembered ? "toast.linkedRemembered" : "toast.linked");
    if (action === "link_expense") return t("toast.expenseLinked");
    if (action === "unlink_expense") return t("toast.expenseUnlinked");
    const tenant = tenantOf(row, action, leaseId);
    return t(remembered ? "toast.confirmedRemembered" : "toast.confirmed", { tenant });
  }

  const act = async (
    row: InboxRow,
    action: InboxAction,
    leaseId?: string,
    extra: { receiptId?: string; newPayment?: boolean; expenseId?: string } = {},
  ) => {
    setBusyId(row.id);
    setError(null);
    try {
      const result = await apiFetch<ActionResult>(
        `/api/bank/transactions/${row.id}`,
        csrfToken,
        "PUT",
        { action, leaseId, ...extra },
      );
      setReassigningId(null);
      // Nothing was allocated: the lease has a payment recorded for this amount around this date, so
      // the movement waits and the row now asks which payment it is.
      const held = (result?.recordedPayments?.length ?? 0) > 0;
      if (held) toast.info(t("toast.heldForRecorded", { tenant: tenantOf(row, action, leaseId) }));
      else {
        toast.success(
          doneMessage(row, action, leaseId, result?.remembered === true, result?.ignored ?? 1),
        );
      }
      if (action === "ignore_always") setIgnoredVersion((v) => v + 1);
      // A confirmed movement is a new receipt and a paid month: the rest of the app reads those
      // from app state, which would otherwise show them only after a reload. A link makes none.
      // A link changes which expenses read as paid from the bank, which app state holds too.
      if (
        (action === "confirm" ||
          action === "reassign" ||
          action === "link_expense" ||
          action === "unlink_expense") &&
        !held
      ) {
        await refreshData();
      }
      await load(filter, true);
      onChanged?.();
    } catch (err) {
      setError(apiError(err));
    } finally {
      setBusyId(null);
    }
  };

  function describeSignal(signal: MatchSignal): string {
    switch (signal.key) {
      case "signals.rule":
        return t("signals.rule", signal.values);
      case "signals.referenceConflict":
        return t("signals.referenceConflict", signal.values);
      default:
        return t(signal.key);
    }
  }

  function statusLabel(status: string): string {
    const key = bankStatusKey(status);
    // A status no code writes any more shows its code, as the audit trail does, rather than
    // failing the whole list.
    return key ? t(key) : status;
  }

  function filterLabel(value: InboxFilter): string {
    const label = t(FILTER_LABEL_KEY[value]);
    return summary ? `${label} (${summary[INBOX_FILTER_COUNT[value]]})` : label;
  }

  /**
   * Match suggestion and row actions, shared by the table cell and the mobile card so the two
   * can never diverge. Both close over `reassigningId`/`busyId`, which is why they live here
   * rather than as module-level components.
   */
  const renderMatch = (row: InboxRow) => {
    // Money going out: the expense it paid, or the ones it may have.
    if (row.amount < 0 && (row.expense || row.expenseSuggestions.length > 0)) {
      return row.expense ? (
        <span className="block text-xs">
          {t("expense.linkedTo", {
            category: categoryLabel(row.expense.category),
            date: formatDate(row.expense.date, locale),
            property: row.expense.propertyName,
          })}
        </span>
      ) : (
        <>
          {row.expenseSuggestions.map((suggestion) => (
            <span key={suggestion.expenseId} className="block text-xs">
              {t("expense.maybe", {
                category: categoryLabel(suggestion.category),
                date: formatDate(suggestion.date, locale),
                property: propertyName(suggestion.propertyId),
              })}
              {suggestion.reasons.includes("known_payee") ? (
                <span className="text-[var(--color-muted-foreground)]">
                  {" "}
                  · {t("expense.knownPayee")}
                </span>
              ) : null}
            </span>
          ))}
        </>
      );
    }
    const signals = matchSignals(row.matchReasons).map(describeSignal).join(" · ");
    return (
      <>
        {row.suggestedLease ? (
          <span className="block text-xs">
            {row.suggestedLease.tenantName}
            <span className="text-[var(--color-muted-foreground)]">
              {" "}
              · {row.suggestedLease.propertyName}
            </span>
            {row.matchConfidence !== null ? (
              <span className="ml-1 tabular-nums">{Math.round(row.matchConfidence * 100)}%</span>
            ) : null}
          </span>
        ) : (
          <span className="text-xs text-[var(--color-muted-foreground)]">{t("noSuggestion")}</span>
        )}
        {signals ? (
          <span className="block text-xs text-[var(--color-muted-foreground)]">{signals}</span>
        ) : null}
        {row.recordedPayments.map((payment) => (
          <span key={payment.id} className="block text-xs text-[var(--semantic-warning-readable)]">
            {t("recordedPayment", {
              amount: formatMovementAmount(payment.amount, row.currency),
              date: formatDate(payment.date, locale),
            })}
          </span>
        ))}
      </>
    );
  };

  const renderStatus = (row: InboxRow) => (
    <StatusMark {...movementStatus(row.status)}>{statusLabel(row.status)}</StatusMark>
  );

  const renderAmount = (row: InboxRow) => (
    <span
      className={cn(
        // Amounts share the app's one number style (design study D3); mono is for references.
        "font-medium tabular-nums",
        row.amount < 0 && "text-[var(--semantic-danger-readable)]",
      )}
    >
      {formatMovementAmount(row.amount, row.currency)}
    </span>
  );

  const renderActions = (row: InboxRow) => {
    if (row.status === "ignored" && !row.receiptId) {
      return (
        <Button
          variant="ghost"
          size="sm"
          className="h-7 px-2 text-xs"
          onClick={() => void act(row, "restore")}
          disabled={busyId === row.id}
        >
          <RotateCcw className="mr-1 h-3 w-3" />
          {t("restore")}
        </Button>
      );
    }
    if (row.expense) {
      return (
        <Button
          variant="ghost"
          size="sm"
          className="h-7 px-2 text-xs text-[var(--color-muted-foreground)]"
          onClick={() => void act(row, "unlink_expense")}
          disabled={busyId === row.id}
        >
          <Unlink className="mr-1 h-3 w-3" />
          {t("expense.unlink")}
        </Button>
      );
    }
    const actionable = row.status === "needs_review" || row.status === "imported";
    if (!actionable) return null;
    if (row.amount < 0) {
      // Money going out is an expense or nothing: it is never rent.
      return (
        <div className="flex flex-wrap items-center gap-1">
          {row.expenseSuggestions.map((suggestion) => (
            <Button
              key={suggestion.expenseId}
              variant="ghost"
              size="sm"
              className="h-7 px-2 text-xs"
              onClick={() =>
                void act(row, "link_expense", undefined, { expenseId: suggestion.expenseId })
              }
              disabled={busyId === row.id}
            >
              <Link2 className="mr-1 h-3 w-3" />
              {row.expenseSuggestions.length === 1
                ? t("expense.isThis")
                : t("expense.isThisOn", { date: formatDate(suggestion.date, locale) })}
            </Button>
          ))}
          <Button
            variant="ghost"
            size="sm"
            className="h-7 px-2 text-xs"
            onClick={() =>
              expenseDialog.openFromBank({
                id: row.id,
                amount: row.amount,
                bookingDate: row.bookingDate,
                counterpartyName: row.counterpartyName,
                reference: row.reference,
                payee: row.payee,
              })
            }
            disabled={busyId === row.id}
          >
            <Receipt className="mr-1 h-3 w-3" />
            {t("expense.record")}
          </Button>
          <Button
            variant="ghost"
            size="sm"
            className="h-7 px-2 text-xs text-[var(--color-muted-foreground)]"
            onClick={() => void act(row, "ignore")}
            disabled={busyId === row.id}
          >
            {t("ignore")}
          </Button>
          <Button
            variant="ghost"
            size="sm"
            className="h-7 px-2 text-xs text-[var(--color-muted-foreground)]"
            onClick={() => void act(row, "ignore_always")}
            disabled={busyId === row.id}
            title={t("ignoreAlwaysHint")}
          >
            {t("ignoreAlways")}
          </Button>
        </div>
      );
    }
    if (reassigningId === row.id) {
      return (
        <div className="flex items-center gap-1">
          <Select onValueChange={(value) => pickLease(row, value)} disabled={busyId === row.id}>
            <SelectTrigger className="h-7 w-[190px] text-xs" aria-label={t("assignToLease")}>
              <SelectValue placeholder={t("assignToLease")} />
            </SelectTrigger>
            <SelectContent>
              {leaseOptions.length === 0 ? (
                <SelectGroup>
                  <SelectLabel className="max-w-[260px] pl-2 font-normal text-[var(--color-muted-foreground)]">
                    {t("noActiveLeases")}
                  </SelectLabel>
                </SelectGroup>
              ) : (
                leaseOptions.map((lease) => (
                  <SelectItem key={lease.id} value={lease.id}>
                    {lease.label}
                  </SelectItem>
                ))
              )}
              {tenantsWithoutLease.length > 0 ? (
                <>
                  <SelectSeparator />
                  <SelectGroup>
                    <SelectLabel className="pl-2 text-xs text-[var(--color-muted-foreground)]">
                      {t("tenantsWithoutLease")}
                    </SelectLabel>
                    {tenantsWithoutLease.map((tenant) => (
                      <SelectItem
                        key={tenant.id}
                        value={`${TENANT_PREFIX}${tenant.id}`}
                        description={t("createTheirLease")}
                      >
                        {tenant.name}
                      </SelectItem>
                    ))}
                  </SelectGroup>
                </>
              ) : null}
              <SelectSeparator />
              <SelectItem value={NEW_TENANCY}>{t("newTenancy")}</SelectItem>
            </SelectContent>
          </Select>
          <Button
            variant="ghost"
            size="sm"
            className="h-7 w-7 p-0"
            onClick={() => setReassigningId(null)}
            aria-label={t("cancelReassign")}
          >
            <X className="h-3.5 w-3.5" />
          </Button>
        </div>
      );
    }
    return (
      <div className="flex flex-wrap items-center gap-1">
        {row.recordedPayments.length > 0 && row.amount > 0 ? (
          <>
            {/* The lease has a payment recorded for this amount around this date: whether this is
                that payment is the owner's to say, so Confirm gives way to the two answers. */}
            {row.recordedPayments.map((payment) => (
              <Button
                key={payment.id}
                variant="ghost"
                size="sm"
                className="h-7 px-2 text-xs"
                onClick={() => void act(row, "link", undefined, { receiptId: payment.id })}
                disabled={busyId === row.id}
              >
                <Link2 className="mr-1 h-3 w-3" />
                {row.recordedPayments.length === 1
                  ? t("samePayment")
                  : t("samePaymentOn", { date: formatDate(payment.date, locale) })}
              </Button>
            ))}
            <Button
              variant="ghost"
              size="sm"
              className="h-7 px-2 text-xs"
              onClick={() => void act(row, "confirm", undefined, { newPayment: true })}
              disabled={busyId === row.id}
            >
              <Plus className="mr-1 h-3 w-3" />
              {t("newPayment")}
            </Button>
          </>
        ) : row.suggestedLeaseId && row.amount > 0 ? (
          <Button
            variant="ghost"
            size="sm"
            className="h-7 px-2 text-xs"
            onClick={() => void act(row, "confirm")}
            disabled={busyId === row.id}
          >
            <Check className="mr-1 h-3 w-3" />
            {t("confirm")}
          </Button>
        ) : null}
        {row.amount > 0 ? (
          <Button
            variant="ghost"
            size="sm"
            className="h-7 px-2 text-xs"
            onClick={() => setReassigningId(row.id)}
            disabled={busyId === row.id}
          >
            {t("assign")}
          </Button>
        ) : null}
        <Button
          variant="ghost"
          size="sm"
          className="h-7 px-2 text-xs text-[var(--color-muted-foreground)]"
          onClick={() => void act(row, "ignore")}
          disabled={busyId === row.id}
        >
          {t("ignore")}
        </Button>
        <Button
          variant="ghost"
          size="sm"
          className="h-7 px-2 text-xs text-[var(--color-muted-foreground)]"
          onClick={() => void act(row, "ignore_always")}
          disabled={busyId === row.id}
          title={t("ignoreAlwaysHint")}
        >
          {t("ignoreAlways")}
        </Button>
      </div>
    );
  };

  const emptyMessage =
    filter === "all" ? t("empty") : filter === "review" ? t("emptyReview") : t("emptyFiltered");

  return (
    <div className="border border-[var(--color-border)] bg-[var(--color-surface)]">
      <ExpenseDialog dialog={expenseDialog} />
      <BankSyncStrip
        onSynced={() => {
          void load(filter, true);
          onChanged?.();
        }}
      />

      {/* No heading: the tab label is this view's heading. */}
      <div className="flex flex-wrap items-center gap-3 border-b border-[var(--color-border)] px-4 py-3">
        <Select value={filter} onValueChange={(value) => isInboxFilter(value) && setFilter(value)}>
          <SelectTrigger className="h-8 w-[220px] text-xs" aria-label={t("filterStatus")}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {INBOX_FILTERS.map((value) => (
              <SelectItem key={value} value={value}>
                {filterLabel(value)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      {filter === "ignored" ? <IgnoredPayers version={ignoredVersion} /> : null}

      {error ? (
        <p
          role="alert"
          className="border-b border-[var(--color-border)] px-4 py-2 text-sm text-[var(--semantic-danger-readable)]"
        >
          {error}
        </p>
      ) : null}

      {loading ? (
        <p className="p-6 text-sm text-[var(--color-muted-foreground)]">{tCommon("loading")}</p>
      ) : rows.length === 0 ? (
        <p className="p-6 text-sm text-[var(--color-muted-foreground)]">{emptyMessage}</p>
      ) : (
        <RenderTable
          data={rows}
          rowKey={(row) => row.id}
          cardMode
          renderCard={(row) => (
            <div className="border border-[var(--color-border)] bg-[var(--color-card)] p-3">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <p className="truncate font-medium">{row.counterpartyName ?? "—"}</p>
                  <p className="text-xs text-[var(--color-muted-foreground)]">
                    {row.bankAccount.label} · {formatDate(row.bookingDate, locale)}
                  </p>
                </div>
                <span className="shrink-0">{renderAmount(row)}</span>
              </div>

              <div className="mt-2 flex flex-wrap items-center gap-2">
                {renderStatus(row)}
                {row.reference ? (
                  <span className="min-w-0 truncate text-xs text-[var(--color-muted-foreground)]">
                    {row.reference}
                  </span>
                ) : null}
              </div>

              <div className="mt-2">{renderMatch(row)}</div>
              <div className="mt-2">{renderActions(row)}</div>
            </div>
          )}
          columns={[
            {
              key: "booked",
              header: t("booked"),
              headerClassName: "whitespace-nowrap",
              cell: (row) => formatDate(row.bookingDate, locale),
              cellClassName: "whitespace-nowrap text-xs tabular-nums",
            },
            {
              key: "counterparty",
              header: t("counterparty"),
              cell: (row) => (
                <>
                  <span className="block max-w-[180px] truncate font-medium">
                    {row.counterpartyName ?? "—"}
                  </span>
                  <span className="block text-xs text-[var(--color-muted-foreground)]">
                    {row.bankAccount.label}
                  </span>
                </>
              ),
            },
            {
              key: "reference",
              header: t("reference"),
              cell: (row) => (
                <span className="block truncate text-xs text-[var(--color-muted-foreground)]">
                  {row.reference ?? "—"}
                </span>
              ),
              cellClassName: "max-w-[200px]",
            },
            {
              key: "amount",
              header: t("amount"),
              headerClassName: "text-right",
              cell: renderAmount,
              cellClassName: "text-right",
            },
            { key: "match", header: t("match"), cell: renderMatch },
            { key: "status", header: tForms("status"), cell: renderStatus },
            {
              key: "actions",
              header: <span className="sr-only">{t("actions")}</span>,
              cell: renderActions,
            },
          ]}
        />
      )}
    </div>
  );
}
