# Data protection

A record of processing activities in the shape Article 30 asks for, plus the security measures
behind it. Written from the code, and pointing at the code wherever a number would otherwise
rot in prose.

**Scope.** This describes a single self-hosted Situs instance. There is one account; the
operator is the controller and, in the ordinary case, also the only data subject with an
account. The people whose data is processed are mostly _other_ people — tenants, owners, and
the counterparties on bank movements — which is why this document exists at all.

**Status.** Kept current with the code. If something here disagrees with the code, the code is
right and this is a bug. `docs:check` enforces that this file stays reachable, and
`scripts/check-docs.js` carries retired-claim guards for the statements this replaced.

---

## 1. Controller and contact

|                         |                                                                                                                      |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------- |
| Controller              | The operator of the instance                                                                                         |
| Data protection contact | `DATA_PROTECTION_EMAIL` (see `.env.example`), published on `/privacy`                                                |
| Supervisory authorities | CNPD (Portugal)                                                                                                      |
| DPO                     | Not appointed. Article 37 does not require one here: no large-scale monitoring, no large-scale special-category data |

No DPIA has been carried out. Article 35 triggers on large-scale or systematic processing;
a single landlord's own portfolio is neither. That judgement should be revisited if Situs is
ever offered to other people.

## 2. Processing activities

| Activity                            | Purpose                                     | Lawful basis                                         |
| ----------------------------------- | ------------------------------------------- | ---------------------------------------------------- |
| Property, unit and building records | Managing the portfolio                      | Legitimate interest (Art. 6(1)(f))                   |
| Tenant and lease records            | Performing the tenancy agreement            | Contract (Art. 6(1)(b))                              |
| Rent ledger, receipts, allocations  | Recording rent due and paid                 | Contract; legal obligation for the fiscal parts      |
| Bank movement ingestion (PSD2)      | Reconciling rent against bank credits       | Consent, given at the bank under PSD2 (Art. 6(1)(a)) |
| Fiscal filing (AT rent receipts)    | Statutory rent-income reporting             | Legal obligation (Art. 6(1)(c))                      |
| Transactional email                 | Rent reminders, lease-expiry alerts         | Contract; legitimate interest                        |
| Audit log                           | Accountability (Art. 5(2)), fraud detection | Legal obligation; legitimate interest                |

**No special-category data** (Art. 9) is processed by design. Nothing asks for health, beliefs,
biometrics or the rest. Free-text fields — a bank remittance line, a receipt note — could
contain anything a person typed, which is a reason to keep them no longer than needed rather
than a reason to treat the app as processing Article 9 data.

**No automated decision-making with legal effect** (Art. 22). Bank matching scores a movement
against a lease and, above 0.85, creates a draft receipt, unless a payment the owner recorded by
hand already looks like it; otherwise a human decides. An account the owner confirmed for a tenant
reaches 0.85 with the rent alone: the owner's own standing instruction, which they can withdraw from
the tenant, and which allocates no other amount. Nothing terminates a tenancy or refuses anyone
anything.

## 3. Categories of data

Fields marked **encrypted** are AES-256-GCM at rest (`lib/utils/pii-encryption.ts`).

### Via the Prisma extension

`PII_FIELDS` declares what the extension encrypts on write and decrypts on read. It is applied
where the client is built (`lib/services/database/database.ts`), so the encryption is
transparent rather than per-call-site:

| Model             | Encrypted fields                           |
| ----------------- | ------------------------------------------ |
| `Owner`           | `taxIdentificationNumber`, `phone`         |
| `Tenant`          | `phone`, `taxId`, `idDocument`             |
| `LeaseParty`      | `taxId`, `idDocument`                      |
| `PayerName`       | `name`                                     |
| `PayerAccount`    | `holderName`                               |
| `BankTransaction` | `counterpartyName`, `reference`, `rawData` |

A movement's payer and text are read decrypted by matching and the screens, never searched in a
query. Values an earlier version stored in clear are encrypted at every start
(`lib/services/bank/payer-text-encryption.ts`), and the file is rebuilt so the clear values do not
linger in its free pages.

`LeaseParty` holds a lease's co-tenants and guarantors. The extension transforms only the fields
of the model a query names: a nested `create` or `include` passes through it untouched. So a
model in this table is written and read through its own delegate, as `LeaseParty` is
(`lib/services/database/lease-parties.ts`), never nested under another.

### Encrypted at the call site

Four fields are deliberately **not** in `PII_FIELDS`. For the two bank fields the distinction
is load-bearing: `/api/debug/db` reads through the extension, so adding `BankAccount.iban` to
that list would make the debug endpoint start returning it in plaintext. The contract is bytes
rather than text, and too large to decrypt on every lease read. The AT login must never be
returned by any read at all.

| Model                   | Field              | Handling                                                                                                                            |
| ----------------------- | ------------------ | ----------------------------------------------------------------------------------------------------------------------------------- |
| `BankAccount`           | `iban`             | Encrypted in `lib/services/bank/consent.ts`, **never decrypted**. Matching uses `ibanHash` (keyed, below); display uses `ibanLast4` |
| `BankTransaction`       | `counterpartyIban` | Encrypted in `lib/services/bank/import.ts`. Matching uses `counterpartyIbanHash` (keyed, below)                                     |
| `Lease`                 | `contractFile`     | The signed contract PDF. Encrypted and decrypted only in `app/api/leases/[id]/contract/route.ts` (`encryptFile`)                    |
| `TaxAuthorityConnector` | `credentialsRef`   | The AT Portal sub-user and password. Only `lib/services/tax/at-connection.ts` reads it; never returned                              |

**The IBAN hashes are keyed.** `ibanHash`, `counterpartyIbanHash`, `PayerAccount.ibanHash`, the value
of an `iban_hash` reconciliation rule and the movement `fingerprint` that contains one used to be a plain
SHA-256 of the IBAN. A Portuguese IBAN has about a billion candidates per bank and branch, so anyone
holding a copy of the database could hash them all and read the numbers back, which undid the
encryption of `iban` beside them. A hash is pseudonymisation (art. 4(5), recital 26) only while what
reverses it is kept apart from it. The stored value is now `v2:` + HMAC-SHA256 of that hash under a key
derived with HKDF from `PII_ENCRYPTION_KEY` (`lib/utils/iban-hash.ts`): the key lives in the
environment, not in the file, and the same IBAN still gives the same value, which is all matching reads.
It is still personal data, as pseudonymised data is. Values stored before are converted at every start
without reading any IBAN (`lib/services/bank/iban-hash-migration.ts`), so a backup restored from before
is converted at the next start, and the replaced values are cleared from the file. **A backup taken before
the upgrade still holds the plain hashes**: treat it as holding IBANs. **Changing `PII_ENCRYPTION_KEY` changes every hash**: nothing recognises
a known account, and a movement fetched again can be imported twice, until the old key is back (the
encryption has no rotation either). Admin › Status says when plain hashes remain under a key, and when
keyed ones are stored and the key is gone. An instance with no key keeps plain hashes, as it keeps
plaintext IBANs.

The contract names every party with their NIF, which is why it is encrypted like the columns
that hold those NIFs. Its route is the only reader: the Prisma client leaves the column out of
every other lease query (`omit` in `lib/services/database/database.ts`). A contract uploaded
before encryption still downloads, and `scripts/backfill-pii-encryption.js` encrypts it.

### Personal data held in plaintext

Recorded here deliberately rather than left implicit:

| Model                  | Field              | Why                                                                                                       |
| ---------------------- | ------------------ | --------------------------------------------------------------------------------------------------------- |
| `Tenant`, `Owner`      | `name`, `email`    | Needed for search, sorting and sending mail; encrypting would break every list view                       |
| `LeaseParty`           | `name`             | Shown on the lease beside the main tenant; the NIF beside it is encrypted                                 |
| `BankAccount`          | `ibanLast4`        | Four digits, displayed so a human can tell two accounts apart                                             |
| `PayerAccount`         | `ibanHash`         | A keyed hash of the IBAN of an account the owner confirmed pays this tenant: all matching reads of it     |
| `PayerAccount`         | `ibanLast4`        | Four digits, so the owner can tell two remembered accounts apart on the tenant                            |
| `AccessInvitation`     | `email`            | An invited person's email, until they create the account. Lapses in 30 days; masked in the audit trail    |
| `BankConnection`       | `label`            | Shown instead of the bank's name. **Free text: may contain anything the owner typed**                     |
| `Passkey`              | `name`             | What the owner called the device ("Pixel 9"), shown in Settings; see the paragraph below                  |
| `UserSettings`         | `residenceCountry` | The owner's country of tax residence, as a two-letter code, shown under their name in the side bar        |
| `Property`, `Building` | address fields     | Personal data where a tenant lives there; core to the product                                             |
| `Document`             | receipt archives   | The PDF kept when a receipt is emitted: the tenant's name, the property's address and the amount, on disk |

A `Passkey` row also holds the **public** half of a passkey and its credential id. The private key never
leaves the person's device, so nothing stored can sign in as them, and the row is not encrypted. It goes with
the account, or when the authenticator app is turned off.

`BankTransaction.rawData` preserves the imported row for re-matching, with the IBAN stripped
before it is written (`redactRowForStorage`, `lib/services/bank/rows.ts`). It previously stored
the row verbatim, which meant the IBAN was written encrypted into its own column and again in
clear here.

## 4. Recipients

A self-hosted instance shares data with a service only when that service is configured.

| Recipient      | Receives                                                                                          | When                           | Location     |
| -------------- | ------------------------------------------------------------------------------------------------- | ------------------------------ | ------------ |
| Enable Banking | Bank authorisation; returns account and transaction data                                          | Only where a bank is connected | EEA          |
| Brevo          | Recipient address and message body of transactional mail we send                                  | Only where email is configured | France (EEA) |
| Portuguese AT  | Test service only: the Portal login, receipt numbers to fetch, and the receipts the owner tests   | On a check, a fetch or a test  | Portugal     |
| OpenStreetMap  | A property's street, postal code and city (Nominatim); the browser's map tiles for the area shown | Property form, Portfolio map   | UK / EU      |

**OpenStreetMap** places properties on the Portfolio map. The server asks its geocoder, Nominatim,
for the coordinates of a property that has an address and none (`lib/services/geocoding/`); the
request carries the street, postal code and city, never a name, NIF or rent. The property form asks
Nominatim from the browser as the owner types an address. The map's tiles are fetched by the browser
from OpenStreetMap's tile servers, which see the viewer's IP address and the area on screen.

**Filings to AT are still simulated.** In the test mode Situs reaches only AT's test service,
where nothing counts. There it does three things:

- checks the Portal sub-user's login, sent encrypted as AT requires;
- fetches a receipt the owner asks for by its contract and receipt numbers;
- sends the rent months of the receipts the owner tests from Finance › Reports, one request per
  month (`lib/tax/at/receipt-request.ts`).

A test request carries the lease's AT contract number, the issuer's NIF, every landlord's NIF, and
each tenant's NIF, or identity document and country. A guarantor is never on it. It also carries
the period, the amount and the date the money arrived. Names stay in Situs. A test records nothing
on the receipt; the submission log and the audit trail note that it went.

**Enable Banking is the licensed AISP**, which is why the instance needs no PSD2 licence and no
eIDAS certificate. Access is read-only account information: account details and transactions.
There is no payment-initiation scope anywhere in the adapter, and adding one would be a
different regulatory undertaking. When the owner renews, disconnects or removes a connection,
Enable Banking is asked to end the consent it replaces; the request carries only that session's
id, which Situs keeps on the server and never sends to a browser.

**Third-country transfers.** None are intended, and none are made under the default
configuration: Enable Banking and Brevo both operate in the EEA. Mail moved from
SendGrid to Brevo partly for this reason — SendGrid's region depended on the account, so the
transfer basis was the operator's to establish. It no longer is.

That holds only for the default. The transport is plain SMTP, so an operator who points
`SMTP_HOST` at a non-EEA provider reintroduces the question, and it becomes theirs to answer.

## 5. Retention

Derived from `RETENTION_DAYS` in `lib/services/data-retention.ts` rather than restated, so the
schedule cannot drift from the code that applies it. An invitation lapses after `INVITATION_DAYS`
(`lib/services/auth/sign-up.ts`), and the run deletes the lapsed ones.

| Data                        | Period   | Note                                               |
| --------------------------- | -------- | -------------------------------------------------- |
| Audit log                   | 7 years  | While the account exists; erased with it           |
| Email delivery log          | 2 years  | Operational; deleted at once with the account      |
| Read in-app notifications   | 1 year   | Unread ones are kept                               |
| Unreconciled bank movements | 2 years  | Matches the 730 days of history a consent requests |
| Bank sync jobs              | 2 years  | Operational log of an import run                   |
| Abandoned consent attempts  | 24 hours | Each holds a live consent reference until reaped   |
| Unused invitations          | 30 days  | Held for someone who may never sign in             |

Three rules that are not simply "delete old things":

- **Reconciled bank movements are not deleted on this schedule.** A matched movement is the
  provenance of a `Receipt`, and fiscal records outlive two years. It follows the
  retention of the receipt it evidences.
- **Consent reaping only touches connections holding no accounts.** Deleting a `BankConnection`
  cascades to `BankAccount` and `BankTransaction`, so the guard is on both status and emptiness.
- **Remembered payer accounts are not on this schedule.** A `PayerAccount` belongs to a tenant: it
  goes when the tenant does, or when the owner forgets it on the tenant's Payments tab.
- **An invitation goes with the account it makes.** It is deleted in the transaction that creates
  the account, or by the owner withdrawing it; one that lapsed unused is removed by the daily run.

**Nothing runs on a schedule until `CRON_SECRET` is set** and something calls
`/api/cron/data-retention`; the endpoint returns 503 until then. An instance that has never set
it is retaining everything, whatever this table says.

Account deletion is immediate and complete. There is no grace period and no soft delete.

## 6. Data subject rights

| Right                                 | How                                          | Where                        |
| ------------------------------------- | -------------------------------------------- | ---------------------------- |
| Access (Art. 15)                      | JSON export of every relation on the account | `POST /api/user/export-data` |
| Portability (Art. 20)                 | Same export, machine-readable                | as above                     |
| Erasure (Art. 17)                     | Immediate, on this instance                  | `POST /api/user/delete-data` |
| Rectification (Art. 16)               | Edit in the app                              | —                            |
| Restriction / objection (Art. 18, 21) | By arrangement with the operator             | —                            |

Erasure is refused for one account: the only administrator, while other accounts remain (409
`last_admin`). Deleting it would leave accounts with nobody to administer them, so someone else is made
an administrator first (Admin › Access). The last account of all can always be deleted, which returns
the instance to its first sign-in.

What erasure removes: the account and every row that cascades from it (the audit entries it made among
them: the audit log is not kept after the account, whatever its 7-year ceiling), **and three things that do not
cascade**, which are removed with it. The email log keeps its rows when an account goes (each holds a
recipient address), so they are deleted in the same transaction as the account. A bank consent stays
live at the bank until it lapses, so each is revoked once the account is gone, and the answer says how
many the bank would not end, for the holder to end at their bank. The files stored for the account
(receipt archives: a tenant's name, address and amount) are removed from disk. A refused deletion
changes none of it.

What it cannot reach, and the holder should know: records held by others on the strength of what was
sent them (a receipt already filed with the Tax Authority; the bank's own record of a consent;
the delivery log of the mail provider), email log rows that were never linked to an account (a
delivery report that arrived for an address the instance could not tie to one, which the retention
job removes after two years), and any backup you took yourself (there are no scheduled
ones).

The export is **derived from the Prisma schema** (`lib/services/gdpr/export-scope.ts`), not from
a hand-written list, so a relation added to `User` is exported the day it exists. It previously
listed eleven relations against a model with thirty-five.

The export is **readable**. It reads every relation nested under the user, and the PII extension
decrypts only the model a query names, so each relation is decrypted with the `PII_FIELDS` of the
model it holds (`decryptExportedRelations`). Until that existed, every NIF and phone number reached
the file as ciphertext. The IBANs encrypted at the call site (§3) stay as stored, as they do
everywhere else in the app.

Two relations are excluded, and the export says so in its own payload: `accounts` and `sessions`
hold NextAuth OAuth and session tokens. Those are login credentials rather than information
about the subject, and a downloadable file containing them would be a security risk to the
person who downloaded it.

**A tenant is not an account holder.** Tenants have no login and no view of their own records. A
subject access request from a tenant is handled by the operator by hand; there is no self-service
export for them. That is a reasonable position for a single
instance and would need revisiting if Situs were offered as a service.

## 7. Security measures

| Measure                                                                         | Where                                                                                                                             |
| ------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| AES-256-GCM at rest for the fields in §3                                        | `lib/utils/pii-encryption.ts`                                                                                                     |
| Keyed hashes of IBANs, so the matching columns cannot be reversed from the file | `lib/utils/iban-hash.ts` (HMAC under a key derived from `PII_ENCRYPTION_KEY`); converted at start by `iban-hash-migration.ts`     |
| Refuses to start in production without `PII_ENCRYPTION_KEY`                     | `instrumentation.ts` runs `lib/utils/env.ts` at startup; `encryptPII` returns plaintext without a key                             |
| Per-request CSP nonce, HSTS, frame/content-type/referrer/permissions policies   | `proxy.ts`, on every response                                                                                                     |
| `userId` scoping on API routes                                                  | `requireAuth` / `requireOwnerAccess`                                                                                              |
| Rate limiting                                                                   | `lib/utils/rate-limit.ts` (`withRateLimit`) and `lib/middleware/rate-limit.ts` (TOTP verify) — `docs/SECURITY.md`                 |
| Registration closed by default                                                  | `lib/services/auth/registration.ts` — the first account owns the instance; another email is refused unless allowlisted or invited |
| Audit trail on workflow mutations                                               | `lib/services/audit-log.ts`, `AuditLog`                                                                                           |
| Debug endpoints restricted in production                                        | `/api/debug/db` and `/api/debug/db/seed` return 403; `/api/debug/db/init` needs a session and `INIT_SECRET` (`docs/SECURITY.md`)  |
| Bank consent references                                                         | 256-bit random, user-scoped, constant-time compared, single-use, dropped once spent, lapsing after 24 hours                       |
| Private key handling                                                            | Enable Banking RSA key mounted as a file (`ENABLE_BANKING_PRIVATE_KEY_FILE`), keeping it out of `/proc/<pid>/environ`             |
| AT connection                                                                   | Mutual TLS with the certificate AT signed and its mounted key; the Portal password is sent AES-encrypted per request              |

**Backups are the operator's responsibility.** `docs/DATABASE_STRATEGY.md` describes them; nothing
in the application schedules one. Availability and restorability (Art. 32(1)(c)) are not provided by the application.

## 8. Breach response

No formal procedure is defined, which is honest rather than ideal for a single-operator
instance. The 72-hour notification duty under Article 33 still applies. The material that would
be needed is available: the audit trail records workflow mutations with actor and resource, and
the structured JSON logs cover the application side (`/api/monitoring/errors` answers only in
development).

---

## Known gaps

Listed rather than left for a reader to discover.

- **No breach-response procedure**, per §8.
- **No scheduled backups**, per §7.
- **Tenant subject-access is manual**, per §6.
- **`BankTransaction.reference` is free text held in plaintext** for two years. It is read by
  the matching engine, so encrypting it would cost the reference-month parsing that makes
  matching work. The mitigation is the retention period, not the storage.
- **The SMTP host is not constrained** to the EEA. The default (Brevo) is French, but nothing
  stops `SMTP_HOST` pointing elsewhere, and the app does not check.
