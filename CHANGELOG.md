# Changelog

All notable changes to `gemini-bridge` will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/zh-CN/1.0.0/).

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
