# M15 gate 缺口补齐 — 独立复核

- 复核：m15-gap-reviewer（只读代码/测试 + 独立复现脚本；未改 src/test）
- 复核窗口：2026-12-27 18:48–18:55（Asia/Shanghai）
- **最终全量：`npm test` exit 0；tests 604 / pass 604 / fail 0 / skipped 0（duration_ms 9410.42）。**
  开局那轮是 602；18:49:58 另一路 `m15-04` 补了 recall evidenceIds 修复及 2 条测试，所以最新为 **604**。
- 裁决：**先修，当前不可判 clean PASS / 不可清 M15 gate。** 修掉 B1（disputed 恢复越权）、接 B2（retract 仍无 provider 入口）、定 B3 的 50 次只读口径后可再进 gate 重跑；G2、G4 的其余项仍不能宣称关闭。

## 0. 二轮复验（2026-12-27 19:05）— 最终裁决

**`npm test` exit 0；614/614 pass / 0 fail / 0 skipped（duration_ms 12809.42）。B1–B5 均已修复，独立复现脚本转绿。裁决：可 clear M1.5 gate（本地/隔离层）；G2（真 host / M0-06/07 / sqlite-vec）与 G4 的 reviewAt 队列、tone/tool 仍为范围注记，不能宣称 M0 已过。**

- **B1**：`evidence-lifecycle` 的 RECOMPUTABLE 已含 disputed（保持 state=disputed，仍重算 confidence）；`contradiction-service.restoredResolutionState` 与 `consolidate.restoredResolutionState` 都按当前 linked evidence 调用共享 `evaluateRecordEligibility`，不够格把 active 钳为 provisional 并写回 confidence。重跑 `node design/m15-gap-review-repro.mjs`：retract 后 disputed record confidence 0.7→0.5→0.3；`resolve(dismissed)` 后 `state: 'provisional', confidence: 0.3, actualActiveEligible: false, invariantViolated: false`。新增 B1 回归 `evidence-lifecycle.test.mjs:962/1041`、`contradiction-service.test.mjs:1246/1288`；consolidate 的 SNAPSHOT_FIELDS 也纳入 confidence 以便 rollback 还原。**已修**。
- **B2**：provider 构造 `createEvidenceLifecycleService`（associative-memory-provider.mjs:299-320）并传给 handle；新增 gated `handle.internal.evidence.{retract,markStale,restore}`（handle.mjs:1416-1469 / 2138-2148，Session Gate + owner:desk + disabled/paused + global pause + disposed）。新增 provider 集成测试 `m15-gaps-provider-wiring.test.mjs:1044`（wrong-channel / global pause 拒、retract 降 provisional、restore 回 active、markStale 再降）。**已修**。
- **B3**：新增冷启动测试 `m15-gaps-provider-wiring.test.mjs:992`：无预热水位时第一次 `handle.recall` 就是 lazy 轮（curiosityState 可时间派生 decay、写 lazy_at），但 lastTouchedAt / touchCount / touchKinds / am_touch 不变；同小时后 50 次 recall 全等、50 次 projectForStep 仍全等。README 与 provider 报告 §B3/§5 #13 已写入此口径。**口径已补，不再是 blocker**。
- **B4**：`write` 仅在 `out.replayed !== true` 时调 `afterInquirySuccess`（handle.mjs:1792-1801）。重跑 `node design/m15-gap-review-replay-repro.mjs`：新 turn 重放旧 begin_inquiry 后 ctxB.inquiryIds 仍 `[]`，explore touch `applied:false, code:'INQUIRY_NOT_IN_CONTEXT'`、touchCount 0。新增 B4/R8-2 回归 `m15-gaps-provider-wiring.test.mjs:848`，`bug-hunt-m15-round8.test.mjs:186`。**已修**。
- **B5**：`write()` 统一对 `action==='begin_inquiry'` 调 `normalizeInquiryTrigger(request.trigger)`（handle.mjs:1739-1747），internal / write action / op / 嵌套 request 全部覆盖；测试 517 断言第二轮与 host write 的 manual 均 BUDGET。`runDueMaintenance` 读 `input.force===true` 切到 force 模式（handle.mjs:1299-1302），实测 `provider.runMaintenance({force:true}) → ran:true, reason:'forced'`。另修：水位写 provider 自己的 now 而非 caller now（handle.mjs:1176-1184,1233-1237,1287-1291；round8 R8-1 测试）、caller opKey 派生 `:decay/:encounter/:contradiction` 稳定子 key（handle.mjs:1239-1276；测试 420-436）、provider 时钟回拨不再锁死 lazy（scheduler:115-120；测试 973）。**已修**。
- 仍未验（非本轮新增、原 gate 已注记）：G2 M0-06/07 真 shared/pre-tool/真实 host/transport、sqlite-vec 路径；G4 anchor reviewAt 复核队列、tone/tool 白名单、向量路径。M2-01 仍仅隔离；consolidate report 未同步提及「resolution 重算 confidence」这条新行为（README/代码已写），建议 gate-lead 在最终矩阵里注明这是 B1 直接要求的例外而非违规升 confidence。

> 以下 §1–§5 是首轮（18:54）审查原文，保留作为修复前证据；其中 B1–B5 已在二轮关闭。

## 1. 原 5 缺口逐项

| 原缺口 | 本轮结果 | 独立结论 |
|---|---|---|
| G1 自动 lazy / 每日低峰 sweep | `maintenance-scheduler.mjs` + `handle.recall`/`handle.write` 成功后的 `autoMaintenanceAfterRound`；am_meta 水位；Encounter TTL / contradiction expireDue 同轮 | **本地层基本关闭**：路径是真实 handle 入口、非只有手调；但“50 次 recall 只读”不再无条件成立（见 B3），`provider.runMaintenance({force:true})` 实际不强制（B5） |
| G2 M0-06/07、真 host、sqlite-vec | 本轮未动 | **仍未验，未关闭**（M0 gate 条件；真实 shared/pre-tool/transport/host 都不在本次证明内） |
| G3 跨服务接线 | ① begin/evidence 成功自动 `addTurnContext`；② association suggested 候选进真实 Projection callbacks、followed→searched；③ contradiction/expireDue 接 provider/handle；④ internal begin_inquiry 归一 trigger | **大体关闭（本地）**，但 trigger 只归一 internal，`handle.write` 的 manual 仍可走（B5）；replay 会把旧 inquiryId 写进新 turn 上下文（B4）；真 host/pre-tool 仍属 G2 |
| G4 evidence retract | `evidence-lifecycle.mjs` 服务 + 10 测试（重算、审计、幂等、fail-closed） | **只补了服务层**：无任何 src import / 无 gated handle/provider 入口（B2）；disputed 期间 retract 后 resolve 可把无资格记录恢复 active（B1）；reviewAt 队列、tone/tool、向量仍缺 |
| G5 committed M1.5 全链 e2e | `test/m15-exit.e2e.test.mjs` 4 测 + `scripts/m15-exit-harness.mjs`；真 file-SQLite Repository + 真 provider；无 skip/todo | **关闭**；4 测 559 个 assert 调用点，真落库、重开重启；不含 retract（B2 未接所以没覆盖） |

## 2. 已核实而无需再补的（正面证据）

- G1：`test/m15-gaps-provider-wiring.test.mjs` 第 1/2/3 测确实通过 `handle.recall` 产生 automatic decay；水位阻止重复，跨小时再次 due，UTC low-peak 02–05 内 sweep 且同日不重复、跨日恢复；第三测覆盖 wrong-channel、未绑定、global pause、descriptor pause、released 均不改 record/不写 lazy_at/sweep_day。`now` 走 provider clock 的 `toIsoTime`（UTC `Z`），`dayKeyOfIso` 取的是规范化后的 UTC 日期；不是本地时区。
- G1 没有 setInterval/setTimeout；`projectForStep` 没有挂维护钩子，50 次 projectForStep 仍全等（touch-service.test.mjs:819 等仍绿）。
- G3：turn context 确实用 `handle.write` 成功后的同一路径（internal aliases 也走 `write()`），不是测试专用缝；`begin_inquiry` 的 `ok` 返回 `inquiryId`、`record_evidence` 返回 `evidenceId` 与 afterInquirySuccess 字段吻合。callback 用真实 `projectionRuntime.projectForStep`，Projection 的 quota/DNM/recordFilter 都还在；测试断言 mixed 1、task 0、同 turn 第二次 0。`record_evidence` 也会自动进 context（e2e #4）。
- G4 retract 服务：`recomputeRecord`（evidence-lifecycle.mjs:329-407）用 `tx.listEvidenceForRecord` + 同一 `computeConfidence` 重算，active 失格→provisional；`record_confidence_recomputed` 审计；重复 no-op；同 opKey 同载荷回放/异载 STALE；失败事务回滚。仅按直接 evidence link 找引用者（Repository.listRecordsForEvidence:1107）。
- G5 e2e：不是 mock repository；4 条 test 各自 mkdtemp 文件库，`t.after` 关闭+删目录；`openWorld()` 为真 `createAssociativeMemoryProvider` + `registerConsumer` + `bindSession`。重启读回、opKey 回放、真实 index、DNM 全路径都断言。没有 `test.skip`/`todo`/空 `assert.ok(true)` 之类容错；`try/catch` 只在清理/注释里。4 条中 #1 的自动 decay 走普通 `handle.recall`、#2 的自动 expiry 走普通 recall，不是显式 maintenance。
- F1（recall/projection 丢 evidenceIds）在复核期间被 `m15-04` lane 修复：`recall-service.mjs` 的 `hydrateEvidenceIds`（413-438, 606, readRecordForRecall）已接；`recall-router.test.mjs` 新增 2 条（729, 771）。**不再列问题**；e2e 旧文件未改断言，但新单测覆盖。
- M2-01 仅隔离开工：`consolidate-service.mjs` 只 patch `state/supersedes/supersededBy`（recordSnapshot:182-188，SNAPSHOT_FIELDS:136），不写 confidence / importance / storage/retrieval strength / touch 字段 / am_touch / AssociationEdge / am_evidence 原文；merge 只 additive 加 `am_record_evidence`，不改 gist/herWords。`groups[].records[].herWordsDigest` 只存 sha256；changeSet 无正文。dryRun 是真实事务内演算后 throw rollback（已测逐表全等）；apply 是单个 executeOperation 事务（验证失败/注入抛错整批回滚，含 audit/idempotency）；rollback LIFO+状态/生成代际核对；权限与 generation 测试 21/22/23/24 覆盖。未接 provider 是任务声明范围（M2-01 隔离），不应当成缺陷。小注：`getChangeSet/listChangeSets/verifyChangeSet` 无 authenticate 且 changeSet 含 generation，如 generation 视为 bearer 值，接线时要脱敏/加门禁；本轮不影响隔离结论。

## 3. 问题（按严重度，≤5）

### B1（高）evidence retract 跳过 disputed 后，contradiction resolution 把无资格记录恢复 active

- 代码：`evidence-lifecycle.mjs:128` 的 `RECOMPUTABLE_RECORD_STATES = active|provisional`，`recomputeRecord` 在 :344 对 disputed 直接返回；`contradiction-service.mjs` 的 `restoreRecordState`（:838-853）与 `stateBeforeDispute`（:546-559）按 opening audit 的 `from=active|provisional` 写回，**不重跑 activeEligible/confidence**。dismissed 在 :994-997，superseded winner 在 :1060-1094，retracted 恢复其余侧在 :1140。`consolidate-service.mjs` 的 `applyResolveContradiction`（:955-965 dismissed、:1012-1050 superseded、:1066-1073 retracted）复制了同一逻辑。`test/evidence-lifecycle.test.mjs` 第 10 测只是 `repo.updateRecord(...,{state:'disputed'})` 后断言 retract 不动 disputed，**没有覆盖随后 resolve**。
- 独立复现：`node design/m15-gap-review-repro.mjs`。两条 strong evidence 建 active(0.7) A/B → open contradiction（双方 disputed）→ retract A 的两条 evidence → `contradiction.resolve(dismissed)`。
  - 输出：`state: 'active', confidence: 0.7, evidence: [A1 retracted, A2 retracted], actualActiveEligible: false, actualConfidence: 0.3, invariantViolated: true`。
- 影响：retract 后的证据还能“作依据”把引用记录恢复成 active 0.7；直接打穿 gate §3 #4 和 M15-10 的 evidence-aware resolution 承诺，也绕过了 evidence-lifecycle 的 fail-closed 降级。任何“先 disputed 锁住不重算、后 resolve 恢复旧状态”的路径都能触发。
- 建议：在 contradiction resolve 的 winner/restorer 路径、以及 consolidate 的 resolveContradiction 分支恢复 state 前/后，按当前 linked evidence 重算（复用 evidence-lifecycle 的 computeConfidence+activeEligible 规则）；不满足则钳到 provisional 并写重算审计；并补“disputed 期间 retract → dismissed/superseded/retracted 各分辨率”回归。最低限度要把 `stateBeforeDispute` 的恢复改为 clamp，不得盲信 opening audit。这应是清 gate 前 blocker。

### B2（高，G4 未清）evidence retract 只有服务，provider/handle 不可达

- 事实：`grep evidence-lifecycle src/` 只在 `src/services/evidence-lifecycle.mjs` 自身命中；`createEvidenceLifecycleService` 没有被 provider/handle 构造或引用。`handle.internal` 无 evidence.retract/stale/restore 入口，`provider` 也没有。10 条测试全部直接 new service + repo，没有 Session Gate / global pause / descriptor pause / owner:desk channel 的真正 gated 入口。
- 影响：主人/她在真实会话里没有办法调用 retract；原 gate §3 #4 的“证据 retract 后引用不能再作依据、索引/状态重算、审计可追”只是**可直接调用的服务 API 已存在**，不是已接通的 M15 能力。G4 相关验收不能被算已关。
- 建议：按其他治理接口的同一 Session Gate+disposed+descriptor enabled/paused+global pause 口径，接 `handle.internal.evidence.retract/stale/restore`（或 provider 私有入口），内部固定 owner:desk、把 actor 归一（用户/她）；然后补一条 provider e2e（begin/evidence→appraise→retract→recall 降级），并把 B1 的 resolve 回归放同一路。未接前 gate 只能写 G4 PARTIAL。

### B3（高，验收口径）自动维护挂 recall 后，“50 次只读”只在温水位下成立

- 事实：`handle.recall` 成功后无条件 `autoMaintenanceAfterRound`（handle.mjs:362/371）；首次/到期轮 `runMaintenanceBatch` 会写 `maintenance.lazy_at`（以及低峰 `sweep_day`）、审计并运行 decay。本轮新 G1 第 1 测（m15-gaps-provider-wiring.test.mjs:200-218）自证：T0 第一次普通 `handle.recall` 就把 `rec_g1_local_old` 从 fresh 变 dormant、写 `lazy_at=T0`、审计 +1。
- 而旧的“50 次只读”回归仍是绿的，是因为它们先通过 handle 写入了 record，第一次 write 已把水位预热在同一小时，后续 50 次 recall 才 `not-due`：`test/indexer.test.mjs:710-731`（metaBefore 的比较）、`test/provider-handle.test.mjs:677-706`、`test/m1-exit.e2e.test.mjs:503-533`（meta/audit 全等）。冷启动/超过一小时后第一次 recall 会改 curiosityState 和 am_meta；`curiosityState` 正是 M15-11-01 原文说“不变”的字段。
- 影响：字面上 M15-11-01 的“50 次系统注入/自动 recall 后 lastTouchedAt/touchCount/curiosityState 不变”被本轮 auto recall 维护破坏（只有 50 次 projectForStep 仍纯只读）。两个要求（lazy 维护必须发生 vs 50 次 recall 全等）需要在验收口径上二选一，不能靠旧测试温水位掩盖。
- 建议：把 50 次只读验收限定为 projectForStep/纯注入，并在 gate 写明“recall 是 lazy 维护轮，可时间派生 decay”；若坚持字面 50 次 recall 只读，则把维护只挂 write/host round。无论哪种，补一条冷启动+到期 clock 的 50 次 recall 测试并断言哪些字段允许变（touch 不变），别用预热水位当证据。

### B4（中）replay 的 write 也会自动写 turn context：旧 inquiryId 注进新 turn，explore 成功

- 代码：`handle.mjs:1658-1663` 只判断 `out.ok === true`，没判 `out.replayed`；随后 `afterInquirySuccess`（674-737）把 `out.inquiryId`/`out.evidenceId` 加进 `addTurnContext(sessionId, undefined, ...)` 的当前权威 turn。
- 独立复现：`node design/m15-gap-review-replay-repro.mjs`：turn-A begin_inquiry（opKey P，得 inquiryId）→ projectForStep(turn-B)（ctxB 空）→ 同 opKey 重放 begin_inquiry（`replayed:true`）→ `ctxB.inquiryIds` 变成 `[旧 inquiryId]` → 用旧 inquiryId 做 explore touch 得 `applied:true`、touchCount 1。`record_evidence` 重放同理。
- 影响：G3 刚接的 explore gate 被重放绕过（跨轮）；重放本应无新副作用。正常客户端重试/换 turn 也会触发。
- 建议：`afterInquirySuccess` 只对 `out.replayed !== true` 执行（或只记录本轮写入发生的 turn 上下文），补“跨 turn replay 不污染 context / explore 被拒”的回归。

### B5（中）G3 trigger 权威只归一 internal；`provider.runMaintenance({force:true})` 文档失实

- trigger：`handle.beginInquiry`（1740-1754）把 internal/agent 面的 manual 归一为 interest-gate，但 `handle.write({action:'begin_inquiry', request:{trigger:'manual'}})` 仍把 caller manual 一路送到 `inquiry-service.mjs:627` 的 `isAuto = trigger !== 'manual'`，可免 UTC 日自动 inquiry 上限。报告自己承认这是 host 权威边界（测试 #7 反而固定 host manual 成功）。在 M0-07 真 host 信号未过前，不能把 G3 的 “trigger 可靠来源”算干净关闭；建议统一 service 层权限来源（区分 host 与 agent 调用者，或把 manual 归 host 专用入口）并写清剩余边界。
- force：`associative-memory-provider.mjs:544-591` 的 `runMaintenance(input)` 转发到 `handle.internal.maintenance.runMaintenance`，而后者是 `runDueMaintenance`（handle.mjs:1971, 1249-1251），`runMaintenanceBatch(input,'due')` 忽略 `input.force`。实测 `provider.runMaintenance({now:12:30, force:true}) → ok:true, ran:false, reason:'not-due'`；只有 `handle.internal.maintenance.runAllMaintenance` 才 `forced`。报告 §1.4 与 provider 注释（:535）说 `{force:true}` 可强制是错的。建议 routing force→force 或删掉该承诺，补一条测试。

## 4. 复核用独立命令

```text
cd associative-memory
npm test                                                     # 604/604, exit 0
node design/m15-gap-review-repro.mjs                         # B1: active 0.7 with all evidence retracted
node design/m15-gap-review-replay-repro.mjs                  # B4 + B5
```

`design/m15-gap-review-repro.mjs` 与 `design/m15-gap-review-replay-repro.mjs` 都是只读复现脚本（临时文件/SQLite 文件，结束删除；不碰真实 profile）。

## 5. 最终判断

- **可重跑 gate 的前提**：修 B1 并补回归；接 B2 的 provider 入口；对 B3 明确验收口径并补冷启动测试。B4/B5 可随后但应在 gate 报告记为 known。
- **不可现在就判 clean PASS**：604/604 只证明当前断言全绿；B1 是真实的 active-eligibility 失守，B2 是 G4 未接 provider，G2（shared/pre-tool/host/vec）与 G4 的 reviewAt/tone-tool/向量仍是原 gate 的 NOT_VERIFIED。
- **G5 已可算关闭**：4 条真 provider+file Repository e2e 已 committed 且覆盖 commit/restart/G1 自动轮；没有用 skip/容错断言掩盖新变化。
- **G1 本地自动维护已接头**，但不是无保留关闭：B3 的 50 次口径需 gate-lead 决定。
