// Compare vision models on items the shop has already photographed — the Phase B eval
// in Docs/cv-intake-design.md §8: for each saved item with photos, ask each model for a
// suggestion and score it against what the clerk actually saved. Read-only: writes
// nothing to the database (point DATABASE_URL at a copy of teabox.db if you like).
//
//   npm run vision:compare -- [--models haiku,sonnet,opus] [--limit 50] [--yes]
//
// Without --yes it only lists what it would send and a rough cost; with --yes it makes
// real (billed) Claude API calls using ANTHROPIC_API_KEY.
import "dotenv/config";
import fs from "fs";
import { prisma } from "../src/lib/prisma";
import { VISION_FIELDS, VISION_MODELS, type VisionFieldStyle, type VisionModel } from "../src/lib/enums";
import { absolutePhotoPath } from "../src/services/photos.service";
import { costMicros, mapSuggestion, MAX_PHOTOS_PER_JOB } from "../src/services/vision.service";
import { VisionError, visionCredentialsPresent, visionProvider } from "../src/adapters/vision";
import * as svc from "../src/services/vision.service"; // promptContextForScript: the exact prompt the app sends

function arg(name: string) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function main() {
  const short: Record<string, VisionModel> = { haiku: "claude-haiku-5-5", sonnet: "claude-sonnet-5-5", opus: "claude-opus-5-5" };
  const models = (arg("models") ?? "haiku,sonnet,opus").split(",").map((m) => short[m.trim()] ?? (m.trim() as VisionModel));
  if (models.some((m) => !(VISION_MODELS as readonly string[]).includes(m))) throw new Error(`Unknown model in ${models.join(",")}`);
  const limit = Number(arg("limit") ?? 50);
  const go = process.argv.includes("--yes");

  const store = await prisma.store.findFirstOrThrow({ select: { id: true, name: true, visionFieldStyle: true } });
  const style = store.visionFieldStyle as VisionFieldStyle;
  const items = await prisma.item.findMany({
    where: { storeId: store.id, photos: { some: {} } },
    orderBy: { intakeDate: "desc" },
    take: limit,
    select: {
      id: true,
      description: true,
      category: true,
      subcategory: true,
      brand: true,
      size: true,
      photos: { orderBy: { sortOrder: "asc" }, take: MAX_PHOTOS_PER_JOB, select: { role: true, path: true } },
    },
  });
  console.log(`${items.length} photographed item(s) in ${store.name}; field style ${style}; models: ${models.join(", ")}`);
  if (!items.length) return;
  const photosTotal = items.reduce((n, i) => n + i.photos.length, 0);
  // ~2,500 image tokens per 1600px photo + ~3k prompt + ~1k out, per call.
  const est = models.reduce(
    (sum, m) => sum + items.length * costMicros(m, { inputTokens: (photosTotal / items.length) * 2500 + 3000, outputTokens: 1000, cacheReadTokens: 0, cacheWriteTokens: 0 }),
    0
  );
  console.log(`Rough cost for this run: $${(est / 1e6).toFixed(3)}`);
  if (!go) {
    console.log("Dry run. Add --yes to make the calls.");
    return;
  }
  if (!visionCredentialsPresent()) throw new Error("ANTHROPIC_API_KEY is not set");

  const ctx = await svc.promptContextForScript(store.id, store.name, style);
  const provider = visionProvider();
  for (const model of models) {
    const tally: Record<string, { n: number; match: number }> = {};
    for (const f of VISION_FIELDS) tally[f] = { n: 0, match: 0 };
    let cost = 0;
    let secs = 0;
    let failed = 0;
    for (const item of items) {
      const t0 = Date.now();
      try {
        const { suggestion, usage } = await provider.suggest({
          model,
          systemPrompt: ctx.prompt,
          photos: item.photos.map((p) => ({ role: p.role, jpeg: fs.readFileSync(absolutePhotoPath(p.path)) })),
        });
        secs += (Date.now() - t0) / 1000;
        cost += costMicros(usage.model, usage);
        const mapped = mapSuggestion(suggestion, style, ctx);
        for (const f of VISION_FIELDS) {
          const saved = (item[f] ?? "").trim().toLowerCase();
          if (!saved) continue; // nothing to compare against
          tally[f].n++;
          if ((mapped.fields[f] ?? "").trim().toLowerCase() === saved) tally[f].match++;
        }
      } catch (err) {
        failed++;
        console.warn(`  ${model} ${item.id}: ${err instanceof VisionError ? err.message : String(err)}`);
      }
    }
    const ok = items.length - failed;
    console.log(`\n${model}: ${ok}/${items.length} answered, avg ${(secs / Math.max(ok, 1)).toFixed(1)}s, $${(cost / 1e6).toFixed(4)} total ($${(cost / Math.max(ok, 1) / 1e6).toFixed(4)} each)`);
    for (const f of VISION_FIELDS) {
      const t = tally[f];
      console.log(`  ${f.padEnd(12)} exact match ${t.n ? Math.round((100 * t.match) / t.n) : 0}% of ${t.n}`);
    }
  }
  console.log("\nExact match is strict (\"Old Navy, as is\" vs \"Old Navy\" counts as a miss); read it as a comparison between models.");
}

main()
  .catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
