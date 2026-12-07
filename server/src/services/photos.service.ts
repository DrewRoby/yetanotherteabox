// Item photos on disk (Docs/cv-intake-design.md §5.1).
//
// Images are JPEG files under PHOTOS_DIR — next to teabox.db when packaged (bootstrap.ts
// sets TEABOX_PHOTOS_DIR), server/var/photos in dev — never blobs in SQLite. A Photo row
// stores the path relative to PHOTOS_DIR; the thumbnail is the same name + "_t.jpg".
//
// The browser does the heavy lifting (downscale to ~1600px, 320px thumbnail, EXIF
// orientation applied, re-encode — see web/src/lib/photoImage.ts), so the server needs
// no native image library (which @yao-pkg/pkg can't bundle cleanly). It still refuses
// anything that isn't a well-formed JPEG and strips metadata segments (EXIF carries GPS
// from phones) before writing, so nothing a client sends is stored unexamined.
import crypto from "crypto";
import fs from "fs";
import path from "path";
import { imageSize } from "image-size";
import type { Prisma } from "@prisma/client";
import { prisma } from "../lib/prisma";
import type { SessionClaims } from "../lib/jwt";
import { STAFF_ROLES, type PhotoRole } from "../lib/enums";

export const PHOTOS_DIR = process.env.TEABOX_PHOTOS_DIR || path.join(__dirname, "..", "..", "var", "photos");

export const MAX_PHOTOS_PER_ITEM = 12;
const MAX_DIMENSION = 4096; // the client sends ~1600px; anything far larger wasn't downscaled
const UNATTACHED_TTL_MS = 24 * 60 * 60 * 1000;

export class PhotoError extends Error {
  constructor(message: string, public status = 400) {
    super(message);
  }
}

export function thumbPathOf(relPath: string) {
  return relPath.replace(/\.jpg$/, "_t.jpg");
}

export function absolutePhotoPath(relPath: string) {
  const abs = path.resolve(PHOTOS_DIR, relPath);
  // Paths are generated here, but never let a stored value point outside the dir.
  if (!abs.startsWith(path.resolve(PHOTOS_DIR) + path.sep)) throw new PhotoError("Bad photo path", 500);
  return abs;
}

// Drops APPn metadata segments other than JFIF (APP0) and Adobe (APP14, which carries
// the color transform some decoders need), plus comments. Everything from the start of
// scan on is image data and is copied untouched. Throws on anything malformed.
export function stripJpegMetadata(buf: Buffer): Buffer {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) throw new PhotoError("Not a JPEG image");
  const parts: Buffer[] = [buf.subarray(0, 2)];
  let i = 2;
  while (i < buf.length) {
    if (buf[i] !== 0xff) throw new PhotoError("Malformed JPEG");
    const marker = buf[i + 1];
    if (marker === 0xff) {
      i += 1; // fill byte
      continue;
    }
    if (marker === 0xda) {
      parts.push(buf.subarray(i)); // start of scan: the rest is entropy-coded data + EOI
      return Buffer.concat(parts);
    }
    if (marker === 0xd9) throw new PhotoError("JPEG has no image data");
    if (i + 4 > buf.length) throw new PhotoError("Malformed JPEG");
    const len = buf.readUInt16BE(i + 2);
    if (len < 2 || i + 2 + len > buf.length) throw new PhotoError("Malformed JPEG");
    const isApp = marker >= 0xe0 && marker <= 0xef;
    const keep = !(isApp && marker !== 0xe0 && marker !== 0xee) && marker !== 0xfe;
    if (keep) parts.push(buf.subarray(i, i + 2 + len));
    i += 2 + len;
  }
  throw new PhotoError("Malformed JPEG");
}

function jpegDimensions(buf: Buffer) {
  let size: { width?: number; height?: number; type?: string };
  try {
    size = imageSize(buf);
  } catch {
    throw new PhotoError("Unreadable JPEG");
  }
  if (size.type !== "jpg" || !size.width || !size.height) throw new PhotoError("Not a JPEG image");
  if (size.width > MAX_DIMENSION || size.height > MAX_DIMENSION) {
    throw new PhotoError(`Photo is larger than ${MAX_DIMENSION}px — it should be downscaled before upload`);
  }
  return { width: size.width, height: size.height };
}

// Writes the photo + thumbnail and creates the row. itemId may be null (an intake still
// being filled in); the caller has already checked the session may add to that item.
export async function savePhoto(opts: {
  session: SessionClaims;
  role: PhotoRole;
  source: string;
  full: Buffer;
  thumb: Buffer;
  itemId?: string | null;
  sortOrder?: number;
}) {
  const full = stripJpegMetadata(opts.full);
  const thumb = stripJpegMetadata(opts.thumb);
  const { width, height } = jpegDimensions(full);
  jpegDimensions(thumb);

  const now = new Date();
  const dir = `${now.getFullYear()}/${String(now.getMonth() + 1).padStart(2, "0")}`;
  const name = crypto.randomBytes(12).toString("hex");
  const relPath = `${dir}/${name}.jpg`;
  fs.mkdirSync(path.join(PHOTOS_DIR, dir), { recursive: true });
  fs.writeFileSync(absolutePhotoPath(relPath), full);
  fs.writeFileSync(absolutePhotoPath(thumbPathOf(relPath)), thumb);

  try {
    return await prisma.photo.create({
      data: {
        storeId: opts.session.storeId,
        itemId: opts.itemId ?? null,
        role: opts.role,
        sortOrder: opts.sortOrder ?? 0,
        path: relPath,
        width,
        height,
        bytes: full.length,
        sha256: crypto.createHash("sha256").update(full).digest("hex"),
        source: opts.source,
        createdById: opts.session.sub,
      },
    });
  } catch (err) {
    deletePhotoFiles([relPath]);
    throw err;
  }
}

export function deletePhotoFiles(relPaths: string[]) {
  for (const p of relPaths) {
    for (const f of [p, thumbPathOf(p)]) {
      try {
        fs.unlinkSync(absolutePhotoPath(f));
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") console.error(`Could not delete photo file ${f}`, err);
      }
    }
  }
}

type PhotoForAccess = { storeId: string; itemId: string | null; createdById: string | null; item: { accountId: string } | null };

// Staff and the register (the POS cart shows photos to check against the tag) see every
// photo in their store; an account-scoped session sees its own items' photos; a photo
// not yet attached to an item is visible only to whoever took it.
export function canViewPhoto(session: SessionClaims, photo: PhotoForAccess) {
  if (photo.storeId !== session.storeId) return false;
  if (!photo.item) return photo.createdById === session.sub;
  if (STAFF_ROLES.includes(session.activeRole) || session.activeRole === "REGISTER") return true;
  return !!session.accountId && session.accountId === photo.item.accountId;
}

// Attaches photos uploaded during an intake to the item just created, in the order the
// clerk arranged them (first = main photo). Only the uploader's own unattached photos in
// this store qualify — anything else fails the whole intake rather than silently
// dropping a photo.
export async function attachIntakePhotos(
  tx: Prisma.TransactionClient,
  session: SessionClaims,
  itemId: string,
  photoIds: string[]
) {
  if (!photoIds.length) return;
  if (new Set(photoIds).size !== photoIds.length) throw new PhotoError("Duplicate photo ids");
  if (photoIds.length > MAX_PHOTOS_PER_ITEM) throw new PhotoError(`At most ${MAX_PHOTOS_PER_ITEM} photos per item`);
  const found = await tx.photo.findMany({
    where: { id: { in: photoIds }, storeId: session.storeId, itemId: null, createdById: session.sub },
    select: { id: true },
  });
  if (found.length !== photoIds.length) {
    throw new PhotoError("One or more photos can't be attached (missing, already used, or taken by someone else)");
  }
  for (const [i, id] of photoIds.entries()) {
    await tx.photo.update({ where: { id }, data: { itemId, sortOrder: i } });
  }
}

// Photos uploaded for an intake that was never saved (page closed, item discarded).
export async function sweepUnattachedPhotos(now = new Date()) {
  const stale = await prisma.photo.findMany({
    where: { itemId: null, createdAt: { lt: new Date(now.getTime() - UNATTACHED_TTL_MS) } },
    select: { id: true, path: true },
  });
  if (!stale.length) return 0;
  await prisma.photo.deleteMany({ where: { id: { in: stale.map((p) => p.id) } } });
  deletePhotoFiles(stale.map((p) => p.path));
  return stale.length;
}

export function startPhotoSweepTimer() {
  const run = () =>
    sweepUnattachedPhotos()
      .then((n) => n && console.log(`Photos: removed ${n} unattached photo(s) from unsaved intakes`))
      .catch((err) => console.error("Photo sweep failed", err));
  setTimeout(run, 10_000).unref();
  setInterval(run, 60 * 60 * 1000).unref();
}
