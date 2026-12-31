# M1.5 Gate 报告 — M15-11 验收与证据（缺口波次复验后定稿）

- 日期：2026-12-27（Asia/Shanghai）
- 执行：m15-gate-lead；**只读代码/测试并运行**。新增交付仅 `design/m15-gate-report.md`、`design/m15-acceptance-matrix.csv`、`design/m15-gate-evidence.json`；未改源码/测试。
- **最新冻结快照：2026-12-27T19:06:53+08:00**；97 个 src/test/scripts/migrations/fixtures/package 文件的 manifest SHA256：`474B6B2F792CD193BC6C01845665C69320DD9AE8BB9AAA63105B86394EBB342A`。最终重跑后哈希无变化。
- **最终全量：`npm test` exit 0；614 tests / 614 pass / 0 fail / 0 skipped**（runner `duration_ms` 9853.82；PowerShell 墙钟 10411 ms）。Node v24.22.2，npm 11.19.1。**45 个 test 文件逐个单跑全部 exit 0**。
- 版本说明：18:26 初版为 **CONDITIONAL PASS**（缺口 G1–G5）；19:05 缺口波次 + 独立 review 二轮复验后，B1–B5 全部修并转绿，**M15-11 gate 更新为 PASS（M1.5 本地/隔离实现层，带残余注记）**。历史见 §6。

## 0. Gate 结论

**结论：PASS（M1.5 本地/隔离实现层）；M15-11 gate 关闭（本地/隔离）。**

- **依据**：冻结树 614/614 全绿；独立 review 二轮 19:05 复验 614/614 且 B1–B5 全部转绿（`design/m15-gap-review.md`）；我独立重跑全量、独立 gap-review 复现脚本（exit 0）、并逐项读新测试：G1 自动维护、G3 跨服务接线、G4 evidence retract、G5 M1.5 全链 e2e 均已在 committed 代码/测试里闭合。上一轮 86 行矩阵的 8 个 GAP 全部转 PASS；现 **77 PASS / 8 NOT_VERIFIED / 1 GATE_PENDING / 0 GAP**。
- **残余注记（非 gate blocker，不得抹掉）**：G2 —— M0-06/07 真 shared/generation、pre-tool hook、真实 web transport、真实 host 注册/工具 dispatch/owner confirm、默认 native 的 committed 断言仍未验证；M0 gate 仍未过；只能 owner:desk-only fallback，不得宣称已判 shared 或全部检索受控。G4 残余 —— sqlite-vec 可用路径（本机没有 vec；仅 FTS5+keyword fallback 已验；邻接表 fallback 未找到）、anchor reviewAt 复核队列（M2-04）、mode 的 tone/tool 白名单未接。**这些不能称“M0 已过”、不能称实机接入/灰度。**
- **是否允许 M2 继续：允许，仅隔离/本地实现。** 树内已有 M2-01 consolidate-service（24 tests，含 gate/回滚）；本 gate 不对 M2-01 验收作独立背书，只允许其在隔离/本地层继续。真实 shared/pre-tool/host、backend 切换/灰度仍必须 M0 gate；**不允许**。
- **B3 口径注记**：普通 owner:desk `recall` 现在是 lazy 维护轮——cold-start/到期的第一次 recall 允许按时间派生 `curiosityState`/`am_meta` 水位（写 `maintenance.lazy_at`/`sweep_day`），但 `lastTouchedAt`/`touchCount`/`touchKinds`/`am_touch` 不变；50 次 `projectForStep` 纯注入仍全等，已 warm 无 due 的 50 次 recall 也全等。旧“50 次自动 recall 完全不改 curiosityState”的绝对口径不再适用。这是 M15-01 自动维护与 M15-11 原文的统一口径，**不是**仍待修的 bug。

## 1. 缺口波次复验（G1–G5 关闭 + B1–B5）

独立 review（`design/m15-gap-review.md`，18:48–19:05）首轮 604/604 判“先修”，列 B1–B5；二轮 19:05 最终 **614/614**，B1–B5 全部修并转绿，判“可 clear M1.5 gate（本地/隔离）”。我另行核对源码与新增测试，并重跑复现脚本：

- **G1 自动维护 — 已关闭**：`src/provider/maintenance-scheduler.mjs` + `handle.recall`/`handle.write` 成功后的 `autoMaintenanceAfterRound`；`am_meta` 水位 `maintenance.lazy_at` / `maintenance.sweep_day`，跨小时 due，UTC 02–05 低峰每日 sweep，无 timer；同一轮也跑 Encounter TTL sweep 与 contradiction `expireDue`。`test/m15-gaps-provider-wiring.test.mjs` #1–#5（auto lazy、low-peak、gate 拒绝、auto sweep、combined provider.runMaintenance）通过；`m15-exit.e2e` #1/#2 经普通 owner:desk recall 触发自动 decay/expire。`m15-gap-review.md` 二轮确认。
- **G3 跨服务接线 — 已关闭**：`begin_inquiry` / `record_evidence` 成功后自动 `addTurnContext`（#6/#10/#11、e2e #4）；所有 handle begin 入口统一归一 caller manual trigger 为 interest-gate 并计入 UTC 日自动额（#7，B5 已修）；association 同轮候选进真实 Projection callbacks，`followed→searched` 由 begin_inquiry 驱动（#8）；`handle.internal.contradiction.*` gated + `handle.write` conflictsWith e2e（#9）；B4 replay 不再写当前 turn context（#11/R8-2）；R8-1 时钟回拨不再锁死水位（#12）。
- **G4 evidence retract — 已关闭**：`src/services/evidence-lifecycle.mjs`（12 tests）`retractEvidence/markEvidenceStale/restoreEvidence`，同事务按当前 linked evidence 重算所有引用 record 的 confidence / activeEligible；active 失格→provisional，disputed 仍重算但保持 disputed；审计可追、opKey 幂等、不删证据、不 touch。gated `handle.internal.evidence.retract/restore/markStale` 过 Session Gate/global pause（`m15-gaps-provider-wiring` #14）。B1：contradiction/consolidate 的 resolve 恢复前按 current evidence clamp（`evidence-lifecycle` #11/#12、`contradiction-service` #18/#19）；没有“retract 后仍从旧 audit 恢复 active”。（resolution 重算 confidence 是 B1 直接要求的 current-evidence clamp，不是违规升 confidence。）
- **G5 committed M1.5 全链 e2e — 已关闭**：`test/m15-exit.e2e.test.mjs` **4 tests / 1646 行 / 559 个 `assert.*` 调用点**，`scripts/m15-exit-harness.mjs`；4/4 exit 0（540 ms，单跑）。真 file-SQLite Repository + 真 `createAssociativeMemoryProvider`/handle、真实 contract-shaped 本地 descriptor，无 skip/todo。覆盖 #1 write→web evidence→recall/projection→三 mode→touch→auto decay 14/28→encounter→DNM→restart；#2 conflict→resolve→supersede→expiry→restore→restart；#3 sensitive pending→accept→forget/cleanup→restart；#4 begin_inquiry→record_evidence 自动 turn context→explore touch。transport 是 M0-07 测试缝，边界已注明。
- **B1–B5（review 二轮）— 已修并复验**：B1 disputed retract→resolve 不再从旧 audit 恢复 active（stays provisional / confidence recomputed）；B2 evidence retract 接通 gated provider；B3 cold-start 第一次 recall 是 lazy 维护轮（time-derived decay/水位允许，touch 四字段不动；50 次 projectForStep 全等）；B4 replay 不污染 turn context，旧 inquiryId 不可 explore；B5 trigger 全 handle 入口归一 + provider.runMaintenance({force:true}) 真 forced；R8-1 clock rollback 不再锁水位；另 recall/projectForStep evidenceIds hydration 已修（recall-router #14/#15）。
- **我的独立复跑**：`node design/m15-gap-review-repro.mjs` → exit 0（237 ms；retract 后 record state provisional/confidence 0.3/actualActiveEligible false/invariantViolated false）；`node design/m15-gap-review-replay-repro.mjs` → exit 0（94 ms；replay 后 ctxB 仍空、explore applied:false INQUIRY_NOT_IN_CONTEXT、provider.runMaintenance force ran:true reason:forced）。全量 614/614、per-file 45/45 exit 0。

## 2. 运行与计数（最终冻结树）

| 运行 | exit | 墙钟 | 结果摘要 |
|---|---:|---:|---|
| `npm test` | 0 | 10411 ms | **tests 614 / pass 614 / fail 0 / skipped 0**；duration_ms 9853.82 |
| 45 个 test 文件逐个单跑 | 45×0 | 见 evidence | 全 exit 0；`testFiles` 包含 count/wallMs |
| `node --test … test/m15-exit.e2e.test.mjs` | 0 | 540 ms | 4/4；1646 行；559 assert 调用点 |
| `node --test … test/m15-gaps-provider-wiring.test.mjs` | 0 | 267 ms | 14/14 |
| `node --test … test/evidence-lifecycle.test.mjs` | 0 | 1065 ms | 12/12 |
| `node --test … test/bug-hunt-m15-round8.test.mjs` | 0 | 116 ms | 2/2 |
| `node --test … test/consolidate-service.test.mjs`（M2-01 本地） | 0 | 1402 ms | 24/24（不计入 M15 验收；仅说明 M2 可隔离继续） |
| `design/m15-gap-review-repro.mjs` | 0 | 237 ms | B1：provisional 0.3 / invariantViolated false |
| `design/m15-gap-review-replay-repro.mjs` | 0 | 94 ms | B4/B5：ctx 不污染、explore 拒、force 生效 |
| `.isolated/probe-memory-provider.mjs` | 0 | 490 ms | M0 级探针仍通过（边界不变） |
| `pwsh .isolated/run-e2e.ps1` | 0 | 2318 ms | final **M0_FAKE_OK**；e2e-report ok=true（fake provider，非 M15 host） |
| `design/bug-hunt-m1-round1-repro.mjs` | 1 | 82 ms | 继承旧脚本漂移（旧行为撞 now-correct INVALID） |
| `npm run test:isolated` | 1 | 516 ms | 45/45 文件级 `spawn EPERM`（沙箱限制，README 已记） |

**614 组成**：上一轮 554 + 60 = 614。新增/变化：`m15-exit.e2e.test.mjs` +4、`m15-gaps-provider-wiring.test.mjs` +14、`evidence-lifecycle.test.mjs` +12、`consolidate-service.test.mjs` +24（M2-01 本地）、`bug-hunt-m15-round8.test.mjs` +2、`contradiction-service.test.mjs` 19→21（+2 B1 回归）、`recall-router.test.mjs` 13→15（+2 evidenceIds）。40→45 个 test 文件。逐文件 count/exit/wallMs 在 `m15-gate-evidence.json → testFiles`。

## 3. 验收矩阵（更新后）

[`design/m15-acceptance-matrix.csv`](m15-acceptance-matrix.csv)：**86 条 requirement 数据行；77 PASS / 8 NOT_VERIFIED / 1 GATE_PENDING / 0 GAP**（上一版 69 PASS / 8 GAP / 8 NOT_VERIFIED / 1 GATE_PENDING 的 8 个 GAP 全部转 PASS）。

| 任务 | PASS / 总行 | 结论 |
|---|---:|---|
| M15-01 decay | 8 / 9 | 自动 lazy/low-peak、TTL/expireDue auto 已关闭；仅 reviewAt 复核队列 NOT_VERIFIED |
| M15-02 touch | 7 / 8 | turn-context auto 已关闭；仅真宿主 assocmem_touch dispatch NOT_VERIFIED |
| M15-03 indexer | 7 / 8 | rebuild/fallback 通过；仅 sqlite-vec 可用路径/邻接 fallback NOT_VERIFIED |
| M15-04 router | 5 / 6 | 三 mode 同事实/证据、callback 配额、evidenceIds hydration 通过；tone/tool NOT_VERIFIED |
| M15-05 association | 8 / 8 | Projection callbacks + searched 自动接线已关闭 |
| M15-06 encounter | 7 / 7 | TTL sweep 自动轮已关闭 |
| M15-07 DNM | 7 / 7 | 全路径通过 |
| M15-08 shared | 4 / 5 | fallback/gate 通过；真实 M0-06 shared NOT_VERIFIED |
| M15-09 web | 8 / 10 | 本地预算/证据/guards/trigger 通过；M0-07 真实通路 + 真实 snapshot proof NOT_VERIFIED |
| M15-10 contradiction | 7 / 7 | provider maintenance/handle 接线已关闭 |
| M15-11 gate | 9 / 11 | 6 架构项 PASS；证据 retract、全链 e2e 均 PASS；真 host NOT_VERIFIED、旧 repro/env GATE_PENDING |

**仍 NOT_VERIFIED 的 8 行**（均非本地 gate blocker，均为 G2/G4 范围注记）：`M15-01-09` reviewAt 队列；`M15-02-07` 真宿主 assocmem_touch dispatch；`M15-03-07` sqlite-vec 可用路径/邻接表 fallback；`M15-04-06` tone/tool；`M15-08-04` 真 shared/generation；`M15-09-09` M0-07 真实通路/pre-tool；`M15-09-10` 真实 snapshot 证明；`M15-11-09` 真 host/M0 gate。`M15-11-10` 是旧 repro/test:isolated 环境 GATE_PENDING。

## 4. 架构验收六项（最终）

| # | 架构验收 | 结论 | 证据（最终） |
|---:|---|---|---|
| 1 | 注入不改 touch | **PASS** | `touch-service.test.mjs:819+` 50 次真 handle.projectForStep：records/touches/audits/meta 全等 before、shown self_recall 被拒；`recall.test.mjs:378-422`、`projection.test` 50 次、`projection-wiring` 50 次全等。B3 口径：cold-start/到期 owner:desk recall 是 lazy 维护轮，允许 time-derived curiosityState/水位并写 lazy_at/sweep_day，但 lastTouchedAt/touchCount/touchKinds/am_touch 不变；`m15-gaps-provider-wiring` #13 明确断言；50 次 projectForStep 全等 |
| 2 | Write Gate 边界 | **PASS** | `write-gates` 真值表；`write-service.test.mjs:766/795`（curious=false / herWords 空：Appraisal+audit 留、0 record）；`:633` skip/park/retry 不否决过门写；association 门失败不建边；无证据 0.3 provisional |
| 3 | 幂等与恢复 | **PASS** | `repository.test.mjs:1066+` 双连接 race；`inquiry-service` opKey 不重复扣；`touch-service` attemptId 回放只计一次；`curiosity-decay` 同窗口回放 + 重启；`indexer` 提交未索引 close/reopen 仍 catchUp/rebuild |
| 4 | 删除与派生链 | **PASS** | `cleanup.test` #1/#3/#8/#16、`cleanup-wiring` #2（forget：正文/FTS/tombstone/residual=0/rebuild 不复活）；**evidence retract 现已闭合**：`evidence-lifecycle.test` 12 条（同事务 current-evidence 重算、active 0.7→provisional 0.5/0.3、disputed 保持、审计、opKey、不 touch/不删行）+ `contradiction-service` #18/#19 + gated `handle.internal.evidence.retract/restore/markStale`（`m15-gaps-provider-wiring` #14）；resolve/consolidate 按 current evidence clamp，B1 回归通过 |
| 5 | 跨模式一致 | **PASS** | `recall-router.test.mjs` 三 mode 同 record 深等（confidence/validFrom/state），只排序翻，权限不扩；新增 #14/#15：真实 evidenceIds 经 recall hit/file/read、三 mode record、projectForStep clue 与 handle.read 都携带；e2e #1 逐 mode `listRecordEvidence` 断言；不复制、0 touch |
| 6 | Anchor 与邂逅闸门 | **PASS** | `write-gates` anchor 缺字段/ownerConfirmed=false/reviewAt 空拒；`curiosity-decay` #5 anchor 不 decay 不 audit；`encounter-service` spark 仅 curious===true+herWords 非空、TTL 边界、过期无 record/evidence/touch；成功只开 encounter-origin 题 |

**新增证据断言**：`m15-exit.e2e.test.mjs` #1–#4 分别覆盖上述六项中的跨 mode/证据、注入不改 touch、anchor/encounter 闸门、retract→resolve-current evidence 等真实链路；不是只有单测。e2e 无 skip/todo；helper 自己的 `try/catch` 只在 cleanup/注释。

## 5. 残余注记（≤5，均非 gate blocker）

1. **G2 M0-06/07 真 host/shared/pre-tool/vec 未验** — M0 gate 仍未过（M0-05…09 未完成）；`sharedAccessEnabled:false`、`sharedKnown:false` 的 owner:desk-only fallback 才是当前真实可用；reader/transport/descriptor 是注入测试缝/contract-shaped fake，不是真 fish API；没有真实 web/pre-tool/真实 host dispatch、默认 native committed 断言。**不能宣称 M0 过、实机接入或灰度。**
2. **G4 残余** — sqlite-vec 可用路径、vector 表/embedding 未实现（本机 `vec_version()` 不存在/包 absent；仅 FTS5+keyword fallback 已验）；邻接表 fallback 未找到；anchor reviewAt 复核队列未实现（M2-04）；mode 的 tone/tool 白名单未接。
3. **B3 口径** — 见 §0/§4：普通 owner:desk recall 是 lazy 维护轮（首个 due 轮可 time-derived decay + 写水位），`lastTouchedAt/touchCount/touchKinds/am_touch` 不变；50 次纯 `projectForStep` 全等。不能再用旧“50 次自动 recall 完全不改 curiosityState”的口径去否定自动维护。
4. **继承/环境** — `design/bug-hunt-m1-round1-repro.mjs` exit1（82 ms，旧行为）；`npm run test:isolated` exit1（516 ms，45/45 文件级 EPERM，沙箱/README 已记）；全量 614/614 是 `--test-isolation=none` 基线。M2-01 consolidate 24 tests 已在树内，仅隔离/本地；本 gate 未独立审 M2-01。

## 6. 历史与独立复核

- 18:26 初版：**CONDITIONAL PASS**，记 G1–G5；当时 npm test 554/554；上一版矩阵 69 PASS / 8 GAP / 8 NOT_VERIFIED / 1 GATE_PENDING。
- 缺口波次后（19:05–19:10）：review 首轮 604/604 判先修，B1–B5 后最终 **614/614**；我重跑全量、per-file 45/45、两条 review 复现脚本 exit 0、独立 vector/shared probe 与旧 known 复核。**614 全绿 + 8 个原 GAP 关闭 + B1–B5 转绿 → M15-11 PASS（本地/隔离）。**
- 旧 known：M1 gate 仍只是 owner:desk 隔离实现；真实 host/M0-05…09 未过。固定不变地记为边界，不把“本地/隔离 PASS”写成“实机通过”。
- 本轮无源码/测试改动；只更新三个 design gate 文件。e2e 运行仅刷新 `.isolated` 隔离输出；未读/写真实 profile、backend、fish 数据。

## 7. 证据与下一步

- **`design/m15-acceptance-matrix.csv`**：86 行；77 PASS / 8 NOT_VERIFIED / 1 GATE_PENDING / 0 GAP；逐条 test 文件/测试名/关键断言/verdict/行号证据。
- **`design/m15-gate-evidence.json`**：97 文件 SHA256 快照；45 个 test 文件 count/exit/wallMs；614/614 运行、B1–B5 复验、gap review 结果、架构验收六项、4 条 residualNotes、closed gate gaps、历史 361→554→614。
- **M2 是否继续：可以，仅隔离/本地。** 先以本 gate 的 PASS（本地/隔离）+ G2/G4 残余注记为边界；真实 shared/pre-tool、真实 host、backend 切换/灰度仍由 M0 gate 阻断。M2-01 consolidate 已有 24 条隔离测试，可继续本地验收，不当作本轮已 gate。

**最终判定标签：PASS（M1.5 本地/隔离实现层）；M15-11 gate 关闭（本地/隔离）。** 残余注记：M0-06/07 真 host/shared/pre-tool、sqlite-vec 路径、reviewAt 队列、tone/tool 未验——不能称 M0 过，不授权真实接入/灰度。M2 可仅隔离/本地继续。
