// magpie-cx-accounts — an OpenCode / magpie provider plugin.
//
// It pulls Codex accounts from a cx-manager backend (by distribution token),
// registers each as a saved account for the `cx` provider so magpie rotates
// between them, proxies requests to the ChatGPT Codex backend with the
// selected account's token, reports each account's 5h / 7d allowance, and
// reports degraded / invalid accounts back to cx-manager — which then stops
// distributing them and keeps them (degraded ones can be set back to normal
// in the dashboard).
//
// Configuration (environment variables, or magpie provider options):
//   CX_BACKEND_URL  e.g. http://127.0.0.1:8787      (required)
//   CX_TOKEN        the distribution token secret   (required)
//   CX_WANT         how many accounts to pull each sync (default: backend cap)
//   CX_SYNC_MS      background sync interval ms (default 60000; 0 disables)

const CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
const CODEX_BASE = "https://chatgpt.com/backend-api/codex";
const USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";

const MODELS = {
  "gpt-6.3-astra": { name: "GPT-6.3 Astra", limit: { context: 400000, output: 128000 } },
  "gpt-5.6-sol": { name: "GPT-5.6 Sol", limit: { context: 272000, output: 128000 } },
  "codex-auto-review": { name: "Codex Auto Review", limit: { context: 128000, output: 32000 } },
};

function cfgOption(magpie, key, envKey, dflt) {
  try {
    const v = magpie?.option?.("cx", key);
    if (typeof v === "string" && v) return v;
  } catch {
    /* ignore */
  }
  const e = process.env[envKey];
  return e !== undefined && e !== "" ? e : dflt;
}

export const CxAccountsPlugin = async ({ client, magpie }) => {
  const backend = () => cfgOption(magpie, "backend", "CX_BACKEND_URL", "");
  const token = () => cfgOption(magpie, "token", "CX_TOKEN", "");
  const want = () => parseInt(cfgOption(magpie, "want", "CX_WANT", "0"), 10) || 0;
  const syncMs = () => {
    const v = cfgOption(magpie, "syncMs", "CX_SYNC_MS", "60000");
    const n = parseInt(v, 10);
    return Number.isFinite(n) ? n : 60000;
  };

  async function api(path, body, method = "POST") {
    const base = backend().replace(/\/+$/, "");
    if (!base) throw new Error("cx-manager backend URL not configured (CX_BACKEND_URL)");
    const res = await fetch(base + path, {
      method,
      headers: { "content-type": "application/json", "x-cx-token": token() },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let data = {};
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      data = { raw: text };
    }
    if (!res.ok) throw new Error(`cx-manager ${path} → ${res.status}: ${data.error || text}`);
    return data;
  }

  // Pull new accounts from the backend and register them as magpie accounts.
  async function sync() {
    try {
      const { accounts } = await api("/api/plugin/pull", { want: want() });
      for (const a of accounts || []) {
        const expires = Date.parse(a.expires_at) || Date.now() + 3600 * 1000;
        await client.auth.set({
          path: { id: "cx" },
          body: {
            type: "oauth",
            access: a.access_token,
            refresh: a.refresh_token,
            expires,
            accountId: a.email, // magpie's account identity for this provider
            id_token: a.id_token,
            // fields our hooks read back through getAuth():
            cx_id: a.id,
            account_id: a.account_id,
            plan: a.plan_type,
            proxy: a.proxy_url || "",
          },
        });
      }
    } catch (e) {
      // Never let a sync failure take down magpie.
      try {
        magpie?.log?.("error", `cx sync: ${e?.message || e}`);
      } catch {
        /* ignore */
      }
    }
  }

  async function report(a, action, detail) {
    try {
      await api("/api/plugin/report", {
        account_id: a?.cx_id || 0,
        email: a?.accountId || "",
        action,
        detail: detail || "",
      });
    } catch {
      /* best effort */
    }
  }

  // Kick off an initial sync and a background sync loop.
  void sync();
  const intervalMs = syncMs();
  let timer = null;
  if (intervalMs > 0) {
    timer = setInterval(() => void sync(), intervalMs);
    if (typeof timer?.unref === "function") timer.unref();
  }

  return {
    // Declare the provider and its models.
    config: async (cfg) => {
      cfg.provider = cfg.provider ?? {};
      cfg.provider.cx = {
        name: "CX 账号池",
        npm: "@ai-sdk/openai",
        api: CODEX_BASE,
        website: backend() || undefined,
        models: MODELS,
      };
    },

    auth: {
      provider: "cx",
      // A manual entry lets magpie list the provider before any account syncs.
      methods: [
        {
          type: "oauth",
          label: "从 CX 后台同步",
          authorize: async () => {
            await sync();
            return {
              type: "failed",
              error: "已从 CX 后台同步账号，请稍候在账号列表查看（此提示不是错误）。",
            };
          },
        },
      ],

      // Renew an account's access token directly with OpenAI, and report a
      // refused renewal to the backend as invalid.
      async refresh(auth) {
        if (!auth?.refresh) throw new Error("cx account has no refresh token");
        const res = await fetch("https://auth.openai.com/oauth/token", {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
          body: new URLSearchParams({
            grant_type: "refresh_token",
            refresh_token: auth.refresh,
            client_id: CLIENT_ID,
          }),
        });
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
        } catch {
          /* ignore */
        }
        return {
          access: tok.access_token,
          refresh: tok.refresh_token || auth.refresh,
          expires: Date.now() + 3600 * 1000,
          id_token: tok.id_token || auth.id_token,
          account_id: accountId,
          plan,
        };
      },

      // Route requests to the ChatGPT Codex backend with the selected account.
      loader: async (getAuth) => ({
        baseURL: CODEX_BASE,
        async fetch(url, init) {
          const a = await getAuth();
          const headers = new Headers(init?.headers || {});
          headers.set("authorization", "Bearer " + a.access);
          if (a.account_id) headers.set("chatgpt-account-id", a.account_id);
          headers.set("originator", "codex_cli_rs");
          const res = await fetch(url, { ...init, headers });
          if (res.status === 401) await report(a, "invalid", "请求 401：令牌失效");
          else if (res.status === 403) await report(a, "invalid", "请求 403：出口或账号受限");
          return res;
        },
      }),

      // Report the 5h / 7d allowance to magpie's Usage page.
      async usage(getAuth) {
        const a = await getAuth();
        try {
          const res = await fetch(USAGE_URL, {
            headers: {
              authorization: "Bearer " + a.access,
              "chatgpt-account-id": a.account_id || "",
              accept: "application/json",
            },
          });
          if (res.status === 401) {
            await report(a, "invalid", "usage 401：令牌失效");
            return { plan: a.plan || "", signIn: "expired" };
          }
          if (!res.ok) return { plan: a.plan || "", error: `usage HTTP ${res.status}` };
          const j = await res.json();
          const rl = j.rate_limit || {};
          const windows = [];
          const push = (w, name) => {
            if (!w) return;
            windows.push({
              name,
              used: typeof w.used_percent === "number" ? w.used_percent : undefined,
              resetsAt: w.reset_at ? (w.reset_at < 1e11 ? w.reset_at * 1000 : w.reset_at) : undefined,
              span: w.limit_window_seconds || undefined,
            });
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
    },
  };
};

export default CxAccountsPlugin;
