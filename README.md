# magpie-cx-accounts

把 [cx-manager](../cx-manager) 后台的 Codex 账号拉进 [magpie](https://github.com/yetone/magpie) 自动轮换，并把「降智 / 失效」账号回报后台自动标记。

这是一个 magpie（OpenCode 风格）**provider 插件**，使用 **magpie 自己的登录界面** 完成配置与拉取——**没有独立页面**，也不启动任何本地 HTTP 页面服务。

## 能力

- **插件内登录，登录即拉取**：在 magpie 里点「登录并拉取」，填后端地址 + 分发令牌即可。插件会**恢复该令牌在后台已绑定的账号**、并**按上限补满**，注册成 magpie 的 `cx` 供应商账号，magpie 负责多账号轮换。
- **多账号**：一个供应商可有多个账号（首个 `cx`，其余 `cx#hash`），再次登录不会重复注册。
- **自动续期**：access 过期时用 refresh_token 自动刷新；被拒则标记失效并回报后台，自动补新号。
- **失效 / 降智回报**：401/403、续期被拒、额度读取 401 时，自动向后台 `report`；后台随即停止分发该号。
- **默认代理**：可选，账号自带代理优先；没有则用这里填的（需 Bun，支持 http/https 代理）。
- **独立命令行拉取器 `cx-pull`**：不经 magpie 也能拉号/上报。

## 使用（原生登录流程）

1. 安装并启用插件：`magpie plugin add github:9ikj/magpie-cx-accounts`（或应用里填该仓库地址）。
2. 在 **Providers → CX 账号池** 点 **「登录并拉取」**：
   - **后端地址**：如 `http://127.0.0.1:8787` 或 `https://cxm.example.com`
   - **分发令牌**：后台「分发令牌」里创建的 `cx_...`
   - **默认代理**（可选）：如 `http://127.0.0.1:7890`
   - **拉取数量**：`0` = 按后台剩余容量（不超过令牌上限）
3. 点登录：插件返回成功（首个账号），并把该令牌绑定/补满的其余账号一并注册进 magpie。之后 magpie 里出现这些账号（最多 `max_accounts` 个）。
4. 想再补号，再点一次「登录并拉取」即可（同邮箱会去重替换，不重复）。账号卡片上也有 **「从后台同步」** 操作。

> 上限由后台令牌的 `max_accounts` 控制；在后台改上限**不会**影响已绑定的账号。

## 独立命令行拉取器 `cx-pull`

```bash
# 拉取账号，写成每个号一个 Codex auth.json
CX_BACKEND_URL=http://127.0.0.1:8787 CX_TOKEN=cx_xxx \
  node bin/cx-pull.mjs --want 3 --out ./cx-accounts

# 查看当前持有 / 回报失效或降智
node bin/cx-pull.mjs --list
node bin/cx-pull.mjs --report-invalid user@example.com --detail "401"
node bin/cx-pull.mjs --report-degraded user@example.com
```

## 配置（可选，登录之外）

后台自动同步用环境变量或插件选项：`CX_BACKEND_URL`、`CX_TOKEN`、`CX_WANT`、`CX_SYNC_MS`（默认 60000）、`CX_PROXY`、`CX_STATE_FILE`。

## 说明与边界

- v0.4.0。**已移除独立页面**，改为 magpie 原生登录流程。
- 插件按 magpie 的 provider 插件契约（`config` / `auth.methods` / `loader` / `refresh` / `usage` / `action`）编写；不同 magpie 版本字段可能有差异，以你版本的插件文档为准。
- 账号 token 由后台下发（自动装配），**不会**在插件里重新跑邮箱密码登录。
- 独立拉取器与后台 API 已验证；插件 hook 建议在你的 magpie 上实测确认。
