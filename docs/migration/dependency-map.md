# Gate 0 模块双向依赖图与核心调用链（Dependency Map）

> 生成日期：2026-12-14 | 基线提交：`df39c5df71d64ea6485ea4480075e95fcbd2ec7e`

本清单覆盖 `src/agents/`、`src/skills/`、`src/mcp-servers/`、`src/stock-research/`（以下简称「迁移相关模块」）与 Base 其他模块之间的**全部精确双向 import**（共出向 70 条、入向 10 条、迁移模块间交叉 31 条）。

---

## 1. 出向依赖（迁移相关模块 → Base 模块，70 条）

### 1.1 `src/agents/` → Base（42 条）

| 源文件:行号 | 目标模块 | 导入符号 | 迁移处置 |
|---|---|---|---|
| `src/agents/agent-executor.service.ts:24` | `src/ai-generation/ai-channels.service` | `AiChannelsService, ResolvedChatModel` | 替换为 `ChannelClient.resolveChat` |
| `src/agents/agent-executor.service.ts:25` | `src/ai-generation/entities/ai-channel.entity` | `ApiFormat` | 替换为契约枚举定义 |
| `src/agents/agents.controller.ts:18` | `src/users/users.entity` | `User, UserRole` | 替换为 `Actor` / `ActorRole` |
| `src/agents/agents.controller.ts:19` | `src/common/guards/jwt-auth.guard` | `JwtAuthGuard` | 替换为 Agent 公共鉴权 Guard（ADR-010） |
| `src/agents/agents.controller.ts:20` | `src/common/decorators/current-user.decorator` | `CurrentUser` | 迁入 Agent `src/auth/` |
| `src/agents/agents.module.ts:19` | `src/daily-reports/daily-reports.module` | `DailyReportsModule` | 移除，日报写入改走 `BaseToolClient` |
| `src/agents/agents.module.ts:28` | `src/canvas/canvas.module` | `CanvasModule` | 移除，画布工具改走 `BaseToolClient` |
| `src/agents/agents.module.ts:29` | `src/ai-generation/ai-generation.module` | `AiGenerationModule` | 移除，渠道/生成改走 `ChannelClient` / `BaseToolClient` |
| `src/agents/agents.module.ts:30` | `src/prompts/prompts.module` | `PromptsModule` | 移除，提示词检索改走 `BaseToolClient` |
| `src/agents/agents.module.ts:31` | `src/assets/assets.module` | `AssetsModule` | 移除，素材读写改走 `BaseToolClient` |
| `src/agents/agents.service.ts:4` | `src/users/users.entity` | `User` | 替换为 `Actor` |
| `src/agents/agents.service.ts:14` | `src/ai-generation/ai-channels.service` | `AiChannelsService` | 替换为 `ChannelClient`（metadata/validate/reserve/release） |
| `src/agents/agents.service.ts:15` | `src/ai-generation/entities/ai-channel.entity` | `AiChannel` | 替换为渠道投影类型 |
| `src/agents/background-tasks/background-tasks.controller.ts:3` | `src/users/users.entity` | `User` | 替换为 `Actor` |
| `src/agents/background-tasks/background-tasks.controller.ts:4` | `src/common/guards/jwt-auth.guard` | `JwtAuthGuard` | 替换为 Agent 公共鉴权 Guard |
| `src/agents/background-tasks/background-tasks.controller.ts:5` | `src/common/decorators/current-user.decorator` | `CurrentUser` | 迁入 Agent `src/auth/` |
| `src/agents/conversations.controller.ts:19` | `src/logs/log-record` | `errorFields` | 提取独立日志模块至 Agent `src/logs/` |
| `src/agents/conversations.controller.ts:20` | `src/logs/file-logger` | `logContext` | 提取独立日志模块至 Agent `src/logs/` |
| `src/agents/conversations.controller.ts:21` | `src/users/users.entity` | `User` | 替换为 `Actor` |
| `src/agents/conversations.controller.ts:22` | `src/common/guards/jwt-auth.guard` | `JwtAuthGuard` | 替换为 Agent 公共鉴权 Guard |
| `src/agents/conversations.controller.ts:23` | `src/common/decorators/current-user.decorator` | `CurrentUser` | 迁入 Agent `src/auth/` |
| `src/agents/dto/agent-response.dto.ts:2` | `src/ai-generation/entities/ai-channel.entity` | `ApiFormat` | 替换为契约枚举定义 |
| `src/agents/entities/agent-config.entity.ts:14` | `src/users/users.entity` | `User` | 移除跨库 `@ManyToOne(User)`，保留 `userId` 标量列 |
| `src/agents/entities/agent-config.entity.ts:18` | `src/ai-generation/entities/ai-channel.entity` | `AiChannel` | 移除跨库 `@ManyToOne(AiChannel)`，保留 `channelId` 标量列 |
| `src/agents/scheduled-tasks/scheduled-task.entity.ts:12` | `src/daily-reports/daily-reports.entity` | `DailyReportType` | 替换为契约枚举（`'ai' \| 'stock'`） |
| `src/agents/scheduled-tasks/scheduled-tasks.service.ts:23` | `src/daily-reports/daily-reports.service` | `DailyReportsService` | 替换为 `BaseToolClient.invoke('write_daily_report')` |
| `src/agents/scheduled-tasks/scheduled-tasks.service.ts:24` | `src/daily-reports/daily-reports.entity` | `DailyReportType` | 替换为契约枚举 |
| `src/agents/tools/canvas/canvas-operations.ts:6` | `src/canvas/canvas.types` | `CanvasDocument, CanvasGenerationMode` | 留在 Base `BusinessToolHandlersService` |
| `src/agents/tools/canvas/canvas-operations.ts:7` | `src/canvas/lib/canvas-ops` | `CanvasAgentOp` | 留在 Base `BusinessToolHandlersService` |
| `src/agents/tools/canvas/canvas-tools.service.ts:16` | `src/canvas/canvas.service` | `CanvasService` | 拆分为 Base Handler + Agent `BusinessToolsService` |
| `src/agents/tools/canvas/canvas-tools.service.ts:17` | `src/canvas/canvas-ops.service` | `CanvasOpsService` | 同上 |
| `src/agents/tools/canvas/canvas-tools.service.ts:18` | `src/canvas/canvas.types` | `CanvasDocument, CanvasNodeData` | 同上 |
| `src/agents/tools/canvas/canvas-tools.service.ts:19` | `src/canvas/lib/canvas-ops` | `CanvasAgentOp` | 同上 |
| `src/agents/tools/canvas/canvas-tools.service.ts:20` | `src/ai-generation/generation.service` | `GenerationService` | 同上 |
| `src/agents/tools/canvas/canvas-tools.service.ts:21` | `src/ai-generation/entities/generation-task.entity` | `GenerationTaskSource` | 同上 |
| `src/agents/tools/canvas/canvas-tools.service.ts:22` | `src/prompts/prompts.service` | `PromptsService` | 同上 |
| `src/agents/tools/canvas/canvas-tools.service.ts:23` | `src/assets/assets.service` | `AssetsService` | 同上 |
| `src/agents/tools/canvas/canvas-tools.service.ts:24` | `src/assets/asset.entity` | `AssetKind` | 同上 |
| `src/agents/tools/canvas/canvas-tools.service.ts:25` | `src/ai-generation/entities/ai-channel.entity` | `ModelCapability` | 同上 |
| `src/agents/tools/native-web-search.ts:4` | `src/ai-generation/entities/ai-channel.entity` | `ApiFormat` | 替换为契约枚举 |
| `src/agents/tools/native-web-search.ts:5` | `src/ai-generation/ai-channels.service` | `ResolvedChatModel` | 替换为契约类型 |
| `src/agents/utils/encryption-key.provider.ts:2` | `src/common/utils/crypto.util` | `assertEncryptionKey` | Gate 1 移至 Base `common/`，Agent 独立维护副本 |

### 1.2 `src/mcp-servers/` → Base（8 条）

| 源文件:行号 | 目标模块 | 导入符号 | 迁移处置 |
|---|---|---|---|
| `src/mcp-servers/mcp-server.entity.ts:11` | `src/users/users.entity` | `User` | 移除跨库 `@ManyToOne(User)`，保留 `createdBy` 标量列 |
| `src/mcp-servers/mcp-servers.controller.ts:17` | `src/users/users.entity` | `User, UserRole` | 替换为 `Actor` / `ActorRole` |
| `src/mcp-servers/mcp-servers.controller.ts:18` | `src/common/guards/jwt-auth.guard` | `JwtAuthGuard` | 替换为 Agent 公共鉴权 Guard |
| `src/mcp-servers/mcp-servers.controller.ts:19` | `src/common/decorators/current-user.decorator` | `CurrentUser` | 迁入 Agent `src/auth/` |
| `src/mcp-servers/mcp-servers.module.ts:4` | `src/users/users.entity` | `User` | 移除 `TypeOrmModule.forFeature([User])`，改注入 `IdentityClient` |
| `src/mcp-servers/mcp-servers.service.ts:11` | `src/users/users.entity` | `User, UserRole` | 替换 `Repository<User>` 为 `IdentityClient.getRoles` |
| `src/mcp-servers/mcp-servers.service.ts:22` | `src/common/utils/crypto.util` | `decrypt, encrypt` | Agent `src/common/utils/crypto.util.ts` |
| `src/mcp-servers/mcp-servers.service.ts:23` | `src/common/utils/ssrf.util` | `assertPublicUrl` | Agent `src/common/utils/ssrf.util.ts` |

### 1.3 `src/skills/` → Base（11 条）

| 源文件:行号 | 目标模块 | 导入符号 | 迁移处置 |
|---|---|---|---|
| `src/skills/import/github-skills.service.ts:4` | `src/common/utils/ssrf.util` | `assertPublicUrl` | Agent `src/common/utils/ssrf.util.ts` |
| `src/skills/import/skill-import.controller.ts:17` | `src/common/decorators/current-user.decorator` | `CurrentUser` | 迁入 Agent `src/auth/` |
| `src/skills/import/skill-import.controller.ts:18` | `src/common/guards/jwt-auth.guard` | `JwtAuthGuard` | 替换为 Agent 公共鉴权 Guard |
| `src/skills/import/skill-import.controller.ts:19` | `src/users/users.entity` | `User, UserRole` | 替换为 `Actor` / `ActorRole` |
| `src/skills/import/skill-import.service.ts:3` | `src/users/users.entity` | `User, UserRole` | 替换为 `Actor` / `ActorRole` |
| `src/skills/skill.entity.ts:13` | `src/users/users.entity` | `User` | 移除跨库 `@ManyToOne(User)`，保留 `createdBy` 标量列 |
| `src/skills/skills.controller.ts:16` | `src/users/users.entity` | `User, UserRole` | 替换为 `Actor` / `ActorRole` |
| `src/skills/skills.controller.ts:17` | `src/common/guards/jwt-auth.guard` | `JwtAuthGuard` | 替换为 Agent 公共鉴权 Guard |
| `src/skills/skills.controller.ts:18` | `src/common/decorators/current-user.decorator` | `CurrentUser` | 迁入 Agent `src/auth/` |
| `src/skills/skills.module.ts:4` | `src/users/users.entity` | `User` | 移除 `TypeOrmModule.forFeature([User])`，改注入 `IdentityClient` |
| `src/skills/skills.service.ts:12` | `src/users/users.entity` | `User, UserRole` | 替换 `Repository<User>` 为 `IdentityClient.getSeedAdmin` / `getRoles` |

### 1.4 `src/stock-research/` → Base（9 条）

| 源文件:行号 | 目标模块 | 导入符号 | 迁移处置 |
|---|---|---|---|
| `src/stock-research/research-evidence.service.ts:3` | `src/stock-market/stock-market.service` | `StockMarketService` | 保留在 Base，通过内部接口 `/research/evidence` 暴露 |
| `src/stock-research/research-evidence.service.ts:4` | `src/stock-screening/stock-screening.service` | `StockScreeningService` | 同上 |
| `src/stock-research/research-evidence.service.ts:5` | `src/stock-market/indicator-engine` | `IndicatorEngine` | 同上 |
| `src/stock-research/research-evidence.service.ts:6` | `src/stock-market/market.types` | `MarketBar` | 同上 |
| `src/stock-research/stock-research.controller.ts:17` | `src/common/decorators/current-user.decorator` | `CurrentUser` | Controller 拆为 Agent 会话路由 + Base 观察池路由 |
| `src/stock-research/stock-research.controller.ts:18` | `src/common/guards/jwt-auth.guard` | `JwtAuthGuard` | 同上 |
| `src/stock-research/stock-research.controller.ts:19` | `src/users/users.entity` | `User` | 同上 |
| `src/stock-research/stock-research.module.ts:2` | `src/stock-market/stock-market.module` | `StockMarketModule` | 保留在 Base `StockResearchModule` |
| `src/stock-research/stock-research.module.ts:3` | `src/stock-screening/stock-screening.module` | `StockScreeningModule` | 保留在 Base `StockResearchModule` |

---

## 2. 入向依赖（Base 模块 → 迁移相关模块，10 条）

| 源文件:行号 | 目标模块 | 导入符号 | 迁移处置 |
|---|---|---|---|
| `src/ai-generation/ai-channels.service.ts:11` | `src/agents/utils/encryption-key.provider` | `AGENT_ENCRYPTION_KEY` | Gate 1 迁入 `src/common/`，解除对 `src/agents/` 依赖 |
| `src/ai-generation/ai-channels.service.ts:12` | `src/agents/entities/agent-config.entity` | `AgentConfig` | 兼容期保留（配合 `agent_channel_references`），Gate 7 清理 PR 移除（ADR-009） |
| `src/ai-generation/ai-generation.module.ts:5` | `src/agents/utils/encryption-key.provider` | `encryptionKeyProvider` | Gate 1 迁入 `src/common/` |
| `src/ai-generation/ai-generation.module.ts:6` | `src/agents/entities/agent-config.entity` | `AgentConfig` | 同上，Gate 7 清理 PR 移除 |
| `src/app.module.ts:6` | `src/stock-research/stock-research.module` | `StockResearchModule` | Base 保留观察池/证据精简版 `StockResearchModule` |
| `src/app.module.ts:13` | `src/agents/agents.module` | `AgentsModule` | 兼容版保留受开关停用，Gate 7 清理 PR 移除（确保 `ScheduleModule.forRoot()` 留驻 Base） |
| `src/app.module.ts:14` | `src/mcp-servers/mcp-servers.module` | `McpServersModule` | 同上，Gate 7 清理 PR 移除 |
| `src/app.module.ts:15` | `src/skills/skills.module` | `SkillsModule` | 同上，Gate 7 清理 PR 移除 |
| `src/stock-screening/stock-screening.module.ts:3` | `src/stock-research/research-watch.entity` | `ResearchWatch` | **无跨服依赖**：`ResearchWatch` 留在 Base |
| `src/stock-screening/stock-screening.service.ts:4` | `src/stock-research/research-watch.entity` | `ResearchWatch` | **无跨服依赖**：`ResearchWatch` 留在 Base |

---

## 3. 迁移模块内部交叉依赖（31 条，供拆分 `stock-research` 参考）

- `agents ↔ mcp-servers` / `agents ↔ skills` / `skills → mcp-servers`（18 条）：均整体迁入 Agent，保持原结构；仅 `encryption-key.provider` 从 `agents/utils/` 移至 `common/`。
- `stock-research → agents`（13 条，均位于 `research-conversation.entity.ts`、`stock-research.controller.ts`、`stock-research.module.ts`、`stock-research.service.ts`）：
  - 会话相关实体/服务/路由整体迁入 Agent `src/integrations/stock-research/`，同库保留与 `conversations` 的 1:1 FK CASCADE。
  - Base 侧仅保留 `research-evidence.service.ts`、`research-watch.entity.ts`、`research-watch.service.ts` 与 `watchlist` 路由，彻底移除对 `AgentsModule` 的依赖。

---

## 4. 核心调用链分析

### 4.1 用户鉴权调用链（双协议：Cookie+CSRF+SSE 30s `observe` & Bearer JWT）

```text
HTTP Request
  → JwtAuthGuard.canActivate (src/common/guards/jwt-auth.guard.ts:16)
      ├─ [分支 A：无 Authorization header 且 WEB_SESSION_ENABLED=true 且携带合法 session cookie]
      │     → BrowserSessionsService.authenticate(request)
      │         1. assertSource: 检查 Origin === AUTH_ORIGIN、拒绝 Sec-Fetch-Site=cross-site、写方法必带匹配 Origin
      │         2. cookie 名: 生产 __Host-tuanzi_session（本机 HTTP 例外为 tuanzi_dev_session），43 位 base64url
      │         3. sha256(token) 查 auth_sessions：校验未撤销、未过期、未超闲置期（记住 7d / 默认 2h）
      │         4. 查 users 校验 user.authVersion === session.authVersion
      │         5. 非 GET/HEAD/OPTIONS 校验 X-Tuanzi-Csrf === HMAC-SHA256(AUTH_CSRF_SECRET, "csrf:{id}:{authVersion}")
      │         6. 超过 60s 刷新 last_seen_at
      │     → BrowserSessionsService.observe(request, response)
      │         注册 response 到内存 connections[sessionId]，每 30s 调 authenticate(req, false) 检查会话有效，
      │         会话过期/撤销或主动 logout/logout-all 时调用 response.end() 断开 SSE 长连接
      └─ [分支 B：有 Authorization header 或未启用/未携带 Cookie]
            → 若 LEGACY_JWT_ENABLED === 'false' → 401「请通过统一登录入口登录」
            → Passport AuthGuard('jwt') → JwtStrategy.validate
                验签(JWT_SECRET) → 校验 payload.type === 'access' → UsersService.findById(payload.sub) → 注入 req.user
```

> 关键发现：原迁移方案 §4.1 仅假设 Bearer JWT + `GET /api/auth/profile`，未覆盖浏览器 Cookie+CSRF 与 SSE 30s `observe` 断流语义。已在 `ADR-010` 正式修订为双协议内部鉴权契约。

### 4.2 AI 渠道管理与删除保护调用链

```text
Agent 创建/更新 (AgentsService.create / update)
  → AiChannelsService.resolveChatModel(userId, channelId, modelName)
      校验渠道归属、isActive、模型存在、capability === 'chat'
  → agent_configs 写入 channel_id + model_name（DB 层 FK ON DELETE RESTRICT）

Agent 运行时 (AgentExecutorService.createModelFromConfig)
  → AiChannelsService.resolveChatModel(config.userId, config.channelId, config.modelName)
      解密 apiKeyEncrypted（AES-256-GCM，AGENT_ENCRYPTION_KEY）→ 仅活在函数栈帧
  → 按 apiFormat 构造 ChatOpenAI / ChatOpenAICompletions(Kimi) / ChatAnthropic

渠道删除 (AiChannelsService.remove)
  → agentRepo.find({ where: { channelId: id, isActive: true } })
      若存在 → 400 + referencingAgents: [{ id, name }]
  → channelRepo.remove(channel)（DB 层 FK RESTRICT 拦住停用/软删 Agent 引用）
```

### 4.3 `CanvasToolsService` 19 工具调用链

```text
AgentExecutorService.tools_node (TOOL_TIMEOUT_MS = 30s)
  → CanvasToolsService (src/agents/tools/canvas/canvas-tools.service.ts)
      → resolveUserId(agentConfigId) [当前直查 AgentConfig Repo]
      ├─ 读工具: canvas_list_projects / canvas_get_state / generation_get_status / prompts_search / assets_list
      ├─ 画布写工具: buildCanvasOps() → CanvasOpsService.applyOps() → CanvasDocumentService.applyMutation()（version 乐观锁）
      ├─ 生成工具: canvas_run_generation（或含 autoRun / run_generation op 的工具）
      │     → GenerationService.generateImage/Video/Audio
      │         (ImageGenerationProvider.REQUEST_TIMEOUT_MS = 120s — 超过工具 30s 默认超时!)
      │     → 落盘 MediaService.saveBuffer → 回填结果节点到 CanvasDocumentService.applyMutation
      └─ 素材写工具: assets_add → AssetsService.create / addImageFromUrl (含 assertPublicUrl)
```

### 4.4 日报与定时任务调用链

```text
创建/管理: Agent 对话工具 create_scheduled_task / list_scheduled_tasks / delete_scheduled_task
  → ScheduledTasksService (Asia/Shanghai，最小间隔 1h，同 agent+reportType 唯一活跃)
  → SchedulerRegistry 动态注册 CronJob

触发执行: CronJob → ScheduledTasksService.runTask(taskId)
  → 新建 Conversation → 写触发用户消息 → AgentExecutorService.runBatch(agentConfig, triggerMsg, { threadId })
      → 模型调用 write_daily_report → ScheduledTasksService.writeDailyReport → DailyReportsService.upsert
  → 持久化新增消息 → 会话置 ARCHIVED → 更新 task.lastRunAt
  （⚠️ 当前未校验模型是否真正调用了 write_daily_report，且无独立 run 表与逻辑槽位去重，见 ADR-012）
```

### 4.5 股票复盘会话与观察池边界

```text
研究会话（迁入 Agent）:
  POST /api/stock-research/conversations
    → StockResearchService.create: validateContext → 查 AgentConfig → ResearchEvidenceService.snapshot(Base)
    → 事务保存 Conversation + ResearchConversation (1:1 FK CASCADE)
  POST /api/stock-research/conversations/:id/messages (固定 SSE)
    → researchLock → prepare(拼接冻结 contextPrompt) → ConversationsService.streamMessages(executionLock)
  DELETE /api/stock-research/conversations/:id
    → researchLock → executionLock → 事务 deleteThread + delete(Conversation)

观察池与提醒（保留 Base，无 Agent 依赖）:
  /api/stock-research/watchlist* → ResearchWatchService → stock_research_watchlist
  /api/stock-research/alerts* & /api/stock-research/alert-events* → StockAlertsService
```
