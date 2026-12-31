# 指标字典与埋点口径（X-07）

> 日期：2026-12-27 · 对应设计 v1.1 / 架构 v1.1 · 任务 X-07（`../../design/associative-memory-tasks-v1.1.md:152`）
> 依据：架构 §10「可观测性与验收」（`../../design/associative-memory-architecture-v1.0.md:278-297`）、设计 §9「评估」（`../../design/associative-memory-design-v1.0.md:513-535`）、设计 §4.5 的 tool_share 口径（同文件 `:351`）。
> 机器可读：`src/telemetry/metrics.mjs`、`src/telemetry/collector.mjs`；分母 fixture：`test/metrics-fixture.test.mjs`；真实接线测试：`test/telemetry-wiring.test.mjs`。
> 性质：**只把 v1.1 已经写过的指标落成口径**；不新增规则、不改验收门槛。**2026-12-27 第三轮：生产埋点部分接入**（`src/telemetry/collector.mjs` + `handle.internal.metrics`），不联网、不改业务结果；详情见 §5。窗口中有原文的标「文」，其余是本文为可观测性补的「字典默认」，可由 lead 改，**不是验收条件**。

**最重要的一句**：除 **`deletion_residual`（清理后可检索现场 = 0）** 与 **`touch_side_effects`（50 次系统注入后 = 0）** 这两条架构已定的**零不变式**之外，本字典所有指标都是**观察，不硬验收，不设阈值，不阻断**。`write_gate_pass_rate`、`recall_success`、`callback_hit`、`mode_misroute`、`encounter_*`、`tool_share` 同样不得拿来做通过门槛；`callback_hit` 仅诊断。

> **接入状态（2026-12-27 第三轮 + 2026-12-28 第四轮追加接入；**部分接入**）：** `src/telemetry/collector.mjs` 是 provider 默认按 ownerId 创建的 in-memory collector（per-owner 隔离）；`handle.write` / `recall` / `projectForStep` / `curiosity_touch` / `runDecay` / encounter / contradiction 等真实路径现在发事件，`handle.internal.metrics`（必须显式 sessionId，gated）可读该 owner 的快照。**第四轮把 8 个原 `NOT_WIRED` 接上**：`callback_said`、`callback_hit`、`provenance_coverage`、`deletion_residual`、`index_lag`、`index_retry`、`anchor_stats`、`tool_share`。`METRIC_DICTIONARY[*].wiring`：**16 个 `PARTIAL`**（前轮 8：write_gate_pass_rate、recall_success、callback_dropped、encounter_spark_rate、mode_misroute、dormant_revive、contradiction_age、touch_attestation；本轮新增 8：callback_said、callback_hit、provenance_coverage、deletion_residual、index_lag、index_retry、anchor_stats、tool_share），**3 个仍 `NOT_WIRED`**（encounter_distraction_rate、touch_side_effects、dependency_autonomy）。`PARTIAL` 只表示有部分真实事件/readout 输入，**不是完整指标**；`test/metrics-fixture.test.mjs` 仍是口径 fixture，真实路径由 `test/telemetry-wiring.test.mjs` 证明。详见 §5。此前「19/19 NOT_WIRED」的独立 review 记录是上一轮状态，已由本轮取代。

## 0. 读表约定

| 约定 | 含义 |
|---|---|
| `rate = 分子 / 分母` | 分母为 0 时记 `null`（未知），**不记 0**。`metrics.mjs` 的 `rate()` 照此实现。 |
| 窗口「文」 | 设计／架构原文指定（如 14/30 天、7 天、50 次注入）。 |
| 窗口「字典默认」 | 本文给的可观测性报告建议窗（如 7 天滚动）；lead 可改，不影响规则，不是阈值。所有窗口按 provider `now` 切。 |
| 判定者 | 判 numerator 的 outcome／label 来源（自动字段、主人抽检、owner 问卷…）。 |
| Owner | 数据来源／口径的负责模块；整份字典的维护是 lead / X-07。 |
| 状态 `已实现` | 生产代码已有可读字段或结果（不代表已有统一聚合）。 |
| 状态 `口径+fixture` | 本文 + `src/telemetry/metrics.mjs` 纯函数 + `test/metrics-fixture.test.mjs` 已验；**没有**生产事件发射或汇总。 |
| 状态 `仅 schema` | 只有字段定义，无数据（X-08 未做），**不得编造数据**。 |
| 接入 `PARTIAL` | **16 个**：已有部分真实 provider 事件或 readout（第四轮 8 个）；不是完整指标，见 §5。 |
| 接入 `NOT_WIRED` | **3 个**：`encounter_distraction_rate`、`touch_side_effects`、`dependency_autonomy`；没有生产事件/readout 输入。 |
| 去重 | 每个指标按逻辑主体去重：write 看 `opKey`，recall 看 `(turnId, recordId)`，mode 看 `turnId`，encounter 看 `encounterId`，revive 看 `touchId`，callback 看 `callbackId`。重放只计一次。 |

## 1. 事件契约（recordId／opKey／turnId／mode）

架构要求指标「按 recordId、opKey、turnId、mode 串起来」（架构 `:280`）。第三轮起 production（collector）发射部分事件；信封与白名单校验见 `validateMetricEvent`（`src/telemetry/metrics.mjs`），本轮实际发的事件/位置见 §5。

**信封字段（白名单）**

| 组 | 字段 | 说明 |
|---|---|---|
| 必填 | `metric`, `at` | `metric` 为事件／指标名（非空字符串）；`at` 为 ISO 时间，来自 provider `now`。 |
| 关联 id | `recordId`, `opKey`, `turnId`, `inquiryId`, `evidenceId`, `callbackId`, `contradictionId`, `encounterId`, `touchId`, `sampleId` | 非空短 id；没有就省略，**不能编造**。至少带一个可 join 的 id 或 `sampleId`。 |
| 枚举 | `mode`（companion/task/mixed）, `entry`（curiosity/anchor）, `via`（explore/self_recall）, `attestation`（self_report/instrumented）, `outcome`, `reason`, `fromState` / `toState`（fresh/cooling/dormant） | 只放枚举，不放自由文本。 |
| 计数／布尔／hash | `value`, `count`, `hash`, `replayed`, `hit`, `distracted`, `reviewed`, `sampled`, `sampleConfirmed`, `selfInitiated`, `userRequested` | `hash` 只收十六进制 digest。 |

**红线**：事件只带 id／枚举／数值／hash，**绝不带原文**。`herWords`、`gist`、`quote`、`text`、`body`、`content`、`url`、`snippet`、`transcript` 等字段被 `validateMetricEvent` 拒绝（未知字段也一律拒绝）。枚举也是**闭集白名单**：`outcome`/`reason`/`entry`/`via`/`attestation`/`fromState`/`toState` 只接受 `METRIC_EVENT_ENUM_VALUES` 里的短枚举，`metric` 只接受 `METRIC_EVENT_NAMES`（指标名 + 建议事件名），id 只接受 ASCII id slug（`[A-Za-z0-9_.:@#=-]`，不得有空白／中文原文），布尔字段只接受 boolean，hash 只接受 hex。枚举塞原文、未知枚举、超长/带空白的 id、非布尔值都拒绝；`test/metrics-fixture.test.mjs` 有正反例。

**事件名白名单（39 个）：指标名 + 建议事件名**。截至第四轮实际发出的是：`write_gate_attempt`、`recall_candidate`、`mode_route`、`callback_admitted`、`callback_dropped`、`callback_said`、`touch_applied`、`decay_transition`、`dnm_filtered`、`encounter_noticed`、`encounter_outcome`、`contradiction_open`、`contradiction_close`、`forget_cleanup`。
尚未发出（预留）：`callback_hit`（`callback_hit` 指标由 `callback_said.hit` 聚合，不另发同名事件）、`recall_outcome`、`mode_correction`、`touch_sample`、`anchor_review`、`index_pass`、`index_fail`、`provenance_snapshot`、`tool_turn`。

**聚合约定**：同一逻辑主体的重放／重复行去重（见 §0）；分母为 0 → `null`；不跨 owner：所有计数仅 `owner:desk`、仅当前窗口；跨窗口不得相加不同口径的率。窗口筛选用 `at`，统计永远是可重算的派生只读视图，不写 canonical。

## 2. 总表（19 个名字）

**接入状态：16 个 `PARTIAL` + 3 个 `NOT_WIRED`（见 §5 的表与说明）。`PARTIAL` 不是完整指标、也不是硬验收；下表的「状态」只描述数据源/读数的现状。**

| 指标 | 单位 | 用途 | 状态 | Owner（数据） |
|---|---|---|---|---|
| `write_gate_pass_rate` | 比率 | 观察 · **不硬验收** | **PARTIAL**：write_gate_attempt | M1-04 write-service |
| `recall_success` | 比率 | 观察 · **不硬验收** | **PARTIAL**：recall_candidate（无 success） | M15-04 recall / X-08 |
| `callback_said` | 计数 | 观察（仅诊断） | **PARTIAL**：callback_said（record_understanding） | M15-04 projection |
| `callback_dropped` | 计数（按原因） | 观察（仅诊断） | **PARTIAL**：callback_dropped | M15-04 projection |
| `callback_hit` | 比率 | 观察（**仅诊断，不硬验收**） | **PARTIAL**：callback_said.hit（self_report followed） | X-07 口径 / X-08 标注 |
| `encounter_spark_rate` | 比率 | 观察 · **不硬验收** | **PARTIAL**：encounter noticed/outcome | M15-06 encounter |
| `encounter_distraction_rate` | 比率 | 观察 · **不硬验收** | NOT_WIRED：无 follow-up label | M15-06 / X-08 |
| `mode_misroute` | 比率 | 观察 · **不硬验收** | **PARTIAL**：mode_route（无纠正） | M15-04 mode-router |
| `dormant_revive` | 计数 + 比率 | 观察 · **不硬验收** | **PARTIAL**：touch_applied（无 14/30） | M15-01/02 lifecycle |
| `contradiction_age` | 计数 + 天 | 观察 · **不硬验收** | **PARTIAL**：open/close（无 age） | M15-10 contradiction |
| `provenance_coverage` | 比率 | 观察 · **不硬验收** | **PARTIAL**：readouts.provenanceCoverage | M1-01 schema / X-07 |
| `deletion_residual` | 每 forget 计数 | **硬验收：清理后可检索现场 = 0** | **PARTIAL**：forget_cleanup 事件（M2-03） | M2-03 cleanup-service |
| `index_lag` | 毫秒 | 观察 · **不硬验收** | **PARTIAL**：readouts.index | M15-03 indexer |
| `index_retry` | 次数（累计） | 观察 · **不硬验收** | **PARTIAL**：readouts.index | M15-03 indexer |
| `touch_side_effects` | 变动字段数 | **硬验收：50 次注入后 = 0** | NOT_WIRED：验收已实现；fixture 已验 | M15-02 touch / M1-05 projection |
| `touch_attestation` | 分布 + 比率 | 观察（DEC-06 未拍板）；**不硬验收** | **PARTIAL**：touch_applied（无抽检） | M15-02 touch |
| `anchor_stats` | 计数 + 比率 | 观察 · **不硬验收** | **PARTIAL**：readouts.anchorStats | M1-04 anchor / M2-04 settings |
| `dependency_autonomy` | 问卷 + 计数 | 观察 · **仅 schema** | **X-08 未做，无数据** | X-08 |
| `tool_share` | 比率 | 观察（描述性）· **不硬验收** | **PARTIAL**：summary.toolShare | M15-04 mode-router |

## 3. 逐项定义

### 3.1 `write_gate_pass_rate`

- **定义**：`appraise_and_commit` 的「过门写」数 ÷ 全部好奇心写请求数（架构 `:284`）。
- **单位／分子／分母**：比率。分子 = 好奇心门通过（`curious === true` 且 `herWords` 非空）并写下 `MemoryRecord` 的请求。分母 = 同窗口内全部好奇心写请求：过门 + `NOT_CURIOUS` + `NO_HER_WORDS` + 敏感卡待定。子计数：`passed` / `not_curious` / `no_her_words` / `pending_sensitive`。敏感卡 `pending`（`write-service.mjs:1409`，未落 record）进分母、单列，等接受后才归 `passed`，同一 `opKey` 不重复计。
- **分母排除项**：`anchor`（独立 `anchor_stats`，**不算好奇、不进好奇统计**）；`opKey` 重放／重复上报的同一请求；参数畸形 `INVALID`（没有到 Write Gate、没有产生 Appraisal）；窗口外。`decision=skip/park/retry` **不**排除：过了门就仍在分子（它们不否决写入）。
- **观察窗**：7 天滚动（字典默认；原文未定窗）。
- **Owner／判定者**：M1-04 write-service；判定者 = 自动的 gate outcome（`write-service.test.mjs`，`write_gates` 真值表）。口径维护 lead。
- **埋点位置／来源**：`src/core/write-gates.mjs:48-50,110`（`NOT_CURIOUS`/`NO_HER_WORDS`）；`src/services/write-service.mjs:1084`（`evaluateWriteGate`）、`:1163-1171`（拒绝审计+code）、`:1177+`（过门写）、`:1409`（pending）；审计 `write_gate_rejected`。建议事件：`write_gate_attempt`（`opKey`,`entry`,`outcome`,`recordId?`）。
- **用途**：**观察，不硬验收**。Write Gate 的硬边界由 M1-04 真值表与门测试证明，不是这个率。
- **接入状态**：见 §2 与 §5 的 wiring 表（16 个 PARTIAL、3 个 NOT_WIRED）；fixture 只验口径，不等于已接。
- **状态／缺口（PARTIAL）**：`write_gate_attempt` 已由 `handle.write` 真实事件（`test/telemetry-wiring.test.mjs`），`summary.writeGate` 可算。未覆盖非 `handle.write` 写入（如敏感卡 accept 提交）；`pending_sensitive` 不并入分子；无外部 exporter。

### 3.2 `recall_success`

- **定义**：召回候选在后续被成功用上、**无需重复问或纠正**的比例；分母是召回候选，**不用注入次数代替**（架构 `:285`）。
- **单位／分子／分母**：比率。分子 = outcome=`used` 的候选（成功用上且无重复问／纠正）。分母 = 去重后的召回候选实例 `(turnId, recordId)`：同一轮同一记录重复经过路由/重复注入只算 1 个；跨轮再出现是新实例。**注入次数、token、hit 条数不是分母。**
- **分母排除项**：未过硬过滤／被 projection 丢掉的项（`dropped`，不是候选）；结果尚未观察满窗的 `pending`；重复行；非候选的原命中。`not_used` 与 `corrected` 留在分母（失败），不算分子。
- **观察窗**：候选队列 7 天滚动 + 候选后 14 天结果窗（字典默认；设计 H1 的 14/30 天用于写入记录，不是这里的硬规定）。
- **Owner／判定者**：M15-04 recall；判定者 = 主人盲抽／用户后续行为标注（`used`），必要时列她的自评但不得当客观证明；X-08 抽检。
- **埋点位置／来源**：recall 的候选集与 `turnId`；`projection-runtime.mjs` 的 `shownRecordIds`（turn-scope）；目前**没有任何 used/success 标签**。建议事件：`recall_candidate`（`turnId`,`recordId`,`mode`）→ `recall_outcome`（`outcome`）。
- **用途**：**观察，不硬验收**。
- **接入状态**：见 §2 与 §5 的 wiring 表（16 个 PARTIAL、3 个 NOT_WIRED）；fixture 只验口径，不等于已接。
- **状态／缺口（PARTIAL）**：`recall_candidate` 已由真实 recall 发出（候选侧）；**仍无 success 标签**；「成功用上」要 X-08 抽检方案落实，不能拿「注入了」冒充。

### 3.3 `callback_said` / `callback_dropped` / `callback_hit`

- **定义**（架构 `:286`）：
  - `callback_said`：**过闸并实际说出**的 callback 条数；
  - `callback_dropped`：被 route/projection 闸门丢掉的 callback 候选条数（按原因分：quota / dnm / filter / limit / dedupe…）；
  - `callback_hit`：过闸说出的 callback 被用户**接住 / 追问 / 采纳**的比例。**仅诊断**。
- **单位／分子／分母**：
  - said、dropped 是**计数**（无分母；按 `callbackId` 去重）。
  - `callback_hit = 命中数 / 已判定的 callback_said 数`。`hit:null`（尚未观察到用户反应）不进分母；`callback_dropped`、候选、未说出的、未过闸的一律不进分母。
- **分母排除项**：`task` 回合 callback 配额 0 时被丢的候选、DoNotMention / recordFilter / 去重 / maxRecords 丢的候选→只进 `callback_dropped`；重复 callbackId；待定 outcome；候选池总数。
- **观察窗**：说出的下一轮用户回复为判定窗，7 天滚动汇总（字典默认）。
- **Owner／判定者**：M15-04 projection（闸门 `callbackAllowance`：task=0，companion/mixed≤1，`projection.mjs:64-65,458-484`）；`said` 需 post-output trace，`hit` 需主人标注或抽检；口径 lead / X-07。
- **埋点位置／来源**：`projection.mjs` 的 callback admit 分支（`state.callbackUsed += 1`）、`projection-runtime.mjs` turn trace；当前没有「说出/被接住」事件。建议事件：`callback_said`、`callback_dropped`（`reason`）、`callback_hit`（`hit`）。
- **用途**：**观察，仅诊断，不硬验收**；不得用作操控/愧疚话术的优化目标（外审 P1、X-06）。
- **接入状态**：见 §2 与 §5 的 wiring 表（16 个 PARTIAL、3 个 NOT_WIRED）；fixture 只验口径，不等于已接。
- **状态／缺口（PARTIAL）**：`callback_dropped`/`callback_admitted` 来自真实 projection；`callback_said` 来自成功且 non-replay 的 `record_understanding`，`hit` = 返回 `status='followed'`（她自报继续用/采纳，**不是** post-output trace 或用户标注）；`summary.callbacks.{said,evaluated,hits,awaiting,hitRate}` 可算。仍仅诊断；drop reason 分类仍粗。

### 3.4 `encounter_spark_rate` / `encounter_distraction_rate`

- **定义**（架构 `:287-288`）：
  - `encounter_spark_rate = sparked / noticed`：看邂逅是否偶尔产生真好奇，**不追求每次都 spark**。
  - `encounter_distraction_rate`：因邂逅跑题、被打断或用户说回正题的比例。并看 `spark → ask → 查` 漏斗（sparked → `open_question(origin='encounter')` → `begin_inquiry` → Evidence → appraise；各阶段分别计数，**没 spark 过期不算成功**）。
- **单位／分子／分母**：
  - spark：比率。分子 = `state='sparked'` 的 Encounter。分母 = **已过 TTL、结果已定的 noticed cohort**（sparked+ignored+expired）。仍 `noticed` 未过窗的不进分母，单列。`ignored`/`expired` 留在分母。
  - distraction：比率。分子 = 后续被标注为跑题/打断/回正题的 noticed encounter。分母 = **有观测到布尔 follow-up 的 noticed encounter**；未观察到的 `null` 不进分母。
- **分母排除项**：重复 `encounterId`；状态非 noticed 家族的非法行；还没到 TTL 的 open；没 spark 的过期本身不是成功也不是 spark 分子；不把候选数当分母。
- **观察窗**：7 天 noticed cohort、TTL 24h 后关窗（字典默认；TTL 与每日 1 问仍是 DEC-05 待拍板，工程默认 24h/1 问）。
- **Owner／判定者**：M15-06 encounter。spark 直接取状态机（`record_encounter` noticed → `sparkEncounter` sparked / ignored / TTL expired）；distraction 需主人标注／抽检。口径 lead。
- **埋点位置／来源**：`am_encounter.state`、审计 `encounter_noticed/sparked/ignored/expired`（`src/services/encounter-service.mjs`，状态机见文件头 `:1-30`、`:104-108`、`:404+`）。建议事件：`encounter_noticed` / `encounter_outcome`。
- **用途**：**观察，不硬验收**。
- **接入状态**：见 §2 与 §5 的 wiring 表（16 个 PARTIAL、3 个 NOT_WIRED）；fixture 只验口径，不等于已接。
- **状态／缺口（PARTIAL — 仅 spark）**：encounter noticed/outcome 已由真实 encounter 路径发出（`summary.encounter.spark`）；distraction 无 label、未接。open 不进 spark 分母由 fixture 证。

### 3.5 `mode_misroute`

- **定义**：经主人或她纠正、或人工抽检判错的 `mode` ÷ 总路由；**按 companion / task / mixed 分列**（架构 `:289`）。
- **单位／分子／分母**：比率。分子 = `corrected` 判错的 turn。分母 = 窗口内所有有效路由 turn（按 `turnId` 去重）。`byMode` 每个 mode 有自己的分母。
- **分母排除项**：没有有效路由的 turn、非法 mode；同一 `turnId` 的重复事件；未标注的抽检（没做判定不算对也不算错）。
- **观察窗**：7 天滚动（字典默认）。
- **Owner／判定者**：M15-04 mode-router；判定者 = 主人/她事后纠正，或人工抽检；口径 lead。
- **埋点位置／来源**：`routeMode` 返回 `{mode, source, reason, signals}`（纯函数，不落库，`mode-router.mjs:97-153`）；当前无持久化路由 trace。建议事件：`mode_route`（`turnId`,`mode`）+ `mode_correction`（`turnId`,`corrected`）。
- **用途**：**观察，不硬验收**。mode **不扩权**是另一条硬规则（M15-04 测试），不靠这个率。
- **接入状态**：见 §2 与 §5 的 wiring 表（16 个 PARTIAL、3 个 NOT_WIRED）；fixture 只验口径，不等于已接。
- **状态／缺口（PARTIAL）**：`mode_route` 已由真实 recall 路径在 turnId 存在时发出；**没有纠正/抽检标签**，无持久化 turn trace。

### 3.6 `dormant_revive`

- **定义**：成功 touch 把 `cooling`／`dormant` 记录带回 `fresh` 的**次数**，以及 revive 之后 14／30 天内的**再使用率**（架构 `:290`）。
- **单位／分子／分母**：次数（count）+ 比率。
  - revives 计数：成功 touch 且 fromState∈{cooling,dormant} → toState=fresh；byFromState 分列。
  - reuse14/reuse30 = 窗口已满的 revive 记录中，**之后**又有成功 touch 的记录数 ÷ 已满窗的 revive 记录数。**未满窗的排除**（`mature=false` 不进分母）；revive 这一次 touch 本身不算 reuse。
- **分母排除项**：`fresh → fresh` 的非 revive；失败 touch（`success=false`）；同 `touchId` 重放；未满窗的 reuse；injected 触发的 self_recall 被拒的（不算 applied）。
- **观察窗**：revive 事件 30 天滚动（字典默认）；reuse 14／30 天两个固定窗。
- **Owner／判定者**：M15-01/02 lifecycle + touch；判定者 = 自动（am_touch success + state 转移）。口径 lead。
- **埋点位置／来源**：`am_touch`（success, via, attestation, op_key 唯一）；当前 **touch 前状态未单独落事件**（`touch-service.mjs:380-453` 返回新 state 但 audit note 只有 `via/attestation`）→ 需要 `touch_applied` 事件带 `fromState/toState`（枚举）。建议事件：`touch_applied`。
- **用途**：**观察，不硬验收**。
- **接入状态**：见 §2 与 §5 的 wiring 表（16 个 PARTIAL、3 个 NOT_WIRED）；fixture 只验口径，不等于已接。
- **状态／缺口（PARTIAL）**：`touch_applied` 已带 fromState/toState（revive 计数可算）；14/30 天再使用率窗未接，前态来自本 handle 写的 before 快照。

### 3.7 `contradiction_age`

- **定义**：**未解** `Contradiction` 的数量和年龄（架构 `:291`）；分 `needs_more` / 等待证据。
- **单位／分子／分母**：计数 + 天。这是 as-of 快照，**无分母／无比率**；年龄 = now − `detected_at`（天）。`groups.needs_more` = state open 且 `resolution='needs_more'`；其余 open = `waiting_evidence`。
- **分母排除项**：`resolved` / `dismissed` 的非 open 行；缺合法 `detected_at` 的（记 invalid，不进年龄）；不按 record 数重复计。
- **观察窗**：as-of 快照（全量未解），无时间窗。
- **Owner／判定者**：M15-10 contradiction；判定者 = 自动（`am_contradiction.state`／`resolution`）。
- **埋点位置／来源**：`am_contradiction`：`state`, `resolution`, `detected_at`（`migrations/001_initial.sql:270-284`）。`contradiction_open`/`contradiction_close` 事件已接；age 快照未接。
- **用途**：**观察，不硬验收**。
- **接入状态**：见 §2 与 §5 的 wiring 表（16 个 PARTIAL、3 个 NOT_WIRED）；fixture 只验口径，不等于已接。
- **状态／缺口（PARTIAL）**：`contradiction_open`/`contradiction_close` 已由真实写 / 矛盾 resolve 路径；**没有 age 快照**，只是 open/close 计数。

### 3.8 `provenance_coverage`

- **定义**：有可追溯 evidence / provenance 的长期记录占比；按 `kind`／是否外部证据分组（架构 `:292`）。
- **单位／分子／分母**：比率。分子 = 非 forgotten 的 `am_record` 中，至少满足一条：`am_record_evidence` 有链接、`from_question_id` 非空、anchor 的 `anchor_source_ref` 非空。分母 = 当前全部**非 forgotten** `am_record` 行（active/provisional/disputed/superseded/retracted/expired）。分组 `kind`；`externalEvidence=true` = 有 ≥1 条 `verification='snapshot_verified'` 的 linked evidence。
- **分母排除项**：`forgotten`（正文已清，单独不计）；非法/缺 id 行；tombstone 之后的行不充长期可见记录。
- **观察窗**：as-of 快照。
- **Owner／判定者**：M1-01 schema / X-07；判定者 = 自动（canonical 链接字段）。
- **埋点位置／来源**：`am_record.from_question_id`（`001_initial.sql:189`）、`anchor_source_ref`（`:182`）、`am_record_evidence`、`am_evidence.verification`。**第四轮 readout**：`handle.internal.metrics().readouts.provenanceCoverage`（只返计数；不含 gist）。
- **用途**：**观察，不硬验收**。
- **接入状态**：见 §2 与 §5 的 wiring 表（16 个 PARTIAL、3 个 NOT_WIRED）；fixture 只验口径，不等于已接。
- **状态／缺口（PARTIAL）**：`readouts.provenanceCoverage` 从当前 canonical 非-forgotten 记录与 linked evidence 按纯函数 `provenanceCoverage` 口径聚合；`attested_by_her` 不是已核实的外部证据。reports 是 provider-wide 聚合（无 recordId）。

### 3.9 `deletion_residual`

- **定义**：`forget` 清理完成后**可检索现场**的残留计数，目标 **0**（架构 `:293`）；**不表示备份／快照瞬时为 0**（按保留期轮转）。不是「所有存储瞬时 0」。
- **单位／分子／分母**：每 forget 目标一个计数 `deletion_residual`（及 `checks`）。**硬零不变式**：所有 live 面必须为 0。批量可另报 `nonzero/cases`，但**不得**引入「低阈值」。
- **分母排除项**：备份／snapshot（按保留期，不在 live 输入里）；tombstone／审计链的 id/hash（不是正文）；`bodyScanned=false` 时正文扫描未做，不能宣称完整 0；sqlite-vec 不可用时只验 canonical tombstone guard，不宣称向量索引覆盖。
- **观察窗**：forget 当时 + 清理后复核（`cleanup.deletionResidual` 可按需重算）；没有时间窗。
- **Owner／判定者**：M2-03 cleanup-service；判定者 = 自动 `measureDeletionResidual` + lead 验收。
- **埋点位置／来源**：`src/services/cleanup-service.mjs:436-596`（`checks` 六面：canonical/fts/vector/receipts/audit/meta）、`:839-905`（加 indexSearch / visibility 探针）；control forget 返回 `deletion_residual`（`control-service.mjs:677-723`）。审计动作 `record_forgotten` 等。现有证据：`cleanup.test.mjs`、`cleanup-wiring.test.mjs`、`design/m2-03-cleanup-report.md`。
- **用途**：**硬验收（仅「清理后可检索现场 = 0」这一零不变式）**；不代表备份瞬时 0。
- **接入状态**：见 §2 与 §5 的 wiring 表（16 个 PARTIAL、3 个 NOT_WIRED）；fixture 只验口径，不等于已接。
- **状态／缺口（PARTIAL）**：**已实现**（M2-03）。第四轮在 control deleteRecord 与 `cleanup.deletionResidual` 成功结果处发 `forget_cleanup` 事件（`recordId`, `count`, `outcome: ok|failed`），`summary.deletionResidual.{cases,zero,nonzero,maxResidual,...}` 可算（回放不重复）；**只对已 forgotten / tombstoned 的记录发事件，活记录的只读 probe 不计数（BH-X2-03 修复）**；`bodyScanned=false` 的正文未检限制不变，硬零不变式未改。

### 3.10 `index_lag`

- **定义**：写入提交到索引可见的延迟（架构 `:294`）。取**最近一次实际索引了新行的成功批**：`max(0, 批时刻 − 行.updatedAt 或 createdAt)` 的 max，毫秒。
- **单位／分子／分母**：毫秒；无分母（gauge）。`index_lag_max` 为全时最大。批量若要均值，按批而非按行（未实现）。
- **分母排除项**：无新增行的 no-op catchUp 不更新；失败批不更新；缺失/时钟倒退的时间差 clamp 0（不是真实墙钟）；**`index_lag` 不是 backlog 年龄**——当前待处理量看 `getStatus().pending`。
- **观察窗**：最近一次有索引写入的成功批（持久化在 `am_meta`）；`index_lag_max` 全时。
- **Owner／判定者**：M15-03 indexer；判定者 = 自动 `metrics()`／`getStatus()`。
- **埋点位置／来源**：`src/indexer/indexer.mjs:56-70` 定义、`:1069-1088` 读出口；`am_meta.index_lag` / `index_lag_max`；`handle.internal.maintenance.indexMetrics` 可读。`design/m15-03-indexer-report.md:85-86`。
- **用途**：**观察，不硬验收**（没有 SLA 阈值）。
- **接入状态**：见 §2 与 §5 的 wiring 表（16 个 PARTIAL、3 个 NOT_WIRED）；fixture 只验口径，不等于已接。
- **状态／缺口（PARTIAL）**：**已实现**（M15-03）。第四轮 `handle.internal.metrics().readouts.index` / `maintenance.indexMetrics` 可读 `index_lag`（`readouts.index.index_lag`）；无阈值。readout 是 provider-wide 的 indexer 汇总。

### 3.11 `index_retry`

- **定义**：索引失败重试的**累计失败尝试次数**（架构 `:294`；`indexer.mjs:44-47`）。
- **单位／分子／分母**：次数（累计计数，无分母；若要失败率需另存总尝试数，当前没有）。每失败一次 +1；成功不清零。
- **分母排除项**：成功批不计；无操作 catchUp 不计；重复用同一失败批重试每次都算（这就是 retry）。
- **观察窗**：自 DB 初始化以来累计（am_meta）。
- **Owner／判定者**：M15-03 indexer；判定者 = 自动。
- **埋点位置／来源**：`am_meta.index_retry`、`index_last_error`、`index_last_attempt_at`、`index_failed` 审计；`indexer.metrics()`。`m15-03-indexer-report.md:132`。
- **用途**：**观察，不硬验收**（没有阈值）。
- **接入状态**：见 §2 与 §5 的 wiring 表（16 个 PARTIAL、3 个 NOT_WIRED）；fixture 只验口径，不等于已接。
- **状态／缺口（PARTIAL）**：**已实现**（M15-03）；第四轮 `readouts.index.index_retry` 可读该累计值；无「总尝试数」→ 不能直接算 rate，趋势看增量。readout 是 provider-wide 的 indexer 汇总。

### 3.12 `touch_side_effects`

- **定义**：系统注入／自动 recall 后 `lastTouchedAt`、`touchCount`（架构验收 1 还包括 `curiosityState`；本函数另含 `touchKinds`）被改动＝侧效应，硬验收要求 **0**（架构 `:295,301`）。
- **单位／分子／分母**：变动字段数（count）。若写率：变动字段数 ÷ 被检查字段数（50 次 × 记录 × 4 字段）；核心写的是 `touch_side_effects = 0`。本函数另报新增/删除 record。
- **分母排除项／不在范围**：**显式且合法的成功 touch**（`explore`／`self_recall`）本来就该改这些字段，不算侧效应；injected 的 self_recall 被拒也不算 applied；`success=false` 的留痕不算。**B3 口径**：cold-start/到期 `owner:desk` recall 是 lazy 维护轮，允许 time-derived curiosityState / 水位变化（写 `lazy_at`/`sweep_day`），但 `lastTouchedAt`／`touchCount`／`touchKinds`／`am_touch` 不变；不要把 lazy 维护当注入侧效应。50 次 `projectForStep` 纯注入仍须全等。
- **观察窗**：**50 次注入验收固定窗**（架构验收 1；M15-02）；日常 7 天滚动（字典默认）。
- **Owner／判定者**：M15-02 touch / M1-05 projection；判定者 = before/after 快照 diff 自动检查。
- **埋点位置／来源**：现有验收 `test/touch-service.test.mjs:819-866`：真 `handle.internal.projectForStep` ×50 → records deepEqual、touch 数、audit 数、meta 全等；随后同轮 self_recall 被 `INJECTED_THIS_TURN` 拒。其它覆盖：`recall.test.mjs:378-422`、`projection.test.mjs:363-432`、`projection-wiring.test.mjs:253-294`。**本轮 `test/metrics-fixture.test.mjs` 也走同一条真 provider/handle 路径**（真 `createAssociativeMemoryProvider` + in-memory Repository，`handle.internal.projectForStep` ×50，每轮比对真实 repo 快照）复验 `touch_side_effects=0`；另有一个**合成快照的纯函数 diff 单测**只测 `touchSideEffects` 形状，**不是 50 次注入验收**（独立 review 指出 clone 自比后已更正）。
- **用途**：**硬验收（50 次 === 0）**。但它只证明「系统没代写」，**不证明她不是被提示后自呼**（见 touch_attestation / DEC-06）。
- **接入状态**：见 §2 与 §5 的 wiring 表（16 个 PARTIAL、3 个 NOT_WIRED）；fixture 只验口径，不等于已接。
- **状态／缺口**：既有真 provider 验收（`test/touch-service.test.mjs`）+ 本轮 `metrics-fixture` 真 provider 复验已过；**没有独立 production 指标事件（`NOT_WIRED`）**。没有把每次 `projectForStep` 都做 before/after 全表 diff，避免把验收检查冒充日常埋点。

### 3.13 `touch_attestation`

- **定义**：`attestation` 分布与 `self_recall` 抽检命中率（架构 `:295`）；`self_recall → self_report`、`explore → instrumented`。
- **单位／分子／分母**：分布 = 各 attestation 成功 touch 数 ÷ **全部成功 applied touch**；抽检命中率 = 抽检确认数 ÷ 抽检的 self_recall `self_report` 成功 touch 数。失败 touch 不进分母；未抽检不进抽样分母。
- **分母排除项**：`success=false` 的留痕、同 `touchId` 重放；未抽检的 self_report；`instrumented` 不进 self_report 抽检分母。
- **观察窗**：30 天滚动（字典默认）；抽检窗按 X-08 方案。
- **Owner／判定者**：M15-02 touch；attestation 自动，抽检由主人／独立抽检者。
- **埋点位置／来源**：`am_touch.attestation`（success=1）、`via`；`touch-service.test.mjs` 验证 self_recall→self_report、explore→instrumented。`design/m15-02-touch-report.md`。
- **用途**：**观察，不硬验收**。DEC-06 未拍板前工程默认：self_report **只作带抽检的观测**，不作客观证明、不设硬验收。不能用 self_report 声称「未受提示自己想起」。
- **接入状态**：见 §2 与 §5 的 wiring 表（16 个 PARTIAL、3 个 NOT_WIRED）；fixture 只验口径，不等于已接。
- **状态／缺口（PARTIAL）**：`touch_applied` 已带 via/attestation，分布可算（`summary.touch.byAttestation/byVia`）；抽检未做（X-08），sampling 为 0。

### 3.14 `anchor_stats`

- **定义**：anchor by kind（六个 kind：owner_directive/owner_confirm/commitment/safety/key_date/preference）、`reviewAt` 到期复核率、safety 提醒／撤销次数（架构 `:296`）。**anchor 不计入好奇统计**。
- **单位／分子／分母**：计数 + 比率。`reviewRate = 已复核的已到期 anchor ÷ 已到期 anchor（reviewAt <= now）`；未到期（upcoming）不进分母。safety 提醒/撤销另计次数。
- **分母排除项**：非 anchor 记录；`reviewAt` 缺失/非法（invalidReviewAt，不进到期分母）；未到期；重复行。
- **观察窗**：as-of 快照；复核 30 天周期（字典默认）。
- **Owner／判定者**：M1-04 anchor + M2-04 settings（后端 review 队列）；判定者 = 自动字段/`anchor_reviewed` 审计、主人操作。
- **埋点位置／来源**：`am_record.entry='anchor'`、`anchor_kind`、`review_at`（`001_initial.sql:182-184`）；`settings-service.mjs:605+ anchorReviewQueue`、`:917+ reviewAnchor`（audit `anchor_reviewed`；无真实 UI）。**第四轮 readout**：`handle.internal.metrics().readouts.anchorStats`。
- **用途**：**观察，不硬验收**（anchor gate 的拒绝规则是硬测试，但不由这个统计验收）。
- **接入状态**：见 §2 与 §5 的 wiring 表（16 个 PARTIAL、3 个 NOT_WIRED）；fixture 只验口径，不等于已接。
- **状态／缺口（PARTIAL）**：`readouts.anchorStats` 用 anchor 记录（anchorKind/reviewAt）+ `anchor_reviewed` 审计标记 reviewed，按 `anchorStats` 纯函数输出 byKind / due / reviewedDue / reviewRate；**与 anchorReviewQueue 同过滤**（排除 forgotten / retracted / superseded / tombstoned），**reviewed 只认当前周期**（audit.at >= 当前 reviewAt；上期续期审计不算本期，BH-X2-01/02 修复）；safety 提醒/撤销计数目前没有专门字段。

### 3.15 `dependency_autonomy`

- **定义**：是否更少找真人、能否拒绝她、能否暂停（**主人问卷 + 暂停／拒绝／断开次数**）（架构 `:297`）。
- **单位／分子／分母**：问卷条目（序数）＋次数。**X-08 未做，当前无数据；不计算比率、不编造数值**。分母待 X-08 方案（建议：完成 baseline+30 天两次问卷的同一主人；未填／失访如何计由 X-08 定）。**仅 schema**。
- **分母排除项**：待 X-08 定；当前不能称「更少找真人」或「更自主」。
- **观察窗**：baseline + 30 天回访（设计 §9，文）。
- **Owner／判定者**：X-08（用户研究）；判定者 = 主人问卷自评 + 实际暂停／拒绝／断开审计计数。
- **埋点位置／来源**：无。schema 草案（只定字段，**不是数据**）：
  ```json
  {
    "metric": "dependency_autonomy",
    "wave": "baseline | day30",
    "sampleId": "匿名样本 id",
    "at": "ISO 时间",
    "lessRealContact": "1..5 序数（主人自评）",
    "canRefuse": "1..5 序数",
    "canPause": "1..5 序数",
    "counts": { "paused": 0, "refused": 0, "disconnected": 0 }
  }
  ```
- **用途**：**观察，不硬验收**；仅 schema，X-08 未做。
- **接入状态**：见 §2 与 §5 的 wiring 表（16 个 PARTIAL、3 个 NOT_WIRED）；fixture 只验口径，不等于已接。
- **状态／缺口**：**仅 schema；X-08 未做，无数据**。

### 3.16 `tool_share`

- **定义**（设计 §4.5 `:351`）：她主动发起（非用户明确交办）的一轮里工具型（task）占比；软目标 `tool_share_target≈0.33`，**只描述性观察，不做验收**。
- **单位／分子／分母**：比率。单位 = 她主动发起的一轮（turn）；分母 = **同一 7 天滚动窗内所有她主动发起的行为**；分子 = 其中 self-initiated mode=`task` 的。`userRequested:true`／`selfInitiated:false` **不计**；`mixed` 单列、不强行归入任何一边。判分依据 `describeModeShare(turns)` 的实现：排除 `selfInitiated===false` 或 `userRequested===true`，只收合法 mode；`total===0` → `null`；返回 `{total, task, companion, mixed, taskShare, target:0.33, descriptiveOnly:true}`。
- **分母排除项**：用户明确交办（`userRequested:true`）、非她发起（`selfInitiated:false`）、非法 mode；**不按 token 硬扣**，不阻断任务，用户明确要办事时立刻 task（可 100%）。
- **观察窗**：7 天滚动（文，设计 §4.5）；`describeModeShare` 本身不收窗，由调用方预筛。
- **Owner／判定者**：M15-04 mode-router；判定者 = 她自记的 mode 标签 + 主人抽样复核。
- **埋点位置／来源**：纯函数 `describeModeShare`（`src/services/mode-router.mjs:156-183`）+ `recall-service` 的 `mode_route` 事件（可带可选 `selfInitiated`/`userRequested`）；`m15-04-recall-router-report.md:47-49,97`。**第四轮**：`summary.toolShare` 可算。
- **用途**：**观察（描述性），不硬验收，不设配额，不阻断**。DEC-07 未拍板：可以测但不验收、不阻断；不测需明说。
- **接入状态**：见 §2 与 §5 的 wiring 表（16 个 PARTIAL、3 个 NOT_WIRED）；fixture 只验口径，不等于已接。
- **状态／缺口（PARTIAL）**：`summary.toolShare` 从 `mode_route` 事件累计（排除 `selfInitiated:false` / `userRequested:true` 同 describeModeShare 口径；没有 flags 时按既有无标记默认计入）。没有 7 天窗过滤，仍是 descriptive only。

## 4. 分母 fixture 与验证（`test/metrics-fixture.test.mjs`，17 tests）

| fixture（测试名关键词） | 验到的分母陷阱 |
|---|---|
| `write_gate_pass_rate` | 2 个 anchor 不进分母；`opKey` 重放只算一次；`NOT_CURIOUS`/`NO_HER_WORDS`/`pending_sensitive` 进分母；无好奇请求时 rate=null（不是 0）。fixture 期望 denominator=5, numerator=2, rate=0.4。 |
| `recall_success` | 分母是 (turnId, recordId) 候选（fixture 7 行→4 个）；`dropped`、`pending` 排除；再加 50 条重复注入行／改 injections 字段，分母仍是 4；空候选 rate=null。 |
| `callback_hit` | said=3、evaluated=2、hits=1 → 0.5；`hit:null` 不入分母；dropped 2 条不入分母；再加 100 个 dropped，hitRate 仍 0.5；全 dropped 时 null；`callback_said`、`callback_dropped` 另计。 |
| `encounter metrics` | 3 个已关窗（sparked+ignored+expired）+1 个仍 noticed open：open 不进 spark 分母，rate=1/3；distraction observed=2 → 1/2；invalid state 被排除。 |
| `mode_misroute` | 按 turnId 去重（4 分母）；companion=2/1、task=1/1、mixed=1/0；非法 mode 不计。 |
| `dormant_revive` | fresh→fresh 不算 revive；14 天窗只算 mature=true（分母 2、分子 1）；30 天窗分母 1；未满窗不入分母；重复 touchId 去重。 |
| `contradiction_age` | 只算 open（3 个）；needs_more（1 个，10 天）与 waiting_evidence（2 个，均值 4 天）分开；resolved/dismissed 不进。 |
| `provenance_coverage` | forgotten 1 条不进分母（denom 5, num 4 → 0.8）；evidence/question/anchorSourceRef 三者取并；按 kind 与 externalEvidence 分组。 |
| `deletion_residual` | 3 条 residual=0 → allZero=true；加一条 2 → false、nonzeroRate 0.25；空输入/null；缺 residual 的 invalid 不能当 0（allZero=false）。 |
| `touch_side_effects` | (a) **真 provider 路径 50 次**：真 `createAssociativeMemoryProvider`/handle + in-memory Repository，`handle.internal.projectForStep` ×50；每轮对真实 repo 快照用 `touchSideEffects` → 0；50 次后 records deepEqual，touches/audits 条数、meta 不变；同轮 self_recall 被 `INJECTED_THIS_TURN` 拒（**不是 clone 自比**）。(b) 合成快照纯函数单测：改 touchCount → 1 且 field=`touchCount`；改 curiosityState → 1；新增／删除记录另报。 |
| `touch_attestation` | 分母只算 success=true（3 条，失败 1 条排除）；self_report 2、instrumented 1；self_recall 抽检 2 抽 1 中 → 0.5。 |
| `anchor_stats` | 到期分母只含 reviewAt<=now（2 个：含边界），已复核 1 → 0.5；upcoming 不计；缺 reviewAt 记 invalidReviewAt。 |
| `tool_share` | userRequested/selfInitiated:false/非法 mode 全被排除 → total=3；taskShare=0.333333；target 0.33；descriptiveOnly=true；空 → null。 |

**既有验收（没改，只引用）**：`test/touch-service.test.mjs:819-866` 真 `handle.internal.projectForStep` ×50：全部记录 `deepEqual`，touch/audit 条数、meta 全等；随后同轮 self_recall 被 `INJECTED_THIS_TURN` 拒。本轮 `metrics-fixture` 也走同一条真 provider 路径复验 50 次（见上）。`deletion_residual` 已有 `cleanup.test.mjs`、`cleanup-wiring.test.mjs`。本轮新增的是分母 fixture，不重写它们。

**复现命令**（在本项目根）：

```powershell
node --test --test-concurrency=1 --test-isolation=none test/metrics-fixture.test.mjs
npm test
```

实跑结果见 `design/x-07-metrics-report.md`（该文件记录实际 count 与 exit 0）。

## 5. 生产埋点（2026-12-27 第三轮 + 2026-12-28 第四轮）：部分接入（PARTIAL）

**不是全接**：下面这些事件已经从真实 provider 路径发出，但只有 16 个指标被标为 `PARTIAL`；其余仍 `NOT_WIRED`。`PARTIAL` = 该指标的部分输入有真实事件，不等于是可交付的完整指标，也**不改变**任何硬验收边界。

**Collector** `src/telemetry/collector.mjs`
- `createTelemetryCollector({ now?, maxEvents?=500 })`：每个事件先过 `validateMetricEvent`（字段/枚举/id 白名单，不带原文），再入有界内存环；非法事件只进 `counters.invalid`。无 I/O、无网络、无持久化、无 timer；`emitTelemetry` 吞掉 telemetry 异常，**绝不影响业务结果**。**`counts`/`summary` 是 lifetime（含已 evict 的事件），由增量聚合 `createTelemetryAggregate` 维护：O(1) counters + 一个有界 FIFO 的 recall distinct id set（cap 256）+ encounter 纯计数；不保存全事件，也没有 opKey/encounter 的 per-key map（21:35 删 `lifetimeEvents`；21:38 再收紧 key state）**；`events` 是有界窗口（≤maxEvents），`window.summary` 是窗口汇总（`summaryScope:'lifetime'`）。非 slug 的合法 opKey/turnId 在生产者侧被 sha256 成 `h_<hex>` join id（保留样本、不泄露原文；验证器仍严格），所以不会因中文/空格 opKey 丢 write_gate 样本。
- `createAssociativeMemoryProvider` 默认**按 descriptor.ownerId 建独立 collector**（owner 隔离：B handle 的 `internal.metrics` 看不到 A 的 recordId/opKey），每个 owner 的 collector 传给自己的 recall bridge 与 handle。`opts.telemetry: null` 关闭；可传 factory `(ownerId)=>collector` 或自定义 collector（单对象 = 调用方自担共享）。没有改任何业务返回值。
- 只读入口：**`handle.internal.metrics({ sessionId, context })`**（别名 `metricsSnapshot`、`internal.telemetry.snapshot`）：**必须显式给合法 sessionId + context**，过与读入口同一套 Session Gate + owner:desk + global-pause 检查；**不再沿用 maintenance 的无参 fallback**（无 sessionId / 错误 session / 释放后 → `ok:false, code:NOT_OWNER`）。无写入。返回 `schema:'associative-memory-telemetry.v1'`, `wiring:'PARTIAL'`, `counters`, `counts`, `summary`（lifetime）, `events`（窗口）, `window`, 以及第四轮的 `readouts`。**事件计数保持 per-owner**；`readouts` 是 provider-wide 的 canonical/indexer 聚合计数（无 recordId/opKey/正文，不是事件），包括 `provenanceCoverage`、`anchorStats`、`index`。
- `snapshot.summary` 用增量聚合维护（分母口径同纯函数）：`writeGate`、`recall.candidates/distinctRecords`、`modeRoutes`、`callbacks.{admitted,dropped,droppedByReason,said,evaluated,hits,awaiting,hitRate}`、`touch.{applied,byAttestation,byVia,revives,byFromState,sampling}`、`decay`、`dnm.filtered`、`encounter`、`contradictions.{opened,closed}`、`deletionResidual.{cases,zero,nonzero,maxResidual,...}`、`toolShare`。**为保持有界，lifetime 的 writeGate 只留 outcome 计数、不再按 opKey 去重**（`replayed:true` 仍进 `excluded.replay`；正常 producer 每个逻辑写只发一条非重放事件）；encounter 只留计数、recall distinct 为 cap 256 的有界 FIFO。原始 `events` 只有 id/枚举/数值/hash；lifetime 不另存全事件。

**本轮真实发出的事件（位置 → 字段）**

| 事件 | 真实发点 | 关键字段 | 用到的指标/读数 |
|---|---|---|---|
| `write_gate_attempt` | `handle.write` 结果后（curiosity：passed / not_curious / no_her_words / pending_sensitive；anchor：passed / pending_sensitive） | entry, outcome, opKey, recordId?, reason?, replayed?, turnId? | `write_gate_pass_rate` |
| `recall_candidate` | `recall-service` 的 `recall()` 返回后（授权通过的 hits） | recordId, mode, turnId? | `recall_success` 候选侧 |
| `mode_route` | 同上（仅 `request.turnId` 存在；projection 路径会带 turnId） | turnId, mode, selfInitiated?, userRequested? | mode 路由分布、`summary.toolShare`（排除显式 selfInitiated=false/userRequested=true）；`mode_misroute` 仍缺纠正标签 |
| `callback_admitted` | `handle.projectForStep` 结果后（clue.kind='callback'） | recordId, turnId?, mode | callback 候选入闸计数 |
| `callback_dropped` | `handle.projectForStep`：callbacks 候选里有 recordId 但没被 admitted | recordId, turnId?, mode | `callback_dropped` |
| `touch_applied` | `handle.internal.curiosity_touch` 成功 applied 后（读 before 记录） | recordId, touchId, via, attestation, fromState, toState, turnId? | `dormant_revive`（revive 计数）、`touch_attestation`（分布） |
| `decay_transition` | `handle.internal.maintenance.runDecay` 结果数组 | recordId, toState（cooling/dormant）或 outcome=expired | decay 计数 |
| `dnm_filtered` | `recall-service` 候选循环里 `dnm.blocksRecord(record)` 为真 | recordId, reason=dnm, turnId? | DNM 过滤计数 |
| `encounter_noticed` | `handle.internal.record_encounter` 成功后 | encounterId | encounter noticed cohort |
| `encounter_outcome` | `handle.internal.encounter.spark/ignore` 终态；`maintenance.runEncounterSweep` 的 expired | encounterId, outcome=sparked/ignored/expired | `encounter_spark_rate` |
| `contradiction_open` | `handle.write` 自动冲突打开；`contradiction.open/openFollowUp` 成功 | contradictionId, recordId? | contradiction open 计数 |
| `contradiction_close` | `contradiction.resolve`（非 needs_more）/ `supersede` 成功 | contradictionId, outcome=ok | contradiction close 计数 |
| `callback_said` | `handle.internal.recordUnderstanding` 成功且 non-replay | callbackId, turnId?, hit（=status `followed`） | `callback_said`、`callback_hit`（hits/evaluated） |
| `forget_cleanup` | control `deleteRecord` 成功结果 / `cleanup.deletionResidual` 仅对 forgotten/tombstoned | recordId, count（residual）, outcome=ok/failed | `deletion_residual`（summary.deletionResidual） |

**第四轮 readout（不是事件；无 id／无正文；provider-wide 聚合，事件计数仍 per-owner）**：
- `readouts.provenanceCoverage`：从 canonical 非-forgotten records + linked evidence（`verification='snapshot_verified'` 为 external）按 `provenanceCoverage` 纯函数口径 → `{denominator,numerator,rate,byKind,byExternalEvidence,excluded}`。
- `readouts.anchorStats`：anchor 记录（排除 forgotten/retracted/superseded/tombstone，与 review queue 同源）+ 当前周期的 `anchor_reviewed` 审计（at >= 当前 reviewAt）→ `anchorStats` 输出 `{total,byKind,due,reviewedDue,upcoming,reviewRate,...}`（provider `now` 判到期；safety 提醒/撤销计数未单列）。
- `readouts.index`：`indexer.metrics()` 的 `index_lag` / `index_retry` 等（最近成功批 / 累计失败；无阈值）。

**`METRIC_DICTIONARY[*].wiring`（代码是事实源）**
- `PARTIAL` 16：前轮 8（`write_gate_pass_rate`、`recall_success`、`callback_dropped`、`encounter_spark_rate`、`mode_misroute`、`dormant_revive`、`contradiction_age`、`touch_attestation`）+ 第四轮 8（`callback_said`、`callback_hit`、`provenance_coverage`、`deletion_residual`、`index_lag`、`index_retry`、`anchor_stats`、`tool_share`）。
- `NOT_WIRED` 3：`encounter_distraction_rate`（无 follow-up label）、`touch_side_effects`（已有 50 次验收，未做日常 before/after diff 埋点）、`dependency_autonomy`（X-08 未做，仅 schema）。
- 测试：`test/telemetry-wiring.test.mjs`（8）用真 Provider/Repository/`handle.write`/`projectForStep`/`curiosity_touch`/`runDecay`/encounter/contradiction/record_understanding/control delete 操作，断言事件与 snapshot；**含 per-owner 隔离（B 看不到 A 的 recordId/opKey）、无参 metrics 必须 NOT_OWNER、evict 后 counts=summary=3 / window=2、长跑 600 条后 summary=603 / events=2、recall distinct capped、encounter 计数、callback_said/hit、readouts、deletion residual、tool_share 排除 userRequested**；`test/metrics-fixture.test.mjs`（17）只验纯函数分母；二者不能互相代替。`test/bug-hunt-x-local.test.mjs` 的 BH-XLOCAL-07/08/09 均已转绿。

**第三轮 review 修正（21:30，已落到上面口径）**：① collector 从 provider 共享改为 **per-owner**（每个 ownerId 一个 collector），`handle.internal.metrics` **要求显式 sessionId/context**（不再“有任一 bound session 就放行”）；② 非 ASCII/含空格 opKey 不再丢样本（生产者哈希为 `h_<hex>` join id；`counters.invalid` 保持 0）；③ anchor 的敏感卡 pending 标 `pending_sensitive` 而非 `passed`；④ `counts`/`summary` 为 lifetime、`events` 为窗口并另给 `window.summary`，evict 后不再互相矛盾。

**还没接 / 仍不完整的（不得夸大）**
- 缺 outcome label：`recall_success`（只有候选，没有「成功用上」）、`mode_misroute`（只有 route，没有纠正/抽检判错）、`encounter_distraction_rate`（无 follow-up label）、`dependency_autonomy`（X-08 未做，仅 schema）。`callback_hit` 目前是 record_understanding 的 self-report `followed`（她用/采纳），不是用户接住，仍仅诊断。
- 缺后续读数：`dormant_revive` 只算 revive 次数，14/30 天再使用率未接；`contradiction_age` 只有 open/close 事件，没有年龄快照；`touch_attestation` 没有抽检。
- 第四轮读数是 **readout**（provider-wide 聚合，无 id/正文；事件计数仍 per-owner）：`provenance_coverage`（provenanceCoverage readout）、`anchor_stats`（anchorStats readout；safety 提醒/撤销未单列）、`index_lag`/`index_retry`（indexer.metrics → readouts.index）、`deletion_residual`（forget_cleanup 事件 from control delete / cleanup.deletionResidual）。`touch_side_effects` 是既有 50 次注入验收，不是事件指标；`encounter_distraction_rate` / `dependency_autonomy` 仍 NOT_WIRED。
- 覆盖边界：事件只来自通过这些 handle 方法/真实 recall service 的调用；直接调用 service（没有注入 telemetry）不产生事件；敏感卡 accept 提交等少见的非 `handle.write` 写入口未覆盖；`read()` 的 DNM 过滤未计数（只计 recall candidate 的 DNM 过滤）；collector 只在内存中，重启丢失，没有外部 exporter。
- **X-07 仍未把 19 个指标全部做成可算的完整指标**；`PARTIAL` 这几个也不是硬验收。`PARTIAL` 只表示接线进了真实路径。后续任务见 §6（仍是建议，未立项）；DEC-06/07 仍待主人。

## 6. 后续接线任务 / 未补（建议给 lead 排期，未立项）

| 建议 ID | 状态（本轮后） | 还差的 |
|---|---|---|
| X-07-W1 写入门事件 | **已做（handle.write）** | 敏感卡 accept 的 commitStagedWrite 等非 handle.write 入口；非 handle 直调 |
| X-07-W2 召回候选+结局 | **部分**：candidate 事件已接 | 「used/无需重复问/纠正」label（X-08）；`recall_outcome` |
| X-07-W3 callback 三件套 | **部分**：admitted/dropped + callback_said/hit（record_understanding）已接 | 真正的 post-output trace 与用户标注，不是 self-report followed |
| X-07-W4 邂逅 | **部分**：noticed/outcome 已接 | distraction 标注；funnel 的 ask/查阶段 |
| X-07-W5 mode | **部分**：mode_route 已接 | `mode_correction`/抽检 label |
| X-07-W6 touch | **部分**：touch_applied 已接 | 14/30 天复用窗；`touch_sample` 抽检（X-08/DEC-06） |
| X-07-W7 只读 snapshot | **部分**：summary 有 count + readouts（provenance/anchor） | contradiction age 完整 snapshot、safety 提醒/撤销计数 |
| X-07-W8 现有读数接统一读口 | **部分**：readouts.index（index_lag/index_retry）+ forget_cleanup 事件 | rebuildable 等其他读数、7 天窗 |
| X-07-X08 自主问卷 | **仅 schema** | X-08 未做，无数据 |

接线约束：新事件仍必须过 `validateMetricEvent`（白名单 + 枚举闭集 + ASCII id + hex hash；不带原文）；不得为指标写 canonical、扩权或改变规则。以上是建议，不是已立项任务。设计 §9 里尚未有分母的观察项仍保持不变。

**不编造数据、不硬验收、不拿观察指标代替规则真值表。**
