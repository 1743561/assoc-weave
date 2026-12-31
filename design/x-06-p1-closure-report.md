# X-06 收口补记 — tool_share 7 天滚动窗 + 三张只读派生视图本地实装（2026-12-29）

> 任务行：`../../design/associative-memory-tasks-v1.1.md` X-06；承接 `design/x-06-p1-matrix.md`（不改旧结论，只把可交付的两项本地补齐并更新矩阵）。
> 结论：**#2 tool_share 与 #3 派生视图 → CLOSED（本地）；X-06 合计 CLOSED 5（#1/#2/#3/#4/#5）· PARTIAL 2（#6 callback_hit 自报/只诊断、#7 依赖自主等 X-08）· 外等 0。X-06 任务仍 `[~]`（不自行关闭 #6/#7/待主人项）。**

## 1. #2 tool_share — 7 天 UTC 滚动窗（描述性，不硬验收）

- **口径**（字典 `tool_share`）：窗口 = 她主动发起的 7 天滚动窗；`userRequested === true` 或 `selfInitiated === false` 不计；`tool_share_target≈0.33` 只是软目标/描述，不是硬配额、不是验收；DEC-07 仍 `[i]`。
- **实现**（`src/telemetry/collector.mjs`）：
  - `mode_route` 事件按 `event.at` 的 **UTC 日** `YYYY-MM-DD` 落日桶 `toolShareDays: Map<day,{total,companion,task,mixed}>`；**有界** `TELEMETRY_TOOL_SHARE_DAY_CAP = 31`（超出时按日期删最早一天，非插入序）。
  - `summary.toolShare` 保留 lifetime 字段，并新增 `windowDays: 7` 与 `window7d`（同形状 `{total,task,companion,mixed,taskShare,target,descriptiveOnly}` 或 `null`）。
  - 窗口锚点：`collector.snapshot()` 用注入的 `now`（`generatedAt`）调用 `aggregate.summary(nowIso)`；`summarizeTelemetry(events, nowIso)` 可显式传 `nowIso`；不传时退化为**最新事件日**（确定性）。窗口为 `[锚点UTC日 − 6天, 锚点UTC日]` 共 7 个自然日（含首尾），只统计落在窗口内的日桶。
  - `window.summary` 用窗口事件 + `generatedAt` 重算同口径（ring 有界，窗口 summary 仅覆盖仍在 ring 内的事件；lifetime `window7d` 来自日桶，不受 ring 淘汰影响，但受 31 天日桶上限影响）。
  - `METRIC_DICTIONARY.tool_share.status` 更新为说明 lifetime + window7d；wiring 仍 `PARTIAL`（描述性观测，非完整硬验收指标）。
- **测试**：`test/x06-tool-share-window.test.mjs` **3 tests**（7 天窗口 vs lifetime、边界含首尾、排除 userRequested/selfInitiated false、窗口 summary 同口径、显式/缺省锚点、空输入 null、日桶 31 上限、非法 `at` 被拒）。

## 2. #3 派生层 — RelationshipState / FeelingNote / ConcernState 只读可重建视图（本地实装）

- **设计依据**：`../../design/associative-memory-architecture-v1.0.md` §3.1（三张只读物化视图的来源/字段/“可重建、不是第二真相源、无独立写入入口”）；`../../design/associative-memory-design-v1.0.md:465`。
- **新服务** `src/services/derived-views.mjs`（纯函数、无 I/O、无时钟、不落库、不修改输入）：

| 视图 | 数据来源（canonical 行） | 输出字段 | 说明 |
|---|---|---|---|
| `RelationshipState` | `am_record`：`domain==='shared'` 或 `anchorKind==='preference'`，排除 `forgotten/retracted/superseded/expired` | `preferenceTags[]`（含 `shared` / `preference`，排序去重）、`tone`、`boundaries[]`、`sourceRecordIds[]`（排序）、`refreshedAt` | `tone` 无 canonical 结构化来源 → `null`；`boundaries` 无结构化来源 → `[]`（不编造；DNM 是独立表，不混入） |
| `FeelingNote` | `am_record`：`kind==='episodic'` 且 `domain∈{shared,self}`，排除同上前提状态 | `mood`、`herWords`、`sourceRecordIds[]`、`updatedAt` | `herWords` 逐字取最新一条源记录（按 updatedAt/createdAt/validFrom 最新，同刻按 id）；无源 → `null`；`mood` 无结构化来源 → `null` |
| `ConcernState` | `am_question`：`state∈{open,parked}`；`am_contradiction`：`state==='open'` | `topic`、`openQuestionIds[]`、`contradictionIds[]`、`updatedAt` | `topic` 无结构化来源 → `null`；`updatedAt` 取源行最大时间；未解矛盾才进 `contradictionIds` |

  - `rebuildDerivedViews({records,questions,contradictions}, {rebuiltAt})`：一次重建三视图，确定性、冻结返回、`readOnly:true`、`schema:'associative-memory-derived-views.v1'`；输入为空/缺省 → 空视图；**不是第二真相源**（每次从 canonical 现算）。
- **只读入口（gated，provider-private）**：`handle.internal.views.{snapshot,rebuild,derived}({sessionId, context})`（另 `handle.internal.derivedViews(args)` 别名）。
  - 必须显式 `sessionId` + 过 Session Gate（`owner:desk`、已绑定、enabled、未 paused）；disposed / global paused 拒绝；非 owner 会话/伪造 context → `NOT_OWNER`；
  - 仅调用 `repository.findRecords({})` / `findQuestions({})` / `findContradictions({})` 读取，**无任何写入/审计/幂等/事件/持久化**；**无独立写入入口**；
  - 返回 `{ok:true, schema, readOnly:true, rebuiltAt, relationshipState, feelingNote, concernState}`。
  - 未接入 Recall Router / Context Projection 的排序或注入（不改变任何业务行为；三张视图作为只读内部输出/可重建层交付）。
- **测试**：`test/x06-derived-views.test.mjs` **5 tests**（三视图纯函数过滤/排除/排序/不编造字段；确定性 rebuild + 空输入；真 provider + 内存 Repository：真实写入 shared episodic / self semantic / preference anchor / parked 问 / open 矛盾后 `handle.internal.views.snapshot` 重建正确；两次调用相等；records/questions/contradictions 前后字符串全等（零写入）；空参/错误会话/伪造 context → `NOT_OWNER`；legacy alias 同函数）。

## 3. X-06 矩阵更新（仍 `[~]`）

| # | 外审 P1 项 | 旧 | 新 | 依据 |
|---|---|---|---|---|
| 1 | confidence 可被抬高 | CLOSED | CLOSED | 不变 |
| 2 | tool_share 不可证伪 | PARTIAL | **CLOSED（本地，描述性）** | §1；仍未做硬验收，DEC-07 待主人 |
| 3 | 派生层无来源 | PARTIAL（未实装） | **CLOSED（本地只读重建）** | §2；未改 Recall/Projection 行为 |
| 4 | 契约过度声明 | CLOSED | CLOSED | 不变（M0-08/09） |
| 5 | 年度 floor | CLOSED | CLOSED | 不变 |
| 6 | callback_hit / 算计感 | PARTIAL | PARTIAL | hit=followed 自报、只诊断；禁操控话术仅设计边界 |
| 7 | 依赖 / 自主 | PARTIAL | PARTIAL | 等 X-08 真人问卷/抽检 |

**合计：CLOSED 5 · PARTIAL 2（#6/#7）· 外等 0**。X-06 任务仍 `[~]`：不把自己写的 #6 硬说成“已关闭”，#7 等 X-08 真人数据；不替主人关闭 DEC-07 等。

## 4. 改动文件 / 复现

- 新增：`src/services/derived-views.mjs`、`test/x06-derived-views.test.mjs`（5）、`test/x06-tool-share-window.test.mjs`（3）、`design/x-06-p1-closure-report.md`
- 修改：`src/telemetry/collector.mjs`（`TELEMETRY_TOOL_SHARE_WINDOW_DAYS/DAY_CAP`、日桶、`toolShareView/window7d`、`summary(nowIso)`、`summarizeTelemetry(events, nowIso?)`、`snapshot` 传 `generatedAt`）、`src/telemetry/metrics.mjs`（`tool_share.status`）、`src/provider/handle.mjs`（import `rebuildDerivedViews`、`derivedViewsSnapshot`、`internal.views` + `internal.derivedViews`）、`design/x-06-p1-matrix.md`（顶部/行/尾部注记）
- 复现：
  - `node --test --test-concurrency=1 --test-isolation=none test/x06-tool-share-window.test.mjs` → 3/3
  - `node --test --test-concurrency=1 --test-isolation=none test/x06-derived-views.test.mjs` → 5/5
  - 全量 `npm test` → **762 / 762 pass，0 fail，0 skipped**（2026-12-29）
- 边界：本地/隔离；未碰真实 profile/backend/数据；未改 schema/迁移/旧报告；未新增依赖/定时器/外部服务；`#6/#7` 不夸大。

## 5. 未决 / 不夸大

- `#2` 仍是**描述性**观察（`target≈0.33` 不是验收；DEC-07 待主人）；
- `#3` 是**只读重建层**：`tone/boundaries/mood/topic` 因无可信结构化来源保持 `null/[]`，不做心理推断；未接入 recall/projection 排序；不持久化、无独立写入；
- X-06 仍 `[~]`（#6/#7）；X-08 真人数据回来后再复核 #7 与 `dependency_autonomy`；不解除 M0-09 STOP。
