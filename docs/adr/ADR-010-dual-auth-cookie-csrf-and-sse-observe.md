# ADR-010: 双协议用户鉴权（Cookie + CSRF + SSE 30s `observe` 与 Bearer JWT）及 `identity:seed` 身份

- **状态**：已确认（修订原迁移方案 §4.1）
- **日期**：2026-12-14
- **关联阶段**：Gate 1 / Gate 2 / Gate 3

## 背景与问题

Gate 0 源码盘点（`src/common/guards/jwt-auth.guard.ts:16-31`、`src/auth/browser-sessions.service.ts:38-340`）发现，源仓库已实现统一浏览器会话认证，而原迁移方案 §4.1 仅描述了 Bearer JWT 通过 `GET /api/auth/profile` 验证：

1. 当前 `JwtAuthGuard` 采用**严格双协议分流**：
   - 若请求**未提供 `Authorization` 头**，且 `WEB_SESSION_ENABLED=true`，且携带合法会话 Cookie（生产 `__Host-tuanzi_session`，本机调试例外 `tuanzi_dev_session`）：走 `BrowserSessionsService.authenticate(request)`，强制校验 `Origin === AUTH_ORIGIN`、`Sec-Fetch-Site !== 'cross-site'`，写方法强制校验 `X-Tuanzi-Csrf`（HMAC-SHA256）；随后调用 `BrowserSessionsService.observe(request, response)`，每 **30 秒**重新校验会话是否过期/撤销/`authVersion` 变化，失效或用户主动退出时立即 `response.end()` 断开已建立的 SSE 长连接。
   - 若请求**明确提供 `Authorization` 头**，或未启用/未携带 Cookie：当 `LEGACY_JWT_ENABLED === 'false'` 时直接返回 401「请通过统一登录入口登录」；否则走 `JwtStrategy` 验签并查库返回用户。
2. `SkillsService.onApplicationBootstrap` 在无终端用户请求上下文时需查询管理员 ID 以初始化内置 Skill，不能冒用普通请求 `actor_user_id`。

## 决策

修订迁移方案 §4.1，确立 Agent 与 Base 间的**双协议用户鉴权 + 独立系统初始化身份**契约：

### 1. 新增 Base 内部用户鉴权端点 `POST /api/internal/agent/v1/identity/authenticate`
- 调用认证：需合法 Agent 服务 JWT（RS256，scope: `identity:authenticate`）。
- 请求负载（Agent 从入站客户端请求提取的最小认证上下文，不透传无关头或 body）：
  - `method`: 原始 HTTP 方法（用于判断是否安全方法及是否强制 CSRF）
  - `authorization?`: 原始 `Authorization` 头（若客户端提供）
  - `cookie?`: 仅提取目标会话 Cookie 值（或 `Cookie` 头中对应名称条目，不记录日志）
  - `origin?`、`secFetchSite?`、`csrfToken?`（即 `X-Tuanzi-Csrf`）
  - `touch`: `boolean`（首次请求 `true`，SSE 保活复检 `false`）
- Base 执行逻辑：**100% 复用现有 `JwtAuthGuard` / `BrowserSessionsService.authenticate` / `JwtStrategy` 决策树与开关（`WEB_SESSION_ENABLED`、`LEGACY_JWT_ENABLED`、`AUTH_ORIGIN`、`AUTH_CSRF_SECRET`）**：
  - 明确带 `Authorization` 时绝不回退 Cookie；
  - `LEGACY_JWT_ENABLED=false` 时拒绝 Bearer JWT 并返回相同 401 文案；
  - 浏览器 Cookie 模式严格执行 `Origin`、`Sec-Fetch-Site`、`X-Tuanzi-Csrf` 与 `authVersion` / 过期 / 闲置期校验；
  - 响应头附 `Cache-Control: no-store`，仅返回最小投影 `{ actor: { id, role, username }, authMethod: 'browser_session' | 'bearer_jwt', sessionId?: string }`。
- 失败语义（Fail Closed）：
  - 401（登录失效/未登录/已禁用旧 JWT）与 403（来源或 CSRF 校验失败）按原状态码与中文文案透传给客户端；
  - Base 不可达或超时返回 503，绝不放行。

### 2. Agent 侧 SSE 30s 会话失效断流（对齐 `BrowserSessionsService.observe`）
- 当 `authMethod === 'browser_session'` 且当前响应为 SSE 长连接（`POST /api/conversations/:id/messages?stream=true`、`POST /api/stock-research/conversations/:id/messages`）时：
  - Agent 的鉴权 Guard 启动 `30_000ms` 周期定时器（`timer.unref()`，在 `response.once('finish' | 'close')` 清理）；
  - 每次触发向 Base 调用 `identity/authenticate`（`touch: false`，仅做会话有效性复检，不刷新 `last_seen_at`）；
  - 一旦返回 401/403（会话过期、单设备撤销、`logout-all` 递增 `authVersion`），立即中止当前 `AbortController` 并 `response.end()` 断开 SSE 流；
  - 若 Base 临时 5xx/网络抖动，连续失败达到阈值（默认 2 次，即 ≤60s）后 fail-closed 断流并记录告警。
- Nginx 分流配置必须透传 `Cookie`、`Origin`、`Sec-Fetch-Site`、`X-Tuanzi-Csrf` 与 `Authorization` 头至 Agent。

### 3. 独立的 `identity:seed` 系统初始化身份
- `SkillsService` 启动初始化内置 Skill 时，使用独立服务 JWT scope `identity:seed`（不携带终端用户 `actor_user_id`，设 `sub: 'agent-service-bootstrap'`）调用 `GET /api/internal/agent/v1/identity/seed-admin`。
- Base 仅对该单一端点开放 `identity:seed` scope，只返回最小 `{ adminUserId: string | null }`，禁止该 scope 访问任何业务工具、渠道解析或用户数据端点。

## 影响与代价

- 浏览器统一登录用户与存量 Bearer JWT 客户端在迁移前后鉴权、CSRF 防护、SSE 退出断流体验完全一致。
- SSE 浏览器会话每 30 秒增加 1 次轻量私网 HTTP 复检（同宿主机回环/私网 <5ms），可控且保持 Base 为唯一会话权威源。
