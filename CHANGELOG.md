# Changelog

All notable changes to `gemini-bridge` will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/zh-CN/1.0.0/).

## [Unreleased]

### Added
- MCP 工具标注：20 个工具全部补齐 `title` 与 `annotations`，`tools/list` 透传。10 个只读工具（`fs_list` / `fs_read` / `fs_stat` / `fs_glob` / `fs_search` / `git_status` / `git_diff` / `shell_status` / `agent_list` / `agent_status`）标记 `readOnlyHint: true`，写工具按真实能力标注，供 Gemini 网页端区分只读与写入操作。
- 工具调用事件：所有 MCP 工具调用统一经 SSE `task.item` 推送 `tool.started` / `tool.progress` / `tool.completed` / `tool.failed`（含工具名、脱敏参数摘要、状态、耗时）；`shell_run` 运行中输出按 500ms 节流增量推送。
- 面板任务接口（仅限本机直连）：
  - `GET /api/models` 返回模型目录与推理强度档位，默认模型调整为 `gpt-6.1-sol`。
  - `POST /api/tasks` 新建任务，`POST /api/tasks/:id/resume` 续跑指定任务（可切换模型与推理强度），`POST /api/tasks/:id/stop` 停止任务。
  - `POST /api/settings` 持久化面板选择的默认模型与推理强度；`POST /api/workspace-check`、`GET /api/workspace-default`、`GET /api/workspace-children` 提供目录校验（中文报错）、可用默认目录回退与逐层子目录浏览。
  - 经面板发起的任务带 `source: "panel"` 标记，任务摘要附加 `promptHead` 与 `origin`。
- 服务端公开图标与 MCP 图标元数据（`server.mjs` / `lib/mcp.mjs` / `lib/oauth.mjs`）：暴露 `/favicon.ico`（内嵌 16/48px PNG 的标准 ICO）、`/favicon.png`、`/icon.png`、`/icon-128.png`、`/icon-48.png`、`/icon-16.png` 与 `/apple-touch-icon.png`（允许公网隧道访问并带 CORS 与缓存头），并在公网根路径 `/` 提供仅含图标声明的极简公开页（`/ui` 与 `/api/*` 仍严格 `403`）；MCP `initialize` `serverInfo` 中附加 `title`、`websiteUrl` 与 `icons`（含公开 URL 与 Data URI）。
- Chrome 扩展图标修补（`chrome-extension/gemini-icon.js`、`manifest.json`）：针对 Gemini 网页端 `@` 菜单（`<img src="">` 裂图）与关联应用卡片（默认拼图图标），在 `https://gemini.google.com/*` 本地替换为扩展内置的极简黑白品牌图标。
- 侧边栏底部输入区：支持新建任务、续跑当前对话、自定义模型与推理强度下拉菜单、目录浏览与手动校验、停止任务。

### Changed
- 侧边栏界面重构与瘦身（`public/index.html`）：
  - 会话列表统一按最新消息或事件的活跃时间倒序排列，收到新活动的会话实时上浮。执行引擎以蓝色 `Codex · 模型` 和紫色 `Gemini 直连` 区分，发起方作为次要角标，状态标签单行横排。
  - 底部输入区压缩为紧凑工具栏与单卡结构（模式切换与目录胶囊同行，模型与推理胶囊内嵌于输入卡底部），Gemini 直连会话下自动隐藏模型与推理选择并禁用续跑；顶部元信息栏去掉重复的全路径大块框，保留紧凑可点击目录胶囊。
  - 固定顶栏 + 独立滚动对话区 + 底部输入区布局；主题首帧不再闪烁；断线显示横幅并可手动重连；内容未变化不重绘并保持滚动位置；新增「回到底部」按钮、代码块复制按钮、表格横向滚动、窄屏适配与键盘焦点样式；SSE 解析容错并防止旧事件覆盖新状态。
- `gemini-direct` 直接操作改为按同一工作目录持续归并（不再按 5 分钟窗口切分），换目录才新建条目；`SERVER_INSTRUCTIONS` 补充同事务续跑规则。
- Gemini 直接调用的工具在对话流中以工具卡片展示，参数摘要改为可读的「键: 值」格式。
- 面板发起的任务显示为「面板指令」，Gemini 发起的仍显示为「Gemini 指令」。

### Fixed
- 统一 `package.json` 版本号至 `0.2.0`，并使 `lib/mcp.mjs` 的 `SERVER_INFO.version` 直接读取 `package.json` 单一来源。
- `danger-full-access` 在 `codex exec` 与 `codex exec resume` 中统一透传 `--dangerously-bypass-approvals-and-sandbox`，新任务不再使用 `-s danger-full-access`。
- `agent_resume` 支持显式 `sandbox`，省略时沿用同一 Agent、工作区和会话的最近任务模式，无记录时回退至配置默认值；补充三种模式、显式覆盖、配置回退及续跑继承的回归测试。

### Added
- `agent_status` 新增 `wait_ms` 长轮询等待参数（默认 `45000ms`、上限 `45000ms`）：任务仍在运行时服务端先等待至完成或超时再返回，减少 Gemini 网页端空转轮询与中途反问（含单元测试覆盖）。
- 新增仅限本机访问的 `POST /api/open-in-explorer` 接口与 `resolveRevealTarget` 校验逻辑（`lib/config.mjs` / `server.mjs`），支持在校验 `allowedRoots` 后通过系统资源管理器精确高亮选中本地文件（文件已删时自动回退至所在目录）。
- 新增 5 个适配 `Gemini Bridge` 工具链的核心工程技能包（`gemini-skills/`），并全部录入 Gemini 网页端「技能」库：
  - `engineering-brainstorming`（需求探索、只读摸底、多方案权衡）
  - `implementation-planner`（实施计划拆解与高质量 Codex 派活/续跑规范）
  - `systematic-debugging`（四阶段根因调试与证据取证）
  - `code-review-and-verify`（Diff 审查 + 新鲜实测验证 + TDD 回归保护）
  - `frontend-ui-director`（设计基线、反 AI 模板味、浅/深双主题与大屏规范）
- 新增 Gemini 直接操作实时同步（`gemini-direct`）：Gemini 网页端直接调用 `fs_write` / `fs_edit` / `fs_move` / `fs_delete` 与 `shell_run` 时，自动按工作区 2 分钟短时窗聚合并推送至侧边栏 UI，生成标准 unified `diff --git` 供逐文件红绿 Diff 展开查看与资源管理器定位，同时在 `agent_list`/`agent_status` 默认回退中保持与 Codex 任务隔离。

### Changed
- 本机 `config.json` 的 `agents.codex.defaultSandbox` 调整为 `danger-full-access`，其余配置保持原样。
- 重构侧边栏监控界面（`public/index.html`）为 Agent 对话流布局：按 `session_id` 聚合多轮对话，支持完整 Markdown 渲染（标题、加粗、行内/块级代码、多级缩进列表、表格、可点击链接），默认折叠思考过程与终端命令为单行紧凑胶囊，并将改动文件列表与红绿 Git Diff 统一收纳到每轮底部折叠栏，同时压缩顶部状态栏。
- 全面升级侧边栏 UI 交互与视觉体验（`public/index.html`）：
  - 用自定义气泡搜索弹窗替换原生 `<select>` 会话选择器（自动清理 Markdown 噪点标题并展示状态/模型/轮数/相对时间）。
  - 底部「本轮改动文件」按 `diff --git` 逐文件独立拆分，支持每行状态徽章、增删行数统计、单独展开/收起单文件 Diff、悬停操作按钮。
  - 正文中的本地文件链接与文件路径胶囊化，支持左键快捷菜单与右键「在资源管理器中打开」「复制路径」「复制路径:行号」，网页外链统一新标签页打开（带 `↗` 标记）。
  - 默认正文字号微调为 `15px` 并提供顶部 `A-` / `A+` 实时可调字号开关（持久化至 `localStorage`）。
  - 优化 Git Diff、代码块与命令输出区的浅/深双主题配色：浅色模式改用清爽浅灰底（`#fafbfd` / `#f3f6fa`）配高对比红绿 Diff 左侧标线，深色模式改用带层次感的深蓝灰表面（`#141d2e` / `#162033`），并修正 Diff 换行空隙问题。
- 优化 `lib/mcp.mjs` `SERVER_INSTRUCTIONS` 与 `CONNECTOR-BRIEF.md`：明确 Gemini 自行处理与派发 Codex 的分工边界、要求持续等待至任务完成再自动整理交付（不中途停下反问），并设定清晰自然的中文汇报语态（不照抄日志、不幼稚、不用排比）。

## [0.2.0] - 2026-11-28

### Added
- 任务记录持久化落盘到 `.gemini-bridge/tasks/<task_id>.json`（重启服务后依然可查），`agent_list` 同时返回最近 5 条 `recentTasks`。
- `agent_status` 优化为「默认浓缩精华 + 按需深挖」：默认返回 `commands_summary`（全命令及失败输出尾部）、`key_steps`（最近 15 条关键步）、`last_message`（放宽至 4000 字符）与 `diffStat`；用户追问细节时可传 `include_details=true` / `include_diff=true` 调取完整思考与终端输出。
- 新增仅限本机访问的实时监控看板（`http://127.0.0.1:8788/ui`）与 SSE 实时推送（`/api/stream`、`/api/tasks`、`/api/agents`），公网隧道访问返回 `403`。
- 实时看板完整还原 Codex 执行细节：思考过程（`reasoning`）、阶段播报与最终答复、终端命令与输出、文件变更列表、红绿 Git Diff 与 Token 统计，支持浅/深色切换与窄侧边栏自适应。
- 新增 Chrome 原生侧边栏扩展（`chrome-extension/`，Manifest V3 `sidePanel`），可在打开 `gemini.google.com` 时在浏览器右侧直接展开 Codex 监控面板（默认快捷键 `Alt+Shift+B`）。

### Changed
- **双通道分离设计（省 Gemini 额度）**：MCP 返回给 Gemini 的 `agent_run` / `agent_status` 改为紧凑高密度摘要（`last_message`、`summary`、`highlights` 最近 10 条、`git.diffStat`，默认不倾倒全量 `git.diff`），完整细节全部流向本机侧边栏 UI；同时强化 `mcp.mjs` `instructions` 要求 Gemini 下发结构化清晰指令。

## [0.1.2] - 2026-11-28

### Added
- `agent_list` 新增读取 `~/.codex/cc-switch-model-catalog.json`，返回可选模型清单与支持的 `reasoning_effort` 档位。
- `agent_run` 与 `agent_resume` 新增 `reasoning_effort` 参数（`low` / `medium` / `high` / `xhigh` / `max` / `ultra`，通过 `-c model_reasoning_effort=...` 下发），并回显实际使用的模型与档位。
- 细化 `agent_status` 过程反馈：新增思考摘要（`[thinking]`）、命令输出尾部片段、涉及文件列表 `summary` 统计，并将事件缓存提升至最近 50 条。

## [0.1.1] - 2026-11-28

### Added
- 新增 MCP `initialize.instructions` 与工作流导向工具描述，无需用户手动指定工具名即可引导模型自动执行「先读后聊 → 派给 Codex → 验收汇报」流程。
- 新增 Windows 开机自启与 5 分钟轻量保活机制：`watchdog.ps1` + `%LOCALAPPDATA%\gemini-bridge\{launch-server.vbs,run-watchdog.vbs}` + 计划任务 `gemini-bridge` 与 `gemini-bridge-watchdog`。
- 更新 `start-gemini-bridge.cmd` / `stop-gemini-bridge.cmd` 支持 `.gemini-bridge/PAUSED` 暂停标记与计划任务启停联动。
- 更新 `CONNECTOR-BRIEF.md` 为「先通读对齐 → 确认后派 Codex → 验收与汇报」三段式协作流程。

## [0.1.0] - 2026-11-28

### Added
- 初始化 Windows 原生零依赖 MCP Streamable HTTP 网关（`server.mjs` + `lib/`）。
- 实现标准 OAuth 2.0 + PKCE + RFC 9728 Protected Resource Metadata 鉴权（`lib/oauth.mjs`），支持授权页一次性口令确认与 Token 持久化。
- 实现工作区安全校验（`allowedRoots` 白名单、敏感文件黑名单、网关自保护、覆盖前自动备份、软删除回收站及 `audit.jsonl` 审计日志）。
- 提供 20 个 MCP 工具：
  - 10 个工作区直操工具：`fs_list`、`fs_read`、`fs_stat`、`fs_glob`、`fs_search`、`fs_write`、`fs_edit`、`fs_mkdir`、`fs_move`、`fs_delete`。
  - 5 个 Git 与命令校验工具：`git_status`、`git_diff`、`shell_run`、`shell_status`、`shell_stop`。
  - 5 个可扩展多 Agent 编排工具：`agent_list`、`agent_run`、`agent_status`、`agent_resume`、`agent_stop`（内置 `codex` 适配器，自动定位 Microsoft Store 版 `OpenAI.Codex` 内置 `codex.exe` 并复用 `~/.codex/config.toml` 的 `cc-switch` 中转配置）。
- 新增单元测试套件 `test/bridge.test.mjs` 与启停/凭据脚本（`start-gemini-bridge.cmd`、`stop-gemini-bridge.cmd`、`show-credentials.cmd`）。
- 接入 Cloudflare Tunnel 与公网 HTTPS 域名并完成 Gemini 网页端关联与真机工具调用验证。
