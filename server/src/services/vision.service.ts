// Photo suggestions at intake — Phase B of Docs/cv-intake-design.md (§5.3–5.4, §6.1).
//
// Flow: the intake page uploads photos (photos.service.ts), then POST /vision/jobs
// queues a VisionJob; an in-process worker (2 at a time) sends the photos plus a
// store-specific system prompt to the vision adapter, maps the answer onto this
// shop's fields, and marks the job DONE; the page polls GET /vision/jobs/:id and
// fills only fields the clerk hasn't typed in. Saving the item (POST /items with
// visionJobId) records, per field, whether the suggestion matched what was saved —
// the accuracy numbers in Reports > Photo Suggestions, and the data for choosing a
// model. Offline / rate-limited jobs stay QUEUED and retry with backoff; nothing
// here ever blocks saving an item.
import fs from "fs";
import { prisma } from "../lib/prisma";
import type { SessionClaims } from "../lib/jwt";
import {
  VISION_FIELDS,
  VISION_MODEL_PRICES,
  VISION_MODELS,
  type VisionField,
  type VisionFieldStyle,
  type VisionModel,
} from "../lib/enums";
import { absolutePhotoPath, canViewPhoto } from "./photos.service";
import {
  VisionError,
  visionCredentialsPresent,
  visionProvider,
  type VisionSuggestion,
  type VisionUsage,
} from "../adapters/vision";

export const MAX_PHOTOS_PER_JOB = 4;
const MAX_CONCURRENT = 2;
const MAX_ATTEMPTS = 6;
const JOBS_PER_USER_PER_HOUR = 120;
const EXPIRE_AFTER_MS = 24 * 60 * 60 * 1000;
const CONTEXT_TTL_MS = 6 * 60 * 60 * 1000;
const LOW_CONFIDENCE = 0.5; // below this the page shows a hint instead of filling the field

export class VisionJobError extends Error {
  constructor(message: string, public status = 400) {
    super(message);
  }
}

// ---------------------------------------------------------------- settings

export async function visionSettings(storeId: string) {
  const s = await prisma.store.findUniqueOrThrow({
    where: { id: storeId },
    select: { name: true, visionEnabled: true, visionModel: true, visionMonthlyCapCents: true, visionFieldStyle: true },
  });
  const model = (VISION_MODELS as readonly string[]).includes(s.visionModel) ? (s.visionModel as VisionModel) : VISION_MODELS[0];
  return {
    storeName: s.name,
    enabled: s.visionEnabled,
    model,
    monthlyCapCents: s.visionMonthlyCapCents,
    fieldStyle: s.visionFieldStyle as VisionFieldStyle,
    credentials: visionCredentialsPresent(),
    stub: !!process.env.TEABOX_VISION_STUB,
  };
}

// Local calendar month, like every other date boundary in Teabox.
function monthStart(now = new Date()) {
  return new Date(now.getFullYear(), now.getMonth(), 1);
}

export async function monthSpendMicros(storeId: string, now = new Date()) {
  const { _sum } = await prisma.visionJob.aggregate({
    where: { storeId, createdAt: { gte: monthStart(now) } },
    _sum: { costMicros: true },
  });
  return _sum.costMicros ?? 0;
}

export function costMicros(model: string, u: Pick<VisionUsage, "inputTokens" | "outputTokens" | "cacheReadTokens" | "cacheWriteTokens">) {
  const p = VISION_MODEL_PRICES[model as VisionModel] ?? VISION_MODEL_PRICES["claude-opus-5-5"]; // unknown → assume the dearest
  // tokens × US$ per million tokens = micro-dollars
  return Math.round(
    u.inputTokens * p.input + u.outputTokens * p.output + u.cacheReadTokens * p.cacheRead + u.cacheWriteTokens * p.cacheWrite
  );
}

// ---------------------------------------------------------------- prompt context

type Context = { prompt: string; categories: string[]; departments: string[]; builtAt: number };
const contextCache = new Map<string, Context>();

const STYLE_RULES: Record<VisionFieldStyle, string> = {
  LIBERTY:
    "This shop's tag description starts with the brand, maker or artist when there is one, followed by a few words only if they help " +
    '(e.g. "Old Navy, as is", "TALBOTS", "Adidas, pants", "Sea Scape by Linda Abernathy"). With no brand, it is a short plain name ' +
    '("RUFFLE DISH", "Collector Plate", "flour sack towels (2)"). In the examples, "type" is what this shop keeps in its Brand field.',
  STANDARD:
    'The tag description is a short, specific item name with the brand first when known (e.g. "Levi\'s 501 jeans", "Pyrex mixing bowl").',
};

async function buildContext(storeId: string, storeName: string, style: VisionFieldStyle): Promise<Context> {
  const since = new Date(Date.now() - 2 * 365 * 24 * 60 * 60 * 1000);
  const [cats, depts, recent] = await Promise.all([
    prisma.item.groupBy({
      by: ["category"],
      where: { storeId, intakeDate: { gte: since } },
      _count: { _all: true },
      orderBy: { _count: { category: "desc" } },
      take: 40,
    }),
    prisma.item.groupBy({
      by: ["subcategory"],
      where: { storeId, intakeDate: { gte: since }, subcategory: { not: null } },
      _count: { _all: true },
      orderBy: { _count: { subcategory: "desc" } },
      take: 150, // the long tail matters: a department missing here is dropped from suggestions
    }),
    prisma.item.findMany({
      where: { storeId, intakeDate: { gte: since } },
      orderBy: { intakeDate: "desc" },
      take: 600,
      select: { description: true, brand: true, subcategory: true, category: true, size: true },
    }),
  ]);
  const categories = cats.map((c) => c.category).filter(Boolean);
  const departments = depts.map((d) => d.subcategory!).filter(Boolean);
  // Every 15th of the last 600: a spread of departments rather than one consignor's bag.
  const examples = recent.filter((_, i) => i % 15 === 0).slice(0, 40);
  const ex = examples
    .map((e) =>
      [
        `tag: ${e.description}`,
        style === "LIBERTY" ? `type: ${e.brand ?? "-"}` : `brand: ${e.brand ?? "-"}`,
        `department: ${e.subcategory ?? "-"}`,
        `category: ${e.category}`,
        `size: ${e.size ?? "-"}`,
      ].join(" | ")
    )
    .join("\n");

  const prompt = [
    `You help staff at ${storeName}, a consignment and resale shop, enter donated and consigned items into inventory from photos.`,
    "You see photos of ONE item (several views, sometimes a close-up of its label) and suggest its intake fields.",
    "",
    "Rules:",
    "- Read brand and size from labels or tags when they are visible. Set read_from_label to true only if you actually read the value on a label in a photo. If you cannot see a size, use null rather than guessing.",
    "- category must be exactly one of the store's categories listed below. department must be exactly one of its departments, or null if none fits.",
    `- tag_description is the short line printed on the price tag, at most 40 characters, written the way this shop writes them. ${STYLE_RULES[style]}`,
    "- item_type is a plain one- or two-word kind of item: Top, Pants, Purse, Mug, Lamp, Puzzle, Necklace.",
    "- confidence (0 to 1) for each field: how likely a clerk checking the item would agree.",
    "- condition only if the photos show it clearly; otherwise null.",
    "- flags only when the photos clearly warrant them. note: one short sentence a clerk should know, or null.",
    "- If the photos show several separate items rather than one item or a set, say so with items_in_photo.",
    "",
    `Categories: ${categories.join("; ") || "(none yet)"}`,
    `Departments: ${departments.join("; ") || "(none yet)"}`,
    "",
    "Recent items entered by staff (match their style):",
    ex || "(none yet)",
  ].join("\n");
  return { prompt, categories, departments, builtAt: Date.now() };
}

// For scripts/vision-compare.ts: the exact prompt the app sends.
export function promptContextForScript(storeId: string, storeName: string, style: VisionFieldStyle) {
  return storeContext(storeId, storeName, style);
}

async function storeContext(storeId: string, storeName: string, style: VisionFieldStyle) {
  const key = `${storeId}:${style}`;
  const hit = contextCache.get(key);
  if (hit && Date.now() - hit.builtAt < CONTEXT_TTL_MS) return hit;
  const ctx = await buildContext(storeId, storeName, style);
  contextCache.set(key, ctx);
  return ctx;
}

// ---------------------------------------------------------------- mapping

export interface MappedSuggestion {
  fields: Partial<Record<VisionField, string>>;
  confidence: Partial<Record<VisionField, number>>;
  lowConfidence: VisionField[]; // shown as hints, not filled
  flags: string[];
  note: string | null;
  itemsInPhoto: string;
  fromLabel: { brand: boolean; size: boolean };
}

function canonical(value: string | null, list: string[]) {
  if (!value) return null;
  const v = value.trim().toLowerCase();
  return list.find((x) => x.toLowerCase() === v) ?? null;
}

export function mapSuggestion(s: VisionSuggestion, style: VisionFieldStyle, ctx: Pick<Context, "categories" | "departments">): MappedSuggestion {
  const clamp = (n: number) => Math.max(0, Math.min(1, Number.isFinite(n) ? n : 0));
  const fields: MappedSuggestion["fields"] = {};
  const confidence: MappedSuggestion["confidence"] = {};
  const put = (f: VisionField, value: string | null | undefined, conf: number) => {
    const v = value?.trim();
    if (!v) return;
    fields[f] = v;
    confidence[f] = clamp(conf);
  };
  put("description", s.tag_description.value.slice(0, 80), s.tag_description.confidence);
  if (style === "LIBERTY") put("brand", s.item_type.value, s.item_type.confidence);
  else put("brand", s.brand.value, s.brand.confidence);
  put("size", s.size.value, s.size.confidence);
  // Only the store's own values: a made-up category or department isn't a suggestion.
  put("category", canonical(s.category.value, ctx.categories), s.category.confidence);
  put("subcategory", canonical(s.department.value, ctx.departments), s.department.confidence);

  const flags: string[] = [...s.flags];
  if (s.items_in_photo === "multiple_separate") flags.unshift("multiple_items");
  return {
    fields,
    confidence,
    lowConfidence: (Object.keys(fields) as VisionField[]).filter((f) => (confidence[f] ?? 0) < LOW_CONFIDENCE),
    flags,
    note: s.note,
    itemsInPhoto: s.items_in_photo,
    fromLabel: { brand: s.brand.read_from_label, size: s.size.read_from_label },
  };
}

// ---------------------------------------------------------------- jobs

export async function createVisionJob(session: SessionClaims, photoIds: string[]) {
  const settings = await visionSettings(session.storeId);
  if (!settings.enabled) throw new VisionJobError("Photo suggestions are turned off for this store", 409);
  if (!settings.credentials && !settings.stub) throw new VisionJobError("Photo suggestions aren't set up on this server (no API key)", 409);

  const ids = [...new Set(photoIds)].slice(0, MAX_PHOTOS_PER_JOB);
  if (!ids.length) throw new VisionJobError("No photos");
  const photos = await prisma.photo.findMany({
    where: { id: { in: ids } },
    include: { item: { select: { accountId: true } } },
  });
  if (photos.length !== ids.length || photos.some((p) => !canViewPhoto(session, p))) {
    throw new VisionJobError("One or more photos can't be used", 404);
  }

  const recent = await prisma.visionJob.count({
    where: { createdById: session.sub, createdAt: { gte: new Date(Date.now() - 60 * 60 * 1000) } },
  });
  if (recent >= JOBS_PER_USER_PER_HOUR) throw new VisionJobError("Too many photo suggestions this hour — try again later", 429);

  const base = {
    storeId: session.storeId,
    photoIds: JSON.stringify(ids),
    provider: visionProvider().name,
    model: settings.model,
    createdById: session.sub,
    activeRole: session.activeRole,
  };
  if (settings.monthlyCapCents != null && (await monthSpendMicros(session.storeId)) >= settings.monthlyCapCents * 10_000) {
    return prisma.visionJob.create({
      data: { ...base, status: "SKIPPED", error: "Monthly spending cap reached", finishedAt: new Date() },
    });
  }
  const job = await prisma.visionJob.create({ data: base });
  kickVisionWorker();
  return job;
}

type JobRow = NonNullable<Awaited<ReturnType<typeof prisma.visionJob.findUnique>>>;

export function serializeJob(job: JobRow) {
  const suggestion = job.suggestion ? (JSON.parse(job.suggestion) as { mapped: MappedSuggestion }) : null;
  return {
    id: job.id,
    status: job.status,
    // Offline/rate-limited jobs stay QUEUED with an error so the page can say why.
    waitingReason: job.status === "QUEUED" && job.error ? job.error : null,
    error: job.status === "FAILED" || job.status === "SKIPPED" ? job.error : null,
    model: job.model,
    suggestion: suggestion?.mapped ?? null,
  };
}

export async function loadJobForSession(session: SessionClaims, id: string) {
  const job = await prisma.visionJob.findUnique({ where: { id } });
  if (!job || job.storeId !== session.storeId) return null;
  const staff = ["SYSTEM_ADMIN", "OWNER", "MANAGER", "EMPLOYEE"].includes(session.activeRole);
  if (!staff && job.createdById !== session.sub) return null;
  return job;
}

// ---------------------------------------------------------------- outcomes

const norm = (v: string | null | undefined) => (v ?? "").trim().replace(/\s+/g, " ").toLowerCase();

type Outcome = { fields: Partial<Record<VisionField, "match" | "differ" | "missing">>; applied: VisionField[] };

function scoreOutcome(mapped: MappedSuggestion, item: Record<VisionField, string | null>, applied: VisionField[]): Outcome {
  const fields: Outcome["fields"] = {};
  for (const f of VISION_FIELDS) {
    const suggested = mapped.fields[f];
    if (!suggested) continue;
    const saved = item[f];
    fields[f] = !norm(saved) ? "missing" : norm(saved) === norm(suggested) ? "match" : "differ";
  }
  return { fields, applied };
}

const ITEM_FIELDS = { description: true, category: true, subcategory: true, brand: true, size: true } as const;

// Called after POST /items saves an item with a visionJobId. Best-effort: a bad id
// never fails the intake. If the job isn't done yet, the worker scores it on
// completion (`applied` is kept in `outcome` until then).
export async function linkJobToItem(session: SessionClaims, jobId: string, itemId: string, applied: string[]) {
  const job = await loadJobForSession(session, jobId);
  if (!job || job.itemId) return;
  const appliedFields = applied.filter((f): f is VisionField => (VISION_FIELDS as readonly string[]).includes(f));
  const item = await prisma.item.findUnique({ where: { id: itemId }, select: ITEM_FIELDS });
  if (!item) return;
  let outcome: Outcome = { fields: {}, applied: appliedFields };
  if (job.status === "DONE" && job.suggestion) {
    outcome = scoreOutcome((JSON.parse(job.suggestion) as { mapped: MappedSuggestion }).mapped, item, appliedFields);
  }
  await prisma.visionJob.update({ where: { id: job.id }, data: { itemId, outcome: JSON.stringify(outcome) } });
}

// ---------------------------------------------------------------- worker

let running = 0;

async function runJob(job: JobRow) {
  const settings = await visionSettings(job.storeId);
  const ids = JSON.parse(job.photoIds) as string[];
  const photos = await prisma.photo.findMany({ where: { id: { in: ids } }, select: { id: true, role: true, path: true } });
  const ordered = ids.map((id) => photos.find((p) => p.id === id)).filter((p): p is NonNullable<typeof p> => !!p);
  if (!ordered.length) {
    await prisma.visionJob.update({ where: { id: job.id }, data: { status: "FAILED", error: "Its photos were deleted", finishedAt: new Date() } });
    return;
  }
  const ctx = await storeContext(job.storeId, settings.storeName, settings.fieldStyle);
  const model = (job.model as VisionModel) ?? settings.model;
  const provider = visionProvider();

  try {
    const { suggestion, usage } = await provider.suggest({
      photos: ordered.map((p) => ({ role: p.role, jpeg: fs.readFileSync(absolutePhotoPath(p.path)) })),
      systemPrompt: ctx.prompt,
      model,
    });
    const mapped = mapSuggestion(suggestion, settings.fieldStyle, ctx);
    let outcome = job.outcome;
    if (job.itemId) {
      // The item was saved before the suggestion came back: score it against what was saved.
      const item = await prisma.item.findUnique({ where: { id: job.itemId }, select: ITEM_FIELDS });
      const prior = job.outcome ? (JSON.parse(job.outcome) as Outcome) : { applied: [] };
      if (item) outcome = JSON.stringify(scoreOutcome(mapped, item, prior.applied));
    }
    await prisma.visionJob.update({
      where: { id: job.id },
      data: {
        status: "DONE",
        provider: provider.name,
        model: usage.model,
        suggestion: JSON.stringify({ raw: suggestion, mapped }),
        outcome,
        inputTokens: usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens,
        outputTokens: usage.outputTokens,
        costMicros: provider.name === "stub" ? 0 : costMicros(usage.model, usage),
        error: null,
        finishedAt: new Date(),
      },
    });
  } catch (err) {
    const usage = (err as { usage?: VisionUsage }).usage;
    const cost = usage && provider.name !== "stub" ? costMicros(usage.model, usage) : null;
    const message = err instanceof Error ? err.message : String(err);
    if (err instanceof VisionError && err.retryable && job.attempts < MAX_ATTEMPTS) {
      const delay = Math.min(5 * 60_000, 15_000 * 2 ** (job.attempts - 1));
      await prisma.visionJob.update({
        where: { id: job.id },
        data: { status: "QUEUED", error: message, nextAttempt: new Date(Date.now() + delay) },
      });
      return;
    }
    if (!(err instanceof VisionError)) console.error("Vision job failed", err);
    await prisma.visionJob.update({
      where: { id: job.id },
      data: { status: "FAILED", error: message, costMicros: cost, finishedAt: new Date() },
    });
  }
}

async function runNext(): Promise<boolean> {
  const now = new Date();
  const job = await prisma.visionJob.findFirst({
    where: { status: "QUEUED", OR: [{ nextAttempt: null }, { nextAttempt: { lte: now } }] },
    orderBy: { createdAt: "asc" },
  });
  if (!job) return false;
  // Claim it; another worker loop may have got there first.
  const claimed = await prisma.visionJob.updateMany({
    where: { id: job.id, status: "QUEUED" },
    data: { status: "RUNNING", startedAt: now, attempts: { increment: 1 } },
  });
  if (claimed.count) await runJob({ ...job, attempts: job.attempts + 1 });
  return true;
}

export function kickVisionWorker() {
  while (running < MAX_CONCURRENT) {
    running++;
    runNext()
      .then((more) => {
        running--;
        if (more) kickVisionWorker();
      })
      .catch((err) => {
        running--;
        console.error("Vision worker error", err);
      });
  }
}

export function startVisionWorker() {
  // A crash mid-call leaves RUNNING rows: run them again.
  prisma.visionJob
    .updateMany({ where: { status: "RUNNING" }, data: { status: "QUEUED" } })
    .then(() => kickVisionWorker())
    .catch((err) => console.error("Vision worker start failed", err));
  setInterval(() => {
    prisma.visionJob
      .updateMany({
        where: { status: "QUEUED", createdAt: { lt: new Date(Date.now() - EXPIRE_AFTER_MS) } },
        data: { status: "SKIPPED", error: "Never ran (offline for a day)", finishedAt: new Date() },
      })
      .catch(() => undefined);
    kickVisionWorker(); // retry offline jobs whose backoff has passed
  }, 30_000).unref();
}

// ---------------------------------------------------------------- report

export async function visionReport(storeId: string, days: number) {
  const settings = await visionSettings(storeId);
  const since = new Date();
  since.setHours(0, 0, 0, 0);
  since.setDate(since.getDate() - (days - 1));
  const jobs = await prisma.visionJob.findMany({
    where: { storeId, createdAt: { gte: since } },
    select: { status: true, model: true, costMicros: true, outcome: true, createdAt: true, startedAt: true, finishedAt: true, inputTokens: true, outputTokens: true },
  });

  const byStatus: Record<string, number> = {};
  const byModel: Record<string, { jobs: number; costMicros: number }> = {};
  const perField: Record<string, { suggested: number; match: number; differ: number; missing: number; applied: number; appliedKept: number }> = {};
  for (const f of VISION_FIELDS) perField[f] = { suggested: 0, match: 0, differ: 0, missing: 0, applied: 0, appliedKept: 0 };
  let seconds = 0;
  let timed = 0;
  let scored = 0;
  for (const j of jobs) {
    byStatus[j.status] = (byStatus[j.status] ?? 0) + 1;
    const m = j.model ?? "?";
    byModel[m] ??= { jobs: 0, costMicros: 0 };
    byModel[m].jobs++;
    byModel[m].costMicros += j.costMicros ?? 0;
    if (j.status === "DONE" && j.startedAt && j.finishedAt) {
      seconds += (j.finishedAt.getTime() - j.startedAt.getTime()) / 1000;
      timed++;
    }
    if (!j.outcome) continue;
    const o = JSON.parse(j.outcome) as Outcome;
    if (!Object.keys(o.fields).length) continue;
    scored++;
    for (const [f, r] of Object.entries(o.fields)) {
      const s = perField[f];
      if (!s || !r) continue;
      s.suggested++;
      s[r]++;
      if (o.applied.includes(f as VisionField)) {
        s.applied++;
        if (r === "match") s.appliedKept++;
      }
    }
  }
  return {
    settings,
    days,
    monthSpendMicros: await monthSpendMicros(storeId),
    jobs: jobs.length,
    scoredItems: scored,
    byStatus,
    byModel,
    perField,
    avgSeconds: timed ? seconds / timed : null,
    totalCostMicros: jobs.reduce((s, j) => s + (j.costMicros ?? 0), 0),
  };
}
