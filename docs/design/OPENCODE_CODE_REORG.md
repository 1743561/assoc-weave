# OpenCode 代码重组映射（详版）

> 配套 [OPENCODE_HANDOFF.md](../OPENCODE_HANDOFF.md)，2026-12-29。**目前只提建议，没有改代码。**  
> 基线以交接文档为准：交办冻结快照 `npm test` 741/741、`src`/`test`/`design` = 52/62/59；**写作时 latest 已为 749/749、37[x]/8[~]/0[ ]、53/63/62**，`src/services` 24→25（新增 `x08-sampling.mjs`）、`scripts` 4→5（新增 `x08-sample.mjs`）（并行 lane 在推进；以读时 task 头 + 实跑为准）。写时 `design/x-06-p1-matrix.md` 的 M0-08/M0-09/X-08 仍是旧 [ ]，x-audit 正在同步；状态以 task v1.1 为准。无 git 仓库。

## 0. 原则与验收

- **只做不改变行为的移动/拆文件**；不同时改逻辑、删别名、改常量、刷新旧报告。
- 无 git：先对整个 `associative-memory` 做**副本快照**（放到工作区 `_backup/` 或工作区外，别复制进项目测试会扫描的路径），记文件清单哈希。每阶段结束对比与跑全量测试。
- 冻结基准是 741 tests/pass、0 fail/skip；写时实跑 749。每批都先 `cd associative-memory && npm test`，要求 exit 0 且 0 fail/skip/todo；如测试数变化只能来自预期新增用例。回退时整批回退，不夹带其他改动。
- 保持 `node:test` 可发现（文件名 `*.test.mjs`）、`test:core` 的硬编码路径、`isolation.test.mjs:231-243` 的临时 SQLite 白名单以及 scripts harness 的相对路径。改路径前先更新调用方/白名单，不能“改完再看”。

## 1. 目标结构与边界

```text
associative-memory/src/
  index.mjs                         # 只导 core；不扩为全仓 barrel
  core/                             # 纯规则，无 I/O/环境时钟（保持不动）
  contract/                         # contract-shape + loader + fake/stub（测试探针）
  storage/                          # sqlite + repository
  indexer/                          # FTS5 派生索引 + scheduler
  telemetry/                        # collector + metrics
  ui/                               # 本地 settings server/page
  services/
    write/                          # 写入门、confidence、敏感卡
    recall/                         # recall、projection、mode/association/inquiry
    lifecycle/                      # decay、touch、encounter、contradiction、evidence
    governance/                     # control/settings/cleanup/consolidate/audit/指标
    transfer/                       # transfer-service
  provider/
    index.mjs                       # 只导 createAssociativeMemoryProvider + 稳定常量
    associative-memory-provider.mjs        # create + registerConsumer 装配
    handle.mjs                      # 薄合同门面
    internal/
      write.mjs
      recall.mjs
      lifecycle.mjs
      governance.mjs
      transfer.mjs
    session-gate.mjs
    projection-runtime.mjs
    maintenance-scheduler.mjs
    recall-bridge.mjs
```

`src/index.mjs` 继续是唯一的顶层公共 barrel，只重导出 `core/*`；`services` 不设总 barrel。各 domain 的 `index.mjs` 只列该域稳定 API；`provider/index.mjs` 只 re-export `createAssociativeMemoryProvider`（及确定不在变的 ID/常量）。内部路径保持直接相对 import，避免把 provider/private 出口全暴露成公共 API。

**合并候选**：不建议整并业务 service 文件（会打散门禁/职责）；唯一适合考虑的是把逐文件复制的纯 guards（冻结快照 `isNonEmptyString` 15 处、`isPlainObject` 22 处）抽到单一内部模块（例如 `src/internal/guards.mjs`，不放进公共 barrel）。先逐份确认实现语义确实相同（尤其原型/判空），再以单独一批改动；不夹在 move 批中，更不要先改 `core` 的零 I/O 边界。

## 2. Phase 1：barrel/文档（不动行为）

1. 新增 `src/provider/index.mjs`，只重导出 `createAssociativeMemoryProvider` 与确认稳定的常量；不要从 `src/index.mjs` 再导 provider。
2. 可新增一份简短的模块地图（或用本目录文档）；不修改旧 gate 报告/矩阵/证据。
3. 验收：无源码逻辑变动；`npm test` 全绿；`src/index.mjs` 仍只导出 8 个 core 模块。

## 3. Phase 2：拆 `provider/handle.mjs`

目标：`handle.mjs` 只保留合同门面和跨域编排；功能代码放 `provider/internal/`。下表的行号是冻结快照的**范围索引**，不是机械切割线，以函数所属的闭包/依赖簇为准。

| 现有 handle 片段（约） | 目标 |
|---|---|
| `status` 355~374、Session 绑定 378~414、`recall/read` 419~510、`write` 2090~2242、`update` 2418~2477、`project/ingest` 2479~2500、`consolidate` 2503~2705、`transfer` 2706~2780、`dispose` 2766 附近 | 留在 `handle.mjs`，只做转发/合同形状；`project/ingest` 占位、`update` 仅 pin/unpin 的现状先保持 |
| `projectForStep` 611 起、projection/association 回调 520~610、association 924~1090、inquiry/transport 2243~2318、index search 2034~2082 | `internal/recall.mjs` |
| `write` 下的 action 路由/落盘前校验 2151~2242 | `internal/write.mjs`（与 `write-service`/`control` 的接口保持） |
| `curiosity_touch` 739~923、自动维护 1233~1499、contradiction 1500~1602、evidence 1603~1726、encounter sweep/inbox 1727~1792、2319~2413、index run/rebuild 1807~1850 | `internal/lifecycle.mjs` |
| cleanup/export/backup 1091~1232、index/metrics reads 1851~2033、control/settings 暴露、consolidate 2503~2705、anchor pin/unpin/安全通知 2781~2824 | `internal/governance.mjs`；同一 domain 内按函数簇可再分小文件 |
| transfer six steps/status/rollback 2706~2780 | `internal/transfer.mjs` |

**必须保持的接线语义：**

- `handle.mjs:2826` 的顶层枚举形状、11 个合同方法 + `manifest`、`handle.transfer` 六个合同方法；`handle.internal` 仍在 `:2848` 为非枚举只读对象，全部键/别名不改（有大量 snake/camel/旧名）。
- `associative-memory-provider.mjs:464-475` 把每个 handle 的 `gate.authorize` 包成 transfer-frozen 检查，`rawGateAuthorize` 仍供 transfer 服务使用；不要拆散或复制 gate。每次入口重验、global pause、disposed、owner:desk、session generation/epoch 逻辑不能改顺序或绕过。
- handle 闭包中的 `state`、epoch、turn/projection 状态、maintenance/index scheduler、association/touch service 等必须**每 handle 一份**；子模块只接收依赖，不要新建第二套或模块级单例。
- `__debug` 仍不可枚举；不要为了拆文件改变错误回包形状、字段、别名、对象冻结。拆完用现有 provider/ownership/integration/e2e 测试做行为网。
- 不改变 `project/ingest` 占位与 `update` 的 pin/unpin 边界（这是 M0-08 记录的已知边界，留给专门任务）；不为图省事补写未设计功能。

## 4. Phase 3：services 分域

建议的域映射（文件多不放行为改动，按域分批 move + 改 import；旧路径不要留两份实现）：

| 目标域 | 现有 service 文件（冻结快照 24 个；写作时 25 个，含新增 `x08-sampling`） |
|---|---|
| `write` | `write-service`、`confidence`、`sensitive-card` |
| `recall` | `recall-service`、`projection`、`mode-router`、`association-service`、`inquiry-service`、`dnm` |
| `lifecycle` | `curiosity-decay`、`touch-service`、`encounter-service`、`encounter-limit`、`contradiction-service`、`evidence-lifecycle` |
| `governance` | `control-service`、`control-flags`、`settings-service`、`cleanup-service`、`consolidate-service`、`shared-policy`、`anchor-safety-notice`、`self-recall-sampling`；`x08-sampling` 待 lead 确认归属（research 可另建小域） |
| `transfer` | `transfer-service` |

接入注意：`indexer/(indexer,scheduler)`、`telemetry`、`ui`、`storage`、`core`、`contract` 不在 services 移动范围。`src/services` 内部的 import 与 `provider`/`indexer`/`telemetry`/`ui` 的 import 都要同批修正。旧相对路径删干净，防止 imports 指向副本。移动后运行 `npm test`。

## 5. Phase 3B：测试分层（单独一批，先别做）

建议目录及例子（只是分类，不要求按此重命名测试标题）：

| 目标 | 例子 |
|---|---|
| `test/unit/` | `write-gates`、`lifecycle`、`encounter`、`idempotency`、`confidence`、`mode-router`、`shared-policy` |
| `test/contract/` | `contract`、`m0-06-shared-probe`、`m0-07-pretool-probe`、`m0-08-signatures-probe` |
| `test/integration/` | `schema`、`repository`、`write-service`、`provider-*`、`recall*`、`indexer`、`control-*`、`settings-*`、`metrics-*` |
| `test/e2e/` | `m1-exit.e2e`、`m15-exit.e2e` |
| `test/regression/` | 冻结快照的 13 个 `bug-hunt-*` |
| **留在 `test/` 根（不搬）** | `isolation.test.mjs`：它用 `import.meta.url` 的上一级定位 `ROOT`；放进子目录会失效 |

移动测试的硬约束：

1. **不要和源码移动同批**。先确认所有测试名、assert、fixture/temp 清理不变。移动后修正 import 深度（`../src` → `../../src`）。
2. `isolation.test.mjs:231-243` 的 tempSqliteTests 是写死的 `path.join(TESTS, ...)`；它还会遍历 `test/` 并检查所有文件的写 API/时钟。移动相关测试时同批更新路径白名单；不要顺带放宽规则。`package.json:13` 的 `test:core` 四文件路径也要更新。
3. `scripts/*harness*` 与 design 里的复现脚本依赖相对路径；别移动/重命名它们，或先更新所有 references。
4. 每次只移动一个测试类别（先 unit），全量 `npm test` 通过后再下一类；无 git 时保留备份作对比。

## 6. 明确不要动

- `src/core` 的零 I/O/无环境时钟、纯规则导出，`src/index.mjs` 的 core-only 定位。
- `migrations/001_initial.sql` 的 16 表 canonical 语义与 `002_cleanup_forget.sql` 的清理语义；不得重建/降表数量。
- `owner:desk` 的每个入口重验、literal channel 检查、shared fail-closed 边界与测试缝。
- `manifest`、`handle` 的 11 个 fish 方法 + `transfer` 6 个方法、`contract-vector.json`（含 M0-08 冻结字段）与 M0-06…08 漂移测试。
- `recall.files`（fish 1.3.5 `memory-provider.js:341-344` 实际读取）、`hits/gaps/errors` 的既有形状。
- 旧 gate 报告、矩阵、证据 JSON/CSV、旧 repro（含已知 exit 1 的 `bug-hunt-m1-round1-repro.mjs`）；不靠修改旧证据“变绿”。
- `isolation.test.mjs:231-243` 白名单、`scripts` harness 路径；先不要移动测试。

## 7. 每次改动后的检查单

- [ ] `npm test` exit 0，0 fail/skip/todo；记录实际 tests/pass 数与起点差异。
- [ ] 没有复制出第二份同名实现；旧 import 路径全部更新；没有新增依赖/网络/定时器。
- [ ] `src/index.mjs` 未被扩成整仓 barrel；`handle` 的枚举键、`internal` 别名、错误形状未变。
- [ ] test:core/contract/schema 等 package scripts 仍能按新路径跑通；isolation 的写白名单未意外放宽。
- [ ] 新增证据写新文件（最好新文件名/新报告），旧 gate 报告与冻结快照不改。
