#!/usr/bin/env node
// cx-pull — standalone client for a cx-manager backend.
//
// Pulls accounts by distribution token and writes each one as a Codex CLI
// `auth.json` under <out>/<email>/auth.json, so you can run an agent with
// CODEX_HOME pointed at one of them (magpie reads Codex homes the same way).
// It also reports degraded / invalid accounts back, and lists what the token
// currently holds.
//
// Usage:
//   cx-pull --backend http://127.0.0.1:8787 --token cx_xxx --want 3 [--out ./cx-accounts]
//   cx-pull --list
//   cx-pull --report-invalid user@example.com --detail "401 / 降智"
//   cx-pull --report-degraded user@example.com
//
// Env: CX_BACKEND_URL, CX_TOKEN, CX_OUT (default ./cx-accounts)

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

function arg(name, def = undefined) {
  const i = process.argv.indexOf("--" + name);
  if (i >= 0) {
    const v = process.argv[i + 1];
    if (v === undefined || v.startsWith("--")) return "true";
    return v;
  }
  return def;
}
const has = (name) => process.argv.includes("--" + name);

const BACKEND = (arg("backend", process.env.CX_BACKEND_URL) || "").replace(/\/+$/, "");
const TOKEN = arg("token", process.env.CX_TOKEN) || "";
const OUT = arg("out", process.env.CX_OUT) || "./cx-accounts";

if (!BACKEND || !TOKEN) {
  console.error("缺少 --backend / --token（或环境变量 CX_BACKEND_URL / CX_TOKEN）");
  process.exit(1);
}

async function api(path, body, method = "POST") {
  const res = await fetch(BACKEND + path, {
    method,
    headers: { "content-type": "application/json", "x-cx-token": TOKEN },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  const data = text ? JSON.parse(text) : {};
  if (!res.ok) throw new Error(`${path} → ${res.status}: ${data.error || text}`);
  return data;
}

function safeName(email) {
  return String(email).replace(/[^a-zA-Z0-9@._-]/g, "-").slice(0, 64);
}

function codexAuthJson(a) {
  return {
    OPENAI_API_KEY: null,
    auth_mode: "chatgpt",
    tokens: {
      id_token: a.id_token || "",
      access_token: a.access_token || "",
      refresh_token: a.refresh_token || "",
      account_id: a.account_id || "",
    },
    last_refresh: new Date().toISOString(),
  };
}

async function main() {
  if (has("list")) {
    const r = await api("/api/plugin/accounts", undefined, "GET");
    console.log(`当前持有 ${r.count} 个账号：`);
    for (const a of r.accounts || []) console.log(`  - ${a.email}  plan=${a.plan_type || "?"}  5H=${a.quota_5h_used}%  7D=${a.quota_7d_used}%`);
    return;
  }

  const email = arg("report-invalid") || arg("report-degraded") || arg("report-active");
  if (email) {
    const action = has("report-invalid") ? "invalid" : has("report-degraded") ? "degraded" : "active";
    const r = await api("/api/plugin/report", { email, action, detail: arg("detail", "") });
    console.log(`已上报 ${email} → ${action}，后台状态：${r.account?.status}`);
    return;
  }

  const want = parseInt(arg("want", "0"), 10) || 0;
  const r = await api("/api/plugin/pull", { want });
  const accounts = r.accounts || [];
  console.log(`拉取到 ${accounts.length} 个账号。`);
  if (accounts.length) {
    mkdirSync(OUT, { recursive: true });
  }
  for (const a of accounts) {
    const dir = join(OUT, safeName(a.email));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "auth.json"), JSON.stringify(codexAuthJson(a), null, 2));
    console.log(`  ✓ ${a.email} → ${join(dir, "auth.json")}  (5H ${a.quota_5h_used}% / 7D ${a.quota_7d_used}%)`);
  }
  if (accounts.length) {
    console.log(`\n使用示例： CODEX_HOME=${join(OUT, safeName(accounts[0].email))} codex`);
  }
}

main().catch((e) => {
  console.error("错误:", e.message);
  process.exit(1);
});
