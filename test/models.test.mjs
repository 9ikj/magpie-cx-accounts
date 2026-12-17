// Unit tests for magpie-cx-accounts (run with `bun test` or
// `node --test test/`). They cover _internal.catalogToModels — the mapping of
// the Codex backend's /models catalog to OpenCode Model objects, matching
// magpie's own codex_models.go — plus the version and token-expiry helpers.
import test from "node:test";
import assert from "node:assert/strict";
import { _internal } from "../index.mjs";

const { catalogToModels, newerVersion, jwtExpMs } = _internal;

const CATALOG = {
  models: [
    {
      slug: "gpt-6.2-astra",
      display_name: "GPT-6.2 Astra",
      visibility: "hide", // hidden from the picker: the one thing left out
      supported_in_api: true,
      context_window: 400000,
    },
    {
      slug: "gpt-6.1-terra",
      display_name: "GPT-6.1 Terra",
      supported_reasoning_levels: [],
      visibility: "list",
      supported_in_api: true,
      priority: 2,
      // no context_window
    },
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
      priority: 1,
      context_window: 272000,
      input_modalities: ["text", "image"],
      service_tiers: [{ id: "priority", name: "Priority" }],
      supports_search_tool: true,
    },
    {
      // the backend lists it for the plan but not on the API: official
      // magpie keeps it (only visibility "hide" is left out)
      slug: "plan-only",
      visibility: "none",
      supported_in_api: false,
      priority: 3,
      context_window: 128000,
    },
  ],
};

test("maps visible models keyed by slug, in the backend's priority order", () => {
  const out = catalogToModels(CATALOG);
  assert.deepEqual(Object.keys(out), ["gpt-6.2-sol", "gpt-6.1-terra", "plan-only"]);
});

test("leaves out only hidden models (visibility hide), as official magpie does", () => {
  const out = catalogToModels(CATALOG);
  assert.equal(out["gpt-6.2-astra"], undefined);
  assert.ok(out["plan-only"], "supported_in_api=false is kept, official parity");
});

test("maps name, context limit, reasoning variants and modalities", () => {
  const out = catalogToModels(CATALOG);
  const sol = out["gpt-6.2-sol"];
  assert.equal(sol.name, "GPT-6.2 Sol");
  assert.deepEqual(sol.limit, { context: 272000 }); // no invented output limit
  assert.deepEqual(sol.variants, { low: {}, medium: {}, high: {} });
  assert.equal(sol.reasoning, true);
  assert.equal(sol.tool_call, true);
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
  assert.deepEqual(out.x.limit, { context: 1000 });
  assert.equal(out.x.name, "x");
});

test("empty or malformed catalogs map to an empty list", () => {
  assert.deepEqual(catalogToModels({}), {});
  assert.deepEqual(catalogToModels({ models: "nope" }), {});
  assert.deepEqual(catalogToModels(null), {});
  assert.deepEqual(catalogToModels({ models: [{ slug: "" }] }), {});
});

test("newerVersion picks the newer release", () => {
  assert.equal(newerVersion("0.169.1", "0.177.0"), "0.177.0");
  assert.equal(newerVersion("0.177.0", "0.176.9"), "0.177.0");
  assert.equal(newerVersion("", "0.170.0"), "0.170.0");
  assert.equal(newerVersion("0.170.0", ""), "0.170.0");
  assert.equal(newerVersion("0.170.0", "0.170"), "0.170.0");
});

test("jwtExpMs reads the exp claim and rejects tokens without one", () => {
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  assert.equal(jwtExpMs(`e30.${b64({ exp: 1700000000 })}.s`), 1700000000000);
  assert.equal(jwtExpMs("not-a-jwt"), 0);
  assert.equal(jwtExpMs(`e30.${b64({ no: "exp" })}.s`), 0);
});