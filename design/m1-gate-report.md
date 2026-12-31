# M1 Gate 报告 — M1-09 用例测试与 gate 证据（C1 关闭后定稿）

- 日期：2026-12-27（Asia/Shanghai）
- 执行：m1-gate-lead；**只读代码/测试并运行**。新增交付仅 `design/m1-gate-report.md`、`design/m1-acceptance-matrix.csv`、`design/m1-gate-evidence.json`；未改源码/测试。
- **最新冻结快照：2026-12-27T16:10:10+08:00**（C1 committed e2e + M15-01 已在树内）；59 个 src/test/migrations/fixtures/scripts/package 文件的 manifest SHA256：`1207E6AF0B120A7894C834309E91A9B1C6945B976701E1FCD58E5B1F09361D21`。最终重跑后哈希无变化。
- **最终全量：`npm test` exit 0；361 tests / 361 pass / 0 fail / 0 skipped**（runner `duration_ms` 2893.84；PowerShell 墙钟 3637 ms）。Node v24.22.2，npm 11.19.1。
- 版本说明：15:52 初版为 **CONDITIONAL PASS**（C1 未落）。16:09–16:10 复核 lead 新增的 `test/m1-exit.e2e.test.mjs` 与 `curiosity-decay` 18 测后，**C1 关闭，M1-09 gate 定为 PASS**。修复波折仍完整记录在 §5。

## 0. Gate 结论

**结论：PASS（M1 owner:desk 隔离实现层）；M1-09 gate 关闭（C1 已关闭）。**

- **C1 关闭证据**：`test/m1-exit.e2e.test.mjs` 已 committed（1 test，848 行，**337 个 assert**），单跑 exit 0（447 ms）；覆盖 gate 的 **19/19** 条 replay 检查；真文件 SQLite Repository + 真 `createAssociativeMemoryProvider`/handle（**无 recallPort 注入**）→ 非自证。复核映射见 §1。
- **最终全量 361/361** = 原 342 条 M1/基础测试 + `curiosity-decay.test.mjs` 18 条（M15-01，lead 已落）+ `m1-exit.e2e.test.mjs` 1 条。M15-01 的 18 条只计入全量，**本报告不替 M15-01 做验收**。
- **仍不是实机/灰度通过**：真实 DSH/fish 宿主（真实注册、设置页 owner confirm、真实 prompt 消费 `projectForStep`、默认 native 的 committed 断言）仍未验证；M0 gate（M0-05…09）仍未过。**不得宣称真实接入/灰度**；那需要 M0 gate。这里的 PASS 只覆盖 M1 owner:desk 隔离实现层。
- **是否允许进入 M15**：M1 gate 已关闭，可按序进入/继续 M15 本地实现（lead 已落 M15-01 的 18 测）；M15 自身验收另算。真实宿主/实机接入仍不允许，受 M0 gate 限制。
- **剩余边界（非 gate blocker）**：B1 真实宿主/M0 gate 未验；B2 旧 round1 repro 漂移 + `test:isolated` 沙箱 EPERM。见 §6。

## 1. C1 复核：committed M1 exit e2e

- 文件：`test/m1-exit.e2e.test.mjs`（848 行，1 个测试 `M1-09-C1 exit e2e`，**337 个 assert**）；支持 harness `scripts/m1-exit-harness.mjs`（本地 contract-shaped fake descriptor + os.tmpdir 临时目录）。
- 我独立读完全文，并单独跑：`node --test --test-concurrency=1 --test-isolation=none --test-reporter=tap test/m1-exit.e2e.test.mjs` → **exit 0，447 ms，1/1 pass**。最终全量也包含它：361/361。
- **不是自证**：测试建临时**文件 SQLite** 的 `new Repository(databasePath, {now})`，配 **真 `createAssociativeMemoryProvider`** 与真 handle（`registerConsumer`→`bindSession`），**没有注入 `recallPort`**（recall/read 懒加载真 recall-service）；记录/Appraisal/evidence link/touch/audit/meta/tombstone/敏感卡都用 Repository 真 canonical 查询断言（`findRecords/findAppraisals/findRecordEvidence/listEvidenceForRecord/findTouches/findAudits/listMeta/getTombstone/listSensitiveCards/whyRemembered`），不只看返回值；关闭 provider+repo 后用**同一个文件**新开 Repository/provider 再验持久化、幂等重放（replayed:true 同 recordId 不新增）、暂停、tombstone、pending 卡、投影。evidence 由 `repo.insertInquiry/insertEvidence` 预置（M1 provider 没有 begin_inquiry，这是明确的 fixture 边界，不是结果替身）。
- **边界**：`scripts/m1-exit-harness.mjs` 的 fish descriptor 是本地 contract-shaped fake（5 行 ledger、ownerId `m1-exit-e2e-owner`），**不是真实 fish 注册**，也没有 owner confirm UI；不含真实 prompt consumer；默认 native 仍只有 `.isolated` M0 e2e report 证据。因此它足以关闭 C1，但不能当 M0/实机证据。
- 19 项映射（ad-hoc replay 的结果逐项在 committed e2e 中有对应）：

| # | gate replay 检查 | committed e2e 行 |
|---:|---|---|
| 1 | owner:desk gate denies group ledger row and a spoofed desk context | test/m1-exit.e2e.test.mjs:78-93 |
| 2 | open_question then recall before any MemoryRecord | test/m1-exit.e2e.test.mjs:94-133 |
| 3 | appraise_and_commit writes a real Repository MemoryRecord | test/m1-exit.e2e.test.mjs:177-228 |
| 4 | same opKey appraise replays without a second record | test/m1-exit.e2e.test.mjs:229-242 |
| 5 | recall hits + files include the committed record | test/m1-exit.e2e.test.mjs:243-272 |
| 6 | real recall -> handle.internal.projectForStep returns marked clues and same-turn dedupe empties | test/m1-exit.e2e.test.mjs:273-335 |
| 7 | control list + whyRemembered exposes question -> appraisal -> record chain | test/m1-exit.e2e.test.mjs:336-361 |
| 8 | pause hides recall/read (still in control list); resume restores | test/m1-exit.e2e.test.mjs:362-390 |
| 9 | DoNotMention add filters recall/read without delete; revoke restores | test/m1-exit.e2e.test.mjs:391-419 |
| 10 | global pause blocks auto recall/write without consuming opKey; control plane still lists | test/m1-exit.e2e.test.mjs:420-466 |
| 11 | record_anchor through provider writes entry=anchor and whyRemembered shows anchor provenance | test/m1-exit.e2e.test.mjs:467-502 |
| 12 | 50 recalls + 50 real handle.internal.projectForStep calls change no record row / touch / audit / meta | test/m1-exit.e2e.test.mjs:503-534 |
| 13 | sensitive appraise returns a pending card and writes no record/Appraisal; recall sees nothing; control lists the pending card | test/m1-exit.e2e.test.mjs:535-584 |
| 14 | sensitive card accept writes the record, and recall/read can see it | test/m1-exit.e2e.test.mjs:585-650 |
| 15 | pre-restart: second record paused, third record tombstoned; pending state is durable via am_meta | test/m1-exit.e2e.test.mjs:651-721 |
| 16 | restart (same file DB, new Repository/provider): record + accepted sensitive record + anchor readable; deleted record absent/tombstoned; whyRemembered intact | test/m1-exit.e2e.test.mjs:722-738 |
| 17 | pause state persists across restart (hidden while paused, resume brings it back) | test/m1-exit.e2e.test.mjs:739-808 |
| 18 | projectForStep still injects a real clue after restart | test/m1-exit.e2e.test.mjs:809-821 |
| 19 | anchor is visible through control and deletable (tombstone) after restart | test/m1-exit.e2e.test.mjs:822-848 |

- 覆盖比 19 项还多：真实 evidence 链（question→appraisal→evidence→record）、`maxChars` 90 硬截断（空 text/clues+truncated）、global pause 也挡 projectForStep、重启后 pending 敏感卡仍在、appraise opKey 重启后重放（不新增 record）、重启后 anchor 可删、最终 control list total=3。`isolation.test.mjs` 已放行该测试的 os.tmpdir 临时文件（6 项仍绿）。

## 2. 命令与计数（最终 16:10 树）

| 运行 | exit | 墙钟 | 结果摘要 |
|---|---:|---:|---|
| `npm test`（**最终**） | 0 | 3637 ms | **tests 361 / pass 361 / fail 0 / skipped 0**；duration_ms 2893.84 |
| `node --test … test/m1-exit.e2e.test.mjs`（单跑） | 0 | 447 ms | 1 test / 1 pass；337 asserts；848 行 |
| gate exit ad-hoc replay（复核重跑） | 0 | 338 ms | 19/19 checks PASS（旧证据已由 committed e2e 固化为重跑） |
| `.isolated/probe-memory-provider.mjs` | 0 | 391 ms | ok=true，trueCompatibleProvider=true；afterConfirm backend=m0-fake；snapshotCount=0 |
| `pwsh .isolated/run-e2e.ps1` | 0 | 2266 ms | final text M0_FAKE_OK；e2e-report.json ok=true（M0 级 fake provider） |
| `.isolated/import-fish.mjs`、`scripts/probe-contract.mjs` | 0 | 370 / 65 ms | 只读 import 成功；compatibleProvider(stub)=true，12 capabilities |
| `design/bug-hunt-m1-round1-repro.mjs` | **1** | 143 ms | 旧脚本撞上现在正确的 INVALID（GATE_PENDING，见 §6 B2） |
| `npm run test:isolated` | **1** | 609 ms | 24/24 文件级 spawn EPERM（沙箱环境限制，不是断言失败） |

逐类计数（361）：core 纯规则 114（write-gates 19 + lifecycle 52 + encounter 25 + idempotency 18）+ isolation 6 + contract 15 + schema 17 + confidence 35 + repository 15 + write-service 28 + bug-hunt round2 5 + provider 25（provider-handle 14 + provider-session-gate 9 + provider-recall-wiring 2）+ recall 14 + projection 10 + projection-wiring 5 + bug-hunt round3 5 + control-service 10 + sensitive-card 20 + sensitive-card-integration 13 + bug-hunt round4 5 + **curiosity-decay 18（M15-01）** + **m1-exit.e2e 1（C1）** = 361。24 个 test 文件逐个单跑均 exit 0；逐文件 count/exit/wallMs 见 evidence JSON `testFiles`。

隔离边界（与 M1 gate 证据分开）：`.isolated/run-e2e.ps1` 的 DSH_HOME/DSH_FISH_HOME/HOME 全在 `.isolated`，真实 DSH headless（假 LLM）只证明 M0 级 `registerMemoryProvider` 挂载/fake provider 的 pending→owner confirm→transfer；它不是 `createAssociativeMemoryProvider`，没有真实 prompt 注入。没有读写真实 `~/.dsh` profile、真实 fish 数据或 backend，没复制 credentials；运行 e2e 只按既有脚本刷新 `.isolated` 内隔离输出。

## 3. 验收矩阵（更新）

[`design/m1-acceptance-matrix.csv`](m1-acceptance-matrix.csv) 仍 **63 条 requirement 数据行**，列：`requirement_id, task, acceptance, test_file, test_name, key_assertion, verdict, evidence`。

**更新后统计：61 PASS；1 NOT_VERIFIED（M1-09-05 真实宿主）；1 GATE_PENDING（M1-09-06 旧脚本/环境）；0 GAP。** 原先的 `M1-09-04` 已由 GAP 改为 **PASS**，指向 `test/m1-exit.e2e.test.mjs` + `scripts/m1-exit-harness.mjs` 的 C1 提交（19/19 映射见 §1）。

| 任务 | 行数 | 结论 | 覆盖要点 |
|---|---:|---|---|
| M1-01 schema | 5 | PASS×5 | `schema.test.mjs` 17 项：16 canonical+ledger；WAL/FK/busy_timeout；迁移幂等/回滚；PK/FK/索引/CHECK/JSON；reopen |
| M1-02 repository | 4 | PASS×4 | repository 15 + idempotency 18：CRUD/原语；opKey/STALE/安全回执；crash/reopen/双连接 race；BEGIN IMMEDIATE |
| M1-03 provider | 6 | PASS×6 | provider-handle 14 + provider-session-gate 9 + contract 15：compatibleProvider、11+6、owner:desk gate、open_question、handle.write 真 repo |
| M1-04 write | 7 | PASS×7 | write-gates 19 + write-service 28：curious/herWords 真值表；Anchor 缺字段；appraise+evidence；skip/park/retry；inquiryId?；confidence |
| M1-05 recall/projection | 9 | PASS×9 | recall 14 + projection 10 + projection-wiring 5 + round3：hits/gaps/files；hard filter；DNM；auth；questionId；projectForStep；50 次只读 |
| M1-06 control | 10 | PASS×10 | control 10：owner gate、list/why、pause/resume、delete/tombstone/retract、DNM、why 链、global pause、审计、opKey、provider 接线 |
| M1-07 sensitive | 11 | PASS×11 | sensitive-card 20 + sensitive-card-integration 13 + round4 5：六类分类 additive；pending 不落 record；四按钮；TTL；anchor；重启；owner 隔离 |
| M1-08 confidence | 5 | PASS×5 | confidence 35 + write-service：0.3/0.5/0.7；仅 snapshot_verified(hash+ref) 可 active；dedupe/非法/冲突；anchor；allowActive；confidenceAfter 忽略 |
| M1-09 gate | 6 | PASS×4、NOT_VERIFIED×1、GATE_PENDING×1 | 矩阵、ad-hoc replay（已固化）、361/361、**C1 committed e2e**；真实宿主未验、旧脚本漂移（§6） |

`verdict` 语义：`PASS` = 有名称的测试/断言；`GAP` = 验收/测试覆盖缺口（现为 0）；`NOT_VERIFIED` = 未验证（现在是范围边界，非 M1 gate blocker）；`GATE_PENDING` = 旧证据/环境待确认，不计作通过。

## 4. 四项“特别核实”的逐条结果（未变，仍 PASS）

1. **50 次 recall/projection 不改 `lastTouchedAt` / `touchCount` / `curiosityState`** — **PASS**。`test/recall.test.mjs:378-422`（50 次含 dormant/strong cue/read，records 深等 before，三字段/touches/audits/meta 不变）；`test/projection.test.mjs:363-432`（50 次，shown≥50，全 record 不变）；`test/projection-wiring.test.mjs:253-294`（50 次真 handle projectForStep）；`test/provider-handle.test.mjs:677-706`（50 次真 handle.recall hits≥1，三字段不变，am_touch=0）。新 committed e2e 的 §12 也做 50+50 并深等 records/touches/audits/meta。
2. **owner:desk gate** — **PASS**。`provider-session-gate.test.mjs:96-130,198-244`（仅 owner:desk 可 bind；cwd/preset/mode 不替代 ledger；每次 authorize 重验 enabled/paused/sessions/owns/context；抛错 fail-closed；release/dispose 拒）；`provider-handle.test.mjs:258-313`（ledger beats spoofed context）；`recall.test.mjs:265-…`、`projection-wiring.test.mjs:221-251`（读写/投影同门）。新 e2e §1 覆盖 group/ledger+spoofed context。
3. **暂停 / 删除后不可见** — **PASS**。`control-service.test.mjs:318-392`（pause 只改 paused；closeup 全等；0 touch；recall hits=[]、read=null；list/get/why 仍可；resume 恢复；审计 1 条）；`:394-456`（delete→forgotten+tombstone，read null/recall 0/list 排除/get/why INVALID；retract→retracted 无 tombstone，why 仍可）；`:955-1048`（provider handle 链）。新 e2e §8/§9/§10/§17 覆盖 pause/DNM/global pause/delete 及重启后状态。
4. **敏感卡 pending 不落库且 accept 后可读** — **PASS**。`sensitive-card-integration.test.mjs:146-243`（pending:true/cardId；findRecords=0、findAppraisals=0、findTouches=0、recall 0；dedupe；非敏感/门拒不变）；`:244-…`（pending 占 opKey，STALE，`[]` 不能清文本）；`:663-…`（provider write→pending→control list→accept→recall 命中）；`:578-…`（文件 SQLite 重启 pending 仍 pending，accept 仍可写）。新 e2e §13/§14/§16/§17 也走 pending→accept→recall/read，并留另一张 pending 跨重启。跨 owner 同 opKey 回放读 isolate 已由 `:994-1101` + R4-F5 复验。

**补充**：原先 top gap G1（无 committed e2e）已关闭。gate 期关键 blocker 复验（从 331→340→342 到 361）见 §5。

## 5. Gate 期发现与修复波折（331 → 340 → 342 → 361）

| 阶段 | 发现/变化 | 结果 |
|---|---|---|
| 15:39 起点 | `npm test` **331/331** exit 0 | gate 基线 |
| 首版 ad-hoc exit replay | 真 provider 敏感 `accept` 返回 `UNAVAILABLE: writeService.write() succeeded without a recordId`（`replayed:true/pending:true`：pending 回执占原 opKey，accept 复用它） | 报 lead/builder；修 accept 用 `sensitive-card-commit:<entry>:<opKey>`；同时修 pending stage 占 opKey、`sensitiveCategories:[]` 不能清文本、归一化补 entry |
| 第一轮 re-freeze（15:49） | round4 四条修完（global pause 阻 staging；transient 失败不缓存；unknown category 终态 scrub；ownerId 隔离）+回归 | 中间 336/332/4（bug-hunter 报，不作最终）→ **340/340**；ad-hoc 19/19 |
| 15:50–15:52 | bug-hunter F5：同 provider 两 ownerId、同 sessionId、同 opKey，B 会回放 A 的 accept 并 hydrate A 的 record 正文。我独立 probe 复现：B `ok:true,replayed:true,recordId=record_x8,cardOwner=owner-A,recordGist=她最近焦虑失眠，情绪低落` | 定为 gate blocker；修 opKey payload 含 ownerId、幂等前 owner 预检、hydrate getCard/getRecord 按 owner 过滤；R4-F5 + 新 regression；复验 B `NOT_OWNER`、无 gist/herWords、repoRecords=1 |
| 最终 re-freeze（15:52） | 初版报告：342/342；C1 尚无 committed test → 判 CONDITIONAL PASS | 留档（本报告 §5 历史） |
| 16:09–16:10 C1 复核 | lead 落 `test/m1-exit.e2e.test.mjs`（1 test，848 行，337 assert）+ `scripts/m1-exit-harness.mjs`；`curiosity-decay` 18 测（M15-01）也在树内 | 我读 e2e、单跑 exit 0（447ms）、重跑 ad-hoc 19/19、全量 **361/361**；19/19 映射见 §1 → **C1 关闭，M1-09 PASS** |

修复均由 m1-sensitive-builder / m1-bug-hunter-3 完成；gate lead 只读、复验并记录，没改 src/test。测试增量：round4 4→5、sensitive-card-integration 7→13（期间）、curiosity-decay 新增18、m1-exit.e2e 新增1，最终 361。

## 6. 残余边界（非 gate blocker，≤5）

- **B1 — 真实 DSH/fish 宿主仍未验证；M0 gate 仍未过**：`.isolated/run-e2e.ps1` exit 0（M0_FAKE_OK）是 M0 级 fake provider 证据，不是 `createAssociativeMemoryProvider` 真注册；没有真 settings owner confirm UI、没有真实 prompt 消费 `projectForStep`、默认 native 只有 e2e-report `beforeConfirm.backend=native`（M0 e2e）和脚本；无 committed “默认 native” 断言。**不得宣称实机接入/灰度**；这些是实机/M0 gate 条件，不是本次 M1 隔离 gate 的 blocker。未动真实 profile/backend/events/fish 数据；只读 fish lib/contract。
- **B2 — 旧证据/沙箱**：`design/bug-hunt-m1-round1-repro.mjs` exit 1（143 ms）——旧脚本要 round1 当时“未知 noveltySignal 字段也接受”的旧行为，当前正确实现抛 INVALID（`createEncounter: noveltySignal has unknown field "extra"`），脚本无 try/catch 停在第 26 行；**不是当前断言失败**，建议标 superseded/刷新。`npm run test:isolated` exit 1（609 ms，24/24 `spawn EPERM`）——本 DSH pwsh 沙箱禁止 Node test runner 的 per-file 子进程管道（README 已记）；环境限制，不计断言失败；可用基线是 `npm test`（`--test-isolation=none`）361/361。
- 非本轮缺口的已知边界：M1-06 的“可见入口”是 `handle.internal.control`（非契约 private API），UI/设置页属 M2；M1-07 卡状态在 `am_meta` JSON（无独立表/索引），TTL 只能懒扫/手动 sweep；物理删除/FTS/备份清理属 M2-03。这些按任务表范围不计作 M1 缺口。

## 7. 证据文件与复现入口

- **`design/m1-acceptance-matrix.csv`**（63 行，现 61 PASS + 1 NOT_VERIFIED + 1 GATE_PENDING，0 GAP）：每条 M1 验收 → test 文件/测试名/关键断言/判定/行号证据；`M1-09-04` 已更新为 PASS（C1）。
- **`design/m1-gate-evidence.json`**：59 文件 SHA256 快照、24 个 test 文件的 count/exit/wallMs、`c1Review`（含 19 项 mapping、337 asserts、848 行、单跑结果、自证判断/边界）、runner 结果、四条关键验收证据、closedGaps/residualBoundaries、历史 331→340→342→361。
- 复核重跑：`npm test` exit 0（361/361）；`node --test … test/m1-exit.e2e.test.mjs` exit 0（447 ms）；`node %TEMP%/m1-gate-replay.mjs` exit 0（338 ms，19/19）；`.isolated` probe/e2e exit 0（M0 级）。
- 本轮未改 `src/`、`test/`、`package.json`、迁移；只更新三个 design 交付文件。运行 e2e 只按脚本刷新 `.isolated` 隔离输出；无真实 profile/backend 操作。

## 8. M15 首项建议（更新）

- 原首项 **M15-01「14/28 curiosity_decay 调度器」** 已由 lead 落：`src/services/curiosity-decay.mjs` + `test/curiosity-decay.test.mjs` **18 条**（计入全量 361/361）。本报告只确认它们全绿，**没有审 M15-01 的设计验收/自证质量**；建议下一步对 M15-01 做独立验收（13.99/14/27.99/28/40 天边界、absolute-age catch-up、floor 0.8、anchor 不参与、restart 不漂、幂等、不新增 fish 定时器），过其 gate 后再开 M15-02（touch 合约绑定）——否则 50 次只读与 decay 语义难判回归。
- M1 gate 已关闭；M15-01 仍只许隔离/本地实现，不得真实宿主接入或灰度（M0 gate 未过）。下一项建议：**M15-01 独立审查 → M15-02 touch contract binding**。

---

**最终判定标签**：**PASS（M1 owner:desk 隔离实现层）；M1-09 gate 关闭（C1 关闭）**。真实接入/灰度：**未验证、仍不允许**（M0 gate 未过）。

