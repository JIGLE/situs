/**
 * Enable Banking — PSD2 account information (AIS).
 *
 * Chosen after GoCardless Bank Account Data closed to new signups in July 2025, leaving this repo
 * shipping an adapter no new operator could obtain credentials for. Enable Banking is Finnish, is
 * itself the licensed AISP, and documents a **restricted production** mode: free access limited to
 * accounts you whitelist as your own. That is exactly a self-hosted landlord reading their own
 * bank, so no licence, no eIDAS certificate and no subscription are involved on this path.
 *
 * AUTH IS NOT A TOKEN EXCHANGE. There is no shared secret and nothing to swap for a bearer token:
 * every request carries a JWT this app signs itself with the RSA private key generated when the
 * application was registered, `kid` set to the application id. Signing is a few microseconds, so
 * this mints one per request rather than caching — a cache here would buy nothing and add an
 * invalidation bug waiting to happen.
 *
 * Written against Enable Banking's own published sample
 * (`enablebanking/enablebanking-api-samples`, `python_example/account_information.py`) rather than
 * from memory. The one part NOT confirmed against a real response is `mapTransaction` — see the
 * comment there, and `scripts/enablebanking-check.mjs`, which exists to replace that guess with a
 * recording.
 */

import crypto from "crypto";
import { readFileSync } from "node:fs";

import type { BankRow } from "../rows";
import type {
  BankDataProvider,
  ConsentGrant,
  ConsentLink,
  ConsentRequest,
  InstitutionListing,
  ProviderDiagnostics,
  RevocationResult,
} from "./types";
import { ConsentExpiredError } from "./types";

const DEFAULT_API_BASE = "https://api.enablebanking.com";

/** Sandbox and production applications share this host; the environment is a property of the
 * application you registered, not of the URL. So there is no base to switch between them. */
function apiBase(): string {
  const override = process.env.ENABLE_BANKING_API_BASE?.trim().replace(/\/+$/, "");
  if (!override) return DEFAULT_API_BASE;

  let parsed: URL;
  try {
    parsed = new URL(override);
  } catch {
    throw new Error("ENABLE_BANKING_API_BASE is not a valid URL");
  }
  const loopback = parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1";
  if (parsed.protocol !== "https:" && !loopback) {
    // Requests to this host carry a JWT signed with the application's private key. A typo'd
    // `http://` would put it on the wire in clear — a mistake rather than an attack, but a
    // cheap one to make impossible.
    throw new Error("ENABLE_BANKING_API_BASE must be https:// — signed requests are sent to it");
  }
  return override;
}

/**
 * Requested consent lifetime. Enable Banking accepts an explicit `valid_until`, and banks clamp it
 * downward; asking for 90 days gets whatever the ASPSP is willing to grant.
 */
const ACCESS_VALID_DAYS = 90;

/**
 * Reads allowed per connection per day.
 *
 * Enable Banking publishes no per-day figure equivalent to the four-a-day cap the previous
 * provider's free tier imposed, and restricted production may carry limits of its own. Four is
 * therefore a deliberately conservative guess rather than a documented number: under-syncing costs
 * a delay, over-syncing can cost a day of rejections. Raise it once the real limit is known.
 */
const DAILY_READ_BUDGET = 4;

/** How far back the first sync of an account reads. PSD2 lets a bank limit history to 90 days
 * once the authorisation is more than an hour old, so this is what every later sync can rely on. */
const FIRST_SYNC_DAYS = 90;

/** Pages of transactions read in one sync before giving up on a bank that never stops paging. */
const MAX_PAGES = 50;

/** One ASPSP as `GET /aspsps` lists it. */
interface EbAspsp {
  name?: string;
  country?: string;
  logo?: string;
  /** Seconds. `valid_until` may not exceed now plus this. */
  maximum_consent_validity?: number;
  /** The logins the bank offers: "personal", "business", or both. */
  psu_types?: string[];
}

interface EbAmount {
  amount?: string;
  currency?: string;
}

interface EbParty {
  name?: string;
}

interface EbAccountRef {
  iban?: string;
}

/** One transaction as Enable Banking returns it. Every field is optional — ASPSPs differ wildly. */
export interface EnableBankingTransaction {
  entry_reference?: string;
  /** `BOOK` once settled; `PDNG` while pending. Absent at some ASPSPs, which send only booked. */
  status?: string;
  booking_date?: string;
  value_date?: string;
  transaction_amount?: EbAmount;
  /** "CRDT" (money in) or "DBIT" (money out). */
  credit_debit_indicator?: string;
  creditor?: EbParty;
  debtor?: EbParty;
  creditor_account?: EbAccountRef;
  debtor_account?: EbAccountRef;
  remittance_information?: string[] | string;
}

interface EbSessionAccount {
  uid?: string;
  account_id?: { iban?: string };
  currency?: string;
  name?: string;
  product?: string;
}

/**
 * Raised when the instance is *trying* to be configured and cannot be — a named path that will
 * not open, or a key that will not parse. Distinct from "no credentials set", an instance that
 * simply has no bank feed, which `/admin` reports as a warning rather than a fault.
 */
export class EnableBankingConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EnableBankingConfigError";
  }
}

/**
 * The key, read once.
 *
 * Memoised because `isConfigured()` runs on every request that lists providers, and re-reading a
 * file each time is waste. Keyed by source so a test — or a restart-free config change — cannot be
 * served a stale key from a different path.
 */
let keyCache: { source: string; key: string } | null = null;

/** Exported for tests: a module-level cache would otherwise leak between cases. */
export function resetKeyCache(): void {
  keyCache = null;
}

function loadPrivateKey(): string | null {
  // A file first, and it is the documented route for a real deployment. An RSA-2048 PKCS#8 PEM is
  // ~1,700 characters and base64 makes it ~2,272, so it does not fit in a TrueNAS app-config
  // value at all — but the better reason is that an env var holding a private key is readable
  // from /proc/<pid>/environ, shows up in process listings and crash dumps, and is echoed by any
  // diagnostic that prints the environment. A mounted file with 0400 is none of those things.
  const path = process.env.ENABLE_BANKING_PRIVATE_KEY_FILE?.trim();
  if (path) {
    if (keyCache?.source === path) return keyCache.key;
    let contents: string;
    try {
      contents = readFileSync(path, "utf8").trim();
    } catch (error) {
      // Names the path, never the key. An unreadable path is a configuration mistake and has to
      // say so — silently reporting "no provider configured" is how a misconfigured instance
      // looks identical to an unconfigured one.
      throw new EnableBankingConfigError(
        `ENABLE_BANKING_PRIVATE_KEY_FILE is set to "${path}" but it could not be read: ` +
          `${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (!contents) {
      throw new EnableBankingConfigError(
        `ENABLE_BANKING_PRIVATE_KEY_FILE points at "${path}", which is empty.`,
      );
    }
    keyCache = { source: path, key: contents };
    return contents;
  }

  const inline = process.env.ENABLE_BANKING_PRIVATE_KEY?.trim();
  if (!inline) return null;
  if (keyCache?.source === "inline") return keyCache.key;

  // Base64 is still accepted inline, detected rather than configured — a PEM announces itself.
  // It is no longer *recommended*: it makes an already-too-long value longer.
  const key = inline.includes("-----BEGIN")
    ? inline
    : Buffer.from(inline, "base64").toString("utf8");
  keyCache = { source: "inline", key };
  return key;
}

function credentials(): { applicationId: string; privateKey: string } | null {
  const applicationId = process.env.ENABLE_BANKING_APPLICATION_ID?.trim();
  if (!applicationId) return null;
  const privateKey = loadPrivateKey();
  if (!privateKey) return null;
  return { applicationId, privateKey };
}

/**
 * Whether this instance is configured to offer Enable Banking connections.
 *
 * A configuration ERROR is not "unconfigured": it propagates, so the operator sees the path that
 * will not open rather than a silent "not configured" that looks like a deliberate choice.
 */
export function isEnableBankingConfigured(): boolean {
  return credentials() !== null;
}

function base64url(value: string | Buffer): string {
  return Buffer.from(value).toString("base64url");
}

/**
 * The `Authorization` JWT, signed with the application's own key.
 *
 * Exported for tests: the claim set is small and exact, and a wrong `aud` or a missing `kid` fails
 * as an opaque 401 from the far end rather than as anything diagnosable.
 */
export function buildAuthJwt(now = new Date()): string {
  const creds = credentials();
  if (!creds) {
    throw new Error(
      "Enable Banking is not configured. Set ENABLE_BANKING_APPLICATION_ID and " +
        "ENABLE_BANKING_PRIVATE_KEY.",
    );
  }

  const iat = Math.floor(now.getTime() / 1000);
  const header = base64url(JSON.stringify({ typ: "JWT", alg: "RS256", kid: creds.applicationId }));
  const payload = base64url(
    JSON.stringify({
      iss: "enablebanking.com",
      aud: "api.enablebanking.com",
      iat,
      exp: iat + 3600,
    }),
  );

  let signature: Buffer;
  try {
    signature = crypto
      .createSign("RSA-SHA256")
      .update(`${header}.${payload}`)
      .sign(creds.privateKey);
  } catch (error) {
    // Overwhelmingly this is a PEM whose newlines were lost on the way into a config field —
    // OpenSSL reports it as `DECODER routines::unsupported`, which says nothing useful to anyone
    // who has not seen it before.
    throw new EnableBankingConfigError(
      "The Enable Banking private key could not be used for signing. If it was pasted into a " +
        "single-line field its newlines were probably lost — mount the .pem and set " +
        `ENABLE_BANKING_PRIVATE_KEY_FILE instead. (${error instanceof Error ? error.message : String(error)})`,
    );
  }

  return `${header}.${payload}.${base64url(signature)}`;
}

/** A request to Enable Banking with the signed `Authorization` header, and nothing read back. */
function signedFetch(path: string, init?: RequestInit): Promise<Response> {
  // Enable Banking's own host, not /api/*: it never passes through proxy.ts's CSRF check, and
  // attaching our CSRF token would disclose it to an external host.
  return fetch(`${apiBase()}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${buildAuthJwt()}`,
      "Content-Type": "application/json",
      Accept: "application/json",
      ...(init?.headers ?? {}),
    },
  });
}

async function apiCall<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await signedFetch(path, init);

  if (response.status === 401 || response.status === 403) {
    // At a session or account path this is the shape a revoked consent takes. It is also what a
    // bad key looks like — but the remedy the UI offers (reconnect) is harmless either way, and
    // a wrong key is caught at setup rather than mid-sync.
    throw new ConsentExpiredError();
  }
  if (response.status === 429) {
    throw new Error(
      "Enable Banking rate limit reached. Bank data providers cap how often each account may " +
        "be read; try again later.",
    );
  }
  if (!response.ok) {
    // Deliberately no body echo: an auth failure can quote the request back. The error CODE is
    // kept, though: a bare "HTTP 422" left an operator whose bank refused the request with
    // nothing to go on, while `WRONG_TRANSACTIONS_PERIOD` or `ASPSP_ERROR` names the cause.
    const text = await response.text().catch(() => "");
    throw new Error(
      `Enable Banking request failed (HTTP ${response.status}${errorCodeOf(response, text)})`,
    );
  }

  return (await response.json()) as T;
}

/**
 * An error code from a JSON reply, for the log: never the body itself, which can quote the
 * request back. Only a short upper-case identifier is taken.
 */
function errorCodeOf(response: Response, text: string): string {
  if (!text || !response.headers?.get("content-type")?.includes("json")) return "";
  try {
    const body = JSON.parse(text) as { code?: unknown; error?: unknown };
    const code = typeof body.code === "string" ? body.code : body.error;
    return typeof code === "string" && /^[A-Z][A-Z0-9_]{2,63}$/.test(code) ? `, ${code}` : "";
  } catch {
    return "";
  }
}

/**
 * An ASPSP is addressed by `{name, country}`, not by an opaque id, so the pair is packed into the
 * `Institution.id` the picker round-trips. The separator is a colon because an ASPSP name may
 * contain spaces and punctuation but not, in practice, a colon — and `ConsentRequest` carries no
 * country field to pass it in separately.
 */
export type PsuType = "personal" | "business";

/** The login a bank offers: private customers, companies, or both. */
const PSU_TYPES: readonly PsuType[] = ["personal", "business"];

function psuTypesOf(aspsp: { psu_types?: unknown }): PsuType[] {
  const listed = Array.isArray(aspsp.psu_types)
    ? PSU_TYPES.filter((type) => (aspsp.psu_types as unknown[]).includes(type))
    : [];
  // An ASPSP that does not say is treated as the personal login, which is what every consent
  // asked for before the field was read.
  return listed.length > 0 ? listed : ["personal"];
}

/**
 * A business login is packed in front as `business@`: a country code is two letters, so the
 * prefix cannot be mistaken for one, and an id written before business logins existed (stored on
 * a connection for its renewal) still decodes, with no PSU type, to the bank's own default.
 */
export function encodeInstitutionId(country: string, name: string, psuType?: PsuType): string {
  const prefix = psuType === "business" ? "business@" : "";
  return `${prefix}${country.toUpperCase()}:${name}`;
}

export function decodeInstitutionId(id: string): {
  country: string;
  name: string;
  psuType?: PsuType;
} {
  let rest = id;
  let psuType: PsuType | undefined;
  if (rest.startsWith("business@")) {
    psuType = "business";
    rest = rest.slice("business@".length);
  }
  const separator = rest.indexOf(":");
  if (separator < 1) {
    throw new Error("Institution id is not in the expected <COUNTRY>:<name> form");
  }
  return {
    country: rest.slice(0, separator).toUpperCase(),
    name: rest.slice(separator + 1),
    ...(psuType ? { psuType } : {}),
  };
}

/**
 * Whether a transaction has settled. Enable Banking reports `status` (`BOOK` for booked, `PDNG`
 * for pending, and others); a pending movement is skipped because it comes back later as a booked
 * one, often with another date or reference, and would then be imported twice.
 */
function isBooked(tx: EnableBankingTransaction): boolean {
  return !tx.status || tx.status.toUpperCase() === "BOOK";
}

/**
 * Map one Enable Banking transaction to the row the import pipeline consumes.
 *
 * Pure and exported so it can be tested against recorded payloads without any network. Most of the
 * risk in this integration lives here — a sign error or a swapped counterparty silently mis-matches
 * rent, which is worse than a visible failure because nobody goes looking.
 *
 * **The sign convention here is the one thing not yet confirmed against a real response.** Enable
 * Banking documents `credit_debit_indicator` (CRDT/DBIT) alongside an unsigned `transaction_amount`,
 * and some ASPSPs are reported to send a signed amount instead. Both are handled: an explicit
 * indicator wins, and a signed amount is honoured when no indicator is present. Run
 * `scripts/enablebanking-check.mjs` against a real account and replace the fixtures in the test
 * with what it records.
 */
export function mapTransaction(tx: EnableBankingTransaction): BankRow | null {
  if (!isBooked(tx)) return null;

  const rawAmount = tx.transaction_amount?.amount;
  const parsed = rawAmount === undefined ? NaN : Number(rawAmount);
  const bookingDate = tx.booking_date ?? tx.value_date;

  // Without an amount or a date there is nothing to match on, and a fingerprint built from
  // undefined would collide with every other broken row.
  if (!Number.isFinite(parsed) || !bookingDate) return null;

  const indicator = tx.credit_debit_indicator?.toUpperCase();
  let amount: number;
  if (indicator === "CRDT") {
    amount = Math.abs(parsed);
  } else if (indicator === "DBIT") {
    amount = -Math.abs(parsed);
  } else {
    // No indicator: trust the sign the ASPSP sent rather than assuming a direction.
    amount = parsed;
  }

  // Which party is the counterparty depends on direction: money IN comes from the debtor (the
  // tenant), money OUT goes to the creditor. The other side is the owner's own account, so a
  // movement that names only that side names no counterparty: falling back to it made the owner
  // the payer of their own rent (and taught that name, or that IBAN, as a tenant's). The payer is
  // then read from the text, as for a bank that sends no party at all (`payer-name.ts`).
  const incoming = amount > 0;
  const counterpartyName = incoming ? tx.debtor?.name : tx.creditor?.name;
  const counterpartyIban = incoming ? tx.debtor_account?.iban : tx.creditor_account?.iban;

  const remittance = Array.isArray(tx.remittance_information)
    ? tx.remittance_information.join(" ")
    : tx.remittance_information;

  return {
    bookingDate,
    valueDate: tx.value_date,
    amount,
    counterpartyName: counterpartyName || undefined,
    counterpartyIban: counterpartyIban || undefined,
    reference: remittance || undefined,
  };
}

/**
 * A call that reports its own failure instead of translating it.
 *
 * `apiCall` maps 401/403 to `ConsentExpiredError`, which is right in the sync path — mid-sync,
 * a refused request almost always means a lapsed consent, and the remedy is to reconnect. It is
 * exactly wrong for a setup check: at `/application` there is no consent involved, so a 401 means
 * the key does not match the application id, and telling the operator to reconnect would send
 * them away from the actual problem.
 */
async function probe(
  path: string,
): Promise<{ ok: true; body: unknown } | { ok: false; status: number | null; reason: string }> {
  let response: Response;
  try {
    response = await fetch(`${apiBase()}${path}`, {
      headers: {
        Authorization: `Bearer ${buildAuthJwt()}`,
        Accept: "application/json",
      },
    });
  } catch (error) {
    // A signing failure surfaces here too — `buildAuthJwt` throws when the PEM is unusable, which
    // is the single most common way this is misconfigured (newlines lost to a one-line field).
    return {
      ok: false,
      status: null,
      reason: error instanceof EnableBankingConfigError ? error.message : "network_unreachable",
    };
  }

  if (!response.ok) {
    // No body echo, here of all places: an auth failure can quote the request — and so the
    // signed token — back at us, and this result is rendered in a browser.
    return { ok: false, status: response.status, reason: `http_${response.status}` };
  }

  try {
    return { ok: true, body: await response.json() };
  } catch {
    return { ok: false, status: response.status, reason: "malformed_json" };
  }
}

export const enableBankingProvider: BankDataProvider = {
  key: "enablebanking",
  displayName: "Enable Banking",
  dailyReadBudget: DAILY_READ_BUDGET,
  isConfigured: isEnableBankingConfigured,

  async listInstitutions(country: string): Promise<InstitutionListing> {
    const wanted = country.toUpperCase();
    const body = await apiCall<{ aspsps?: EbAspsp[] }>("/aspsps");

    // Everything the application can reach, before the country filter. A sandbox application
    // returns the Mock ASPSPs its operator configured in the Enable Banking Control Panel — the
    // set is whatever they made, not a fixed list — and a production application not yet
    // activated returns nothing at all. Both used to arrive here as an empty picker reading "no
    // banks available in this country", which pointed at the country and away from the cause.
    const all = body.aspsps ?? [];

    return {
      totalAvailable: all.length,
      // One entry per login the bank offers. Millennium BCP, like most Portuguese banks, has a
      // separate login for companies (Millennium Empresas); a company account authorised through
      // the personal login is refused at the bank, or grants no accounts. The picker used to
      // offer only the personal one.
      institutions: all
        .filter((a) => a.name && (a.country ?? "").toUpperCase() === wanted)
        .flatMap((a) => {
          const types = psuTypesOf(a);
          return types.map((psuType) => ({
            id: encodeInstitutionId(wanted, a.name as string, psuType),
            name: a.name as string,
            country: wanted,
            logoUrl: a.logo,
            // Only said when the bank has both, so a bank with one login reads as before.
            ...(types.length > 1 ? { psuType } : {}),
          }));
        }),
    };
  },

  async createConsentLink(request: ConsentRequest): Promise<ConsentLink> {
    const { country, name, psuType: chosen } = decodeInstitutionId(request.institutionId);

    // The bank's own terms, read again rather than trusted from the picker: the longest consent
    // it grants, and the logins it has. Enable Banking documents that `valid_until` "cannot
    // exceed now + maximum_consent_validity"; asking for 90 days of a bank that grants less was
    // refused before the owner ever reached their bank's page.
    const listed = await apiCall<{ aspsps?: EbAspsp[] }>(
      `/aspsps?country=${encodeURIComponent(country)}`,
    ).catch(() => ({ aspsps: [] as EbAspsp[] }));
    const aspsp = (listed.aspsps ?? []).find(
      (a) => a.name === name && (a.country ?? country).toUpperCase() === country,
    );

    const days = request.accessValidForDays ?? ACCESS_VALID_DAYS;
    let validForMs = days * 24 * 60 * 60 * 1000;
    const maxSeconds = Number(aspsp?.maximum_consent_validity);
    if (Number.isFinite(maxSeconds) && maxSeconds > 0) {
      // A minute short of the limit, so the clock between here and Enable Banking cannot tip it
      // over.
      validForMs = Math.min(validForMs, Math.max(maxSeconds - 60, 60) * 1000);
    }
    const validUntil = new Date(Date.now() + validForMs);

    const offered = aspsp ? psuTypesOf(aspsp) : PSU_TYPES;
    const psuType: PsuType =
      chosen && offered.includes(chosen)
        ? chosen
        : offered.includes("personal")
          ? "personal"
          : offered[0];

    const body = await apiCall<{ url?: string }>("/auth", {
      method: "POST",
      body: JSON.stringify({
        access: { valid_until: validUntil.toISOString() },
        aspsp: { name, country },
        // Our unguessable nonce. Enable Banking echoes it back on the redirect as `state`, which
        // is what ties the returning consent to the account that started it.
        state: request.reference,
        // Must be one of the URLs registered for the application in their Control Panel; a
        // mismatch is rejected there rather than silently redirecting somewhere else.
        redirect_url: request.redirectUrl,
        psu_type: psuType,
      }),
    });

    if (!body.url) throw new Error("Enable Banking returned no authorisation URL");

    // No id exists yet: the session — and its id — are created when the user comes back with a
    // code. `ConsentLink.providerRef` is nullable precisely for this shape.
    return { providerRef: null, url: body.url, expiresAt: validUntil };
  },

  async completeConsent({ callbackParams }): Promise<ConsentGrant> {
    const code = callbackParams.code;
    if (!code) {
      // The user closed the bank's page, or the bank refused. Either way there is no session to
      // create, and the remedy is to start again — which is what ConsentExpiredError means here.
      // Enable Banking names what happened in `error` and `error_description` (for instance
      // `access_denied`, "Cancelled by user"); both go into the log, cut short, since they are
      // the only account of a refusal that happened on the bank's page.
      const said = [callbackParams.error, callbackParams.error_description]
        .filter((v): v is string => typeof v === "string" && v.length > 0)
        .map((v) => v.replace(/[\p{Cc}]/gu, " ").slice(0, 200))
        .join(": ");
      throw new ConsentExpiredError(
        `The bank did not authorise the connection${said ? ` (${said})` : ""}. Try again.`,
        "bank_refused",
      );
    }

    const session = await apiCall<{ session_id?: string; accounts?: EbSessionAccount[] }>(
      "/sessions",
      { method: "POST", body: JSON.stringify({ code }) },
    );

    const accounts = session.accounts ?? [];
    if (accounts.length === 0) {
      // In restricted production — the free mode a self-hosted instance runs in — Enable Banking
      // strips every account not linked to the application in its Control Panel and answers with
      // an empty list. That is the usual cause, and the owner is told so.
      throw new ConsentExpiredError(
        "The bank granted no accounts. An Enable Banking application in restricted mode only " +
          "returns accounts linked to it in the Control Panel.",
        "no_accounts",
      );
    }

    const granted = await Promise.all(
      accounts
        .filter((a): a is EbSessionAccount & { uid: string } => Boolean(a.uid))
        .map(async (account) => {
          const label = account.name || account.product || "Bank account";
          if (account.account_id?.iban) {
            return {
              id: account.uid,
              iban: account.account_id.iban,
              currency: account.currency,
              label,
            };
          }

          // Some ASPSPs omit the identification from the session payload. Details are a separate
          // call; losing them must not lose the account, because transactions — the thing we
          // actually need — come from a different endpoint entirely.
          try {
            const details = await apiCall<{
              account?: { account_id?: { iban?: string }; currency?: string; name?: string };
            }>(`/accounts/${encodeURIComponent(account.uid)}/details`);
            return {
              id: account.uid,
              iban: details.account?.account_id?.iban,
              currency: details.account?.currency ?? account.currency,
              label: details.account?.name || label,
            };
          } catch {
            return { id: account.uid, currency: account.currency, label };
          }
        }),
    );

    // The session id was read and dropped, so no connection could be revoked at the bank. It is
    // the consent's id: DELETE /sessions/{id} ends it.
    const providerRef =
      typeof session.session_id === "string" && session.session_id ? session.session_id : null;
    return { accounts: granted, providerRef };
  },

  /**
   * End the session at Enable Banking, which ends the bank's access.
   *
   * Not through `apiCall`: that reads 401 and 403 as an expired consent and parses every reply as
   * JSON, which throws on an empty 204. Here only a 2xx counts as revoked, and only 404 or 410 as
   * already gone. A 401 or 403 proves nothing about the session — a wrong key, or a proxy that
   * blocks the host, answers the same — so it fails, and the caller keeps the id to try again.
   */
  async revokeConsent({ providerRef }): Promise<RevocationResult> {
    const response = await signedFetch(`/sessions/${encodeURIComponent(providerRef)}`, {
      method: "DELETE",
      // It runs while the owner waits: on Disconnect, and after a renewal on the way back from
      // the bank.
      signal: AbortSignal.timeout(10_000),
    });
    // Drained, never parsed as a whole: the body may be empty, or HTML from a proxy.
    const text = await response.text().catch(() => "");
    if (response.ok) return "revoked";
    if (response.status === 404 || response.status === 410) return "already_gone";
    throw new Error(
      `Enable Banking did not revoke the session (HTTP ${response.status}${errorCodeOf(response, text)})`,
    );
  },

  async fetchTransactions(accountRef: string, since?: Date): Promise<BankRow[]> {
    const rows: BankRow[] = [];
    const seenKeys = new Set<string>();
    let continuationKey: string | undefined;

    // Always a lower bound, and always the `longest` strategy. With the default strategy a range
    // the bank cannot serve is refused outright (`WRONG_TRANSACTIONS_PERIOD`), and with no
    // `date_from` at all what comes back is up to the bank. `longest` treats `date_from` as a
    // floor and returns whatever exists from there, so a first sync gets the last
    // `FIRST_SYNC_DAYS` and a later one cannot fail for asking a day too far back.
    const from = since ?? new Date(Date.now() - FIRST_SYNC_DAYS * 24 * 60 * 60 * 1000);

    // Paging is not optional. Enable Banking returns a `continuation_key` whenever more remains —
    // sometimes with an empty page, while the bank is still producing it — and stopping at the
    // first page would silently truncate history, which on a first sync reads as "no movements".
    // A key seen twice, or a page count no account reaches, stops the loop instead of spinning.
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const query = new URLSearchParams();
      query.set("date_from", from.toISOString().slice(0, 10));
      query.set("strategy", "longest");
      if (continuationKey) query.set("continuation_key", continuationKey);

      const body = await apiCall<{
        transactions?: EnableBankingTransaction[];
        continuation_key?: string;
      }>(`/accounts/${encodeURIComponent(accountRef)}/transactions?${query}`);

      for (const tx of body.transactions ?? []) {
        const row = mapTransaction(tx);
        if (row) rows.push(row);
      }
      continuationKey = body.continuation_key || undefined;
      if (!continuationKey || seenKeys.has(continuationKey)) break;
      seenKeys.add(continuationKey);
    }

    return rows;
  },

  /**
   * Read-only. Two calls, both GET, neither of which grants or spends anything: `/application`
   * says who we are and where the provider will redirect back to, `/aspsps` says what we can
   * reach. Between them they separate the four failure modes that all looked like "empty picker".
   */
  async diagnose(expectedRedirectUrl: string | null): Promise<ProviderDiagnostics> {
    const base: ProviderDiagnostics = {
      configured: isEnableBankingConfigured(),
      authenticated: null,
      authError: null,
      applicationName: null,
      environment: null,
      redirectUrls: [],
      expectedRedirectUrl,
      redirectUrlRegistered: null,
      institutionsTotal: null,
      institutionsByCountry: [],
    };

    if (!base.configured) return base;

    const app = await probe("/application");
    if (!app.ok) {
      return { ...base, authenticated: false, authError: app.reason };
    }

    const body = app.body as {
      name?: string;
      environment?: string;
      redirect_urls?: string[];
      active?: boolean;
    };
    const redirectUrls = Array.isArray(body.redirect_urls) ? body.redirect_urls : [];

    const result: ProviderDiagnostics = {
      ...base,
      authenticated: true,
      applicationName: body.name ?? null,
      environment: body.environment ?? null,
      redirectUrls,
      // Compared exactly, because that is how the provider compares it. A trailing slash or an
      // http/https mismatch is a real mismatch and the operator needs to see which.
      redirectUrlRegistered: expectedRedirectUrl
        ? redirectUrls.includes(expectedRedirectUrl)
        : null,
    };

    const aspsps = await probe("/aspsps");
    if (!aspsps.ok) return result;

    const list = ((aspsps.body as { aspsps?: { country?: string }[] }).aspsps ?? []).filter(
      Boolean,
    );
    const counts = new Map<string, number>();
    for (const entry of list) {
      const country = (entry.country ?? "??").toUpperCase();
      counts.set(country, (counts.get(country) ?? 0) + 1);
    }

    return {
      ...result,
      institutionsTotal: list.length,
      institutionsByCountry: [...counts.entries()]
        .map(([country, count]) => ({ country, count }))
        .sort((a, b) => b.count - a.count || a.country.localeCompare(b.country)),
    };
  },
};
