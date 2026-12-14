# Situs — Claude Code Context

## Project

Situs — **Situs // Sovereign Capital System** — is self-hosted property management for landlords
and property managers in **Portugal**. The product is one loop: bank movement → match →
allocate → receipt → tax filing → audit trail. Around it sit the records the loop runs on
(properties, buildings, owners, tenants, leases, expenses) and the compliance substrate (PII
encryption, GDPR export and retention, the Article 30 record, the legal pages). It is one owner's
instance, shared with co-owners, not a product to sell: there is no billing and no landing page, and
rent reaches the ledger as a matched bank movement, never as a card payment.

The version lives in `package.json`. Never copy it into prose.

## Tech Stack

| Layer      | Technology                                      |
| ---------- | ----------------------------------------------- |
| Framework  | Next.js 16 (App Router, TypeScript strict)      |
| Database   | Prisma ORM + SQLite (via better-sqlite3)        |
| Auth       | NextAuth.js v4 (Google OAuth + credentials)     |
| UI         | shadcn/ui + Tailwind CSS v4 + Radix UI + Framer |
| Validation | Zod v4                                          |
| Email      | SMTP (Brevo by default; any provider)           |
| Testing    | Vitest (unit/integration) + Playwright (E2E)    |
| i18n       | next-intl (PT / EN / ES / IT)                   |
| Deploy     | Docker / TrueNAS SCALE (Custom App)             |

## Key Commands

```bash
npm run dev            # Start dev server on http://localhost:3000
npm test               # Vitest unit/integration suite
npm run lint           # ESLint with --max-warnings=0 (CI gate)
npm run type-check     # tsc --noEmit
npm run hygiene        # docs, i18n, colour, currency, CSS, action, version and branch checks
npm run verify:ci      # type-check + lint + format:check + hygiene + security:audit + test
npm run audit:local    # mobile/desktop audit against a disposable app (see Responsive rules)
npm run graph          # install graphify if missing and rebuild the code graph (see graphify)

npx prisma db push     # Push schema changes to SQLite
npx prisma generate    # Regenerate the Prisma client after schema changes
```

## graphify: query the code graph before reading files

`graphify-out/graph.json` is a knowledge graph of this repository's code (files, functions,
components, who imports and calls whom), built locally with tree-sitter by
[graphify](https://github.com/Graphify-Labs/graphify) — code only, no LLM, nothing leaves the
machine. It exists to spend fewer tokens: a query returns the few files and lines that matter.

- Before the first grep or file read for a question about the code, ask the graph:
  `graphify query "<question>"`, `graphify explain "<symbol or file>"`,
  `graphify path "<A>" "<B>"`. Then read only the lines it points to. Put this rule in any
  subagent prompt that explores code.
- `graphify-out/GRAPH_REPORT.md` is the broad map (most-connected nodes, communities); read it for
  an architecture question, not by default.
- It is gitignored and kept current where it is used: a cloud session's start hook builds it
  (`.claude/hooks/session-start.sh`), `.husky/post-commit`, `post-merge` and `post-checkout`
  rebuild it in the background once graphify is installed, and `npm run graph` does it by hand.
  `scripts/graphify.sh` pins the version and installs it into a private venv linked at
  `~/.local/bin/graphify`. After a large edit, `npm run graph` before querying again.
- `.claude/settings.json` runs graphify's own PreToolUse hook (`hook-guard`), which reminds an
  agent about the graph before a search or a file read; it does nothing when graphify is missing.
- The graph knows code, not prose: docs, schema comments and this file are still read directly.

## Architecture

### Directory Layout

```
app/
  api/                  # Route handlers, one folder per domain — list: find app/api -name route.ts
  [locale]/(main)/      # Owner-facing pages (locale-prefixed)
components/             # Shared React components
lib/
  types.ts              # Core entity types; domain types sit beside their code
                        #   (e.g. lib/services/allocation/types.ts)
  contexts/             # AppState (app-reducer.ts) and AppContext (app-context.tsx)
  services/
    database/database.ts  # getPrismaClient() — the Prisma singleton, PII extension applied
    allocation/         # Pure reference-month waterfall engine + Prisma orchestration
    matching/           # Pure bank-movement-to-lease confidence scoring engine
    bank/               # Import pipeline: fingerprint dedupe + matching; live provider sync
      providers/        # PSD2 provider contract + registry + Enable Banking adapter + test fake
    receipts/           # Receipt document-lifecycle state machine + orchestration
    tax/                # Tax connector find-or-create + submission-log service
  tax/connectors/       # The AT connector's key (pt-at.ts), its modes and how they are shown
  tax/at/               # AT's webservice client: WS-Security header, SOAP, mutual TLS, files
  design/country-themes.ts  # PT/EU theme table
prisma/schema.prisma    # Database schema — source of truth
messages/               # en.json, pt.json, es.json, it.json
tests/                  # Cross-cutting contract tests; unit tests sit next to their source
e2e/                    # Playwright E2E tests
```

### Key Patterns

- **Tenant modal**: the 4-zone pattern — Status+Health / Primary Action / Issues Panel / Tabbed
  info (`tenant-detail-modal.tsx`). Property and Building have no modal: detail overlays open from
  any page with `?detail=<type>:<id>` (`components/shared/entity-detail-route-client.tsx`).
- **AppState**: `lib/contexts/app-reducer.ts` holds buildings, properties, tenants, receipts,
  owners, expenses and leases; `app-context.tsx` composes it with `use-app-data.ts`,
  `use-entity-actions.ts` and `create-entity-actions.ts`. Mutate through the typed actions
  (`addProperty`, `updateTenant`, …). Bank, tax and ledger data are fetched by their own
  components and never live in AppState.
- **API routes**: one folder per domain under `app/api/`. Validate with Zod, check the NextAuth
  session before touching the database. Read a body with `readJson` (or `parseJsonBody`, when the
  schema is all a handler needs) from `lib/utils/error-handling.ts`: a body that is not JSON is a 400,
  and a bare `request.json()` answers it 500. A handler that reads fields off the body before a
  schema sees it takes `readJsonObject`, since JSON `null` would crash it.
  `app/api/json-body-status.test.ts` refuses both mistakes.
- **Compliance**: Portugal's rent receipts reach Finanças through AT's webservice only (see Tax
  connectors). Tax logic lives in `lib/tax/` and `lib/services/tax/`. There is no Modelo 44 path.
- **PII encryption**: AES-256-GCM via `lib/utils/pii-encryption.ts`, keyed off
  `PII_ENCRYPTION_KEY`. `PII_FIELDS` lists the fields the Prisma extension (applied in
  `lib/services/database/database.ts`) encrypts on write and decrypts on read — **not** every
  encrypted field. A movement's payer and text (`BankTransaction.counterpartyName`, `reference`,
  `rawData`, where Millennium BCP names the payer) and `PayerAccount.holderName` are in it, so they
  are read decrypted and never searched in a query (a test finds a movement by reading it); values
  stored in clear before are encrypted at every start (`lib/services/bank/payer-text-encryption.ts`,
  from `instrumentation.ts`). `BankAccount.iban` is encrypted at the call site (`lib/services/bank/consent.ts`)
  and never decrypted: matching uses `ibanHash`, display uses `ibanLast4`. The hash is keyed
  (`lib/utils/iban-hash.ts`: `v2:` + HMAC under a key derived from `PII_ENCRYPTION_KEY`, so the file alone
  cannot be hashed back to IBANs); compare and store it only through `hashIban`, never a raw SHA-256.
  `lib/services/bank/iban-hash-migration.ts` converts older values at every start, without the IBAN. Do not add it to
  `PII_FIELDS` — the extension would then decrypt it on every read. `Lease.contractFile` (bytes)
  is encrypted by its own route, `app/api/leases/[id]/contract` (`encryptFile`), and the client's
  global `omit` leaves it out of every other lease read. `TaxAuthorityConnector.credentialsRef`
  (the AT Portal sub-user and its password) is encrypted and decrypted only in
  `lib/services/tax/at-connection.ts`, which refuses to store it when `encryptPII` would write
  plaintext; no read returns the password. The extension transforms only the
  top-level model a query names, never a nested `create` or `include`, so a PII model is written
  and read through its own delegate (`LeaseParty` via `lib/services/database/lease-parties.ts`).
  **Required in production**: without the key `encryptPII` writes plaintext and only warns, so
  the server refuses to start: `instrumentation.ts` runs `lib/utils/env.ts` before the first
  request (skipped under `NEXT_BUILD=true` and CI), and in the image prestart's
  `scripts/validate-env.js` refuses even earlier. `ALLOW_UNENCRYPTED_PII=true` waives both and
  logs a warning instead.
- **Second factor**: `mfaPending` on a session means the first factor passed and the code did not.
  `proxy.ts` and `requireAuth` both refuse such a session (401 `mfa_required`; pages go to
  `/auth/mfa`). Read the session through `requireAuth`, never `getServerSession` in a new handler:
  the one route that does, `/api/auth/totp/verify`, is the one that must accept a pending session
  (`docs/SECURITY.md`). A code releases only the session that entered it: the route answers with a
  proof bound to that session's `sid` (`lib/services/auth/mfa-proof.ts`), which the code page gives
  its session through `update({ mfaProof })`. A verification recorded on the account releases nobody.
  Turning the factor off takes a code from it (`DELETE /api/auth/totp/disable`): a session that passed it is not proof of the holder.
  **Passkeys** (`app/api/auth/passkey/`, `lib/services/auth/passkey.ts`) are a quicker way past this same factor, never a
  factor of their own: they exist only while the authenticator app is on, and turning it off deletes them. The code page
  offers one when `session.mfaPasskey` is set; `authenticate/verify` answers with the same `mfa-proof` `totp/verify` gives.
  Adding or removing one takes a code from the app. The challenge is a signed token, not a stored row; only the public key
  is kept. The relying party is `NEXTAUTH_URL`'s host, so a changed address orphans them.
  `/api/auth/**` is public to the proxy, so `setup`, `enable` and `disable` check the CSRF token
  themselves (`app/api/auth/csrf-check.test.ts` names a state-changing handler there that does not).
- **Reference-month rent ledger**: `RentPeriod` is one row per lease per reference month; its
  `status` is recomputed in the same transaction as every allocation write and never hand-set.
  The column is not a clock (a month nobody paid keeps `upcoming` past its due date), so a month's
  status is read through `periodStatusAt` (`lib/services/allocation/rent-matrix.ts`), never off the
  column; `waived` is the one stored decision and is in the `RentPeriodStatus` union.
  Waterfall invariant: fill the oldest not-fully-allocated period first
  (`lib/services/allocation/engine.ts`, pure), except that a receipt whose `referenceMonth` is set
  before it is allocated (an uploaded recibo, a movement assigned from a month) fills that month and
  the ones after it first (`startAt`). Only an `active` lease has months generated, and only
  a `paid` receipt is allocated, inside the transaction that writes it. A lease edit runs
  `syncLeasePeriods` in its own transaction: months outside the term go (waived if they carry
  reversed history, kept if they carry live money), future unpaid months take the new rent, and a
  lease with money allocated keeps its tenant and property (409 `lease_has_payments`). A yearly
  update is a `RentIncrease` row with the month it starts, not a new rent typed over the old
  (`lib/services/leases/rent-increases.ts`; the art. 1077 dates are warnings, `lib/utils/rent-increase.ts`):
  months from that month on owe its rent while it is pending, and `applyDueRentIncreases` (leases GET,
  the notifications cron) writes it onto the lease once the month arrives. A receipt
  whose money is allocated, or that was issued, keeps its amount, date, tenant, property, type and
  status (409 `receipt_allocated`): a correction is a void and a new receipt. Screens that still sum
  receipts count income through `lib/utils/receipt-income.ts` (not voided, not pending, not a
  deposit). **A tenant's and a property's state is read, not stored**
  (`lib/services/database/derived-state.ts`): the tenant and property services return a tenant's
  property, rent and lease dates from its current lease, its `paymentStatus` from its rent months as
  of now, a property's occupied or vacant from its active leases, and `buildingName` from its
  building. The stored columns are only a fallback for a record no lease names, and `maintenance`
  is the one property status the owner sets. A screen or route that shows that state reads it
  through those services, never off a bare `findMany`; never write `paymentStatus` from an API route.
  The month sheet (`getRentMonth`) says where each payment came from by reading the movement linked
  to its receipt (`BankTransaction.receiptId`), or "recorded by hand" for a manual receipt with
  none; nothing about the origin is stored on the ledger.
- **Deletes keep money history**: a tenant, property or lease with leases, receipts, rent months,
  live allocations or expenses recorded against it is refused, since every one of those
  cascades from it in the schema (`lib/services/database/history.ts`). The refusal is a
  `ConflictError`: a 409 whose `reason` `apiFetch` keeps and `useApiError` turns into a sentence. A
  lease with nothing paid against it can still be deleted; a tenancy otherwise stops by ending its
  lease. An owner who is or was a landlord of a property, or has income shares, is kept the same
  way (`owner_has_history`), since a receipt for a month they owned names them.
- **Ownership shares are dated** (`lib/services/database/ownership.ts`): a `PropertyOwner` row holds
  from `validFrom` (NULL: from the beginning) up to, not including, `validTo` (NULL: still in force).
  `/api/property-owners` appends to the end of a property's timeline, never in the future nor
  before its last change, so the rows with `validTo` NULL are today's shares and the 100% check
  adds them up. A new share closes the old row and opens one; removing an owner closes their row.
  A same-day change corrects the row in place. Screens read the current rows (`CURRENT_SHARES`);
  an AT receipt names the landlords in force on the first day of the month it pays (`isInForceOn`).
- **Co-owners' shares** (`lib/services/owner-payouts/`, Finance › Owners' shares, `/api/owner-payouts`):
  the account collects a shared property's whole rent and pays the other owners later. `split.ts` (pure)
  splits a year's income (receipts dated in the year that `countsAsIncome`, each on the first day of
  its `referenceMonth`, else its date) less the property's expenses dated in the year by the shares in
  force on that day, rounding per property so the parts add up to the cent; days whose shares add up
  to less than 100% stay `unassigned`, never given to anyone. Only payouts are stored (`OwnerPayout`:
  owner, year, amount, day), so a balance is the live share less them. `Owner.collectsRent` marks the one owner who
  collects the rent (`PUT /api/owner-payouts/collector`; marking one unmarks the last): their balance
  is what they keep, so it is left out of `outstanding` and has no payout to record. An owner with payouts is kept
  (`owner_has_history`). An expense a co-owner paid from their own pocket names them (`Expense.paidByOwnerId`,
  "Pago por", only offered for a property with more than one owner, and refused for an owner with no share in it):
  it still comes off everyone's share, and the payer is credited the whole amount on top (`reimbursed`).
- **Buildings and their shared expenses** (`lib/services/buildings/`, `?detail=building:<id>`): a
  property is a building's unit through `Property.buildingId`, with its `permilage` (‰). The
  building sheet sets all its units at once (`PUT /api/buildings/[id]/properties`). A
  `BuildingExpense` is stored once and written as one ordinary `Expense` per unit
  (`Expense.buildingExpenseId`), split by permilagem when every unit sharing it has one, otherwise in
  equal parts, to the cent (`split.ts`, pure). So the co-owners' shares, the year per property (Anexo F)
  and deductibility read each part as any expense. A part is changed only through its building expense,
  which rewrites every part (409 `expense_from_building` on the part itself); a building with shared
  expenses is not deleted (409 `building_has_expenses`).
- **Where a property is**: Nominatim, server side (`lib/services/geocoding/nominatim.ts`): `locate` for
  an address, `reverseGeocode` for a pin. `Property.locationPrecision` says how exactly the coordinates
  place it: `exact`, `street`, `area` (only its postal code or town), `pinned` (the owner's pin, kept
  when the words of the address change). The property form refuses an address it changed that the map
  cannot find or finds only as an area; the map out of reach refuses nothing.
- **Optional contacts**: `Tenant.email` and `phone`, `Owner.email`, `Property.bedrooms` and
  `bathrooms` are nullable, since Finanças names a person by NIF and name and gives a property no
  rooms. A blank is NULL, never `""` (`blankToNull`, `lib/schemas/tax-identity.ts`; undefined leaves a
  field alone), and unknown rooms are NULL, not 0, which is a studio. An email is unique per account,
  `@@unique([userId, email])`: wrap a tenant or owner write in `refuseDuplicateEmail`
  (`lib/services/database/unique-email.ts`) so a duplicate is a 409 `email_in_use`, not a 500. Code
  that reads one takes null (`joinContact`, `lib/utils/contact.ts`).
- **Bank matching**: a live provider sync → fingerprint dedupe (idempotent) → fuzzy-duplicate
  check → reconciliation rules → weighted confidence scoring (`lib/services/matching/engine.ts`,
  pure). ≥0.85 auto-allocates via a draft `Receipt` (`source: "automation"`), unless the lease has a
  payment the owner recorded by hand for the same amount (below); anything lower waits
  in the Home inbox and Finance › Movements for a human to confirm, reassign or ignore. **A bank that
  names no payer names them in the text**: Millennium BCP sends neither name nor IBAN on money coming in,
  only "TRF. P O <name>" / "TRF DE <name>", often cut short. The other side of a movement is the owner's own
  account and is never taken as the payer (`mapTransaction`, `enablebanking.ts`). The import reads it into
  `counterpartyName` (`lib/services/bank/payer-name.ts`; after the fingerprint, which stays the bank's
  row), the name check allows a cut last word (`nameMatches`), and a name alone is a suggestion, never an
  allocation. Two contracts nothing points at are not `ambiguous_candidates`. Every sync scores the
  movements still waiting again (`rescoreWaitingMovements`), suggesting only. Where the bank sent no
  account, a confirm, an assign or a link remembers **the payer's name** instead (`PayerName`,
  `lib/services/bank/payer-names.ts`: a keyed hash to match by, the name encrypted through `PII_FIELDS`),
  and `learned_name` then scores as `learned_account` does, for the rent or for what is left of a part-paid
  month; it never counts beside an account the bank did send. **The amount is the rent the months
  owe** (`rentAmounts`): a yearly update pending on a month near due counts as its rent
  (`owedAmounts`), and from a tenant whose NIF is an entity's (`isEntityNif`,
  `lib/utils/tax-id-validation.ts`), three quarters of it, since an entity withholds 25% IRS. Such a
  payment settles the month in full (Jose's rule): `allocateReceipt` asks `withheldFrom` (engine,
  pure) and writes the quarter as its own `withholding` allocation on the same receipt, so the month
  is paid, nothing chases it, the receipt keeps the money received, and a reversal takes both. The
  month sheet shows it beside its payment, and `rent_receipt_due` ignores it. **An account
  the owner confirms is remembered for that tenant** (`PayerAccount`, `lib/services/bank/payer-accounts.ts`):
  a confirm, an assign or a link stores the IBAN's hash, its last four digits and the payer's name,
  never the IBAN, and nothing else teaches one (not an auto-match, an ignore, or a test connection).
  `learned_account` scores 0.65 where a known IBAN scores 0.45, so with `amount_exact` it is 0.85
  alone and allocates; any other amount scores as a known account does and waits. It is the tenant's,
  so a renewal inherits it, and the tenant's Payments tab lists it with Forget. **Ignorar sempre**
  (`lib/services/bank/ignored-payers.ts`) is an `ignore` reconciliation rule named `ignorar-sempre`, keyed
  by the payer's account hash, else the keyed hash of their name, else of the text with its digits left
  out, and by direction: it ignores the movements from that payer waiting now and every one the import
  brings later, money going out included (the only rule that reaches it). The name the owner sees in
  the Ignorados list is encrypted in the rule's action; "Deixar de ignorar" deletes the rule and leaves
  what it ignored ignored. Money going
  out waits too, under its own filter, and is never counted as work (`lib/utils/bank-inbox.ts`,
  `GET /api/bank/transactions/summary`). **Money going out pays an expense**
  (`lib/services/expenses/bank-expenses.ts`, scoring in `lib/utils/expense-match.ts`, pure): the owner
  links it to one (`link_expense`) or records a new one from it (`POST /api/expenses` with
  `bankTransactionId`); `BankTransaction.expenseId` is unique, so a cost counts once. The import
  links a payment on its own only to a recurring expense's copy of the same amount, within ten
  days, whose series the owner already linked to that payee; a copy with no payment ten days on
  reads as not seen in the bank. **A payment recorded by hand is never allocated twice**
  (`lib/services/bank/recorded-payments.ts`): a movement whose lease has paid rent of the same amount
  to the cent, dated within 10 days, with live allocations and no movement linked, waits instead of
  allocating, whether the import or a Confirm or Assign would have done it (`possible_recorded_payment`;
  the answer carries `recordedPayments`). The owner then says `link` (it is that payment: the movement
  takes the receipt, nothing is allocated, the month reads as reconciled) or `newPayment: true`
  (allocate as before). **A test connection's movement is never confirmed, reassigned or linked**
  (409 `bank_test_movement`): sandbox money would write a receipt against a real lease that deleting the
  connection leaves behind. It can still be ignored. The live
  connection is the only way movements arrive: there is no file import. E2E and development feed
  the same `importBankRows` through `POST /api/debug/bank/movements`, which answers 403 unless
  `ALLOW_DEMO_MODE` is set or the server runs in development.
- **Live bank connection**: PSD2 account information through Enable Banking
  (`lib/services/bank/providers/`). Enable Banking is the licensed AISP, so an instance needs no
  PSD2 licence or eIDAS certificate; its free _restricted production_ mode covers accounts you
  whitelist as your own. Every request carries a JWT the app signs with the application's RSA key.
  A provider only returns `BankRow[]` (`lib/services/bank/rows.ts`); `importBankRows`' `target`
  routes them to the right connection and account. Consent
  (`consent.ts`) is an unguessable reference, scoped to the caller, single-use, lapsing after a
  day. A connection is one row for its whole life: a renewal parks a second consent on the same row
  and swaps it in at the callback, so its accounts keep their ids and movements dedupe across it.
  `consentId` holds Enable Banking's session id, never sent to a browser; `connections.ts` revokes
  it on renewal, disconnect (`revoked` is written first, conditionally) and removal, which the
  schema's cascade to movements limits to a connection that brought none. `sync.ts` checks
  the provider's daily read budget **before** spending a call (a 429 costs the rest of the day) and
  marks a connection `expired` on `ConsentExpiredError`, conditionally, so it cannot overwrite a
  disconnect or a renewal. `BankConnection.provider` is `psd2_<key>`
  for a real bank and `manual`/`csv` otherwise — never offer a sync to the latter.
- **Receipt lifecycle**: `Receipt.status` is the money state: `paid` means the rent arrived and is
  on the ledger, `pending` that it is still expected. A receipt marked paid after it was created is
  allocated then (`PUT /api/receipts/[id]`), as one created paid is, and a pending receipt cannot
  be issued (409 `receipt_not_paid`). `Receipt.lifecycle` is the document state machine
  (`lib/services/receipts/lifecycle.ts`, pure): draft → review → emitted → submitted → accepted/rejected (rejected → review). Situs files nothing with Finanças
  yet, so `transitionReceipt` refuses `submitted` and `accepted` (409 `receipt_filing_unavailable`):
  the owner issues the recibo on the Portal and marks the receipt emitted. Voiding is allowed from
  draft, review and emitted only. Reaching emitted/accepted archives a PDF `Document`; voiding
  soft-reverses live `PaymentAllocation` rows. Deleting a receipt reverses them too, in the delete's
  own transaction (`receiptService.delete`), because `PaymentAllocation.receipt` is `SetNull`; a
  `submitted` or `accepted` receipt cannot be deleted.
- **Receipt archive**, the one surviving use of `Document`: the archive's `description` carries
  `situs-receipt-archive:<receiptId>` — a convention, not a foreign key, and the only link between
  a receipt and the proof of its filing. Resolve it through `findExistingArchive` or, for many,
  `findExistingArchives` (`lib/services/receipts/archive.ts`, which loads no PDF writer), never by
  rebuilding the marker. `GET /api/receipts/[id]/archive` exposes it; the Receipts dropdown serves
  that PDF before the client-side jsPDF copy. **Ver recibo** shows an uploaded recibo in a new tab:
  the month sheet gets its `reciboDocumentId` from `getRentMonth`, the tenant's Payments tab asks
  the archive route (`ReciboLink`), and `/api/documents/[id]/download?inline=1` serves a PDF, and
  only a PDF, inline.
- **Tax connectors**: one `TaxAuthorityConnector` row per `[userId, connectorKey]`. Sandbox and
  review transmit nothing. `test` reaches AT's test service through `lib/tax/at/`
  (mutual TLS with the certificate AT signed, a WS-Security header, SOAP). There it checks
  credentials, fetches a receipt, and tests receipts from the receipts register in Finance › Reports: **Emitir** opens a
  review of each rent month a receipt pays (`lib/tax/at/receipt-request.ts` builds AT's
  `emitirRecibo` request, `lib/services/tax/at-receipts.ts` reads the records), and **Testar na
  AT** sends the ready months. A test records nothing on the receipt, since a receipt AT's test
  service issues does not count. No production AT integration exists and no code files a receipt in
  any mode, `live` included, so going live is a code change, not a row edit. The owner sets the mode
  and the Portal sub-user in Settings › Integrations (`lib/services/tax/at-connection.ts`). Every
  call appends an immutable `TaxSubmissionLog` row (`GET /api/tax/connectors`, Finance ›
  Reports).
- **Import from Finanças**: the Portal exports no list, so setup reads its PDFs
  (`lib/services/financas-import/`, pure readers over `unpdf`'s text; `POST /api/financas-import`
  reads and stores nothing). **Recibos de renda** (`rent-receipt.ts`) are uploaded from the rent
  matrix, one or many, or (with a mouse) a whole folder picked or dropped: each file is read and listed as
  it is read, and requests go out paced under the shared 100-a-minute limit, waiting out a 429's
  `Retry-After` (`components/features/financas-import/pace.ts`), registered oldest month first. Matched to a lease by a tenant's NIF, they go on the ledger through
  `POST /api/receipts/financas` (`lib/services/receipts/financas-receipts.ts`), which pays the month
  when nothing did, gives its number to the payment already there otherwise, and files the PDF as
  the receipt's archive. A month nothing paid takes a bank payment of the recibo's amount, booked
  from the month before to two after, that the waterfall put on another month (`move`: that month
  owes again; removing the recibo moves it back). The same number uploaded again with another
  amount or date overwrites the payment the recibo made (`update`, "Atualizado"); identical is
  `duplicate`. A recibo is kept to its own payment: a month other than the one it states
  (`recibo_other_month`) and a contract none of whose tenants it names by NIF (`recibo_other_tenant`)
  are refused, and it attaches to a payment that is not of its amount (the rent, or what was
  received after withholding) or not near its "received on" day (5 days) only on the owner's tick
  (`acceptAmountDifference`, else 409 `recibo_amount_differs`); a `move` takes the bank payment made
  on that day first. A movement imported after its recibo, with that recibo as the one payment it could
  be (`findRecibos`: same amount, its month around the booking), is linked to it on import. `Receipt.financasNumber` set is the matrix's deeper green, "recibo on
  file"; a hand-recorded receipt's default `emitted` lifecycle does not count as one. Payment is two
  steps for the owner: the bank (or a hand record) pays a month, then the recibo they issue on the
  Portal settles which month it was. So a paid month with any payment still lacking its recibo has
  its own look, "Pago, falta recibo" (`NO_RECIBO_STYLE`, `cellLook` in `rent-status-styles.ts`), and
  only a recibo makes it the full green. A receipt a
  recibo created has `source: "financas"`; **Remover recibo** in the month sheet
  (`DELETE /api/receipts/financas`, `removeRecibo`) deletes that one with its money, takes only the
  number off a payment that was there before, and deletes the PDF. Stored files live under
  `DOCUMENT_STORAGE_PATH`, default `./data/documents` (the image's volume). Cadernetas prediais become properties the owner ticks in Portfolio ›
  New asset › Import from Finanças; a contract proof fills the New tenancy sheet, which saves as
  usual. The filled Modelo 2 form draws its values after all its labels, so it is read by position
  (`contract-form.ts`, over `readPdf`'s items), not as text. A value is read from its label to the next known label, never to a line end, and the
  readers' regexes avoid nested quantifiers (`security/detect-unsafe-regex`): write `(?:x|)`, not
  `(?:x ?y)?`.
- **Alert generation**: `lib/services/notifications/notification-automation.ts` reads the rent
  ledger. `payment_due` (D-5) and `payment_overdue` (D+1/D+7) come from `RentPeriod` and quote the
  OUTSTANDING balance, so a part-paid month is chased for its balance; `rent_receipt_due` comes
  from a non-reversed `PaymentAllocation` and clears once that payment's receipt is issued
  (emitted or beyond).
  `paid`/`paid_late`/`waived` periods are never chased: those are what the stored column gets
  right, and the queries take the date from `dueDate`.
- **What a receipt still needs from the owner**: `lib/services/attention/`. The rules (`rules.ts`,
  pure) ask `receiptBlockers`' own checks, exported from `lib/tax/at/receipt-request.ts`, so the
  list and the receipt review cannot disagree about what is valid. `gather.ts` reads the active
  leases with their tenants and landlords, scoped to the owner and through each person's own model,
  so the NIFs are decrypted. `GET /api/attention` serves it, the dashboard's attention list counts
  it, and `/complete` walks it one field at a time, saving through the record's own action. A
  company tenant stops a receipt but is not listed (nothing to type in), and co-tenants are not
  listed yet. A new page under `app/[locale]/(main)` needs a line in `proxy.ts`'s
  `isMainPortalPage`; `tests/proxy-portal-pages.test.ts` names one that lacks it.
- **Audit trail**: `components/shared/audit-trail.tsx` + `GET /api/audit-trail` — pass
  `resourceIds` to scope to records (property detail Audit tab) or omit it for the account-wide
  trail. Backed by `AuditLog.resourceType`/`resourceId`, written on every workflow mutation.
- **Screen density** — apply to every main list/detail screen:
  1. **One heading per screen.** If a container renders a page title, the active tab's view does
     not repeat it — the tab label is the heading.
  2. **One stat row, 3–4 metrics at most.** Never stack two KPI rows; a metric nobody acts on
     belongs in a subtitle line, not a bordered panel.
  3. **Filters collapse behind one control only where they don't fit.** A search box plus one
     dropdown is a utility row; fold a wall of pills into a dropdown or one "Filters" popover.
     Above `lg` there is room for three or four inline dropdowns, so `SearchFilter`
     (`components/ui/search-filter.tsx`) collapses only below `lg` — by state, not `lg:hidden`,
     so the DOM holds one of each control.
  4. **Counts as text before counts as boxes** — e.g. the Portfolio subtitle,
     `"12 units · 9 occupied (75%) · €14,100/mo"`.
  5. **Every sub-view heading goes through i18n or is deleted.**

## Responsive rules (mobile-first)

`scripts/mobile-audit.mjs` measures these on every owner-facing page and overlay, in light and dark
themes.

1. **Nothing scrolls horizontally at viewport width.** Wide content (tables, grids, code) scrolls
   inside its own `overflow-x-auto` container with a sticky identity column. The audit flags
   `document.scrollingElement.scrollWidth > clientWidth`.
2. **Touch targets are ≥44px on the primary tap path.** This is the house rule; WCAG 2.2 AA's
   minimum is 24×24, and the audit fails below 24 and warns below 44. `Button`
   (`components/ui/button.tsx`) enforces it: every size below `xl` carries `max-md:min-h-11` /
   `max-md:min-w-11`, so icon buttons get a 44×44 hit area below `md` without growing on desktop.
   Text links in prose and small control-bar icons are exempt only with explicit design review.
3. **Tables declare a mobile strategy below `md`**: a card fallback for record lists (the
   `RenderTable` card mode, `components/ui/table.tsx`), or horizontal scroll with a sticky first
   column for matrices. Never an unwrapped table.
4. **Tab bars collapse only when their labels don't fit** — a space test, never a count. Measure
   `scrollWidth > clientWidth` on the `[role=tablist]` at 390px in the longest locale (Portuguese
   and Spanish labels run longest). Below `md`, hide the bar (`max-md:hidden` on `TabsList`) and
   use `TabsMobileSelect` (`components/ui/tabs.tsx`) in the same flex row as any adjacent action;
   it renders a badge as `Label (3)`. A bar that fits keeps the bar at every width.
5. **Overlays are full-bleed below `md`** and respect `env(safe-area-inset-*)`: a `Sheet` or
   full-screen overlay whose body scrolls while header, footer and primary action stay visible.
   From `md` up, a side panel or centred dialog.
6. **Multi-column forms are single-column below `md`.**
7. **A page shell is `dvh`, never `vh`** (`min-h-dvh` / `h-dvh`): in an installed Android app `100vh`
   is taller than the visible screen, so the page scrolls and a fixed bottom bar sits below the fold.
   A browser test cannot see it; `tests/viewport-units-contract.test.ts` reads the source.

**Run the audit with `npm run audit:local`**, never against a server started by hand.
`scripts/audit-server.mjs` boots a disposable standalone app (`.next/standalone/server.js`, the
entrypoint CI and the Dockerfile use) with the environment it needs, and refuses to start when
something already answers on the port — a stale server passes every readiness check and measures
the wrong build. In CI the 390×844 pass and a 360×780 pass (the Galaxy S2x width) are blocking
`--strict` gates against `BASELINE` in the harness on every PR; a 1440×900 Portuguese pass is
advisory. `scripts/build-gallery.mjs` turns a run
into one HTML page of screenshots and figures.

## CI Gates

Workflows: `ci.yml` (PRs + push to main), `security-scan.yml`, `release.yml`, `deploy-ghcr.yml`,
and `reusable-verify.yml`, which runs only via `workflow_call`. `docs/workflow-naming.md` holds the
conventions: install with a bare `npm ci`, set `cancel-in-progress` only for `pull_request`, make a
step that judges a report fail when the report is missing, boot the app with
`.github/actions/start-app`.

**Publishing.** Every merge to `main` that changes more than docs publishes a development image,
`ghcr.io/jigle/situs:main` and `:sha-<short>`, once CI has passed on it (`deploy-ghcr.yml` starts
on `workflow_run`; a red CI publishes nothing). Only a release writes `:<version>` and `:latest`:
dispatch `release.yml` → merge its version-bump PR → `publish` tags `vX.Y.Z` → the tag starts
`deploy-ghcr.yml`. The tag starts it only when the `RELEASE_TOKEN` secret is set; otherwise
dispatch `deploy-ghcr.yml` against the tag ref. Full chain: `docs/REPOSITORY_PROCEDURES.md` §5.

- Dependency audit (`scripts/audit-gate.js`, used by the Dependency Security Scan job, Custom Security Scan and
  `npm run security:audit`): a critical or high advisory in a package the app ships fails, a critical one in the
  tooling fails, and a high one in the tooling only warns. Production is what `npm audit --omit=dev` lists, never a
  list of package names: there is no allowlist. Dependency Review (pull requests only) fails a pull request that adds a
  runtime package with a high or critical advisory.
- Actions: every `uses:` in `.github/` is a full commit SHA with its tag as a trailing comment
  (`npm run actions:pinned`, in hygiene; `node scripts/pin-actions.mjs` rewrites them). Dependabot's
  `github-actions` ecosystem keeps both parts current.
- ESLint: `--max-warnings=0`.
- Vitest coverage is a **ratchet** in `vitest.config.ts` — statements 52 / branches 39 /
  functions 38 / lines 54. A PR may not lower it; raise it when real tests land. Keep the threshold
  keys flat: Vitest reads a nested key under `thresholds` as a glob pattern and enforces nothing.
- TypeScript: strict; `tsc --noEmit` must pass.

## Repo hygiene

`npm run hygiene` enforces these, in CI and inside `verify:ci`.

1. **Point-in-time records are deleted, not archived.** Git history is the archive:
   `git log --diff-filter=D --name-only` finds anything.
2. **Every file under `docs/` is reachable from `docs/README.md`.** Add the link in the same
   commit. "Unreferenced" never means "safe to delete" on its own.
3. **A document that states a fact about what exists is a claim with an expiry.** The commit that
   makes one false rewrites it and adds the old wording to `RETIRED_CLAIMS` in
   `scripts/check-docs.js`. Prefer deriving a status from state over asserting it in prose —
   `bankCheck` in `lib/services/admin/system-status.ts` is the pattern.
4. **A checker nothing runs is not a checker.** A gate script belongs in `npm run hygiene`. Two
   scripts are deliberately not gates: `check-hostport.js` (a prestart runtime check that skips
   unless `PRESTART_CHECK_HOSTPORT=true`) and `i18n-leak-scan.mjs` (a dev tool taking paths, with
   its companion `i18n-extract.mjs`). Wiring either would make a gate that passes because it
   skipped.

**Tailwind drops an unknown utility silently.** Add a v4 `@utility`, never a v3 plugin.
`npm run css:check` (`scripts/check-class-contract.mjs`) runs every candidate through the real
Tailwind compiler and fails at zero in both directions: a class used but not defined, and a rule in
`app/globals.css` defined but not used.

**Regenerate `package-lock.json` only with npm 11**, the `packageManager` pin. npm 10 drops the
`libc` fields that prebuilt native packages publish (`@img/sharp-*`, `@rolldown/*`, `@swc/*`,
`@next/swc-linux-*`), so npm can no longer choose between the glibc and musl builds. Count them with
`grep -c '"libc"' package-lock.json` and read the diff; zero after a regeneration means npm 10 ran.
Corepack honours the pin only after `corepack enable npm` (a bare `corepack enable` leaves npm
alone) — or run `npx npm@11 install`. CI writes the lockfile in exactly one place, the `prepare`
job in `release.yml`, which pins npm first; every other workflow runs a bare `npm ci`.

## Three ways a screen lies

Each of these passed type-check, lint and the mobile audit while the running app was wrong.

1. **`apiFetch` unwraps the envelope — do not unwrap it again.** Routes reply
   `createSuccessResponse(x)`, i.e. `{ data: x }`, and `apiFetch` returns `body.data`. Annotating
   `apiFetch<{ data: T }>` and reading `.data` yields `undefined`; a type argument asserts a shape
   rather than producing one. Defensive forms (`res.data ?? res`) are fine.
   `tests/api-envelope-contract.test.ts`.
2. **Nothing the server wrote in English reaches the screen.** Show errors through
   `useApiError()` (`lib/utils/api-error.ts`), which maps the HTTP status `apiFetch` attaches. A raw
   `fetch` throws `httpError(res.status)` rather than baking the status into a string. English under
   `app/api/**` is correct — it is a log. `tests/error-copy-contract.test.ts`.
3. **Dates take the app's locale, never the browser's.** Use `lib/utils/format-date.ts`, where
   `locale` is required. No contract test covers this rule yet.

**Read the route through `useRoutePathname`** (`lib/hooks/use-route-pathname.ts`), never
`usePathname` from `next/navigation`: on the server that returns the proxy's rewritten `/pt/...`
path, so anything drawn from it differs from the browser's render and every page fails hydration.
`tests/route-pathname-contract.test.ts`.

**A stored enum is not a label** — `capitalize` and `replace(/_/g, " ")` are not a translation.
When two components render one enum, extract the map (`lib/utils/receipt-labels.ts`).
**`i18n:check:strict` cannot see an unreachable key**: it compares the four catalogues with each
other, never with what a component asks for. The type-check does that: `types/next-intl.d.ts`
types every key against `messages/en.json`, so a missing key is a compile error, and a key built
from data needs a typed map rather than a cast. `tests/i18n-no-hardcoded-copy.test.tsx` asserts
Portuguese because asserting English cannot catch hardcoded English.

**A guard that is too narrow is worse than none**, because it reports clean. Prove a new guard by
restoring the defect it describes and watching it name the file and line.

## Branching, PRs, Dependabot, releases

**`docs/REPOSITORY_PROCEDURES.md` is authoritative.** The two rules that cost the most when broken:

- **One change per PR.** Branch from current `origin/main` (`feat/`, `fix/`, `chore/`, `hotfix/`),
  or use the `claude/<id>` branch the session tool assigns. When a branch's PR merges, restart it
  from `origin/main` rather than stacking new work on it.
- **Never push onto a `dependabot/*` branch** — Dependabot can close the PR in response. Recreate
  the bumps plus the fix on `chore/deps-<group>` instead (procedures §4).

## Subagents (`.claude/agents/`)

| Agent               | Use when                                                           | Writes? |
| ------------------- | ------------------------------------------------------------------ | ------- |
| `api-route-auditor` | A PR adds/edits `app/api/**/route.ts`; any scoping or status sweep | No      |
| `ci-gate-auditor`   | A workflow, composite action, threshold or scan script changes     | No      |
| `situs-implementer` | One self-contained change, in its own worktree, ending in one PR   | Yes     |

**Delegate** broad read-only sweeps: the agent reads 40 files and returns 15 lines. The two
auditors report and never edit, and run on `sonnet`. **Don't delegate** the CI/release interlocks
(required-check names, the tag→deploy chain), work that needs this session's context, or an edit
small enough to just make. Both auditors declare `memory: project`; if memory files appear under
`.claude/agent-memory/`, review them like source before committing — a wrong lesson there spreads.

At most **3 concurrent worktrees** (each needs its own ~1.7 GB `npm ci`). Worktrees branch from the
default branch, so let dependent work merge first.

## Roadmap

`ROADMAP.md` holds shipped work and the Decisions Log, which records architectural choices and
their rationale.

## Environment

Copy `.env.example` to `.env`.

- `NEXTAUTH_URL` — base URL (e.g. `http://localhost:3000`).
- `DATABASE_URL` — SQLite file (e.g. `file:./dev.db`); optional in development, required in
  production.
- `NEXTAUTH_SECRET` — session-signing secret, at least 32 characters.
- `PII_ENCRYPTION_KEY` — 64-char hex; required in production (see PII encryption above).

**Registration is closed by default.** The first account ever created owns the instance and is
provisioned `ADMIN`; every other email is refused at the `signIn` callback before any row is
written (`lib/services/auth/registration.ts`), unless an administrator has opened a door in Admin
(`lib/services/auth/sign-up.ts`, `/api/admin/access`): an **invitation** admits its email as the
role it carries (administrator or manager) for thirty days, and the **Google sign-up** switch
admits any Google account as a manager; both need Google to say it verified the email
(`email_verified`). `AUTH_ALLOWED_EMAILS` still admits a deliberate second user, as an
administrator, with no such claim. The switches govern new accounts only: an existing account signs
in before either is read, and one that cannot be read counts as closed. The gate fails closed: a
database it cannot read refuses the sign-in. It exists because a public instance otherwise made
any Google account an administrator — and a live bank connection requires public reachability.
A session carries the role stored on the account, read at sign-in (`lib/services/auth/auth.ts`);
one that cannot be read is `USER`, which the owner routes refuse, and those routes follow a role
changed in the database at the next sign-in, since the token lives a day. `requireAdmin` reads the
role stored now (`lib/services/auth/auth-middleware.ts`), so Admin follows a change at once; only
`/api/admin/system-status`, which is opened when the database is broken, trusts the session's role
when the stored one cannot be read. An administrator changes an account's role, administrator or
manager and nothing else, at `/api/admin/access/accounts/[id]`; demoting the only administrator is a
409 `last_admin`, and a change by someone no longer an administrator is a 403, both decided by the
one UPDATE that makes the change, which counts and checks who asks (`lib/services/auth/accounts.ts`).
The same count governs an account's own deletion, `POST /api/user/delete-data`: the only administrator
cannot delete theirs while other accounts remain (409 `last_admin`), and the last account of all can,
which returns the instance to its first sign-in. The account's email log rows, its bank consents (revoked at the
bank) and its stored files do not cascade, so the same deletion removes them: the log in its transaction, the others
once the account is gone, and a refused deletion touches none.
Admin › Access (`/admin/access`, `components/features/admin/access/`) is the screen for all of it:
the two switches, the invitations and each account's role; the sign-in methods and the allowlist
below them only report. A switch shows what the server holds, read again after every change, never
what was clicked. Opening Google sign-up asks first; an administrator giving up their own role is
asked and then leaves Admin, since that account's next Admin request is refused.

Optional:

- `SMTP_HOST` (+ `SMTP_PORT`/`SMTP_USER`/`SMTP_PASS`), `REDIS_URL`.
- Live bank connection: `ENABLE_BANKING_APPLICATION_ID` plus the RSA key —
  `ENABLE_BANKING_PRIVATE_KEY_FILE` pointing at a mounted `.pem` for a real deployment, or
  `ENABLE_BANKING_PRIVATE_KEY` inline locally; the file wins when both are set. Never base64 the
  key into a config field: a PEM is ~1,700 chars, ~2,272 as base64, over TrueNAS' 1,000-char cap.
  Without these no bank movements arrive and the app shows no connect button; a payment can
  still be recorded by hand.
- `CRON_SECRET` gates the three `/api/cron/*` endpoints (notifications, data retention, bank sync);
  each returns 503 while it is unset.
- `METRICS_TOKEN` gates the counter endpoint, `/api/metrics`, in production; it answers 403 while
  it is unset.
- AT connection: `AT_CLIENT_CERT_FILE` and `AT_CLIENT_KEY_FILE`, the SSL certificate AT signed
  and its key, and `AT_AUTH_PUBLIC_KEY_FILE`, AT's authentication public key. Mounted files, read
  on every call (`lib/tax/at/config.ts`), never inlined. Without them nothing reaches AT and the
  test mode is refused; `/admin` warns 30 days before the certificate's 12 months run out.

<!-- BEGIN:nextjs-agent-rules -->

# This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->
