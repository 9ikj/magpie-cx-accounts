// CX 账号池 · 插件页：填写后端地址与分发令牌，点「拉取账号」把账号拉进 magpie。
// 运行在 magpie 的沙箱 iframe 里，通过 magpie.service（插件 host 内的本地服务）访问后端。
(async () => {
  const $ = (s) => document.querySelector(s);
  let fallbackPort = 38471;

  await magpie.ready;

  const form = $("#form");
  const backendEl = $("#backend");
  const tokenEl = $("#token");
  const wantEl = $("#want");
  const btn = $("#pull");
  const statusEl = $("#status");
  const resultEl = $("#result");

  // Prefill from this plugin's saved options.
  try {
    const opts = (await magpie.options.get()) || {};
    if (opts.backend) backendEl.value = opts.backend;
    if (opts.token) tokenEl.value = opts.token;
    if (opts.want != null) wantEl.value = opts.want;
    if (opts.port) fallbackPort = Number(opts.port) || fallbackPort;
  } catch {}

  const base = () => {
    const s = magpie.service;
    return (s && s !== "" ? s : "http://127.0.0.1:" + fallbackPort).replace(/\/$/, "");
  };

  function bar(used) {
    const u = Math.max(0, Math.min(100, Number(used) || 0));
    const color = u >= 90 ? "#ef4444" : u >= 60 ? "#f59e0b" : "#22c55e";
    return `<span class="bar"><span class="track"><span class="fill" style="width:${u}%;background:${color}"></span></span><span>${u.toFixed(0)}%</span></span>`;
  }

  function render(rows) {
    if (!rows.length) {
      resultEl.innerHTML = '<p class="empty">没有拉到新账号（可能已达令牌上限或账号都在使用中）。</p>';
      return;
    }
    const body = rows
      .map(
        (a) => `<tr>
          <td class="email">${escapeHtml(a.email)}</td>
          <td>${a.plan ? `<span class="pill">${escapeHtml(a.plan)}</span>` : "—"}</td>
          <td>${bar(a.quota_5h)}</td>
          <td>${bar(a.quota_7d)}</td>
        </tr>`,
      )
      .join("");
    resultEl.innerHTML = `<table>
      <thead><tr><th>邮箱</th><th>套餐</th><th>5H 额度</th><th>7D 额度</th></tr></thead>
      <tbody>${body}</tbody></table>`;
  }

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const backend = backendEl.value.trim();
    const token = tokenEl.value.trim();
    const want = parseInt(wantEl.value, 10) || 0;
    if (!backend || !token) {
      setStatus("请填写后端地址和分发令牌", "err");
      return;
    }
    btn.disabled = true;
    setStatus("拉取中…", "");
    resultEl.innerHTML = "";
    try {
      magpie.busy && magpie.busy(true);
      try {
        await magpie.options.set({ backend, token, want });
      } catch {}
      const res = await fetch(base() + "/pull", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ backend, token, want }),
      });
      const j = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(j.error || "HTTP " + res.status);
      if (j.capped && (j.count || 0) === 0) {
        setStatus(`已达本地上限：${j.local ?? "?"} / ${j.max ?? "?"}，无法继续拉取`, "err");
      } else {
        setStatus(`已拉取 ${j.count} 个账号（本地 ${j.local}/${j.max}）`, "ok");
      }
      render(j.accounts || []);
    } catch (err) {
      setStatus("拉取失败：" + (err?.message || err), "err");
    } finally {
      btn.disabled = false;
      magpie.busy && magpie.busy(false);
    }
  });

  function setStatus(text, kind) {
    statusEl.textContent = text;
    statusEl.className = "status" + (kind ? " " + kind : "");
  }
  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }
})();
