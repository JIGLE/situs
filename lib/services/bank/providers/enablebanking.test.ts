import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import crypto from "crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  EnableBankingConfigError,
  resetKeyCache,
  buildAuthJwt,
  decodeInstitutionId,
  enableBankingProvider,
  encodeInstitutionId,
  isEnableBankingConfigured,
  mapTransaction,
  type EnableBankingTransaction,
} from "./enablebanking";

/** A throwaway keypair. Signing is verified against the public half, so the test proves the JWT
 * is genuinely signed rather than merely well-shaped. */
const { privateKey, publicKey } = crypto.generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});

const APP_ID = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";

function configure(key: string = privateKey) {
  process.env.ENABLE_BANKING_APPLICATION_ID = APP_ID;
  process.env.ENABLE_BANKING_PRIVATE_KEY = key;
}

function clearEnv() {
  delete process.env.ENABLE_BANKING_APPLICATION_ID;
  delete process.env.ENABLE_BANKING_PRIVATE_KEY;
  delete process.env.ENABLE_BANKING_PRIVATE_KEY_FILE;
  delete process.env.ENABLE_BANKING_API_BASE;
  // The key is memoised, so a case that did not reset it would be handed the previous one.
  resetKeyCache();
}

beforeEach(clearEnv);
afterEach(clearEnv);

describe("configuration", () => {
  it("is unconfigured until both the application id and the key are present", () => {
    expect(isEnableBankingConfigured()).toBe(false);

    process.env.ENABLE_BANKING_APPLICATION_ID = APP_ID;
    expect(isEnableBankingConfigured()).toBe(false);

    process.env.ENABLE_BANKING_PRIVATE_KEY = privateKey;
    expect(isEnableBankingConfigured()).toBe(true);
  });

  it("accepts the key base64-encoded, for env fields that mangle multi-line values", () => {
    // TrueNAS' app config is one such surface. Detected rather than configured — a PEM always
    // announces itself with its BEGIN line.
    configure(Buffer.from(privateKey).toString("base64"));
    expect(isEnableBankingConfigured()).toBe(true);
    expect(() => buildAuthJwt()).not.toThrow();
  });
});

describe("the authorization JWT", () => {
  it("is signed by the application's own key, and verifies against its public half", () => {
    configure();
    const [header, payload, signature] = buildAuthJwt().split(".");

    const ok = crypto
      .createVerify("RSA-SHA256")
      .update(`${header}.${payload}`)
      .verify(publicKey, Buffer.from(signature, "base64url"));

    expect(ok).toBe(true);
  });

  it("carries the exact claims the API expects", () => {
    // A wrong `aud` or a missing `kid` comes back as an opaque 401 from the far end, which is
    // undiagnosable from the outside. Pinning them here is the only place it is cheap to catch.
    configure();
    const now = new Date("2026-08-20T10:00:00.000Z");
    const [rawHeader, rawPayload] = buildAuthJwt(now).split(".");

    const header = JSON.parse(Buffer.from(rawHeader, "base64url").toString("utf8"));
    const payload = JSON.parse(Buffer.from(rawPayload, "base64url").toString("utf8"));

    expect(header).toEqual({ typ: "JWT", alg: "RS256", kid: APP_ID });
    expect(payload.iss).toBe("enablebanking.com");
    expect(payload.aud).toBe("api.enablebanking.com");
    expect(payload.iat).toBe(Math.floor(now.getTime() / 1000));
    expect(payload.exp).toBe(payload.iat + 3600);
  });

  it("refuses to sign when unconfigured rather than emitting an unsigned token", () => {
    expect(() => buildAuthJwt()).toThrow(/not configured/i);
  });
});

describe("institution ids", () => {
  it("round-trips a country and an ASPSP name", () => {
    // An ASPSP is addressed by {name, country}, not an opaque id, and `ConsentRequest` carries no
    // country field — so the pair travels packed inside the id the picker round-trips.
    const id = encodeInstitutionId("pt", "Banco BPI");
    expect(id).toBe("PT:Banco BPI");
    expect(decodeInstitutionId(id)).toEqual({ country: "PT", name: "Banco BPI" });
  });

  it("keeps names containing spaces and punctuation intact", () => {
    const id = encodeInstitutionId("ES", "Banco Bilbao Vizcaya Argentaria, S.A.");
    expect(decodeInstitutionId(id).name).toBe("Banco Bilbao Vizcaya Argentaria, S.A.");
  });

  it("rejects an id that is not in the expected form", () => {
    expect(() => decodeInstitutionId("BancoBPI")).toThrow();
    expect(() => decodeInstitutionId(":no-country")).toThrow();
  });
});

describe("reading the key from a file", () => {
  let dir: string;
  let keyPath: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "situs-eb-key-"));
    keyPath = path.join(dir, "app.pem");
    writeFileSync(keyPath, privateKey, { mode: 0o400 });
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("signs with a key mounted as a file", () => {
    // The documented route for a real deployment: an RSA-2048 PEM is ~1,700 characters and does
    // not fit in a TrueNAS app-config value, and an env var holding a private key is readable
    // from /proc/<pid>/environ besides.
    process.env.ENABLE_BANKING_APPLICATION_ID = APP_ID;
    process.env.ENABLE_BANKING_PRIVATE_KEY_FILE = keyPath;

    expect(isEnableBankingConfigured()).toBe(true);

    const [header, payload, signature] = buildAuthJwt().split(".");
    const ok = crypto
      .createVerify("RSA-SHA256")
      .update(`${header}.${payload}`)
      .verify(publicKey, Buffer.from(signature, "base64url"));
    expect(ok).toBe(true);
  });

  it("prefers the file over an inline value when both are set", () => {
    // Otherwise a leftover inline variable would quietly win over the file someone just mounted,
    // and the symptom would be an unexplained 401 from the far end.
    const { privateKey: otherKey } = crypto.generateKeyPairSync("rsa", {
      modulusLength: 2048,
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    process.env.ENABLE_BANKING_APPLICATION_ID = APP_ID;
    process.env.ENABLE_BANKING_PRIVATE_KEY = otherKey;
    process.env.ENABLE_BANKING_PRIVATE_KEY_FILE = keyPath;

    const [header, payload, signature] = buildAuthJwt().split(".");
    // Verifies against the FILE's public half, so the file is demonstrably the one that signed.
    const ok = crypto
      .createVerify("RSA-SHA256")
      .update(`${header}.${payload}`)
      .verify(publicKey, Buffer.from(signature, "base64url"));
    expect(ok).toBe(true);
  });

  it("reports an unreadable path as a configuration error naming the path", () => {
    // Not "unconfigured". A misconfigured instance that looks identical to one deliberately
    // left without a bank feed is the failure this whole session keeps running into.
    process.env.ENABLE_BANKING_APPLICATION_ID = APP_ID;
    process.env.ENABLE_BANKING_PRIVATE_KEY_FILE = path.join(dir, "does-not-exist.pem");

    expect(() => isEnableBankingConfigured()).toThrow(EnableBankingConfigError);
    expect(() => isEnableBankingConfigured()).toThrow(/does-not-exist\.pem/);
  });

  it("rejects an empty key file rather than reporting it configured", () => {
    process.env.ENABLE_BANKING_APPLICATION_ID = APP_ID;
    const empty = path.join(dir, "empty.pem");
    writeFileSync(empty, "   \n");
    process.env.ENABLE_BANKING_PRIVATE_KEY_FILE = empty;

    expect(() => isEnableBankingConfigured()).toThrow(/empty/i);
  });

  it("explains a key whose newlines were lost, rather than passing OpenSSL's wording on", () => {
    // `error:1E08010C:DECODER routines::unsupported` is what a PEM pasted into a single-line
    // field looks like, and it tells someone who has not seen it before nothing at all.
    process.env.ENABLE_BANKING_APPLICATION_ID = APP_ID;
    process.env.ENABLE_BANKING_PRIVATE_KEY = privateKey.replace(/\n/g, " ");

    expect(() => buildAuthJwt()).toThrow(EnableBankingConfigError);
    expect(() => buildAuthJwt()).toThrow(/newlines were probably lost/i);
  });
});

/**
 * `listInstitutions` had NO coverage until an empty picker in production sent five messages
 * back and forth to diagnose. The fixture below encodes the documented `{name, country}` shape
 * — Enable Banking's own sample addresses an ASPSP that way (`ASPSP_NAME`/`ASPSP_COUNTRY`) and
 * `pprint`s the /aspsps response without reading a field, so the RESPONSE shape is still an
 * inference rather than a recording. Same standing as `mapTransaction`'s fixtures below, and
 * replaced the same way: by `scripts/enablebanking-check.mjs` run against a real application.
 */
describe("listing institutions", () => {
  const aspsps = [
    { name: "Banco BPI", country: "PT" },
    { name: "Caixa Geral de Depósitos", country: "PT", logo: "https://example.invalid/cgd.png" },
    { name: "BBVA", country: "ES" },
    { name: "Nordea", country: "FI" },
    { name: "", country: "PT" },
  ];

  function respondWith(body: unknown, ok = true) {
    return vi.spyOn(globalThis, "fetch").mockResolvedValue({
      ok,
      status: ok ? 200 : 500,
      text: async () => JSON.stringify(body),
      json: async () => body,
    } as Response);
  }

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("returns only the requested country, and counts everything reachable", async () => {
    configure();
    respondWith({ aspsps });

    const listing = await enableBankingProvider.listInstitutions("pt");

    expect(listing.institutions.map((i) => i.name)).toEqual([
      "Banco BPI",
      "Caixa Geral de Depósitos",
    ]);
    // Counted BEFORE the filter. This is the whole point: 5 reachable, 2 here. Filtered, it
    // would restate institutions.length and answer nothing.
    expect(listing.totalAvailable).toBe(5);
  });

  it("reports zero reachable when the application can see nothing", async () => {
    // A sandbox application with no ASPSPs, or a production one not yet activated. The UI shows
    // a different message for this than for "reachable, none here", because the remedy differs.
    configure();
    respondWith({ aspsps: [] });

    const listing = await enableBankingProvider.listInstitutions("PT");
    expect(listing.institutions).toEqual([]);
    expect(listing.totalAvailable).toBe(0);
  });

  it("distinguishes reachable-but-elsewhere from reachable-nothing", async () => {
    // The case that actually happened: a sandbox application whose banks are Nordic, asked for
    // Portugal. Empty list, but NOT an empty provider — and saying "no banks in Portugal" points
    // at the country, which was never the cause.
    configure();
    respondWith({ aspsps: [{ name: "Nordea", country: "FI" }] });

    const listing = await enableBankingProvider.listInstitutions("PT");
    expect(listing.institutions).toEqual([]);
    expect(listing.totalAvailable).toBe(1);
  });

  it("drops a nameless ASPSP rather than offering a blank row", async () => {
    configure();
    respondWith({ aspsps });

    const listing = await enableBankingProvider.listInstitutions("PT");
    expect(listing.institutions.every((i) => i.name.length > 0)).toBe(true);
  });

  it("packs country and name into an id the consent flow can decode", async () => {
    configure();
    respondWith({ aspsps });

    const [first] = (await enableBankingProvider.listInstitutions("PT")).institutions;
    expect(decodeInstitutionId(first.id)).toEqual({ country: "PT", name: "Banco BPI" });
    expect(first.logoUrl).toBeUndefined();
  });

  it("survives a response with no aspsps key at all", async () => {
    configure();
    respondWith({});

    const listing = await enableBankingProvider.listInstitutions("PT");
    expect(listing).toEqual({ institutions: [], totalAvailable: 0 });
  });
});

/**
 * These fixtures encode assumptions about the transaction payload, NOT a recording. Enable
 * Banking's own published sample prints transactions without showing their shape, so the field
 * names come from their API reference and the sign convention is handled both ways rather than
 * guessed one way. `scripts/enablebanking-check.mjs` exists to replace this with a recording.
 */
describe("mapping a transaction", () => {
  const base: EnableBankingTransaction = {
    booking_date: "2026-08-01",
    transaction_amount: { amount: "750.00", currency: "EUR" },
  };

  it("treats CRDT as money in and reads the debtor as the counterparty", () => {
    const row = mapTransaction({
      ...base,
      credit_debit_indicator: "CRDT",
      debtor: { name: "Ana Silva" },
      debtor_account: { iban: "PT50000201239999999999999" },
      remittance_information: ["RENDA", "AGOSTO"],
    });

    expect(row?.amount).toBe(750);
    expect(row?.counterpartyName).toBe("Ana Silva");
    expect(row?.counterpartyIban).toBe("PT50000201239999999999999");
    // The array form is joined rather than dropped: PT and ES banks split references across it
    // about as often as they use a single string.
    expect(row?.reference).toBe("RENDA AGOSTO");
  });

  it("treats DBIT as money out and reads the creditor as the counterparty", () => {
    const row = mapTransaction({
      ...base,
      transaction_amount: { amount: "120.50", currency: "EUR" },
      credit_debit_indicator: "DBIT",
      creditor: { name: "EDP Comercial" },
      remittance_information: "FATURA LUZ",
    });

    expect(row?.amount).toBe(-120.5);
    expect(row?.counterpartyName).toBe("EDP Comercial");
    expect(row?.reference).toBe("FATURA LUZ");
  });

  it("normalises an amount whose sign contradicts the indicator", () => {
    // Some ASPSPs send a signed amount AND an indicator. The indicator is the authority; taking
    // the sign on trust would flip a payment into a charge, which mis-matches rent silently.
    const row = mapTransaction({
      ...base,
      transaction_amount: { amount: "-750.00", currency: "EUR" },
      credit_debit_indicator: "CRDT",
    });
    expect(row?.amount).toBe(750);
  });

  it("honours a signed amount when no indicator is present", () => {
    const row = mapTransaction({
      ...base,
      transaction_amount: { amount: "-42.00", currency: "EUR" },
    });
    expect(row?.amount).toBe(-42);
  });

  it("falls back to the value date when the booking date is absent", () => {
    const row = mapTransaction({
      transaction_amount: { amount: "10.00" },
      value_date: "2026-08-05",
    });
    expect(row?.bookingDate).toBe("2026-08-05");
  });

  it("drops a row with no amount or no date rather than importing a broken one", () => {
    // A fingerprint built from undefined would collide with every other broken row, quietly
    // deduping unrelated movements into one.
    expect(mapTransaction({ booking_date: "2026-08-01" })).toBeNull();
    expect(mapTransaction({ transaction_amount: { amount: "10.00" } })).toBeNull();
    expect(
      mapTransaction({ booking_date: "2026-08-01", transaction_amount: { amount: "abc" } }),
    ).toBeNull();
  });

  it("never takes the owner's own side as the payer of money coming in", () => {
    // The creditor of money in is the owner's account: "JOSE ... CS" is not who paid the rent.
    const row = mapTransaction({
      ...base,
      credit_debit_indicator: "CRDT",
      creditor: { name: "Account Holder" },
      creditor_account: { iban: "PT50000000000000000000001" },
      remittance_information: ["TRF DE ANA COSTA"],
    });
    expect(row?.counterpartyName).toBeUndefined();
    expect(row?.counterpartyIban).toBeUndefined();
    expect(row?.reference).toBe("TRF DE ANA COSTA");
  });

  it("nor as the payee of money going out", () => {
    const row = mapTransaction({
      ...base,
      credit_debit_indicator: "DBIT",
      debtor: { name: "Account Holder" },
      debtor_account: { iban: "PT50000000000000000000001" },
    });
    expect(row?.counterpartyName).toBeUndefined();
    expect(row?.counterpartyIban).toBeUndefined();
  });
});

describe("completing a consent", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function sessionReply(body: unknown) {
    return vi.spyOn(globalThis, "fetch").mockResolvedValue({
      ok: true,
      status: 200,
      text: async () => JSON.stringify(body),
      json: async () => body,
    } as Response);
  }

  const account = {
    uid: "uid-1",
    account_id: { iban: "PT50000201231234567890154" },
    currency: "EUR",
    name: "Conta",
  };

  it("returns the session id, which is the consent's id at Enable Banking", async () => {
    configure();
    sessionReply({ session_id: "sess-123", accounts: [account] });

    const grant = await enableBankingProvider.completeConsent({
      providerRef: null,
      callbackParams: { code: "code-1" },
    });

    expect(grant.providerRef).toBe("sess-123");
    expect(grant.accounts).toHaveLength(1);
  });

  it("returns no consent id when the reply carries none", async () => {
    configure();
    sessionReply({ accounts: [account] });

    const grant = await enableBankingProvider.completeConsent({
      providerRef: null,
      callbackParams: { code: "code-1" },
    });

    expect(grant.providerRef).toBeNull();
  });
});

describe("revoking a consent", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function reply(status: number, body = "", contentType = "") {
    const json = vi.fn(async () => {
      throw new Error("the body must never be parsed as a whole");
    });
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue({
      ok: status >= 200 && status < 300,
      status,
      headers: new Headers(contentType ? { "content-type": contentType } : {}),
      text: async () => body,
      json,
    } as unknown as Response);
    return { fetchSpy, json };
  }

  it("sends a signed DELETE for the session, with a timeout", async () => {
    configure();
    const { fetchSpy } = reply(204);

    await enableBankingProvider.revokeConsent({ providerRef: "sess/1" });

    const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://api.enablebanking.com/sessions/sess%2F1");
    expect(init.method).toBe("DELETE");
    expect(new Headers(init.headers).get("Authorization")).toMatch(/^Bearer /);
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it("counts any 2xx as revoked, and never parses an empty reply", async () => {
    configure();
    const { json } = reply(204);
    await expect(enableBankingProvider.revokeConsent({ providerRef: "s" })).resolves.toBe(
      "revoked",
    );
    expect(json).not.toHaveBeenCalled();

    reply(200, '{"message":"OK"}', "application/json");
    await expect(enableBankingProvider.revokeConsent({ providerRef: "s" })).resolves.toBe(
      "revoked",
    );
  });

  it("reads 404 and 410 as already gone", async () => {
    configure();
    reply(404);
    await expect(enableBankingProvider.revokeConsent({ providerRef: "s" })).resolves.toBe(
      "already_gone",
    );
    reply(410);
    await expect(enableBankingProvider.revokeConsent({ providerRef: "s" })).resolves.toBe(
      "already_gone",
    );
  });

  it("fails on 401 and 403: a wrong key or a blocking proxy proves nothing about the session", async () => {
    configure();
    reply(403, "<html>blocked by proxy</html>", "text/html");
    const refused = enableBankingProvider.revokeConsent({ providerRef: "s" });
    await expect(refused).rejects.toThrow("HTTP 403");
    await expect(refused).rejects.not.toThrow(/blocked by proxy/);

    reply(401);
    await expect(enableBankingProvider.revokeConsent({ providerRef: "s" })).rejects.toThrow(
      "HTTP 401",
    );
  });

  it("names a JSON error code, but never echoes the body", async () => {
    configure();
    reply(422, '{"code":"SESSION_CLOSED","message":"secret detail"}', "application/json");

    const refused = enableBankingProvider.revokeConsent({ providerRef: "s" });
    await expect(refused).rejects.toThrow("HTTP 422, SESSION_CLOSED");
    await expect(refused).rejects.not.toThrow(/secret detail/);
  });

  it("fails on a server error and on a network error", async () => {
    configure();
    reply(500);
    await expect(enableBankingProvider.revokeConsent({ providerRef: "s" })).rejects.toThrow(
      "HTTP 500",
    );

    vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("fetch failed"));
    await expect(enableBankingProvider.revokeConsent({ providerRef: "s" })).rejects.toThrow(
      "fetch failed",
    );
  });
});

/**
 * What a Portuguese bank needs that a first cut did not give it: the company login, a consent no
 * longer than the bank grants, a lower bound on history, and an answer when it grants nothing.
 */
describe("connecting a bank with two logins", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function replies(...bodies: unknown[]) {
    const spy = vi.spyOn(globalThis, "fetch");
    for (const body of bodies) {
      spy.mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () => JSON.stringify(body),
        json: async () => body,
      } as Response);
    }
    return spy;
  }

  const bcp = {
    name: "Millennium BCP",
    country: "PT",
    psu_types: ["personal", "business"],
    maximum_consent_validity: 30 * 24 * 60 * 60,
  };

  it("offers the personal and the business login as two entries", async () => {
    configure();
    replies({ aspsps: [bcp, { name: "Banco BPI", country: "PT" }] });

    const { institutions } = await enableBankingProvider.listInstitutions("PT");

    expect(institutions.map((i) => [i.name, i.psuType])).toEqual([
      ["Millennium BCP", "personal"],
      ["Millennium BCP", "business"],
      ["Banco BPI", undefined],
    ]);
    // The personal id is the id a connection made before stored, so its renewal still decodes.
    expect(institutions[0].id).toBe("PT:Millennium BCP");
    expect(decodeInstitutionId(institutions[1].id)).toEqual({
      country: "PT",
      name: "Millennium BCP",
      psuType: "business",
    });
  });

  it("asks for the business login, and no longer a consent than the bank grants", async () => {
    configure();
    const fetchSpy = replies({ aspsps: [bcp] }, { url: "https://bank.example/auth" });

    const before = Date.now();
    const link = await enableBankingProvider.createConsentLink({
      institutionId: encodeInstitutionId("PT", "Millennium BCP", "business"),
      redirectUrl: "https://situs.example/api/bank/connections/callback",
      reference: "ref-1",
      accessValidForDays: 90,
    });

    const [, init] = fetchSpy.mock.calls[1];
    const sent = JSON.parse(String((init as RequestInit).body)) as {
      psu_type: string;
      aspsp: { name: string; country: string };
      access: { valid_until: string };
    };
    expect(sent.psu_type).toBe("business");
    expect(sent.aspsp).toEqual({ name: "Millennium BCP", country: "PT" });
    const validFor = new Date(sent.access.valid_until).getTime() - before;
    expect(validFor).toBeLessThanOrEqual(30 * 24 * 60 * 60 * 1000);
    expect(validFor).toBeGreaterThan(29 * 24 * 60 * 60 * 1000);
    expect(link.expiresAt?.toISOString()).toBe(sent.access.valid_until);
  });

  it("uses the only login a business-only bank has", async () => {
    configure();
    const fetchSpy = replies(
      { aspsps: [{ name: "Empresa Bank", country: "PT", psu_types: ["business"] }] },
      { url: "https://bank.example/auth" },
    );

    await enableBankingProvider.createConsentLink({
      institutionId: encodeInstitutionId("PT", "Empresa Bank"),
      redirectUrl: "https://situs.example/cb",
      reference: "ref-1",
    });

    const sent = JSON.parse(String((fetchSpy.mock.calls[1][1] as RequestInit).body)) as {
      psu_type: string;
    };
    expect(sent.psu_type).toBe("business");
  });

  it("names the bank's refusal, and an empty grant, so the owner can act on them", async () => {
    configure();
    await expect(
      enableBankingProvider.completeConsent({
        providerRef: null,
        callbackParams: { error: "access_denied", error_description: "Cancelled by user" },
      }),
    ).rejects.toMatchObject({
      reason: "bank_refused",
      message: expect.stringContaining("access_denied: Cancelled by user"),
    });

    replies({ session_id: "sess-1", accounts: [] });
    await expect(
      enableBankingProvider.completeConsent({ providerRef: null, callbackParams: { code: "c" } }),
    ).rejects.toMatchObject({ reason: "no_accounts" });
  });
});

describe("fetching transactions", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function pages(...bodies: unknown[]) {
    const spy = vi.spyOn(globalThis, "fetch");
    for (const body of bodies) {
      spy.mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () => JSON.stringify(body),
        json: async () => body,
      } as Response);
    }
    return spy;
  }

  const booked = {
    booking_date: "2026-11-02",
    transaction_amount: { amount: "750.00", currency: "EUR" },
    credit_debit_indicator: "CRDT",
    status: "BOOK",
  };

  it("reads a first sync from 90 days back with the longest strategy", async () => {
    configure();
    const spy = pages({ transactions: [booked] });

    const rows = await enableBankingProvider.fetchTransactions("acc-1");

    const url = new URL(String(spy.mock.calls[0][0]));
    expect(url.searchParams.get("strategy")).toBe("longest");
    const from = new Date(`${url.searchParams.get("date_from")}T00:00:00Z`).getTime();
    expect(Date.now() - from).toBeGreaterThan(89 * 24 * 60 * 60 * 1000);
    expect(Date.now() - from).toBeLessThan(92 * 24 * 60 * 60 * 1000);
    expect(rows).toHaveLength(1);
  });

  it("keeps paging through an empty page, and skips a pending movement", async () => {
    configure();
    const spy = pages(
      { transactions: [], continuation_key: "k1" },
      { transactions: [{ ...booked, status: "PDNG" }, booked], continuation_key: "k2" },
      { transactions: [booked] },
    );

    const rows = await enableBankingProvider.fetchTransactions("acc-1", new Date("2026-11-01"));

    expect(spy).toHaveBeenCalledTimes(3);
    expect(new URL(String(spy.mock.calls[2][0])).searchParams.get("continuation_key")).toBe("k2");
    expect(new URL(String(spy.mock.calls[2][0])).searchParams.get("date_from")).toBe("2026-11-01");
    expect(rows).toHaveLength(2);
  });

  it("stops when the bank hands back a key it already gave", async () => {
    configure();
    const spy = pages(
      { transactions: [booked], continuation_key: "same" },
      { transactions: [], continuation_key: "same" },
    );

    await enableBankingProvider.fetchTransactions("acc-1", new Date("2026-11-01"));

    expect(spy).toHaveBeenCalledTimes(2);
  });

  it("names the bank's error code when a read is refused", async () => {
    configure();
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce({
      ok: false,
      status: 422,
      headers: new Headers({ "content-type": "application/json" }),
      text: async () => JSON.stringify({ code: "WRONG_TRANSACTIONS_PERIOD", message: "x" }),
    } as Response);

    await expect(enableBankingProvider.fetchTransactions("acc-1")).rejects.toThrow(
      "HTTP 422, WRONG_TRANSACTIONS_PERIOD",
    );
  });
});
