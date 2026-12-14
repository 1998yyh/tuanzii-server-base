# ADR-012: 渠道引用版本化、运行时维护排空、定时任务逻辑槽位与有写入回切回执降级

- **状态**：已确认（Gate 0 实施 ADR）
- **日期**：2026-12-14
- **关联阶段**：Gate 1 / Gate 2 / Gate 3 / Gate 5 / Gate 6

## 背景与问题

针对联合评审识别的 4 类跨服务并发与切换风险，需要在 Gate 0 固化实现约束：

1. **渠道引用更新竞态**：若同一 Agent 并发修改渠道（或网络重排导致旧 `release` 晚于新 `reserve` 到达），简单的 `(agent_config_id, channel_id)` 插入/删除可能误删新引用，导致活跃渠道失去删除保护。
2. **维护开关停写粒度**：若维护开关一刀切拦截所有落库请求，会导致正在收尾的在途 SSE/后台任务无法写回最终消息与回执；同时切流期间若不冻结 Base 侧渠道删除，可能破坏引用表回填一致性。
3. **定时任务重复触发与僵死任务**：现有 `ScheduledTasksService` 无独立 run 记录，依赖内存 `CronJob` 回调，无法防止新旧实例在同一窗口各触发一次，也无法校验模型是否真正成功调用 `write_daily_report`；`BackgroundTasksService` 进程崩溃后会留下永久 `running` 记录。
4. **10.3B 有写入回切与停写窗口估算**：若切流后新 Agent 已产生写入并触发 10.3B 反向回切，新库中的扩展表（`agent_runs`、`agent_scheduled_task_runs`、幂等回执）无法无损映射回旧表；且在 Gate 5 实测前不应拍脑袋承诺固定停写/回切时长上限。

## 决策

### 1. 渠道引用版本化 `reserve / release`
- Base 侧 `agent_channel_references` 表增加单调递增版本列 `ref_version BIGINT NOT NULL DEFAULT 1`（或 `revision`），并保留唯一键 `(agent_config_id, channel_id)` 与 `channel_id FK RESTRICT -> ai_channels.id`。
- Agent 端 `agent_configs` 维护对应 `channel_ref_version`（每次渠道变更串行递增，同一 `agentConfigId` 配置写操作加锁串行化）：
  - `POST /channels/references/reserve` 携带 `{ agentId, channelId, modelName, refVersion }`：Base 在 `SELECT ... FOR UPDATE` 锁定 `ai_channels` 行后校验归属/启用/`capability=chat`，写入或更新引用且仅接受 `refVersion >= current`；
  - `POST /channels/references/release` 携带 `{ agentId, channelId, refVersion }`：Base 仅删除 `ref_version <= refVersion` 的旧记录，防止乱序到达的旧 release 误删新版本引用；同渠道仅换模型时不调用 release；
  - 软删除 Agent 不释放引用；Base 删除渠道与 `reserve` 在同一 `ai_channels` 行锁下串行，FK RESTRICT 兜底。

### 2. 维护开关运行时热切换与排空语义
- 四项运维开关（`AGENT_EXECUTION_ENABLED`、`AGENT_SCHEDULER_ENABLED`、`AGENT_BACKGROUND_WORKER_ENABLED`、`AGENT_WRITE_ENABLED`）及 Base 侧 `CHANNEL_DELETE_FROZEN` 支持运行时热切换（经受保护的私网管理接口或原子配置重载，无需重启进程破坏在途请求）：
  - **只拦新入口，不拦在途落库**：关闭 `AGENT_EXECUTION_ENABLED` / `AGENT_WRITE_ENABLED` 后，立即拒绝新的聊天、配置写入、Skill/MCP/任务创建请求（返回明确 503 维护态），但**放行已进入执行边界的在途 run 完成最终消息/回执落库**；
  - **同步冻结 Base 渠道删除**：进入迁移维护窗口（C3）时同步开启 `CHANNEL_DELETE_FROZEN=true`，阻止切流窗口内任何受影响渠道被删除，待 C4 回填核验完成后解除；
  - 提供受保护的 readiness / drain 状态接口，实时暴露 `activeStreams`、`activeSyncRuns`、`activeBackgroundTasks`、`activeScheduledRuns`，仅当全部计数归零才判定排空完成。

### 3. 定时任务逻辑计划槽位与僵死任务恢复
- 定时任务新增 `agent_scheduled_task_runs` 表，以 **`UNIQUE(task_id, scheduled_at)`** 作为逻辑计划槽位原子认领一次调度（`scheduled_at` 为 Cron 规则计算出的理论触发 UTC 时间点，而非实际回调时间戳，Cron 解析维持 `Asia/Shanghai`）：
  - 同一计划槽位只能被成功认领一次，防止重启或切换窗口重复触发；
  - 停机错过的槽位不补跑；同一任务前次 run 仍未终态时拒绝重入；
  - 仅当本次 run 内记录到 `write_daily_report` 的成功工具回执（`operationId` 状态为 `succeeded` 且返回日报 ID）时，才将该次 run 标记为 `succeeded`，否则标记 `failed_no_receipt` 并告警，不将模型的口头「已完成」当作成功。
- 后台任务 `background_tasks` 扩展执行元数据（`run_id`、`claimed_at`、`heartbeat_at`、`attempt`、`last_error`、`outcome_unknown`）：
  - 执行期间定期续期 `heartbeat_at`；
  - 启动/巡检发现超时的僵死 `running` 记录时，**禁止自动全部重置为 `pending`**：先按关联 `operationId` 向 Base 查询工具回执——若已全部成功则补齐终态；若确定尚未发出外部副作用则标记可人工/受控重试；若状态不明则置 `failed` + `outcome_unknown=true` 并输出人工对账清单。

### 4. 10.3B 有写入回切的任务回执降级规则
- 若生产切流后新 Agent 已产生写入并触发 10.3B 反向回切至兼容版 Base：
  - 核心 13 张业务表（配置、会话、消息、checkpoint、Skill、MCP、定时任务、后台任务、复盘会话）按演练过的 `reverse-copy` 完整无损映射回旧表结构，并校验渠道引用与旧 FK 一致；
  - 新 Agent 独有的运行元数据表（`agent_runs`、`agent_scheduled_task_runs`）与 Base `agent_tool_invocations` 保留归档只读副本（不丢失审计线索），**不回灌为旧表可执行任务**：
    - 回切前已完成的定时任务槽位同步更新旧表 `last_run_at`，避免旧 Cron 重复执行；
    - 回切前处于 `running` 或 `outcome_unknown` 的后台任务，在旧表 `background_tasks` 降级映射为 `failed`（附带说明留待人工核对，严禁映射为 `pending` 引发旧 worker 自动重跑）；
    - Base 已产生的日报、画布、生成任务、素材与扣费结果原样保留，绝不回滚业务数据。

### 5. 停写与回切上限以 Gate 5 等效规模演练为准
- **原则**：Gate 0–4 不预设未经实测的停写窗口或回切 SLA 上限。
- 待维护者提供脱敏生产表规模（行数、字节数、大字段 P99）后，在 Gate 5 使用等效规模隔离库实测 `copy`、`verify`、`reverse-copy` 与排空耗时，以实测 P95 × 安全系数正式确定 Gate 6 Runbook 中的停写窗口、中止阈值与回切上限。

## 影响与代价

- 增加了 `ref_version` 与 `agent_scheduled_task_runs` 等少量控制面元数据，换取跨服务并发、切流排空与有写入回切的确定性安全边界。
