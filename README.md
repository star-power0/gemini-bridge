# gemini-bridge

Windows 原生 **MCP Streamable HTTP + OAuth 2.0** 桥接网关：让云端 **Gemini 网页端（`gemini.google.com`）** 能够直接读写本机项目、运行校验命令，并指挥本机编码 Agent（如 **Codex**）干活与回收反馈。

> 无需把本地项目推上 GitHub；本地 `codex exec` 直接读取 `~/.codex/config.toml`（无缝复用 `cc-switch` 三方中转站配置）。

---

## 架构概览

```text
Gemini Web App (gemini.google.com)
   │  HTTPS Streamable HTTP (POST /mcp) + OAuth 2.0 / PKCE
   ▼
Cloudflare Tunnel (your-tunnel) -> https://gemini-bridge.your-domain.com
   │  HTTP -> 127.0.0.1:8788 (仅监听本机回环)
   ▼
gemini-bridge (Node.js 零外部依赖)
   ├─ fs_* 工具       : 直接读写/搜索/编辑本机白名单工作区（带备份与回收站）
   ├─ git_* / shell_* : 查状态/Diff、跑测试与构建校验（短等 + 后台 job 轮询）
   └─ agent_* 编排器  : 派活给本地 Agent（当前内置 codex，可扩展其他 Agent）
```

---

## 全部 20 个 MCP 工具清单

### 1. 工作区与文件工具（10 个，供 Gemini 自己查代码、写文档与小改）

| 工具 | 作用 | 说明 |
|---|---|---|
| `fs_list` | 列目录 | 支持 `depth`（1~3 层），自动跳过 `.git`/`node_modules` 等 |
| `fs_read` | 读文件 | 支持 `start_line` / `limit` 分页并带行号返回 |
| `fs_stat` | 查元信息 | 判断文件/目录是否存在、大小与修改时间 |
| `fs_glob` | 按文件名查找 | 支持 `**/*.ts`、`src/*.py` 等 glob 模式 |
| `fs_search` | 搜文件内容 | 支持字面量或正则（`regex: true`）+ 文件名过滤 |
| `fs_write` | 写/新建文件 | 覆盖前自动备份到 `.gemini-bridge/backups/`，并返回 line diff |
| `fs_edit` | 精确字符串替换 | `old_string → new_string`，默认要求唯一匹配（可设 `replace_all: true`），自动备份 |
| `fs_mkdir` | 建目录 | 递归创建目录 |
| `fs_move` | 移动/重命名 | 支持文件或目录，默认防覆盖（`overwrite: true` 可覆盖） |
| `fs_delete` | 安全删除 | 软删除移入 `.gemini-bridge/trash/`，可手工恢复 |

### 2. Git 与终端校验工具（5 个，供 Gemini 查改幅与跑验证）

| 工具 | 作用 | 说明 |
|---|---|---|
| `git_status` | 查仓库状态 | 返回当前分支、改动/未跟踪文件列表及 `--stat` 摘要 |
| `git_diff` | 查具体 Diff | 支持 `staged`（暂存区）、`stat_only`、指定单文件路径 |
| `shell_run` | 执行命令 | 通过 PowerShell 运行命令；默认同步等 15 秒，超时自动转后台返回 `job_id` |
| `shell_status` | 查后台命令 | 按 `job_id` 拉取运行状态、退出码和日志尾部 |
| `shell_stop` | 终止命令 | Windows 下用 `taskkill /PID /T /F` 杀掉整个进程树 |

### 3. 多 Agent 编排工具（5 个，供 Gemini 指挥 Codex 等干重活并收反馈）

| 工具 | 作用 | 说明 |
|---|---|---|
| `agent_list` | 查看可用 Agent | 列出已接入 Agent、可选模型目录（`cc-switch-model-catalog.json`）与支持的推理档位 |
| `agent_run` | 派发任务 | 调起本地 `codex exec --json`，支持指定 `model` 与 `reasoning_effort`（`low`~`ultra`）；超时转后台 `task_id` |
| `agent_status` | 查看任务反馈 | 返回状态、所用模型/档位、`session_id`、思考/命令/文件事件详情、`summary` 统计与 `git diff` |
| `agent_resume` | 同上下文续跑 | 传 `session_id` 调 `codex exec resume`，支持切换 `model` 或 `reasoning_effort` 继续返工 |
| `agent_stop` | 停止 Agent 任务 | 终止运行中的 Agent 子进程树 |

本机 `config.json` 的 `agents.codex.defaultSandbox` 设为 `danger-full-access`。生效模式按显式 `sandbox`、配置默认值、`workspace-write` 的顺序选择；`agent_resume` 未指定 `sandbox` 时，优先沿用同一 Agent、工作区和会话的最近任务模式，无任务记录时使用配置默认值。

生效模式为 `danger-full-access` 时，`codex exec` 和 `codex exec resume` 均传入 `--dangerously-bypass-approvals-and-sandbox`，跳过 Codex 的审批与沙盒限制。新任务的 `read-only` / `workspace-write` 仍使用 `-s <mode>`；普通模式续跑保留原有参数形式，不额外传入 `-s`。

### 工具权限标注

全部 20 个工具都带 MCP `title` 与 `annotations`，`tools/list` 原样返回。Gemini 网页端按 `annotations` 区分只读操作与写入操作：

| 分类 | 工具 | 标注 |
|---|---|---|
| 只读 | `fs_list`、`fs_read`、`fs_stat`、`fs_glob`、`fs_search`、`git_status`、`git_diff`、`shell_status`、`agent_list`、`agent_status` | `readOnlyHint: true`、`destructiveHint: false` |
| 写入（不破坏） | `fs_mkdir` | `readOnlyHint: false`、`destructiveHint: false` |
| 写入（破坏性） | `fs_write`、`fs_edit`、`fs_move`、`fs_delete`、`shell_stop`、`agent_stop` | `destructiveHint: true` |
| 写入且可访问外部 | `shell_run`、`agent_run`、`agent_resume` | `destructiveHint: true`、`openWorldHint: true` |

> Gemini 网页端对写操作始终要求人工确认；只读工具标注后可免于确认，但 Gemini 仍可能因会话或上下文要求确认。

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
| 本机接口限制 | 面板页面、任务接口与 SSE 仅接受本机直连请求，经反向代理的请求返回 `403` |

---

## 本机面板接口

以下接口只在本机直连 `127.0.0.1:8788` 时可用，供侧边栏面板使用。

| 方法与路径 | 作用 |
|---|---|
| `GET /api/tasks`、`GET /api/tasks/:id` | 查询任务列表或单个任务 |
| `GET /api/agents` | 查询已接入的 Agent 与配置摘要 |
| `GET /api/models` | 查询可选模型目录与推理档位 |
| `POST /api/tasks` | 新建任务：`workspace`、`prompt`，可选 `agent`、`sandbox`、`model`、`reasoning_effort`、`wait_ms` |
| `POST /api/tasks/:id/resume` | 续跑指定任务：`prompt`，可选 `sandbox`、`model`、`reasoning_effort`、`wait_ms`；工作区与 Agent 沿用原任务 |
| `POST /api/tasks/:id/stop` | 停止指定任务 |
| `GET /api/stream` | SSE 实时流：`snapshot`、`task.created`、`task.updated`、`task.item` |

实时流中的 `task.item` 事件用 `item.kind` 区分类型。工具调用有四种：`tool.started`、`tool.progress`、`tool.completed`、`tool.failed`，字段包括 `tool`、`args`（脱敏后的参数摘要）、`status`、`duration_ms`，`callId` 相同的事件属于同一次调用。`shell_run` 运行中的输出通过 `tool.progress` 增量推送，新增内容在 `chunk` 字段。

---

## 目录结构

```text
gemini-bridge/
├─ server.mjs              HTTP 服务入口（/health、OAuth 端点、/mcp）
├─ lib/
│  ├─ config.mjs           配置热加载、路径安全校验、备份与 diff 工具
│  ├─ oauth.mjs            OAuth 2.0 / PKCE / RFC 9728 元数据与授权确认页
│  ├─ mcp.mjs              MCP Streamable HTTP (JSON-RPC 2.0) 分发器
│  ├─ tools-fs.mjs         fs_* 文件与工作区工具
│  ├─ tools-shell.mjs      git_* 与 shell_* 工具
│  └─ agents.mjs           可扩展 Agent 适配器注册表（当前含 codex）
├─ test/
│  └─ bridge.test.mjs      单元测试（node:test）
├─ public/
│  └─ index.html           仅限本机访问的 Codex 实时监控前端（SSE + 浅/深色切换 + 底部输入区）
├─ chrome-extension/       Chrome Side Panel 扩展（可在 Gemini 右侧打开监控面板）
├─ config.example.json     配置模板（不含密钥）
├─ start-gemini-bridge.cmd 后台启动脚本
├─ stop-gemini-bridge.cmd  停止脚本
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
   - 已注册无窗口计划任务 `gemini-bridge`（登录自启，常驻内存约 50~60 MB）与 `gemini-bridge-watchdog`（每 5 分钟检查一次 `/health`，挂掉自动拉起，平时零内存常驻）。
   - 手动启动 / 清除暂停：`start-gemini-bridge.cmd`
   - 手动停止并暂停保活：`stop-gemini-bridge.cmd`（会写入 `.gemini-bridge/PAUSED`）
   - 查看接入凭据：`show-credentials.cmd`
   - 健康检查：`Invoke-RestMethod http://127.0.0.1:8788/health`
3. **Chrome 右侧边栏（与 Gemini 网页端同屏联动）**：
   - 打开 Chrome 的 `chrome://extensions/` → 开启右上角「开发者模式」→ 点击「加载已解压的扩展程序」→ 选择本项目目录下的 `chrome-extension` 文件夹。
   - 用普通 Chrome 标签页打开 `https://gemini.google.com`，点击右上角扩展图标（或按 `Alt+Shift+B`）即可在右侧展开 Codex 实时执行面板（仅直连本机 `127.0.0.1:8788`，不经过公网隧道）。
   - 面板按对话展示 Codex 的回复、思考过程与命令输出，并在每轮底部列出改动文件，可逐个查看 Git Diff 与 token 用量。
   - Gemini 直接调用文件或命令工具时，面板显示对应的工具卡片（工具名、参数、状态、耗时）。
   - 底部输入区可以直接向 Codex 发任务：选择模型与推理强度后发送；也可以在当前对话上续跑并切换模型，或停止正在运行的任务。从面板发起的任务标记为「面板指令」。
   - 实时连接断开时，面板顶部会出现横幅，点击「立即重连」恢复。
4. **扩展其他 Agent**：
   - 在 `lib/agents.mjs` 的 `ADAPTERS` 对象中新增适配器（实现 `inspect` 与 `buildCommand`），即可通过同一套 `agent_*` 工具调度 `claude`、`opencode` 等其他本地 CLI Agent。
