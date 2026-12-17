# magpie-cx-accounts

把 [cx-manager](../cx-manager) 后台的 Codex 账号拉进 [magpie](https://github.com/yetone/magpie) 自动轮换，并把「降智 / 失效」账号回报后台自动标记。

它是一个 magpie（OpenCode 风格）**provider 插件**，另带一个可独立运行的命令行拉取器 `cx-pull`。

## 能力

- **拉取账号**：按分发令牌（token）向后台拉号，自动注册成 magpie 的 `cx` provider 账号，magpie 负责在多个账号间轮换。
- **自动登录 / 免密**：账号的 access/refresh/id token 由后台下发，插件直接写入 magpie 账号存储，无需再手动登录。
- **不再重复分配**：后台按 `token` 记录「谁在用哪个号」，已分配的号不会再发给别的 token；插件按 `max_accounts` 上限持有。
- **自动标记与补号**：请求 401/403（仅提到模型的 401 除外）、刷新被拒、额度读取 401 时，自动向后台 `report` 该号「失效」；后台随即释放该号的分配额度，插件也把它从本地移除，下一次同步自动补一个可用账号，不会卡在死号上。
- **续期职责与凭据回传**：账号分发后，后台不再刷新它的 token（配额刷新也会跳过已分发账号），续期由本插件在 magpie 里完成（`auth.refresh`）；每次续期成功后，插件会把轮换出的新 access/refresh token 回传后台（`POST /api/plugin/credentials`），保证释放、再分发时凭据仍然有效。
- **额度回显**：把 5H / 7D 额度上报 magpie 的用量页（窗口名按跨度生成，与官方订阅一致），并回报积分余额与可用重置次数。
- **按官方 ChatGPT 订阅的方式签名**：模型清单带 `client_version`、请求带 `version` 与 `User-Agent: codex_cli_rs/<版本>`（后端据此解锁最新模型）、会话头取自 `prompt_cache_key`、续期按 codex-rs 的 JSON 格式（`refresh_reason`）提交。客户端版本取「插件配置 / 本机 Codex 的 `models_cache.json` / 内置下限」三者的最新值。

## 插件页面（GUI：填写信息拉取）

插件带有自己的页面（`package.json` 的 `magpie.page`）：

1. 在 magpie 装好并启用插件后，侧栏 **Plugins** 组会出现 **「CX 账号池」** 页；
2. 页面上填 **后端地址**（如 `http://127.0.0.1:8787`）、**分发令牌**（`cx_...`）、**拉取数量**（0 = 按后台剩余容量，不超过令牌上限）；
3. 点 **「拉取账号」**：页面通过插件内置的本地服务（`magpie.page.service`，默认端口 **39471**）调用后台 `/api/plugin/pull`，把账号直接注册进 magpie 账号池，并在页面列出 邮箱 / 套餐 / 5H·7D 额度。

页面运行在 magpie 的沙箱 iframe 里，不能直接访问外网（magpie 对插件页文件设了 `connect-src 'none'`），所以采用 magpie 官方推荐的「跳转到插件内置服务」方式：`page/index.html` 只负责把 iframe 导航到本插件的本地服务，真正的界面由该服务提供并按同源相对路径调用 `/pull`。令牌只留在 host 侧。

## 本地账号上限（max_accounts）

- 插件在 magpie 本地持有的账号数**不会超过**该令牌的 `max_accounts`：
  - 后台分配是**原子**的（即使并发拉取也不会超过上限）；
  - 插件用本地台账（magpie 配置目录下的 `plugin-data/magpie-cx-accounts/ledger.json`，可用 `CX_STATE_FILE` 覆盖；旧版 `~/.magpie-cx-accounts.json` 会自动迁移）记录已持有的账号，达到上限即停止，重复拉取也不会超。插件页面里保存的后端地址、分发令牌与拉取数量也记在这份台账里（权限 0600），重启后自动恢复；插件选项与环境变量优先。
- 每个账号以独立 key 存入 magpie（首个 `cx`，其余 `cx#<hash>`），所以上限 >1 时确实是多个账号在轮换。
- 想强制重置本地持有：删除该台账文件并重启 magpie（会重新按上限拉取）。

## 安装（作为 magpie 插件）

在 magpie 的 **Plugins → 安装** 填入仓库地址与 token：

```
github:9ikj/magpie-cx-accounts
```

（也可发布到 npm 后填包名。）安装后启用即可。

## 配置

插件按以下顺序读取配置（插件的 options 优先于环境变量）。插件的 options 就是 `plugins.json` 里它这一项的 `options`，用命令设置：

```bash
magpie plugin options magpie-cx-accounts '{"backend": "http://127.0.0.1:8787", "token": "cx_xxx", "want": 0, "syncMs": 60000, "proxy": ""}'
```

| 选项 / 环境变量 | 说明 |
| --- | --- |
| `backend` / `CX_BACKEND_URL` | cx-manager 地址，如 `http://127.0.0.1:8787` |
| `token` / `CX_TOKEN` | 在 cx-manager「分发令牌」页创建的令牌（`cx_...`） |
| `want` / `CX_WANT` | 每次同步拉取数量，0=按后台剩余容量（默认 0） |
| `syncMs` / `CX_SYNC_MS` | 后台同步间隔毫秒（默认 60000，0 关闭） |
| `proxy` / `CX_PROXY` | 访问 OpenAI（刷新 token / 对话 / 额度 / 模型目录）的默认代理，如 `http://127.0.0.1:7890`；账号自带 `proxy_url` 时优先用账号的。仅在 magpie 的 Bun 插件宿主下生效 |
| `clientVersion` / `CX_CLIENT_VERSION` | 对后端自称的 Codex 客户端版本（默认取本机 `~/.codex/models_cache.json` 与内置下限的较新者）；最新模型要靠它解锁，一般无需设置 |

也可以不预先配置：在 magpie 里对 `cx` 供应商点登录（「从 CX 后台同步」），magpie 会依次询问后端地址、分发令牌和拉取数量，然后自动同步。插件页面（「CX 账号池」）里填的信息保存在本地，与这里的配置等价。

> 降智账号请在 cx-manager 后台把它从「降智」改回「正常」，即可重新参与分发；插件本身只上报失效。

## 独立命令行拉取器 `cx-pull`

不需要 magpie 也能用，适合排查 / 手动取号：

```bash
# 拉取账号，写成每个号一个 Codex auth.json
CX_BACKEND_URL=http://127.0.0.1:8787 CX_TOKEN=cx_xxx \
  node bin/cx-pull.mjs --want 3 --out ./cx-accounts

# 查看当前持有
node bin/cx-pull.mjs --list

# 回报失效 / 降智
node bin/cx-pull.mjs --report-invalid user@example.com --detail "401"
node bin/cx-pull.mjs --report-degraded  user@example.com

# 用其中一个号直接跑 codex
CODEX_HOME=./cx-accounts/user@example.com codex
```

## 说明与边界

- v0.1。插件严格按 magpie 的 provider 插件契约（`config` / `auth.methods` / `auth.loader` / `auth.refresh` / `auth.usage` / `provider.models`）编写；不同 magpie 版本字段可能有差异，请以你的 magpie 版本的插件文档为准，必要时调整 `index.mjs`。
- **模型列表是真实的**：每个账号的模型列表由 Codex 后端自己的 `/models` 目录接口实时读取（与 Codex CLI 同源），含模型名、上下文窗口、推理档位（reasoning variants）、输入模态、服务档位等；读取失败时才回退到内置占位模型，并在 magpie 里注明原因。
- **更新插件后页面不刷新？** magpie 更新插件会重启插件宿主，但仍在流式返回的旧宿主会先活一会儿，页面服务端口（39471）短暂由旧宿主持有；新宿主会自动重试接管（最长约 9 分钟）。页面页脚显示当前服务版本：更新后应显示新版本号；若显示「旧版服务（请重启 magpie）」或旧版本号，重启 magpie 即可。
- 独立拉取器 `cx-pull` 与后台 API 已端到端验证；插件 hook 部分建议在你的 magpie 上实测确认。
