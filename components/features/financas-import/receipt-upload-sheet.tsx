"use client";

import { useEffect, useMemo, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { CheckCircle2, FileUp, FolderOpen } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { useApp } from "@/lib/contexts/app-context";
import { useToast } from "@/lib/contexts/toast-context";
import type { ParsedRentReceipt } from "@/lib/services/financas-import/rent-receipt";
import type { ReceiptUploadOutcome, TermChange } from "@/lib/services/receipts/financas-receipts";
import { useApiError } from "@/lib/utils/api-error";
import { MAX_CONTRACT_BYTES } from "@/lib/utils/contract-file";
import { formatEuro } from "@/lib/utils/currency";
import { formatDate, formatMonthYear } from "@/lib/utils/format-date";
import { droppedFiles, onlyPdfs } from "./dropped-files";
import { failureStatus, readRentReceipt, registerRentReceipt } from "./read-document";

type Failure = "notPdf" | "tooLarge" | "noText" | "notReceipt" | "failed";

interface Row {
  key: string;
  file: File;
  receipt: ParsedRentReceipt;
  leaseId: string;
  /** "YYYY-MM". */
  month: string;
  /** What the server said uploading it would do, for the contract and month it proposed. */
  proposed: {
    leaseId: string;
    month: string;
    outcome: ReceiptUploadOutcome;
    term: TermChange | null;
    inactive: boolean;
    leaseStart: string | null;
    leaseEnd: string | null;
    /** `attach`: what the payment on the month adds up to, when not the recibo's amount. */
    paidAmount: number | null;
    /** `attach`: the days that payment was made, when none is near the recibo's own day. */
    paidOn: string[] | null;
  } | null;
  /** The owner ticked moving the contract's dates to take this recibo's month. */
  allowTermChange: boolean;
  /** The owner ticked that the payment on the month is this recibo's, though they differ. */
  acceptDifference: boolean;
  /** The contracts whose tenant the recibo names, when it names any known one. */
  candidateIds: string[];
  /** The month's rent, when it differs from the recibo's. */
  dueAmount: number | null;
  /** Several contracts may be the one: the owner is asked to check. */
  ambiguous: boolean;
  done?: ReceiptUploadOutcome;
  error?: string;
}

/** What opening the sheet from a month in the matrix fills in when the recibo does not say. */
export interface ReceiptUploadPreset {
  leaseId: string;
  year: number;
  month: number;
}

export interface ReceiptUploadSheetProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  preset?: ReceiptUploadPreset;
  /** Called once recibos are on the ledger, so the matrix reads it again. */
  onRegistered: () => void;
}

/** One file, as the list knows it: picking it again, or in its folder, does not list it twice. */
const fileKey = (file: File) => `${file.name}:${file.size}:${file.lastModified}`;

const monthValue = (year: number, month: number) => `${year}-${String(month).padStart(2, "0")}`;

/**
 * **Carregar recibos**: recibos de renda downloaded from the Portal das Finanças, one or many. Each
 * is read for the tenant's NIF, the month and the amount, matched to its contract, and listed with
 * what registering it will do: mark the month paid, add the recibo to a payment already there, or
 * nothing because it is already on file. The owner can change the contract or the month before
 * registering; the server reads each PDF again for its figures.
 */
export function ReceiptUploadSheet({
  open,
  onOpenChange,
  preset,
  onRegistered,
}: ReceiptUploadSheetProps) {
  const t = useTranslations("financasImport.receipts");
  const tFailure = useTranslations("financasImport.failure");
  const tActions = useTranslations("actions");
  const locale = useLocale();
  const apiError = useApiError();
  const { success } = useToast();
  const { state } = useApp();

  const [rows, setRows] = useState<Row[]>([]);
  const [failures, setFailures] = useState<{ file: string; reason: Failure }[]>([]);
  const [reading, setReading] = useState(false);
  const [saving, setSaving] = useState(false);
  /** Files from a folder or a drop that were not PDFs, left out. */
  const [skipped, setSkipped] = useState(0);
  /** How far a batch has gone, read or registered. */
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  /** Seconds the batch is paused for the server's request limit. */
  const [pausedFor, setPausedFor] = useState<number | null>(null);
  const [dragging, setDragging] = useState(false);
  // Picking a folder and dropping files need a mouse: a phone picks several files instead.
  const [desktop, setDesktop] = useState(false);

  useEffect(() => {
    setDesktop(typeof window !== "undefined" && window.matchMedia?.("(pointer: fine)").matches);
  }, []);

  useEffect(() => {
    if (!open) return;
    setRows([]);
    setFailures([]);
    setSkipped(0);
  }, [open]);

  const onWait = (ms: number) => setPausedFor(Math.ceil(ms / 1000));

  const leaseOptions = useMemo(
    () =>
      state.leases
        .filter((lease) => lease.status !== "draft")
        .map((lease) => {
          const tenant = state.tenants.find((x) => x.id === lease.tenantId);
          const property = state.properties.find((x) => x.id === lease.propertyId);
          return {
            id: lease.id,
            active: lease.status === "active",
            label: `${tenant?.name ?? lease.tenantName ?? "—"} · ${property?.name ?? lease.propertyName ?? "—"}`,
          };
        })
        .sort((a, b) => Number(b.active) - Number(a.active) || a.label.localeCompare(b.label)),
    [state.leases, state.tenants, state.properties],
  );
  const leaseLabel = (id: string) => leaseOptions.find((o) => o.id === id)?.label ?? "";

  /**
   * Reads each file in turn and lists it as soon as it is read, so a folder of recibos shows its
   * progress rather than a long silence. A file already listed is not read again. From a folder or
   * a drop, files that are not PDFs are left out and counted; picked one by one, each says why.
   */
  const addFiles = async (picked: File[], fromFolder: boolean) => {
    let files = picked;
    if (fromFolder) {
      const { pdfs, skipped: others } = onlyPdfs(picked);
      files = pdfs;
      if (others > 0) setSkipped((n) => n + others);
    }
    const listed = new Set(rows.map((r) => r.key));
    files = files.filter((file) => !listed.has(fileKey(file)));
    if (files.length === 0) return;
    setReading(true);
    setProgress({ done: 0, total: files.length });
    for (const [index, file] of files.entries()) {
      const failed = (reason: Failure) =>
        setFailures((prev) => [...prev, { file: file.name, reason }]);
      setProgress({ done: index, total: files.length });
      if (file.size > MAX_CONTRACT_BYTES) {
        failed("tooLarge");
        continue;
      }
      try {
        const { receipt, proposal } = await readRentReceipt(file, onWait);
        setPausedFor(null);
        if (!receipt.recognised) {
          failed("notReceipt");
          continue;
        }
        const leaseId =
          proposal.leaseId ??
          proposal.candidates[0]?.leaseId ??
          (preset && proposal.candidates.length === 0 ? preset.leaseId : "");
        const month = proposal.month
          ? monthValue(proposal.month.year, proposal.month.month)
          : preset
            ? monthValue(preset.year, preset.month)
            : "";
        const row: Row = {
          key: fileKey(file),
          file,
          receipt,
          leaseId,
          month,
          proposed:
            proposal.leaseId && proposal.month && proposal.outcome
              ? {
                  leaseId: proposal.leaseId,
                  month,
                  outcome: proposal.outcome,
                  term: proposal.term,
                  inactive: proposal.inactive,
                  leaseStart: proposal.leaseStart,
                  leaseEnd: proposal.leaseEnd,
                  paidAmount: proposal.paidAmount,
                  paidOn: proposal.paidOn,
                }
              : null,
          dueAmount: proposal.dueAmount,
          ambiguous: proposal.candidates.length > 1,
          allowTermChange: false,
          acceptDifference: false,
          candidateIds: proposal.candidates.map((c) => c.leaseId),
        };
        setRows((prev) => (prev.some((r) => r.key === row.key) ? prev : [...prev, row]));
      } catch (err) {
        setPausedFor(null);
        const status = failureStatus(err);
        failed(status === 415 ? "notPdf" : status === 422 ? "noText" : "failed");
      }
    }
    setProgress(null);
    setReading(false);
  };

  const handleFiles = (fromFolder: boolean) => (event: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(event.target.files ?? []);
    event.target.value = "";
    void addFiles(files, fromFolder);
  };

  const handleDrop = async (event: React.DragEvent) => {
    event.preventDefault();
    setDragging(false);
    if (reading || saving) return;
    const { files, fromFolder } = await droppedFiles(event.dataTransfer);
    // Several files dropped at once are treated as a folder: whatever is not a PDF is left out.
    await addFiles(files, fromFolder || files.length > 1);
  };

  const change = (key: string, patch: Partial<Row>) =>
    setRows((prev) => prev.map((row) => (row.key === key ? { ...row, ...patch } : row)));

  /** The outcome the server proposed, while the row still names that contract and month. */
  const outcomeOf = (row: Row): ReceiptUploadOutcome | null =>
    row.proposed && row.proposed.leaseId === row.leaseId && row.proposed.month === row.month
      ? row.proposed.outcome
      : null;

  /** The payment already on the month is not of the recibo's amount, or not of its day. */
  const differs = (row: Row) =>
    outcomeOf(row) === "attach" &&
    (row.proposed?.paidAmount != null || (row.proposed?.paidOn?.length ?? 0) > 0);

  const ready = rows.filter((row) => {
    const outcome = outcomeOf(row);
    return (
      !row.done &&
      row.leaseId &&
      /^\d{4}-\d{2}$/.test(row.month) &&
      outcome !== "duplicate" &&
      outcome !== "paid" &&
      outcome !== "no_month" &&
      // A recibo outside the contract's dates waits for the owner's tick to move them.
      (outcome !== "extend" || !row.proposed?.term?.startDate || row.allowTermChange) &&
      // A payment on the month that does not look like the recibo's waits for the owner's tick.
      (!differs(row) || row.acceptDifference)
    );
  });

  const handleRegister = async () => {
    setSaving(true);
    let registered = 0;
    // Oldest month first, as the months were paid: a recibo that moves a bank payment finds it
    // where the waterfall left it.
    const queue = [...ready].sort((a, b) => a.month.localeCompare(b.month));
    setProgress({ done: 0, total: queue.length });
    for (const [index, row] of queue.entries()) {
      setProgress({ done: index, total: queue.length });
      try {
        const result = await registerRentReceipt(
          row.file,
          row.leaseId,
          row.month,
          outcomeOf(row) === "extend" &&
            Boolean(row.proposed?.term?.startDate) &&
            row.allowTermChange,
          differs(row) && row.acceptDifference,
          onWait,
        );
        setPausedFor(null);
        change(row.key, { done: result.outcome, error: undefined });
        if (["create", "attach", "move", "update"].includes(result.outcome)) registered += 1;
      } catch (err) {
        setPausedFor(null);
        change(row.key, { error: apiError(err) });
        // Signed out: every recibo after this one would be refused the same way. Say so on each
        // and stop, so the owner signs in again and registers the rest, rather than meeting a wall
        // of the same error.
        if (failureStatus(err) === 401) {
          const message = apiError(err);
          const left = new Set(queue.slice(index + 1).map((r) => r.key));
          setRows((prev) => prev.map((r) => (left.has(r.key) ? { ...r, error: message } : r)));
          break;
        }
      }
    }
    setProgress(null);
    setSaving(false);
    if (registered > 0) {
      success(t("registered", { count: registered }));
      onRegistered();
    }
  };

  const monthLabel = (value: string) => {
    const [year, month] = value.split("-").map(Number);
    return year && month ? formatMonthYear(year, month, locale) : value;
  };

  const describe = (row: Row): { text: string; tone: "plain" | "warn" | "done" } | null => {
    if (row.done === "duplicate") return { text: t("outcome.duplicate"), tone: "done" };
    if (row.done === "update") return { text: t("outcome.updated"), tone: "done" };
    if (row.done === "paid") {
      return { text: t("outcome.paid", { month: monthLabel(row.month) }), tone: "done" };
    }
    if (row.done) return { text: t("done", { month: monthLabel(row.month) }), tone: "done" };
    if (!row.leaseId) return { text: t("pickContract"), tone: "warn" };
    if (!row.month) return { text: t("pickMonth"), tone: "warn" };
    const outcome = outcomeOf(row);
    const month = monthLabel(row.month);
    if (outcome === "create") return { text: t("outcome.create", { month }), tone: "plain" };
    if (outcome === "extend") {
      const start = row.proposed?.leaseStart;
      return row.proposed?.term?.startDate
        ? {
            text: t("outcome.beforeStart", {
              month,
              start: start ? formatDate(start, locale) : "—",
            }),
            tone: "warn",
          }
        : // A contract renews on its own: a month after its stored end is in force, so this is
          // only the payment, as for any month.
          { text: t("outcome.create", { month }), tone: "plain" };
    }
    if (outcome === "attach") return { text: t("outcome.attach", { month }), tone: "plain" };
    if (outcome === "move") return { text: t("outcome.move", { month }), tone: "plain" };
    if (outcome === "update") return { text: t("outcome.update"), tone: "plain" };
    if (outcome === "duplicate") return { text: t("outcome.duplicate"), tone: "done" };
    if (outcome === "paid") return { text: t("outcome.paid", { month }), tone: "done" };
    if (outcome === "no_month" && row.proposed?.inactive) {
      return { text: t("outcome.inactive", { month }), tone: "warn" };
    }
    if (outcome === "no_month") return { text: t("outcome.noMonth", { month }), tone: "warn" };
    return { text: t("outcome.chosen", { month }), tone: "plain" };
  };

  // A recibo already on file, or for a month already paid, leaves nothing to do.
  const settled = (row: Row) => {
    const outcome = outcomeOf(row);
    return Boolean(row.done) || outcome === "duplicate" || outcome === "paid";
  };
  const pending = rows.some((row) => !settled(row));
  const allDone = rows.length > 0 && !pending;

  return (
    <Sheet open={open} onOpenChange={(next) => !saving && !reading && onOpenChange(next)}>
      <SheetContent side="center" className="md:max-w-2xl">
        <SheetHeader className="pr-14">
          <SheetTitle>{t("title")}</SheetTitle>
          <SheetDescription>{t("description")}</SheetDescription>
        </SheetHeader>

        <div className="min-h-0 flex-1 space-y-5 overflow-y-auto px-6 py-5">
          {rows.length === 0 && (
            <p className="text-sm text-[var(--color-muted-foreground)]">{t("where")}</p>
          )}
          <Input
            id="financas-recibos"
            type="file"
            accept=".pdf,application/pdf"
            multiple
            onChange={handleFiles(false)}
            className="hidden"
            disabled={reading || saving}
          />
          {desktop && (
            <input
              id="financas-recibos-folder"
              type="file"
              // A folder's every file: set on the element, since React knows no such attribute.
              ref={(el) => {
                if (el) el.webkitdirectory = true;
              }}
              onChange={handleFiles(true)}
              className="hidden"
              disabled={reading || saving}
            />
          )}
          <div
            onDragOver={(event) => {
              event.preventDefault();
              if (!dragging) setDragging(true);
            }}
            onDragLeave={() => setDragging(false)}
            onDrop={(event) => void handleDrop(event)}
            data-dragging={dragging || undefined}
            className="flex flex-col gap-2 border border-dashed border-[var(--color-border)] bg-[var(--color-secondary)] p-2 data-[dragging]:border-[var(--color-primary)] data-[dragging]:bg-[var(--color-surface-hover)] md:flex-row"
          >
            <Label
              htmlFor="financas-recibos"
              className="flex min-h-11 flex-1 cursor-pointer items-center justify-center gap-2 px-4 py-2 text-sm transition-colors hover:bg-[var(--color-surface-hover)]"
            >
              <FileUp className="h-4 w-4 shrink-0" />
              {reading ? t("reading") : rows.length > 0 ? t("addMore") : t("choose")}
            </Label>
            {desktop && (
              <Label
                htmlFor="financas-recibos-folder"
                className="flex min-h-11 cursor-pointer items-center justify-center gap-2 px-4 py-2 text-sm transition-colors hover:bg-[var(--color-surface-hover)]"
              >
                <FolderOpen className="h-4 w-4 shrink-0" />
                {t("chooseFolder")}
              </Label>
            )}
          </div>
          {desktop && rows.length === 0 && !reading && (
            <p className="text-xs text-[var(--color-muted-foreground)]">{t("dropHint")}</p>
          )}

          {(progress || pausedFor) && (
            <p className="text-sm text-[var(--color-muted-foreground)]" aria-live="polite">
              {progress &&
                t(saving ? "registering" : "readingCount", {
                  current: Math.min(progress.done + 1, progress.total),
                  total: progress.total,
                })}
              {pausedFor && <> {t("paused", { seconds: pausedFor })}</>}
            </p>
          )}

          {skipped > 0 && (
            <p className="text-xs text-[var(--color-muted-foreground)]">
              {t("skipped", { count: skipped })}
            </p>
          )}

          {failures.length > 0 && (
            <ul className="space-y-1 text-sm text-destructive" aria-live="polite">
              {failures.map((f, i) => (
                <li key={`${f.file}-${i}`}>
                  <span className="font-medium">{f.file}</span>:{" "}
                  {f.reason === "notReceipt" ? t("notReceipt") : tFailure(f.reason)}
                </li>
              ))}
            </ul>
          )}

          {rows.length > 0 && (
            <ul className="divide-y divide-[var(--color-border)] border-y border-[var(--color-border)]">
              {rows.map((row) => {
                const said = describe(row);
                const amount = row.receipt.rent ?? row.receipt.received;
                return (
                  <li key={row.key} className="space-y-2 py-3">
                    <div className="flex items-baseline justify-between gap-3 text-sm">
                      <span className="min-w-0 truncate font-medium">
                        {row.receipt.number
                          ? t("number", { number: row.receipt.number })
                          : row.file.name}
                      </span>
                      {amount !== null && (
                        <span className="shrink-0 tabular-nums">{formatEuro(amount)}</span>
                      )}
                    </div>
                    {row.done ? (
                      <p className="text-sm">{leaseLabel(row.leaseId)}</p>
                    ) : (
                      <div className="flex flex-col gap-2 md:flex-row">
                        <Select
                          value={row.leaseId}
                          onValueChange={(leaseId) => change(row.key, { leaseId })}
                          disabled={saving}
                        >
                          <SelectTrigger aria-label={t("contract")} className="md:flex-1">
                            <SelectValue placeholder={t("pickContract")} />
                          </SelectTrigger>
                          <SelectContent>
                            {(row.candidateIds.length > 0
                              ? leaseOptions.filter((o) => row.candidateIds.includes(o.id))
                              : leaseOptions
                            ).map((option) => (
                              <SelectItem key={option.id} value={option.id}>
                                {option.label}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                        <Input
                          type="month"
                          aria-label={t("month")}
                          value={row.month}
                          onChange={(e) => change(row.key, { month: e.target.value })}
                          // The recibo names its own month, and only that month is its to pay.
                          disabled={saving || Boolean(row.receipt.periodStart)}
                          className="md:w-44"
                        />
                      </div>
                    )}
                    {said && (
                      <p
                        className={
                          said.tone === "warn"
                            ? "text-xs text-[var(--semantic-warning-readable)]"
                            : said.tone === "done"
                              ? "flex items-center gap-1 text-xs text-[var(--semantic-success-readable)]"
                              : "text-xs text-[var(--color-muted-foreground)]"
                        }
                      >
                        {said.tone === "done" && (
                          <CheckCircle2 className="h-3.5 w-3.5 shrink-0" aria-hidden />
                        )}
                        {said.text}
                      </p>
                    )}
                    {!row.done && outcomeOf(row) === "extend" && row.proposed?.term?.startDate && (
                      <div className="flex items-start gap-3">
                        <Checkbox
                          id={`term-${row.key}`}
                          checked={row.allowTermChange}
                          onCheckedChange={(checked) =>
                            change(row.key, { allowTermChange: checked === true })
                          }
                          disabled={saving}
                          wrapperClassName="mt-0.5 max-md:min-h-11 max-md:min-w-11 max-md:mt-0 justify-center"
                        />
                        <Label
                          htmlFor={`term-${row.key}`}
                          className="text-xs font-normal leading-snug max-md:pt-3"
                        >
                          {t("moveStart", { month: monthLabel(row.month) })}
                        </Label>
                      </div>
                    )}
                    {!row.done && row.ambiguous && (
                      <p className="text-xs text-[var(--semantic-warning-readable)]">
                        {t("ambiguous")}
                      </p>
                    )}
                    {!row.done && row.dueAmount !== null && amount !== null && (
                      <p className="text-xs text-[var(--semantic-warning-readable)]">
                        {t("amountDiffers", { due: formatEuro(row.dueAmount) })}
                      </p>
                    )}
                    {!row.done && differs(row) && (
                      <div className="space-y-1">
                        {row.proposed?.paidAmount != null && (
                          <p className="text-xs text-[var(--semantic-warning-readable)]">
                            {t("paidAmountDiffers", { paid: formatEuro(row.proposed.paidAmount) })}
                          </p>
                        )}
                        {(row.proposed?.paidOn?.length ?? 0) > 0 && (
                          <p className="text-xs text-[var(--semantic-warning-readable)]">
                            {t("paidOnDiffers", {
                              days: (row.proposed?.paidOn ?? [])
                                .map((day) => formatDate(day, locale))
                                .join(", "),
                            })}
                          </p>
                        )}
                        <div className="flex items-start gap-3">
                          <Checkbox
                            id={`differs-${row.key}`}
                            checked={row.acceptDifference}
                            onCheckedChange={(checked) =>
                              change(row.key, { acceptDifference: checked === true })
                            }
                            disabled={saving}
                            wrapperClassName="mt-0.5 max-md:min-h-11 max-md:min-w-11 max-md:mt-0 justify-center"
                          />
                          <Label
                            htmlFor={`differs-${row.key}`}
                            className="text-xs font-normal leading-snug max-md:pt-3"
                          >
                            {t("acceptDifference")}
                          </Label>
                        </div>
                      </div>
                    )}
                    {row.error && <p className="text-xs text-destructive">{row.error}</p>}
                  </li>
                );
              })}
            </ul>
          )}
        </div>

        <div className="flex justify-end gap-2 border-t border-[var(--color-border)] px-6 py-4">
          {allDone ? (
            <Button type="button" onClick={() => onOpenChange(false)}>
              {tActions("close")}
            </Button>
          ) : (
            <>
              <Button
                type="button"
                variant="outline"
                disabled={saving}
                onClick={() => onOpenChange(false)}
              >
                {tActions("cancel")}
              </Button>
              <Button
                type="button"
                onClick={handleRegister}
                disabled={saving || reading || ready.length === 0}
                loading={saving}
              >
                {t("register", { count: ready.length })}
              </Button>
            </>
          )}
        </div>
      </SheetContent>
    </Sheet>
  );
}
