# X-07 报告 — 指标字典、分母 fixture 与生产埋点（部分接入）

> 2026-12-27 第三轮 + 2026-12-28 第四轮（21:30/21:35/21:38 review 修正 + 8 个原 NOT_WIRED 接入）· 任务原文 `../../design/associative-memory-tasks-v1.1.md:152`；架构 §10（`../../design/associative-memory-architecture-v1.0.md:278-297`）。
> 当前结论：**字典 + 分母纯函数 + fixture 已交；生产埋点已部分接入（PARTIAL），不是全部 NOT_WIRED，也不是全接**。
> 16 个指标 `PARTIAL`、3 个仍 `NOT_WIRED`（事实源：`METRIC_DICTIONARY[*].wiring`）。只有 `deletion_residual=0` 与 `touch_side_effects=0` 是硬验收；其它都是观察，不硬验收。

**2026-12-28 第四轮（追加接入 8 个原 NOT_WIRED）**：`callback_said`、`callback_hit`（`record_understanding` → callback_said/hit）、`provenance_coverage`（readouts readout）、`deletion_residual`（forget_cleanup 事件）、`index_lag`/`index_retry`（readouts.index）、`anchor_stats`（readouts.anchorStats）、`tool_share`（summary.toolShare）。**仍是 PARTIAL，不硬验收**。仍 NOT_WIRED 仅 3 个：`encounter_distraction_rate`（无 label）、`touch_side_effects`（验收有、日常埋点无）、`dependency_autonomy`（X-08 未做）。`telemetry-wiring.test.mjs` 8 tests。

**21:35 / 21:38 review 修正（已落代码）**：`lifetimeEvents` 无界数组已删除；lifetime `summary`/`counts` 改由 `createTelemetryAggregate` 增量聚合，`events` 仍是 ≤maxEvents 的唯一事件窗口。21:38 再把残留的无界 key state 清掉：`writeGate` 只留 outcome 计数（删 `byKey`），encounter 只留 noticed/sparked/ignored/expired 计数（删 `encounterStates`），recall distinct 用**有界 FIFO set（`TELEMETRY_RECALL_DISTINCT_CAP=256`）**（删无界 `recallRecords`）。`counts` 直接取 `summary.eventCounts`，evict 后仍一致。

**21:52 BH-X2 修正（`design/bug-hunt-x2-local.md`，已落代码/回归）**：① `anchorStats.reviewed` 只认当前复核周期（`anchor_reviewed` 审计 at >= 当前 reviewAt；上期续期不算本期）；② `anchorStats` 与 anchorReviewQueue 同过滤，排除 forgotten/retracted/superseded/tombstoned anchor；③ `cleanup.deletionResidual` 的只读 probe 仅对 forgotten/tombstoned 记录发 `forget_cleanup`（活记录不污染 deletion_residual/allZero）。全量 **724 tests / 724 pass / 0 fail**（721 + bug-hunt-x2 3 回归）。

**21:30 review 修正**（已落代码/测试）：① collector 从 provider 共享改为 **per-owner**（B 的 `internal.metrics(scopeB)` 看不到 A 的 recordId/opKey）；② `internal.metrics` 必须显式 `sessionId`+context，取消 maintenance 无参 fallback；③ 非 ASCII/含空格 opKey 在生产者侧哈希成 `h_<32hex>` join id，不再丢 write_gate 样本；④ anchor 敏感卡 pending 标 `pending_sensitive` 不标 passed；⑤ `counts`/`summary` 改 lifetime，`events` 仍是 maxEvents 窗口并附 `window.summary`（evict 后 counts=summary=3 / window=2）。

## 1. 本轮（第三轮）生产埋点改动

| 文件 | 改动 |
|---|---|
| `src/telemetry/collector.mjs`（新） | `createTelemetryCollector({now?,maxEvents?})`：用 `validateMetricEvent` 逐条校验后入**有界内存环**；无 I/O、无网络、无 timer；`emitTelemetry` 吞掉异常，绝不影响业务结果。`summarizeTelemetry(events)` 只从事件推导 `summary`。`counts`/`summary` 是 lifetime（含 evicted），`events` 是窗口，`window.summary` 是窗口汇总。`emitTelemetry` 在生产者侧把非 slug join id 规范成 `h_<sha256前32hex>`（不丢样本、不泄露原文）。`TELEMETRY_SCHEMA='associative-memory-telemetry.v1'`，`TELEMETRY_WIRING='PARTIAL'`。 |
| `src/provider/handle.mjs` | 新增可选 `telemetry` 依赖；在真实路径发事件：`handle.write`（write gate/anchor/auto-open contradiction）、`projectForStep`（callback admitted/dropped）、`curiosity_touch`（touch_applied，读 before 状态）、`runDecay`（decay_transition）、encounter（noticed/outcome/sweep）、`contradictionCall`（open/close）。新增 gated 只读入口 **`handle.internal.metrics`** / `metricsSnapshot` / `telemetry.snapshot`；**必须显式 sessionId+context**（无参/错误 session/release 后 NOT_OWNER）；anchor pending 标 `pending_sensitive`。 |
| `src/services/recall-service.mjs` | 接受 `opts.telemetry`；真实 `recall()` 后发 `recall_candidate`、`mode_route`（仅 request.turnId 存在时）；候选循环命中 DNM 时发 `dnm_filtered`。 |
| `src/provider/associative-memory-provider.mjs` | 默认**按 descriptor.ownerId 建独立 in-memory collector**（owner 隔离），传入该 owner 的 recall bridge 与 `createHandle`；`opts.telemetry:null` 关闭，可传 factory `(ownerId)=>collector`。不改任何业务返回值。 |
| `src/telemetry/metrics.mjs` | 增加 `PARTIAL`/`NOT_WIRED` wiring 字段（16 个 PARTIAL）；事件名白名单加入 `callback_admitted`、`decay_transition`、`dnm_filtered`（共 39 个唯一名）。 |
| `test/telemetry-wiring.test.mjs`（新，**8 tests**） | 真 Provider + in-memory Repository：collector 校验/环/evict-lifetime、长跑 600 条后 summary=603 / events=2；`handle.write` write gate pass/reject；per-owner 隔离（B 看不到 A 的 recordId/opKey）；`projectForStep` recall/mode/callback admitted+dropped/DNM filter；decay/touch/encounter/contradiction 事件与 summary；无参/错误 session/release 后 NOT_OWNER；**recall distinct set capped / encounter counters**；`record_understanding` → callback_said/hit；readouts（provenance/anchor/index）、forget_cleanup、tool_share。 |
| `test/metrics-fixture.test.mjs` | wiring 断言改为 16 个 PARTIAL + 3 个 NOT_WIRED（17 tests，原分母 fixture 不变）。 |
| `src/services/control-service.mjs` + `src/provider/handle.mjs`（第四轮） | 可选 telemetry 注入；`deleteRecord` / `cleanup.deletionResidual` 成功结果发 `forget_cleanup`（count=residual）；`metricsSnapshot` 附 `readouts`（provenanceCoverage/anchorStats/index）；`recordUnderstanding` 成功发 `callback_said`。**不改业务结果/权限/正文**。 |

**没有改业务规则／业务结果**：没改 `write-service`、`touch-service`、`encounter-service`、`contradiction-service` 等业务代码；只在 handle 包装真实结果并在 recall-service 里加事件发射。所有事件受白名单约束，只带 id／枚举／数值／hash，不带原文。

## 2. 接了什么（真实路径 → 事件）

| 事件 | 真实发点 | 关键字段 |
|---|---|---|
| `write_gate_attempt` | `handle.write` 结果后：curiosity 的 passed / not_curious / no_her_words / pending_sensitive；anchor 的 passed / pending_sensitive | entry, outcome, opKey, recordId?, reason?, replayed?, turnId? |
| `recall_candidate` | `recall-service` 的 `recall()` 结果（授权通过的 hits） | recordId, mode, turnId? |
| `mode_route` | 同上（仅 request.turnId 存在；projection 路径带 turnId） | turnId, mode, selfInitiated?, userRequested? |
| `callback_admitted` | `handle.projectForStep` 结果后 `clue.kind==='callback'` | recordId, turnId?, mode |
| `callback_dropped` | `handle.projectForStep` 中未 admitted 的 callbacks 候选 | recordId, turnId?, mode |
| `touch_applied` | `handle.internal.curiosity_touch` applied 成功后（before 快照） | recordId, touchId, via, attestation, fromState, toState, turnId? |
| `decay_transition` | `handle.internal.maintenance.runDecay` 的 cooled/dormant/expired 数组 | recordId, toState（cooling/dormant）或 outcome=expired |
| `dnm_filtered` | `recall-service` 候选循环 `dnm.blocksRecord(record)` | recordId, reason=dnm, turnId? |
| `encounter_noticed` / `encounter_outcome` | handle 的 record_encounter / spark / ignore / sweepExpired | encounterId, outcome=sparked/ignored/expired |
| `contradiction_open` / `contradiction_close` | `handle.write` 自动冲突；`contradiction.open/openFollowUp`；`resolve`（非 needs_more）/`supersede` | contradictionId, recordId?, outcome=ok |
| `callback_said` | `handle.internal.recordUnderstanding` 成功 non-replay（association suggested → mentioned/followed） | callbackId, turnId?, hit=status followed | 
| `forget_cleanup` | `control.deleteRecord` / `cleanup.deletionResidual` 成功结果 | recordId, count=residual, outcome=ok/failed |

**第四轮 readouts（不是 event；无 id/正文；provider-wide 聚合，事件计数仍 per-owner）**：`readouts.provenanceCoverage`（non-forgotten records + evidence → provenanceCoverage）、`readouts.anchorStats`（anchor fields + anchor_reviewed audits → anchorStats）、`readouts.index`（indexer.metrics()；`index_lag`/`index_retry`）。`summary.deletionResidual` 来自 forget_cleanup 事件；`summary.callbacks.{said,evaluated,hits,awaiting,hitRate}` 来自 callback_said；`summary.toolShare` 来自 mode_route（尊重 selfInitiated/userRequested）。`callback_hit` = callback_said.hit `followed`（她自报，不是 post-output trace/user annotation，仍诊断）。

**读入口**：`handle.internal.metrics({...scope})`（别名 `metricsSnapshot`、`telemetry.snapshot`）**必须显式 sessionId+context**，走 Session Gate + owner:desk + global-pause 检查；**不再沿用 maintenance 的无参 bound-session fallback**，无 sessionId / 错误 session / 释放后都 `ok:false, code:NOT_OWNER`。返回 **per-owner collector 的** `{ok,schema:'associative-memory-telemetry.v1',generatedAt,wiring:'PARTIAL',counters,counts,summary,summaryScope:'lifetime',window,events}` + 第四轮 `readouts`（provider-wide 计数、无 id/正文：`provenanceCoverage`、`anchorStats`、`index`）。无写入、无 HTTP／外网 exporter。

**summary 由增量聚合维护（与纯函数同口径，不再存全事件）**：`writeGate`、`recall.{candidates,distinctRecords}`、`modeRoutes`、`callbacks.{admitted,dropped,said,evaluated,hits,awaiting,hitRate}`、`touch.{applied,byAttestation,byVia,revives,byFromState,sampling}`、`decay`、`dnm.filtered`、`encounter.spark`、`contradictions.{opened,closed}`、`deletionResidual`、`toolShare`。**`counts`/`summary` 是 lifetime（含 evicted 事件）；`events` 是 maxEvents 窗口（唯一的事件副本）；`window.summary` 是窗口汇总。** 完整字段见字典 §5。

**wiring 现状（`METRIC_DICTIONARY[*].wiring`）**：
- `PARTIAL` 16：前轮 8（`write_gate_pass_rate`、`recall_success`、`callback_dropped`、`encounter_spark_rate`、`mode_misroute`、`dormant_revive`、`contradiction_age`、`touch_attestation`）+ 第四轮 8（`callback_said`、`callback_hit`、`provenance_coverage`、`deletion_residual`、`index_lag`、`index_retry`、`anchor_stats`、`tool_share`）。
- `NOT_WIRED` 3：`encounter_distraction_rate`、`touch_side_effects`、`dependency_autonomy`。

`PARTIAL` 只表示部分输入有真实事件/readout，**不是完整指标**：`recall_success` 无 success 标签；`mode_misroute` 无纠正；`dormant_revive` 无 14/30 天再用；`contradiction_age` 无 age 快照；`touch_attestation` 无抽检；`callback_hit` 是 `record_understanding` 的 self-report followed，不是用户标注；`tool_share` 未做 7 天窗。**全部仍不硬验收。**

## 3. 验证（本轮实测）

| 运行 | 结果 |
|---|---|
| 本轮开工前 `npm test` 基线 | **687 tests / 687 pass / 0 fail / exit 0** |
| `node --test --test-concurrency=1 --test-isolation=none test/telemetry-wiring.test.mjs` | **8 / 8 pass，exit 0** |
| `node --test --test-concurrency=1 --test-isolation=none test/metrics-fixture.test.mjs` | **17 / 17 pass，exit 0** |
| 本轮后全量 `npm test` | **698 tests / 698 pass / 0 fail / 0 skipped / exit 0**（21:1x；第三轮首交） |
| **21:30 review 修正后全量** | **708 tests / 708 pass / 0 fail / 0 skipped / exit 0**（707 里的 9 红全部转绿：M0-05 4、X-01 2、X-07 3；本卡新增 1 条 per-owner test）→ 21:31 复跑 **713 / 713 pass**（并行 lane 再 +5），exit 0 |
| **21:35 内存修正后全量** | **714 tests / 714 pass / 0 fail / 0 skipped / exit 0**；`telemetry-wiring` 5/5、`metrics-fixture` 17/17 绿 |
| **21:38 key-state 收紧后全量** | **715 tests / 715 pass / 0 fail / 0 skipped / exit 0**；`telemetry-wiring` 6/6、`metrics-fixture` 17/17 绿 |
| **21:45 第四轮 8 个原 NOT_WIRED 接入后全量** | **721 tests / 721 pass / 0 fail / 0 skipped / exit 0**；`telemetry-wiring` 8/8、`metrics-fixture` 17/17 绿 |
| **21:52 BH-X2 修正后全量** | **724 tests / 724 pass / 0 fail / 0 skipped / exit 0**；`bug-hunt-x2-local` 3/3、`telemetry-wiring` 8/8 绿 |
| `handle.internal.metrics` 门禁 | 错误 session：`ok:false, code:NOT_OWNER`；无参/仅 context：`ok:false`；`releaseSession` 后：`ok:false, code:NOT_OWNER`（telemetry-wiring test 1/2） |

实际验证场景（`test/telemetry-wiring.test.mjs`）：
1. collector：有效事件入环；带 `herWords` 原文、缺 join id 的事件被拒绝并计 invalid；环满 evict 后 counts/summary=3、window=2；snapshot 返回副本。
2. write gate：真 `handle.write` 的 `NOT_CURIOUS`、`NO_HER_WORDS`、成功各 1 → `summary.writeGate.denominator=3, numerator=1, rate=1/3`；事件无 herWords/gist 文本、全部通过 `validateMetricEvent`；`counters.invalid=0`。
3. recall：真 `projectForStep` → `recall_candidate` + `mode_route`；真 callback 候选 → admitted（companion）与 dropped（task，配额 0）；真 DNM 添加后 `handle.recall` → `dnm_filtered`（hits 0）。
4. 真 15 天 decay → `decay_transition` cooling/cooled；真 `curiosity_touch` → `touch_applied` cooling→fresh，`summary.touch.revives>=1`、byAttestation.self_report、byVia.self_recall；真 encounter record+spark → noticed/sparked；真冲突写入 → `contradiction_open`，resolve → `contradiction_close`。
5. per-owner：同一 provider 注册 owner2（session desk-2）→ B 的 metrics 初始 events=0、无 A 的 recordId/opKey；B 写后 A counts 不变、A events 无 B recordId/opKey；B 用 A session 也不被授权。
6. 第四轮 callback：真 `handle.internal.associate` 造候选 → 真 `recordUnderstanding`（followed:true）→ `callback_said` 事件带 `hit:true`；`summary.callbacks.{said,evaluated,hits,hitRate}` 可算；重放不双计；不带 herWords。
7. 第四轮 readout/delete：真 anchor + seed → `readouts.provenanceCoverage` / `readouts.anchorStats` / `readouts.index`；真 `control.deleteRecord` → `forget_cleanup` 事件与 `summary.deletionResidual`；真 `handle.recall` 带 selfInitiated=true 与 false 两轮 → `summary.toolShare.total===1`（false 被排除）。

**与 bug-hunt-x-local 对应**：BH-XLOCAL-07（中文 opKey 不再丢样本，`counters.invalid=0`、denominator+1）、BH-XLOCAL-08（anchor pending 不标 passed）、BH-XLOCAL-09（lifetime counts==summary；evict 后 denominator=3）、BH-XLOCAL-11（无参 metrics 不放行）——均单测已转绿并加入 `telemetry-wiring.test.mjs`（per-owner 无参/隔离）。

## 4. 上一轮 review 修正（保留）

- ① 上一轮把「19/19 NOT_WIRED」写清；**本轮为部分接入**（16 个 PARTIAL / 3 个 NOT_WIRED，见 §2/§3）。`NOT_WIRED` 不是「已经全接」；`test/metrics-fixture.test.mjs` 只是口径 fixture，真实事件/readout 由 `test/telemetry-wiring.test.mjs` 证。
- ② 50 次注入 fixture 不再是 clone 自比：`test/metrics-fixture.test.mjs` 用真 `createAssociativeMemoryProvider` + in-memory Repository 走 `handle.internal.projectForStep` ×50，真 repo 快照 `touchSideEffects=0`；另保留一个合成快照纯函数 diff 单测（明确不是验收）。既有 `test/touch-service.test.mjs:819-866` 仍绿。
- ③ `validateMetricEvent` 已加枚举闭集白名单、`metric` 白名单、ASCII id slug（拒绝中文/空白/超长）、布尔/hex 校验、至少一个 join id/sampleId；bug-hunt BH-M2R2-06 已修并转绿。
- ④ X-01：此前独立 review 把 `x-audit-closure-report.md` 的 CLOSED 打回；x-audit-closure 组先改判 PARTIAL，**21:15 又补 `handle.update` pin/unpin 与 safety notice/ack/revoke、3 测并改判 CLOSED**（见该报告头；本卡未改它）。任务母表快照仍 `[~]`，由 lead 复核回填。

## 5. 未决 / 不夸大

- **未全接（3 个 NOT_WIRED）**：`encounter_distraction_rate` 无标注；`touch_side_effects` 是既有 50 次注入验收、未做日常 before/after diff 埋点；`dependency_autonomy` 仅 schema（X-08 未做）。**第四轮已接的 8 个仍 PARTIAL**：`callback_said`/`callback_hit` 是 `record_understanding` 的 self-report followed，不是输出侧 trace 或用户标注；`recall_success` 无 success label；`mode_misroute` 无纠正/抽检；`anchor_stats`、`provenance_coverage`、`index_lag/index_retry` 是 provider-wide readout（无 id/正文，事件计数仍 per-owner），`deletion_residual` 是 forget_cleanup 事件，`tool_share` 是 mode_route 累计（无 7d 窗）。
- **覆盖边界**：只有经过这些 handle 方法 / 真 recall service 的调用才发事件；直接调用 service（无 telemetry 注入）不发；敏感卡 accept 提交等非 `handle.write` 写入口未覆盖；`read()` 的 DNM 过滤未计数；collector 只在内存中，重启丢失，无外部 exporter。`PARTIAL` 的这些指标**不是硬验收**，窗口/判读规则未变。
- **未改**：M0 gate、其它任务状态、设计正文；无真实 host／实机验证；`npm test` 全绿是本地隔离计数，不是 gate 结论。
- **DEC-06 / DEC-07 仍待主人**；字典默认窗口非阈值；不改规则。

## 6. 其它交付（前两轮沿用）

- `design/metrics-dictionary.md`：19 个指标完整口径（定义/单位/分子/分母/排除项/窗口/owner/判定者/来源/用途/状态）；§1 事件信封；§4 分母 fixture；§5 本轮生产埋点；§6 后续未补。
- `src/telemetry/metrics.mjs`：纯函数分母聚合与事件校验（`validateMetricEvent`、`rate`、`writeGatePassRate` 等）。
- `test/metrics-fixture.test.mjs` 17 tests：全部 19 指标的分母正反例；含 anchor 不计 write gate、recall 不按注入次数、callback dropped 不入 hit 分母、50 次真 provider 注入=0。
- 复现：`node --test --test-concurrency=1 --test-isolation=none test/telemetry-wiring.test.mjs`；`node --test ... test/metrics-fixture.test.mjs`；`npm test`。

**不编造数据、不硬验收、不拿观察指标代替规则真值表。**
