// magpie-cx-accounts — an OpenCode / magpie provider plugin.
//
// Native sign-in (magpie's own login UI, no separate page): enter the
// cx-manager backend address and a distribution token in Providers → CX 账号池
// → 登录并拉取. authorize() restores every account already bound to that token
// on the backend, tops up to the token's max_accounts, registers the extras as
// additional magpie accounts (id / id#hash), and returns the first one as a
// successful OAuth sign-in. Requests go to the ChatGPT Codex backend with the
// selected account's token; usage reports 5h/7d; degraded / invalid accounts
// are reported back and replaced. No magpie.page, no local HTTP page service.

import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
const CODEX_BASE = "https://chatgpt.com/backend-api/codex";
const MODELS_URL = CODEX_BASE + "/models"; // the catalog the Codex CLI itself reads
const USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";
const CANDY_Q = "不允许调用工具和联网。在一个黑色的袋子里放有三种口味的糖果，每种糖果有两种不同的形状，分别为圆形和五角星形，不同的形状靠手感可以分辨，现已知苹果味圆形有7颗、苹果味五角星形有7颗、桃子味圆形有9颗、桃子味五角星形有6颗、西瓜味圆形有8颗、西瓜味五角星形有4颗，参赛者需要在活动前决定摸出的糖果数目，那么最少取出多少个糖果才能保证手中同时拥有不同形状的苹果味和桃子味的糖，同时手中有圆形苹果味匹配五角星桃子味糖果，或者有圆形桃子味匹配五角星苹果味糖果都满足要求，最终只回复数字结果。";
const PKG_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), "package.json");
const PAGE_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "page");
const IQ_HTML_PATH = path.join(PAGE_DIR, "iq.html");

// The plugin's own version, reported by /state and /health and shown in the
// page footer, so the user can tell whether the page is served by the
// current install (an old plugin host still holding the port shows as 旧版服务).
let PLUGIN_VERSION = "";
try { PLUGIN_VERSION = String(JSON.parse(fs.readFileSync(PKG_PATH, "utf8")).version || ""); } catch {}

// Placeholder models only: shown before any account is pulled, or when the
// Codex /models catalog can't be reached. The real, per-account list is
// fetched live in the `provider.models` hook below — this never overrides it.
const FALLBACK_MODELS = {
  "gpt-6.2-sol": { name: "GPT-6.2 Sol", limit: { context: 272000 } },
};

// The Codex client the plugin makes itself out to be, as magpie's built-in
// ChatGPT subscription does: the backend gates its newest models on the
// User-Agent and `version` naming a Codex client new enough for them (and
// /codex/models lists only what that client gets). The newest of the plugin
// option/env, the local Codex CLI's last ask and this floor wins.
const CLIENT_VERSION_DEFAULT = "0.177.0";

function versionNum(v) { return String(v || "").split(".").map((n) => parseInt(n, 10) || 0); }
function newerVersion(a, b) {
  if (!a) return String(b || "");
  if (!b) return String(a);
  const pa = versionNum(a), pb = versionNum(b);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] || 0, y = pb[i] || 0;
    if (x !== y) return x > y ? String(a) : String(b);
  }
  return String(a);
}

// catalogToModels maps the Codex backend's /models catalog (its ModelInfo
// entries, as codex-rs and magpie's own codex_models.go parse them) to
// OpenCode Model objects keyed by id, in the backend's priority order.
// Hidden models (visibility "hide") are left out, as the official
// implementation does; the backend already leaves out models the account's
// plan lacks. Pure, so it can be unit-tested via _internal.
function catalogToModels(j) {
  const catalog = Array.isArray(j?.models) ? j.models : [];
  const sorted = catalog.slice().sort((a, b) => (Number(a?.priority) || 100) - (Number(b?.priority) || 100));
  const out = {};
  for (const m of sorted) {
    const id = String(m?.slug || "").trim();
    if (!id) continue;
    if (String(m?.visibility ?? "").toLowerCase() === "hide") continue;
    const context = Number(m?.context_window ?? m?.max_context_window) || 0;
    const levels = Array.isArray(m?.supported_reasoning_levels) ? m.supported_reasoning_levels : [];
    const variants = {};
    for (const lvl of levels) {
      const key = String(lvl?.effort ?? "").trim();
      if (key) variants[key] = {};
    }
    const input = Array.isArray(m?.input_modalities) && m.input_modalities.length
      ? m.input_modalities.map((x) => String(x).toLowerCase())
      : ["text"];
    const model = {
      name: m?.display_name || id,
      reasoning: levels.length > 0,
      tool_call: true,
      modalities: { input },
    };
    if (context > 0) model.limit = { context };
    if (Object.keys(variants).length > 0) model.variants = variants;
    const tiers = (Array.isArray(m?.service_tiers) ? m.service_tiers : [])
      .map((t) => t?.id)
      .filter(Boolean);
    if (tiers.length > 0) model.serviceTiers = tiers;
    if (m?.supports_search_tool === true) model.searchTool = true;
    out[id] = model;
  }
  return out;
}

// _internal holds what the unit tests need; the host runs only exported
// functions (and {server} objects), so a plain object export is safe.
export const _internal = { catalogToModels, newerVersion, jwtExpMs };

// cfgOpt reads a string option the way the plugin host hands it to us:
// first the plugin's own options in plugins.json (the plugin function's
// second argument — magpie.option() is only for the on/off switches an
// auth hook declares in auth.options, never for strings), then the env.
function cfgOpt(opts, key, envKey, dflt) {
  const v = opts?.[key];
  if (typeof v === "string" && v !== "") return v;
  if (typeof v === "number" && Number.isFinite(v)) return String(v);
  const e = process.env[envKey];
  return e !== undefined && e !== "" ? e : dflt;
}

const shortHash = (s) => crypto.createHash("sha1").update(String(s)).digest("hex").slice(0, 8);

// fetchVia applies a proxy when running under Bun (magpie's plugin host), whose
// fetch takes a `proxy` option; under plain Node it falls back to a direct fetch.
function fetchVia(url, init, proxy) {
  if (proxy && typeof Bun !== "undefined") {
    try { return fetch(url, { ...init, proxy }); } catch {}
  }
  return fetch(url, init);
}

function jwtExpMs(token) {
  try {
    const p = JSON.parse(Buffer.from(String(token).split(".")[1], "base64url").toString());
    const n = Number(p?.exp) * 1000;
    return Number.isFinite(n) && n > 0 ? n : 0;
  } catch { return 0; }
}

// A 401 that only names a model isn't the sign-in's fault (magpie reads such
// an answer as "kept"); any other 401/403 is, and the account is reported
// invalid and dropped so a replacement can be pulled.
const MODEL_ONLY_401 = /model[^\n]{0,60}(not (available|found|supported|served)|unsupported|not exist)|model_not_found|模型不支持|模型不可用/i;
async function isModelOnly401(res) {
  try { return MODEL_ONLY_401.test(await res.clone().text()); } catch { return false; }
}

export const CxAccountsPlugin = async ({ client, magpie, directory }, pluginOptions = {}) => {
  const pagePort = Number(pluginOptions?.port) || 39471;
  // The ledger lives in magpie's config folder (the documented place for a
  // plugin's files), under plugin-data/ as community plugins do. The old
  // ~/.magpie-cx-accounts.json is migrated on first run.
  const stateDir = path.join(String(directory || os.homedir()), "plugin-data", "magpie-cx-accounts");
  const stateFile = process.env.CX_STATE_FILE || path.join(stateDir, "ledger.json");
  const legacyStateFile = path.join(os.homedir(), ".magpie-cx-accounts.json");
  // The authoritative "logged-in" list is magpie's own plugin-auth.json, not our
  // ledger — they can drift. Read it for the IQ page's options + test creds.
  const authPath = path.join(String(directory || path.join(os.homedir(), ".config", "magpie")), "plugin-auth.json");
  function readMagpieAccounts() {
    try {
      const j = JSON.parse(fs.readFileSync(authPath, "utf8"));
      return Object.entries(j)
        .filter(([k]) => k === "cx" || k.startsWith("cx#"))
        .map(([k, v]) => ({
          key: k,
          email: String(v.accountId || v.metadata?.email || v.email || "").toLowerCase(),
          access: v.access || "",
          refresh: v.refresh || "",
          account_id: v.account_id || v.accountId || "",
          proxy: v.proxy || "",
        }))
        .filter((x) => x.email);
    } catch {
      return [];
    }
  }

  if (stateFile !== process.env.CX_STATE_FILE) {
    try { fs.readFileSync(stateFile); } catch {
      try {
        const legacy = fs.readFileSync(legacyStateFile, "utf8");
        JSON.parse(legacy);
        fs.mkdirSync(path.dirname(stateFile), { recursive: true });
        fs.writeFileSync(stateFile, legacy);
      } catch {}
    }
  }

  const runtime = {
    backend: cfgOpt(pluginOptions, "backend", "CX_BACKEND_URL", ""),
    token: cfgOpt(pluginOptions, "token", "CX_TOKEN", ""),
    want: parseInt(cfgOpt(pluginOptions, "want", "CX_WANT", "0"), 10) || 0,
    proxy: cfgOpt(pluginOptions, "proxy", "CX_PROXY", ""),
    paused: false,
  };
  const syncMs = () => {
    const n = parseInt(cfgOpt(pluginOptions, "syncMs", "CX_SYNC_MS", "60000"), 10);
    return Number.isFinite(n) ? n : 60000;
  };

  // ---- Codex client identity (magpie's built-in ChatGPT subscription) ----
  // The backend serves Codex clients and gates its newest models on a
  // User-Agent and `version` naming one; without them /responses answers 404
  // "Model not found" for a model its own /models lists (official magpie's
  // codex_request.go says so). The version is the newest of the plugin
  // option/env, what the local Codex CLI last asked with, and the floor.
  const codexVer = (() => {
    let v = cfgOpt(pluginOptions, "clientVersion", "CX_CLIENT_VERSION", "") || CLIENT_VERSION_DEFAULT;
    try {
      const c = JSON.parse(fs.readFileSync(path.join(os.homedir(), ".codex", "models_cache.json"), "utf8"));
      if (typeof c?.client_version === "string" && c.client_version) v = newerVersion(v, c.client_version);
    } catch {}
    return v;
  })();
  const codexUA = (() => {
    const osName = process.platform === "win32" ? "Windows" : process.platform === "darwin" ? "Mac OS" : "Linux";
    const arch = process.arch === "x64" ? "x86_64" : process.arch === "arm64" ? "arm64" : process.arch;
    const term = process.platform === "win32" ? "WindowsTerminal" : process.platform === "darwin" ? "Apple_Terminal/455" : "xterm-256color";
    return `codex_cli_rs/${codexVer} (${osName}; ${arch}) ${term}`;
  })();
  // What every request Codex makes carries (codexClientHeaders).
  const clientHeaders = { originator: "codex_cli_rs", "user-agent": codexUA };

  // Logging goes through client.app.log, the API the host documents; anything
  // printed to the console is turned into a host log line anyway.
  function log(level, msg) {
    try {
      const p = client?.app?.log?.({ body: { level, service: "cx", message: String(msg) } });
      if (p && typeof p.catch === "function") p.catch(() => {});
      return;
    } catch {}
    try { console.error(`cx: ${msg}`); } catch {}
  }

  const creds = new Map();
  function noteCreds(a) {
    const email = String(a.email || "").toLowerCase();
    if (!email) return;
    creds.set(email, { access: a.access_token, refresh: a.refresh_token, account_id: a.account_id, proxy: a.proxy_url || "" });
  }

  // ---- persisted ledger of accounts this plugin keeps in magpie ----
  let ledger = { accounts: [] };
  let saved = {};
  try {
    const j = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    if (j && Array.isArray(j.accounts)) ledger.accounts = j.accounts.filter((e) => e && e.key && e.email);
    if (j && typeof j === "object") saved = j;
  } catch {}
  // Everything the page saved earlier survives a restart: without this, a
  // plugin configured only through its page would stop syncing, reporting
  // and reporting refreshed credentials after magpie restarts. Plugin
  // options and env win over the saved copy.
  if (!runtime.proxy && typeof saved.proxy === "string") runtime.proxy = saved.proxy;
  if (!runtime.backend && typeof saved.backend === "string") runtime.backend = saved.backend;
  if (!runtime.token && typeof saved.token === "string") runtime.token = saved.token;
  if (!runtime.want && Number(saved.want) > 0) runtime.want = Number(saved.want);
  if (typeof saved.paused === "boolean") runtime.paused = saved.paused;
  function saveState() {
    try {
      fs.mkdirSync(path.dirname(stateFile), { recursive: true });
      const tmp = stateFile + ".tmp";
      fs.writeFileSync(tmp, JSON.stringify({
        accounts: ledger.accounts,
        proxy: runtime.proxy || "",
        backend: runtime.backend || "",
        token: runtime.token || "",
        want: runtime.want || 0,
        paused: !!runtime.paused,
      }, null, 0));
      fs.renameSync(tmp, stateFile);
      try { fs.chmodSync(stateFile, 0o600); } catch {} // best effort (POSIX)
    } catch (e) {
      log("error", `cx state save: ${e?.message || e}`);
    }
  }
  // Account keys: the first keeps the provider id itself ("cx"), the rest get
  // "cx#<hash>" — the same scheme magpie uses for a provider's extra accounts.
  function keyForEmail(email, isFirst) {
    return isFirst ? "cx" : "cx#" + shortHash(email);
  }

  async function backendPull(backend, token, want) {
    const base = String(backend || "").replace(/\/+$/, "");
    if (!base) throw new Error("缺少后端地址");
    if (!token) throw new Error("缺少分发令牌");
    const res = await fetch(base + "/api/plugin/pull", {
      method: "POST",
      headers: { "content-type": "application/json", "x-cx-token": token },
      body: JSON.stringify({ want: want || 0 }),
    });
    const text = await res.text();
    let data = {};
    try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text }; }
    if (!res.ok) throw new Error(`后台 ${res.status}: ${data.error || text}`);
    return data.accounts || [];
  }

  async function backendMe(backend, token) {
    const base = String(backend || "").replace(/\/+$/, "");
    const res = await fetch(base + "/api/plugin/me", { headers: { "x-cx-token": token } });
    const text = await res.text();
    let j = {};
    try { j = text ? JSON.parse(text) : {}; } catch {}
    if (!res.ok) throw new Error(`后台 /me ${res.status}: ${j.error || text}`);
    return j;
  }

  // Register accounts, never letting the ledger grow past `max`. Each account
  // is saved as soon as its sign-in lands, so a failure halfway through can't
  // leave the backend thinking it handed out an account magpie never got: the
  // entry is rolled back and the account released so it can be pulled again.
  async function register(accounts, max) {
    const registered = [];
    for (const a of accounts) {
      const email = String(a.email || "").toLowerCase();
      if (!email) continue;
      let entry = ledger.accounts.find((e) => e.email === email);
      const isNew = !entry;
      if (isNew) {
        if (ledger.accounts.length >= max) break; // hard ceiling
        entry = { key: keyForEmail(email, ledger.accounts.length === 0), email };
        ledger.accounts.push(entry);
      }
      // A zero handoff expiry ("0001-01-01…") parses to a negative number that
      // `||` would keep: treat it as "refresh before first use" instead.
      const parsed = Date.parse(a.expires_at);
      const expires = Number.isFinite(parsed) && parsed > 0 ? parsed : Date.now() - 1000;
      try {
        await client.auth.set({
          path: { id: entry.key },
          body: {
            type: "oauth",
            access: a.access_token,
            refresh: a.refresh_token,
            expires,
            accountId: email,
            id_token: a.id_token,
            cx_id: a.id,
            account_id: a.account_id,
            plan: a.plan_type,
            proxy: a.proxy_url || "",
          },
        });
      } catch (e) {
        if (isNew) {
          ledger.accounts = ledger.accounts.filter((x) => x !== entry);
          saveState();
          await backendRelease(email); // give the slot back to the backend
        }
        log("error", `cx register ${email}: ${e?.message || e}`);
        continue;
      }
      saveState();
      registered.push({ email, key: entry.key });
      noteCreds(a);
    }
    return registered;
  }

  // One pull at a time, and capped at max_accounts - ledger.size.
  let locked = false;
  const waiters = [];
  async function withLock(fn) {
    while (locked) await new Promise((r) => waiters.push(r));
    locked = true;
    try {
      return await fn();
    } finally {
      locked = false;
      const w = waiters.shift();
      if (w) w();
    }
  }

  async function pullAndRegister(backend, token, want) {
    return withLock(async () => {
      const me = await backendMe(backend, token);
      const max = Number(me?.token?.max_accounts) || 0;
      const local = ledger.accounts.length;
      const allowed = Math.max(0, max - local);
      if (max <= 0 || allowed <= 0) {
        return { accounts: [], count: 0, max, local, capped: true };
      }
      const n = want > 0 ? Math.min(want, allowed) : allowed;
      const accounts = await backendPull(backend, token, n);
      await register(accounts, max);
      const out = accounts.map((a) => ({
        email: a.email,
        plan: a.plan_type,
        quota_5h: a.quota_5h_used,
        quota_7d: a.quota_7d_used,
        account_id: a.account_id,
      }));
      return { accounts: out, count: out.length, max, local: ledger.accounts.length, capped: ledger.accounts.length >= max };
    });
  }

  async function backendBound(backend, token) {
    const base = String(backend || "").replace(/\/+$/, "");
    const res = await fetch(base + "/api/plugin/accounts", { headers: { "x-cx-token": token } });
    const text = await res.text();
    let data = {};
    try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text }; }
    if (!res.ok) throw new Error(`后台 /accounts ${res.status}: ${data.error || text}`);
    return data.accounts || [];
  }

  // Restore every account already bound to the token, top up to its limit,
  // register the extras under deterministic keys, and return the first one as
  // the sign-in result (magpie saves that one itself).
  async function signInAndRegister(backend, token) {
    const topped = await backendPull(backend, token, 0);
    const bound = await backendBound(backend, token);
    const byEmail = new Map();
    for (const a of [...bound, ...topped]) {
      const email = String(a.email || "").toLowerCase();
      if (email) byEmail.set(email, a);
    }
    const accounts = [...byEmail.values()];
    if (!accounts.length) throw new Error("没有可拉取的账号：该令牌已达上限，或后台暂无可分发账号");
    const [first] = accounts;
    const me = await backendMe(backend, token).catch(() => null);
    const max = Number(me?.token?.max_accounts) || accounts.length;
    // Register EVERY account under a deterministic key (id / id#hash). magpie's
    // settle() dedups the returned sign-in by accountId onto that same key, so
    // the account this returns is NOT saved under a different fresh key — which
    // is what used to make dropAccount remove the wrong entry and empty the
    // provider during a swap.
    await register(accounts, max);
    const email = String(first.email || "").toLowerCase();
    const parsed = Date.parse(first.expires_at);
    const expires = Number.isFinite(parsed) && parsed > 0 ? parsed : Date.now() - 1000;
    return {
      type: "success",
      access: first.access_token,
      refresh: first.refresh_token,
      expires,
      accountId: email,
      id_token: first.id_token,
      cx_id: first.id,
      account_id: first.account_id,
      plan: first.plan_type,
      proxy: first.proxy_url || "",
    };
  }

  async function sync() {
    if (!runtime.backend || !runtime.token) return;
    try {
      const r = await pullAndRegister(runtime.backend, runtime.token, runtime.want);
      if (r.capped) log("info", `cx: 本地上限 ${r.local}/${r.max}`);
    } catch (e) {
      log("error", `cx sync: ${e?.message || e}`);
    }
  }

  // Pull replacements after accounts were dropped (invalid/degraded).
  async function replenish() {
    if (!runtime.backend || !runtime.token) return { count: 0, local: ledger.accounts.length, max: 0 };
    try {
      return await pullAndRegister(runtime.backend, runtime.token, runtime.want || 0);
    } catch (e) {
      log("error", `cx replenish: ${e?.message || e}`);
      return { count: 0, local: ledger.accounts.length, max: 0, error: String(e?.message || e) };
    }
  }
  function scheduleReplenish() {
    if (!runtime.backend || !runtime.token) return;
    setTimeout(() => { void replenish(); }, 0);
  }

  async function report(a, action, detail) {
    try {
      const base = String(runtime.backend || "").replace(/\/+$/, "");
      if (!base) return;
      await fetch(base + "/api/plugin/report", {
        method: "POST",
        headers: { "content-type": "application/json", "x-cx-token": runtime.token },
        body: JSON.stringify({ account_id: a?.cx_id || 0, email: a?.accountId || "", action, detail: detail || "" }),
      });
    } catch {}
  }

  async function backendRelease(email) {
    try {
      const base = String(runtime.backend || "").replace(/\/+$/, "");
      if (!base || !runtime.token || !email) return;
      await fetch(base + "/api/plugin/release", {
        method: "POST",
        headers: { "content-type": "application/json", "x-cx-token": runtime.token },
        body: JSON.stringify({ email }),
      });
    } catch {}
  }

  // OpenAI rotates refresh tokens, so once magpie renews an account's token
  // the copy the backend still stores is dead — a later release + pull would
  // hand it out again and the account would die as "invalid". Report the
  // refreshed credentials back; best effort, the next refresh retries.
  async function backendCredentials(a, creds) {
    try {
      const base = String(runtime.backend || "").replace(/\/+$/, "");
      if (!base || !runtime.token) return;
      const res = await fetch(base + "/api/plugin/credentials", {
        method: "POST",
        headers: { "content-type": "application/json", "x-cx-token": runtime.token },
        body: JSON.stringify({
          account_id: a?.cx_id || 0,
          email: a?.accountId || "",
          access_token: creds.access || "",
          refresh_token: creds.refresh || "",
          id_token: creds.id_token || "",
          chatgpt_account_id: creds.account_id || "",
          plan_type: creds.plan || "",
          expires_at: new Date(creds.expires).toISOString(),
        }),
      });
      if (!res.ok) log("warn", `cx credentials report: 后台 ${res.status}`);
    } catch (e) {
      log("warn", `cx credentials report: ${e?.message || e}`);
    }
  }

  // An account that answered invalid is reported, then dropped from magpie
  // and the ledger. The backend releases its slot on that report, so dropping
  // it here lets the next sync pull a replacement instead of the plugin
  // sitting on a dead account forever.
  // Add a replacement BEFORE dropping, so the provider never ends up with zero
  // accounts (which is what made magpie remove the provider during a swap).
  // Single-account case: the replacement reuses the same key, so nothing is
  // deleted at all. If there is nothing to replace with, keep the old entry so
  // the provider is not emptied.
  async function replaceAccount(a) {
    const email = String(a?.accountId || "").toLowerCase();
    const entry = ledger.accounts.find((e) => e.email === email);
    if (!entry) return { count: 0, local: ledger.accounts.length, max: 0 };
    const wasOnly = ledger.accounts.length === 1;
    ledger.accounts = ledger.accounts.filter((e) => e.email !== email);
    saveState();
    const r = await replenish();
    if (r && r.count > 0) {
      // Replacement exists. For the single-account case the new account already
      // overwrote the old "cx" key, so there is nothing left to delete.
      if (!(wasOnly && entry.key === "cx")) {
        try { if (client?.auth?.remove) await client.auth.remove({ path: { id: entry.key } }); } catch {}
      }
    } else {
      // Nothing to replace with: restore the ledger so the provider is kept.
      ledger.accounts.push(entry);
      saveState();
    }
    return r;
  }

  async function dropAccount(a) {
    const email = String(a?.accountId || "").toLowerCase();
    if (!email) return;
    const entry = ledger.accounts.find((e) => e.email === email);
    if (!entry) return;
    try { if (client?.auth?.remove) await client.auth.remove({ path: { id: entry.key } }); } catch {}
    ledger.accounts = ledger.accounts.filter((e) => e.email !== email);
    saveState();
    log("info", `cx: 已移除失效账号 ${email}`);
  }

  // Remove every account this plugin registered (from magpie + release on the
  // backend) and clear the ledger. Lets the operator reset a stale/over-limit
  // local count in one click.
  async function resetLocal() {
    // Stop new auto-pulls immediately, then take the same lock as pulls so any
    // in-flight sync/pull finishes BEFORE we clear — otherwise it could
    // re-register an account right after the clear and leave "1" behind.
    runtime.paused = true;
    saveState();
    return withLock(async () => {
      let removed = 0;
      for (const e of ledger.accounts.slice()) {
        try { if (client?.auth?.remove) await client.auth.remove({ path: { id: e.key } }); } catch {}
        await backendRelease(e.email);
        removed++;
      }
      ledger.accounts = [];
      saveState();
      return removed;
    });
  }

  if (runtime.backend && runtime.token) void sync();
  const intervalMs = syncMs();
  let timer = null;
  if (intervalMs > 0) {
    timer = setInterval(() => void sync(), intervalMs);
    if (typeof timer?.unref === "function") timer.unref();
  }

  // ---- IQ-check page service (magpie.page.service) ----
  function escHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }
  function htmlDoc(title, body) {
    return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escHtml(title)}</title>
<style>
:root{color-scheme:light dark}
body{margin:0;font-family:ui-sans-serif,system-ui,-apple-system,"PingFang SC","Microsoft YaHei",sans-serif;background:#f8fafc;color:#0f172a;padding:22px;font-size:14px;line-height:1.5}
@media (prefers-color-scheme: dark){body{background:#0f172a;color:#e5e7eb}}
h1{font-size:18px;margin:0 0 12px}
a{color:#4f74f5}
.ok{color:#16a34a}.err{color:#dc2626}
.muted{opacity:.7;font-size:12px}
pre{white-space:pre-wrap;word-break:break-word;background:rgba(127,127,127,.12);padding:12px;border-radius:10px;font-size:13px}
table{width:100%;border-collapse:collapse;font-size:13px;margin:12px 0}th,td{text-align:left;padding:8px 10px;border-bottom:1px solid rgba(148,163,184,.35)}
</style></head><body>${body}</body></html>`;
  }
  function readCacheModels() {
    // Codex CLI's own cached catalog (models_cache.json) — a real model list even
    // when the live catalog fetch fails or the account has no proxy.
    try {
      const j = JSON.parse(fs.readFileSync(path.join(os.homedir(), ".codex", "models_cache.json"), "utf8"));
      const items = j.models || j.data || j.items || [];
      return items.map((m) => m.slug || m.id || m.model || m.name).filter(Boolean);
    } catch {
      return [];
    }
  }

  const modelCache = new Map();
  async function fetchModels(cred) {
    const key = cred.email || cred.account_id;
    const cached = modelCache.get(key);
    if (cached && Date.now() - cached.at < 10 * 60 * 1000) return cached.slugs;
    const url = `${MODELS_URL}?client_version=${encodeURIComponent(codexVer)}`;
    const res = await fetchVia(url, {
      headers: { authorization: "Bearer " + cred.access, "chatgpt-account-id": cred.account_id, ...clientHeaders, accept: "application/json" },
    }, cred.proxy || runtime.proxy);
    const text = await res.text();
    if (res.status < 200 || res.status >= 300) throw new Error(`models HTTP ${res.status}`);
    let items = [];
    try { const j = JSON.parse(text); items = j.models || j.data || j.items || []; } catch { items = []; }
    let slugs = items.map((m) => m.slug || m.id || m.model || m.name).filter(Boolean);
    if (!slugs.length) slugs = readCacheModels();
    modelCache.set(key, { slugs, at: Date.now() });
    return slugs;
  }

  async function runCodexTest(cred, model, effort, question) {
    const start = Date.now();
    const body = {
      model,
      instructions: "You are a helpful assistant.",
      input: [{ role: "user", content: [{ type: "input_text", text: question }] }],
      reasoning: { effort },
      store: false,
      stream: true,
    };
    const res = await fetchVia(CODEX_BASE + "/responses", {
      method: "POST",
      headers: {
        authorization: "Bearer " + cred.access,
        "chatgpt-account-id": cred.account_id,
        originator: clientHeaders.originator,
        "user-agent": clientHeaders["user-agent"],
        "content-type": "application/json",
        accept: "text/event-stream",
        ...clientHeaders,
      },
      body: JSON.stringify(body),
    }, cred.proxy || runtime.proxy);
    const text = await res.text();
    const out = { status: res.status, elapsed_ms: Date.now() - start, output: "", usage: "", error: "" };
    if (res.status < 200 || res.status >= 300) {
      out.error = `HTTP ${res.status}: ${text.slice(0, 500)}`;
      return out;
    }
    let acc = "";
    let doneText = "";
    let completedText = "";
    for (const line of text.split("\n")) {
      const t = line.trim();
      if (!t.startsWith("data:")) continue;
      const p = t.slice(5).trim();
      if (!p || p === "[DONE]") continue;
      try {
        const ev = JSON.parse(p);
        if (ev.type === "response.output_text.delta" && ev.delta) acc += ev.delta;
        if (ev.type === "response.output_text.done" && ev.text) doneText = doneText || ev.text;
        if (ev.type === "response.failed") {
          const err = ev.response?.error || ev.error || {};
          out.error = `请求失败：${err.message || err.type || JSON.stringify(err).slice(0, 300)}`;
        }
        if (ev.type === "response.incomplete") {
          const d = ev.response?.incomplete_details || ev.incomplete_details || {};
          out.error = `响应不完整：${d.reason || d.message || JSON.stringify(d).slice(0, 200)}`;
        }
        if (ev.type === "response.completed") {
          if (ev.response?.usage?.total_tokens) out.usage = "total_tokens=" + ev.response.usage.total_tokens;
          // Some responses only deliver the answer in the final completed payload.
          for (const item of ev.response?.output || []) {
            if (item.type === "output_text" && item.text) completedText += item.text;
            for (const c of item.content || []) if (c.type === "output_text" && c.text) completedText += c.text;
          }
        }
      } catch {}
    }
    out.output = acc || doneText || completedText || "";
    return out;
  }
  function testResultPage(out, email) {
    const head = out.error ? `<p class="err">${escHtml(out.error)}</p>` : `<p class="ok">HTTP ${out.status} · ${out.elapsed_ms}ms</p>`;
    const got = String(out.output || "").trim();
    const has21 = /(^|[^0-9])21([^0-9]|$)/.test(got);
    const verdict = out.error ? "" : (has21 ? `<span class="ok">✓ 与参考答案一致</span>` : `<span class="err">✗ 与参考答案不一致（可能降智）</span>`);
    const body = `<h1>测试结果</h1>${head}
      <p class="muted">账号：${escHtml(email)}${out.usage ? " · " + escHtml(out.usage) : ""}</p>
      <p class="muted">参考答案：<b>21</b> ${verdict}</p>
      <pre>${escHtml(out.output || "(空)")}</pre>
      <p><a href="mark?email=${encodeURIComponent(email)}&action=degraded">标记为降智</a> · <a href="mark?email=${encodeURIComponent(email)}&action=invalid">标记为失效</a> · <a href="mark?email=${encodeURIComponent(email)}&action=active">标记为正常</a></p>
      <p><a href="./">← 返回</a></p>`;
    return htmlDoc("测试结果", body);
  }
  const iqServer = http.createServer((req, res) => {
    const u = (req.url || "/").split("?")[0];
    const send = (code, type, body) => { res.writeHead(code, { "content-type": type }); res.end(body); };
    if (req.method === "GET" && (u === "/" || u === "/index.html")) {
      (async () => {
        try {
          const q = new URL(req.url || "/", `http://127.0.0.1:${pagePort}`).searchParams;
          const accountsNow = readMagpieAccounts().length ? readMagpieAccounts() : ledger.accounts;
          const email = String(q.get("email") || accountsNow[0]?.email || "").toLowerCase();
          const cred = email ? (accountsNow.find((x) => x.email === email) || creds.get(email)) : null;
          let models = [];
          if (cred) { try { models = await fetchModels(cred); } catch {} }
          if (!models.length) models = readCacheModels();
          if (!models.length) models = ["gpt-6.3-astra", "gpt-6-sol", "gpt-5.6-sol", "gpt-5.6-luna", "codex-auto-review"];
          const html = fs.readFileSync(IQ_HTML_PATH, "utf8")
            .replace("{{ACCOUNTS}}", accountsNow.map((e) => `<option value="${e.email}"${e.email === email ? " selected" : ""}>${e.email}</option>`).join(""))
            .replace("{{MODELS}}", models.map((m) => `<option>${m}</option>`).join(""))
            .replace("{{QUESTION}}", CANDY_Q)
            .replace("{{VERSION}}", PLUGIN_VERSION);
          send(200, "text/html; charset=utf-8", html);
        } catch (e) { send(500, "text/plain; charset=utf-8", String(e?.message || e)); }
      })();
      return;
    }
    if (req.method === "GET" && u === "/test") {
      (async () => {
        let out;
        let email = "";
        try {
          const q = new URL(req.url || "/", `http://127.0.0.1:${pagePort}`).searchParams;
          email = String(q.get("email") || "").toLowerCase();
          const model = q.get("model") || "gpt-5.6-sol";
          const effort = q.get("effort") || "high";
          const question = q.get("q") || CANDY_Q;
          const cred = readMagpieAccounts().find((x) => x.email === email) || creds.get(email);
          if (!cred) throw new Error("没有找到该账号凭据，请先登录拉取账号");
          out = await runCodexTest(cred, model, effort, question);
        } catch (e) {
          out = { status: 0, output: "", usage: "", elapsed_ms: 0, error: String(e?.message || e) };
        }
        send(200, "text/html; charset=utf-8", testResultPage(out, email));
      })();
      return;
    }
    if (req.method === "GET" && u === "/mark") {
      (async () => {
        const q = new URL(req.url || "/", `http://127.0.0.1:${pagePort}`).searchParams;
        const email = String(q.get("email") || "").toLowerCase();
        const action = q.get("action") || "";
        let msg;
        if (action === "degraded" || action === "invalid") {
          await report({ accountId: email }, action, "智商检测页手动标记");
          await backendRelease(email);
          const r = await replaceAccount({ accountId: email });
          msg = `已上报为「${action === "degraded" ? "降智" : "失效"}」，并自动补发 ${r?.count || 0} 个新账号（本地 ${r?.local ?? "?"}/${r?.max ?? "?"}）`;
        } else if (action === "active") {
          await report({ accountId: email }, "active", "智商检测页标记为正常");
          msg = "已标记为正常";
        } else {
          msg = "未知操作";
        }
        send(200, "text/html; charset=utf-8", htmlDoc("标记结果", `<h1>${escHtml(msg)}</h1><p><a href="./">← 返回</a></p>`));
      })();
      return;
    }
    res.writeHead(404);
    res.end("not found");
  });
  const listenIq = (attempt = 0) => {
    iqServer.once("error", (e) => {
      if ((e?.code === "EADDRINUSE" || e?.code === "EACCES") && attempt < 20) {
        setTimeout(() => listenIq(attempt + 1), 300);
      }
    });
    iqServer.listen(pagePort, "127.0.0.1");
  };
  listenIq();

  return {
    config: async (cfg) => {
      cfg.provider = cfg.provider ?? {};
      cfg.provider.cx ??= {
        name: "CX 账号池",
        npm: "@ai-sdk/openai",
        api: CODEX_BASE,
        website: runtime.backend || undefined,
        models: FALLBACK_MODELS,
      };
    },

    // The real model list, asked of the Codex backend once per account
    // (GET {CODEX_BASE}/models — the same catalog the Codex CLI refreshes).
    provider: {
      id: "cx",
      async models(provider, { auth } = {}) {
        if (!auth?.access) return provider.models;
        try {
          // Asked as magpie's built-in ChatGPT subscription asks: the
          // client_version query is what the backend lists newer models to.
          const headers = { authorization: "Bearer " + auth.access, ...clientHeaders, accept: "application/json" };
          if (auth.account_id) headers["chatgpt-account-id"] = auth.account_id;
          const url = `${MODELS_URL}?client_version=${encodeURIComponent(codexVer)}`;
          const res = await fetchVia(url, { headers }, auth.proxy || runtime.proxy);
          if (res.status === 401 || res.status === 403) {
            await report(auth, "invalid", `models ${res.status}：令牌失效`);
            await replaceAccount(auth);
            throw Object.assign(new Error(`cx models HTTP ${res.status}`), { signIn: "expired" });
          }
          if (!res.ok) throw new Error(`cx models HTTP ${res.status}`);
          const j = await res.json();
          const out = catalogToModels(j);
          if (Object.keys(out).length === 0) throw new Error("cx models: catalog is empty");
          return out;
        } catch (e) {
          if (e?.signIn) throw e; // let magpie mark the account as needing a new sign-in
          log("error", `cx models: ${e?.message || e}`);
          // Keep the list magpie already had, marked so the editor says why.
          const list = { ...provider.models };
          list[Symbol.for("magpie.fellBack")] = true;
          list[Symbol.for("magpie.fellBackWhy")] =
            `无法读取 Codex 后端模型列表（${e?.message || e}），暂显示内置占位模型。`;
          return list;
        }
      },
    },

    auth: {
      provider: "cx",
      methods: [
        {
          type: "oauth",
          label: "登录并拉取（cx-manager）",
          labels: { zh: "登录并拉取（cx-manager）" },
          prompts: [
            { type: "text", key: "backend", message: "cx-manager 后端地址", placeholder: "http://127.0.0.1:8787" },
            { type: "password", key: "token", message: "分发令牌（cx_…）", placeholder: "cx_..." },
            { type: "text", key: "want", message: "拉取数量（0 = 按后台剩余容量）", placeholder: "0" },
          ],
          async authorize(inputs = {}) {
            const backend = String(inputs.backend || runtime.backend || "").trim();
            const token = String(inputs.token || runtime.token || "").trim();
            const want = parseInt(inputs.want, 10) || runtime.want || 0;
            if (!backend || !token) return { type: "failed", error: "缺少后端地址或分发令牌" };
            runtime.backend = backend; runtime.token = token; runtime.want = want;
            runtime.proxy = String(inputs.proxy ?? runtime.proxy ?? "").trim();
            saveState();
            return {
              url: "",
              instructions: "正在从 cx-manager 拉取账号…",
              method: "auto",
              callback: async () => {
                try { return await signInAndRegister(backend, token); }
                catch (e) { return { type: "failed", error: String(e?.message || e) }; }
              },
            };
          },
        },
      ],
      async action(getAuth, provider, { id }) {
        if (id === "sync") {
          if (!runtime.backend || !runtime.token) throw new Error("尚未配置后端地址/令牌：请先在「CX 账号池」页填写并拉取一次");
          const r = await pullAndRegister(runtime.backend, runtime.token, runtime.want);
          const msg = `已同步：本地持有 ${r.local}/${r.max ?? "?"} 个账号（本次新增 ${r.count} 个）`;
          return { message: msg, messages: { zh: msg } };
        }
        if (id === "mark-degraded" || id === "mark-invalid") {
          const a = await getAuth();
          const status = id === "mark-degraded" ? "degraded" : "invalid";
          const label = status === "degraded" ? "降智" : "失效";
          await report(a, status, "用户在 magpie 手动标记");
          await backendRelease(String(a?.accountId || "").toLowerCase());
          const r = await replaceAccount(a);
          const extra = r && r.count > 0 ? `，已自动补发 ${r.count} 个新账号` : "（暂无可补新账号）";
          const msg = `已上报为「${label}」并移除本地账号${extra}（本地 ${r?.local ?? ledger.accounts.length}/${r?.max ?? "?"}）。`;
          return { message: msg, messages: { zh: msg } };
        }
        throw new Error("未知操作");
      },

      async refresh(auth) {
        if (!auth?.refresh) throw new Error("cx account has no refresh token");
        // As codex-rs asks it (official magpie's codexRefresh): a JSON body
        // with client_id, grant_type, refresh_token and refresh_reason, no
        // scope, and Codex's originator and User-Agent.
        const res = await fetchVia("https://auth.openai.com/oauth/token", {
          method: "POST",
          headers: { "content-type": "application/json", accept: "application/json", ...clientHeaders },
          body: JSON.stringify({ client_id: CLIENT_ID, grant_type: "refresh_token", refresh_token: auth.refresh, refresh_reason: "scheduled" }),
        }, auth.proxy || runtime.proxy);
        if (res.status === 400 || res.status === 401) {
          await report(auth, "invalid", "refresh 被拒绝，需要重新登录");
          await replaceAccount(auth);
          throw Object.assign(new Error("cx refresh refused"), { signIn: "expired" });
        }
        if (!res.ok) throw new Error(`cx refresh HTTP ${res.status}`);
        const tok = await res.json();
        let accountId = auth.account_id || "";
        let plan = auth.plan || "";
        try {
          const claims = JSON.parse(Buffer.from(tok.id_token.split(".")[1], "base64url").toString());
          const c = claims["https://api.openai.com/auth"] || {};
          accountId = c.chatgpt_account_id || accountId;
          plan = c.chatgpt_plan_type || plan;
        } catch {}
        const expires = jwtExpMs(tok.access_token) || Date.now() + (Number(tok.expires_in) || 3600) * 1000;
        // The backend stops refreshing a distributed account (this plugin is
        // its refresh owner now), so hand the renewed credentials back.
        void backendCredentials(auth, {
          access: tok.access_token, refresh: tok.refresh_token || auth.refresh,
          id_token: tok.id_token || auth.id_token, account_id: accountId, plan, expires,
        });
        return { access: tok.access_token, refresh: tok.refresh_token || auth.refresh, expires, id_token: tok.id_token || auth.id_token, account_id: accountId, plan };
      },

      loader: async (getAuth) => ({
        baseURL: CODEX_BASE,
        async fetch(url, init) {
          const a = await getAuth();
          const headers = new Headers(init?.headers || {});
          headers.set("authorization", "Bearer " + a.access);
          if (a.account_id) headers.set("chatgpt-account-id", a.account_id);
          // Signed the way Codex CLI signs its turns (official codexSign):
          // the backend gates its newest models on this client identity.
          headers.set("originator", clientHeaders.originator);
          headers.set("user-agent", clientHeaders["user-agent"]);
          headers.set("version", codexVer);
          if (!headers.has("openai-beta")) headers.set("openai-beta", "responses=experimental");
          if (!headers.has("accept")) headers.set("accept", "text/event-stream");
          // session-id/thread-id from the turn's prompt_cache_key, as the
          // official sessionHeaders does, so a conversation keeps its cache.
          try {
            const body = typeof init?.body === "string" ? init.body : "";
            const m = body && /"prompt_cache_key"\s*:\s*"([^"]{1,200})"/.exec(body);
            if (m) { headers.set("session-id", m[1]); headers.set("thread-id", m[1]); }
          } catch {}
          const res = await fetchVia(url, { ...init, headers }, a.proxy || runtime.proxy);
          if (res.status === 401) {
            if (!(await isModelOnly401(res))) {
              await report(a, "invalid", "请求 401：令牌失效");
              await replaceAccount(a);
            }
          } else if (res.status === 403) {
            await report(a, "invalid", "请求 403：出口或账号受限");
            await replaceAccount(a);
          }
          return res;
        },
      }),

      async usage(getAuth) {
        const a = await getAuth();
        try {
          const res = await fetchVia(USAGE_URL, {
            headers: { authorization: "Bearer " + a.access, "chatgpt-account-id": a.account_id || "", accept: "application/json", ...clientHeaders },
          }, a.proxy || runtime.proxy);
          if (res.status === 401) {
            await report(a, "invalid", "usage 401：令牌失效");
            await replaceAccount(a);
            return { plan: a.plan || "", signIn: "expired" };
          }
          if (!res.ok) return { plan: a.plan || "", error: `usage HTTP ${res.status}` };
          const j = await res.json();
          const rl = j.rate_limit || {};
          const windows = [];
          // Window names come from the span, as the official subscription
          // does (quotaDurationName): "5 hours" / "7 days" / "Allowance".
          const nameFor = (sec) => (sec > 0 && sec % 86400 === 0 ? `${sec / 86400} days` : sec > 0 && sec % 3600 === 0 ? `${sec / 3600} hours` : "Allowance");
          const push = (w) => {
            if (!w) return;
            const span = Number(w.limit_window_seconds) || 0;
            const resetAfter = Number(w.reset_after_seconds) || 0;
            const resetsAt = w.reset_at
              ? (w.reset_at < 1e11 ? w.reset_at * 1000 : w.reset_at)
              : (resetAfter > 0 ? Date.now() + resetAfter * 1000 : undefined);
            windows.push({ name: nameFor(span), used: typeof w.used_percent === "number" ? w.used_percent : undefined, resetsAt, span: span || undefined });
          };
          push(rl.primary_window);
          push(rl.secondary_window);
          const out = {
            plan: j.plan_type || a.plan || "",
            user: a.accountId,
            windows,
            actions: [
              { id: "sync", label: "从后台同步", labels: { zh: "从后台同步" }, confirm: "从后台同步账号？", confirms: { zh: "从后台同步账号？" } },
              { id: "mark-degraded", label: "降智", labels: { zh: "降智" }, confirm: "标记为降智？后台将不再分发该号", confirms: { zh: "标记为降智？后台将不再分发该号" } },
              { id: "mark-invalid", label: "失效", labels: { zh: "失效" }, confirm: "标记为失效？后台将不再分发该号", confirms: { zh: "标记为失效？后台将不再分发该号" } },
            ],
          };
          // Credits the plan goes on with past its allowance, as the
          // official reader exposes them; and banked reset credits.
          const c = j.credits;
          if (c && c.has_credits && !c.unlimited) {
            const n = Number(String(c.balance ?? "").trim());
            if (Number.isFinite(n) && n > 0) out.balance = `${Math.round(n * 100) / 100} credits`;
          }
          const rc = Number(j.rate_limit_reset_credits?.available_count);
          if (Number.isFinite(rc) && rc > 0) out.resets = { count: rc };
          return out;
        } catch (e) {
          return { plan: a.plan || "", error: String(e?.message || e) };
        }
      },
    },

    dispose: () => {
      if (timer) clearInterval(timer);
      try { iqServer.close(); } catch {}
    },
  };
};

export default CxAccountsPlugin;
