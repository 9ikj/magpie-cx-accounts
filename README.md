# magpie-cx-accounts

把 [cx-manager](../cx-manager) 后台的 Codex 账号拉进 [magpie](https://github.com/yetone/magpie) 自动轮换，并把「降智 / 失效」账号回报后台自动标记。

它是一个 magpie（OpenCode 风格）**provider 插件**，另带一个可独立运行的命令行拉取器 `cx-pull`。

## 能力

- **拉取账号**：按分发令牌（token）向后台拉号，自动注册成 magpie 的 `cx` provider 账号，magpie 负责在多个账号间轮换。
- **自动登录 / 免密**：账号的 access/refresh/id token 由后台下发，插件直接写入 magpie 账号存储，无需再手动登录。
- **不再重复分配**：后台按 `token` 记录「谁在用哪个号」，已分配的号不会再发给别的 token；插件按 `max_accounts` 上限持有。
- **自动标记**：请求 401/403、刷新被拒、额度读取 401 时，自动向后台 `report` 该号「失效」；后台随即停止分发。
- **额度回显**：把 5H / 7D 额度上报 magpie 的用量页。

## 插件页面（GUI：填写信息拉取）

插件带有自己的页面（`package.json` 的 `magpie.page`）：

1. 在 magpie 装好并启用插件后，侧栏 **Plugins** 组会出现 **「CX 账号池」** 页；
2. 页面上填 **后端地址**（如 `http://127.0.0.1:8787`）、**分发令牌**（`cx_...`）、**拉取数量**（0 = 按后台剩余容量，不超过令牌上限）；
3. 点 **「拉取账号」**：页面通过插件内置的本地服务（`magpie.page.service`，默认端口 **39471**）调用后台 `/api/plugin/pull`，把账号直接注册进 magpie 账号池，并在页面列出 邮箱 / 套餐 / 5H·7D 额度。

页面运行在 magpie 的沙箱 iframe 里，不能直接访问外网（magpie 对插件页文件设了 `connect-src 'none'`），所以采用 magpie 官方推荐的「跳转到插件内置服务」方式：`page/index.html` 只负责把 iframe 导航到本插件的本地服务，真正的界面由该服务提供并按同源相对路径调用 `/pull`。令牌只留在 host 侧。

## 本地账号上限（max_accounts）

- 插件在 magpie 本地持有的账号数**不会超过**该令牌的 `max_accounts`：
  - 后台分配是**原子**的（即使并发拉取也不会超过上限）；
  - 插件用本地台账（`~/.magpie-cx-accounts.json`，可用 `CX_STATE_FILE` 覆盖）记录已持有的账号，达到上限即停止，重复拉取也不会超。
- 每个账号以独立 key 存入 magpie（首个 `cx`，其余 `cx#<hash>`），所以上限 >1 时确实是多个账号在轮换。
- 想强制重置本地持有：删除该台账文件并重启 magpie（会重新按上限拉取）。

## 安装（作为 magpie 插件）

在 magpie 的 **Plugins → 安装** 填入仓库地址与 token：

```
github:9ikj/magpie-cx-accounts
```

（也可发布到 npm 后填包名。）安装后启用即可。

## 配置

插件读取以下环境变量（或 magpie 的 provider 选项 `cx.backend` / `cx.token`）：

| 变量 | 说明 |
| --- | --- |
| `CX_BACKEND_URL` | cx-manager 地址，如 `http://127.0.0.1:8787` |
| `CX_TOKEN` | 在 cx-manager「分发令牌」页创建的令牌（`cx_...`） |
| `CX_WANT` | 每次同步拉取数量，0=按后台剩余容量（默认 0） |
| `CX_SYNC_MS` | 后台同步间隔毫秒（默认 60000，0 关闭） |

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

- v0.1。插件严格按 magpie 的 provider 插件契约（`config` / `auth.methods` / `auth.loader` / `auth.refresh` / `auth.usage`）编写；不同 magpie 版本字段可能有差异，请以你的 magpie 版本的插件文档为准，必要时调整 `index.mjs`。
- 独立拉取器 `cx-pull` 与后台 API 已端到端验证；插件 hook 部分建议在你的 magpie 上实测确认。
