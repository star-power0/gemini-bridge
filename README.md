# gemini-bridge

Windows 原生 **MCP Streamable HTTP + OAuth 2.0** 桥接网关与本地 **Codex 实时侧边栏控制台**：让云端 **Gemini 网页端（`gemini.google.com`）** 安全读写本机工作区、运行验证命令，并调度本机编码 Agent（如 **Codex**）干活与实时回收结果；同时在 Chrome 右侧边栏提供近乎本地 IDE 的对话流监控与直发任务体验。

> 无需把本地项目推上 GitHub；本地 `codex exec` 直接读取 `~/.codex/config.toml`（无缝复用 `cc-switch` 三方中转站配置与模型目录）。

---

## 核心特性

- **双端联动（Gemini 派发 + 面板直发）**：既支持在 `gemini.google.com` 对话中通过 MCP 调度本机工具与 Codex，也支持直接在 Chrome 侧边栏底部输入指令新建任务或续跑会话。
- **Chrome Side Panel 实时对话流**：
  - 按 `session_id` 聚合多轮对话，支持完整 Markdown 渲染、代码块一键复制、折叠思考过程与命令输出、逐文件红绿 Git Diff，以及文件路径胶囊（左键菜单 / 右键在 Windows 资源管理器中定位高亮）。
  - 会话列表统一按最新消息或事件的活跃时间倒序排列。执行引擎以**蓝色 `Codex · 模型`**和**紫色 `Gemini 直连`**区分，发起方（`🧭 Gemini` / `⌨️ 面板`）以次要角标展示。
  - 实时工具调用卡片：所有 MCP 工具调用经 SSE 推送 `tool.started` / `tool.progress` / `tool.completed` / `tool.failed`（含可读参数摘要、状态、退出码与耗时），`shell_run` 运行输出实时增量流式展示。
- **Gemini 直接操作实时同步（`gemini-direct`）**：Gemini 网页端直接调用 `fs_*` 改写或 `shell_run` 时，自动按工作区持续归并展示为独立记录（含统一 Diff），与 Codex 会话隔离；在面板中自动以只读模式呈现。
- **目录浏览器与持久化默认配置**：面板内置允许目录的逐层子目录浏览、最近有效目录记忆与中文路径校验；在面板切换默认模型（默认 `gpt-6.1-sol`）与推理强度后实时落盘，对后续未显式指定模型的任务生效。
- **MCP 规范图标与公开路由**：同时提供 `/favicon.ico`、PNG 图标路由及 MCP `initialize` `serverInfo.icons`（SEP-973），适配 Gemini 网页端自定义连接器展示。

---

## 架构概览

```text
Gemini Web App (gemini.google.com)
   │  HTTPS Streamable HTTP (POST /mcp) + OAuth 2.0 / PKCE
   ▼
Cloudflare Tunnel -> https://your-domain.example
   │  HTTP -> 127.0.0.1:8788 (仅监听本机回环)
   ▼
gemini-bridge (Node.js 零外部依赖)
   ├─ MCP 网关 (/mcp, /oauth/*, /favicon.ico, /icon-*.png)
   ├─ fs_* 工具        : 读写/搜索/编辑本机白名单工作区（带备份与回收站）
   ├─ git_* / shell_*  : 查状态/Diff、跑测试与构建校验（同步短等 + 后台 job）
   ├─ agent_* 编排器   : 调度本地 Agent（内置 codex，可扩展其他 CLI Agent）
   └─ 本机侧边栏面板  : /ui + /api/* + SSE /api/stream（仅限本机直连）
```

---

## 全部 20 个 MCP 工具清单

### 1. 工作区与文件工具（10 个）

| 工具 | 作用 | 说明 |
|---|---|---|
| `fs_list` | 列目录 | 支持 `depth`（1~3 层），自动跳过 `.git`、`node_modules` 等 |
| `fs_read` | 读文件 | 支持 `start_line` / `limit` 分页并带行号返回 |
| `fs_stat` | 查元信息 | 判断文件/目录是否存在、大小与修改时间 |
| `fs_glob` | 按文件名查找 | 支持 `**/*.ts`、`src/*.py` 等 glob 模式 |
| `fs_search` | 搜文件内容 | 支持字面量或正则（`regex: true`）+ 文件名过滤 |
| `fs_write` | 写/新建文件 | 覆盖前自动备份到 `.gemini-bridge/backups/`，并返回 line diff |
| `fs_edit` | 精确字符串替换 | `old_string → new_string`，默认要求唯一匹配（可设 `replace_all: true`），自动备份 |
| `fs_mkdir` | 建目录 | 递归创建目录 |
| `fs_move` | 移动/重命名 | 支持文件或目录，默认防覆盖（`overwrite: true` 可覆盖） |
| `fs_delete` | 安全删除 | 软删除移入 `.gemini-bridge/trash/`，可手工恢复 |

### 2. Git 与终端校验工具（5 个）

| 工具 | 作用 | 说明 |
|---|---|---|
| `git_status` | 查仓库状态 | 返回当前分支、改动/未跟踪文件列表及 `--stat` 摘要 |
| `git_diff` | 查具体 Diff | 支持 `staged`（暂存区）、`stat_only`、指定单文件路径 |
| `shell_run` | 执行命令 | 通过 PowerShell 运行命令；默认同步等 15 秒，超时自动转后台返回 `job_id` |
| `shell_status` | 查后台命令 | 按 `job_id` 拉取运行状态、退出码和日志尾部 |
| `shell_stop` | 终止命令 | Windows 下用 `taskkill /PID /T /F` 杀掉整个进程树 |

### 3. 多 Agent 编排工具（5 个）

| 工具 | 作用 | 说明 |
|---|---|---|
| `agent_list` | 查看可用 Agent | 列出已接入 Agent、可选模型目录（`cc-switch-model-catalog.json`）、推理档位、`allowedRoots` 与最近任务 |
| `agent_run` | 派发任务 | 调起本地 `codex exec --json`，支持 `model` 与 `reasoning_effort`（未传时依次采用面板默认与 `gpt-6.1-sol`）；超时转后台 `task_id` |
| `agent_status` | 查看任务反馈 | 支持 `wait_ms` 长轮询（默认 45s、上限 45s）；返回状态、`session_id`、精简摘要与 `git.diffStat`，按需传 `include_details` / `include_diff` |
| `agent_resume` | 同上下文续跑 | 传 `session_id` 调 `codex exec resume` 继续同一事务，支持切换 `model` 或 `reasoning_effort` |
| `agent_stop` | 停止 Agent 任务 | 终止运行中的 Agent 子进程树 |

#### Sandbox 继承与默认模型策略

- 本机 `config.json` 的 `agents.codex.defaultSandbox` 可设 `danger-full-access` / `workspace-write` / `read-only`。
- 生效模式按 **显式 `sandbox` → 配置默认值 → `workspace-write`** 的顺序选择；`agent_resume` 未指定 `sandbox` 时，优先沿用同一 Agent、工作区和会话的最近任务模式。
- 生效模式为 `danger-full-access` 时，`codex exec` 与 `codex exec resume` 均传入 `--dangerously-bypass-approvals-and-sandbox`；新任务使用 `read-only` / `workspace-write` 时传入 `-s <mode>`。
- 默认模型为 `gpt-6.1-sol`，在侧边栏面板切换模型或推理强度后会持久化到 `.gemini-bridge/ui-defaults.json`，对后续未显式指定模型/档位的 `agent_run` 调用生效。

### 工具权限标注

全部 20 个工具均包含 MCP `title` 与 `annotations`，`tools/list` 原样透传供 Gemini 网页端区分只读与写入操作：

| 分类 | 工具 | 标注 |
|---|---|---|
| 只读 | `fs_list`、`fs_read`、`fs_stat`、`fs_glob`、`fs_search`、`git_status`、`git_diff`、`shell_status`、`agent_list`、`agent_status` | `readOnlyHint: true`、`destructiveHint: false` |
| 写入（不破坏） | `fs_mkdir` | `readOnlyHint: false`、`destructiveHint: false` |
| 写入（破坏性） | `fs_write`、`fs_edit`、`fs_move`、`fs_delete`、`shell_stop`、`agent_stop` | `destructiveHint: true` |
| 写入且可访问外部 | `shell_run`、`agent_run`、`agent_resume` | `destructiveHint: true`、`openWorldHint: true` |

---

## 安全设计

| 机制 | 说明 |
|---|---|
| 仅绑定本机 | 服务监听 `127.0.0.1:8788`，公网只通过 Cloudflare Tunnel 暴露 |
| OAuth 2.0 + PKCE | 授权页面需输入 `.gemini-bridge/auth-state.json` 中的 `approveSecret`；Token 持久化保存 |
| 目录白名单 | `config.json` 中的 `allowedRoots` 之外一律 `403`（含符号链接穿透防护） |
| 敏感文件黑名单 | 自动拦截 `.env`、`*.pem`/`*.key`、`.ssh`、`.git`、`credentials.json` 等 |
| 网关自保护 | 拒绝通过 API 读取或修改 `config.json` 及 `.gemini-bridge/` 凭据、备份与日志 |
| 审计日志 | 每次读、写、命令执行、Agent 派发与 OAuth 行为均记录到 `.gemini-bridge/audit.jsonl` |
| 本机接口限制 | 面板页面、任务接口、目录浏览与 SSE 仅接受本机直连请求，经反向代理的请求返回 `403` |

---

## 本机面板与公开图标接口

### 1. 本机面板接口（仅限 `127.0.0.1` / `localhost` 直连）

| 方法与路径 | 作用 |
|---|---|
| `GET /`、`GET /ui` | 侧边栏实时监控与输入面板页面 |
| `GET /api/tasks`、`GET /api/tasks/:id` | 查询任务列表（含 `promptHead` 与 `origin`）或单个任务详情 |
| `GET /api/agents` | 查询已接入 Agent、配置摘要与 `allowedRoots` |
| `GET /api/models` | 查询模型目录、推理档位与当前默认设置 |
| `POST /api/settings` | 更新并持久化面板默认 `model` 与 `reasoning_effort` |
| `GET /api/workspace-default` | 返回仍然存在的最近任务目录（无可用时回退至首个 `allowedRoots`） |
| `POST /api/workspace-check` | 校验目录是否存在、为文件夹且在 `allowedRoots` 内（返回中文提示） |
| `GET /api/workspace-children?path=...` | 列出指定目录下的直接子文件夹（供面板目录菜单逐层浏览） |
| `POST /api/tasks` | 面板新建任务（自动标记 `source: "panel"`） |
| `POST /api/tasks/:id/resume` | 面板续跑指定 Codex 任务（自动标记 `source: "panel"`） |
| `POST /api/tasks/:id/stop` | 停止指定运行中任务 |
| `POST /api/open-in-explorer` | 在系统文件管理器中打开或高亮选中本地文件/目录 |
| `GET /api/stream` | SSE 实时流：`snapshot`、`task.created`、`task.updated`、`task.item` |

### 2. 公开图标路由（可经隧道访问）

- 提供 `/favicon.ico`（内嵌 `16×16` / `48×48` PNG 的标准 `.ico`）、`/favicon.png`、`/icon.png`、`/icon-128.png`、`/icon-48.png`、`/icon-16.png` 与 `/apple-touch-icon.png`，附带 CORS 与长期缓存头。
- MCP `initialize` 响应 `serverInfo` 同时返回 `title`、`websiteUrl` 与 `icons`（含公开 HTTPS URL 与内联 PNG Data URI）。

---

## 目录结构

```text
gemini-bridge/
├─ server.mjs              HTTP 服务入口（/health、图标路由、OAuth、/mcp、本机 /ui 与 /api/*）
├─ lib/
│  ├─ config.mjs           配置热加载、路径安全校验、资源管理器定位、备份与 diff 工具
│  ├─ oauth.mjs            OAuth 2.0 / PKCE / RFC 9728 元数据与授权确认页
│  ├─ mcp.mjs              MCP Streamable HTTP (JSON-RPC 2.0) 分发器与工具事件推送
│  ├─ tools-fs.mjs         fs_* 文件与工作区工具
│  ├─ tools-shell.mjs      git_* 与 shell_* 工具
│  └─ agents.mjs           可扩展 Agent 适配器注册表（内置 codex）与任务持久化
├─ test/
│  └─ bridge.test.mjs      单元测试（node:test）
├─ public/
│  └─ index.html           仅限本机访问的 Codex 实时监控与指令面板
├─ chrome-extension/       Chrome Side Panel 扩展（含 Manifest V3 配置与图标资源）
├─ gemini-skills/          配套喂给 Gemini 网页端「技能」库的工程规范包（5 套）
├─ config.example.json     配置模板（不含密钥）
├─ start-gemini-bridge.cmd 后台启动脚本
├─ stop-gemini-bridge.cmd  停止脚本（写入 PAUSED 暂停保活）
├─ show-credentials.cmd    查看本机 OAuth Client ID / Secret / Passcode
├─ CONNECTOR-BRIEF.md      推荐喂给 Gemini 的协同工作指引
└─ CHANGELOG.md            变更记录
```

---

## 日常使用与管理

1. **运行测试**：
   ```powershell
   npm test
   ```
2. **启停与开机自启（Windows 计划任务）**：
   - 可配合 Windows 计划任务 `gemini-bridge`（登录自启）与 `gemini-bridge-watchdog`（定期检查 `/health` 自动拉起）。
   - 手动启动 / 清除暂停：`start-gemini-bridge.cmd`
   - 手动停止并暂停保活：`stop-gemini-bridge.cmd`（会写入 `.gemini-bridge/PAUSED`）
   - 查看接入凭据：`show-credentials.cmd`
   - 健康检查：`Invoke-RestMethod http://127.0.0.1:8788/health`
3. **Chrome 右侧边栏（与 Gemini 网页端同屏联动）**：
   - 打开 `chrome://extensions/` → 开启右上角「开发者模式」→ 点击「加载已解压的扩展程序」→ 选择本项目目录下的 `chrome-extension` 文件夹。
   - 在 `https://gemini.google.com` 点击右上角扩展图标（或按 `Alt+Shift+B`）即可展开右侧边栏（仅直连本机 `127.0.0.1:8788`，不走公网隧道）。
   - 扩展同时会在本地 `https://gemini.google.com/*` 页面自动把 `@Gemini Bridge` 菜单的空图裂图和关联应用卡片的默认拼图图标替换为内置品牌图标。
   - 底部紧凑输入卡支持切换 `＋ 新任务 / 续跑`、逐层浏览或手动修改工作目录、切换模型与推理强度并发送或停止任务；选中 `Gemini 直连` 记录时底部自动切换为只读新建模式。
4. **配套 Gemini 工程技能（`gemini-skills/`）**：
   - 包含 `engineering-brainstorming`、`implementation-planner`、`systematic-debugging`、`code-review-and-verify`、`frontend-ui-director` 5 个子目录，可直接导入 Gemini 网页端「技能」库配合使用。
5. **扩展其他 Agent**：
   - 在 `lib/agents.mjs` 的 `ADAPTERS` 对象中新增适配器（实现 `inspect` 与 `buildCommand`），即可通过同一套 `agent_*` 工具调度其他本地 CLI Agent。
