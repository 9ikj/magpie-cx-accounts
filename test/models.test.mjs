// Unit tests for magpie-cx-accounts (run with `bun test` or
// `node --test test/`). They cover _internal.catalogToModels, the mapping of
// the Codex backend's /models catalog to OpenCode Model objects.
import test from "node:test";
import assert from "node:assert/strict";
import { _internal } from "../index.mjs";

const { catalogToModels } = _internal;

const CATALOG = {
  models: [
    {
      slug: "gpt-6.2-sol",
      display_name: "GPT-6.2 Sol",
      supported_reasoning_levels: [
        { effort: "low", description: "low" },
        { effort: "medium", description: "medium" },
        { effort: "high", description: "high" },
      ],
      visibility: "list",
      supported_in_api: true,
      context_window: 272000,
      input_modalities: ["text", "image"],
      service_tiers: [{ id: "priority", name: "Priority" }],
      supports_search_tool: true,
    },
    {
      slug: "gpt-6.2-astra",
      display_name: "GPT-6.2 Astra",
      visibility: "hide", // hidden from the picker
      supported_in_api: true,
      context_window: 400000,
    },
    {
      slug: "internal-only",
      visibility: "list",
      supported_in_api: false, // not served over the API
    },
    {
      slug: "gpt-6.1-terra",
      display_name: "GPT-6.1 Terra",
      supported_reasoning_levels: [],
      visibility: "list",
      supported_in_api: true,
      // no context_window
    },
  ],
};

test("maps visible, API-served models keyed by slug", () => {
  const out = catalogToModels(CATALOG);
  assert.deepEqual(Object.keys(out).sort(), ["gpt-6.1-terra", "gpt-6.2-sol"]);
});

test("maps name, context limit, reasoning variants and modalities", () => {
  const out = catalogToModels(CATALOG);
  const sol = out["gpt-6.2-sol"];
  assert.equal(sol.name, "GPT-6.2 Sol");
  assert.deepEqual(sol.limit, { context: 272000, output: 128000 });
  assert.deepEqual(sol.variants, { low: {}, medium: {}, high: {} });
  assert.equal(sol.reasoning, true);
  assert.deepEqual(sol.modalities, { input: ["text", "image"] });
  assert.deepEqual(sol.serviceTiers, ["priority"]);
  assert.equal(sol.searchTool, true);
});

test("a model without a context window gets no limit; without levels, no variants", () => {
  const out = catalogToModels(CATALOG);
  const terra = out["gpt-6.1-terra"];
  assert.equal(terra.limit, undefined);
  assert.equal(terra.variants, undefined);
  assert.equal(terra.reasoning, false);
  assert.deepEqual(terra.modalities, { input: ["text"] });
});

test("falls back to max_context_window and the slug as name", () => {
  const out = catalogToModels({ models: [{ slug: "x", visibility: "list", supported_in_api: true, max_context_window: 1000 }] });
  assert.deepEqual(out.x.limit, { context: 1000, output: 128000 });
  assert.equal(out.x.name, "x");
});

test("empty or malformed catalogs map to an empty list", () => {
  assert.deepEqual(catalogToModels({}), {});
  assert.deepEqual(catalogToModels({ models: "nope" }), {});
  assert.deepEqual(catalogToModels(null), {});
  assert.deepEqual(catalogToModels({ models: [{ slug: "" }] }), {});
});
