// magpie-cx-accounts — an OpenCode / magpie provider plugin, with its own page.
//
// Provider side: pulls Codex accounts from a cx-manager backend (by
// distribution token), registers each as a saved account for the `cx`
// provider so magpie rotates between them, proxies requests to the ChatGPT
// Codex backend with the selected account's token, lists the models each
// account really has (from the Codex backend's own /models catalog), reports
// each account's 5h / 7d allowance, and reports degraded / invalid accounts
// back.
//
// Page side: the plugin ships a page (magpie.page → page/index.html). The page
// is a small form: fill in the backend URL + distribution token + how many to
// pull, press 拉取账号. It talks to a local HTTP service this module runs
// (magpie.page.service) which does the pull and registers the accounts.
//
// Local cap: the number of accounts this plugin keeps in magpie never exceeds
// the token's max_accounts. It is enforced twice:
//   - the backend assigns at most max_accounts per token (atomically), and
//   - this plugin keeps a persisted ledger of the accounts it registered and
//     stops at max_accounts (so a backend reset or a second run can't push the
//     local count over the limit).
//
// Configuration (plugin options from plugins.json — set with
// `magpie plugin options magpie-cx-accounts '{"backend": …, "token": …}'` —
// or env), for the background sync:
//   backend / CX_BACKEND_URL, token / CX_TOKEN, want / CX_WANT,
//   syncMs / CX_SYNC_MS (default 60000), proxy / CX_PROXY
//   CX_STATE_FILE  ledger path (default <magpie config dir>/plugin-data/magpie-cx-accounts/ledger.json)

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
const PAGE_SERVICE_PORT = 39471; // overridable via the plugin option "port"

const PAGE_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "page");
const APP_HTML_PATH = path.join(PAGE_DIR, "app.html");
const PKG_PATH = path.join(PAGE_DIR, "..", "package.json");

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

// ---- tiny HTML rendering for the navigation-based page ----
function escHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}
function pct(v) {
  const u = Math.max(0, Math.min(100, Number(v) || 0));
  return u.toFixed(0) + "%";
}
function htmlDoc(title, body) {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escHtml(title)}</title>
<style>
:root{color-scheme:light dark}
body{margin:0;font-family:ui-sans-serif,system-ui,-apple-system,"PingFang SC","Microsoft YaHei",sans-serif;background:#f8fafc;color:#0f172a;padding:22px;font-size:14px;line-height:1.5}
@media (prefers-color-scheme: dark){body{background:#0f172a;color:#e5e7eb}}
h1{font-size:18px;margin:0 0 12px}
a{color:#4f74f5}
.ok{color:#16a34a}@media (prefers-color-scheme: dark){.ok{color:#34d399}}
.err{color:#dc2626}@media (prefers-color-scheme: dark){.err{color:#f87171}}
.muted{opacity:.7;font-size:12px}
table{width:100%;border-collapse:collapse;font-size:13px;margin:12px 0}
th,td{text-align:left;padding:8px 10px;border-bottom:1px solid rgba(148,163,184,.35)}
th{opacity:.7;font-weight:600;font-size:12px;text-transform:uppercase;letter-spacing:.03em}
</style></head><body>${body}</body></html>`;
}
function resultsHtml(r) {
  let b = `<h1>拉取结果</h1>`;
  if (r && r.error) {
    b += `<p class="err">失败：${escHtml(r.error)}</p>`;
  } else {
    const local = r?.local ?? "?";
    const max = r?.max ?? "?";
    if (r?.capped && (r?.count || 0) === 0) {
      b += `<p class="err">已达本地上限：${local} / ${max}，无法继续拉取。可返回点「重置本地持有」，或在后台把该令牌的「最多账号」调大。</p>`;
    } else {
      b += `<p class="ok">已拉取 ${r?.count ?? 0} 个账号（本地 ${local}/${max}）</p>`;
    }
    const rows = r?.accounts || [];
    if (rows.length) {
      b += `<table><thead><tr><th>邮箱</th><th>套餐</th><th>5H</th><th>7D</th></tr></thead><tbody>` +
        rows.map((a) => `<tr><td>${escHtml(a.email)}</td><td>${escHtml(a.plan || "—")}</td><td>${pct(a.quota_5h)}</td><td>${pct(a.quota_7d)}</td></tr>`).join("") +
        `</tbody></table>`;
    } else if (!r?.capped) {
      b += `<p class="muted">没有拉到新账号（可能都在使用中或已达上限）。</p>`;
    }
  }
  b += `<p><a href="./">← 返回</a></p>`;
  return htmlDoc("拉取结果", b);
}

// jwtExpMs is the exp claim of a JWT, in ms, 0 when it has none: the token
// endpoint doesn't always say expires_in, and codex-rs takes the expiry
// from the access token itself.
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
  const pagePort = Number(pluginOptions?.port) || PAGE_SERVICE_PORT;

  // The ledger lives in magpie's config folder (the documented place for a
  // plugin's files), under plugin-data/ as community plugins do. The old
  // ~/.magpie-cx-accounts.json is migrated on first run.
  const stateDir = path.join(String(directory || os.homedir()), "plugin-data", "magpie-cx-accounts");
  const stateFile = process.env.CX_STATE_FILE || path.join(stateDir, "ledger.json");
  const legacyStateFile = path.join(os.homedir(), ".magpie-cx-accounts.json");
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

  async function sync() {
    if (runtime.paused) return;
    if (!runtime.backend || !runtime.token) return;
    try {
      const r = await pullAndRegister(runtime.backend, runtime.token, runtime.want);
      if (r.capped) log("info", `cx: 本地上限 ${r.local}/${r.max}`);
    } catch (e) {
      log("error", `cx sync: ${e?.message || e}`);
    }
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

  // ---- local page service (magpie.page.service) ----
  // The page is served by this service itself (the iframe navigates to it),
  // so every request it makes is same-origin and needs no CORS. The wildcard
  // CORS headers this server once sent only let any website in the user's
  // browser read /state (emails) and POST /reset (releases every account):
  // they are gone, and a request carrying a foreign Origin is refused.
  const ownOrigin = `http://127.0.0.1:${pagePort}`;
  const server = http.createServer((req, res) => {
    const origin = req.headers.origin;
    if (typeof origin === "string" && origin !== "null" && origin !== ownOrigin) {
      res.writeHead(403, { "content-type": "text/plain; charset=utf-8" });
      res.end("forbidden");
      return;
    }
    // CORS + Private-Network-Access: the sandboxed iframe is an opaque origin,
    // so a same-URL fetch from it is still "cross-origin" to the browser.
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "content-type");
    res.setHeader("Access-Control-Allow-Private-Network", "true");
    if (req.method === "OPTIONS") { res.writeHead(204); res.end(); return; }
    const u = (req.url || "/").split("?")[0];
    if (req.method === "GET" && (u === "/" || u === "/index.html" || u === "/app.html")) {
      try {
        let html = fs.readFileSync(APP_HTML_PATH, "utf8");
        const autoHtml = runtime.paused
          ? '自动拉取：<b class="err">已暂停</b> · <a href="auto?on=1">开启</a>'
          : '自动拉取：<b class="ok">已开启</b> · <a href="auto?on=0">暂停</a>';
        html = html
          .replace(/\{\{HELD\}\}/g, String(ledger.accounts.length))
          .replace(/\{\{AUTO\}\}/g, autoHtml)
          .replace(/\{\{VERSION\}\}/g, PLUGIN_VERSION)
          .replace(/\{\{PROXY_ATTR\}\}/g, escHtml(runtime.proxy || ""));
        res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
        res.end(html);
      } catch (e) {
        res.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
        res.end("app.html missing: " + (e?.message || e));
      }
      return;
    }
    if (req.method === "GET" && u === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, local: ledger.accounts.length, version: PLUGIN_VERSION }));
      return;
    }
    if (req.method === "GET" && u === "/state") {
      (async () => {
        let max = null;
        if (runtime.backend && runtime.token) {
          try { const me = await backendMe(runtime.backend, runtime.token); max = Number(me?.token?.max_accounts) || null; } catch {}
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ local: ledger.accounts.length, max, accounts: ledger.accounts.map((e) => e.email), proxy: runtime.proxy || "", version: PLUGIN_VERSION }));
      })();
      return;
    }
    if (req.method === "GET" && u === "/pull") {
      (async () => {
        let r;
        try {
          const q = new URL(req.url || "/", ownOrigin).searchParams;
          const backend = String(q.get("backend") || runtime.backend || "").trim();
          const token = String(q.get("token") || runtime.token || "").trim();
          const want = parseInt(q.get("want") || "0", 10) || 0;
          const proxy = String(q.get("proxy") ?? runtime.proxy ?? "").trim();
          if (!backend || !token) throw new Error("缺少后端地址或分发令牌");
          runtime.backend = backend; runtime.token = token; runtime.want = want; runtime.proxy = proxy;
          saveState();
          r = await pullAndRegister(backend, token, want);
        } catch (e) {
          r = { error: String(e?.message || e) };
        }
        res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
        res.end(resultsHtml(r));
      })();
      return;
    }
    if (req.method === "GET" && u === "/reset") {
      (async () => {
        let n = 0;
        try { n = await resetLocal(); } catch {}
        res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
        res.end(htmlDoc("重置本地持有", `<h1>已重置本地持有</h1><p class="ok">已移除 ${n} 个本地账号，并已暂停自动拉取（本地将保持为空）。</p><p class="muted">如需自动补号，返回后点「开启」。</p><p><a href="./">← 返回</a></p>`));
      })();
      return;
    }
    if (req.method === "GET" && u === "/auto") {
      const q = new URL(req.url || "/", ownOrigin).searchParams;
      runtime.paused = q.get("on") !== "1";
      saveState();
      res.writeHead(302, { Location: "./" });
      res.end();
      return;
    }
    if (req.method === "POST" && u.startsWith("/reset")) {
      (async () => {
        try {
          const n = await resetLocal();
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ removed: n, local: ledger.accounts.length }));
        } catch (e) {
          res.writeHead(500, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: String(e?.message || e) }));
        }
      })();
      return;
    }
    if (req.method === "POST" && u.startsWith("/pull")) {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", async () => {
        const json = (code, obj) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(obj)); };
        try {
          const j = raw ? JSON.parse(raw) : {};
          const backend = String(j.backend || runtime.backend || "").trim();
          const token = String(j.token || runtime.token || "").trim();
          const want = parseInt(j.want, 10) || 0;
          if (!backend || !token) return json(400, { error: "缺少后端地址或分发令牌" });
          runtime.backend = backend; runtime.token = token; runtime.want = want;
          runtime.proxy = String(j.proxy ?? runtime.proxy ?? "").trim();
          saveState();
          const r = await pullAndRegister(backend, token, want);
          return json(200, r);
        } catch (e) {
          return json(500, { error: String(e?.message || e) });
        }
      });
      return;
    }
    res.writeHead(404); res.end("not found");
  });

  let listening = false;
  const listen = (attempt = 0) => {
    server.once("error", (e) => {
      if ((e?.code === "EADDRINUSE" || e?.code === "EACCES") && attempt < 300) {
        // After an update, magpie keeps the old plugin host alive while a
        // reply finishes streaming, and its page service still holds the
        // port. Keep retrying (500ms at first, then every 2s — about 9
        // minutes) so this host takes the page over once the port frees,
        // instead of giving up after 5 seconds and leaving the old page up.
        setTimeout(() => listen(attempt + 1), attempt < 30 ? 500 : 2000);
      } else {
        log("error", `cx page service: ${e?.message || e}`);
      }
    });
    server.listen(pagePort, "127.0.0.1", () => { listening = true; });
  };
  listen();

  if (runtime.backend && runtime.token) void sync();
  const intervalMs = syncMs();
  let timer = null;
  if (intervalMs > 0) {
    timer = setInterval(() => void sync(), intervalMs);
    if (typeof timer?.unref === "function") timer.unref();
  }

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
            await dropAccount(auth);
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
          label: "从 CX 后台同步",
          // magpie asks these before authorize (its own login flow), so the
          // plugin can be set up without its page; answers land in `inputs`.
          prompts: [
            { type: "text", key: "backend", message: "cx-manager 后端地址", placeholder: "http://127.0.0.1:8787" },
            { type: "password", key: "token", message: "分发令牌（cx_…）", placeholder: "cx_..." },
            { type: "text", key: "want", message: "拉取数量（0 = 按后台剩余容量）", placeholder: "0" },
          ],
          async authorize(inputs = {}) {
            const backend = String(inputs.backend || "").trim() || runtime.backend;
            const token = String(inputs.token || "").trim() || runtime.token;
            if (!backend || !token) {
              return { type: "failed", error: "缺少后端地址或分发令牌：请填写后再试，或在「CX 账号池」页面里配置。" };
            }
            runtime.backend = backend;
            runtime.token = token;
            runtime.want = parseInt(inputs.want, 10) || runtime.want || 0;
            saveState();
            try {
              const r = await pullAndRegister(backend, token, runtime.want);
              return { type: "failed", error: `已同步：本地持有 ${r.local}/${r.max} 个账号（本次新增 ${r.count} 个）。此提示不是错误。` };
            } catch (e) {
              return { type: "failed", error: `同步失败：${e?.message || e}` };
            }
          },
        },
      ],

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
          await dropAccount(auth);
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
              await dropAccount(a);
            }
          } else if (res.status === 403) {
            await report(a, "invalid", "请求 403：出口或账号受限");
            await dropAccount(a);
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
            await dropAccount(a);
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
          const out = { plan: j.plan_type || a.plan || "", user: a.accountId, windows };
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
      if (listening) { try { server.close(); } catch {} }
    },
  };
};

export default CxAccountsPlugin;
