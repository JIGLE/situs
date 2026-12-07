/**
 * The payer's name, read from a transfer's text when the bank sends no payer.
 *
 * Millennium BCP, through Enable Banking, leaves the debtor of an incoming transfer empty: no name,
 * no IBAN. The payer is only in the remittance text, as the bank writes it in the statement:
 * "TRF. P O SOFIA PAULA VALADAS FERREI" (transfer by order of), "TRF DE MOHAMMAD MAHABUB …"
 * (transfer from). Without it every movement scores close to zero against every contract.
 *
 * Pure: the import (and the re-read of movements already waiting) asks this only when the bank
 * sent no name, so a name the bank did send is never replaced. The bank may cut the name short;
 * the matching engine allows for that (`nameMatches`). Text that does not open as a transfer
 * (a card payment, a direct debit, free text) gives no name rather than a guess.
 */

/** Words that open a transfer's text before the payer, in any order: "TRF", "TRF SEPA", "TRF MB WAY". */
const TRANSFER_WORDS = new Set([
  "trf",
  "trfs",
  "transf",
  "transferencia",
  "tr",
  "sepa",
  "imed",
  "imediata",
  "mb",
  "way",
  "mbway",
  "cred",
  "credito",
]);

/** What separates the transfer words from the payer: "P O" / "P/O" (por ordem de), "DE", "DO", "DA". */
const BY_ORDER_OF = new Set(["po", "de", "do", "da"]);

/** The longest payer name kept: a bank statement line is shorter than this. */
const MAX_NAME_LENGTH = 70;

function bare(token: string): string {
  return token
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
}

/**
 * The payer named in a transfer's text, as the bank wrote it, or null when the text names none.
 *
 * "TRF. P O SINGH E SHARMA LDA" gives "SINGH E SHARMA LDA"; "TRF DE MOHAMMAD MAHABUB…" gives
 * "MOHAMMAD MAHABUB"; "PAGAMENTO CARTAO DE CREDITO" gives null.
 */
export function payerFromReference(reference: string | null | undefined): string | null {
  if (!reference) return null;
  // Dots and slashes separate words in a statement line: "TRF.P/O NAME" reads as "TRF P O NAME".
  const tokens = reference
    .trim()
    .split(/[\s./]+/)
    .filter(Boolean);

  let i = 0;
  while (i < tokens.length && TRANSFER_WORDS.has(bare(tokens[i]))) i += 1;
  // Nothing said it was a transfer: free text is not a name.
  if (i === 0) return null;

  const next = i < tokens.length ? bare(tokens[i]) : "";
  if (next === "p" && i + 1 < tokens.length && bare(tokens[i + 1]) === "o") {
    i += 2;
  } else if (BY_ORDER_OF.has(next)) {
    i += 1;
  } else {
    return null;
  }

  const name = tokens
    .slice(i)
    .join(" ")
    // A cut-off name may end in an ellipsis or a stray separator.
    .replace(/[…,;:-]+$/, "")
    .trim();
  if (!/[a-zA-ZÀ-ɏ]{2}/.test(name)) return null;
  return name.slice(0, MAX_NAME_LENGTH);
}

/** The payer of a movement: the name the bank sent, else the one its text names. */
export function payerName(
  counterpartyName: string | null | undefined,
  reference: string | null | undefined,
): string | null {
  const sent = counterpartyName?.trim();
  return sent ? sent : payerFromReference(reference);
}
