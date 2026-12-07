# web/

React + TypeScript + Vite + Tailwind. Dev: `npm run dev` (:5173, proxies `/api` to
`:4000`, or to `API_PROXY_TARGET` if set — `.claude/launch.json`'s `server-alt`/`web-alt`
run a second stack on :4001/:5174 beside a running `teabox.exe` holding :4000). Ming Dynasty theme tokens in `tailwind.config.js`: `crimson #b91c1c`,
`crimson2 #a62c2b`, `gold #d4af37`, `ink #1a1a1a`, `bone #f8f3e7`. Shared visual
primitives (`Card`, `StatCard`, `Badge`, `Button`, the gold corner-tick decoration) in
`src/components/Card.tsx` / `.corner-ticks` in `src/index.css`.

**Numbers are sans-serif** (owner feedback on 0.2.0): `index.css` declares a
"Teabox Numerals" `@font-face` with a `unicode-range` covering only digits and
`# $ % , - . / :`, mapped to local system sans fonts (Segoe UI on Windows — no web font,
so it works offline), and puts it first in `body`'s / Tailwind `serif` font stack. The
browser takes just those glyphs from it; letters stay Playfair/Noto Serif. Plus
`tabular-nums` so columns line up. Don't fix number readability per component.

**Item and account numbers**: show items with `itemNo(item)` (`src/lib/itemNumber.ts`) —
the `"<account#>-<item#>"` tag number staff use, falling back to the SKU when an item has
none — and accounts with `accountLabel()` ("Abby Dudley - 4545"). Tables label the
column "Item #" and keep the SKU in a `title` tooltip; the barcode still renders the SKU.
Search boxes accept a tag number (see `server/CLAUDE.md`'s "Account and tag numbers").
The Accounts list has an "Account #" column (sortable; an all-digit search is also a
number prefix), and `AccountPicker` matches account numbers (exact match first).

## Auth state (`src/auth/AuthContext.tsx`)

Single context holds `user` (decoded `/auth/me`, or null), `loading`, and
`needsSetup` (from `/setup/status` — only meaningful when `user` is null; an existing
session always implies setup already happened). `login/selectRole/switchRole` all
call the matching server endpoint, store the JWT (`src/api/client.ts`'s
`setToken`/localStorage), then re-fetch `/auth/me`. `refresh()` is exposed for
`SetupWizardPage` to pull the newly-issued session in after `/setup/complete`.

## Routing gate (`src/App.tsx`)

Order matters: `loading` → blank; else if `!user && needsSetup` → force `/setup`
regardless of requested path (new deployment, no session yet); else render `Routes`.
`HomeRedirect` (root path) picks the landing page **by active role** — staff →
`/dashboard`, `BOOTH_OWNER` → `/booth-pricing`, `REGISTER` → `/pos`, else → `/portal`. Always navigate
through `"/"` (or call nothing and let this resolve) after login/role-select/switch —
never hardcode a destination route, since it depends on the role just chosen.
`RequireRole` (`src/auth/RequireRole.tsx`) wraps each route as a **UX-only** gate
(redirects to `/access-denied`); the server's `requireRole` middleware is the actual
security boundary.

## Role → screen matrix (`src/auth/roles.ts`)

`NAV_ENTRIES` is the single list driving both the sidebar (`AppShell.tsx`) and
`App.tsx`'s per-route `RequireRole` — one definition instead of two lists that could
drift. Mirrors `server/src/lib/enums.ts::ROLES` by hand (no shared package between
the two apps — update both if roles change).

## Pages (`src/pages/`)

| Path | Component | Roles | Notes |
|---|---|---|---|
| `/setup` | `SetupWizardPage` | none (pre-auth) | 3-step: Welcome → Shop → Owner. Blocked once `needsSetup` is false. The Shop step has optional item-tag prefix / first-number fields (blank = TBX from 1). |
| `/login` | `LoginPage` | none | Handles the multi-role picker step inline. Also badge sign-in: a scan into the autofocused Email field (value starting `TBXB-` + Enter) is routed to `/auth/badge-login`, as is the explicit "Or scan your badge" field / Camera button. |
| `/dashboard` | `DashboardPage` | staff | Role-specific widgets from `/reports/dashboard`. |
| `/inventory`, `/inventory/:id` | `InventoryPage`, `ItemDetailPage` | staff | Inventory: whole-store table, server-side via `GET /items/browse` — search, Category/Status dropdowns, Received/Sold/Paid-out date ranges, every column sortable, 50 per page with the shared `components/Pager.tsx`, all state in the URL. Item detail: Edit Item (inline form — every descriptive field, prices, status, account via the shared `components/AccountPicker.tsx`), Reprint Tag (`POST /items/print-batch` with one id), Delete Item (Manager+), Flip to Store Inventory (when the server says `flippable`). Colored Tag Mode panel under Pricing (staff only): today's register price vs. the consignor's price, next steps, expiry date. Shows/edits "Store got it" (acquisition + cost, Manager+). Controls a role/sold state can't change are disabled with the reason shown; the server (`PATCH`/`DELETE /items/:id`, see `server/CLAUDE.md`'s "Item edit / delete") is the real gate. A Photos section shows the main photo large with thumbnails; staff can Add Photos (the same `PhotoCapture`, uploading straight onto the item), Make Main and Delete Photo. |
| `/intake` | `IntakePage` | staff + Consignor/Booth Owner | Locked "Intake For" card vs. a required account search (`components/AccountPicker.tsx` — type-to-search by name/email/phone, ↑/↓/Enter; stays selected across saves so one drop-off is entered without re-picking) — mirrors `resolveIntakeAccountId` server-side. Saving queues a tag into the "Tag Batch" panel instead of printing immediately — see "Ticket printing" below. The "Intake Photos" card is `components/PhotoCapture.tsx` (see "Item photos" below); Save waits for uploads and sends `photoIds`, and each Tag Batch entry shows its main photo. **Photo suggestions** (`lib/useVisionSuggestions.ts`, when on in Settings): ~1.2s after the uploaded photos stop changing, the page queues a job (one per distinct photo set, ≤4 photos) and polls it; on completion it fills only fields that are empty or still hold an untouched earlier suggestion — gold left edge + "from photos" until edited — and shows low-confidence or conflicting values as "Suggested: … Use" hints, plus flags (several items, damage…) under the photos. It never overwrites typing and never blocks Save; Save sends `visionJobId` + `visionApplied`. The Brand field is labelled "Item type (Brand field)" when the store's field style is LIBERTY. A store-owned target account adds a required "How did the store get it?" (walk-in donation / purchased / trade, `lib/acquisition.ts`) and an optional cost for purchases/trades; the choice sticks across saves like the account. Category and Department (`Item.subcategory` — LADIES, MENS, KITCHEN…) are free text with `<datalist>` suggestions from `GET /items/categories` (staff only) and `GET /items/subcategories`. |
| `/pos` | `PosPage` | staff + Register | Scan input + "Search Inventory" modal (tagless items) + camera scanner (`components/BarcodeScanner.tsx`, lazy-loaded) + checkout. Scanning a DONATED item (lookup 409 with `donated`, read from `ApiError.body`) asks to flip it to store inventory and adds it to the cart. Colored Tag Mode: each line charges the item's `pricing.shopperPrice` with a markdown note (`lib/coloredTags.ts` `shopperLabel()`); clicking a line's price changes it (`PriceCell`; Enter is `preventDefault`ed so it doesn't also submit the scan form). Cart rows and search results show the item's main photo, to check the item against its tag. |
| `/accounts`, `/accounts/:id`, `/accounts/:id/payouts/:payoutId` | `AccountsPage` (→ `AccountList` / `AccountDetail` / `PayoutDetail`) | staff | Tabbed by `accountType`; Donor tab never renders a balance column. Search box filters the loaded tab client-side on every keystroke (name/email/phone; `useDeferredValue` keeps typing smooth over ~3.5k rows); column headers sort. Paged 50 rows at a time, client-side (the whole tab is already loaded for instant search). Tab, search, sort and page all live in the URL (`?tab=&q=&sort=&dir=&page=`) so detail pages' "← Back" returns to the same slice; any change but paging resets to page 1. These tables and Inventory share `components/Pager.tsx` (`Pager` + `rangeLabel`). Email is searchable but deliberately not a column. "Latest Payout" (balance-bearing tabs; newest non-`REJECTED` payout, computed live by `GET /accounts`) links to `/accounts/:id#payouts`, which `AccountDetail` scrolls to once loaded. Account detail's payout history is `pages/accounts/AccountPayouts.tsx` — 5 per page via `GET /accounts/:id/payouts`, date range + search over the paid-out items' descriptions, controls in the URL under `p`-prefixed keys (`pq`/`pfrom`/`pto`/`ppage`) so they don't collide with the item table's; each payout opens `PayoutDetail`, its itemized `PayoutLine`s (see `server/CLAUDE.md`'s "Accounts"). Its item table is `pages/accounts/AccountItems.tsx`: server-side filter/sort/paging via `GET /accounts/:id/items`, every control in the URL; date filters are converted to local-midnight epoch ms client-side (root `CLAUDE.md`'s local-vs-UTC gotcha). A Show filter (Active — the default / Inactive / All, `?show=`) hides dormant accounts; "No activity since" (`?idle=`, keyed on the list's Last Activity = latest intake/sale/payout) finds dormant ones. **Select mode** (Owner/Manager/Admin): row checkboxes, header checkbox = this page with a Gmail-style "Select all N matching" banner, Shift-click ranges (in current sort order, across pages), and a sticky bar (count, balance, Mark Inactive/Active) posting once to `POST /accounts/bulk-status`. Selection survives search/paging (the bar counts selected rows the current filters hide) but resets on tab/Show change; the account page has an "Inactive" checkbox beside "Store account" (see `server/CLAUDE.md`'s "Active flag"). The **Lost & Found** tab lists `HOLDING` accounts (no balance column); their account page adds `pages/accounts/HeldItems.tsx` — "Waiting to be claimed" (sold-unclaimed and on-floor totals, search incl. tag number, select items + `AccountPicker` "Claim for…", and "Release older sales to the store" by sale date; Manager+) — and an item on one says so on its detail page. The Store tab lists the built-in STORE account ("Built-in" badge) plus `isStoreAccount` accounts; Owner/Manager/Admin toggle that flag on the account page (server refuses while a balance is owed) or tick it in "+ Add Account" (Owner/Manager/Admin only, hidden on the Store tab). |
| `/portal` | `ConsignorPortalPage` | Consignor/Vendor/Donor | Self-service, own account only (`/accounts/me/profile`). |
| `/booth-pricing` | `BoothOwnerPricingPage` | Booth Owner (own items) + Manager/Owner (pick a booth) | Inline price edits + bulk % adjustment. |
| `/reports` | `ReportsPage` | Manager/Owner/Admin | Tabs, all state in the URL (`?tab=` sales / day / sign-in / barcode / print / vision, `&date=&days=`; Print Queues adds `job`/`pq`/`pfrom`/`pto`/`ppage`). `date` is shared: the summary's "as of" day is the day Day Detail opens on. **Daily Sales Summary** (`pages/reports/SalesSummary.tsx`): Comparables table (day / week to date / year to date × this year, last year, change) and a 7–90 day ledger with LY under every figure plus a sales chart with LY ghost bars; clicking any row or bar opens that day's Day Detail; CSV export via raw `fetch` (blob download, not the JSON api client). Comparables include **Markdown Margin** (Colored Tag Mode: what the store kept, `Metrics.markdownMargin`). **Day Detail** (`DayDetail.tsx`): stat strip (+ Markdown Margin when non-zero) + Sold (grouped into transactions; a line shows its tag price and consignor price when they differ) / Added / Priced / Tags Printed / Payouts, each linking to the item, account, print run or payout detail. **Print Queues** (`PrintQueues.tsx`): paged list of every print run, search by SKU/description, date range; a run shows its tags as printed (`components/TagLabel.tsx`, shared with intake), flagged if the item changed or was deleted since, with Reprint All / Reprint Selected. Formatting/date helpers in `reportFormat.ts` (local calendar keys, same rule as the server). **Payouts** (`PayoutsReport.tsx`, URL keys `po…`): payouts store-wide or for one account (`AccountPicker`), date range + quick ranges, Paid/All, search by item # / payout # / check # / name; rows expand into itemized lines with the searched item highlighted; with an account, a Statement view shows every payout itemized plus "sold, not yet paid" (and any un-itemized balance). **Year-End Inventory** (`YearEndInventory.tsx`, keys `ye…`: `yedate` default last Dec 31, `yeyears` default 3): store inventory on hand at a date for the IRS count — totals, by year acquired and by how the store got it, paged item list; Summary PDF (client-side) and Item List CSV (server, blob download). Payout statements list the newest payout first (server order — no client-side reverse). **Active Items** (`ActiveItemsReport.tsx`, keys `ai…`): Available + Pending items, optionally one account, with consignor share. Both export PDFs — Statement PDF, List PDF, per-payout PDF, Active Items PDF — built client-side by `lib/pdf.ts` (jsPDF + jspdf-autotable, lazy-loaded, compressed, works offline) from builders in `pages/reports/reportPdfs.ts`; the account page's "Print for consignor" card and `PayoutDetail`'s Download PDF reuse them, and Day Detail's Payouts section links into the report for that day. **Photo Suggestions** (`VisionReport.tsx`, `?tab=vision`): suggestions made, items saved with one, average wait, month's spend vs cap, per-field match rates (and "kept when filled"), cost by model. Also two tools in `pages/reports/`: **Employee Sign-In Sheet** (`SignInSheet.tsx` — issues/rotates/revokes scan-to-login badges and prints them; plaintext codes exist only in component state while the sheet is on screen) and **Barcode Generator** (`BarcodeGenerator.tsx` — any text → PNG, fully client-side). Both offer Code128 or QR via `lib/codeImage.ts`. |
| `/audit` | `AuditPage` (→ `pages/audit/Explorer.tsx` / `Obligations.tsx`) | Manager/Owner/Admin | Inventory Audit. **Explore** (default): preset buttons (expired consignments, flipped from consignment — where staff mass-donate expired stock the store took over —, never tagged, inactive owners, old store stock, unlabeled), search, removable filter chips; totals strip (items, retail, consignor share, store share); a faceted pivot — pick a "Break down by" dimension, click rows to toggle filters (several in one dimension = OR); a labels panel with review progress and per-label Apply (Owner/Admin; confirm dialog states the effect); a paged item table with checkboxes, Gmail-style "select all N matching" (labels by filter server-side) and a sticky label bar. All state in the URL: one param per filtered dimension (same names as the API), `groupBy`, `q`, `sort`, `dir`, `page`; filter/grouping changes push history, paging replaces. **Payout Obligations** (`?view=obligations`): owed / active-owed / negative / floor value, balances aged by last activity, floor value by owner (links into Explore), top 50 balances, negatives — with a "pending owner validation" note (root `CLAUDE.md` TODO). Vocabulary (dimension/value/label names) in `pages/audit/auditVocab.ts`, mirroring the server's `DIMENSIONS`. The consignment period in the age/expired labels and the page intro comes from `GET /settings/store` (`AuditPage` calls `setConsignmentDays()`; the `90d-1y` age key is historical). |
| `/settings` | `SettingsPage` | Manager/Owner/Admin | Tabbed; Users & Permissions restricted further to Owner/Admin inside the page. Store tab: "Consignment period (days)" (`Store.consignmentDays`, Hidden Treasures 120 — every "N days" text on the tab follows it), "Move to store inventory automatically after N days" switch (Owner/Admin; `Store.autoFlipToStore`), Colored Tag Mode switch with editable shopper (months) / consignor (days) step tables and a worked example for an item taken in on the 15th, and item-tag prefix + starting number with a live "Next item" preview — editable by Owner/Admin, read-only for Managers (see `server/CLAUDE.md`'s "Barcode values"). Below it, **Photo suggestions** (on/off, model with rough per-item cost, field style, monthly cap with this month's estimated spend; says when the server has no API key). |

## Barcode scanning (`PosPage`'s "Scan Input")

Physical USB barcode scanners (tested against the NetumScan NSA5, an omnidirectional
desktop scanner) are HID keyboard-emulation devices — no driver, no serial/COM mode.
Decoding a barcode just "types" the code into whatever element has focus, followed by
a terminator (Enter/CR by that device's default). That means the plain `<input>` in
`PosPage` *is* the entire scanner integration; there's no server-side "scanner
adapter" the way `printer.ts` stubs a real printer, because there's no protocol to
implement — the OS already presents it as a keyboard.

The only real failure mode is focus: if a clerk clicks elsewhere on the page first,
the next scan's keystrokes go nowhere. `PosPage` re-focuses the scan input after
every state change that could have stolen it (cart update, modal close, checkout) and
on any stray click that isn't on another field/button/modal — see the `focusScanInput`
calls and the document `click` listener in `PosPage.tsx`.

`components/BarcodeScanner.tsx` (camera-based, via `@zxing/browser`, lazy-loaded) is a
secondary input path for devices with a camera but no physical scanner attached — not
a replacement for the HID path above, which is what real registers use.

`components/Barcode.tsx` is the write/render side — renders any `Item.sku` (see
`server/src/lib/barcode.ts::formatBarcode`) as a real Code128 barcode via `jsbarcode`.
Used on `IntakePage` (in place of the old disabled "assigned automatically" input,
once `result.sku` comes back from the save) and on `ItemDetailPage` next to the SKU
line, so the same tag/barcode that's on the physical item can be reprinted or
re-scanned for verification.

`lib/codeImage.ts` is the raster counterpart: renders any value to a PNG data URL as
Code128 (`jsbarcode` on a canvas) or QR (`qrcode`), for the Reports page's sign-in
sheet and Barcode Generator. Code128 is ASCII-only — `barcodeUnsupportedReason()`
catches non-ASCII/over-long input up front and points the user at QR (UTF-8) instead.
Print-only regions use `.print-area` / `.no-print` from `index.css`.

## Ticket printing (`IntakePage`'s "Tag Batch" panel)

Saving an item no longer prints its tag right away — `handleSave` pushes the newly
created item (id/sku/description/category/size/price) into a `batch` array instead,
rendered as a "Tag Batch" `Card` below the intake form. Each queued entry is shown via
`TagPreview` (wrapping the shared `components/TagLabel.tsx`, also used by Reports >
Print Queues), a small mock label: description, a "Category · Size" pertinent-info line
(the department + size fields a clothing tag needs), price, and a real `Barcode` for
the item's `sku` — meant to look like what the physical tag will actually contain, not
just a confirmation. A ✕ on each preview removes it from the batch only (the `Item`
stays saved either way); "Print Batch (N)" posts all queued item IDs to `POST
/items/print-batch` (see `server/CLAUDE.md`) and clears the batch on success. Each
batch is recorded as a print job, so it can be found and reprinted from Reports > Print
Queues.

This means a clerk can enter several items from one consignor drop-off in a row and
print all their tags in one trip to the printer, instead of the previous per-item
auto-print. The "Size" field on the intake form (next to Category/Brand) was added
specifically to feed this — `Item.size`/`category` already existed in the schema and
intake route, just weren't exposed in this form before.

## Item photos (`components/PhotoCapture.tsx`, `components/PhotoThumb.tsx`, `lib/photoImage.ts`)

Phase A of `Docs/cv-intake-design.md`; server side in `server/CLAUDE.md`'s "Item photos".
`PhotoCapture` has two inputs feeding one pipeline: a **live view** (`getUserMedia`,
asks for up to 4K; Space = photo, L = label close-up when focus isn't in a field; camera
choice and on/off remembered in `localStorage`) — only on a secure context, i.e. https or
`http://localhost` on the Teabox PC itself — and an **"Add Photo"** file input with
`capture="environment"`, which opens a phone's own camera over plain http too. Each shot
goes through `lib/photoImage.ts` (Chromium `ImageCapture.takePhoto()` for full sensor
resolution, else a video-frame grab; EXIF orientation applied; 1600px JPEG + 320px
thumbnail; metadata dropped by the canvas re-encode) and is uploaded immediately. The
first photo is the main one (★ promotes another). On an item page (`itemId` prop) each
upload is attached to the item at once.

Photos need the bearer token, which `<img src>` can't send, so `PhotoThumb` /
`usePhotoUrl` fetch via `api.blob()` and show an object URL; thumbnails are cached for
the page's lifetime, full-size images are revoked on unmount. The desktop app's browser
pane blocks camera access, so the live view can only be tried in a real browser.

## API client (`src/api/client.ts`)

Thin wrapper (`api.get/post/put/patch/del`, plus `upload` for multipart and `blob` for binary GETs) auto-attaching the bearer token and throwing
`ApiError` with the parsed server error on non-2xx. CSV export bypasses it
deliberately (needs a `Blob`, not JSON).
