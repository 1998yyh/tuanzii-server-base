# 变更记录

## 2026-12-30 — 循势观察池日线缓存、收盘采集与移除后回收

- 在 `feat/watchlist-daily-cache` 分支开发。历史日线不稳定时需要保留可核验的行情，区分等待收盘、过期结果和历史缺口，同时避免重复请求或用户移除后长期占用空间。
- `docs/plans/2026-12-30-watchlist-daily-cache.sql`、`src/stock-signals/entities/watchlist*.ts` 和 `watchlist-daily.store.ts` 增加代码索引、按股票共享的日线和回收状态。`watchlist.service.ts`、`watchlist.controller.ts` 事务化增删，成功移除后清除对应的个人涨幅。最后一人移除后停止采集，保留 30 天，重新加入时复用，00:20 复核后级联清理。
- `stock-performance.service.ts`、`watchlist-return.ts`、`watchlist-daily-{access,prices}.ts`、`watchlist-trading-days.ts`、`ths-daily.ts` 增加读取、跨用户请求合并、分来源退避、增量抓取、连续性与复权批次校验。原 JWT 权限和 B/S 日期规则保留。`GET /api/stock-watchlist/returns` 兼容原字段，新增可选 `dailyState` 和单独标识的 `eastmoney-trends` 未复权收盘。
- `stock-market.module.ts`、`stock-signals.module.ts` 和 `watchlist-daily.jobs.ts` 在上海交易日 15:10、17:10 按代码补齐。缺少历史日线时从当前可核对的完整分时开始保存，复用分时接口并发和退避。此次改动不创建全市场扫描。更新 `README.md` 和 [缓存、迁移与回退说明](docs/plans/2026-12-30-watchlist-daily-cache-impl.md)。
- `test/stock-signals` 股票专项 21 套件 250 项、Jest 全库 100 套件 1,138 项通过。新增日线访问、价格校验、定时、存储和交易日历五个文件的行覆盖率为 97.4%。`pnpm typecheck`、`pnpm build`、变更文件 ESLint 零警告、全库 ESLint 错误检查通过。开发测试使用隔离行情，未触发生产扫描或修改线上数据。
- `scripts/watchlist-daily-smoke.cjs` 在本机隔离的 MySQL 8.0.46 上用上海与 UTC 两种应用时区验证通过。测试以旧观察池建表语句准备数据，重复执行新迁移，覆盖存量用户、增量复权、三天完整分时落库、两人依次移除、29 天保留、满 30 天复核清理、并发重加及批量入池按代码回收。未回放与本任务无关的旧迁移。
- 无新增运行依赖或环境变量。先发布能识别未复权收盘的循势前端，后端现有部署流程先运行 `scripts/run-migrations.sh` 再启动应用。历史价格表从空表开始，旧缺口依赖上游恢复。交易日历覆盖 2026 和 2027 年，任务按现有单实例部署。回退时先恢复旧后端，再恢复前端，保留新增表、索引和迁移记录。
- 2026-12-30 合并并推送 `main`。循势前端 `e44d9d0` 上线后，[后端部署 #52692228328](https://github.com/1998yyh/tuanzii-server-base/actions/runs/52692228328) 发布 `0d39818`。迁移只执行一次，存量股票均已登记。核对了两张表、代码索引和级联外键，生产迁移文件及 14 个改动模块的编译结果与本地一致。健康检查通过，观察池涨幅和分时接口在已登录请求中返回 200，访客请求返回 401。
- 生产任务按上海时间自动执行。15:10 取得 3 个完整日线区间和 14 条分时收盘，17:10 腾讯补齐 13 条当日前复权日线。按第二轮的有效清单只读复核，15 个已到计算期的区间均可算至当日收盘，另 7 个等待 B 后首个交易日。两轮任务异常均为 0。东方财富部分请求仍失败。保留期内的股票在移除后无新增写入，满 30 天清理仅在隔离库验证。未手动执行生产任务或增删个人清单。

## 2026-12-30 — 循势个股分时查询与共享缓存

- 在 `feat/stock-intraday` 分支开发。循势需要在 B/S 列表中查看最近交易日的分钟行情，保留正在更新的末点并控制上游访问频率。
- `src/stock-market/dto/market.dto.ts`、`stock-market.controller.ts`、`stock-market.module.ts` 新增登录后只读的 `GET /api/stock-market/intraday?code=600519&interval=10`。`intraday-source.ts` 单次读取东方财富一日分时，校验代码、市场、交易日、时序和价格，区分行情时间与抓取时间。
- `stock-intraday.service.ts` 按代码共享 5、10 或 30 秒的快照并合并在途请求。每个进程最多缓存 500 只、并行 2 只、滚动一秒最多发起 2 次。失败保留原快照并退避，429 暂停整个分时源，403 停止分时取数，排查授权后重启恢复。`README.md` 和 `docs/plans/2026-12-30-stock-intraday-impl.md` 说明接口、兼容性及运维方式。
- 新增 `test/stock-market/stock-intraday.{http,service}.spec.ts`。行情专项 4 套件 49 项、全量 Jest 95 套件 1,097 项通过，`pnpm typecheck`、`pnpm build`、行情模块 ESLint 零警告和全库 ESLint 错误检查通过。本机编译服务读取 600519 的 98 个分时点。另以本地模拟身份连接循势生产构建，读取 000001 的 104 个点，两次打开弹窗仅发起一次上游访问。
- 原 K 线、报价、信号和观察池接口不变。新增依赖、环境配置、数据库迁移均不适用。授权范围和上游可用性需在发布前核实，多实例需另行共享限流状态。先发布后端再发布循势，回退时先恢复前端再撤回本次接口。
- 2026-12-30 合并并推送 `main`。[后端部署 #52669617843](https://github.com/1998yyh/tuanzii-server-base/actions/runs/52669617843) 发布 `defa4be`，生产健康检查通过。`/api` 和 `/xunshi/api` 下的分时接口均对访客返回 401。新容器内以独立进程只读验证行情服务，取得 000001 的 111 个分时点，两次调用只发起一次上游请求。未发起生产扫描或修改真实观察池。

## 2026-12-16 — 循势经价格校验后启用同花顺备用日线

- 分支为 `feature/watchlist-third-source`。东方财富和腾讯曾同时无法提供日线，用户要求核对前复权开收盘后增加第三家来源。
- `src/stock-signals/ths-daily.ts` 按代码、市场和复权模式校验同花顺日线响应，解析 JSON 数据，不执行脚本。只用前复权分片计算，逐日核对历史价格，跳过有复权差异或缺少基准的窗口。当日收盘必须有相符交易日、盘后时间、已收盘状态及成交量。保留出站检查、四路并发，第三源同股串行取数，网关故障可重试一次，共享 5 秒超时。
- `watchlist-return.ts`、`stock-performance.service.ts` 与 `stock-performance.controller.ts` 支持 `source: "ths"`。观察池优先保留原两源有效价格，历史 S 必须精确匹配日期，核对已有入场价。公开涨幅仅收盘后尝试第三源，核对已有的当日收盘报价，不同来源不拼接。
- 核对 600519、000001、600036、000333、000858、601318、600900、002594 共 8 只。服务器运行独立进程，核对 12 月 7 日至 16 日的 64 根日线，开盘、收盘共 128 个价格与开发机原两源按分一致。8 只各 140 根历史样本中发现 000333 部分除息前价格不同。用历史开收盘回放 1,112 组相邻日，649 组通过校验，全部与原两家按分一致，其余 463 组拒绝使用同花顺。
- 新增 `test/stock-signals/ths-daily.spec.ts`，更新 `watchlist-returns.service.spec.ts`。股票专项 16 套件 209 项、全量 87 套件 1,006 项通过，类型检查、ESLint、构建和差异检查通过。验证使用虚构条目，未发起生产扫描或改动观察池。
- 先发布兼容新来源的循势前端，再发布后端。现有字段和两源兼容，依赖、配置、库表迁移不适用。第三方接口可能延迟或返回 502，历史窗口和复权规则限制可用范围。撤销后端提交并重新发布即可恢复旧双源行为。

## 2026-12-16 — 修复循势观察池的当日收盘价

- 分支为 `feature/watchlist-s-close`。在服务器用三只股票的公开行情复现了腾讯前复权日线漏掉当天的问题。收盘后，当天触发 S 的条目显示「无S日收盘价」，持续观察的条目可能仍按昨日收盘计算。
- `src/stock-signals/stock-performance.service.ts` 在观察池查询的截止日为上海当天时留空腾讯截止日。历史 S 日仍指定原日期，保留盘中等待、收盘后按日期匹配和缺失时不冒用其他日期的规则。东方财富请求和公开涨幅查询保持原样。
- `test/stock-signals/watchlist-returns.service.spec.ts` 新增两例回归并校验历史 S 日期参数。旧实现两例均失败，修复后股票专项 15 套件 177 项及全量 Jest 86 套件 974 项通过。类型检查、ESLint、构建和 `git diff --check` 均通过。
- 仅需发布后端。接口字段、依赖、配置和数据结构不变，迁移不适用。行情源尚未更新时仍可能缺失当天日线。回退本次提交并重新发布即可恢复旧请求方式，无需恢复数据。

## 2026-12-07 — 循势观察池距 B 点涨幅

- 任务分支为 `feature/watchlist-b-point-return`。原临时 worktree 的工作文件已消失，Git 没有该功能的提交或暂存改动。本次恢复原 worktree，按循势前端契约补齐服务端实现。
- `watchlist.controller.ts`、`watchlist.service.ts` 与 `dto/query-watchlist-returns.dto.ts` 新增只读 `GET /api/stock-watchlist/returns?ids=...`。每次接受 1 至 50 个条目 UUID，按登录用户和 ID 一起查库，其他账号和不存在的 ID 均省略。
- `watchlist-return.ts` 计算 B 日之后首个有交易日线的开盘至 S 日收盘的区间涨幅。观察中的条目使用最新已收盘日。上海盘中排除当天收盘价；S 日尚未收盘、S 日无日线、行情失败分别给出原因。响应含实际起止日期、价格、来源和前复权标记。
- `stock-performance.service.ts` 复用日线解析、行情源及四路并发限制。先用东方财富，必要时整只切至腾讯前复权日线。相同请求合并并短暂缓存，入池依据、S 状态或交易时段变化后重新计算。对已有公开涨幅接口进行了回归验证。
- 新增 `test/stock-signals/watchlist-returns.{service,controller}.spec.ts`。股票专项 Jest 15 套件、171 项通过，全量 Jest 80 套件、936 项通过。`pnpm lint`、`pnpm typecheck`、`pnpm build` 和 `git diff --check` 通过。以虚构观察条目调用本地编译服务，成功从东方财贷取到 600519 的前复权日线，起点为 2026-11-26 开盘，终点为 2026-12-04 收盘。
- 兼容性与发布顺序：已有接口兼容。依赖、配置、数据库迁移均不适用。功能提交 `75ad058` 已快进合入并推送到 `main`。后端部署成功后再推送循势前端。[后端部署记录](https://github.com/1998yyh/tuanzii-server-base/actions/runs/47808073161)
- 线上验收通过。经循势入口匿名查询涨幅返回 401，公开历史日期返回 200。使用虚构观察条目调用线上容器的计算服务，经腾讯前复权日线取得 600519 从 2026-11-26 开盘到 2026-12-04 收盘的涨幅。全程未触发生产扫描或修改真实观察池。
- 风险与回退：行情缺失或历史窗口被截断时返回空涨幅及原因。接口只读，回退代码即可，已登记的观察池和 S 信号无需数据恢复。

## 2026-11-09 — 新数据扫描后联动观察池 S 状态

- 分支：`feature/scan-watchlist-evaluation`，基于 `origin/main`，临时 worktree 隔离，保留原主目录未提交媒体改动。
- 背景与目标：忽略缓存重扫已取得新 S 后，观察池仍需等定时检查；要求扫描成功后即时核对。
- 具体变更及文件：`stock-signals.service.ts` 在新数据落库后评估成功代码的观察项，异步任务评估完成后才标记 done；新增 `evaluate-watchlist.ts` 抽取共享规则，`watchlist.service.ts` 委托调用；更新股票 Service/历史回归、README 和 `docs/plans/2026-11-09-scan-watchlist-evaluation.md`。循势配套同步扫描后的个人观察池状态。
- 影响范围：指定代码和全市场扫描的新取数；缓存命中、全失败不触发，部分失败只评估成功代码。B/S 日期规则、已触发锁定、用户归属条件更新与原检查入口保持一致，不额外抓历史。
- 验证方式与实际结果：股票专项 11 套件 / 134 项、全量 Jest 76 套件 / 899 项及 pnpm lint/typecheck/build 通过。新回归覆盖新 S、缓存、部分/全部失败、落库失败和异步完成时序；前端 7 项测试、Lint、构建、完整隔离浏览器回归通过。部署后以线上编译 Service 配合替身 Repository/扫描源验证强制重扫触发 S、缓存不评估；未调用真实生产扫描或写入真实观察池。
- 兼容性、迁移与操作：无新增接口字段、实体、依赖、配置或 DDL，迁移不适用；先发布后端再发布循势前端。已推送并合入 main，后端 [Actions 42574960723](https://github.com/1998yyh/tuanzii-server-base/actions/runs/42574960723) 成功，随后循势前端发布成功；没有新增 DDL。
- 风险与回退：增加观察池数据库评估耗时；评估失败不提前发布 done。回退本次代码恢复旧联动时机，已确认 S 状态不会自动撤销，须保留真实业务记录。

## 2026-10-29 — 补齐评论成功报备通知过滤

- 分支：`fix/diary-comment-notices`；基于origin/main，临时worktree隔离开发，原目录未提交媒体改动保留。
- 背景与目标：用户发现「分享评论报备」仍进入日记。首版仅按「分享前评论检查」过滤，漏掉插件comment.mjs在评论发送成功后产生的「分享评论报备」「自主发言报备」两个固定标题。
- 具体变更及文件：日记Service用集中标题名单过滤三类评论流程通知；reason沿用“标题+通知不写入日记”，原检查标题响应兼容。Webhook Swagger、README、CLAUDE和实现说明同步；Service/HTTP逐标题回归覆盖空白、认证、DTO、非空正文、不入库及普通日记/待审回复不误伤。
- 影响范围：仅评论流程通知的日记入库，保留DSH检查、暂缓、分享与自主评论动作；无插件、密钥、数据库结构或其他模块变更。按用户截图的标题、时间及报备标识精确定位并删除1条历史报备，未清理其他日记。
- 验证方式与实际结果：日记模块3套件/61项、全量73套件/835项Jest及lint/typecheck/build/git diff --check通过；测试使用Mock Repository与隔离HTTP。历史截图条目已在事务中精确删除并核对不存在。部署验收结果见本任务PR及GitHub Actions记录。
- 兼容性与迁移：无依赖、环境、实体、DDL或前端运行代码变化。名单精确匹配、不按正文或模糊“报备”过滤；未列入名单的待审回复保持原行为。
- 风险与回退方式：插件新增或更名通知标题时需同步核对分类，不能假定所有notify都是日记；撤销本次新增名单项并通过GitHub Actions发布即可恢复报备入库，不补写已忽略消息。代码经PR合入main后自动部署，记录提交时尚未发布；合成通知验收必须先用禁止写入的替身Repository验证部署代码，再调用Webhook，以免旧版本产生测试日记。临时worktree和本地任务分支在合并后清理。

## 2026-10-29 — 分享前评论检查通知不进入日记

- 分支：`feat/diary-notice-filter`；基于origin/main，在临时worktree开发，原工作区未提交媒体改动保留。
- 背景与目标：DSH将评论检查的暂缓通知通过日记共用Webhook投递，用户要求保留检查、仅阻止此类系统通知进入日记。
- 具体变更及文件：日记Service在正文有效后按trim后的完整标题「分享前评论检查」过滤，不调用Repository创建/保存；Webhook Controller对忽略结果返回HTTP200及ok/ignored/reason，普通摘要保持HTTP201+ID。Service与HTTP测试覆盖不入库、空正文、相似标题/正文不误伤，以及认证/DTO和正常响应兼容；README、CLAUDE和原实现文档同步。
- 影响范围：仅未来同标题Webhook通知的入库处理；评论检查和暂缓决策继续在DSH执行。已有日记/通知、列表计数、已读状态、其他模块和配置不变，不修改生产数据或插件。
- 验证方式与实际结果：日记模块3套件/48项Jest、全量73套件/822项Jest、lint、typecheck、build与git diff --check均通过。PR #21合并后，[Actions 40830020475](https://github.com/1998yyh/tuanzii-server-base/actions/runs/40830020475)自动部署成功。先用已部署Service与禁止写入的替身Repository确认过滤，再以合成通知验收实际Webhook，返回200/ignored；该合成正文数据库计数前后均0。DSH检查仍开启，匿名日记API401、内部路径404，未读取或修改真实日记内容。
- 兼容性与迁移：无依赖、环境、实体或DDL变更，无数据迁移；插件对HTTP200正常视为推送成功，不需改Webhook地址或密钥。固定通知标题如在插件中改名，需同步调整过滤规则。
- 风险与回退方式：标题相同的自定义推送也会被忽略；保持精确匹配，避免误伤普通正文。撤销Service和Controller改动并通过原GitHub Actions发布即可恢复入库，不补写已忽略通知。用户要求后，PR #21已合入main的944f1c4并完成自动部署；前端仅文档PR #13同步协议。发布记录仅文档提交不重复部署；临时worktree和任务分支在本次文档合并后清理，原主目录未提交媒体改动保留。

## 2026-10-28 — 日记本取消管理员限制

- 分支：`feat/diary-member-access`，基于当前origin/main；继续使用同仓库隔离工作目录，保留原工作区媒体改动。
- 背景与目标：用户明确要求所有已登录账号可使用日记本，保留登录，不以admin角色限制。
- 变更及文件：日记Controller仅保留JwtAuthGuard，删除本模块AdminGuard和Module注册；Swagger说明、README、CLAUDE和实现文档同步。HTTP回归保留真实JwtStrategy，覆盖普通用户列表/单篇已读/全部已读，降级继续访问、账号删除及匿名写操作拒绝。
- 影响范围：仅小肥鱼日记；共享日记和已读状态语义保留，其他模块权限、Webhook私网/密钥、JWT有效期、CORS与synchronize不变。
- 验证：本地lint、typecheck、build及完整73套件/816项Jest通过；[后台Actions 40661018421](https://github.com/1998yyh/tuanzii-server-base/actions/runs/40661018421) 已成功；通过线上Controller元数据只读核对仅有JwtAuthGuard，无AdminGuard。未用真实账号读取日记或写已读。
- 兼容与迁移：无DDL、数据或账号迁移；前后端需配套发布。回退对应两端代码可恢复管理员限制，数据库无变化。
- 发布：[PR #19](https://github.com/1998yyh/tuanzii-server-base/pull/19) 已合并，main提交aeed868通过原GitHub流程发布成功，无新增DDL；配套前端PR #8已合并，正按前端工作流发布。

## 2026-10-28 — 整合小肥鱼日记后台

- 分支：`feat/xiaofeiyu-diary`，基于main；使用同仓库隔离工作目录，原工作区未提交的媒体改动保留。
- 背景与目标：日记后台统一纳入tuanzi-server-base，不另建后台仓库，遵守Nest/TypeORM/MySQL/JWT和现有开发规范。
- 变更及文件：新增 `src/xiaofeiyu-diary/`、镜像 `test/xiaofeiyu-diary/`；AppModule注册；手写 `docs/plans/2026-10-28-xiaofeiyu-diary.sql`；可选密钥写入.env.example；显式离线导入脚本位于scripts；tsconfig.build限定src以维持Docker入口；README、CLAUDE及实现文档同步。
- 影响范围：管理员共享摘要阅读/搜索/分页/已读、本机Webhook接收。复用现有JWT与MySQL，不修改JWT有效期、CORS、synchronize或其他业务。
- 实际验证：lint、typecheck、build、脚本eslint及完整73套件/813项Jest通过（新增39项）；确认dist/main.js存在、离线scripts不进入dist。数据库和HTTP外部依赖均为替身。未执行真实MySQL DDL/导入、Docker/Nginx联调或生产操作。
- 兼容性与迁移：旧整数ID改UUID，列表切换标准page/limit，前端需配套PR；旧Cookie会话不迁移。旧SQLite仅通过默认只读、显式--apply脚本导入，保留原库；无自动导入。
- 风险与回退：Webhook无消息去重，私网直连仍必须密钥，公网及所有API别名需阻断内部入口；MySQL和线上路由需发布验收。回退保留新表和旧备份，不自动倒退DDL/数据；前后端版本须协调。
- 交付：功能分支和PR，未合并main，未触发部署、未修改生产推送或数据。[后台 PR #17](https://github.com/1998yyh/tuanzii-server-base/pull/17) 与 [配套前端 PR #3](https://github.com/1998yyh/xiaofeiyu-diary/pull/3) 已创建。隔离SQLite夹具通过导入CLI的默认只读检查，未连接MySQL；额外覆盖共享5mb解析上限下日记256KiB限制。具体实现与后续操作见同日实现文档。
