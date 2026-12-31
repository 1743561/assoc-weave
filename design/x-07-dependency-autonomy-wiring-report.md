# X-07 第六轮 — `dependency_autonomy` 事件入口与 collector 聚合接入（19 PARTIAL / 0 NOT_WIRED；真实问卷仍待主人）

> 2026-12-30 · 任务行：`../../design/associative-memory-tasks-v1.1.md` X-07（L172 原文见下）；承接 `design/x-07-metrics-closure-report.md`（不改旧报告）。
> 结论：**`dependency_autonomy` 从 `NOT_WIRED` 接为 `PARTIAL`**：有 gated 真实问卷响应入口 + 事件 schema + 有界 collector 聚合；**真实 X-08 baseline/day30 问卷尚未填写，`use` 仍为 `schema_only`，不编造任何数据**。当前 wiring 汇总：**19 PARTIAL / 0 NOT_WIRED**；X-07 任务仍 `[~]`（只余真人问卷数据；工程缺口关闭）。所有验证均为本地/隔离，不是真人研究结果。

## 1. 本轮接入

### 1.1 字典与事件（`src/telemetry/metrics.mjs`）

- `METRIC_DICTIONARY.dependency_autonomy.wiring = PARTIAL`；`use` 保持 `'schema_only'`（定义保留、真实数据未回）；`status` 写明 gated `handle.internal.recordDependencyAutonomy`、bounded per-owner in-memory、latest per sampleId+wave wins、real X-08 responses still pending。
- 事件名直接复用 `dependency_autonomy`（已在 `METRIC_NAMES` / `METRIC_EVENT_NAMES` 白名单）。
- 事件 envelope 新增白名单字段（严格校验，拒绝正文/浮点/越界）：
  - `wave`：enum `baseline | day30`（`METRIC_EVENT_ENUM_VALUES`）；
  - `lessRealContact` / `canRefuse` / `canPause`：整数 `1..5`；
  - `pausedCount` / `refusedCount` / `disconnectedCount`：非负整数；
  - `sampleId` 已有 join-id 字段，事件必须带 sampleId。
- 任何 `gist`/`herWords`/`text` 等正文字段仍被 `validateMetricEvent` 拒绝。

### 1.2 gated 录入入口（`src/provider/handle.mjs`）

- 新增 `handle.internal.recordDependencyAutonomy({ sessionId, context, response })`，别名：`record_dependency_autonomy`、`handle.internal.telemetry.recordDependencyAutonomy`、`handle.internal.dependencyAutonomy.{record,submit}`。
- 门禁：必须显式 `sessionId` + Session Gate（owner:desk、已绑定、enabled、未 paused）+ 非 global paused；disposed 拒绝；无 telemetry collector 返回 `UNAVAILABLE`。
- 响应先过 `src/services/x08-sampling.mjs` 的纯 `validateDependencyAutonomyResponse`（metric/wave/sampleId/at/三个 1..5 序数/counts 非负整数）；非法响应返回 `INVALID` + `errors`，不发事件、不写入任何东西。
- 成功只向 per-owner in-memory collector 发一条 `dependency_autonomy` 事件（`at` 用响应自带 ISO 时间；字段仅 `sampleId/wave/lessRealContact/canRefuse/canPause/pausedCount/refusedCount/disconnectedCount`）；返回 `{ok:true, recorded:true, metric, sampleId, wave}`。
- **不写 canonical 行、不写审计、不持久化**（重启丢失）；不引入定时器/依赖；不改 16 表 schema。

### 1.3 collector 聚合（`src/telemetry/collector.mjs`）

- 新增有界 Map：key = `${wave}\u0000${sampleId}`，`TELEMETRY_DEPENDENCY_AUTONOMY_CAP = 512`，FIFO 淘汰最旧；**同 (wave, sampleId) 重复提交覆盖旧值、不双计**。
- `summary.dependencyAutonomy = { total, byWave: { baseline, day30 }, observationOnly: true }`；每波 `{ n, lessRealContactMean, canRefuseMean, canPauseMean, counts:{paused,refused,disconnected} }`；`n=0` → 三个均值为 `null`，计数为 0（不把 0 样本当成功）。均值保留 6 位小数，与 `summarizeDependencyAutonomy` 同口径的均值/合计；`observationOnly: true`，不宣称“更自主”。
- `window.summary` 由同一 accumulator 对窗口事件重算，口径一致。

## 2. 验证

| 命令 | 结果 |
|---|---|
| `node --test --test-concurrency=1 --test-isolation=none test/x07-dependency-autonomy.test.mjs` | **4 / 4 pass**（新增） |
| `node --test --test-concurrency=1 --test-isolation=none test/x07-metrics-closure.test.mjs` | **5 / 5 pass**（wiring 断言更新为 dependency_autonomy PARTIAL/schema_only + 事件名） |
| `node --test --test-concurrency=1 --test-isolation=none test/metrics-fixture.test.mjs` | **17 / 17 pass**（PARTIAL 清单加入 dependency_autonomy） |
| `node --test --test-concurrency=1 --test-isolation=none test/telemetry-wiring.test.mjs` | **8 / 8 pass** |
| 全量 `npm test` | **778 / 778 pass，0 fail，0 skipped**（2026-12-30，778 = 原 766 + 4 + 4 + 4） |

新增测试场景（`test/x07-dependency-autonomy.test.mjs`）：

1. 字典 `wiring=PARTIAL`/`use=schema_only`；合法事件通过；非法 wave/序数 0/6/2.5/字符串/负计数/浮点计数/`gist`/缺 sampleId 均被拒。
2. 真 provider + 内存 SQLite：未录入时 `total=0`、两波 n=0、均值为 null；缺 sessionId / group 会话 `NOT_OWNER`；非法响应 `INVALID` 且事件数仍 0；合法 baseline 录入后 `baseline={n:1, 3/4/5, counts 1/2/3}`，事件字段与 join-id 白名单严格一致；`window.summary` 与 lifetime 一致。
3. 同 (wave, sampleId) 覆盖不双计（值 5/2/1 覆盖旧值）；同 sampleId 的 day30 另起一行；collector 多 sample 同波均值 3/3/3；600 条 distinct baseline 在 cap 512 下有界、均值仍精确 4；窗口 summary 只用 ring 仍一致。
4. telemetry 显式 `null` 时 handle 入口返回 `UNAVAILABLE`（不假装记录）。

## 3. 改动文件

- 修改：`src/telemetry/metrics.mjs`、`src/telemetry/collector.mjs`、`src/provider/handle.mjs`、`test/metrics-fixture.test.mjs`、`test/x07-metrics-closure.test.mjs`。
- 新增：`test/x07-dependency-autonomy.test.mjs`、本报告。
- 未改：旧报告/旧证据、16 表 schema/迁移、真实 profile/config/DB、依赖；未新增定时器。

## 4. 边界 / 未决

- **X-07 仍 `[~]`**：`dependency_autonomy` 是 PARTIAL，不是完整指标；真实 X-08 baseline/day30 问卷（主人自填 + paused/refused/disconnected 计数）尚未发生，**本轮没有产生/编造任何真人响应**。
- collector 仅内存态、per-owner、重启丢失；无持久化/导出；事件只证明入口与聚合口径可工作，不构成研究结论。
- 其余 18 项仍 PARTIAL，边界见前四轮报告与 `metrics-dictionary.md`；不把观察指标当硬验收，不把本地测试写成实机/真人验收。
