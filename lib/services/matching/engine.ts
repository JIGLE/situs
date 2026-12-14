/**
 * Situs matching engine — pure confidence scoring for bank movements.
 *
 * Given an imported bank transaction and the user's active lease candidates,
 * produce an explainable confidence score per candidate and classify the
 * transaction: auto-match (allocate + draft receipt), or send to review.
 * Reconciliation rules run BEFORE scoring in the service layer; a rule hit
 * yields confidence 1.0 with a `rule:<name>` reason.
 *
 * No IO, no Prisma — the service layer feeds snapshots and applies results.
 */

import { MONEY_EPSILON } from "@/lib/utils/money";

export interface TransactionInput {
  id: string;
  amount: number;
  bookingDate: Date;
  counterpartyIbanHash?: string | null;
  counterpartyName?: string | null;
  reference?: string | null;
  /**
   * The key of the payer's name (`payerNameKey`, lib/services/bank/payer-names.ts), computed by the
   * service layer: the engine has no key to hash with.
   */
  payerNameKey?: string | null;
}

export interface LeaseCandidate {
  leaseId: string;
  tenantName: string;
  monthlyRent: number;
  /** Hashes of IBANs known for this tenant (payment methods, confirmed txns). */
  knownIbanHashes?: string[];
  /**
   * Hashes of the accounts the owner confirmed pay this tenant's rent, one confirmation each. They
   * count for more than a known IBAN, but only for the rent itself: see `scoreCandidate`.
   */
  learnedIbanHashes?: string[];
  /**
   * Keys of the payers' names the owner confirmed pay this tenant's rent, for a bank that sends no
   * account (Millennium BCP). They count as a confirmed account does: see `scoreCandidate`.
   */
  learnedNameKeys?: string[];
  /**
   * What the months now owed come to, when that differs from `monthlyRent`: a yearly update is
   * pending from a month on, and those months owe its rent before it is written onto the lease.
   */
  owedAmounts?: number[];
  /**
   * The tenant is an entity (its NIF says so), which withholds 25% IRS and transfers 75% of the
   * rent: three quarters of any rent it owes is that rent paid.
   */
  withholds?: boolean;
  /** Outstanding remainder of a partially paid period, if any. */
  knownRemainder?: number;
  /** Tokens that identify the property in remittance text (street, unit no.). */
  propertyTokens?: string[];
}

export type MatchReason =
  | "iban_match"
  | "learned_account"
  | "learned_name"
  | "name_match"
  | "amount_exact"
  | "amount_multiple"
  | "amount_remainder"
  | "reference_hit";

export interface CandidateScore {
  leaseId: string;
  confidence: number;
  reasons: MatchReason[];
}

export type MatchStatus = "auto_matched" | "needs_review";

export interface MatchResult {
  status: MatchStatus;
  best: CandidateScore | null;
  /**
   * The contract to show the owner as this movement's likely tenant, or null when nothing points
   * at one: `best` when it reaches `SUGGESTION_THRESHOLD`, or when the payer's name is that tenant's
   * and no other contract is as likely (a part payment, rent paid with another amount).
   */
  suggested: CandidateScore | null;
  scores: CandidateScore[];
  /**
   * True when two plausible candidates are too close to call — never auto-match. Two contracts that
   * nothing points at are not "too close": they tie at nothing.
   */
  ambiguous: boolean;
}

export const MATCH_WEIGHTS = {
  iban: 0.45,
  /**
   * An account the owner confirmed, paying the rent. With the amount's 0.2 it is exactly
   * `AUTO_MATCH_THRESHOLD`, so a payment from an account the owner has vouched for allocates by
   * itself when it is the same amount as the rent (the 1% `amount_exact` already allows) and for no
   * other amount: any other scores the plain `iban` weight.
   */
  learnedAccount: 0.65,
  /**
   * The payer's name is the tenant's. With the rent's exact amount it is `SUGGESTION_THRESHOLD`, so
   * a transfer from the tenant for the rent is put in front of the owner, never allocated on a name.
   */
  name: 0.3,
  amount: 0.2,
  reference: 0.1,
} as const;

export const AUTO_MATCH_THRESHOLD = 0.85;
export const SUGGESTION_THRESHOLD = 0.5;
/** Top-two gap below which we refuse to auto-match (equal-rent guard). */
export const AMBIGUITY_GAP = 0.05;

const AMOUNT_TOLERANCE = 0.01; // ±1%

export function normalizeText(value: string): string {
  return value
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Words that tell nobody apart: the particles of Portuguese names and a company's legal form.
 * "Maria da Silva" and "Ana da Silva" share "da", and two companies share "Lda".
 */
const NAME_PARTICLES = new Set(["de", "da", "do", "das", "dos", "e", "lda", "sa", "unipessoal"]);

function nameTokens(value: string): string[] {
  return [...new Set(normalizeText(value).split(" "))].filter(
    (token) => token && !NAME_PARTICLES.has(token),
  );
}

/**
 * Whether the payer's name is the tenant's. Order and accents do not matter. A bank statement cuts
 * a long name short ("SOFIA PAULA VALADAS FERREI"), so the payer's last word also counts when it
 * begins a word of the tenant's. At least half of the shorter name must be found, and two words
 * when both names have two: one shared surname is not the same person.
 */
export function nameMatches(payer: string, tenant: string): boolean {
  const paid = nameTokens(payer);
  const named = nameTokens(tenant);
  if (paid.length === 0 || named.length === 0) return false;
  const lastPaid = paid[paid.length - 1];
  let hits = 0;
  for (const token of paid) {
    const cut = token === lastPaid && token.length >= 3;
    if (named.some((word) => word === token || (cut && word.startsWith(token)))) hits += 1;
  }
  const shorter = Math.min(paid.length, named.length);
  return hits >= Math.min(2, shorter) && hits / shorter >= 0.5;
}

function within(value: number, target: number, tolerance: number): boolean {
  return target > 0 && Math.abs(value - target) <= target * tolerance;
}

/** Share of the rent an entity tenant transfers: it withholds 25% IRS (CIRS art. 101). */
export const WITHHELD_SHARE = 0.25;

/** The amounts a payment of the rent may carry for this contract. */
export function rentAmounts(candidate: LeaseCandidate): number[] {
  const gross = [candidate.monthlyRent, ...(candidate.owedAmounts ?? [])].filter((x) => x > 0);
  const net = candidate.withholds
    ? gross.map((x) => Math.round(x * (1 - WITHHELD_SHARE) * 100) / 100)
    : [];
  return [...new Set([...gross, ...net])];
}

const RENT_WORDS = ["renda", "rent", "alquiler", "affitto", "aluguer"];

export function scoreCandidate(txn: TransactionInput, candidate: LeaseCandidate): CandidateScore {
  let confidence = 0;
  const reasons: MatchReason[] = [];

  // The rent the months owe, a pending yearly update's included, and, from an entity, what is
  // left of it after the IRS it withholds.
  const exactRent = rentAmounts(candidate).some((rent) =>
    within(txn.amount, rent, AMOUNT_TOLERANCE),
  );
  const exactRemainder =
    !exactRent &&
    candidate.knownRemainder !== undefined &&
    within(txn.amount, candidate.knownRemainder, AMOUNT_TOLERANCE);
  const ibanHash = txn.counterpartyIbanHash;
  const learned = !!ibanHash && !!candidate.learnedIbanHashes?.includes(ibanHash);
  const nameKey = txn.payerNameKey;
  // Only where the bank sent no account: where it did, the account says who paid, and a name it
  // shares with a payer the owner confirmed is not that payer's account.
  const learnedName = !ibanHash && !!nameKey && !!candidate.learnedNameKeys?.includes(nameKey);
  if (learned && exactRent) {
    confidence += MATCH_WEIGHTS.learnedAccount;
    reasons.push("learned_account");
  } else if (learned || (!!ibanHash && !!candidate.knownIbanHashes?.includes(ibanHash))) {
    confidence += MATCH_WEIGHTS.iban;
    reasons.push("iban_match");
  }

  // A name the owner confirmed for this tenant stands where a confirmed account would, for the rent
  // or for what is left of a month part paid (rent sent in two transfers). Any other amount scores
  // as the payer's name does, which suggests and never allocates.
  if (learnedName && !learned && (exactRent || exactRemainder)) {
    confidence += MATCH_WEIGHTS.learnedAccount;
    reasons.push("learned_name");
  } else if (
    learnedName ||
    (txn.counterpartyName && nameMatches(txn.counterpartyName, candidate.tenantName))
  ) {
    confidence += MATCH_WEIGHTS.name;
    reasons.push("name_match");
  }

  if (exactRent) {
    confidence += MATCH_WEIGHTS.amount;
    reasons.push("amount_exact");
  } else if (exactRemainder) {
    // From a payer the owner confirmed, the rest of the month is the month's amount; from anyone
    // else it is a hint.
    confidence += reasons.includes("learned_name")
      ? MATCH_WEIGHTS.amount
      : MATCH_WEIGHTS.amount / 2;
    reasons.push("amount_remainder");
  } else if ([2, 3].some((n) => within(txn.amount, candidate.monthlyRent * n, AMOUNT_TOLERANCE))) {
    confidence += MATCH_WEIGHTS.amount / 2;
    reasons.push("amount_multiple");
  }

  if (txn.reference) {
    const ref = normalizeText(txn.reference);
    const rentWord = RENT_WORDS.some((w) => ref.includes(w));
    const propertyHit = candidate.propertyTokens?.some(
      (token) => token && ref.includes(normalizeText(token)),
    );
    if (rentWord || propertyHit) {
      confidence += MATCH_WEIGHTS.reference;
      reasons.push("reference_hit");
    }
  }

  // A confirmed account can add up to more than every other signal together: a score is out of one.
  return { leaseId: candidate.leaseId, confidence: round3(Math.min(1, confidence)), reasons };
}

/** A candidate something points at: enough evidence to suggest, or the payer's name. */
function isPlausible(score: CandidateScore): boolean {
  return score.confidence >= SUGGESTION_THRESHOLD || score.reasons.includes("name_match");
}

export function classifyMatch(txn: TransactionInput, candidates: LeaseCandidate[]): MatchResult {
  const scores = candidates
    .map((c) => scoreCandidate(txn, c))
    .sort((a, b) => b.confidence - a.confidence);

  const best = scores[0] ?? null;
  const runnerUp = scores[1];
  const ambiguous =
    !!best &&
    !!runnerUp &&
    isPlausible(runnerUp) &&
    best.confidence - runnerUp.confidence < AMBIGUITY_GAP;

  const status: MatchStatus =
    best && best.confidence >= AUTO_MATCH_THRESHOLD && !ambiguous ? "auto_matched" : "needs_review";

  const suggested =
    best && (best.confidence >= SUGGESTION_THRESHOLD || (isPlausible(best) && !ambiguous))
      ? best
      : null;

  return { status, best, suggested, scores, ambiguous };
}

/**
 * Fuzzy duplicate detection at import time: same counterparty, same amount,
 * booked within `windowDays` of an already-known transaction. Exact
 * duplicates are stopped earlier by the fingerprint unique constraint.
 */
export function findPossibleDuplicate(
  txn: TransactionInput,
  previous: TransactionInput[],
  windowDays = 3,
): string | null {
  const windowMs = windowDays * 24 * 60 * 60 * 1000;
  for (const prior of previous) {
    if (prior.id === txn.id) continue;
    if (Math.abs(prior.amount - txn.amount) > 0.005) continue;
    const sameIban =
      !!txn.counterpartyIbanHash && prior.counterpartyIbanHash === txn.counterpartyIbanHash;
    const sameName =
      !!txn.counterpartyName &&
      !!prior.counterpartyName &&
      normalizeText(prior.counterpartyName) === normalizeText(txn.counterpartyName);
    if (!sameIban && !sameName) continue;
    if (Math.abs(prior.bookingDate.getTime() - txn.bookingDate.getTime()) <= windowMs) {
      return prior.id;
    }
  }
  return null;
}

/**
 * A payment the owner recorded by hand that a bank movement could be the same money as. Only what
 * the match needs: the service layer reads these off receipts.
 */
export interface RecordedPayment {
  id: string;
  amount: number;
  date: Date;
  /**
   * Set on a payment an uploaded recibo put on the ledger (`source` financas): the month it pays,
   * "YYYY-MM". A recibo is dated when it was issued, often weeks after the money arrived, so it is
   * matched by that month rather than by its date (`findRecibos`).
   */
  referenceMonth?: string | null;
}

/** How far a recorded payment's date may sit from the movement's booking date. */
export const RECORDED_PAYMENT_WINDOW_DAYS = 10;

/**
 * The recorded payments a movement may be the same money as: the same amount to the cent, dated
 * within `windowDays` of the booking, nearest first. The caller has already narrowed them to one
 * lease's paid rent that no movement is linked to. There can be more than one, and which of them
 * the movement is is the owner's to say, so nothing here picks.
 */
export function findRecordedPayments(
  txn: Pick<TransactionInput, "amount" | "bookingDate">,
  recorded: RecordedPayment[],
  windowDays = RECORDED_PAYMENT_WINDOW_DAYS,
): RecordedPayment[] {
  const windowMs = windowDays * 24 * 60 * 60 * 1000;
  const distance = (payment: RecordedPayment) =>
    Math.abs(payment.date.getTime() - txn.bookingDate.getTime());
  return recorded
    .filter(
      (payment) =>
        Math.abs(payment.amount - txn.amount) <= MONEY_EPSILON && distance(payment) <= windowMs,
    )
    .sort((a, b) => distance(a) - distance(b) || a.id.localeCompare(b.id));
}

/** How many months before the movement's month, and after it, a recibo's month may be. */
export const RECIBO_MONTHS_BEFORE = 2;
export const RECIBO_MONTHS_AFTER = 1;

function monthIndex(year: number, month: number): number {
  return year * 12 + (month - 1);
}

/**
 * The payments uploaded recibos put on the ledger that a movement may be: the same amount to the
 * cent, for a month from two before the movement's to the one after it (rent is paid late, or in
 * the last days of the month before), nearest month first. A recibo says a month was paid, so the
 * money that paid it arriving later must not pay another month as well.
 */
export function findRecibos(
  txn: Pick<TransactionInput, "amount" | "bookingDate">,
  recibos: RecordedPayment[],
): RecordedPayment[] {
  const booked = monthIndex(txn.bookingDate.getUTCFullYear(), txn.bookingDate.getUTCMonth() + 1);
  const distance = (payment: RecordedPayment): number | null => {
    const match = payment.referenceMonth ? /^(\d{4})-(\d{2})$/.exec(payment.referenceMonth) : null;
    if (!match) return null;
    const offset = monthIndex(Number(match[1]), Number(match[2])) - booked;
    return offset >= -RECIBO_MONTHS_BEFORE && offset <= RECIBO_MONTHS_AFTER
      ? Math.abs(offset)
      : null;
  };
  return recibos
    .filter(
      (payment) =>
        Math.abs(payment.amount - txn.amount) <= MONEY_EPSILON && distance(payment) !== null,
    )
    .sort((a, b) => (distance(a) ?? 0) - (distance(b) ?? 0) || a.id.localeCompare(b.id));
}

/**
 * Parse an explicit reference month out of remittance text ("07/2026",
 * "2026-07"). The waterfall never silently obeys this — when it disagrees
 * with the computed target the transaction goes to review with both shown.
 */
export function parseReferenceMonth(reference: string): { year: number; month: number } | null {
  const mmYyyy = reference.match(/\b(0?[1-9]|1[0-2])\s*[/\-.]\s*(20\d{2})\b/);
  if (mmYyyy) return { year: Number(mmYyyy[2]), month: Number(mmYyyy[1]) };
  const yyyyMm = reference.match(/\b(20\d{2})\s*[/\-.]\s*(0?[1-9]|1[0-2])\b/);
  if (yyyyMm) return { year: Number(yyyyMm[1]), month: Number(yyyyMm[2]) };
  return null;
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}
