# Gate 0 测试与构建基线（Test Baseline）

> 执行日期：2026-12-14 | 分支：`migration/agent-server-split` | 基线提交：`df39c5df71d64ea6485ea4480075e95fcbd2ec7e`
> 运行环境：macOS，Node `v22.22.0`，`pnpm 10.32.0`

## 1. 环境预检与发现

首次执行 `pnpm typecheck` 与 `pnpm test -- --runInBand` 时遇到本机 `node_modules/.bin/*` 历史路径偏移（shim 内硬编码的相对回溯层级多出 1 层，导致解析出 `/Users/hao.yang/Users/hao.yang/...`）。经执行离线锁文件对齐命令修复 bin shims 后（**未修改 `package.json`、`pnpm-lock.yaml` 或任何源码，未联网**），全部构建与测试命令均正常通过。

同时确认：在 `pnpm 10.32.0` 下，`pnpm test -- --runInBand` 会将字面量 `--` 透传给 Jest，正确参数转发命令为 `pnpm test --runInBand`。

## 2. 执行命令与结果汇总

| 序号 | 执行命令 | 退出码 | 耗时 | 结果摘要 |
|---|---|---|---|---|
| 1 | `pnpm typecheck`（修复前） | `1` | <1s | `MODULE_NOT_FOUND`：`node_modules/.bin/tsc` shim 路径偏移（双 `/Users/hao.yang`） |
| 2 | `pnpm test -- --runInBand`（修复前） | `1` | <1s | 同上，`node_modules/.bin/jest` shim 路径偏移 |
| 3 | `HUSKY=0 pnpm install --frozen-lockfile --offline` | `0` | ~2s | Lockfile is up to date；离线重建 `.bin` shims，零文件改动 |
| 4 | `pnpm typecheck` | `0` | ~3s | `tsc --noEmit` 零错误 |
| 5 | `pnpm build` | `0` | ~4s | `nest build` 编译成功输出至 `dist/` |
| 6 | `pnpm test --runInBand` | `0` | 21.708s | **Test Suites: 80 passed, 80 total；Tests: 940 passed, 940 total；Snapshots: 0 total** |

## 3. 测试覆盖明细

- **总测试套件**：80（通过 80 / 失败 0 / 跳过 0）
- **总测试用例**：940（通过 940 / 失败 0 / 跳过 0）
- **既有失败详情**：无（全部 80 个本地单元测试套件均不依赖外部生产 DB 或真实 AI 渠道，全部通过）。
- **未运行项说明**：`scripts/guanlan-smoke.cjs` 需要本地隔离 MySQL 8 实例（`guanlan_test*`）；本机未安装 MySQL / Docker，故 Gate 0 未运行真实 MySQL 冒烟脚本，已在 `schema-manifest.json` 中标记 `isolatedMysqlChecked: false`。

## 4. 基线结论

源仓库在基线提交 `df39c5df71d64ea6485ea4480075e95fcbd2ec7e` 上类型检查、构建与全部 940 个单元测试 100% 通过，无既有失败。Gate 1 及后续阶段任何回归均可以此为严格零退化基线。
