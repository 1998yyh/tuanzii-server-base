# 单股 B/S 信号区间查询实现记录

日期：2026-12-01。前后端分支均为 `feature/stock-signal-status`（后端隔离工作区：`/tmp/tuanzi-server-stock-status`，基于 `origin/main`）。

## 目标

支持用户输入沪深主板股票名称、简称或 6 位代码，即时判断该股当前处于 B 区间（尚未出现 S）还是已进入 S 区间及已 S 多少自然日，并展示近期 B/S 历史信号节奏。

## 新增接口与契约

1. `GET /api/stock-signals/stocks?q=<keyword>&limit=<1..30>`（公开只读）
   - 在 `STOCK_LIST`（3044 只沪深主板非 ST 股票）内检索，按代码精确 → 名称精确 → 代码前缀 → 名称前缀 → 包含匹配排序；支持 `sh`/`sz` 前缀和去除 `XD`/`XR`/`DR` 除权除息前缀。
   - 响应：`{ items: Array<{ code, market, name }> }`。

2. `GET /api/stock-signals/status?query=<nameOrCode>&refresh=<true|false>`（公开只读）
   - `query` 支持 6 位主板代码（含可选 `sh`/`sz` 前缀）、精确名称或唯一模糊名称；多重模糊匹配返回 400 并给出示例，非主板代码返回 400，未找到返回 404。
   - 复用 `SinaScannerService.fetchHistory` 读取完整历史信号，按上海日期 `asOfDate` 过滤未来日期并按日期升序分析：
     - 最新值为 `'1'` → `interval: 'B'`
     - 最新值为 `'0'` → `interval: 'S'`
     - 最新值为其他合法值（如 `'2'`） → `interval: 'OTHER'`（如实返回原始值，不伪装成 B/S）
     - 无历史事件 → `interval: 'NONE'`
   - 返回 `daysInInterval`（上海自然日差值，当日触发为 0）、`latestBDate`、`latestSDate`、`previousEvent`、`previousCycleDays`、`firstEventDate`、`totalEvents` 及倒序最近最多 20 条 `recentEvents`。
   - 按 `code:asOfDate` 做 60 秒内存缓存并合并并发请求，`refresh=true` 绕过缓存；上游失败抛出 503。纯只读，不写库、不改观察池。

## 涉及文件

- `src/stock-signals/dto/query-stocks.dto.ts`
- `src/stock-signals/dto/query-stock-status.dto.ts`
- `src/stock-signals/stock-status.service.ts`
- `src/stock-signals/stock-status.controller.ts`
- `src/stock-signals/stock-signals.module.ts`
- `test/stock-signals/stock-status.service.spec.ts`
- `test/stock-signals/stock-status.controller.spec.ts`

## 验证

- 股票专项 Jest：13 套件 / 155 项通过；全量 Jest：78 套件 / 920 项通过。
- `pnpm typecheck`、`pnpm lint`、`pnpm build` 全部通过。
- 只读实测编译产物查询 `贵州茅台(600519)`、`浦发银行(600000)`、`华电辽能(600396)`，准确返回 B/S 区间、自然日数与近期历史。未修改原 `../tuanzi-server-base` 主目录未提交文件，未部署。
