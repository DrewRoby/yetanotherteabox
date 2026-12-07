# Teabox Consignment

Consignment-shop-in-a-box system. Implements the planning docs at repo root
(`project_requirements_document.md`, `tech_stack_document.md`,
`backend_structure_document.md`, `security_guideline_document.md`,
`app_flow_document.md`) and the 12-task punch list in `tasks.json`, which is the
authoritative scope for four things: **active-role-only RBAC**, **account-linked item
intake**, a **POS inventory search modal**, and **account-type differentiation**. The
docs describe a much bigger system (multi-store marketplace, blockchain escrow, real
hardware/cloud) — none of that is built; see "Deliberately not built" below.
`wireframes/*.html` are the static mockups every screen was built to match.

## Project status — still in development

Teabox is **not in production use**. Hidden Treasures runs on Liberty; staff have
only tried Teabox out, and nothing they enter in it is relied on. Everything in this
repo can be undone: `dist-bin/teabox.db` can be rebuilt from a Liberty backup at any
time (`liberty-etl` `npm run migrate`), and older copies sit in `dist-bin/arch/`.
So re-migrating, resetting or reshaping the data is a routine step, not a special
event. Still archive the current DB before replacing it, and carry over anything
staff set up that's worth keeping (e.g. account deactivations, sign-in badges — as
done on 2026-11-07). Wording elsewhere about the "live" database dates from before
this was clarified (2026-11-07).

## Layout

| Path | What |
|---|---|
| `server/` | Node/Express/TypeScript/Prisma API. See `server/CLAUDE.md`. |
| `web/` | React/TypeScript/Vite/Tailwind client. See `web/CLAUDE.md`. |
| `install.sh`, `dist-bin/teabox` | Primary Linux packaged executable + installer. |
| `install.bat`, `dist-bin/teabox.exe`, `config.env.example` | Windows x64 build for on-site test deploys (portable: exe/config/db stay together, no XDG dir). Built with `cd server && npm run build:windows` — works cross-built from Linux or run natively on Windows under Git Bash. See README's "Windows test-deploy build" and `Docs/windows-test-deploy-setup.md` for first-run/reset/config-driven-setup details. |
| `wireframes/` | Reference mockups (Ming Dynasty theme: crimson `#b91c1c`, gold `#d4af37`, ink `#1a1a1a`, bone `#f8f3e7`). |
| `*_document.md`, `tasks.json` | Original spec. Consult before adding features not yet built (e.g. marketplace) to check intended shape. |
| `Docs/Migrations/` | Living specs for migrating another shop's data into Teabox — `sql_server_data_model_migration_spec.md` (first source: Liberty by ResaleWorld) plus `liberty-etl/` (the actual profiling/transform/load tool, not shipped product code). Update the spec alongside `schema.prisma`/`enums.ts` changes that affect what a migration must produce, then run `cd server && npm run check:migration-spec -- --write` to re-stamp it (plain `npm run check:migration-spec` fails if the spec is stale relative to those two files). `liberty-etl/README.md` covers running it on Windows against a native SQL Server Express restore. `dist-bin/teabox.db` holds Hidden Treasures' real data migrated from Liberty (last fully re-migrated 2026-12-06 from the 2026-12-04 backup), but it is **a development database, not production** — see "Project status" below. Schema changes can be applied in place (`prisma migrate deploy`) or by re-migrating; copy the old file into `dist-bin/arch/` first either way. |
| `Docs/sync-design.md` | How syncing works today (Liberty → Teabox reconcile) and the recommended path for the cloud: snapshot backups for DR, an outbox journal for the Phase 3 aggregate, and a reconcile pass as the safety net. Read before building any sync/backup. |
| `Docs/cv-intake-design.md` | Design (2026-11-20; Phase A — real item photos — and Phase B — photo suggestions — built; batch auto-intake not yet; **whole effort on hold as a nice-to-have since 2026-12-05**, pending a physical intake station) for real photo capture, Claude-vision field suggestions and photos-first batch "auto-intake", replacing the `adapters/cv.ts` stub. Phased: photos → suggestions (model chosen by an eval over real photographed intakes) → batch review grid. Read before touching intake photos or vision. |
| `RELEASE_NOTES-v020.md` | Per-version notes, newest first (Drew's file, with his own annotations — the 0.2.0 notes; was `RELEASE_NOTES.md`). The version lives in `server/`, `web/` and `liberty-etl`'s `package.json` + `package-lock.json` (bump all three together: `npm version <x.y.z> --no-git-tag-version` in each); the web build shows it in the sidebar footer. **Bump the patch number once per working session** (see "Versioning" below). |
| `.claude/launch.json` | Dev servers for the preview tools: `server`/`web` (:4000/:5173) and `server-alt`/`web-alt` (:4001/:5174 — `web`'s Vite proxy honors `API_PROXY_TARGET`), so a dev stack can run beside a `teabox.exe` holding :4000; `server-alt-vision-stub` / `server-alt-vision-offline` run it with a canned or unreachable photo-suggestion provider. Point `server-alt` at a scratch DB with `DATABASE_URL` for real-data testing; never at `dist-bin/teabox.db`. |
| `Docs/windows-test-deploy-setup.md` | Walkthrough for the Windows package: building it, where `teabox.db` actually lives, resetting to a true first run, driving setup from `config.env` instead of the wizard, and hand-generating a fresh database with `prisma migrate deploy` — including two Prisma+SQLite+Windows path gotchas found while writing it (see this file's own gotchas list below). |

## Two ways to boot the app

1. **Dev**: `server` (`npm run dev`, :4000) + `web` (`npm run dev`, :5173, proxies `/api`). Needs `prisma migrate dev` once; `prisma db seed` for demo data (see `server/prisma/seed.ts`), otherwise empty.
2. **Packaged**: `./install.sh` (Linux only) installs/runs `dist-bin/teabox`, a single self-contained binary (server + built web client + Prisma engine + empty DB template baked in). Data lives at `~/.local/share/teabox/`. Rebuild via `cd server && npm run build:linux`. For a Windows test deploy instead, see `install.bat` / `dist-bin/teabox.exe` in the Layout table above — same idea, but portable (exe/config/db together) rather than an XDG data dir.

Both paths converge on the same first-run behavior: zero stores in the DB →
every route redirects to the **Setup Wizard** (`/setup`), which creates the store +
Owner account and signs them in. This is the real "new shop owner" path;
`prisma/seed.ts` is a separate, dev-only shortcut that pre-populates demo data instead.

A third option skips the wizard's browser form entirely: if `SETUP_STORE_NAME` /
`SETUP_OWNER_NAME` / `SETUP_OWNER_EMAIL` / `SETUP_OWNER_PASSWORD` are all set in the
environment (e.g. via `config.env` on the Windows build), `maybeAutoCompleteSetup()`
(`server/src/services/setup.service.ts`) creates the store + Owner from those values
on startup, before the server accepts its first request. Only fires against a fresh
(zero-store) database; inert afterward. See `Docs/windows-test-deploy-setup.md`.

## Built beyond the original punch list (2026-10-10 → 11-07)

`tasks.json` scoped the first build; the app has since grown, driven by the Hidden
Treasures cutover. Details live in `server/CLAUDE.md` / `web/CLAUDE.md`:

- **Accounts**: client-side search/sort/paging over the whole tab; Last Sale / Last
  Payout / Last Activity columns; account page with paged payout history and a
  server-side filtered/sorted/paged item table; payout detail itemized from
  `PayoutLine` (imported from Liberty's `CLIENT_TRANS.PAYOUT_ID`); readable
  `Payout.payoutNumber`.
- **Account flags**: `isStoreAccount` (extra store-owned accounts — Liberty's type-3
  "Store Account" clients) and `isActive` (dormant accounts — hidden, excluded from
  payout-obligation totals, no new intake), each togglable on the account page, plus a
  bulk select mode on the list (`POST /accounts/bulk-status`).
- **Inventory**: whole-store browse (`GET /items/browse`) with category/status
  dropdowns, date ranges and sortable intake/sale/payout dates; item detail can edit,
  delete (only without sale/payout records) and reprint.
- **Item tags**: `<Store.itemPrefix>-<itemNumber>` (Hidden Treasures: `HT-2000000`
  onward), configured in Settings > Store, the setup wizard / `config.env`, or the
  migration's `store.yaml`.
- **Intake**: type-to-search account picker (`web/src/components/AccountPicker.tsx`).
- **Reports** (2026-10-12): Daily Sales Summary with day / week-to-date / YTD
  comparables vs last year, plus inventory added and payouts by value; Day Detail
  (everything sold, added, repriced, tag-printed and paid out on a day); Print Queues
  (every tag print run is recorded as a `PrintJob` and can be reprinted).
  `Sale.transactionId` groups checkout lines into tickets (backfilled from Liberty's
  `SALE_HDR`, whose "receipts" are the owner's nightly posting batches). Inventory
  Aging and Consignor Payout Statements were removed.
- **Inventory Audit** (`/audit`, 2026-10-12): explorer over every Available/Pending item —
  faceted pivot (consignment expired?, age, owner, account status, owner's last sale,
  tag printed, donate flag, split, category, price, label) with retail / consignor
  share / store share, item table with bulk labeling (Keep, Expired → Store, Donate,
  Return, Write Off; label first, Owner/Admin applies), and a Payout Obligations view
  (balances aged by last activity, floor value by owner). Hidden Treasures' policy:
  consignments expire after **120 days** (was 90 until 2026-12-05 — now the per-store
  `Store.consignmentDays`, see v0.2.6), then become the store's.
- **Liberty catch-up sync** (`liberty-etl` `npm run sync`, 2026-10-13): reconciles
  Teabox with a live Liberty (the shop keeps using it until cutover) — one-way,
  idempotent, conflicts reported rather than overwritten; every applied run is a
  `SyncRun` row. Design + the recommended cloud path: `Docs/sync-design.md`.
- **v0.2.7** (2026-12-06) — merged `photo-capture` (0.2.3 Phase A photos, 0.2.4 Phase B
  photo suggestions — still on hold as a feature, see 0.2.4) into `master` (0.2.5
  Department, 0.2.6 Colored Tag Mode + consignment period). Both sides kept everywhere:
  `Store` has `consignmentDays`, the Colored Tag fields and `vision*`; POS lines carry
  Colored Tag pricing, the price override and the main photo; Settings > Store has both
  sections. **Migration order fixed:** photo-capture's `20261205174953_vision_suggestions`
  redefines `Store` with only the columns it knew, so master's two Colored Tag /
  consignment-period migrations were renamed to sort after it
  (`20261205180000_colored_tag_mode`, `20261205180100_consignment_days`, content
  unchanged) and the matching `_prisma_migrations` rows renamed in `dist-bin/teabox.db`
  (copy before: `dist-bin/arch/teabox-arch20261206-pre-migration-rename.db`) and
  `server/prisma/dev.db`. Verified: `migrate diff` from migrations to the schema says no
  difference, both DBs are up to date, and the new exe's fresh database has every column.
  Previous exe kept as `dist-bin/arch/teabox-0.2.6-pre-merge.exe`.
  Then **re-migrated `dist-bin/teabox.db`** from the 2026-12-04 Liberty backup
  (`Rwdback/20261205/RWD.BAK`): 888,462 items, 863,127 sales, `validate` all OK;
  deactivations, badges and the Store's Colored Tag / photo settings carried over with
  the new `liberty-etl` `npm run carry-over`. The 3 HT items made in Teabox were dropped
  (Drew), so new items start again at HT-2000000 — tags printed for the old ones are void.
  Old file: `dist-bin/arch/teabox-arch20261206-pre-remigration.db`. Details:
  `liberty-etl/README.md`.
  Then **expired consignments flip to store inventory instead of being donated** (Drew):
  `Store.autoDonate` → `autoFlipToStore` (migration `20261206200000_auto_flip_to_store`, a
  plain column rename; Settings > Store "Move to store inventory automatically after N
  days"; `store.yaml` `store.autoFlipToStore`, the old key is refused). The hourly job
  moves them to the built-in STORE account, still on the floor, tag unchanged. Mass donate
  stays in Inventory Audit (label Donate → Apply), now with a **"Flipped from
  consignment"** preset; an applied Expired → Store label can now be replaced by Donate.
  Tested on a copy of `teabox.db`: 4,358 flipped in 1.5s, a second run 0; 857 mass-donated
  through the UI. `dist-bin/teabox.db` migrated (copy before:
  `dist-bin/arch/teabox-arch20261206b-pre-autoflip.db`); the flip happens when the exe next
  starts. See `server/CLAUDE.md` "Consignment expiry".
- **v0.2.6** (2026-12-05) — **Colored Tag Mode** (Settings > Store, off by default;
  Owner/Admin edit, Manager views, audited). Hidden Treasures marks consignments down
  with colored tags whose colors are tracked **outside** Teabox; Teabox only knows two
  schedules: the **shopper's** (whole local months from the 1st of the month after
  intake — default 25/50/75% off at 1/2/3 months — what the register charges) and the
  **consignor's** (days from intake — Liberty's own 25/50/75% at 30/60/90 days — what
  the split is figured on, recorded as `Sale.consignorPrice`). The shop keeps the
  difference ("Markdown Margin" in Daily Sales Summary / Day Detail). Only live
  consignments (Consignor/Lost & Found, split > 0) are marked down; once a consignment
  expires it's back at full price, and the register now lets the
  cashier override any line's price (audited `PRICE_OVERRIDE`). Payout statements and
  the payout detail show the consignor's price, as Liberty did. Found while doing it:
  Liberty's `SALE_DETAIL.PRICE_SOLD` was always the consignor-schedule price (the
  till's price was never in Liberty) — see the migration spec §4.8.
  Then the **consignment period became a per-store setting** (`Store.consignmentDays`,
  default 90; Settings > Store, `SETUP_CONSIGNMENT_DAYS`, `store.yaml`
  `store.consignmentDays`) — Drew: **120 days everywhere** for Hidden Treasures
  (auto-donate, flip to store, Inventory Audit, Colored Tag Mode), which matches
  Liberty's own `PRICE_CODE.EXPIRE_DT` = 120 on its main "50/50" code. Set to 120 in
  `dist-bin/teabox.db` (copy before: `dist-bin/arch/teabox-arch20261205b-pre-colored-tags.db`)
  and in `dist-bin/config.env`.
- **v0.2.5** (2026-12-05) — ported the shop-side piece of the `photo-capture` branch
  (0.2.4, on hold) to `master` without any photo/vision code: intake has a
  **Department** field (`Item.subcategory`, already accepted by `POST /items`) beside
  Category, both with suggestion lists (`GET /items/categories`, new
  `GET /items/subcategories`). (Both branches carried it; the 0.2.7 merge kept one
  `/subcategories` route.)
- **v0.2.4** (2026-12-05) — the document camera arrived and worked first time (item
  2483-1455, HT-2000000, the first item created in Teabox). Then built **Phase B — photo
  suggestions**: intake photos go to Claude (Haiku by default; Settings > Store > Photo
  suggestions, off until switched on, monthly cap), which suggests tag description,
  category, department, brand/item type and size in the shop's own style; empty fields
  fill in gold, typed ones are never overwritten; offline jobs wait and retry. Each saved
  item scores the suggestion field by field (Reports > Photo Suggestions), and
  `npm run vision:compare` runs Haiku/Sonnet/Opus side by side over photographed items.
  Intake gained a Department field. Needs `ANTHROPIC_API_KEY` in `config.env`; tested
  with the stub and a simulated-offline provider only — no real API call made yet (no
  key on the dev machine). See `server/CLAUDE.md` "Photo suggestions".
  **Status at end of session: on hold, downgraded to a nice-to-have.** Photo capture
  works, but real use needs shop infrastructure that doesn't exist yet — a dedicated
  intake work area with its own lighting and a custom-designed camera holder. Intake
  works fine without photos, so nothing waits on it. Phase B was built on branch
  `photo-capture` (`5093fb9`) and merged into `master` in 0.2.7. Don't start Phase C
  (batch auto-intake) until Drew picks this back up; the resume checklist is at the top of `Docs/cv-intake-design.md`.
- **v0.2.3** (2026-11-20) — merged the Lost & Found / expiry / year-end work to
  `master`, then drafted `Docs/cv-intake-design.md` (photo capture, Claude-vision
  suggestions, auto-intake). Design only, no code yet. Profiling the dev DB for it showed
  Hidden Treasures' field convention: `description` holds the brand, `brand` holds the
  item type (Liberty's "Brand" attribute), and `subcategory` is the department.
  Researched providers and cameras for it, and added the decisions to the doc
  (§4.1a, §5.3a): a USB document camera on the Teabox PC; start with Claude Haiku; skip
  fashion-only taggers and hourly-billed trainable services; and a local classifier
  (Phase E) once Phase A has collected photos.
  Then built **Phase A — real item photos** (branch `photo-capture`): intake camera (live
  view on `localhost`, or the file picker / phone camera), photos as JPEG files in a
  `photos/` folder beside the database (keep it with `teabox.db` and the exe), shown on
  the item page, tag batch and POS cart; the `cv.ts` stub is gone. See `server/CLAUDE.md`
  / `web/CLAUDE.md` "Item photos". The live camera itself is untested (the app's browser
  pane blocks cameras) — try it with the real camera before Phase B.
- **v0.2.2** (2026-11-08) — what Liberty's store "inventory" accounts really are
  (shop purchases + walk-in donations, not expired consignments; no year-to-year
  carry-over; 50/50 store stock produced real payouts — see
  `Docs/Migrations/liberty-etl/reports/store_inventory_accounts_analysis.md` and the
  Sherry TODO below), then a new **`HOLDING` account type for Lost & Found**: sales
  credit nobody until staff claim the item for its owner's account ("Waiting to be
  claimed" on the account page; bulk "release to the store" by sale date). Liberty's
  lost & found (client 101550, account 2834) converted in the dev DB — its $2,892.48
  "balance" became derived unclaimed sales (pre-change copy in `dist-bin/arch/`).
  Then **consignment expiry**: with Settings > Store > "Donate automatically after 90
  days" (now the store's consignment period — 120 since 0.2.6) on, Teabox marks unsold consignments DONATED itself (hourly; ignores the old
  donate-if-unsold flag, per Sherry), and any donated or expired item can be **flipped
  to store inventory** — from its item page, or at the register when scanned (it was
  still on the floor). Store-owned intake records **how the store got it** (walk-in
  donation / purchase / trade, + cost); flips record "Expired Consignment" and a flip
  date. On in the dev DB: 4,579 expired consignments donated (copy before in
  `dist-bin/arch/teabox-arch20261108b-pre-autodonate.db`).
  Then Reports > **Year-End Inventory** (store-owned items from the last 3 years still on
  hand at a date, default last Dec 31 — what Sherry reports to the IRS; Summary PDF + item
  CSV), and payout statements now list the **newest payout first** (screen and PDF).
- **v0.2.1** (2026-11-07) — the owner's first round of feedback on 0.2.0, in two parts.
  **Round 1**: sans-serif numerals app-wide, account
  numbers (Liberty's `CLIENT.ACCOUNT`) as a column and in the account header ("Abby
  Dudley - 4545"), items shown and searchable as `<account#>-<item#>` (Liberty's
  `ACCOUNT-ITEM_NUM`), "ERP" → "Consignment" in the UI. See `server/CLAUDE.md`'s
  "Account and tag numbers"; the dev DB was numbered in place by `liberty-etl`'s
  `npm run backfill-tag-numbers` (pre-change copy in `dist-bin/arch/`).
  **Round 2**: Reports > **Payouts** (find which payout paid any item;
  itemized statements that reconcile to the balance) and **Active Items**, both with
  client-side PDF export (`web/src/lib/pdf.ts`), also reachable from the account page
  ("Print for consignor") and Day Detail. Not yet written up in release notes.
- **v0.2.0** (2026-10-13) — first versioned release after the 0.1.0 the owner took
  home on 2026-10-11 (commit `f4e2d01`); see `RELEASE_NOTES-v020.md`.

## Versioning

**Bump the patch number with every working session** (0.2.1 → 0.2.2 → …), even if
the session only touched one area — Drew's request (2026-11-07), so every exe he hands
out or tests is distinguishable in the sidebar footer. Do it in `server/`, `web/` and
`Docs/Migrations/liberty-etl/` together (`npm version <x.y.z> --no-git-tag-version` in
each — it updates `package-lock.json` too), add the session's work under that version
in "Built beyond the original punch list" above, and rebuild `dist-bin/teabox.exe` if
the session ends with a build. Minor/major bumps stay Drew's call.

## Open TODO — validate with the shop owner (Sherry)

Migrated consignor balances were **recomputed on 2026-10-12** (`liberty-etl`
`npm run repair-ledger`, applied to the live DB): the first migration had summed every
payable `CLIENT_TRANS` row — lifetime earnings, $1.53M — but Liberty settles a payout
by stamping `PAYOUT_ID` on the rows it covered, so only rows with no `PAYOUT_ID` are
owed: ~$39.6k positive across ~1,390 accounts (−$3.1k negative across ~120). The same
repair made Liberty's "N" (never bank-reconciled) payouts — every one a written check —
`PAID`. This is internally consistent (rows on payouts reconcile to payout totals
within ~$1k of $1.65M) but **not yet confirmed against Liberty's own screens**. Ask the
owner to read back from Liberty the balance owed for **one or two consignors she knows
well**, plus the biggest one (Liberty client 101550, "lost & found lost & found",
computed at $2,874.39 — itself probably a sticky-note account, not a person), and
compare with the account page / Inventory Audit > Payout Obligations.
If they disagree: Liberty's own balance report export becomes the authority (load its
per-client figures into `currentBalance` directly), or `HOLD_IND`/pending-code rows are
treated differently. Whether any "N" checks were never cashed can only come from bank
records.

**Also ask Sherry (2026-11-07, item numbers):** ~2,400 items on the floor (162k
migrated items overall) have no `<account#>-<item#>` — store-owned stock that Liberty no
longer links to any account (no `CLIENT_ITEM` row, no ledger credit). Teabox shows their
`LIB-` SKU instead. Ask what Liberty prints/shows for one of them (e.g. search Teabox
Inventory Audit for store-owned items with no tag number). Also (decided 2026-11-08: new store stock, walk-in donations and flips go to the built-in
"Store-Owned Inventory", 4546, each item recording how/when the store got it — the
800xx year buckets stay for Liberty-era history). While Liberty is
still in use, each new Liberty client takes the next number, so `npm run sync` will bump
the built-in store account's number (reported as a conflict) until cutover.

**Consignment period — answered 2026-12-05:** 120 days everywhere for Hidden Treasures
(Drew), replacing the 90 confirmed on 2026-11-08. Now `Store.consignmentDays` (see v0.2.6).
Reconciled the same day (Drew approved): auto-donate had run at 90 days from 2026-11-08,
so 1,303 automatically donated items were still inside 120 days — they're back to
Available in `dist-bin/teabox.db` (history entry per item, one `UNDO_AUTO_DONATE` audit
row; copy before at `dist-bin/arch/teabox-arch20261205c-pre-undonate.db`). Only items
whose latest status change was that automatic donation. The other 816 early donations are
past 120 days by now, so they stay Donated. All of this was superseded on 2026-12-06: the
re-migration started over, and expired consignments now **move to store inventory** instead
of being donated (see v0.2.7). **An exe built before that change can't run against
`dist-bin/teabox.db`** — `Store.autoDonate` was renamed `autoFlipToStore`, so its store
queries fail.
**Tell Sherry (2026-12-06):** expired consignments now stay on the books as store stock
until someone donates them (Inventory Audit > "Flipped from consignment" > label Donate >
Apply). Until they're cleared out, Year-End Inventory (her IRS count) includes them,
dated by when they flipped.

**Unclaimed consignor balances (2026-11-08):** when a consignor is confirmed never coming
back (e.g. deceased), Sherry zeroes the account with an offsetting entry rather than a
payout. Teabox has no such path yet — balances only change through checkout, Lost & Found
claims and payouts — so a "forfeit balance" adjustment (audited, reason required,
excluded from payout totals) is still to build. ~$14.6k sits on ~900 accounts with no
sale in 2+ years. Worth checking Missouri unclaimed-property rules before building.

**Also ask Sherry (2026-11-08, store "inventory" accounts):** analysis in
`Docs/Migrations/liberty-etl/reports/store_inventory_accounts_analysis.md` — the 800xx
year accounts are the shop's own purchases (vendor buys like Melissa & Doug,
closeout lots, bought used goods), not expired consignments; nothing rolls forward
between years. Several years were entered at 50/50 instead of 100% to store, so Liberty
paid "consignor" checks to those accounts (e.g. ~$16k on 2026-01-17, incl. $6,192 to
3810 Melissa & Doug), and Teabox imported them as real `PAID` payouts. **Answered
2026-11-08** (details in the report): store accounts are purchases plus, lately,
walk-in donations (no account wanted; the best go to the year account, the rest to
donate); the last 3 years' unsold store stock is reported to the IRS as inventory;
expired consignments are almost all donated but never logged (hence the ancient
"Available" stock and small unpaid balances), with the occasional unlogged flip to
store inventory; **Lost & Found (2834, the "biggest balance" above) is a holding
account** — unmarked drop-offs from known account holders, proceeds moved to the
person's account after sale, never paid out itself (now Teabox's `HOLDING` type, so
it's out of payout obligations; its ~1,080 unclaimed migrated sales, ~$6k gross, can be
released to the store by date once Sherry says how far back Liberty's hand-written
deductions already settled them). Still ask: (1) did the 50/50
payouts reach a real person or were they bookkeeping? (2) who sells the 2023–2026 bulk
lots? (3) are the ~460 Available items on the 2016–2022 accounts still on the floor?
Not done yet:
flagging 3810/1/2/658 etc. as store accounts, and excluding store-account payouts from
payout reports.

## The one rule that shapes everything

**Authorization reads only the active role in the session token — never the union of
a user's roles.** A person can hold multiple roles (e.g. Manager *and* Consignor) but
each login session is bound to exactly one, chosen at login (role picker) or via
"Switch Role" in the header. This is enforced server-side (`requireRole` middleware
reads `req.session.activeRole` only) and is the reason `UserRole` is a separate table
from `User` rather than a roles array on the user. See `server/CLAUDE.md` for the
token shape and the intake/POS/account rules that follow from it.

## Deliberate simplifications vs. the planning docs

- **SQLite only**, not Postgres+SQLite-fallback (zero external services to run; doubles as the docs' own "offline fallback" concept). Swap `server/prisma/schema.prisma`'s datasource to switch.
- **TypeScript** throughout; **Vite** instead of raw Webpack for the client.
- **No Docker/CI/cloud hosting**, no Hyperledger, no multi-store marketplace backend (no wireframe for it either, and not in `tasks.json`).
- Real hardware/cloud/CV/email are **stub adapters** in `server/src/adapters/` (clearly commented `STUB:`) — same interface a real integration would use, but they log/write locally instead of calling out. Business logic and data (Prisma/SQLite, RBAC, intake→POS→sale→payout) are real.

## Known gotchas already fixed once (don't reintroduce)

- **Local vs. UTC dates**: report bucketing must key by local calendar date consistently (see `localDateKey` in `server/src/routes/reports.routes.ts`) — mixing `toISOString()` with locale-based ranges silently drops "today" near a UTC day boundary.
- **Post-login/role-switch navigation** must go through the role-aware redirect (`HomeRedirect` in `web/src/App.tsx`), never a hardcoded path — a Consignor/Booth Owner sent to `/dashboard` hits Access Denied.
- **`tsc` output layout**: `server` has a separate `tsconfig.build.json` (`rootDir: "src"`) from the dev/typecheck `tsconfig.json` (which also includes `prisma/` for seed-script typechecking) — the two must not be merged, or `dist/index.js`'s `__dirname`-relative paths (static files, DB template) break.
- **`@yao-pkg/pkg`** only reads `package.json`'s `pkg` asset config when invoked as `pkg .` (via the `bin` field) — an explicit entry-file argument silently ships a binary missing the listed assets. See `server/scripts/build-linux.sh`.
- **Prisma SQLite `file:` URLs on Windows need forward slashes, not backslashes.** `path.join`'s native Windows separators (`file:C:\Users\...`) can be misread by Prisma's connector — the drive-letter colon plus backslashes confuses it. `bootstrap.ts`'s portable-mode `DATABASE_URL` normalizes to forward slashes (`file:C:/Users/...`) before setting it; do the same in any new code that builds one.
- **Never pass a Git-Bash-style path (`/c/Users/...`) as an absolute Prisma `DATABASE_URL`**, e.g. when running `prisma migrate deploy` by hand from Git Bash. Prisma's Windows engine is a native binary with no notion of MSYS path translation — it reads the leading `/` as "root of the current drive" and silently creates a literal `C:\c\Users\...` tree instead of erroring. Use a relative filename (resolved relative to `schema.prisma`'s directory, not your shell's cwd) or a real `C:/...` drive-letter path. See `Docs/windows-test-deploy-setup.md` for the full writeup.
- **Don't build a server-side "scanner adapter" for a physical USB barcode scanner.** Unlike a real printer or a CV service, a desktop USB barcode scanner (tested against the NetumScan NSA5) is HID keyboard-emulation hardware — no driver, no serial protocol, nothing to stub. It just types the decoded code + a terminator (Enter, by default) into whatever has focus. The entire "integration" is a plain `<input>` plus disciplined focus management (see `web/CLAUDE.md`'s "Barcode scanning" section) — resist the urge to model it after `adapters/printer.ts`.
- **Item intake no longer prints a tag as a side effect of `POST /items`.** Printing was pulled out into an explicit batch step — `IntakePage` queues each saved item and calls `POST /items/print-batch` once a clerk is ready — so entering several items from one drop-off only means one trip to the printer, not one per item. See `server/CLAUDE.md`'s "Ticket printing" section and `web/CLAUDE.md`'s "Ticket printing" section before wiring printing back into the intake handler.

- **Signed-in but every list is empty → stale session, not missing data.** A packaged
  install with a fixed `JWT_SECRET` (e.g. `config.env`) keeps accepting tokens across a
  database rebuild/re-migration, but the token's `storeId`/user ids point at the old
  database, so every store-scoped query returns nothing. Sign out and back in. (Open
  item: `authenticate`/`/auth/me` don't check the store/user still exist — making
  them 401 would force a re-login automatically.)
- **Denormalized columns must be kept in step by anything that bypasses the app.**
  `Account.lastSaleAt`, `Item.soldAt`, `Item.paidOutAt` exist because computing them
  live over ~900k items / ~850k sales took 7–40s. POS checkout and
  `generatePaidPayout()` stamp them; seed scripts and migrations must run the backfill
  `UPDATE`s from the schema migrations that added them. Don't "simplify" them back into
  live aggregates.
- **Every SKU encodes its own `itemNumber`** (`LIB-1162674` ↔ 1162674; `HT-2000000` ↔
  2000000). New items take one past the store's highest `itemNumber` (floor
  `Store.itemStartNumber`), which is collision-free only because of that invariant —
  keep it in any path that creates items.
- **Migrations that redefine a table (SQLite `new_X` + `INSERT … SELECT`) copy only the
  columns they knew.** When merging branches whose migrations touch the same table, check
  folder order: a fresh database applies them by name, so a redefine that sorts after
  another branch's `ADD COLUMN` silently drops it (fixed once in 0.2.7). Prove it with
  `prisma migrate diff --from-migrations … --to-schema-datamodel …`.
- **Large-table queries (SQLite, ~900k items)**: page server-side; avoid
  `ORDER BY … NULLS LAST` (it stops SQLite using the index — page dated/undated rows as
  two segments instead, see `itemList.service.ts`); scope relation filters before
  joining (`lines: { some: { item: … } }` on `Payout` scanned every `PayoutLine` in
  the store); check `EXPLAIN QUERY PLAN` against a copy of the real database, not the
  seed — the seed has ~20 items and hides all of this.

## Roadmap toward a real (small) commercial deployment

Discussed 2026-09-14: this app is currently built and hardened as a single install
per shop, not a hosted product. Work is staged in phases so nothing gets built ahead
of an actual decision that would reshape it.

**Phase 0 — abuse hardening (done):**
- `JWT_SECRET` no longer silently falls back to the well-known string in a packaged
  install — `ensurePersistedJwtSecret()` in `server/src/bootstrap.ts` generates a
  random per-install secret on first run and persists it next to the database
  (`jwt-secret` file) if no explicit value is configured.
- Server binds to `127.0.0.1` by default (`HOST` env var to opt into LAN/wider
  exposure) — see `server/src/index.ts` and `config.env.example`. No TLS story exists
  yet, so this prevents a fresh install from being reachable over plain HTTP from
  other devices by default.
- `helmet()` added for standard response headers (CSP left off deliberately — needs
  a dedicated pass tuned against the built web client before enabling).
- Rate limiting (`express-rate-limit`) on `POST /api/auth/login` and
  `/api/auth/select-role` — see `server/src/routes/auth.routes.ts`.
- `CORS_ORIGIN` no longer applied by default in a packaged run (same-origin static
  serving needs no CORS); still applied in dev and whenever `CORS_ORIGIN` is set
  explicitly.
- **Known remaining gap, not yet done**: no forced password rotation after
  `inviteUser`'s temp password — a temp password can quietly become permanent
  forever. Needs a schema change (`User.mustChangePassword` or similar) plus a web
  gate; deferred because it's a bigger change than the rest of this list, not because
  it's unimportant.

**Phase 1 — blocked on client input:**
- Real email delivery to replace the `server/src/adapters/email.ts` stub (needed for
  `inviteUser`'s temp-password email and any real password-reset flow). Waiting on
  the client's email provider/preferences before choosing an integration.

**Phase 2 — backup, not yet started:**
- Real disaster-recovery backup of the local SQLite file — proposed approach is
  Litestream-style continuous WAL shipping to cloud object storage (DO Spaces/S3),
  *not* a database-log-based CDC/event stream (SQLite's `-journal`/`-wal` files are
  page-level and get truncated/checkpointed away — not a semantic change log worth
  building on). Scope this as backup/restore, and the deliverable is a **tested
  restore**, not just "backups are being taken."
- Explicitly not doing here: Kafka/streaming CDC. This DR backup is per-store and
  one-way to cold storage — it's independent of, and needed regardless of, the
  Phase 3 sync direction below.

**Phase 3 — chosen direction (discussed 2026-09-14), not yet built:**

The end goal was never "hosted SaaS." It's a product that keeps running a single
shop with **no live internet dependency**, plus **cross-store browsing** as an
intended feature for operators running more than one location. Those two read as
contradictory (SaaS-style shared visibility vs. offline-first) until split apart:

- *"Must function without internet"* is about **authority** — each store is the sole
  writer of its own data (intake, POS, payouts, consignor balances), always, whether
  or not it can reach anything else. This doesn't change at all from today's
  architecture; `storeId` scoping already does the isolation work.
- *"Cross-store browsing"* is about **visibility into another store's state**, which
  can never be truly real-time for a store that's allowed to be offline — no
  architecture changes that fact. So the only honest version of the feature is "as of
  the last successful sync," which is not a compromise forced by the offline
  requirement, it's just what the feature actually means. Once framed that way, the
  two requirements don't conflict.

Chosen shape — one-way outbox to a dumb cloud aggregator, not a shared live database:

- Every local write appends a row to a per-store, append-only outbox table: entity,
  op, payload, and a **local monotonic sequence number** (not a timestamp — store
  machines can't be assumed to agree on clocks, especially after being offline for
  days). A background job pushes unsent rows whenever connectivity exists.
- The cloud side only ever ingests; it never pushes writes back down as
  authoritative. It materializes everyone's outbox into one **read-only** aggregate
  that any store can query for cross-store browsing when online. It does not need to
  be always-up for any store's own operations to keep working — if it's down, every
  store keeps running and cross-store browsing just goes stale until it's back. This
  is what avoids "SaaS baggage": no uptime SLA on the critical path, no multi-tenant
  isolation hardening, could be one lightweight box per customer/chain rather than a
  universal shared platform.
- Cross-store data is **read-only from every store's perspective** — nobody at Store
  A ever writes into Store B's data. This is what keeps the whole thing simple: no
  merge/conflict-resolution logic needed anywhere, which is normally the expensive
  part of offline-first sync.
- If browsing needs to keep working while the *browsing* store is itself offline,
  cache the last successful pull from the aggregate locally — same trick, one hop
  further down, still read-only so still no merge logic.
- **Watch for this later**: if browsing ever grows an action like an inter-store
  transfer ("ship this item from Store B to Store A"), that's two stores' state
  needing to agree on one fact, which *does* need real coordination (even if it's
  just a request/accept flow, not a live lock). Decide that deliberately when it's
  actually requested — don't back into it.
- `runHeartbeatSync()` in `server/src/adapters/cloudSync.ts` already sketches the
  right shape for the push side (a periodic app-level push, not log tailing).
- Concrete recommendation (2026-10-13), and what carries over from the Liberty sync
  (origin markers, owner-wins conflict rule, recompute-don't-replay, `SyncRun` log):
  `Docs/sync-design.md`.

This also resolves the self-hosted-vs-SaaS framing from earlier: it's neither — each
shop stays a self-contained install (today's model, unchanged), with a thin optional
cloud aggregator layered on top purely for the cross-store read path.
