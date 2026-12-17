// magpie-cx-accounts — an OpenCode / magpie provider plugin, with its own page.
//
// Provider side: pulls Codex accounts from a cx-manager backend (by
// distribution token), registers each as a saved account for the `cx`
// provider so magpie rotates between them, proxies requests to the ChatGPT
// Codex backend with the selected account's token, reports each account's
// 5h / 7d allowance, and reports degraded / invalid accounts back.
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
// Configuration (env or magpie provider options), for the background sync:
//   CX_BACKEND_URL, CX_TOKEN, CX_WANT, CX_SYNC_MS (default 60000)
//   CX_STATE_FILE  ledger path (default ~/.magpie-cx-accounts.json)

import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
const CODEX_BASE = "https://chatgpt.com/backend-api/codex";
const USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";
const PAGE_SERVICE_PORT = 39471; // overridable via the plugin option "port"

const PAGE_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "page");
const APP_HTML_PATH = path.join(PAGE_DIR, "app.html");

const MODELS = {
  "gpt-6.3-astra": { name: "GPT-6.3 Astra", limit: { context: 400000, output: 128000 } },
  "gpt-5.6-sol": { name: "GPT-5.6 Sol", limit: { context: 272000, output: 128000 } },
  "codex-auto-review": { name: "Codex Auto Review", limit: { context: 128000, output: 32000 } },
};

function cfgOpt(magpie, key, envKey, dflt) {
  try {
    const v = magpie?.option?.("cx", key);
    if (typeof v === "string" && v) return v;
  } catch {}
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

export const CxAccountsPlugin = async ({ client, magpie }, pluginOptions = {}) => {
  const pagePort = Number(pluginOptions?.port) || PAGE_SERVICE_PORT;
  const stateFile = process.env.CX_STATE_FILE || path.join(os.homedir(), ".magpie-cx-accounts.json");

  const runtime = {
    backend: cfgOpt(magpie, "backend", "CX_BACKEND_URL", ""),
    token: cfgOpt(magpie, "token", "CX_TOKEN", ""),
    want: parseInt(cfgOpt(magpie, "want", "CX_WANT", "0"), 10) || 0,
    proxy: cfgOpt(magpie, "proxy", "CX_PROXY", ""),
  };
  const syncMs = () => {
    const n = parseInt(cfgOpt(magpie, "syncMs", "CX_SYNC_MS", "60000"), 10);
    return Number.isFinite(n) ? n : 60000;
  };

  function log(level, msg) {
    try { magpie?.log?.(level, msg); } catch {}
  }

  // ---- persisted ledger of accounts this plugin keeps in magpie ----
  let ledger = { accounts: [] };
  try {
    const j = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    if (j && Array.isArray(j.accounts)) ledger.accounts = j.accounts.filter((e) => e && e.key && e.email);
    if (j && typeof j.proxy === "string" && !runtime.proxy) runtime.proxy = j.proxy;
  } catch {}
  function saveState() {
    try {
      const tmp = stateFile + ".tmp";
      fs.writeFileSync(tmp, JSON.stringify({ accounts: ledger.accounts, proxy: runtime.proxy || "" }, null, 0));
      fs.renameSync(tmp, stateFile);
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

  // Register accounts, never letting the ledger grow past `max`.
  async function register(accounts, max) {
    const registered = [];
    for (const a of accounts) {
      const email = String(a.email || "").toLowerCase();
      if (!email) continue;
      let entry = ledger.accounts.find((e) => e.email === email);
      if (!entry) {
        if (ledger.accounts.length >= max) break; // hard ceiling
        entry = { key: keyForEmail(email, ledger.accounts.length === 0), email };
        ledger.accounts.push(entry);
      }
      const expires = Date.parse(a.expires_at) || Date.now() + 3600 * 1000;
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
      registered.push({ email, key: entry.key });
    }
    saveState();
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

  // Remove every account this plugin registered (from magpie + release on the
  // backend) and clear the ledger. Lets the operator reset a stale/over-limit
  // local count in one click.
  async function resetLocal() {
    let removed = 0;
    for (const e of ledger.accounts.slice()) {
      try { if (client?.auth?.remove) await client.auth.remove({ path: { id: e.key } }); } catch {}
      await backendRelease(e.email);
      removed++;
    }
    ledger.accounts = [];
    saveState();
    return removed;
  }

  // ---- local page service (magpie.page.service) ----
  const server = http.createServer((req, res) => {
    res.setHeader("access-control-allow-origin", "*");
    res.setHeader("access-control-allow-headers", "content-type");
    res.setHeader("access-control-allow-methods", "GET,POST,OPTIONS");
    if (req.method === "OPTIONS") { res.writeHead(204); res.end(); return; }
    const u = (req.url || "/").split("?")[0];
    if (req.method === "GET" && (u === "/" || u === "/index.html" || u === "/app.html")) {
      try {
        const html = fs.readFileSync(APP_HTML_PATH, "utf8");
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
      res.end(JSON.stringify({ ok: true, local: ledger.accounts.length }));
      return;
    }
    if (req.method === "GET" && u === "/state") {
      (async () => {
        let max = null;
        if (runtime.backend && runtime.token) {
          try { const me = await backendMe(runtime.backend, runtime.token); max = Number(me?.token?.max_accounts) || null; } catch {}
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ local: ledger.accounts.length, max, accounts: ledger.accounts.map((e) => e.email), proxy: runtime.proxy || "" }));
      })();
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
      if ((e?.code === "EADDRINUSE" || e?.code === "EACCES") && attempt < 20) {
        setTimeout(() => listen(attempt + 1), 250);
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
      cfg.provider.cx = {
        name: "CX 账号池",
        npm: "@ai-sdk/openai",
        api: CODEX_BASE,
        website: runtime.backend || undefined,
        models: MODELS,
      };
    },

    auth: {
      provider: "cx",
      methods: [
        {
          type: "oauth",
          label: "从 CX 后台同步",
          authorize: async () => {
            await sync();
            return { type: "failed", error: "已从 CX 后台同步账号，可在「CX 账号池」页查看（此提示不是错误）。" };
          },
        },
      ],

      async refresh(auth) {
        if (!auth?.refresh) throw new Error("cx account has no refresh token");
        const res = await fetchVia("https://auth.openai.com/oauth/token", {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
          body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: auth.refresh, client_id: CLIENT_ID }),
        }, auth.proxy || runtime.proxy);
        if (res.status === 400 || res.status === 401) {
          await report(auth, "invalid", "refresh 被拒绝，需要重新登录");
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
        return { access: tok.access_token, refresh: tok.refresh_token || auth.refresh, expires: Date.now() + 3600 * 1000, id_token: tok.id_token || auth.id_token, account_id: accountId, plan };
      },

      loader: async (getAuth) => ({
        baseURL: CODEX_BASE,
        async fetch(url, init) {
          const a = await getAuth();
          const headers = new Headers(init?.headers || {});
          headers.set("authorization", "Bearer " + a.access);
          if (a.account_id) headers.set("chatgpt-account-id", a.account_id);
          headers.set("originator", "codex_cli_rs");
          const res = await fetchVia(url, { ...init, headers }, a.proxy || runtime.proxy);
          if (res.status === 401) await report(a, "invalid", "请求 401：令牌失效");
          else if (res.status === 403) await report(a, "invalid", "请求 403：出口或账号受限");
          return res;
        },
      }),

      async usage(getAuth) {
        const a = await getAuth();
        try {
          const res = await fetchVia(USAGE_URL, {
            headers: { authorization: "Bearer " + a.access, "chatgpt-account-id": a.account_id || "", accept: "application/json" },
          }, a.proxy || runtime.proxy);
          if (res.status === 401) { await report(a, "invalid", "usage 401：令牌失效"); return { plan: a.plan || "", signIn: "expired" }; }
          if (!res.ok) return { plan: a.plan || "", error: `usage HTTP ${res.status}` };
          const j = await res.json();
          const rl = j.rate_limit || {};
          const windows = [];
          const push = (w, name) => {
            if (!w) return;
            windows.push({ name, used: typeof w.used_percent === "number" ? w.used_percent : undefined, resetsAt: w.reset_at ? (w.reset_at < 1e11 ? w.reset_at * 1000 : w.reset_at) : undefined, span: w.limit_window_seconds || undefined });
          };
          push(rl.primary_window, "5H");
          push(rl.secondary_window, "7D");
          return { plan: j.plan_type || a.plan || "", user: a.accountId, windows };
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
