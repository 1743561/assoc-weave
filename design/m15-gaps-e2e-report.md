# M15 gate 缺口 G5 — committed M1.5 全链 e2e 报告

- 日期：2026-12-27
- Builder：m15-gaps-e2e-builder
- 范围：只新增 `test/m15-exit.e2e.test.mjs`、`scripts/m15-exit-harness.mjs`、本报告；未改任何 `src`、既有 test、`package.json`、migrations。
- 边界：真 file-SQLite `Repository` + 真 `createAssociativeMemoryProvider`/`handle`，descriptor 是按 contract shape 的本地 fake（与 provider 测试同款）。每个 case 用 `os.tmpdir()` 下独立 mkdtemp 库，结束即清理；不碰真实 DSH/fish profile、events.jsonl、memsys。

## 1. 运行结果

| 命令 | 结果 |
|---|---|
| 开工时基线 `npm test` | **554 / 554 pass**（2026-12-27 18:36 左右） |
| `node --test --test-concurrency=1 --test-isolation=none --test-reporter=spec test/m15-exit.e2e.test.mjs` | **tests 4 / pass 4 / fail 0 / skipped 0**，duration ~500 ms |
| 最终全量 `npm test` | **tests 602 / pass 602 / fail 0 / skipped 0**, duration 10888.58 ms（18:46 左右；复跑 9304.76 ms，结果同） |

- 文件含 **4 个 test**、**559 处静态 `assert.*` 调用点**（含 helper/循环内断言；实际执行更多）。无 skip、无 todo、无只 `assert.ok` 的空测。
- 开工 554 → 602 的差：本文件 +4；同期其他 builder 又新增 44 条测试（`consolidate-service.test.mjs`、`evidence-lifecycle.test.mjs`、`m15-gaps-provider-wiring.test.mjs` 等）。本文件自己的 4 条在两次全量中均绿。

## 2. committed 链

### #1 `test/m15-exit.e2e.test.mjs:207` — write→web evidence→recall/projection→decay→touch→encounter→DNM→restart

1. `open_question`：真 Repository 里 0 record → 1 question；group context 的 `recall` 被 `NOT_OWNER` 拒绝；默认 shared 是 `owner-desk-only-fallback` / `sharedKnown:false` / `sharedAccessEnabled:false`，manifest 只有 `assocmem_touch`。
2. `begin_inquiry`（manual）→ question=`in_check`、interest=`probing`；**2 search / 3 fetch 预算**：第 3 次 search、第 4 次 fetch 均 `BUDGET`，transport 恰被调 5 次且 kind 顺序为 `web_search×2 + web_fetch×3`；search 结果不自动成 Evidence。
3. `record_evidence`：quote/URL/accessedAt 后 `accepted:true`；`snapshot_verified` 只来自本次 fetch 写入的 `snapshotHash/snapshotRef`（行内值逐项等于 fetch step）；credibility/state/inquiryId 等逐项断言。
4. `appraise_and_commit`：record provisional、confidence 0.5、`evidenceIds=[evidenceId]`、`fromQuestionId`、touch=0、lastTouchedAt=T0；同 opKey 回放 `replayed:true`，record/appraisal 数不增；真 index catch-up 后 `index.search` 命中。
5. `recall` 命中 hit/file/read；**三 mode**（companion/task/mixed）显式调用：record 深等、confidence=0.5、validFrom=T0、state=provisional、`fromQuestionId` 同、每次 `repo.listRecordEvidence(recordId)` 都是 `[evidenceId]`、evidence 总数不变；三次 projection 的 record clue 的 confidence/state/domain/fromQuestionId 也深等，text 以 `PROVIDER_CLUE_MARKER` 起头；三次注入后 records 与 touches 全等（注入不改 touch）。
6. **callback 配额**：task turn 的 callback 0 个、state.callbackUsed=0；mixed 传入重复 callback 也只出 1 个、callbackUsed=1，同一 turn 再投 0 个；companion 可投 1 个。callback 的 `source.recordId/fromQuestionId` 均真。
7. **touch**：同一 turn shown 后 `self_recall` 被 `INJECTED_THIS_TURN` 拒且 record 深等、touch 0；新 turn 清 shown 后 self_recall `applied:true`、attestation=self_report、touchCount=1、touchKinds=[self_recall]、lastTouchedAt=T0；同 attemptId 回放 replayed 且 touch 数仍 1。explore 无 turn context 时 `INQUIRY_NOT_IN_CONTEXT` 不改状态；经 gated `noteTurnContext` 注入 inquiryId/evidenceId 后 explore `applied:true`、attestation=instrumented、touchCount=2、touchKinds=[self_recall, explore]、touch 行带 inquiryId/evidenceId。
8. **decay（注入时钟）**：在 T0+14d 走普通 owner:desk `recall`（不是显式 maintenance）→ `maintenance.lazy_at` 被推进到该 now、record `curiosityState` 变 cooling；T0+28d 再普通 recall → dormant；两档都断言 confidence/state/herWords/gist/touchCount/lastTouchedAt/evidence link 原样；dormant 默认 recall 不命中、strongCue 命中且 `dormant:true`；再 touch 后 fresh、lastTouchedAt=28d、touchCount=3。
9. **encounter**：`record_encounter` 写 noticed + ttlAt=now+ENCOUNTER_TTL_MS，不增 record/evidence/question/touch；`spark` 的 `curious:true` 建 `origin='encounter'`/`originRef=encounterId` 的 open question，encounter→sparked，长期表计数不变；curious=false → `NOT_CURIOUS` 且 encounter=ignored、无新 question；未 spark 的 encounter 到 TTL 后 sweep → expired，长期行/证据/touch 计数仍未变。
10. **DNM 全路径**：先造第二条 record + 既有 association edge（真实 Repository）并证明 `associate` 能出该 candidate；`control.addDoNotMention` record-target 后：read=null、recall 无 hit/file、projection 无线索、callback（传 hidden 与 visible 两条）只剩 visible、index.search 无、association 无该 candidate、exportData 无该 record/无正文；同时 record 仍在、state 未变、findRecords 仍 2、listDoNotMentions=1。revoke 后 read/recall/index/projection/export 全部恢复。
11. **restart**：`provider.close()`→handle disconnected、caller repo 仍 open→repo.close()→同一文件重新 open 同 descriptor/clock；records/evidence/touches/audits/meta/questions/encounters/DNM 全量 deepEqual；recall/read 再通；touch 字段、evidence verification、encounter question 都还在；同 appraise opKey 回放仍 `replayed:true` 且 records 仍 2；重启后 T0+42d（距 28d touch 满 14d）再走 gated `runDecay` → record 变 cooling、第二条（仅 13d）仍 fresh。

### #2 `test/m15-exit.e2e.test.mjs:1113` — conflict→resolve(superseded)→supersede→expiry→restore→restart

- 通过 `handle.write` 造 A/B/C/D/E（A-B 都有真 `am_record_evidence` link）。
- B 的 appraise 带 `conflictsWith:[A]`：Contradiction(open)、recordIds=[B,A]、双方 disputed、evidenceIds 为双边并集、两条证据各自仍 active、原 gist 未被覆盖；`findRecords` 仍 2。
- 用 **`handle.internal.contradiction.resolve`**（gated provider wrapper）`superseded` → A superseded+supersededBy=B，B provisional+supersedes=A；evidence link 原样；同 opKey replay。
- `handle.internal.contradiction.supersede` B→C → A→B、B→C 双向链保持、B.supersedes=A、C.supersedes=B，证据仍逐条保留。
- expiry：给 D 设 expiresAt=T0+2d、E 设 validTo=T0+3d；在 2d/3d 走普通 owner:desk `recall` 触发 **auto maintenance 的 contradiction expireDue**（断言 lazy_at 水位推进）；D、E 变 expired、confidence/gist/evidence 保留、D 未到期时 E 仍 provisional。`handle.internal.contradiction.restore` 用 reviewed 信号恢复 D 并把 expiresAt 延到 30d。
- 之后 recall 硬过滤 A/B/E，只命中 C/D；restart 后同状态、同 audit 数、同 conflict persisted；重启后同 opKey 的 resolve 仍 replayed，recall 仍只命中 C/D。

### #3 `test/m15-exit.e2e.test.mjs:1326` — sensitive pending card→accept→forget/cleanup→restart

- 敏感词 appraise → `pending:true`、cardId、recordId=undefined、card.categories 含 emotion、repo 0 record/0 appraisal/0 touch、recall 隐藏；owner `listSensitiveCards` 见 pending 卡。
- `resolveSensitiveCard accept` → 写 1 record、sensitivity != none、fromQuestionId、appraisal 1；recall/read 可见；同 card 再列仍 count 1。
- 第二张敏感卡 `doNotRemember` → 不写新 record、pending 归 0（dismiss 状态持久到 restart 后验证）。
- `control.delete` → state=forgotten、tombstone action=forget、read=null、recall 无 hit 且无正文、index 无命中、export 无 record/无正文；`cleanup.deletionResidual` `residual:0`/`deletion_residual:0`/`tombstoned:true`。
- restart 后 tombstone/records/audits 深等，export 深等，residual 仍 0，index 无、recall 无、pending=0、dismissed card 仍在。

### #4 `test/m15-exit.e2e.test.mjs:1525` — G3 auto turn context → explore touch

- 先 projection 设定 authoritative turn 并 shown record（shown 后 self_recall 会拒，explore 仅靠 context）。
- 同 turn 内 `handle.write begin_inquiry` → `getTurnContext().inquiryIds` 自动=[inquiryId]（**没有 noteTurnContext**）；再 `record_evidence` → evidenceIds 自动=[evidenceId]；context 的 inquiry 仍保留。
- 未手工注 context 的 `curiosity_touch via:explore` `applied:true` / attestation=instrumented / touchCount=1 / touch 行 `inquiryId`+`evidenceId`；同 turn 的 self_recall 仍被 `INJECTED_THIS_TURN` 拒且不增 touch。

## 3. gate 点对照

| gate 点 | 本轮覆盖 |
|---|---|
| M15-01 14/28 decay、字段保全、重启 | #1（**auto lazy via 普通 recall** 两档 + restart 后再 decay）；#2 auto expire |
| M15-02 touch（注入不改、shown 拒、explore、attestation、attemptId、重放） | #1、#4 |
| M15-03 FTS/index | #1 命中、DNM/revoke、restart；#3 forget 后无命中 |
| M15-04 三 mode 一致、callback 配额、projection | #1 |
| M15-05 association + DNM 过滤 | #1（候选生成→DNM 隐藏） |
| M15-06 encounter spark/闸门/TTL | #1 |
| M15-07 DNM 全路径 | #1 read/recall/read/ projection/callback/index/association/export + revoke |
| M15-08 shared fallback | #1 `owner-desk-only-fallback`/sharedKnown:false/sharedAccessEnabled:false；group 被 NOT_OWNER |
| M15-09 2q/3f 预算、record_evidence、snapshot proof | #1（transport stub，边界=M0-07 未过） |
| M15-10 conflict→resolve→supersede→expire→restore | #2（经 handle.internal.contradiction + auto expire） |
| M1-07 敏感卡 / M2-03 cleanup | #3 |
| G1 auto lazy + G3 inquiry/evidence→turn context + contradiction handle 接线（本轮 builder 刚落） | #1、#2、#4 |
| G5 无 committed 全链 e2e | 本文件 |

## 4. 发现（交 owner，未改 source）

### F1（M15-04 / recall 读回，P2 候选）：有真实 evidence link 时，recall/projection 的 record 侧 evidenceIds 丢失

- 本 e2e #1 的事实：`appraise_and_commit` 返回 `record.evidenceIds === [evidenceId]`，`repo.listRecordEvidence(recordId) === [evidenceId]`，`getEvidence` 行 verification=snapshot_verified，证据链在 DB 里确实存在（test 第 429 行起逐项断言）。
- 但用同一真 Repository 走 `handle.recall` 后，`hits[].record.evidenceIds` 是 `undefined`；`projectForStep` 的 record clue `source.evidenceIds === []`（`buildRecordClue` 只复制 `record.evidenceIds`）；`read()` 返回的 record 同样缺。三 mode 的 record 深等因此“相等地缺字段”，不能证明证据同一性。
- 只读定位：`src/services/recall-service.mjs:474` 与 `:721` 用 `store.getRecord(id)`（非 `getRecordWithEvidence`）；`src/services/projection.mjs:170` 以 `Array.isArray(record.evidenceIds) ? ... : []` 兜底。`Repository.getRecordWithEvidence` 已存在（repository.mjs:1039）。
- 建议 owner：M15-04/recall hydration 或 projection 决定是否给派生视图补 evidenceIds（并加“三 mode 同 evidenceIds”断言）。本轮按约束未改 source，也未把它写成失败断言；当前 e2e 的跨 mode 证据同一性以 `repo.listRecordEvidence` 的逐 mode 真断言兜底。

## 5. 仍留待其他 lane / 不宣称

- **evidence retract**：18:44 看到 `src/services/evidence-lifecycle.mjs` 文件与其测试已新增，但当时 provider/handle 未 import/wire（grep 只在 service 自身出现 `createEvidenceLifecycleService`），本 e2e 不含 retract 分支。请 evidence-retract owner 接上后再补全链或单测。
- 真实 DSH/fish host、M0-06/07 真实 shared/transport/真实 snapshot、sqlite-vec：未验，仍属 M0 gate；#1 的 web transport 是显式 stub（只证明预算/回调/snapshot proof 的本地链）。
- 每日低峰窗口（默认 UTC 02–05）的 sweep 分支没有单独翻钟验证；#1/#2 验证的是每次普通 recall 的 lazy round（水位 `maintenance.lazy_at`），不是 low-peak `sweep_day` 分支。
- `begin_inquiry`/`record_evidence` 的 `trigger:'auto'` 与每日 1 次自动 inquiry 上限、`record_understanding`/`searched` 的 auto 标记未在本文件展开（有既有单测；本轮 e2e 的 touch = self_recall + explore 两条）。
- `explore` 走 `noteTurnContext` 的显式入口在 #1 仍保留；自动接线由 #4 覆盖。

## 6. 复现

```powershell
cd D:\Documents\deepseek-harness\default-workspace\associative-memory
node --test --test-concurrency=1 --test-isolation=none --test-reporter=spec test/m15-exit.e2e.test.mjs
npm test
```

（临时库位于 `%TEMP%\associative-memory-m15-exit-*`，每个 test 的 `t.after` 调 `removeM15ExitTempDir` 清掉；失败中断时只留该前缀临时目录，不触真实数据。）
