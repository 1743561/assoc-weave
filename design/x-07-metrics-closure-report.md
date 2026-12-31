# X-07 第五轮报告 — encounter_distraction_rate / touch_side_effects 接入；dependency_autonomy 仍等 X-08

> 2026-12-29 · 任务行：`../../design/associative-memory-tasks-v1.1.md` X-07；承接 `design/x-07-metrics-report.md`（不改旧报告）。
> 结论：**`encounter_distraction_rate` 与 `touch_side_effects` 从 `NOT_WIRED` 接入为 `PARTIAL`；`dependency_autonomy` 仍 `NOT_WIRED`／`schema_only`（等 X-08 真人问卷与计数，不编造数据）。wiring 现为 18 PARTIAL / 1 NOT_WIRED。** X-07 仍 `[~]`（只余 `dependency_autonomy`，被 X-08 真人数阻塞；已实现部分均本地/隔离，不宣称实机）。
> 唯一事实源：`src/telemetry/metrics.mjs` 的 `METRIC_DICTIONARY[*].wiring`；旧文档里的“16 PARTIAL / 3 NOT_WIRED”为历史口径。

## 1. 本轮接入（2 个）

### 1.1 `encounter_distraction_rate` → PARTIAL（观察，不硬验收）

- **口径**（字典 §3.4 原样）：`distraction = distracted / observed`；分母 = 有观测到布尔 follow-up 标签的 Encounter；`null` 不进分母；重复 `encounterId` 以最后一次标签为准（不双计）。
- **新事件**：`encounter_distraction`，字段仅 `encounterId` + `distracted`（严格 boolean）；在 `METRIC_EVENT_NAMES` 白名单里；validator 拒绝任何正文/额外字段。
- **新入口（gated，provider-private）**：`handle.internal.encounter.markDistraction({ sessionId, context, encounterId, distracted })`（别名 `mark_distraction` / `distraction`）。
  - 必须过 Session Gate（`owner:desk`、已绑定、enabled、未 paused）；disposed / global paused 拒绝；
  - `encounterId` 必须存在（`repository.getEncounter`），`distracted` 必须是 boolean；未知 Encounter / 非法入参返回 `INVALID`，不发事件；
  - 成功只发事件并返回 `{ok:true, encounterId, distracted, state}`；**不改 canonical 行、不写审计/正文**；只在 per-owner in-memory collector 里生效（重启丢失）。
- **collector 聚合**：`encounterDistraction: Map<encounterId, boolean>`，**有界**（`TELEMETRY_ENCOUNTER_DISTRACTION_CAP = 512`，FIFO 淘汰最旧）；`summary.encounter.distraction = { observed, distracted, rate }`（`observed=0 → rate=null`）；`window.summary` 由窗口事件重算同口径。
- **边界（PARTIAL，不是完整指标）**：只有主人/调用方手工打标签才有数据，**没有自动“跑题/打断”检测器**；分母只包含被打过标签的 Encounter；标签不持久化；不设阈值、不硬验收。

### 1.2 `touch_side_effects` → PARTIAL（硬验收不变：50 次注入 === 0）

- **口径**（字典 §3.12 原样）：系统注入/自动 recall 后 `lastTouchedAt` / `touchCount` / `curiosityState` / `touchKinds` 变动即侧效应；硬验收 50 次注入 = 0。
- **新事件**：`touch_side_effects_check`（`METRIC_EVENT_NAMES` 白名单），在**每一次真实 `handle.internal.projectForStep`** 上产生（仅当配置了 telemetry；任何异常都不影响投影结果）：
  - 投影前对全部记录抓 4 个生命周期字段快照（`repository.findRecords({})`，只 id + 4 字段，只有当 `telemetry` 非空才抓）；
  - 投影后在授权复验通过后，再抓一次，用纯函数 `touchSideEffects(before, after)`（`src/telemetry/metrics.mjs`）比较；
  - 事件字段：`checkId`（= turnId 或 sessionId）、可选 `turnId`、`outcome: 'ok' | 'failed'`、`count`（违反数 = 变动字段数 + 新增记录数 + 删除记录数）、`value`（被检查记录数）。不含任何正文。
  - 新增可选 join-id 字段 `checkId`（`METRIC_EVENT_ID_FIELDS`）；`value`/`count` 校验收紧为“非负有限数”。
- **collector 聚合**：`summary.touch.sideEffects = { checks, zero, nonzero, changedTotal, maxChanged, checkedRecordsTotal, allZero }`；`checks=0 → allZero=null`（不把 0 检查当成功）。
- **既有硬验收保持**：`test/metrics-fixture.test.mjs` 的 50 次真实 `projectForStep` 注入 → 0 变动仍通过；新测试验证每次真实投影都发 `outcome:'ok', count:0` 的检查事件且记录字段前后一致。
- **边界（PARTIAL）**：只检查 provider 自己的 projection 路径（fish 原生注入/其它宿主路径不在内）；每步 O(记录数) 快照（本地/小库可接受，大库性能待评估）；in-memory，重启丢；只证明“系统没代写”，不证明她不是被提示后自呼（X-02 抽检/DEC-06）。

### 1.3 `dependency_autonomy` — 仍 NOT_WIRED / schema_only

- 需要 X-08 主人问卷（baseline + day30）与暂停/拒绝/断开计数；真实数据未做，**不编造**。`src/services/x08-sampling.mjs` 已提供 schema 校验与分波汇总工具（见 `design/x-08-user-study-plan.md`），等真人数据回来接 `touch_attestation`/指标读口。

## 2. 验证

| 命令 | 结果 |
|---|---|
| `node --test --test-concurrency=1 --test-isolation=none test/x07-metrics-closure.test.mjs` | **5 / 5 pass**（新增：字典 wiring；encounter 标签真实路径+门禁+覆盖；collector 512 cap；真实 projectForStep 发 `touch_side_effects_check` 且记录不变；聚合正反例/非法事件拒绝） |
| `node --test --test-concurrency=1 --test-isolation=none test/metrics-fixture.test.mjs` | 17 / 17 pass（wiring 清单更新为 18 PARTIAL；50 注入硬验收仍 0） |
| `node --test --test-concurrency=1 --test-isolation=none test/telemetry-wiring.test.mjs` | 8 / 8 pass（旧埋点无回归） |
| 全量 `npm test` | **754 / 754 pass，0 fail，0 skipped**（2026-12-29） |

实际验证场景（`test/x07-metrics-closure.test.mjs`）：
1. 字典：`encounter_distraction_rate` / `touch_side_effects` = PARTIAL，`dependency_autonomy` = NOT_WIRED + `schema_only`；两个新事件名可校验，缺 join id 或带 `gist` 被拒。
2. 真 provider + 内存 SQLite：两条真实 `record_encounter` → 打标签 true/false/重标 → `summary.encounter.distraction` 依次 `{1,1,1}`、`{2,1,0.5}`、`{2,0,0}`；非 owner/group 会话 `NOT_OWNER`、非法 boolean / 未知 Encounter `INVALID`、不产生事件；事件只有 `encounterId/distracted`。
3. collector：600 条标签 + 重复标签 → `observed=512`（cap），仅最后一条 true → `distracted=1, rate=1/512`；`counters.invalid=0`。
4. 真 `projectForStep` ×3 → 3 条 `touch_side_effects_check`（`outcome:'ok'`, `count:0`, `value>=1`, `checkId=x07-turn-*`），`summary.touch.sideEffects = {checks:3, zero:3, nonzero:0, changedTotal:0, allZero:true}`；记录 4 个 touch 字段前后 deepEqual。
5. collector 直接：合法 ok/failed 检查聚合 `checks=2, zero=1, nonzero=1, changedTotal=2, maxChanged=2, allZero=false`；负 count 与缺 join id 事件被拒（invalid=2）。

## 3. 改动文件

- 修改：`src/telemetry/metrics.mjs`（两处 wiring/status；`checkId` join id；两个新事件名；value/count 非负校验）、`src/telemetry/collector.mjs`（`TELEMETRY_ENCOUNTER_DISTRACTION_CAP`、distraction Map + sideEffects 聚合、summary 字段）、`src/provider/handle.mjs`（`touchSideEffects` import；`touchFieldSnapshot`/`noteProjectionSideEffects`；`projectForStep` 同步/异步路径发检查事件；`markEncounterDistraction` + `internal.encounter` 别名）、`test/metrics-fixture.test.mjs`（wiring 清单加 2 项）
- 新增：`test/x07-metrics-closure.test.mjs`（5 测）、`design/x-07-metrics-closure-report.md`
- 未改：旧报告/旧证据 JSON、schema/迁移、真实 profile/backend/数据；未新增定时器/依赖；未改旧 16 PARTIAL 指标的事件与测试。

## 4. 未决 / 不夸大

- **X-07 仍 `[~]`**：`dependency_autonomy` 仅 schema（X-08 未做）；其余 18 项均为 PARTIAL（各自边界见前四轮报告与 `metrics-dictionary.md`），不是“全部接完”。
- `encounter_distraction_rate` 的标签是**人工**输入；没有自动跑题检测；collector 内存态重启丢失。
- `touch_side_effects` 的新检查只是对 provider projection 路径的每步自动 diff；不覆盖 fish 原生工具/注入；不改变 50 次注入硬验收口径。
- 以上全部在本地/隔离 SQLite 与内存 collector 上验证；**不是真实宿主/真实用户数据**；未解除 M0-09 STOP。
