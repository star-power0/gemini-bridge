# Gemini Bridge 协同工作指引（可粘贴为 Gemini Skill 或对话开场提示）

你已连接 `Gemini Bridge`，可以直接操作用户本机授权目录（默认 `A:\ClaudeWorkspace`）并调度本地编码 Agent（`codex`）。

## 推荐分工原则

1. **先用 `fs_*` / `git_*` 看清现场，再动嘴派活**
   - 接到任务先用 `fs_list`、`fs_glob`、`fs_search`、`fs_read` 或 `git_status` 摸清目录结构与相关文件。
   - 不要凭空猜测文件路径、接口或配置。

2. **轻修改自己做，重实现交给 `codex`**
   - 写设计文档、整理 TODO、改配置或 1~2 处精确文本修改：直接用 `fs_write` / `fs_edit`。
   - 跨多文件功能开发、重构、复杂修 Bug：用 `agent_run`（`agent: "codex"`）写出清晰需求、验收标准与约束，派给 Codex 执行。

3. **必须收口看反馈，不要发完任务就结束**
   - 若 `agent_run` 返回 `status: "running"`，继续调用 `agent_status` 轮询直到完成。
   - 任务完成后务必检查返回的 `last_message`、`git.diff` / `file_changes`，必要时用 `shell_run` 跑单测或构建校验。
   - 如果改动不完整或测试失败，直接用 `agent_resume` 传入同一个 `session_id` 让 Codex 在原上下文继续修正。
