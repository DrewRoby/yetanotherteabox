import { Router } from "express";
import multer from "multer";
import { z } from "zod";
import { prisma } from "../lib/prisma";
import { authenticate } from "../middleware/auth";
import { requireRole } from "../middleware/requireRole";
import { recordAudit } from "../lib/audit";
import { PHOTO_ROLES, PHOTO_SOURCES, STAFF_ROLES } from "../lib/enums";
import {
  MAX_PHOTOS_PER_ITEM,
  PhotoError,
  absolutePhotoPath,
  canViewPhoto,
  deletePhotoFiles,
  savePhoto,
  thumbPathOf,
} from "../services/photos.service";

// Item photos — see services/photos.service.ts and Docs/cv-intake-design.md.
export const photosRouter = Router();
photosRouter.use(authenticate);

// Who may take photos: everyone who may do intake (staff + the account-scoped intake
// roles), mirroring POST /items. Adding to an existing item is staff-only.
const INTAKE_ROLES = [...STAFF_ROLES, "CONSIGNOR", "BOOTH_OWNER"] as const;

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 6 * 1024 * 1024, files: 2, fields: 5 },
  fileFilter: (_req, file, cb) => cb(null, file.mimetype === "image/jpeg"),
});

const uploadSchema = z.object({
  role: z.enum(PHOTO_ROLES).default("FRONT"),
  source: z.enum(PHOTO_SOURCES).default("CAMERA"),
  itemId: z.string().optional(),
});

// multipart/form-data: `photo` (JPEG, ~1600px) + `thumb` (JPEG, ~320px), both made by
// the browser; fields role, source, and optionally itemId (add to an existing item).
// Without itemId the photo waits, unattached, for POST /items { photoIds }.
photosRouter.post(
  "/",
  requireRole(...INTAKE_ROLES),
  upload.fields([
    { name: "photo", maxCount: 1 },
    { name: "thumb", maxCount: 1 },
  ]),
  async (req, res) => {
    const files = req.files as Record<string, Express.Multer.File[]> | undefined;
    const full = files?.photo?.[0];
    const thumb = files?.thumb?.[0];
    if (!full || !thumb) return res.status(400).json({ error: "Expected a JPEG photo and thumbnail" });
    const parsed = uploadSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });
    const session = req.session!;

    let sortOrder = 0;
    const { itemId } = parsed.data;
    if (itemId) {
      if (!STAFF_ROLES.includes(session.activeRole)) {
        return res.status(403).json({ error: "Only staff can add photos to a saved item" });
      }
      const item = await prisma.item.findFirst({
        where: { id: itemId, storeId: session.storeId },
        select: { id: true, _count: { select: { photos: true } } },
      });
      if (!item) return res.status(404).json({ error: "Item not found" });
      if (item._count.photos >= MAX_PHOTOS_PER_ITEM) {
        return res.status(409).json({ error: `An item can have at most ${MAX_PHOTOS_PER_ITEM} photos` });
      }
      const last = await prisma.photo.findFirst({ where: { itemId }, orderBy: { sortOrder: "desc" }, select: { sortOrder: true } });
      sortOrder = last ? last.sortOrder + 1 : 0;
    }

    try {
      const photo = await savePhoto({
        session,
        role: parsed.data.role,
        source: parsed.data.source,
        full: full.buffer,
        thumb: thumb.buffer,
        itemId: itemId ?? null,
        sortOrder,
      });
      if (itemId) await recordAudit(session, "Item", itemId, "ADD_PHOTO", { photoId: photo.id, role: photo.role });
      res.status(201).json(serializePhoto(photo));
    } catch (err) {
      if (err instanceof PhotoError) return res.status(err.status).json({ error: err.message });
      throw err;
    }
  }
);

function serializePhoto(p: { id: string; itemId: string | null; role: string; sortOrder: number; width: number; height: number; createdAt: Date }) {
  const { id, itemId, role, sortOrder, width, height, createdAt } = p;
  return { id, itemId, role, sortOrder, width, height, createdAt };
}

async function loadPhoto(id: string) {
  return prisma.photo.findUnique({ where: { id }, include: { item: { select: { accountId: true } } } });
}

// The image itself (?thumb=1 for the 320px version). Fetched by the web client with
// its bearer token and shown via an object URL — there's no cookie auth, so a plain
// <img src> can't carry the session. "no-cache" (with sendFile's ETag) rather than a
// long max-age: the browser cache is keyed by URL, not by who's signed in, so on a
// shared register PC a cached photo would be handed to the next session without the
// server checking it — revalidation keeps every read authorized at the cost of a 304.
photosRouter.get("/:id", async (req, res) => {
  const photo = await loadPhoto(req.params.id);
  if (!photo || !canViewPhoto(req.session!, photo)) return res.status(404).json({ error: "Photo not found" });
  const rel = req.query.thumb ? thumbPathOf(photo.path) : photo.path;
  res.setHeader("Cache-Control", "private, no-cache");
  res.type("image/jpeg");
  res.sendFile(absolutePhotoPath(rel), (err) => {
    if (err && !res.headersSent) res.status(404).json({ error: "Photo file is missing" });
  });
});

// Make a photo the item's main one (sortOrder 0, others keep their relative order).
photosRouter.patch("/:id", requireRole(...STAFF_ROLES), async (req, res) => {
  const parsed = z.object({ main: z.literal(true) }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });
  const session = req.session!;
  const photo = await loadPhoto(req.params.id);
  if (!photo || photo.storeId !== session.storeId || !photo.itemId) return res.status(404).json({ error: "Photo not found" });
  const siblings = await prisma.photo.findMany({ where: { itemId: photo.itemId }, orderBy: { sortOrder: "asc" }, select: { id: true } });
  const order = [photo.id, ...siblings.map((s) => s.id).filter((id) => id !== photo.id)];
  await prisma.$transaction(order.map((id, i) => prisma.photo.update({ where: { id }, data: { sortOrder: i } })));
  await recordAudit(session, "Item", photo.itemId, "MAIN_PHOTO", { photoId: photo.id });
  res.json({ ok: true });
});

// Unattached (mid-intake) photos: whoever took them. Saved items' photos: staff.
photosRouter.delete("/:id", async (req, res) => {
  const session = req.session!;
  const photo = await loadPhoto(req.params.id);
  if (!photo || !canViewPhoto(session, photo)) return res.status(404).json({ error: "Photo not found" });
  if (photo.itemId && !STAFF_ROLES.includes(session.activeRole)) {
    return res.status(403).json({ error: "Only staff can remove a saved item's photos" });
  }
  await prisma.photo.delete({ where: { id: photo.id } });
  deletePhotoFiles([photo.path]);
  if (photo.itemId) await recordAudit(session, "Item", photo.itemId, "DELETE_PHOTO", { photoId: photo.id, role: photo.role });
  res.status(204).end();
});
