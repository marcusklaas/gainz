// Free text and/or meal photo -> one calorie and protein estimate (plus a
// super-short description when estimating from a photo alone), calling the
// model provider directly from the browser.
//
// One entry is always one log item. Committing to that removes the whole
// splitting problem: no item list, no review step, no per-item editing. The
// model fills the numbers (and description on a fresh snap) and the user can
// tweak the description and re-estimate or overwrite either number before
// saving.
//
// Two providers are supported. The prompt, the JSON schema, and the validation
// are shared; only the request shape and the place the JSON ends up differ, so
// each provider is a couple dozen lines.
//
// Keys live on the user's own device and go straight to the provider. That is
// acceptable only under the conditions agreed in PLAN.md: single user, key never
// committed, and a hard monthly spend cap on the account.
import type { Provider } from "../core/types.js";

const ANTHROPIC_ENDPOINT = "https://api.anthropic.com/v1/messages";
const ANTHROPIC_VERSION = "2023-06-01";
const OPENAI_ENDPOINT = "https://api.openai.com/v1/responses";
const ANTHROPIC_MAX_TOKENS = 300;
/** Reasoning models on OpenAI's Responses API count thinking tokens against
 *  max_output_tokens, and non-reasoning models reject the `reasoning` field —
 *  so giving a larger ceiling lets reasoning models finish while costing zero
 *  extra tokens on non-reasoning models (which stop once the JSON closes). */
const OPENAI_MAX_TOKENS = 1600;

export interface FoodImage {
  /** Base64-encoded image bytes, without any `data:...;base64,` prefix. */
  base64: string;
  mediaType: "image/jpeg" | "image/png" | "image/webp";
}

export interface FoodInput {
  text?: string;
  image?: FoodImage;
  /** Ask the model to write a super-short description for the food log. */
  describe?: boolean;
}

export interface Estimated {
  kcal: number;
  protein_g: number;
  /** 1-sigma on kcal, converted from the 90% interval at parse time. Absent
   *  when the interval came back unusable — the caller falls back to the
   *  manual percent rule rather than losing the estimate. */
  kcal_sd?: number;
  /** Super-short description generated from a photo when no user text was
   *  provided. Absent on text-only estimates and photo+text re-estimates. */
  description?: string;
}

const BASE_PROPERTIES = {
  kcal: { type: "number", description: "Total calories for everything described or shown" },
  protein_g: { type: "number", description: "Total protein in grams for everything described or shown" },
  kcal_low: { type: "number", description: "Low end of the 90% interval for total calories" },
  kcal_high: { type: "number", description: "High end of the 90% interval for total calories" },
};

const SCHEMA = {
  type: "object",
  properties: BASE_PROPERTIES,
  required: ["kcal", "protein_g", "kcal_low", "kcal_high"],
  additionalProperties: false,
};

const SCHEMA_WITH_DESC = {
  type: "object",
  properties: {
    description: {
      type: "string",
      description: "Super-short plain food log description (2-8 words, no calories or trailing period)",
    },
    ...BASE_PROPERTIES,
  },
  required: ["description", "kcal", "protein_g", "kcal_low", "kcal_high"],
  additionalProperties: false,
};

const PHOTO_FALLBACK_TEXT = "Estimate this meal.";

function buildPrompt(hasImage: boolean, hasText: boolean, describe: boolean): string {
  const lines = [
    "You estimate nutrition for a personal food log.",
    "",
    hasImage
      ? "The user provides a photo of one meal entry" +
        (hasText ? " along with a description or portion note." : ".") +
        " Return the total kcal and total protein in grams for everything in the meal, however many foods are on the plate. Never break it down and never give per-100 g values."
      : "The user describes one entry. Return the total kcal and total protein in grams for everything described, however many foods that turns out to be. Never break it down and never give per-100 g values.",
    "",
  ];

  if (hasImage && hasText) {
    lines.push(
      "- Use both the photo and the user's text together. Treat the user's text as authoritative for weights, portion sizes, cooking oils, hidden ingredients, or corrections to what the photo looks like.",
    );
  } else if (hasImage) {
    lines.push(
      "- Judge portion sizes from visual cues (plate, bowl, utensils, depth). Account for likely cooking fats, sauces, and dressings.",
    );
  } else {
    lines.push("- Assume ordinary portion sizes when the user does not say.");
  }

  if (hasText) {
    lines.push(
      '- Take the user\'s hints seriously: "light", "not heavy on calories", "big", "just a bit" should visibly move the estimate.',
    );
  }

  if (describe) {
    lines.push(
      '- Also write `description`: a super-short, plain food log entry naming what is shown (about 2-8 words, lowercase like "chicken, rice and broccoli" or "two eggs on sourdough toast"). No calories, no macros, no fluff, no trailing period.',
    );
  }

  lines.push(
    "- Also give kcal_low and kcal_high: a range you are 90% sure contains the true total. Keep it tight when amounts are weighed or stated; widen it for vague portions, photo-only ambiguity, restaurant food, and hidden fats like oils, butter, cheese and sauces.",
    "- A rough number is useful; refusing is not. Always give your best guess.",
  );

  return lines.join("\n");
}

/** A 90% normal interval spans ±1.645 sigma, so its width is 3.29 sigma. */
const INTERVAL90_WIDTH_IN_SD = 3.29;

async function failure(res: Response): Promise<Error> {
  if (res.status === 401) return new Error("API key rejected. Check it in Settings.");
  if (res.status === 429) return new Error("Rate limited. Try again in a moment.");

  let detail = "";
  try {
    const body = (await res.json()) as { error?: { message?: string } };
    detail = body.error?.message ?? "";
  } catch {
    // Non-JSON error body; the status alone will have to do.
  }
  return new Error(detail || `Request failed (${res.status})`);
}

export interface Options {
  provider: Provider;
  model: string;
  key: string;
}

interface RequestParts {
  text: string;
  image?: FoodImage;
  prompt: string;
  schema: typeof SCHEMA | typeof SCHEMA_WITH_DESC;
  signal?: AbortSignal;
}

/**
 * Browser-origin calls need the dangerous-direct-browser-access header; without
 * it Anthropic refuses the preflight and it fails as a CORS error.
 *
 * thinking is disabled: logging a meal is arithmetic over known portions and
 * sits mid-interaction, so latency beats depth.
 */
async function callAnthropic(req: RequestParts, o: Options): Promise<string> {
  const content = req.image
    ? [
        {
          type: "image",
          source: {
            type: "base64",
            media_type: req.image.mediaType,
            data: req.image.base64,
          },
        },
        { type: "text", text: req.text || PHOTO_FALLBACK_TEXT },
      ]
    : req.text;

  const res = await fetch(ANTHROPIC_ENDPOINT, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-api-key": o.key,
      "anthropic-version": ANTHROPIC_VERSION,
      "anthropic-dangerous-direct-browser-access": "true",
    },
    body: JSON.stringify({
      model: o.model,
      max_tokens: ANTHROPIC_MAX_TOKENS,
      thinking: { type: "disabled" },
      system: req.prompt,
      messages: [{ role: "user", content }],
      output_config: { format: { type: "json_schema", schema: req.schema } },
    }),
    signal: req.signal,
  });
  if (!res.ok) throw await failure(res);

  const body = (await res.json()) as { content?: { type: string; text?: string }[] };
  const block = body.content?.find((b) => b.type === "text");
  if (!block?.text) throw new Error("Response contained no text");
  return block.text;
}

/**
 * OpenAI Responses API. `strict: true` requires every property to be listed in
 * `required` and `additionalProperties: false` on every object — both schemas
 * satisfy that, which is why the same schema serves both providers.
 *
 * Reasoning models put a reasoning item in `output` before the message, so the
 * text is found by scanning for the output_text part rather than by index.
 */
async function callOpenAI(req: RequestParts, o: Options): Promise<string> {
  const input = req.image
    ? [
        {
          role: "user",
          content: [
            { type: "input_text", text: req.text || PHOTO_FALLBACK_TEXT },
            {
              type: "input_image",
              image_url: `data:${req.image.mediaType};base64,${req.image.base64}`,
            },
          ],
        },
      ]
    : req.text;

  const res = await fetch(OPENAI_ENDPOINT, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${o.key}`,
    },
    body: JSON.stringify({
      model: o.model,
      instructions: req.prompt,
      input,
      max_output_tokens: OPENAI_MAX_TOKENS,
      text: {
        format: { type: "json_schema", name: "estimate", strict: true, schema: req.schema },
      },
    }),
    signal: req.signal,
  });
  if (!res.ok) throw await failure(res);

  const body = (await res.json()) as {
    status?: string;
    incomplete_details?: { reason?: string };
    output_text?: string;
    output?: { content?: { type: string; text?: string }[] }[];
  };
  if (body.output_text) return body.output_text;

  for (const item of body.output ?? []) {
    const part = item.content?.find((c) => c.type === "output_text");
    if (part?.text) return part.text;
  }
  if (body.status === "incomplete" && body.incomplete_details?.reason === "max_output_tokens") {
    throw new Error("Estimate ran out of output tokens. Try a faster model or rephrasing.");
  }
  throw new Error("Response contained no text");
}

/** Coerces finite numbers and numeric strings; rejects null, blanks and booleans. */
function asNumber(v: unknown): number {
  if (typeof v === "number") return v;
  if (typeof v === "string" && v.trim() !== "") return Number(v);
  return NaN;
}

/**
 * Validates the model's JSON reply and converts its 90% calorie interval into
 * 1-sigma `kcal_sd`. Pure so tests can exercise every malformed/edge shape
 * without mocking fetch.
 */
export function parseEstimate(json: string): Estimated {
  // Structured output should guarantee JSON, but a refusal or a truncated reply
  // would surface here as a raw parser error otherwise.
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    throw new Error("Could not read the estimate. Try rephrasing.");
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Could not read the estimate. Try rephrasing.");
  }
  const payload = raw as {
    description?: unknown;
    kcal?: unknown;
    protein_g?: unknown;
    kcal_low?: unknown;
    kcal_high?: unknown;
  };

  // The model is untrusted input, so both numbers are checked before use.
  const kcal = asNumber(payload.kcal);
  const protein = asNumber(payload.protein_g);
  if (!Number.isFinite(kcal) || !Number.isFinite(protein)) {
    throw new Error("Estimate came back without usable numbers");
  }
  // The interval is converted to an sd immediately and never stored: the app
  // only speaks sd, the same unit the manual percent rule produces.
  const low = asNumber(payload.kcal_low);
  const high = asNumber(payload.kcal_high);
  const sd =
    Number.isFinite(low) && Number.isFinite(high)
      ? Math.round(Math.abs(high - low) / INTERVAL90_WIDTH_IN_SD)
      : undefined;
  const description =
    typeof payload.description === "string"
      ? payload.description.trim().replace(/\s+/g, " ")
      : "";
  return {
    kcal: Math.round(kcal),
    protein_g: Math.round(protein * 10) / 10,
    ...(sd === undefined ? {} : { kcal_sd: sd }),
    ...(description ? { description } : {}),
  };
}

export async function estimateFood(
  input: string | FoodInput,
  o: Options,
  signal?: AbortSignal,
): Promise<Estimated> {
  const normalized: FoodInput = typeof input === "string" ? { text: input } : input;
  const text = normalized.text?.trim() ?? "";
  const image = normalized.image;
  const describe = Boolean(normalized.describe && image);
  const req: RequestParts = {
    text,
    image,
    prompt: buildPrompt(Boolean(image), Boolean(text), describe),
    schema: describe ? SCHEMA_WITH_DESC : SCHEMA,
    signal,
  };
  const json = o.provider === "openai" ? await callOpenAI(req, o) : await callAnthropic(req, o);
  return parseEstimate(json);
}
