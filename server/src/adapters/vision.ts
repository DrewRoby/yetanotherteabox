// Photo → intake-field suggestions (Docs/cv-intake-design.md §5.3). Two providers
// behind one interface, like the other adapters:
// - "claude": a real call to the Claude API (Messages API, vision + structured output),
//   using ANTHROPIC_API_KEY from the environment (config.env on the Windows build).
//   Never reaches the browser.
// - "stub": no network. Returns an empty suggestion, or a canned one when
//   TEABOX_VISION_STUB=demo (for working on the UI without spending anything).
//
// The model answers in semantic fields (true brand, item type, department, …);
// vision.service.ts maps them onto this shop's columns per Store.visionFieldStyle.
import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
// The SDK's structured-output helper is typed against zod 4, which zod 3.25 ships as
// "zod/v4" — so this schema uses it while the rest of the server stays on zod 3.
import { z } from "zod/v4";
import type { VisionModel } from "../lib/enums";

const scored = <T extends z.ZodTypeAny>(value: T) => z.object({ value, confidence: z.number() });

export const VisionSuggestionSchema = z.object({
  items_in_photo: z.enum(["one", "set", "multiple_separate", "unclear"]),
  // The tag line, written the way this shop writes it (the prompt shows examples).
  tag_description: scored(z.string()),
  brand: z.object({ value: z.string().nullable(), read_from_label: z.boolean(), confidence: z.number() }),
  item_type: scored(z.string().nullable()), // "Top", "Pants", "Mug", "Lamp"…
  department: scored(z.string().nullable()), // one of the store's departments (subcategory)
  category: scored(z.string().nullable()), // one of the store's categories
  size: z.object({ value: z.string().nullable(), read_from_label: z.boolean(), confidence: z.number() }),
  condition: z.enum(["new_with_tags", "like_new", "good", "fair", "as_is"]).nullable(),
  flags: z.array(z.enum(["damage_visible", "possible_recall", "counterfeit_risk", "needs_label_photo", "not_resellable"])),
  note: z.string().nullable(), // anything a clerk should know, one short sentence
});
export type VisionSuggestion = z.infer<typeof VisionSuggestionSchema>;

export interface VisionPhoto {
  role: string;
  jpeg: Buffer;
}

export interface VisionUsage {
  model: string;
  inputTokens: number; // uncached input
  outputTokens: number; // includes thinking
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

export interface VisionResult {
  suggestion: VisionSuggestion;
  usage: VisionUsage;
}

export class VisionError extends Error {
  // retryable = worth trying again later (offline, rate limit, server error)
  constructor(message: string, public retryable: boolean) {
    super(message);
  }
}

export interface VisionProvider {
  name: "claude" | "stub";
  suggest(input: { photos: VisionPhoto[]; systemPrompt: string; model: VisionModel }): Promise<VisionResult>;
}

export function visionCredentialsPresent() {
  return !!(process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN);
}

const EMPTY: VisionSuggestion = {
  items_in_photo: "unclear",
  tag_description: { value: "", confidence: 0 },
  brand: { value: null, read_from_label: false, confidence: 0 },
  item_type: { value: null, confidence: 0 },
  department: { value: null, confidence: 0 },
  category: { value: null, confidence: 0 },
  size: { value: null, read_from_label: false, confidence: 0 },
  condition: null,
  flags: [],
  note: null,
};

const DEMO: VisionSuggestion = {
  items_in_photo: "one",
  tag_description: { value: "Old Navy, pants", confidence: 0.8 },
  brand: { value: "Old Navy", read_from_label: true, confidence: 0.9 },
  item_type: { value: "Pants", confidence: 0.85 },
  department: { value: "LADIES", confidence: 0.7 },
  category: { value: "Other", confidence: 0.6 },
  size: { value: "M", read_from_label: true, confidence: 0.9 },
  condition: "good",
  flags: [],
  note: null,
};

const stubProvider: VisionProvider = {
  name: "stub",
  async suggest({ model }) {
    await new Promise((r) => setTimeout(r, 600));
    return {
      suggestion: process.env.TEABOX_VISION_STUB === "demo" ? DEMO : EMPTY,
      usage: { model: `stub:${model}`, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
    };
  },
};

let client: Anthropic | null = null;
function anthropic() {
  // Lazily, so a server with no key starts fine and simply reports vision unavailable.
  client ??= new Anthropic({ maxRetries: 1, timeout: 60_000 });
  return client;
}

const ROLE_LABEL: Record<string, string> = {
  FRONT: "front of the item",
  LABEL: "close-up of a label or tag",
  BACK: "back of the item",
  DETAIL: "detail",
  OTHER: "another view",
};

const claudeProvider: VisionProvider = {
  name: "claude",
  async suggest({ photos, systemPrompt, model }) {
    const content: Anthropic.Beta.BetaContentBlockParam[] = [];
    photos.forEach((p, i) => {
      content.push({ type: "text", text: `Photo ${i + 1} (${ROLE_LABEL[p.role] ?? "photo"}):` });
      content.push({ type: "image", source: { type: "base64", media_type: "image/jpeg", data: p.jpeg.toString("base64") } });
    });
    content.push({ type: "text", text: "Suggest the intake fields for this item." });

    // Haiku has no server-side refusal fallback; Sonnet/Opus opt into the default chain
    // so a rare refusal is retried on another model instead of coming back empty.
    const withFallback = model !== "claude-haiku-5-5";
    let response;
    try {
      response = await anthropic().beta.messages.parse({
        model,
        max_tokens: 4000,
        ...(withFallback ? { betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" as const } : {}),
        output_config: { effort: "low", format: betaZodOutputFormat(VisionSuggestionSchema) },
        system: [{ type: "text", text: systemPrompt, cache_control: { type: "ephemeral" } }],
        messages: [{ role: "user", content }],
      });
    } catch (err) {
      if (err instanceof Anthropic.AuthenticationError || err instanceof Anthropic.PermissionDeniedError) {
        throw new VisionError("The Anthropic API key is missing or not valid", false);
      }
      if (err instanceof Anthropic.BadRequestError) throw new VisionError(`Request rejected: ${err.message}`, false);
      if (err instanceof Anthropic.RateLimitError) throw new VisionError("Rate limited by the Anthropic API", true);
      if (err instanceof Anthropic.InternalServerError) throw new VisionError("Anthropic API server error", true);
      if (err instanceof Anthropic.APIConnectionError) throw new VisionError("No connection to the Anthropic API", true);
      if (err instanceof Anthropic.APIError) throw new VisionError(`Anthropic API error ${err.status}: ${err.message}`, false);
      throw err;
    }

    const usage: VisionUsage = {
      model: response.model,
      inputTokens: response.usage.input_tokens,
      outputTokens: response.usage.output_tokens,
      cacheReadTokens: response.usage.cache_read_input_tokens ?? 0,
      cacheWriteTokens: response.usage.cache_creation_input_tokens ?? 0,
    };
    if (response.stop_reason === "refusal") {
      throw Object.assign(new VisionError("The model declined to describe these photos", false), { usage });
    }
    if (response.stop_reason === "max_tokens" || !response.parsed_output) {
      throw Object.assign(new VisionError("The model's answer was cut off or unreadable", false), { usage });
    }
    return { suggestion: response.parsed_output, usage };
  },
};

export function visionProvider(): VisionProvider {
  if (process.env.TEABOX_VISION_STUB) return stubProvider;
  return visionCredentialsPresent() ? claudeProvider : stubProvider;
}
