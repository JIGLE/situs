import {
  AlertCircle,
  Check,
  CircleDashed,
  Clock,
  FileCheck2,
  FileClock,
  Minus,
  type LucideIcon,
} from "lucide-react";

/**
 * How a rent month's status looks, shared by the matrix and the month sheet. Paid and paid late
 * look the same: the matrix answers who has paid, and with every month due on the 1st at
 * midnight, "late" would mark almost every payment. The sheet still says which it was.
 */
export const CELL_STYLES: Record<string, string> = {
  paid: "bg-[var(--semantic-success-soft)] text-[var(--semantic-success-readable)]",
  paid_late: "bg-[var(--semantic-success-soft)] text-[var(--semantic-success-readable)]",
  partially_paid: "bg-[var(--semantic-warning-soft)] text-[var(--semantic-warning-readable)]",
  overdue: "bg-[var(--semantic-danger-soft)] text-[var(--semantic-danger-readable)]",
  due: "bg-[var(--semantic-info-soft)] text-[var(--semantic-info-readable)]",
  upcoming: "text-[var(--color-muted-foreground)]",
  waived: "text-[var(--color-muted-foreground)]",
};

/** The icon beside the colour, so a status never rests on colour alone. */
export const CELL_ICONS: Record<string, LucideIcon> = {
  paid: Check,
  paid_late: Check,
  partially_paid: CircleDashed,
  overdue: AlertCircle,
  due: Clock,
  waived: Minus,
};

/** The statuses the legend explains, in the order a month moves through them. */
export const LEGEND_STATUSES = ["paid", "partially_paid", "overdue", "due", "upcoming"] as const;

/**
 * A paid month whose every payment has its recibo from Finanças on file: the paid green, deeper,
 * with a document tick. Two tones of one colour: payment recorded, and recibo on file too.
 */
export const RECIBO_STYLE =
  "bg-[var(--semantic-success-strong)] text-[var(--semantic-success-readable)] font-medium";
export const RECIBO_ICON: LucideIcon = FileCheck2;

/**
 * A paid month with no recibo yet: the money arrived (a bank movement or a payment recorded by
 * hand) but the month it pays is only settled by the recibo the owner issues on the Portal. The
 * paid green, light, with a dashed edge and a waiting-document mark, so it never reads as done.
 */
export const NO_RECIBO_STYLE =
  "bg-[var(--semantic-success-soft)] text-[var(--semantic-success-readable)] border border-dashed border-[var(--semantic-success-readable)]";
export const NO_RECIBO_ICON: LucideIcon = FileClock;

const PAID = new Set(["paid", "paid_late"]);

/**
 * The style and icon of a month. A paid month takes one of two looks: the recibo's deeper green
 * when every payment has its recibo on file, the waiting look when one is still missing.
 */
export function cellLook(
  status: string,
  receiptOnFile: boolean,
): { style: string; icon: LucideIcon | undefined } {
  if (PAID.has(status)) {
    return receiptOnFile
      ? { style: RECIBO_STYLE, icon: RECIBO_ICON }
      : { style: NO_RECIBO_STYLE, icon: NO_RECIBO_ICON };
  }
  return { style: CELL_STYLES[status] ?? "", icon: CELL_ICONS[status] };
}

/** Whether a month is paid with its recibo still missing. */
export const awaitsRecibo = (status: string, receiptOnFile: boolean) =>
  PAID.has(status) && !receiptOnFile;
