---
name: implementation-planner
description: 当方案已获得用户确认，需要拆解多步骤/多文件实施计划或构造高质量 agent_run / agent_resume 指令派发给 Codex 执行时启用。
---

# 实施计划与 Codex 派活规范

## 目标
把已确认的设计翻译成边界清晰、一步一验的工程计划，确保 Codex 一次改对，减少返工和上下文浪费。

## 计划必备要素
动手派活前，基于 `fs_read` 确认过的真实路径与符号，整理出精简计划并向用户简明对齐：
- **Goal**：一句话明确本轮要达成什么。
- **Scope**：做什么、明确不做什么（不做无关重构）。
- **Files**：精确到文件完整/相对路径。
- **Steps & Verification**：按小步骤列出改动点及对应的实测命令（如 `npm test`、构建、接口验证）。
- **Risks / Rollback**：若涉及配置、数据或服务重启，说明边界与回退方式。

## 给 Codex 撰写高命中指令（`agent_run` / `agent_resume`）
- 严禁出现 `TBD`、`适当处理`、`看着改` 等模糊词。
- 指令固定包含 4 块：
  1. **目标（Goal）**：要解决的核心问题或新增能力。
  2. **目标文件与现有上下文（Target Files）**：指出相关文件、关键函数与复用现有模式的约束。
  3. **硬性约束（Constraints）**：平台限制（如 Windows 原生）、禁止事项（如不要自行 `git commit` / 不要重启无关进程）。
  4. **验收命令（Verification）**：要求 Codex 跑完哪条测试或校验命令再汇报。
- **会话连续性规则**：同一任务上下文的返工、补测、追改，优先调用 `agent_resume(session_id=...)` 接续同一会话（右侧侧边栏会自动续接在同一条对话流下）；只有开启全新独立子任务时才新调 `agent_run`。
- 若用户指定了模型或推理档位，通过 `agent_list` 核对后传入 `model` / `reasoning_effort`。
