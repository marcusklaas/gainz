// LLM nutrition estimate parsing, 90%-interval -> 1-sigma conversion, and
// OpenAI Responses API request/error handling.
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";

import { estimateFood, parseEstimate } from "../src/services/llm.js";

describe("parseEstimate", () => {
  it("rounds kcal, keeps one decimal on protein, and converts the 90% interval to 1-sigma", () => {
    const out = parseEstimate(
      JSON.stringify({ kcal: 542.6, protein_g: 31.46, kcal_low: 450, kcal_high: 650 }),
    );
    assert.deepEqual(out, {
      kcal: 543,
      protein_g: 31.5,
      kcal_sd: Math.round(200 / 3.29),
    });
  });

  it("handles reversed interval bounds without producing a negative sd", () => {
    const out = parseEstimate(
      JSON.stringify({ kcal: 600, protein_g: 40, kcal_low: 720, kcal_high: 480 }),
    );
    assert.equal(out.kcal_sd, Math.round(240 / 3.29));
  });

  it("omits kcal_sd when the interval is missing or non-numeric rather than failing", () => {
    const missing = parseEstimate(JSON.stringify({ kcal: 400, protein_g: 20 }));
    assert.deepEqual(missing, { kcal: 400, protein_g: 20 });
    assert.equal("kcal_sd" in missing, false);

    // Regression guard: Number(null) is 0, which must not fabricate an interval.
    const nulled = parseEstimate(
      JSON.stringify({ kcal: 400, protein_g: 20, kcal_low: null, kcal_high: 500 }),
    );
    assert.equal("kcal_sd" in nulled, false);
  });

  it("rejects malformed, truncated, or non-object JSON with a readable error", () => {
    for (const bad of ["", "{truncated", "null", "[]", "42", '"text"']) {
      assert.throws(() => parseEstimate(bad), /Could not read the estimate/);
    }
  });

  it("parses and normalizes an optional photo description and omits it when absent or blank", () => {
    const withDesc = parseEstimate(
      JSON.stringify({
        description: "  chicken, rice\n  and   broccoli  ",
        kcal: 620,
        protein_g: 48,
        kcal_low: 520,
        kcal_high: 740,
      }),
    );
    assert.equal(withDesc.description, "chicken, rice and broccoli");

    const blankDesc = parseEstimate(
      JSON.stringify({ description: "   ", kcal: 400, protein_g: 20, kcal_low: 350, kcal_high: 450 }),
    );
    assert.equal("description" in blankDesc, false);
  });

  it("rejects missing or non-numeric kcal and protein_g", () => {
    for (const payload of [
      { kcal: "many", protein_g: 20 },
      { kcal: 500, protein_g: null },
      { kcal: null, protein_g: 20 },
      { protein_g: 20 },
    ]) {
      assert.throws(() => parseEstimate(JSON.stringify(payload)), /without usable numbers/);
    }
  });
});

describe("estimateFood (OpenAI)", () => {
  const origFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = origFetch;
  });

  it("gives OpenAI enough max_output_tokens for reasoning models and reads output_text", async () => {
    let sentBody: Record<string, unknown> = {};
    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      sentBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          output: [
            { type: "reasoning" },
            {
              type: "message",
              content: [
                {
                  type: "output_text",
                  text: JSON.stringify({ kcal: 320, protein_g: 24, kcal_low: 270, kcal_high: 370 }),
                },
              ],
            },
          ],
        }),
        { status: 200 },
      );
    }) as typeof fetch;

    const est = await estimateFood("skyrr bowl", {
      provider: "openai",
      model: "gpt-5-mini",
      key: "sk-test",
    });
    assert.equal(est.kcal, 320);
    assert.equal(est.protein_g, 24);
    assert.ok(Number(sentBody["max_output_tokens"]) >= 1000);
  });

  it("sends input_image and requests description on a fresh photo snap", async () => {
    let sentBody: Record<string, unknown> = {};
    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      sentBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          output_text: JSON.stringify({
            description: "salmon with rice and greens",
            kcal: 680,
            protein_g: 44,
            kcal_low: 560,
            kcal_high: 820,
          }),
        }),
        { status: 200 },
      );
    }) as typeof fetch;

    const est = await estimateFood(
      { image: { mediaType: "image/jpeg", base64: "abc123" }, describe: true },
      { provider: "openai", model: "gpt-5-mini", key: "sk-test" },
    );

    assert.equal(est.description, "salmon with rice and greens");
    assert.equal(est.kcal, 680);
    assert.equal(est.protein_g, 44);
    const input = sentBody["input"] as { role: string; content: Record<string, unknown>[] }[];
    assert.equal(input[0]?.role, "user");
    assert.deepEqual(input[0]?.content[1], {
      type: "input_image",
      image_url: "data:image/jpeg;base64,abc123",
    });
    const format = (sentBody["text"] as { format: { schema: { required: string[] } } }).format;
    assert.ok(format.schema.required.includes("description"));
  });

  it("sends both image and user text without requesting description when re-estimating", async () => {
    let sentBody: Record<string, unknown> = {};
    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      sentBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          output_text: JSON.stringify({ kcal: 820, protein_g: 46, kcal_low: 720, kcal_high: 920 }),
        }),
        { status: 200 },
      );
    }) as typeof fetch;

    const est = await estimateFood(
      {
        text: "salmon with 250g rice and extra olive oil",
        image: { mediaType: "image/jpeg", base64: "abc123" },
        describe: false,
      },
      { provider: "openai", model: "gpt-5-mini", key: "sk-test" },
    );

    assert.equal(est.kcal, 820);
    assert.equal("description" in est, false);
    const input = sentBody["input"] as { role: string; content: Record<string, unknown>[] }[];
    assert.deepEqual(input[0]?.content[0], {
      type: "input_text",
      text: "salmon with 250g rice and extra olive oil",
    });
    assert.deepEqual(input[0]?.content[1], {
      type: "input_image",
      image_url: "data:image/jpeg;base64,abc123",
    });
    const format = (sentBody["text"] as { format: { schema: { required: string[] } } }).format;
    assert.equal(format.schema.required.includes("description"), false);
  });

  it("surfaces an explicit error when OpenAI exhausts max_output_tokens with no text", async () => {
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          status: "incomplete",
          incomplete_details: { reason: "max_output_tokens" },
          output: [{ type: "reasoning" }],
        }),
        { status: 200 },
      )) as typeof fetch;

    await assert.rejects(
      () => estimateFood("big dinner", { provider: "openai", model: "o4-mini", key: "sk-test" }),
      /ran out of output tokens/,
    );
  });
});

describe("estimateFood (Anthropic)", () => {
  const origFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = origFetch;
  });

  it("sends image before text and requests description on a fresh photo snap", async () => {
    let sentBody: Record<string, unknown> = {};
    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      sentBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          content: [
            {
              type: "text",
              text: JSON.stringify({
                description: "two eggs on sourdough toast",
                kcal: 410,
                protein_g: 21,
                kcal_low: 340,
                kcal_high: 490,
              }),
            },
          ],
        }),
        { status: 200 },
      );
    }) as typeof fetch;

    const est = await estimateFood(
      { image: { mediaType: "image/jpeg", base64: "xyz789" }, describe: true },
      { provider: "anthropic", model: "claude-sonnet-5", key: "sk-ant-test" },
    );

    assert.equal(est.description, "two eggs on sourdough toast");
    assert.equal(est.kcal, 410);
    const messages = sentBody["messages"] as { role: string; content: Record<string, unknown>[] }[];
    assert.deepEqual(messages[0]?.content[0], {
      type: "image",
      source: { type: "base64", media_type: "image/jpeg", data: "xyz789" },
    });
    assert.equal(messages[0]?.content[1]?.["type"], "text");
    const schema = (sentBody["output_config"] as { format: { schema: { required: string[] } } }).format.schema;
    assert.ok(schema.required.includes("description"));
  });

  it("sends image and tweaked user text together when re-estimating", async () => {
    let sentBody: Record<string, unknown> = {};
    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      sentBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          content: [
            {
              type: "text",
              text: JSON.stringify({ kcal: 540, protein_g: 25, kcal_low: 470, kcal_high: 620 }),
            },
          ],
        }),
        { status: 200 },
      );
    }) as typeof fetch;

    const est = await estimateFood(
      {
        text: "two eggs on sourdough toast with butter",
        image: { mediaType: "image/jpeg", base64: "xyz789" },
      },
      { provider: "anthropic", model: "claude-sonnet-5", key: "sk-ant-test" },
    );

    assert.equal(est.kcal, 540);
    const messages = sentBody["messages"] as { role: string; content: Record<string, unknown>[] }[];
    assert.deepEqual(messages[0]?.content[0], {
      type: "image",
      source: { type: "base64", media_type: "image/jpeg", data: "xyz789" },
    });
    assert.deepEqual(messages[0]?.content[1], {
      type: "text",
      text: "two eggs on sourdough toast with butter",
    });
    const schema = (sentBody["output_config"] as { format: { schema: { required: string[] } } }).format.schema;
    assert.equal(schema.required.includes("description"), false);
  });
});
