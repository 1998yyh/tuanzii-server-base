# Gate 0 资产与环境盘点（Inventory）

> 生成日期：2026-12-14 | 基线提交：`df39c5df71d64ea6485ea4480075e95fcbd2ec7e` | 迁移分支：`migration/agent-server-split`

## 1. 仓库与工作区现状

| 项目 | 事实记录 |
|---|---|
| 工作区父目录 | `/Users/hao.yang/Desktop/AI` |
| 源仓库路径 | `/Users/hao.yang/Desktop/AI/tuanzi-server-base` |
| 脱敏 `git remote` | `origin -> https://github.com/1998yyh/tuanzi-server-base.git`（无内嵌凭据） |
| 基线分支 / HEAD | `main` @ `df39c5df71d64ea6485ea4480075e95fcbd2ec7e`（已切出本地分支 `migration/agent-server-split`） |
| 目标目录检查 | 父目录 `/Users/hao.yang/Desktop/AI` 下**不存在** `tuanzii-agent-server` 目录（Gate 0 保持不创建） |
| 未跟踪文件清单 | `src/media/superbed-storage.ts`（**原样保留，未改动、未暂存、未删除**） |
| 已有文档与 ADR | `CLAUDE.md`、`CONTEXT.md`、`docs/architecture.md`、`docs/adr/0001-unify-llm-credentials-into-ai-channels.md`、`docs/plans/*.sql`（18 份 SQL）；无 `AGENTS.md` |
| 本地工具链版本 | Node `v22.22.0`、`pnpm` `10.32.0`（`packageManager: pnpm@10.32.0`） |
| 本地隔离 MySQL / Docker | 本机未安装 `mysql` CLI 或 Docker，无法执行隔离库实测；`schema-manifest.json` 已标记 `isolatedMysqlChecked: false` |

> [!NOTE]
> 源仓库目录名与远端名为 `tuanzi-server-base`（单 `i`），方案文档第 0 节正文曾写作 `tuanzii-server-base`，以本地实际仓库目录与 `git remote` 为准；目标新仓库按方案命名为 `tuanzii-agent-server`（待 Gate 2 创建）。

## 2. `package.json` 依赖与运行脚本

### 2.1 运行脚本

| Script | 命令 | 说明 |
|---|---|---|
| `build` | `nest build` | 编译 `src/` 至 `dist/` |
| `start` / `start:dev` / `start:debug` / `start:prod` | `nest start` / `--watch` / `--debug --watch` / `node dist/main` | 启动服务 |
| `typecheck` | `tsc --noEmit` | TypeScript 5.8 严格类型检查 |
| `lint` | `eslint "{src,test}/**/*.ts" --fix` | ESLint 9 flat config（注意含 `--fix`） |
| `format` / `format:check` | `prettier --write` / `--check "src/**/*.ts"` | Prettier 检查 |
| `test` / `test:watch` / `test:cov` | `jest` / `jest --watch` / `jest --coverage` | Jest 30 + ts-jest 29（pnpm 10 下传参用 `pnpm test --runInBand`） |
| `typeorm` | `ts-node -r tsconfig-paths/register ./node_modules/typeorm/cli.js` | TypeORM CLI |
| `prepare` | `husky` | Git hooks（容器构建用 `HUSKY=0`） |

### 2.2 生产依赖（`dependencies`，29 项）

- **LangChain / LangGraph / MCP（Agent 核心，须保持锁文件版本）**：
  `@langchain/anthropic ^1.5.1`、`@langchain/core ^1.2.3`、`@langchain/langgraph ^1.4.8`、`@langchain/langgraph-checkpoint ^1.1.3`、`@langchain/mcp-adapters ^1.1.3`、`@langchain/openai ^1.5.5`、`@modelcontextprotocol/sdk ^1.29.0`、`zod ^4.4.3`、`yaml 2.9.0`
- **NestJS / Web / DB / 调度（两仓共享基础框架）**：
  `@nestjs/common ^11.0.0`、`@nestjs/config ^4.0.0`、`@nestjs/core ^11.0.0`、`@nestjs/platform-express ^11.0.0`、`@nestjs/schedule ^6.1.3`、`@nestjs/swagger ^11.0.0`、`@nestjs/typeorm ^11.0.0`、`class-transformer ^0.5.1`、`class-validator ^0.15.0`、`cron 4.4.0`、`cron-parser ^5.6.2`、`express 5.2.1`、`mysql2 ^3.14.0`、`reflect-metadata ^0.2.2`、`rxjs ^7.8.1`、`typeorm ^0.3.17`
- **仅 Base 需保留的认证/媒体依赖（Agent 无需引入）**：
  `@nestjs/jwt ^11.0.0`、`@nestjs/passport ^11.0.0`、`passport ^0.7.0`、`passport-jwt ^0.7.0`、`bcrypt ^6.0.0`、`image-size ^2.0.2`、`multer ^2.2.0`

## 3. 完整 27 个内置工具清单

完整 JSON Schema 与参数定义已冻结至 [`docs/migration/fixtures/tool-schemas.snapshot.json`](file:///Users/hao.yang/Desktop/AI/tuanzi-server-base/docs/migration/fixtures/tool-schemas.snapshot.json)。

| # | 工具名 | 分类 | 来源文件与行号 | 默认超时 | 迁移后执行归属 |
|---|---|---|---|---|---|
| 1 | `web_search` | 无状态内置（2） | `src/agents/tools/builtin/web-search.tool.ts:8` | 30s（模型原生替换） | Agent（原生供应商搜索） |
| 2 | `calculator` | 无状态内置（2） | `src/agents/tools/builtin/calculator.tool.ts:8` | 30s | Agent 本地 |
| 3 | `create_scheduled_task` | 任务/日报（5） | `src/agents/scheduled-tasks/scheduled-tasks.service.ts:66` | 30s | Agent 本地 |
| 4 | `write_daily_report` | 任务/日报（5） | `src/agents/scheduled-tasks/scheduled-tasks.service.ts:86` | 30s | Base 内部写接口（幂等） |
| 5 | `list_scheduled_tasks` | 任务/日报（5） | `src/agents/scheduled-tasks/scheduled-tasks.service.ts:103` | 30s | Agent 本地 |
| 6 | `delete_scheduled_task` | 任务/日报（5） | `src/agents/scheduled-tasks/scheduled-tasks.service.ts:114` | 30s | Agent 本地 |
| 7 | `run_background_task` | 任务/日报（5） | `src/agents/background-tasks/background-tasks.service.ts:51` | 30s（入队即返） | Agent 本地 |
| 8 | `canvas_list_projects` | 画布/业务（19） | `src/agents/tools/canvas/canvas-tools.service.ts:72` | 30s | Base 内部读接口 |
| 9 | `canvas_get_state` | 画布/业务（19） | `src/agents/tools/canvas/canvas-tools.service.ts:94` | 30s | Base 内部读接口 |
| 10 | `canvas_create_node` | 画布/业务（19） | `src/agents/tools/canvas/canvas-tools.service.ts:112` | 30s | Base 内部写接口（幂等） |
| 11 | `canvas_create_text_node` | 画布/业务（19） | `src/agents/tools/canvas/canvas-tools.service.ts:129` | 30s | Base 内部写接口（幂等） |
| 12 | `canvas_create_text_nodes` | 画布/业务（19） | `src/agents/tools/canvas/canvas-tools.service.ts:145` | 30s | Base 内部写接口（幂等） |
| 13 | `canvas_create_config_node` | 画布/业务（19） | `src/agents/tools/canvas/canvas-tools.service.ts:171` | 30s（`autoRun` 需对齐生图超时） | Base 内部写/生成接口（幂等） |
| 14 | `canvas_create_image_prompt_flow` | 画布/业务（19） | `src/agents/tools/canvas/canvas-tools.service.ts:188` | 30s（`autoRun` 需对齐生图超时） | Base 内部写/生成接口（幂等） |
| 15 | `canvas_update_node` | 画布/业务（19） | `src/agents/tools/canvas/canvas-tools.service.ts:205` | 30s | Base 内部写接口（幂等） |
| 16 | `canvas_update_node_text` | 画布/业务（19） | `src/agents/tools/canvas/canvas-tools.service.ts:218` | 30s | Base 内部写接口（幂等） |
| 17 | `canvas_move_nodes` | 画布/业务（19） | `src/agents/tools/canvas/canvas-tools.service.ts:231` | 30s | Base 内部写接口（幂等） |
| 18 | `canvas_resize_node` | 画布/业务（19） | `src/agents/tools/canvas/canvas-tools.service.ts:252` | 30s | Base 内部写接口（幂等） |
| 19 | `canvas_delete_nodes` | 画布/业务（19） | `src/agents/tools/canvas/canvas-tools.service.ts:266` | 30s | Base 内部写接口（幂等） |
| 20 | `canvas_connect_nodes` | 画布/业务（19） | `src/agents/tools/canvas/canvas-tools.service.ts:274` | 30s | Base 内部写接口（幂等） |
| 21 | `canvas_apply_ops` | 画布/业务（19） | `src/agents/tools/canvas/canvas-tools.service.ts:285` | 30s（含 `run_generation` 时需对齐超时） | Base 内部写/生成接口（幂等） |
| 22 | `canvas_run_generation` | 画布/业务（19） | `src/agents/tools/canvas/canvas-tools.service.ts:293` | 30s（**与生图 120s 错配**，见 ADR-011） | Base 内部生成接口（幂等） |
| 23 | `generation_get_status` | 画布/业务（19） | `src/agents/tools/canvas/canvas-tools.service.ts:314` | 30s | Base 内部读接口 |
| 24 | `prompts_search` | 画布/业务（19） | `src/agents/tools/canvas/canvas-tools.service.ts:337` | 30s | Base 内部读接口 |
| 25 | `assets_list` | 画布/业务（19） | `src/agents/tools/canvas/canvas-tools.service.ts:363` | 30s | Base 内部读接口 |
| 26 | `assets_add` | 画布/业务（19） | `src/agents/tools/canvas/canvas-tools.service.ts:387` | 30s | Base 内部写接口（幂等） |
| 27 | `delegate_task` | 执行器注入（1） | `src/agents/tools/delegate-tool.factory.ts:29` | 600s（`DELEGATE_TIMEOUT_MS`） | Agent 本地（仅流式 `runStream` 注入） |

## 4. Skills、MCP 与 `/uploads` 边界

### 4.1 Skills（`src/skills/`）
- 当 Agent 关联启用中的 Skill 时，`SkillToolFactory`（`src/skills/skill-tool.factory.ts:38-105`）动态注入 3 个工具：`skills_list`、`skills_read`、`skills_read_file`。
- 渐进式披露：初始仅向 `skills_list` 描述注入目录元数据（上限 8000 字符），按需读取 `SKILL.md` 与 `package_files`（支持 `agents/openai.yaml` 的 `allow_implicit_invocation` 策略）；**不自动执行包内脚本、不访问宿主机文件系统**。
- GitHub 导入（`src/skills/import/github-skills.service.ts`）使用 `assertPublicUrl` 防 SSRF，保留原始字节与 blob SHA 校验；`SkillsService.onApplicationBootstrap` 通过查管理员用户初始化内置 Skill（迁移后改走 `GET /api/internal/agent/v1/identity/seed-admin`，scope `identity:seed`）。

### 4.2 MCP（`src/mcp-servers/` + `ToolRegistryService`）
- 支持 3 种 transport（`src/agents/tools/tool-registry.service.ts:141-154`）：
  1. `stdio`（`StdioClientTransport`）：仅 `role=admin` 可配置；在 Agent 容器内拉起本地子进程并继承 `getDefaultEnvironment()` + 解密后的 `env`。**迁移风险**：拆出独立 `tuanzii-agent-server` 容器后，任何存量 `stdio` MCP 依赖的本地二进制（如 `npx`/`python`/`uvx` 或特定路径）必须在新容器镜像中存在，否则连接将静默跳过（10s connect 超时）。
  2. `sse`（`SSEClientTransport`）：创建/更新时经 `assertPublicUrl` 校验。
  3. `streamable-http`（`StreamableHTTPClientTransport`）：创建/更新时经 `assertPublicUrl` 校验。
- `env` / `headers` 使用 `AGENT_ENCRYPTION_KEY`（AES-256-GCM）加密落库；新服务必须注入相同密钥以解密存量密文。

### 4.3 `/uploads` 静态资源与本地文件系统边界
- 全量扫描 `src/agents/`、`src/skills/`、`src/mcp-servers/`、`src/stock-research/`：**零直接引用 `/uploads` 或 `PUBLIC_BASE_URL` 或本地磁盘存储**。
- `/uploads/` 静态挂载（`src/main.ts:27`）与 `uploads/media` 落盘完全归属 Base；Agent 工具涉及图片/视频/音频媒体时，统一通过 Base 内部工具接口完成落盘与 URL 生成，Agent 容器无需挂载 `./uploads`。

### 4.4 Base 侧非 Agent `@Cron` 调度依赖发现（重要）
- 当前 `ScheduleModule.forRoot()` **仅在 `src/agents/agents.module.ts:35` 注册**。
- Base 保留模块中共有 **5 个服务 / 6 个 `@Cron`** 依赖它运行：
  - `src/ai-generation/generation-poller.service.ts:35`（每 10s 轮询视频任务）
  - `src/auth/browser-sessions.service.ts:332`（每日 03:20 清理过期浏览器会话）
  - `src/stock-alerts/stock-alerts.service.ts:110`（每分钟价格监控）
  - `src/stock-signals/stock-scan-retention.service.ts:22`（每日 00:10 清理旧扫描）
  - `src/stock-signals/watchlist-cron.service.ts:35,40`（交易日 10:00 / 14:50 观察池评估）
- **迁移要求**：Gate 1/7 拆分时必须在 Base `AppModule`（或独立调度注册处）保留 `ScheduleModule.forRoot()`，确保 Gate 7 移除旧 `AgentsModule` 后 Base 定时任务不中断（见 `ADR-009`）。

## 5. 待维护者在 Gate 5/6 前提供的生产信息缺口

以下信息在 Gate 0 严禁读取或连接生产，须由维护者在 Gate 5（演练）/ Gate 6（切流审批）前提供脱敏版本：

1. **生产认证开关与来源配置**：`WEB_SESSION_ENABLED`、`LEGACY_JWT_ENABLED`、`AUTH_ORIGIN`（及是否启用 `WEB_SESSION_ALLOW_LOCAL_HTTP`、`CORS_ORIGINS`）。
2. **脱敏生产库结构与数据规模**：
   - 13 张迁移表及核心 Base 关联表的 `SHOW CREATE TABLE`（核对真实字符集、排序规则、FK 名称、`DATETIME(6)` 精度、历史遗留列如 `agent_configs.mcp_servers`）。
   - 各迁移表行数、总数据/索引字节数、`agent_checkpoints.checkpoint` / `messages.content` / `skills.package_files` 的 P99 大小（用于 Gate 5 等效规模演练与测算真实停写窗口）。
3. **实际生产 Nginx 配置**：现有 `server`、`location` 顺序（核实是否存在 `^~ /api/` 阻塞正则分流）、SSL/代理超时、`/uploads` 与 DSH/统一认证配置。
4. **存量 `stdio` MCP 与内网渠道清单**：生产 `mcp_servers` 中 `type='stdio'` 的命令与依赖清单（不含密钥），以及 `ai_channels` 中是否有指向内网/私网地址的 `baseUrl`（需提前配置显式运维 allowlist）。
