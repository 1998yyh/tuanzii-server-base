# ADR-009: 兼容版 Base 与清理版 Base 分阶段拆分及观察期旧表 FK 策略

- **状态**：已确认（Gate 0 实施 ADR，接续迁移方案 ADR-001 ~ ADR-008；仓库已有历史 ADR 为 `0001-unify-llm-credentials-into-ai-channels.md`）
- **日期**：2026-12-14
- **关联阶段**：Gate 1 / Gate 4 / Gate 6 / Gate 7

## 背景与问题

原迁移方案在 §2.3 与 §9 Gate 4 中存在一处实施张力：

1. 方案要求切流后仍具备 10.3A / 10.3B 完整回滚能力（可将流量及数据回切至兼容版 Base 的旧 Agent 运行时与旧表）；
2. 同时原 Gate 4 退出条件要求「解除 Base 中 `StockResearchModule` 对 `AgentsModule`、`AiGenerationModule` 对 `AgentConfig` 的最终依赖，无跨库运行时 FK 或 Repo 访问」。
3. 若在 Gate 4 就直接删除 Base 内的旧 `AgentsModule` / `AgentConfig` 依赖，则一旦生产切流后需要回滚（10.3A/B），兼容版 Base 将失去承接能力；此外，Gate 0 盘点发现 `ScheduleModule.forRoot()` 当前仅注册在 `src/agents/agents.module.ts:35`，Base 内 5 个非 Agent 服务的 6 个 `@Cron` 均依赖它。

## 决策

将 Base 的演进严格拆分为**两个阶段性版本**：

### 1. 兼容版 Base（Gate 1 – Gate 6 及生产观察期）
- 新增 `src/internal-agent/`（内部服务认证、身份、渠道、业务工具、研究证据接口）、`agent_channel_references` 与 `agent_tool_invocations` 表，以及 `BusinessToolHandlersService`。
- **保留旧 Agent 运行时、旧表实体注册与旧 `StockResearch` 会话入口**，但全部受运维单写者开关（`AGENT_EXECUTION_ENABLED`、`AGENT_SCHEDULER_ENABLED`、`AGENT_BACKGROUND_WORKER_ENABLED`、`AGENT_WRITE_ENABLED`）硬性控制：
  - 切流前：兼容版 Base 作为唯一生产单写者运行，新 Agent 候选实例所有写/执行/调度开关默认关闭。
  - 切流后与观察期：兼容版 Base 关闭全部 Agent 开关（旧 Agent 运行时不接收任何写入、执行、Cron 或后台认领），仅作为 Base 业务服务 + 内部 API 提供方 + 应急回滚宿体存在。
- 在 Gate 1 即把 `ScheduleModule.forRoot()` 迁至 Base `AppModule`（并把 `AGENT_ENCRYPTION_KEY` provider 从 `src/agents/utils/` 迁至 `src/common/`），确保 Base 自身的非 Agent `@Cron`（视频轮询、浏览器会话清理、股票提醒、信号清理、观察池评估）完全不依赖 `AgentsModule`。

### 2. 清理版 Base（Gate 7 观察期稳定后的独立清理 PR）
- 仅在生产稳定运行并经维护者签字批准后，通过独立、经审查的清理 PR 执行：
  - 移除 Base 中的旧 `AgentsModule`、`McpServersModule`、`SkillsModule`、`StockResearchService` 会话部分与 `AiGenerationModule` 对 `AgentConfig` 的 TypeORM 注册；
  - 清理旧表归档后的冗余依赖与文档，更新 `CLAUDE.md` 与架构图；
  - **严禁自动删除生产旧表或备份**，旧表归档与下线作为独立审批的 DDL 变更。

### 3. 修正 Gate 4 退出条件
- **新 Agent 侧（硬性）**：零导入 Base 业务源码或实体，零访问 Base schema，19 个远程业务工具、日报工具与股票复盘会话全部通过内部 V1 API + 真实 MySQL 隔离测试验收。
- **兼容版 Base 侧（修订）**：Base 新业务路径与内部 V1 API 全部走 `BusinessToolHandlersService`、`agent_channel_references` 与独立 `ResearchEvidenceService`，不再依赖旧 Agent 运行时执行任何新请求；旧 Agent 模块仅以「默认受开关停用的兼容/回滚层」保留，直到 Gate 7 清理 PR 移除。

### 4. 观察期旧表 FK 提示策略
- 观察期内，Base schema 中的旧 `agent_configs` 表仍保留 `fk(channel_id -> ai_channels.id) ON DELETE RESTRICT` 与 `fk(user_id -> users.id) ON DELETE CASCADE`（不得以关闭 `FOREIGN_KEY_CHECKS` 规避）。
- 当用户在观察期尝试删除某 `ai_channels` 记录时：
  - 若 `agent_channel_references` 中存在引用，返回兼容的 400 错误及引用者清单；
  - 若新引用表已释放但旧只读表 `agent_configs` 的历史物理 FK 仍阻止删除，Base 捕获 `ER_ROW_IS_REFERENCED_2` 并返回明确、可理解的中文业务提示（说明该渠道仍被迁移观察期历史归档记录锁定，清理完成后可删除），避免向前端透出裸 500 数据库异常。

## 影响与代价

- 观察期内 Base 代码库暂时保留已停用的旧 Agent 模块，换取 10.3A / 10.3B 零仓促回滚能力。
- 彻底消除 Gate 7 移除 `AgentsModule` 时误停 Base 6 个非 Agent `@Cron` 的隐患。
