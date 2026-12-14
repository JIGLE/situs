#!/usr/bin/env node
/**
 * Documentation hygiene gate.
 *
 * Three assertions, each of which has already been violated in this repo:
 *
 *   1. LINKS — every relative link in every tracked `.md` resolves. 48 were broken before this
 *      existed. This is also what makes deleting a doc safe: the deletion fails loudly instead of
 *      leaving dangling references behind.
 *
 *   2. ORPHANS — every file under `docs/` is reachable from `docs/README.md`, the root `README.md`
 *      or `CLAUDE.md`. 24 were reachable from nothing. Three of those documented live code, so the
 *      lesson is not "delete unreferenced files" — it is "index them, and notice when you can't".
 *
 *   3. RETIRED CLAIMS — sentences known to be false stay deleted. `V1_CHECKLIST` said "No live
 *      bank connection exists" for one merge after it stopped being true, because a claim about
 *      what exists has an expiry and nothing was watching it. The example configuration an
 *      operator copies from (`.env.example`, `docker-compose*.yml`) is scanned too: while only
 *      `.md` was, `SENDGRID_API_KEY` stayed in docker-compose.yml three weeks after it was retired.
 *
 * WHY IT FAILS WHEN IT CANNOT RUN. A checker that finds no files and exits 0 is the repo's
 * signature bug — the green-but-inert job, four instances of it so far. If the index is missing or
 * the scan finds nothing, that is a failure, not a pass.
 *
 * Link resolution deliberately allows two forms: relative to the document, and relative to the
 * repo root. Several docs cite code as `lib/services/…` or `proxy.ts`, meaning "from the root",
 * which is a reasonable convention and not worth 17 rewrites to satisfy a checker.
 */
"use strict";

const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");

const ROOT = path.resolve(__dirname, "..");
const INDEX = "docs/README.md";

/** Files under docs/ that need no index entry, with the reason they are exempt. */
const INDEX_EXEMPT = new Set([
  "docs/README.md", // it is the index
]);

/**
 * Sentences that were true once and are now false. Add a line here in the same commit that makes
 * one false — that is the moment someone is already looking at the relevant code.
 */
const RETIRED_CLAIMS = [
  {
    // Payer names and bank text are encrypted at rest (rent-matching step 7).
    pattern:
      /The matching engine reads it to score a movement against a lease|The remittance line\. Read for reference-month parsing|Payer names are stored unencrypted/,
    retired: "2026-12-14 (payer names and bank text encrypted)",
    because:
      "BankTransaction.counterpartyName, reference and rawData and PayerAccount.holderName are in " +
      "PII_FIELDS, and payer-text-encryption.ts encrypts the values stored before",
  },
  {
    // Start-up schema sync: a refused push now stops the start; nothing forces data loss by default.
    pattern:
      /forces the sync, dropping what is gone|retries with `--accept-data-loss`|AUTO_DB_SCHEMA_SYNC_FORCE=false` stops it|runs an additive `prisma db push`/,
    retired: "2026-11-13 (safe schema update on start)",
    because:
      "scripts/schema-sync.js backs the database up, pushes without --accept-data-loss and stops " +
      "the start on a refusal; AUTO_DB_SCHEMA_SYNC_FORCE now defaults to false and is an opt-in",
  },
  {
    // UX simplification, PR 2: a tenancy is one sheet, and the wizard machinery went with it.
    pattern: /useMultiStepForm|use-multi-step-form|MultiStepFormContainer|Wizard Page/,
    retired: "2026-11-11 (New tenancy sheet)",
    because:
      "the four-step lease wizard became one sheet (components/features/lease/tenancy-sheet.tsx) " +
      "and the multi-step form hook and component, used by nothing else, were removed",
  },
  {
    // UX simplification, quick wins: the lease list has one layout per width, not a switch.
    pattern: /search, filter and view toggle are one row/,
    retired: "2026-11-11 (one lease list, no grid/table switch)",
    because:
      "the leases screen shows a table from md up and cards below it; the view toggle is gone " +
      "(tests/lease-card-contract.test.ts)",
  },
  {
    // Phase 2 of the November 2026 audit: `waived` joined the RentPeriodStatus union, and every
    // reader takes a month's status from periodStatusAt rather than the stored column.
    pattern: /`waived` is missing from the|missing from the\s+`RentPeriodStatus` union/,
    retired: "2026-11-11 (one meaning for rent-month status)",
    because:
      "`waived` is in the RentPeriodStatus union (lib/services/allocation/types.ts), and a month's " +
      "status is read through periodStatusAt (CLAUDE.md › Reference-month rent ledger)",
  },
  {
    // Phase 2 of the November 2026 audit: ownership shares are dated, so an owner taken off a
    // property keeps a closed share, and the receipts for the months they owned still name them.
    pattern: /detach them from the property first/,
    retired: "2026-11-11 (dated ownership shares)",
    because:
      "removing an owner from a property closes their share instead of deleting it, so an owner " +
      "who ever held one is kept (CLAUDE.md › Ownership shares are dated)",
  },
  {
    // Phase 2 of the November 2026 audit: the AT webservice is the one fiscal-receipt path, so the
    // Modelo 44 RentReceipt, its compliance route, the simulated submit/poll and their guard went.
    pattern:
      /\/api\/compliance\/rent-receipts|connectors\/mode-guard\.ts|the period has a `RentReceipt` filing|Sandbox and\s+review simulate/,
    retired: "2026-11-11 (Modelo 44 path deleted)",
    because:
      "receipts reach Finanças only through AT's webservice (lib/tax/at/); no code files one in " +
      "any mode, and a receipt cannot be marked submitted or accepted (CLAUDE.md › Receipt lifecycle)",
  },
  {
    // The November 2026 refresh: labels, tabs and states left mono capitals for the body face
    // in sentence case, and the 9px `text-tick` size went with them.
    pattern: /name in mono capitals|mono for labels, one accent|`text-tick` \(9px\)/,
    retired: "2026-11-10 (calmer interface)",
    because:
      "labels, tabs and StatusMark are sentence case in the body face, and the type scale has " +
      "five named sizes (docs/DESIGN_LANGUAGE.md)",
  },
  {
    // AT's manual v1.6 was read in full on 14 October 2026: test credentials are the ones AT
    // creates for the tests, the certificate and key come from asi-cd@at.gov.pt, and the
    // production steps are in §3.1 and §6.4.
    pattern:
      /sub-user created under your own NIF at acesso\.gov\.pt|request AT's signed certificate and a test sub-user|the manual's own section on going from test to production/,
    retired: "2026-10-14 (AT manual v1.6 read)",
    because:
      "the manual (v1.6, 29/07/2024) says the tests use the user and password created for them " +
      "(e.g. 555555555), AT's public key and the test certificate are requested from " +
      "asi-cd@at.gov.pt, and production is the e-fatura adhesion form plus the :409 address " +
      "(docs/GOING_LIVE.md)",
  },
  {
    // main is guarded by a repository ruleset with an admin bypass, not classic protection.
    pattern: /depends on `enforce_admins: false`|branch-protection-config\.json/,
    retired: "2026-10-09 (ruleset 'main protection')",
    because:
      "main is protected by a ruleset (`.github/main-ruleset.json`) whose admin bypass lets the owner merge the release PR; there is no `enforce_admins` setting (.github/BRANCH_PROTECTION.md)",
  },
  {
    // Turning the second factor on now ends the sessions that were already signed in.
    pattern: /\*\*Not built:\*\* ending the other sessions when the factor is turned on/,
    retired: "2026-10-09 (enabling the second factor ends other sessions)",
    because:
      "turning the second factor on ends every session signed in before it (docs/SECURITY.md › Second factor)",
  },
  {
    // The audit log was said to be kept for fiscal and legal record-keeping; the schema deletes it with the account.
    pattern: /Audit log\s+\|\s+7 years\s+\|\s+Fiscal and legal record-keeping/,
    retired: "2026-10-09 (audit entries are erased with the account)",
    because:
      "audit entries are kept up to 7 years while the account exists and are erased with it (docs/DATA_PROTECTION.md §5)",
  },
  {
    // Turning the second factor off now takes a code from it.
    pattern: /Turning it off \(`DELETE \/api\/auth\/totp\/disable`\) asks for no code/,
    retired: "2026-10-08 (disable takes a code)",
    because:
      "turning the second factor off takes an authenticator or backup code (docs/SECURITY.md › Second factor)",
  },
  {
    // The workflow conventions exempted first-party actions from pinning; every action is pinned now.
    pattern: /actions under `actions\/` and `github\/` are\s+left on tags/,
    retired: "2026-10-08 (every action pinned by SHA)",
    because:
      "`actions/` and `github/` actions are pinned to commit SHAs like the rest (`npm run actions:pinned`)",
  },
  {
    // The roadmap's Later row promised these; Admin › Access is all of them.
    pattern: /Admin with tabs, sign-up toggles, users and roles/,
    retired: "2026-10-04 (Admin › Access)",
    because:
      "the sign-up switches, the invitations and the accounts' roles shipped as Admin › Access " +
      "(/admin/access), so they are no longer planned",
  },
  {
    // requireAdmin reads the stored role, so a role changed in the database no longer waits for the
    // next sign-in where Admin is concerned; only the owner routes still follow the session's.
    pattern: /database applies at the next sign-in, since the token lives a day/,
    retired: "2026-10-04 (accounts' roles)",
    because:
      "requireAdmin reads the role stored now, so Admin follows a promotion or a demotion at once; " +
      "the owner routes still follow the role the session signed in with, which lives a day",
  },
  {
    // An administrator can open a door in Admin (an invitation, or Google sign-up as a manager), so
    // "every other email is refused" holds only while both are closed, as they are by default.
    pattern:
      /every other email is refused before any row is written|registration\.ts`\)\. `AUTH_ALLOWED_EMAILS` admits a deliberate second|^refused until you add it to `AUTH_ALLOWED_EMAILS`\.$/,
    retired: "2026-10-03 (sign-up settings and invitations)",
    because:
      "a new email is also admitted by an administrator's invitation, or by the Google sign-up " +
      "switch (both read by lib/services/auth/registration.ts, only for a new account), so " +
      "registration is closed by default and not unconditionally",
  },
  {
    // J5c: the last planned step of the bank history shipped, so the row that promised it is gone.
    pattern: /Each tenant's account is learned from the first payment the owner confirms/,
    retired: "2026-10-02 (remembered accounts)",
    because:
      "an account the owner confirms is already remembered for that tenant, so the bank " +
      "history is no longer planned",
  },
  {
    // J5b: the month sheet names the movement behind each payment, so the planned row that
    // promised it is gone and only the learned accounts remain.
    pattern: /Each paid month shows the movement that paid it/,
    retired: "2026-10-02 (month sheet)",
    because:
      "the month sheet already names the bank movement behind each payment, or says it was " +
      "recorded by hand, so it is no longer planned",
  },
  {
    // J5a: a movement that looks like a payment the owner recorded by hand waits for the owner
    // instead of auto-allocating, so "above 0.85 it allocates" is no longer the whole rule.
    pattern:
      /0\.85 auto-allocates(; anything lower| via a draft `Receipt` \(`source: "automation"`\); anything lower)|above 0\.85, creates a draft receipt; below that a human decides/,
    retired: "2026-10-02 (recorded payments)",
    because:
      "a movement that looks like a payment the owner recorded by hand waits for the owner " +
      "(link it or record a new one) even above 0.85, so the threshold alone does not allocate",
  },
  {
    // UI-B1: Integrations became two tabs, Bancos and Finanças, and the cards under them lost the
    // titles that repeated the tab. The AT login is found under the Finanças tab.
    pattern: /Integrations › Finanças \(AT\)|Classificador simulado|mock classifier/i,
    retired: "2026-09-27 (Settings sections)",
    because:
      "Settings › Integrations has two tabs, Bancos and Finanças; there is no card called " +
      "Finanças (AT), and no classifier card",
  },
  {
    // 3B: the test mode also tests receipts from Finance › Recibos, one rent month at a time, and
    // records nothing on them.
    pattern:
      /there only checks|issuing through it is not built|the Portal login and fetched receipt numbers/,
    retired: "2026-09-27 (receipts tested at AT)",
    because:
      "the test mode also sends the months of receipts the owner tests from Finance › Recibos " +
      "to AT's test service, recording nothing on them",
  },
  {
    // 3A: a connector's mode can be `test`, which reaches AT's test service, and the AT login is a
    // fourth field encrypted at the call site.
    pattern: /sandbox, review or live|in sandbox or review mode|Three fields are deliberately/,
    retired: "2026-09-25 (AT client, test mode)",
    because:
      "a connector can also be in the test mode, which reaches AT's test service, and the AT " +
      "login is encrypted at the call site beside the bank fields and the contract",
  },
  {
    // #413 read lease contracts with Claude. The owner wants no AI API in Situs, and a free-form
    // contract cannot be read reliably without one, so the import was removed.
    pattern:
      /ANTHROPIC_API_KEY|ANTHROPIC_MODEL|Import from contract|\/api\/contracts\/|contract_reader|claude-extractor|LeaseClause/,
    retired: "2026-09-25 (no AI APIs)",
    because:
      "contract import with Claude was removed: leases are entered through their form, and no " +
      "document leaves the instance",
  },
  {
    // The owner's decision: the live bank connection covers what the statement import did. The
    // bare word "csv" stays allowed, since `manual` and `csv` connection rows from before remain
    // and the docs name them; these are the phrasings that offered the import or described it as
    // current, and the paths that named it.
    pattern:
      /CSV import (only|works)|CSV-import-only|CSV-only|imported from CSV|CSV\/manual import|Manual \/ CSV import|lib\/services\/bank\/csv|parseBankCsv|BankCsvRow|\/api\/bank\/import/i,
    retired: "2026-09-25 (no bank CSV import)",
    because:
      "bank CSV import was removed: a live bank connection is the only way movements arrive, " +
      "and a payment without one is recorded by hand",
  },
  {
    // DATA_PROTECTION §3's call-site table gained the contract, and its plaintext table said the
    // documents store held uploaded leases.
    pattern: /Two bank fields are deliberately|Whatever the operator uploaded/,
    retired: "2026-09-24 (lease contract fields)",
    because:
      "the lease contract is encrypted at the call site beside the two bank fields, and the " +
      "documents store holds only receipt archives",
  },
  {
    // The removed ARTIFACTS and the two sentences that listed them. The Completed Features list
    // in ROADMAP.md still names "Units" and the "Property Map": it is a record of what was built.
    pattern:
      /with map view|[Pp]roperties, units, buildings|\/api\/units|property-map\.tsx|react-leaflet|payment-matrix-view/,
    retired: "2026-09-24 (simplification, step 4)",
    because:
      "the property map, the receipt-based payment matrix and the Unit model were removed; " +
      "Finance opens on the ledger's rent matrix",
  },
  {
    // The removed ARTIFACTS. "Stripe" alone is left alone: the ROADMAP rows that record this
    // removal name it.
    pattern:
      /\/api\/billing|webhooks\/stripe|lib\/billing\/|STRIPE_[A-Z_]+|ENABLE_BILLING|ENABLE_STRIPE|Subscription billing|Free\/Pro\/Business|\/api\/events\b|ProductEvent|\/api\/monitoring\/(?:metrics|landing|track)|landing-page beacon/,
    retired: "2026-09-24 (simplification, step 3)",
    because:
      "Situs is one owner's instance: Stripe billing and its plan limits, the marketing landing " +
      "page, the product-event sink and the landing counters were removed",
  },
  {
    // The removed ARTIFACTS and the scope claim. "Spanish" alone stays legal: it is one of the
    // four interface languages, and the bank picker lists Spanish banks.
    pattern:
      /\/api\/compliance\/(?:nrua|modelo179)|\/compliance\/modelo179|es-nrua|NRUARegistration|Modelo179Submission|nrua-export|StressedZone|emitted → exported|exported in Spain|(?:management|managers) (?:for|in) \**Portugal and Spain/,
    retired: "2026-09-24 (simplification, step 2)",
    because:
      "Situs serves Portugal only: NRUA, Modelo 179, the Spanish connector and the receipts' " +
      "export branch were removed, and every property is Portuguese",
  },
  {
    pattern: /\/api\/exchange|lib\/exchange\.ts|\/api\/user\/preferences|currency switcher/i,
    retired: "2026-09-24 (simplification, step 2)",
    because:
      "amounts are euros everywhere: the currency setting, the stored currency columns, the " +
      "exchange-rate API and the preferred-currency route were removed",
  },
  {
    // The removed ARTIFACTS, never the words. "Tax filing" is the core loop's receipt filing at
    // Finanças, which the PT connector still does, and the ROADMAP rows that record this removal
    // name the features in prose.
    pattern:
      /tax-calculator\.ts|\bTaxCalculator\b|\b(?:IRS|IRPF) brackets\b|lib\/fiscal\/|\/(?:compliance\/tax-filing|settings\/tax-rules)\b|\/api\/(?:tax-filings|tax-rules|fiscal|user\/fiscal-profile)\b/,
    retired: "2026-09-24 (simplification, step 1)",
    because:
      "the IRS summaries were removed — the tax-filing wizard, the tax rules store, the fiscal " +
      "profile and both tax calculators. The income split keeps each owner's share, without " +
      "a tax estimate",
  },
  {
    pattern:
      /saft-pt|SAFT_[A-Z_]+|SAF-T PT export\*{0,2} —|rent-cap validation|\/api\/compliance\/rent-cap/,
    retired: "2026-09-24 (simplification, step 1)",
    because:
      "the SAF-T PT export went with the IRS summaries, and Spain's rent-cap check with the " +
      "calculator it ran on",
  },
  {
    // The MODELS and the endpoint, not the word "verification" — NIF validation, the tax
    // connectors and `timingSafeEqualString` all legitimately verify things.
    pattern:
      /`?(?:GovernmentVerification|PropertyVerificationClaim)`?|\/api\/ownership-verifications/,
    retired: "2026-09-22 (scope cutdown, phase 10)",
    because:
      "the ownership-verification scaffold was removed — two models, five enums, a service and " +
      "one endpoint, built provider-agnostic for a registry integration that never followed",
  },
  {
    // The MODEL, not the word: `PaymentAllocation` and `Tenant.paymentStatus` are the live
    // ledger and must not match. Backticked or as a Prisma relation field.
    pattern:
      /`(?:Invoice|PaymentMethod|PaymentTransaction)`|prisma\.(?:invoice|paymentMethod|paymentTransaction)\b/,
    retired: "2026-09-22 (scope cutdown, phase 9)",
    because:
      "the tenant online-payment stack was removed; rent reaches the ledger as a matched bank " +
      "movement, and the payment alerts read RentPeriod",
  },
  {
    // Targets the CAPABILITY claim, not the two words: `app/tenant-portal/` and the token auth
    // are gone, so anything offering a tenant their own login is false.
    pattern:
      /token-gated (?:tenant )?self-service|tenant portal (?:token|link)s?\b|\/api\/tenant-portal/i,
    retired: "2026-09-22 (scope cutdown, phase 9)",
    because:
      "both tenant-facing surfaces were removed — the token portal and role=USER access to the " +
      "main app. There is no tenant login of any kind now",
  },
  {
    // The payment METHODS, which only ever existed for tenant rent collection.
    pattern: /\b(?:Multibanco|MB WAY|MBWay|Bizum)\b/i,
    retired: "2026-09-22 (scope cutdown, phase 9)",
    because: "the SIBS and Bizum adapters and their webhooks went with the payment stack",
  },
  {
    // Narrow on purpose: "review required" also means a PR review in CONTRIBUTING.md, and
    // ROADMAP's sprint rows record what Migration D shipped, which is history rather than a
    // claim about what exists. Pin the two artifacts instead.
    pattern: /lib\/services\/ocr\/|Documents "Review Required" tab/i,
    retired: "2026-09-22 (scope cutdown, phase 8)",
    because:
      "the mock OCR classifier and DocumentExtraction went with the Documents browsing UI. " +
      "The Document model stays: receipt emission archives a PDF against it, and that copy is " +
      "the proof of a filing made at Finanças",
  },
  {
    pattern: /Brevo Inbound Parsing/i,
    retired: "2026-09-21 (scope cutdown, phase 7)",
    because:
      "inbound mail was cut in full — the webhook, InboundMessage/InboundAttachment, " +
      "lib/services/inbound/ and BREVO_INBOUND_SECRET are all gone. The delivery-event " +
      "webhook at /api/webhooks/brevo stays; it writes EmailLog for transactional mail",
  },
  {
    pattern: /Correspondence (Inbox|tab|page)/i,
    retired: "2026-09-21 (scope cutdown, phase 7)",
    because:
      "correspondence was cut in full — templates, the served-letter log, /correspondence and " +
      "the People Communications tab. Automated rent reminders survive on a separate path " +
      "(lib/services/notifications/reminder-email.ts)",
  },
  {
    pattern: /`?\/operations`? (?:is|are) live/i,
    retired: "2026-09-21 (scope cutdown, phase 5)",
    because:
      "maintenance/operations ticketing was cut in full — the MaintenanceTicket model, " +
      "/api/maintenance, the /operations and /maintenance pages and the Operations nav entry " +
      "are all gone, and there is no redirect shim left to land on",
  },
  {
    pattern: /ticket-detail-modal\.tsx/i,
    retired: "2026-09-21 (scope cutdown, phase 5)",
    because:
      "the Ticket detail modal was one of the two users of the 4-zone modal pattern and went " +
      "with the ticketing cut; tenant-detail-modal.tsx is the only one left",
  },
  {
    pattern: /maintenance-labels\.ts/i,
    retired: "2026-09-21 (scope cutdown, phase 5)",
    because:
      "the ticket status/priority label maps went with the ticketing cut; receipt-labels.ts is " +
      "the surviving example of the extract-the-map habit",
  },
  {
    pattern: /28[- ]countr(y|ies)/i,
    retired: "2026-09-21 (scope cutdown, phase 1)",
    because:
      "the theme table was trimmed to EU/PT/ES — the two markets the product serves. " +
      "countryLabel() reads Intl.DisplayNames first, so an unlisted country still renders " +
      "its name; only the theme falls back to EU",
  },
  {
    pattern: /dev-only `?\/brand`? page/i,
    retired: "2026-09-21 (scope cutdown, phase 1)",
    because:
      "the /brand style-guide page and the ⌘K command palette were deleted as dev/cosmetic surface",
  },
  {
    // The branch itself still exists and still holds two unmerged commits, so the NAME is not
    // retired — the instruction "all changes go to it" is. Pin the instruction, not the ref.
    pattern: /changes go to:?\s*\*{0,2}`?claude\/proman-design-polish-6zpz2f/i,
    retired: "2026-09-22 (repository audit)",
    because:
      "that branch sat 47 commits behind main with two unmerged commits while every session " +
      "worked somewhere else. Branching is per-change now — docs/REPOSITORY_PROCEDURES.md §1",
  },
  {
    pattern: /head branch is auto-?deleted/i,
    retired: "2026-09-22 (repository audit)",
    because:
      "it has not held consistently: #386's head branch was deleted on merge, while " +
      "release/v1.24.0 and release/v1.25.0 outlived their merged PRs (#319, #362). Check the " +
      "branch rather than assert the setting — docs/REPOSITORY_PROCEDURES.md §2",
  },
  {
    // The opposite absolute, which the audit wrote in place of the one above. Merging the PR
    // that wrote it disproved it within the hour, so neither form may come back.
    pattern: /not auto-?deleted on merge/i,
    retired: "2026-09-22 (merge of #386)",
    because:
      "#386's own head branch was deleted when it merged, with no workflow involved. Neither " +
      "absolute has held — check the branch: docs/REPOSITORY_PROCEDURES.md §2",
  },
  {
    // False since 2026-08-14, when deploy-ghcr.yml began publishing a development image on every
    // push to main. Written into CLAUDE.md, CONTRIBUTING.md and an agent definition two days
    // before that, and copied into REPOSITORY_PROCEDURES.md five weeks after it had gone false.
    pattern: /nothing (?:publishes|deploys) (?:on merge|to GHCR except a tag)/i,
    retired: "2026-09-23 (instructions cleanup)",
    because:
      "every non-docs merge to main publishes :main and :sha-<short>; only a v* tag writes " +
      ":<version> and :latest — docs/REPOSITORY_PROCEDURES.md §5",
  },
  {
    // `feature/` only; `feat/` is the live convention and must not match.
    pattern: /`?feature\/<[a-z-]+>`?/i,
    retired: "2026-09-22 (repository audit)",
    because:
      "the prefix is `feat/`, not `feature/` — CONTRIBUTING and BRANCH_PROTECTION disagreed on " +
      "this for months. See docs/REPOSITORY_PROCEDURES.md §1",
  },
  {
    pattern: /no provider ships/i,
    retired: "2026-08-28 (PR #352)",
    because:
      "the Enable Banking adapter shipped in PR #340; docs/README.md kept telling readers that " +
      "CSV import was the only path, which is the exact shape of claim rule 3 exists to catch",
  },
  {
    pattern: /No live bank connection exists/i,
    retired: "2026-08-17 (PR #334)",
    because:
      "PSD2 account information shipped; /admin derives bank status from the connection rows",
  },
  {
    pattern: /claude\/situs-design-polish-6zpz2f/,
    retired: "2026-08-17",
    because:
      'that branch has never existed — it was a "correction" of the proman-named one, which ' +
      "is itself no longer a destination for anything. Branching is per-change now: " +
      "docs/REPOSITORY_PROCEDURES.md §1",
  },
  {
    pattern: /Immediate and complete, by cascade/,
    retired: "2026-10-08",
    because:
      "erasure removes more than cascades: the email log rows, bank consents and stored files are " +
      "removed with the account, and the page now says what it still cannot reach " +
      "(docs/DATA_PROTECTION.md)",
  },
  {
    pattern: /`npm audit` at moderate and above/,
    retired: "2026-10-08",
    because:
      "security:audit runs scripts/audit-gate.js now: production critical/high and tooling critical " +
      "fail, tooling high warns, and moderate or low never block (docs/SECURITY.md)",
  },
  {
    pattern: /GHSA-c96f-x56v-gq3h/,
    retired: "2026-08-18",
    because:
      "find-my-way was fixed by an overrides entry; the audit allowlist that carried this " +
      "advisory is gone from security-scan.yml, and it swallowed a real finding before it went",
  },
  {
    // The subdomain token, not the full host `bankaccountdata.gocardless.com`. CodeQL flagged
    // that form as `js/incomplete-hostname-regexp` (High) — right about the shape, wrong about
    // the use, since this greps prose rather than validating a URL. Rather than suppress the
    // rule, drop the shape: nothing but that dashboard is ever written as one word, so the token
    // catches the bare host and any URL around it. Deliberately NOT widened to the spaced form
    // "Bank Account Data" — that is the product's name, and CLAUDE.md is entitled to use it in
    // the sentence recording why the adapter was removed.
    pattern: /bankaccountdata/i,
    retired: "2026-08-20",
    because:
      "GoCardless closed Bank Account Data to new signups in July 2025, so telling an operator " +
      "to create credentials there sends them somewhere they cannot sign up",
  },
  {
    // Same shape as the base64 entry below: the correction has to name Sandbox in order to warn
    // against it, so this matches the recommendation — sandbox offered as the thing to begin with
    // — and the allowlist carries the warning's own phrasing.
    pattern: /start with a sandbox|sandbox (application |app )?first|begin with a sandbox/i,
    retired: "2026-08-20",
    because:
      "a Sandbox application reaches only Enable Banking's Mock ASPSP — a synthetic bank whose " +
      "accounts you define yourself — and the connect picker offers only PT and ES, so sandbox " +
      "leaves it empty. Register a Production application in restricted mode to connect a real " +
      "bank. (An earlier version of this entry said the sandbox holds Nordic banks. That was " +
      "generalised from one sample file hardcoding Nordea/FI and was wrong about what sandbox is.)",
  },
  {
    // Targets the RECOMMENDATION, not the word. The correction has to be able to say "base64"
    // in order to warn against it, so the pattern requires the shape the advice took — base64
    // offered as the way to get a key into a config field — and CLAIM_ALLOWLIST carries the
    // three phrasings the warning uses.
    pattern: /base64.{0,60}(env|config|app-config|truenas).{0,25}(field|value|variable)/i,
    retired: "2026-08-20",
    because:
      "measured: a PEM is ~1,700 chars and base64 makes it ~2,272 against TrueNAS' 1,000-char " +
      "cap, so base64 is strictly worse than the thing it was offered to fix; the key is mounted " +
      "as a file via ENABLE_BANKING_PRIVATE_KEY_FILE instead",
  },
  {
    pattern: /connect a bank.{0,40}gocardless|gocardless.{0,40}connect a bank/i,
    retired: "2026-08-20",
    because: "the adapter was removed; the registry ships empty and CSV import is the path",
  },
  {
    pattern: /rebranding in progress to \*\*Situs/i,
    retired: "2026-09-02",
    because:
      "the rebrand is finished, and the sentence had renamed its own subject: PR #328's global " +
      "ProMan->Situs sweep rewrote 'ProMan (rebranding in progress to Situs...)' into a line " +
      "claiming Situs was being renamed to Situs. Same accident produced the ROADMAP and README " +
      "variants retired below",
  },
  {
    pattern: /Rebranded "Situs" . "Lares"/i,
    retired: "2026-09-02",
    because:
      "same blanket-rename accident in the Decisions Log: the row records renaming ProMan to " +
      "Lares, and the sweep turned it into a claim that the current name was renamed away",
  },
  {
    pattern: /full infra rename \(PR 13\)/i,
    retired: "2026-09-02",
    because:
      "PR 13 shipped as #328 — package.json, Docker and env identifiers all read situs — and " +
      "PR 10b shipped alongside it; CLAUDE.md listed both as still deferred",
  },
  {
    pattern: /SQLite, Helm chart/i,
    retired: "2026-09-02",
    because:
      "Helm and the k8s manifests were dropped for a single Docker path in #328; ROADMAP's " +
      "Completed Features went on advertising a chart that no longer exists",
  },
  {
    pattern: /PT, EN, ES locale support/i,
    retired: "2026-09-02",
    because:
      "there are four locales — messages/it.json exists and i18n:check:strict enforces it, so a " +
      "contributor following the three-locale claim fails a hygiene gate",
  },
  {
    pattern: /three locale files must stay in sync/i,
    retired: "2026-09-02",
    because:
      "the same three-vs-four error one paragraph lower in CONTRIBUTING.md — it listed en/pt/es " +
      "and told contributors to add each key to 'all three', which fails i18n:check:strict",
  },
  {
    pattern: /statusColors|borderRadius\.card/,
    retired: "2026-09-02",
    because:
      "lib/design-tokens.ts exports `tokens` plus three getters; CONTRIBUTING.md's example " +
      "imported statusColors, surfaces and borderRadius — 3 of 3 import lines named symbols " +
      "that do not exist, so the snippet could not compile",
  },
  {
    pattern: /kubectl create secret|as a Kubernetes Secret/i,
    retired: "2026-09-02",
    because:
      "there are no Kubernetes manifests and no Helm chart — both were dropped for a single " +
      "Docker path, so secrets come from the env file docker-compose reads via env_file",
  },
  {
    pattern: /UPDATE_WEBHOOK_RATE_LIMIT|UPDATE_WEBHOOK_HMAC_ONLY/,
    retired: "2026-09-02",
    because:
      "the /api/updates webhook was removed; docs/SECURITY.md documented rate-limit variables " +
      "for it seven lines below its own statement that the endpoint is gone, and .env.example " +
      "declared five more variables no code reads",
  },
  {
    pattern: /graceful-shutdown/,
    retired: "2026-09-02",
    because:
      "lib/utils/graceful-shutdown.ts does not exist and never did in this tree; the monitoring " +
      "doc documented it with a usage example, imports and all",
  },
  {
    pattern: /comprehensive overview of all API routes/i,
    retired: "2026-09-02",
    because:
      "it documented 26 of 50 domains. The count is now stated explicitly and checked below, " +
      "because the honest version of this claim is one nothing has to remember to update",
  },
  {
    pattern: /Ensure your reverse proxy or ingress adds these headers/i,
    retired: "2026-09-02",
    because:
      "proxy.ts sets every one of them on every response, including a per-request CSP nonce — " +
      "an operator following this would have concluded the app shipped with no headers at all",
  },
  {
    pattern: /SendGrid free tier: \*\*100 emails\/day\*\*|SendGrid free tier is/i,
    retired: "2026-09-02",
    because:
      "Twilio retired SendGrid's free tier on 2025-05-27 and paused unupgraded accounts on " +
      "2025-07-26; the floor is now $19.95/month. A self-hosted instance following this doc " +
      "would have configured a plan that cannot send",
  },
  {
    pattern: /SENDGRID_API_KEY|ENABLE_SENDGRID|@sendgrid\/mail/,
    retired: "2026-09-02",
    because:
      "email goes over SMTP now — one transport, any provider — so the configuration is " +
      "SMTP_HOST/PORT/USER/PASS. Naming the old variable sends an operator looking for a " +
      "setting that no code reads",
  },
  {
    pattern: /api\/webhooks\/sendgrid/,
    retired: "2026-09-02",
    because:
      "replaced by /api/webhooks/brevo. Worth knowing why the security note changed with it: " +
      "SendGrid signed events with ECDSA, Brevo signs nothing, so the new route requires a " +
      "shared secret instead of verifying a signature",
  },
  {
    // True until artillery, the load tester, was removed with its harness. The moderate csv-parse
    // advisory reached the tree only through it, so `verify:ci` stopped at security:audit and never
    // ran the tests after it — and the docs taught sessions to expect that.
    // The claim is that the audit failing is expected; naming the advisory in a dated record is not.
    pattern: /security:audit\W{0,4} (?:exits non-zero|fails on)/i,
    retired: "2026-09-23 (stale docs and dead code)",
    because:
      "artillery was the only path to that advisory and is gone; npm audit reports 0 " +
      "vulnerabilities, so a security:audit failure is now a finding to fix, not a known state",
  },
  {
    // True while lib/utils/env.ts ran only when one of five routes first loaded it: a production
    // server with no PII_ENCRYPTION_KEY booted and served until then.
    pattern: /when a module (?:that imports|importing) it loads|keyless production server starts/i,
    retired: "2026-09-23 (audit findings)",
    because:
      "instrumentation.ts runs lib/utils/env.ts at startup, so a production server without the " +
      "key refuses to start and never answers a request",
  },
  {
    pattern: /limiter still does exactly/i,
    retired: "2026-09-23 (audit findings)",
    because:
      "the init endpoint's limiter now resolves the client through resolveClientIp like the " +
      "other two; none reads X-Forwarded-For from the left",
  },
  {
    // The counter endpoints took INIT_SECRET, the secret that also opens /api/debug/db/init.
    pattern:
      /Scraping it takes `INIT_SECRET`|same secret is the production bearer for `\/api\/metrics`|DB init endpoint and for `\/api\/metrics`/,
    retired: "2026-09-24 (leftover findings)",
    because:
      "/api/metrics takes METRICS_TOKEN through lib/utils/metrics-auth.ts; INIT_SECRET opens " +
      "only the DB init endpoint",
  },
  {
    pattern:
      /counts for five minutes\s+\*\*per account|Refreshing the session is what clears `mfaPending`/i,
    retired: "2026-10-01 (second factor)",
    because:
      "a code releases the session that entered it and no other: /api/auth/totp/verify answers " +
      "with a proof made for that session's sid, which the code page gives its session through " +
      "update({ mfaProof }) (lib/services/auth/mfa-proof.ts); the verification recorded on the " +
      "account releases nobody",
  },
  {
    // setup was a GET that wrote totpEnabled:false, outside every CSRF check.
    pattern:
      /`GET \/api\/auth\/totp\/setup` switches it off|a link followed while signed in can do it|Making it a POST is its|asks for no code, only a session/i,
    retired: "2026-10-01 (second factor)",
    because:
      "POST /api/auth/totp/setup, enable and DELETE disable check the CSRF token themselves " +
      "(/api/auth/** is public to the proxy), and setup answers 409 totp_already_enabled for an " +
      "account whose second factor is on instead of switching it off. Turning it off asks for no " +
      "code, and is open to any session requireAuth accepts, one that predates the second factor " +
      "included: mfaPending is set only at sign-in",
  },
  {
    pattern: /no rate-limit environment variables/i,
    retired: "2026-09-23 (audit findings)",
    because:
      "E2E_DISABLE_RATE_LIMIT=true switches two of the three limiters off, and " +
      "TRUSTED_PROXY_COUNT decides how all three find the client",
  },
  {
    // PR 4 of the UX simplification plan: Finance's tabs are Ledger, Movements, Expenses and
    // Reports. The receipts register and the tax summary are both in Reports.
    pattern: /Finance › (Recibos|Receipts|Tax\s+Summary|Rent matrix|Bank movements)/i,
    retired: "2026-11-11 (Finance regrouped)",
    because:
      "Finance's tabs are Ledger, Movements, Expenses and Reports; the receipts register and the " +
      "tax summary are in Reports (components/features/financial/financials-container.tsx)",
  },
  {
    pattern: /on manual dispatch and on `repository_dispatch`|runs on each push to\s+`main`/,
    retired: "2026-11-13 (image waits for CI)",
    because:
      "deploy-ghcr.yml's development channel starts when CI finishes on main (workflow_run) and " +
      "builds only a commit whose CI passed; the repository_dispatch trigger was removed, since " +
      "nothing sent it",
  },
  {
    pattern: /Pages publish target/,
    retired: "2026-11-13 (gh-pages)",
    because:
      "gh-pages held the Helm chart index, dropped with Helm in #328; nothing publishes to it",
  },
];

/** Lines allowed to mention a retired claim, because they are the record of its retirement. */
const CLAIM_ALLOWLIST = [
  /previously read/i,
  /never existed/i,
  /Do not "correct"/i,
  /Not a Sandbox one/i, // the warning has to name what it warns against
  /cannot exercise this app|can never populate/i,
  /Do not base64/i,
  /no encoding fits/i,
  /makes it (worse|~?2,272)/i,
  /RETIRED_CLAIMS/, // this file
  /retired:/,
  // Two historical records, not claims about what exists. A changelog entry for a shipped
  // version stays true about that version, and a dated Decisions Log row records what was
  // decided on the day. Both name the payment methods phase 9 removed; neither offers them.
  /Full payment integration for Portugal and Spain markets/,
  /Keep MB WAY\/Bizum as documented placeholders/,
  // A dated Decisions Log row that cites the plan-limits module the own-use step removed.
  /Identity model stays single-account/,
  // A dated Decisions Log row: what StatusMark looked like on the day it was introduced.
  /A state is a square dot and its name: `StatusMark`/,
  // Dated Decisions Log rows naming Finance's tabs as they were on the day.
  /The property month sheet no longer shows two disabled/,
  /Home is the month's work: the figures, one inbox, who is late/,
];

const LINK = /\[[^\]]*\]\(([^)]+)\)/g;
const EXTERNAL = /^(https?:|mailto:|tel:|data:|#)/;

function tracked() {
  const out = execFileSync("git", ["ls-files", "*.md"], { cwd: ROOT, encoding: "utf8" });
  return out.split("\n").filter(Boolean);
}

/** Example configuration, checked for retired claims only: it has no links and no index. */
function trackedConfig() {
  const out = execFileSync("git", ["ls-files", ".env.example", "docker-compose*.yml"], {
    cwd: ROOT,
    encoding: "utf8",
  });
  return out.split("\n").filter(Boolean);
}

function exists(p) {
  try {
    fs.statSync(path.join(ROOT, p));
    return true;
  } catch {
    return false;
  }
}

const failures = [];

// ---------------------------------------------------------------- preconditions

const files = tracked();
if (files.length === 0) {
  console.error("✖ No tracked .md files found. The scan cannot have run correctly.");
  process.exit(1);
}
const configFiles = trackedConfig();
if (!configFiles.includes(".env.example")) {
  console.error("✖ .env.example is not tracked. The configuration scan cannot have run.");
  process.exit(1);
}
if (!exists(INDEX)) {
  console.error(`✖ ${INDEX} is missing. It is the index every doc must be reachable from.`);
  process.exit(1);
}

// ---------------------------------------------------------------- 1. links

let linksChecked = 0;
for (const file of files) {
  const dir = path.dirname(file);
  const text = fs.readFileSync(path.join(ROOT, file), "utf8");
  for (const m of text.matchAll(LINK)) {
    const target = m[1].split("#")[0].trim();
    if (!target || EXTERNAL.test(target)) continue;
    linksChecked += 1;
    const fromDoc = path.normalize(path.join(dir, target));
    const fromRoot = path.normalize(target.replace(/^\.\//, ""));
    if (exists(fromDoc) || exists(fromRoot)) continue;
    failures.push(`${file}: link does not resolve → ${target}`);
  }
}
if (linksChecked === 0) {
  console.error("✖ Zero links checked across every doc. The link scan is not working.");
  process.exit(1);
}

// ---------------------------------------------------------------- 2. orphans

const indexText =
  fs.readFileSync(path.join(ROOT, INDEX), "utf8") +
  (exists("README.md") ? fs.readFileSync(path.join(ROOT, "README.md"), "utf8") : "") +
  (exists("CLAUDE.md") ? fs.readFileSync(path.join(ROOT, "CLAUDE.md"), "utf8") : "");

const docsFiles = files.filter((f) => f.startsWith("docs/"));
if (docsFiles.length === 0) {
  console.error("✖ No files found under docs/. The orphan scan is not working.");
  process.exit(1);
}
for (const file of docsFiles) {
  if (INDEX_EXEMPT.has(file)) continue;
  const relToDocs = file.slice("docs/".length);
  if (indexText.includes(relToDocs) || indexText.includes(file)) continue;
  failures.push(`${file}: not reachable from ${INDEX} — add the link in this commit`);
}

// ---------------------------------------------------------------- 3. retired claims

for (const file of [...files, ...configFiles]) {
  const lines = fs.readFileSync(path.join(ROOT, file), "utf8").split("\n");
  lines.forEach((line, i) => {
    for (const claim of RETIRED_CLAIMS) {
      if (!claim.pattern.test(line)) continue;
      if (CLAIM_ALLOWLIST.some((ok) => ok.test(line))) continue;
      failures.push(
        `${file}:${i + 1}: retired claim (${claim.retired}) — ${claim.because}\n      ${line.trim()}`,
      );
    }
  });
}

// ---------------------------------------------------------------- report

console.log("\nDocumentation hygiene\n");
console.log(`  ${files.length} tracked .md files`);
console.log(`  ${configFiles.length} example configuration files (${configFiles.join(", ")})`);
console.log(`  ${linksChecked} relative links checked`);
console.log(`  ${docsFiles.length} files under docs/, ${INDEX_EXEMPT.size} exempt from the index`);
console.log(`  ${RETIRED_CLAIMS.length} retired claims watched\n`);

if (failures.length > 0) {
  console.error(`✖ ${failures.length} problem(s):\n`);
  for (const f of failures) console.error(`   ${f}`);
  console.error("");
  process.exit(1);
}

console.log("  All clear.\n");
process.exit(0);
