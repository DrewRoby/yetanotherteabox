import { Router } from "express";
import { runAutoFlip } from "../services/expiry.service";
import bcrypt from "bcryptjs";
import { z } from "zod";
import { prisma } from "../lib/prisma";
import { authenticate } from "../middleware/auth";
import { requireRole } from "../middleware/requireRole";
import { recordAudit } from "../lib/audit";
import { ROLES } from "../lib/enums";
import { inviteUser } from "../services/users.service";
import { testPrinterConnection } from "../adapters/printer";
import { runHeartbeatSync } from "../adapters/cloudSync";
import { ITEM_PREFIX_PATTERN } from "../lib/barcode";
import { nextItemIdentity } from "../services/items.service";
import { consignorStepSchema, settingsFromStore, shopperStepSchema } from "../services/coloredTags.service";
import { VISION_FIELD_STYLES, VISION_MODELS } from "../lib/enums";
import { monthSpendMicros, visionSettings } from "../services/vision.service";

export const settingsRouter = Router();
settingsRouter.use(authenticate);

// ---- Profile ----
const profileSchema = z.object({
  name: z.string().min(1).optional(),
  password: z.string().min(8).optional(),
});
settingsRouter.put("/profile", async (req, res) => {
  const parsed = profileSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });
  const data: { name?: string; passwordHash?: string } = {};
  if (parsed.data.name) data.name = parsed.data.name;
  if (parsed.data.password) data.passwordHash = await bcrypt.hash(parsed.data.password, 10);
  const user = await prisma.user.update({ where: { id: req.session!.sub }, data });
  res.json({ id: user.id, name: user.name, email: user.email });
});

// ---- Store: item numbering (view: Manager+, edit: Owner/Admin) ----
async function storeSettings(storeId: string) {
  const store = await prisma.store.findUniqueOrThrow({
    where: { id: storeId },
    select: {
      name: true,
      location: true,
      itemPrefix: true,
      itemStartNumber: true,
      autoFlipToStore: true,
      consignmentDays: true,
      coloredTagMode: true,
      shopperMarkdowns: true,
      consignorMarkdowns: true,
    },
  });
  const { shopperMarkdowns, consignorMarkdowns, ...rest } = store;
  const coloredTags = settingsFromStore(store); // schedules parsed, defaults filled in
  // Preview of what intake will assign next — same rule, outside a transaction.
  const next = await prisma.$transaction((tx) => nextItemIdentity(tx, storeId));
  const { _max } = await prisma.item.aggregate({ where: { storeId }, _max: { itemNumber: true } });
  return {
    ...rest,
    shopperMarkdowns: coloredTags.shopperMarkdowns,
    consignorMarkdowns: coloredTags.consignorMarkdowns,
    highestItemNumber: _max.itemNumber ?? 0, nextItemNumber: next.itemNumber, nextSku: next.sku };
}

settingsRouter.get("/store", requireRole("SYSTEM_ADMIN", "OWNER", "MANAGER"), async (req, res) => {
  res.json(await storeSettings(req.session!.storeId));
});

const storeSettingsSchema = z.object({
  itemPrefix: z.string().trim().toUpperCase().regex(ITEM_PREFIX_PATTERN, "Use 1–8 letters or digits"),
  itemStartNumber: z.number().int().positive(),
  autoFlipToStore: z.boolean().optional(), // expired consignments → store inventory automatically (services/expiry.service.ts)
  consignmentDays: z.number().int().min(1).max(3650).optional(), // the consignment period (Hidden Treasures: 120)
  // Colored Tag Mode (services/coloredTags.service.ts)
  coloredTagMode: z.boolean().optional(),
  shopperMarkdowns: z.array(shopperStepSchema).max(12).optional(),
  consignorMarkdowns: z.array(consignorStepSchema).max(12).optional(),
});
settingsRouter.put("/store", requireRole("SYSTEM_ADMIN", "OWNER"), async (req, res) => {
  const parsed = storeSettingsSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });
  const storeId = req.session!.storeId;
  const before = await prisma.store.findUniqueOrThrow({
    where: { id: storeId },
    select: {
      itemPrefix: true,
      itemStartNumber: true,
      autoFlipToStore: true,
      consignmentDays: true,
      coloredTagMode: true,
      shopperMarkdowns: true,
      consignorMarkdowns: true,
    },
  });
  const { autoFlipToStore, consignmentDays, coloredTagMode, shopperMarkdowns, consignorMarkdowns, ...numbering } = parsed.data;
  const sortedJson = <T>(steps: T[] | undefined, key: (s: T) => number) =>
    steps && JSON.stringify([...steps].sort((a, b) => key(a) - key(b)));
  const newShopper = sortedJson(shopperMarkdowns, (s) => s.months);
  const newConsignor = sortedJson(consignorMarkdowns, (s) => s.days);
  await prisma.store.update({
    where: { id: storeId },
    data: {
      ...numbering,
      ...(autoFlipToStore !== undefined ? { autoFlipToStore } : {}),
      ...(consignmentDays !== undefined ? { consignmentDays } : {}),
      ...(coloredTagMode !== undefined ? { coloredTagMode } : {}),
      ...(newShopper !== undefined ? { shopperMarkdowns: newShopper } : {}),
      ...(newConsignor !== undefined ? { consignorMarkdowns: newConsignor } : {}),
    },
  });
  if (numbering.itemPrefix !== before.itemPrefix || numbering.itemStartNumber !== before.itemStartNumber) {
    await recordAudit(req.session!, "Store", storeId, "UPDATE_ITEM_NUMBERING", {
      before: { itemPrefix: before.itemPrefix, itemStartNumber: before.itemStartNumber },
      after: numbering,
    });
  }
  if (coloredTagMode !== undefined && coloredTagMode !== before.coloredTagMode) {
    await recordAudit(req.session!, "Store", storeId, coloredTagMode ? "ENABLE_COLORED_TAG_MODE" : "DISABLE_COLORED_TAG_MODE", {});
  }
  const schedulesBefore = settingsFromStore(before);
  const shopperChanged = newShopper !== undefined && newShopper !== JSON.stringify(schedulesBefore.shopperMarkdowns);
  const consignorChanged = newConsignor !== undefined && newConsignor !== JSON.stringify(schedulesBefore.consignorMarkdowns);
  if (shopperChanged || consignorChanged) {
    await recordAudit(req.session!, "Store", storeId, "UPDATE_MARKDOWN_SCHEDULES", {
      before: { shopperMarkdowns: schedulesBefore.shopperMarkdowns, consignorMarkdowns: schedulesBefore.consignorMarkdowns },
      after: {
        shopperMarkdowns: newShopper ? JSON.parse(newShopper) : schedulesBefore.shopperMarkdowns,
        consignorMarkdowns: newConsignor ? JSON.parse(newConsignor) : schedulesBefore.consignorMarkdowns,
      },
    });
  }
  const periodChanged = consignmentDays !== undefined && consignmentDays !== before.consignmentDays;
  if (periodChanged) {
    await recordAudit(req.session!, "Store", storeId, "UPDATE_CONSIGNMENT_DAYS", {
      before: before.consignmentDays,
      after: consignmentDays,
    });
  }
  let autoFlipped = 0;
  if (autoFlipToStore !== undefined && autoFlipToStore !== before.autoFlipToStore) {
    await recordAudit(req.session!, "Store", storeId, autoFlipToStore ? "ENABLE_AUTO_FLIP_TO_STORE" : "DISABLE_AUTO_FLIP_TO_STORE", {});
  }
  // Catch up now, not at the next hourly run: when auto-flip was just turned on, or the
  // period was shortened while it's on.
  const autoFlipOn = autoFlipToStore ?? before.autoFlipToStore;
  if (autoFlipOn && ((autoFlipToStore && !before.autoFlipToStore) || (periodChanged && consignmentDays! < before.consignmentDays))) {
    autoFlipped = await runAutoFlip(storeId);
  }
  res.json({ ...(await storeSettings(storeId)), autoFlipped });
});

// ---- Store: photo suggestions (view: Manager+, edit: Owner/Admin) ----
// Docs/cv-intake-design.md §5.3. The API key itself is never stored here or shown —
// it lives in the server's environment (config.env); this only reports whether one is set.
settingsRouter.get("/vision", requireRole("SYSTEM_ADMIN", "OWNER", "MANAGER"), async (req, res) => {
  const storeId = req.session!.storeId;
  res.json({ ...(await visionSettings(storeId)), monthSpendMicros: await monthSpendMicros(storeId) });
});

const visionSettingsSchema = z.object({
  enabled: z.boolean(),
  model: z.enum(VISION_MODELS),
  monthlyCapCents: z.number().int().min(0).max(1_000_000).nullable(),
  fieldStyle: z.enum(VISION_FIELD_STYLES),
});
settingsRouter.put("/vision", requireRole("SYSTEM_ADMIN", "OWNER"), async (req, res) => {
  const parsed = visionSettingsSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });
  const storeId = req.session!.storeId;
  const before = await visionSettings(storeId);
  const { enabled, model, monthlyCapCents, fieldStyle } = parsed.data;
  await prisma.store.update({
    where: { id: storeId },
    data: { visionEnabled: enabled, visionModel: model, visionMonthlyCapCents: monthlyCapCents, visionFieldStyle: fieldStyle },
  });
  if (enabled !== before.enabled) {
    await recordAudit(req.session!, "Store", storeId, enabled ? "ENABLE_VISION" : "DISABLE_VISION", { model });
  }
  if (model !== before.model || monthlyCapCents !== before.monthlyCapCents || fieldStyle !== before.fieldStyle) {
    await recordAudit(req.session!, "Store", storeId, "UPDATE_VISION", {
      before: { model: before.model, monthlyCapCents: before.monthlyCapCents, fieldStyle: before.fieldStyle },
      after: { model, monthlyCapCents, fieldStyle },
    });
  }
  res.json({ ...(await visionSettings(storeId)), monthSpendMicros: await monthSpendMicros(storeId) });
});

// ---- Users & Permissions (Owner/Admin only) ----
settingsRouter.get("/users", requireRole("SYSTEM_ADMIN", "OWNER"), async (req, res) => {
  const roles = await prisma.userRole.findMany({
    where: { storeId: req.session!.storeId },
    include: { user: { select: { id: true, email: true, name: true } }, account: { select: { name: true } } },
    orderBy: { createdAt: "desc" },
  });
  res.json(roles);
});

const inviteSchema = z.object({
  email: z.string().email(),
  name: z.string().min(1),
  role: z.enum(ROLES),
  accountName: z.string().optional(),
  splitPercent: z.number().min(0).max(100).optional(),
});
settingsRouter.post("/users/invite", requireRole("SYSTEM_ADMIN", "OWNER"), async (req, res) => {
  const parsed = inviteSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });
  const result = await inviteUser({ storeId: req.session!.storeId, ...parsed.data });
  await recordAudit(req.session!, "User", result.user.id, "INVITE", { role: parsed.data.role });
  res.status(201).json({
    userId: result.user.id,
    email: result.user.email,
    role: result.userRole.role,
    tempPassword: result.tempPassword,
  });
});

settingsRouter.delete("/users/roles/:userRoleId", requireRole("SYSTEM_ADMIN", "OWNER"), async (req, res) => {
  const userRole = await prisma.userRole.findFirst({
    where: { id: req.params.userRoleId, storeId: req.session!.storeId },
  });
  if (!userRole) return res.status(404).json({ error: "Role grant not found" });
  await prisma.userRole.delete({ where: { id: userRole.id } });
  await recordAudit(req.session!, "UserRole", userRole.id, "REVOKE", { role: userRole.role });
  res.status(204).send();
});

// ---- Devices / Hardware ----
settingsRouter.get("/devices", requireRole("SYSTEM_ADMIN", "OWNER", "MANAGER"), async (req, res) => {
  const devices = await prisma.device.findMany({ where: { storeId: req.session!.storeId } });
  res.json(devices);
});

const deviceSchema = z.object({
  name: z.string().min(1),
  type: z.enum(["PRINTER", "SCANNER", "CASH_DRAWER", "PAYMENT_TERMINAL"]),
  connectionInfo: z.string().optional(),
});
settingsRouter.post("/devices", requireRole("SYSTEM_ADMIN", "OWNER", "MANAGER"), async (req, res) => {
  const parsed = deviceSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });
  const device = await prisma.device.create({
    data: { ...parsed.data, storeId: req.session!.storeId, status: "DISCONNECTED" },
  });
  res.status(201).json(device);
});

settingsRouter.post(
  "/devices/:id/test-connection",
  requireRole("SYSTEM_ADMIN", "OWNER", "MANAGER"),
  async (req, res) => {
    const device = await prisma.device.findFirst({ where: { id: req.params.id, storeId: req.session!.storeId } });
    if (!device) return res.status(404).json({ error: "Device not found" });
    const result = device.type === "PRINTER" ? await testPrinterConnection() : { online: true, device: device.name };
    const updated = await prisma.device.update({
      where: { id: device.id },
      data: { status: result.online ? "CONNECTED" : "DISCONNECTED" },
    });
    res.json({ device: updated, testResult: result });
  }
);

// ---- Cloud Vault / System Sync ----
settingsRouter.get("/sync/heartbeat", requireRole("SYSTEM_ADMIN", "OWNER", "MANAGER"), async (req, res) => {
  const heartbeat = await prisma.heartbeat.findUnique({ where: { storeId: req.session!.storeId } });
  res.json({ lastSyncedAt: heartbeat?.lastSyncedAt ?? null });
});

settingsRouter.post("/sync/heartbeat", requireRole("SYSTEM_ADMIN", "OWNER", "MANAGER"), async (req, res) => {
  const result = await runHeartbeatSync(req.session!.storeId);
  res.json(result);
});
