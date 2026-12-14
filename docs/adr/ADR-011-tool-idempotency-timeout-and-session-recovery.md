# ADR-011: 工具幂等回执、30s/120s 超时错配修复与统一会话执行恢复边界

- **状态**：已确认（Gate 0 实施 ADR）
- **日期**：2026-12-14
- **关联阶段**：Gate 1 / Gate 3 / Gate 4

## 背景与问题

Gate 0 源码审计定位了 5 个在服务拆分后会被显著放大的可靠性缺陷：

1. **工具超时与生图超时错配**：`AgentExecutorService`（`src/agents/agent-executor.service.ts:31`）默认 `TOOL_TIMEOUT_MS = 30_000`，仅 `delegate_task` 覆写了 `timeoutMs = 600_000`。但 `ImageGenerationProvider`（`src/ai-generation/providers/image-generation.provider.ts:49`）上游请求超时为 `120_000ms`；当 Agent 调用 `canvas_run_generation`、`canvas_create_config_node(autoRun=true)`、`canvas_create_image_prompt_flow(autoRun=true)` 或含 `run_generation` 的 `canvas_apply_ops` 时，Agent 会在 30s 超时中止等待，而 Base 端生图仍在进行且可能收费成功。
2. **远程写/生成操作丢包与重复执行风险**：跨 HTTP 调用后，可能出现「Base 业务已落库/已收费，但 HTTP 响应超时丢失」的场景，模型或网络重试若无幂等回执会导致重复扣费、重复建节点或重复写素材。
3. **SSE `break` 绕过 checkpoint 回滚**：`ConversationsController.sendMessage`（`src/agents/conversations.controller.ts:118-131`）与 `StockResearchController.send`（`src/stock-research/stock-research.controller.ts:90`）在客户端断线或 `res.write` 失败时直接 `break` 退出 `for await`，触发 `generator.return()`，跳过 `ConversationsService.streamMessagesLocked` 的 `catch` 分支，导致本轮脏 checkpoint 未回滚至 baseline。
4. **`maxIterations` 耗尽留下悬空 `tool_calls`**：`AgentExecutorService.buildGraph`（`src/agents/agent-executor.service.ts:454-457`）在 `last.tool_calls?.length > 0 && state.iterations >= state.maxIterations` 时直接返回 `END`，将不含匹配 `ToolMessage` 的 `AIMessage(tool_calls)` 写入 checkpoint，导致下一轮调用 OpenAI/Anthropic API 必然报错。
5. **会话锁与回滚边界不统一**：
   - `ConversationsService.sendMessage`（同步路径）未加 `ConversationExecutionLock`，且先 `persistUserMessage` 后执行，失败残留用户消息与脏 checkpoint；
   - `ConversationsService.removeConversation` 未加 `ConversationExecutionLock`，且 `deleteThread` 与 `conversationRepo.remove` 不在同一事务；
   - `BackgroundTasksService.runOne` 失败未回滚 checkpoint；
   - `StockResearchService` 另建了私有 `researchLock`，与全局 `ConversationExecutionLock` 存在双锁顺序依赖；
   - `AgentExecutorService.invokeToolWithTimeout` 未将父级 `AbortSignal` 串联到工具执行信号。

## 决策

### 1. 工具超时分层与生成类工具超时对齐
- 保留普通工具默认 `TOOL_TIMEOUT_MS = 30_000` 与 `delegate_task` 的 `600_000ms`。
- 为涉及同步媒体生成的业务工具（`canvas_run_generation`、`canvas_create_config_node`、`canvas_create_image_prompt_flow`、`canvas_apply_ops`）显式设置服务端工具超时覆盖值 **`135_000ms`**（覆盖 Base `ImageGenerationProvider` 120s 上游超时 + 落盘/回填与内部 HTTP 余量；视频生成本身为异步提交返 `taskId`，不受影响）。
- `invokeToolWithTimeout` 使用 `AbortSignal.any([timeoutController.signal, parentSignal])`（若存在父 signal）串联取消信号；同时明确：**取消 HTTP 请求不等于取消远端已发出的生成或写入副作用**。

### 2. 写/生成工具 `operationId` 幂等回执与防盲目重试策略
- Agent 在调用任何写/生成类内部工具前，由服务端生成确定性/持久化的 `operationId`（UUIDv4，记录于 Agent `agent_tool_calls` 或 `agent_runs` 元数据，关联 `runId`、`conversationId`、`toolCallId`、`actorUserId`、`toolName`）。
- Base 侧新增持久化表 `agent_tool_invocations`（主键 `operation_id`，字段含 `actor_user_id`、`agent_id`、`tool_name`、`args_hash`、`state: running | succeeded | failed | unknown`、`result_json`（限长并脱敏）、`error_code`、`created_at`、`updated_at`）：
  - 原子认领：同 `operationId` 若 `actor_user_id` 或 `args_hash` 不一致返回 `403/409`；
  - **结果已成，保留真实结果**：若状态为 `succeeded`，直接返回已保存的结果或 `taskId`，绝不重复执行；
  - **状态不明，禁止自动重试**：当网络超时、进程中断或外部生图提供商结果不确定时，Agent 通过 `GET /api/internal/agent/v1/tool-invocations/:operationId` 核对状态；若为 `running` / `unknown`，返回明确的可解释状态/错误给模型与日志，**严禁自动重发收费、删除或写操作**；
  - 仅在 Base 明确未执行且记录为可重试前置失败时，才允许复用同一 `operationId` 重试。

### 3. 统一会话锁与全路径可复用执行边界
- **统一会话锁**：移除 `StockResearchService` 的私有 `researchLock`，全系统统一使用单个进程内 FIFO `ConversationExecutionLock`（按 `conversationId` 串行），覆盖全部 5 类入口：
  1. SSE 流式聊天（`streamMessages`）
  2. 同步聊天（`sendMessage`）
  3. 股票复盘流式对话（`StockResearchService.stream`）
  4. 后台任务执行（`BackgroundTasksService.runOne`）
  5. 普通会话与研究会话删除（`removeConversation` / `StockResearchService.remove`，删除在持锁状态下的单事务内执行 `deleteThread + delete Conversation`）
- **修复 SSE `break` 绕过回滚**：在 `streamMessagesLocked` 中引入 `let completed = false;` 状态标志，并在 `finally` 块中判断 `if (!completed) await rollbackToBaseline(...)`（无论因抛错、`break`/`generator.return()` 还是客户端 abort 提前退出，均确保回滚未提交的 checkpoint）。
- **修复 `maxIterations` 悬空 `tool_calls`**：在条件边中，当 `last.tool_calls?.length > 0 && state.iterations >= state.maxIterations` 时，不再静默返回 `END`，而是显式抛出受控异常（对齐 line 449 `pause_turn` 做法），触发本轮 checkpoint 回滚并通过既定 SSE `error` 事件契约通知前端，确保下一轮对话可正常继续。
- **同步聊天与后台任务对齐 checkpoint 回滚**：抽出共享的 `ConversationRunBoundary`（持锁 → `captureBaseline` → 执行 → 单事务持久化消息与会话 `updatedAt`/任务终态；异常或中止时在 `finally` 回滚未提交 checkpoint，且结合 `operationId` 回执避免在崩溃恢复中重放已产生外部副作用的工具）。

## 影响与代价

- 消除了生图 30s 假超时与重复扣费风险、SSE 断线脏 checkpoint、迭代超限会话毒化及并发删会话竞态。
- 不改变任何现有对外 API/SSE 契约与正常成功路径输出。
