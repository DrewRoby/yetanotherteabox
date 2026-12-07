import { Router } from "express";
import { z } from "zod";
import { coloredTagSettings, priceItem } from "../services/coloredTags.service";
import { prisma } from "../lib/prisma";
import { authenticate } from "../middleware/auth";
import { requireRole } from "../middleware/requireRole";
import { recordAudit } from "../lib/audit";
import { CONSIGNMENT_TYPES, INTAKE_CONSIGNMENT_TYPES, ITEM_STATUSES } from "../lib/enums";
import { IntakeAccountError, nextItemIdentity, resolveIntakeAccountId } from "../services/items.service";
import { itemListQuerySchema, listCategories, listItems } from "../services/itemList.service";
import { loadPrintableItems, printItemsAsJob } from "../services/printJobs.service";
import { PhotoError, attachIntakePhotos, deletePhotoFiles } from "../services/photos.service";
import { linkJobToItem } from "../services/vision.service";
import { parseTagNumber } from "../lib/barcode";
import { FlipError, flipReason, flipToStore } from "../services/expiry.service";

export const itemsRouter = Router();
itemsRouter.use(authenticate);

// Inventory Browser — staff-wide view of the store's inventory.
itemsRouter.get("/", requireRole("SYSTEM_ADMIN", "OWNER", "MANAGER", "EMPLOYEE"), async (req, res) => {
  const { q, category, status, accountId } = req.query;
  const items = await prisma.item.findMany({
    where: {
      storeId: req.session!.storeId,
      ...(status ? { status: String(status) } : {}),
      ...(category ? { category: String(category) } : {}),
      ...(accountId ? { accountId: String(accountId) } : {}),
      ...(q
        ? (parseTagNumber(String(q)) ?? {
            OR: [
              { description: { contains: String(q) } },
              { brand: { contains: String(q) } },
              { sku: { contains: String(q) } },
            ],
          })
        : {}),
    },
    include: { account: { select: { id: true, name: true, accountType: true } } },
    orderBy: { intakeDate: "desc" },
    take: 200,
  });
  res.json(items);
});

// Inventory page: the whole store's items, filtered/sorted/paged server-side — see
// services/itemList.service.ts. (GET / above stays as-is for the Booth Owner Pricing
// page, which wants a plain array for one account.) Registered before GET /:id so
// "browse"/"categories" aren't taken for item ids.
itemsRouter.get("/browse", requireRole("SYSTEM_ADMIN", "OWNER", "MANAGER", "EMPLOYEE"), async (req, res) => {
  const parsed = itemListQuerySchema.safeParse(req.query);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });
  const { query, page, pageSize } = parsed.data;
  const result = await listItems({ storeId: req.session!.storeId }, query);
  res.json({ ...result, page, pageSize });
});

itemsRouter.get("/categories", requireRole("SYSTEM_ADMIN", "OWNER", "MANAGER", "EMPLOYEE"), async (req, res) => {
  res.json(await listCategories(req.session!.storeId));
});

// Departments (subcategory) used in the last two years, most-used first — the intake
// form's suggestion list. Same roles as intake.
itemsRouter.get("/subcategories", requireRole("SYSTEM_ADMIN", "OWNER", "MANAGER", "EMPLOYEE", "CONSIGNOR", "BOOTH_OWNER"), async (req, res) => {
  const rows = await prisma.item.groupBy({
    by: ["subcategory"],
    where: { storeId: req.session!.storeId, subcategory: { not: null }, intakeDate: { gte: new Date(Date.now() - 2 * 365 * 864e5) } },
    _count: { _all: true },
    orderBy: { _count: { subcategory: "desc" } },
    take: 150,
  });
  res.json(rows.map((r) => r.subcategory));
});

itemsRouter.get("/:id", async (req, res) => {
  const item = await prisma.item.findFirst({
    where: { id: req.params.id, storeId: req.session!.storeId },
    include: {
      account: true,
      photos: { orderBy: { sortOrder: "asc" }, select: { id: true, role: true, sortOrder: true, width: true, height: true, createdAt: true } },
      history: { orderBy: { timestamp: "desc" } },
      // Lets the detail page show the sale and know up front what PATCH/DELETE
      // will refuse (sold items' price/status/account; any financial record).
      sales: {
        select: { id: true, saleDate: true, salePrice: true, listPrice: true, consignorPrice: true },
        orderBy: { saleDate: "desc" },
      },
      _count: { select: { payoutLines: true } },
    },
  });
  if (!item) return res.status(404).json({ error: "Item not found" });

  const session = req.session!;
  const isStaff = ["SYSTEM_ADMIN", "OWNER", "MANAGER", "EMPLOYEE"].includes(session.activeRole);
  const ownsItem = session.accountId === item.accountId;
  if (!isStaff && !ownsItem) {
    return res.status(403).json({ error: "Not authorized to view this item" });
  }
  // flippable: why the item page may offer "Flip to store inventory" (null = it can't).
  // pricing (staff only): Colored Tag Mode's current shopper/consignor prices — the
  // shopper/consignor difference is the shop's business, not the consignor's.
  const tagSettings = await coloredTagSettings(session.storeId); // also carries the store's consignmentDays
  const flippable = flipReason(item, tagSettings.consignmentDays);
  if (!isStaff) {
    const sales = item.sales.map(({ consignorPrice, listPrice, ...s }) => ({
      ...s,
      salePrice: consignorPrice ?? s.salePrice, // what the consignor's credit was figured on
    }));
    return res.json({ ...item, sales, flippable });
  }
  const pricing = item.status === "AVAILABLE" || item.status === "PENDING"
    ? priceItem(item, tagSettings)
    : null;
  res.json({ ...item, flippable, pricing });
});

const intakeSchema = z.object({
  description: z.string().min(1),
  category: z.string().min(1),
  subcategory: z.string().optional(),
  brand: z.string().optional(),
  style: z.string().optional(),
  pattern: z.string().optional(),
  size: z.string().optional(),
  serialNumber: z.string().optional(),
  condition: z.string().optional(),
  // How the store got it — store-owned accounts only (lib/enums.ts CONSIGNMENT_TYPES).
  consignmentType: z.enum(INTAKE_CONSIGNMENT_TYPES as [string, ...string[]]).optional(),
  cost: z.number().min(0).optional(), // what the store paid, for purchases/trades
  priceQuickSale: z.number().positive().optional(),
  price: z.number().positive(),
  pricePremium: z.number().positive().optional(),
  accountId: z.string().nullable().optional(),
  // Photos uploaded during this intake (POST /photos), main photo first.
  photoIds: z.array(z.string()).max(12).optional(),
  // The photo-suggestion job behind this intake, and which fields the page filled from
  // it — scored against what was saved (services/vision.service.ts linkJobToItem).
  visionJobId: z.string().optional(),
  visionApplied: z.array(z.string()).max(10).optional(),
});

// Item Intake. accountId resolution follows resolveIntakeAccountId's rules — see
// that function for the Consignor/Booth-Owner-vs-staff branch (tasks 825fcb1e,
// 1a912596, c3ec7969). Logs an INTAKE history entry. Tag printing is deferred to
// POST /print-batch below — IntakePage queues each saved item into a batch instead
// of printing one tag at a time, so a clerk entering several items walks to the
// printer once.
itemsRouter.post("/", async (req, res) => {
  const parsed = intakeSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });

  let accountId: string;
  try {
    accountId = await resolveIntakeAccountId(req.session!, parsed.data.accountId);
  } catch (err) {
    if (err instanceof IntakeAccountError) return res.status(400).json({ error: err.message });
    throw err;
  }
  if (parsed.data.consignmentType || parsed.data.cost != null) {
    const target = await prisma.account.findUniqueOrThrow({ where: { id: accountId }, select: { accountType: true, isStoreAccount: true } });
    if (target.accountType !== "STORE" && !target.isStoreAccount) {
      return res.status(400).json({ error: "How the store got an item (and its cost) only applies to store-owned stock" });
    }
  }

  // itemNumber + sku are assigned inside the same transaction as the create so two
  // concurrent intakes for this store can't compute the same number (see
  // nextItemIdentity in items.service.ts).
  const storeId = req.session!.storeId;
  const item = await prisma.$transaction(async (tx) => {
    const { itemNumber, sku, tagAccountNumber, accountItemNumber } = await nextItemIdentity(tx, storeId, accountId);
    const created = await tx.item.create({
      data: {
        sku,
        itemNumber,
        tagAccountNumber,
        accountItemNumber,
        description: parsed.data.description,
        category: parsed.data.category,
        subcategory: parsed.data.subcategory,
        brand: parsed.data.brand,
        style: parsed.data.style,
        pattern: parsed.data.pattern,
        size: parsed.data.size,
        serialNumber: parsed.data.serialNumber,
        condition: parsed.data.condition,
        consignmentType: parsed.data.consignmentType,
        cost: parsed.data.cost,
        priceQuickSale: parsed.data.priceQuickSale,
        price: parsed.data.price,
        pricePremium: parsed.data.pricePremium,
        status: "AVAILABLE",
        accountId,
        storeId,
        history: {
          create: [
            {
              changeType: "INTAKE",
              newValue: `Intake at $${parsed.data.price.toFixed(2)}`,
              changedById: req.session!.sub,
              activeRole: req.session!.activeRole,
            },
          ],
        },
      },
    });
    await attachIntakePhotos(tx, req.session!, created.id, parsed.data.photoIds ?? []);
    return created;
  }).catch((err) => {
    if (err instanceof PhotoError) return err;
    throw err;
  });
  if (item instanceof PhotoError) return res.status(item.status).json({ error: item.message });

  await recordAudit(req.session!, "Item", item.id, "INTAKE", { accountId, sku: item.sku, photos: parsed.data.photoIds?.length ?? 0 });
  if (parsed.data.visionJobId) {
    await linkJobToItem(req.session!, parsed.data.visionJobId, item.id, parsed.data.visionApplied ?? []).catch((err) =>
      console.error("Could not link photo suggestion to item", err)
    );
  }
  res.status(201).json({ item });
});

const printBatchSchema = z.object({
  itemIds: z.array(z.string()).min(1),
  // Label for Reports > Print Queues only ("INTAKE" from IntakePage's Tag Batch, "ITEM"
  // from an item page's Reprint); doesn't change what is printed.
  source: z.enum(["INTAKE", "ITEM"]).default("INTAKE"),
});

// Prints a batch of tags as one print job (see services/printJobs.service.ts), called
// from IntakePage's "Print Batch" once a clerk has queued several intake tickets, and
// from an item page's Reprint. Re-reads each item from the DB rather than trusting
// client-supplied ticket text, so a tampered price/description can't reach the printer
// — same staff-or-own-account check as GET /:id, since a Consignor/Booth Owner may only
// print their own items.
itemsRouter.post("/print-batch", async (req, res) => {
  const parsed = printBatchSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });

  const session = req.session!;
  const items = await loadPrintableItems(session, parsed.data.itemIds);
  if (!items) {
    return res.status(403).json({ error: "Not authorized to print tags for one or more of these items" });
  }
  const { job, results } = await printItemsAsJob(session, items, parsed.data.source);
  res.json({ printJobId: job.id, printed: results });
});

const priceUpdateSchema = z.object({ price: z.number().positive() });

// Used by both staff price overrides and the Booth Owner Pricing screen's inline
// edits / bulk adjustment — a Booth Owner may only touch items on their own account.
itemsRouter.put("/:id/price", async (req, res) => {
  const parsed = priceUpdateSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });

  const item = await prisma.item.findFirst({ where: { id: req.params.id, storeId: req.session!.storeId } });
  if (!item) return res.status(404).json({ error: "Item not found" });

  const session = req.session!;
  const isStaff = ["SYSTEM_ADMIN", "OWNER", "MANAGER"].includes(session.activeRole);
  const isOwnBoothItem = session.activeRole === "BOOTH_OWNER" && session.accountId === item.accountId;
  if (!isStaff && !isOwnBoothItem) {
    return res.status(403).json({ error: "Not authorized to reprice this item" });
  }

  const oldPrice = item.price;
  const updated = await prisma.item.update({
    where: { id: item.id },
    data: {
      price: parsed.data.price,
      history: {
        create: [
          {
            changeType: "PRICE_CHANGE",
            oldValue: `$${oldPrice.toFixed(2)}`,
            newValue: `$${parsed.data.price.toFixed(2)}`,
            changedById: session.sub,
            activeRole: session.activeRole,
          },
        ],
      },
    },
  });
  await recordAudit(session, "Item", item.id, "PRICE_CHANGE", { oldPrice, newPrice: parsed.data.price });
  res.json(updated);
});

const statusUpdateSchema = z.object({ status: z.enum(ITEM_STATUSES) });

itemsRouter.put(
  "/:id/status",
  requireRole("SYSTEM_ADMIN", "OWNER", "MANAGER", "EMPLOYEE"),
  async (req, res) => {
    const parsed = statusUpdateSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });
    const item = await prisma.item.findFirst({ where: { id: req.params.id, storeId: req.session!.storeId } });
    if (!item) return res.status(404).json({ error: "Item not found" });
    const updated = await prisma.item.update({
      where: { id: item.id },
      data: {
        status: parsed.data.status,
        ...(parsed.data.status !== item.status ? { donatedAt: parsed.data.status === "DONATED" ? new Date() : null } : {}),
        history: {
          create: [
            {
              changeType: "STATUS_CHANGE",
              oldValue: item.status,
              newValue: parsed.data.status,
              changedById: req.session!.sub,
              activeRole: req.session!.activeRole,
            },
          ],
        },
      },
    });
    await recordAudit(req.session!, "Item", item.id, "STATUS_CHANGE", { from: item.status, to: parsed.data.status });
    res.json(updated);
  }
);

// Flip to store inventory (services/expiry.service.ts): a donated item that's still
// here, or an expired consignment, becomes the store's and goes back on the floor.
// Register sessions too — the till offers it when a donated item is scanned.
itemsRouter.post(
  "/:id/flip-to-store",
  requireRole("SYSTEM_ADMIN", "OWNER", "MANAGER", "EMPLOYEE", "REGISTER"),
  async (req, res) => {
    try {
      res.json(await flipToStore(req.session!, req.params.id));
    } catch (err) {
      if (err instanceof FlipError) return res.status(err.status).json({ error: err.message });
      console.error("flip failed", err);
      res.status(500).json({ error: "Couldn't flip the item — nothing was changed" });
    }
  }
);

// ---- Item detail page: edit / delete ----

const STAFF_ROLES = ["SYSTEM_ADMIN", "OWNER", "MANAGER", "EMPLOYEE"] as const;
// Same split as PUT /:id/price: Employees may fix an item's description and status,
// but repricing it or moving it to another account (whose split it's credited at)
// takes a Manager or above.
const PRICE_AND_ACCOUNT_ROLES = ["SYSTEM_ADMIN", "OWNER", "MANAGER"] as const;
// SOLD is only ever set by POS checkout (which records the Sale and credits the
// account) — never by hand.
const EDITABLE_STATUSES = ITEM_STATUSES.filter((s) => s !== "SOLD") as [string, ...string[]];

const optionalText = z.string().trim().max(500).nullable().optional(); // null/"" clears the field
const itemEditSchema = z
  .object({
    description: z.string().trim().min(1).max(500).optional(),
    category: z.string().trim().min(1).max(100).optional(),
    subcategory: optionalText,
    brand: optionalText,
    style: optionalText,
    pattern: optionalText,
    size: optionalText,
    serialNumber: optionalText,
    condition: optionalText,
    price: z.number().positive().optional(),
    priceQuickSale: z.number().positive().nullable().optional(),
    pricePremium: z.number().positive().nullable().optional(),
    status: z.enum(EDITABLE_STATUSES).optional(),
    accountId: z.string().min(1).optional(),
    consignmentType: z.enum(CONSIGNMENT_TYPES as unknown as [string, ...string[]]).nullable().optional(),
    cost: z.number().min(0).nullable().optional(),
  })
  .strict();

const TEXT_FIELDS = ["description", "category", "subcategory", "brand", "style", "pattern", "size", "serialNumber", "condition"] as const;
const money = (n: number | null | undefined) => (n == null ? "—" : `$${n.toFixed(2)}`);

// Edits whatever subset of fields is sent. Each kind of change lands in the item's
// history the way the dedicated routes already record it (PRICE_CHANGE /
// STATUS_CHANGE) plus one EDIT entry listing any other changed fields, and one audit
// entry with the full before/after. A SOLD item's price, status and account are
// frozen — its Sale and the account's credit were recorded against them.
itemsRouter.patch("/:id", requireRole(...STAFF_ROLES), async (req, res) => {
  const parsed = itemEditSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });
  const session = req.session!;
  const item = await prisma.item.findFirst({ where: { id: req.params.id, storeId: session.storeId } });
  if (!item) return res.status(404).json({ error: "Item not found" });
  const input = parsed.data;

  const priceFields = (["price", "priceQuickSale", "pricePremium"] as const).filter(
    (f) => input[f] !== undefined && input[f] !== item[f]
  );
  const accountChanged = input.accountId !== undefined && input.accountId !== item.accountId;
  const statusChanged = input.status !== undefined && input.status !== item.status;
  const acquisitionFields = (["consignmentType", "cost"] as const).filter(
    (f) => input[f] !== undefined && input[f] !== item[f]
  );

  if (
    (priceFields.length || accountChanged || acquisitionFields.length) &&
    !(PRICE_AND_ACCOUNT_ROLES as readonly string[]).includes(session.activeRole)
  ) {
    return res.status(403).json({ error: "Only a Manager, Owner or Admin can change an item's price, account, acquisition or cost" });
  }
  if (item.status === "SOLD" && (priceFields.length || accountChanged || statusChanged)) {
    return res.status(409).json({
      error: "This item has been sold — its price, status and account are fixed by the sale. Only its description details can be edited.",
    });
  }
  let accountNote = "";
  if (accountChanged) {
    const target = await prisma.account.findFirst({ where: { id: input.accountId, storeId: session.storeId } });
    if (!target) return res.status(400).json({ error: "That account doesn't belong to this store" });
    if (!target.isActive) return res.status(400).json({ error: `${target.name} is inactive — reactivate it before moving items to it` });
    const current = await prisma.account.findUniqueOrThrow({ where: { id: item.accountId }, select: { name: true } });
    accountNote = `account: ${current.name} → ${target.name}`;
  }

  const data: Record<string, unknown> = {};
  const before: Record<string, unknown> = {};
  const editNotes: string[] = [];
  for (const f of TEXT_FIELDS) {
    if (input[f] === undefined) continue;
    const next = input[f] === "" ? null : input[f];
    if (next === item[f]) continue;
    data[f] = next;
    before[f] = item[f];
    editNotes.push(`${f}: ${item[f] ?? "—"} → ${next ?? "—"}`);
  }
  for (const f of priceFields) {
    data[f] = input[f];
    before[f] = item[f];
    if (f !== "price") editNotes.push(`${f}: ${money(item[f])} → ${money(input[f])}`);
  }
  if (statusChanged) {
    data.status = input.status;
    before.status = item.status;
    data.donatedAt = input.status === "DONATED" ? new Date() : null;
  }
  // Acquisition is descriptive (how the store got it, what it paid) — editable even
  // once sold, like the other descriptive fields.
  for (const f of acquisitionFields) {
    data[f] = input[f];
    before[f] = item[f];
    editNotes.push(
      f === "cost"
        ? `cost: ${money(item.cost)} → ${money(input.cost)}`
        : `acquired: ${item.consignmentType ?? "—"} → ${input.consignmentType ?? "—"}`
    );
  }
  if (accountChanged) {
    data.accountId = input.accountId;
    before.accountId = item.accountId;
    editNotes.push(accountNote);
  }
  if (Object.keys(data).length === 0) return res.json(item);

  const history = [
    ...(priceFields.includes("price")
      ? [{ changeType: "PRICE_CHANGE", oldValue: money(item.price), newValue: money(input.price) }]
      : []),
    ...(statusChanged ? [{ changeType: "STATUS_CHANGE", oldValue: item.status, newValue: input.status! }] : []),
    ...(editNotes.length ? [{ changeType: "EDIT", oldValue: null, newValue: editNotes.join("; ") }] : []),
  ].map((h) => ({ ...h, changedById: session.sub, activeRole: session.activeRole }));

  const updated = await prisma.item.update({
    where: { id: item.id },
    data: { ...data, history: { create: history } },
  });
  await recordAudit(session, "Item", item.id, "EDIT", { before, after: data });
  res.json(updated);
});

// Hard delete, for mistakes (a duplicate or test intake). Refused once the item has
// any financial record — a Sale or a PayoutLine — since removing it would leave a
// sale or a payout pointing at nothing; mark such an item DISPOSED instead. The audit
// entry keeps a snapshot of what was deleted.
itemsRouter.delete("/:id", requireRole(...PRICE_AND_ACCOUNT_ROLES), async (req, res) => {
  const session = req.session!;
  const item = await prisma.item.findFirst({
    where: { id: req.params.id, storeId: session.storeId },
    include: { _count: { select: { sales: true, payoutLines: true } } },
  });
  if (!item) return res.status(404).json({ error: "Item not found" });
  if (item._count.sales || item._count.payoutLines) {
    return res.status(409).json({
      error: "This item has sale or payout records, so it can't be deleted. Set its status to Disposed instead.",
    });
  }
  const { _count, ...snapshot } = item;
  const photos = await prisma.photo.findMany({ where: { itemId: item.id }, select: { path: true } });
  await prisma.$transaction([
    prisma.itemHistory.deleteMany({ where: { itemId: item.id } }),
    prisma.photo.deleteMany({ where: { itemId: item.id } }),
    prisma.item.delete({ where: { id: item.id } }),
  ]);
  deletePhotoFiles(photos.map((p) => p.path));
  await recordAudit(session, "Item", item.id, "DELETE", { snapshot });
  res.status(204).end();
});
