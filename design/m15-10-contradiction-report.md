# M15-10 — 矛盾／到期／supersede 报告

日期：2026-12-27。项目：`fish-memory-m0-sandbox`。范围：owner:desk 本地状态机。

## 0. 结论

- **完成**：appraise 的显式冲突 → 同一事务内 `Contradiction(open)` + 双方 record `disputed`；
  五种 resolution（superseded / provisional / retracted / needs_more / dismissed）的
  record/contradiction 状态映射；followUp 重开 Interest + OpenQuestion（同 `open_question`
  输入门）；`expiresAt` / `validTo` 到期 → expired 与复核恢复；`supersedes` /
  `supersededBy` 双向链保留；全部状态迁移写审计；opKey 幂等。
- **不写 belief**：没有 belief 表，也没有新增表／迁移；测试对比操作前后 `sqlite_master`。
  旧 record 的 gist / herWords / evidence 链接一律不改不删。
- 新增 `src/services/contradiction-service.mjs`、`test/contradiction-service.test.mjs`（21 条）。
  小改 `write-service.mjs` 的 appraise（仅冲突相关）+ `test/isolation.test.mjs` 临时 SQLite
  白名单 + README 的 M15-10 小节与计数。
- **测试**：`test/contradiction-service.test.mjs` 21 条全绿（13 原始 + 5 条 round-7 review
  回归 + 1 条 followUp 重放幂等回归 + 2 条 gap-review B1 回归）；`npm test` 全量
  **614/614 绿**（含 `bug-hunt-m15-round7.test.mjs` 7 条由红转绿与并行 builder 的当前
  计数）。round-7 复现（r7-3…r7-7）见 §7，B1 见 §9。
  新增测试全部用**真 Repository**（不是 fake）与 `os.tmpdir()` 下 mkdtemp 的临时 SQLite 文件，
  `t.after` 关库并删除目录。

## 1. 设计口径（含取舍）

依据：design v1.0 §3.2「状态机与时间基准」、architecture v1.0 §2 / §4 / M15-10 任务表、
`migrations/001_initial.sql` 的 `fm_contradiction` CHECK。

### 1.1 冲突输入

- 设计没有给出可计算的语义冲突判定，也没有给 `appraise_and_commit` 的冲突字段定义；
  任务允许「若只有显式冲突清单，就用它」。实现采用**显式 `conflictsWith: Id[]`**。
  不传播/不猜测任何自动比较结果。
- 目标要求：数组、非空、去重后每条都存在且**当前 state ∈ {active, provisional}**。
  不存在 / 已 superseded / retracted / expired / forgotten / disputed 的目标 → `INVALID`，
  整个 appraise 回滚（Appraisal、MemoryRecord、矛盾、receipt 都不留）。
- 冲突只在**通过好奇写入门、写出了本次新 MemoryRecord 之后**生效；`curious` 非真或
  `herWords` 为空的 appraise 照旧只留 Appraisal，不建矛盾、不 dispute 任何旧记录
  （防止在未写出新主张时借冲突清单扰动旧记录）。

### 1.2 open 时「相关 record」的范围

按 design「provisional / active → disputed；disputed → 各去路；superseded → 败/旧记录
superseded 并设 supersededBy，胜/新记录按证据 active/provisional」理解为**双方在争议期间都
disputed**：`recordIds = [新 record, ...conflictsWith]`，新 record 与每个旧 record 都置
`disputed`。resolution 时 desired state 来自 opening 审计 note 的 `from=`，但**只作上限**：
恢复前用 evidence-lifecycle 的 `evaluateRecordEligibility(record, 当前 linked evidence,
{now})` 重算——desired=active 且当前 `activeEligible!==true` → clamp provisional
（confidence 取当前重算值）；desired=provisional 不升 active。
`stateBeforeDispute` 找不到 opening 审计时安全回退 provisional。

### 1.3 resolution 映射

| resolution（resolve 入参） | fm_contradiction | record 状态 | 证据/链 |
|---|---|---|---|
| `superseded` | `state='resolved'`,`resolution='superseded'` | winner（默认 `recordIds[0]`）恢复争议前状态；其余 → `superseded` + `supersededBy=winner`；winner `supersedes`→第一个 loser（若原为 null） | loser 原 gist/evidence 保留；链保留 |
| `provisional` | `state='resolved'`,`resolution='provisional'` | 全部 → `provisional` | 不改证据 |
| `retracted` | `state='resolved'`,`resolution='retracted'` | `retractedRecordIds` → `retracted`；其余恢复争议前状态。省略 `retractedRecordIds` 时默认「除 winner 外」全部 retracted | 不改证据 |
| `needs_more` | **`state='open'`**,`resolution='needs_more'` | 全部仍 `disputed` | 可随后再落别的 resolution |
| `dismissed` | `state='dismissed'`,`resolution=NULL` | 全部恢复争议前状态 | schema 的 resolution 枚举没有 dismissed，故落 state |

- 只有 `state='open'` 的矛盾能落状态（`needs_more` 可再升级成终态 resolution）。
  已 resolved/dismissed 再传**同一** resolution → `ok:true, unchanged:true`，无新审计；
  传别的 resolution → `INVALID`，不改状态。
- `provisional` 映射按 design「provisional→回 provisional」把全部争议 record 置 provisional
  （原本 active 的也按该 resolution 降为 provisional）。
- `superseded`/`retracted` 的其余 record 与 `dismissed` 全部 record：desired=`from=`；
  **按当前证据重算**（`evaluateRecordEligibility(record, tx.listEvidenceForRecord(id),
  {now})`）：只有 desired=active 且当前 `activeEligible===true` 才回 active，否则 clamp
  provisional；confidence 同步为重算值，审计 note 带 `prior=/eligible=/confidence=`。
  `provisional` resolution 把它负责的 records 置 provisional 时也同步重算 confidence。
- 多旧 record 时 winner 的 `supersedes` 只有一个值（schema 单 FK）→ 指第一个 loser；
  每个 loser 的 `supersededBy=winner`。不覆盖已存在的不同链（会 INVALID）。

### 1.4 followUpQuestionId（重开 Interest / OpenQuestion）

- `resolve({... followUp: {herWords, gap, whyNow, whyInteresting?, text?, origin?}})` 或
  `openFollowUp({opKey, contradictionId, ...same fields})` 会在矛盾原 question 的**同一
  Interest** 下新建一条 OpenQuestion：
  - 输入门与 `open_question` 相同：`herWords` 非空白（否则 `NO_HER_WORDS`）、
    `gap.missing` 非空、`gap.known/guesses` 字符串数组、`whyNow` 非空；
    `whyInteresting` 缺省回退 `whyNow`；`text` 缺省用 `herWords`。
  - `origin` 只允许 conversation / interest-gate（`curiosity` 视作 conversation）；
    **encounter origin 被拒**（不能绕 Encounter 的 TTL/curious/日限闸门）。
  - 旧题保持 answered；`Interest.state` answered → open；`Interest.reopenedFrom=旧题.id`；
    新题 state=open；`Contradiction.followUpQuestionId=新题.id`；写 `question_reopened`、
    `interest_state_changed`、`contradiction_follow_up_linked` 审计。
  - 不能重开 abandoned Interest；同一 Interest 已有 live question（open/in_check）时拒绝；
    已有 followUpQuestionId 时再开（新 opKey）→ INVALID；空 herWords 的失败**不留 receipt**，
    同 opKey 可改正重试。**dismissed 是终态：`resolve` 首次、`resolve` alreadyDone 分支、
    `openFollowUp` 三条入口都拒绝 followUp（`INVALID`，不建题、不改 Interest）。**
- 也支持 `followUpQuestionId` 链接**已存在、同一 Interest 的未答新题**（open/in_check/parked），
  同样会重开 answered Interest 并写审计；不同 Interest 的题拒绝。
- **同 resolution 重放不得有隐藏副作用**：resolved 后再 resolve（同 resolution、新 opKey）
  不再新建 followUp：已有 `followUpQuestionId` 且请求一致 → 返回原 followUp
  （hydration 带 `followUpQuestion`、`unchanged:true`）；该 resolved 没有 followUp 而重放
  带 followUp → 按 `deduped:true` 忽略（不建题、不改 Interest、`followUpQuestionId:null`）；
  不同 resolution → INVALID。仍 open 的 needs_more 后补 followUp 是真实写入，返回
  `unchanged:false`，再重放才 dedupe。

### 1.5 expiry / restore

- `expireDue({opKey?, now?, scope?, entry?, recordIds?})`：扫 `state ∈ {active, provisional}`，
  `expiresAt` 或 `validTo` **<= now（含等号）**→ `state='expired'`、`updatedAt=now`。
  不改 confidence、curiosityState、lastTouchedAt、touch 计数、证据链接；写 `record_expired`
  （note `deadline=expiresAt|validTo;from=…;to=expired`）。`disputed` 不在 design 的
  `provisional/active → expired` 转移内，因此不会自动过期 disputed。
  逐条跳过不可解析的到期时间（`skippedIds`），不因坏时间回滚其它健康记录。
  与 M15-01 `curiosity_decay` 已有到期路径并存，两者对已 expired 记录都无 no-op。
- `restore({opKey, recordId, state?, expiresAt?, validTo?, reviewed?, reviewRef?, evidenceIds?})`：
  `expired → provisional`（默认）或 `active`。**必须有复核信号**：`reviewed:true`、
  非空 `reviewRef`、或真正**新增** `evidenceIds` 三者至少其一；否则 INVALID、状态不变、
  同 opKey 可改后再试。**复核信号后按当前证据（含刚链接的）重跑 `computeConfidence`：
  用 `now` 重新判 stale/state，要求 `activeEligible`（且 eligibleStates 含 active；默认
  threshold 0.7，至少 2 条独立 snapshot_verified）才能 `active`；不足时即使请求 active
  也 clamp 为 provisional。零证据 / 仅 attested_by_her 永不能 active**；同时把重算的
  `confidence` 写回 record。`evidenceIds` 必须是**未链接过、同一 `fromQuestionId`、
  state=active 且未 stale** 的新证据（已链接 / 异题 / stale → INVALID）；追加
  `fm_record_evidence` 时旧证据保留。到期字段：旧字段已到 now 则清除（避免一恢复又
  立刻过期）；传 `expiresAt`/`validTo` 续期时必须是 now 之后。写 `record_restored` 审计，
  note 含 `requested=…;eligible=…`。`curiosityState` 不在这里重判（按 design 由后续
  decay 按原 `lastTouchedAt` 再判）。

### 1.6 supersede 链（独立入口）

`supersede({opKey, recordId, supersededBy})`：旧 record → `state='superseded'` +
`supersededBy=新`；新 record → `supersedes=旧`（若原为 null）；不改新 record 的状态/文本；
不删任何行。「旧 record 已有不同 supersededBy」「新 record 已 supersedes 别的 record」
「自指」「成环」→ INVALID。已 superseded 且指向同一新 record → `unchanged:true`。
旧的是 forgotten/retracted 或新的是 superseded/retracted/forgotten → INVALID。
**旧/新任一方是 `disputed`、或出现在任何 `state='open'` 的 Contradiction.recordIds 中 →
INVALID（必须走 resolve，避免把 open 矛盾卡死）。旧只允许 active/provisional/expired，
新只允许 active/provisional**（design「任意 → superseded」按不让已终态记录复活、不让
争议记录被独立改写的口径收紧）。

## 2. 公开 API

`src/services/contradiction-service.mjs`：

```js
createContradictionService({ repository | store, now?, newId?, policyVersion? })
// -> {
//   open({opKey, recordIds, questionId?}),
//   resolve({opKey, contradictionId, resolution, winnerRecordId?,
//            retractedRecordIds?, followUp?, followUpQuestionId?}),
//   openFollowUp({opKey, contradictionId, herWords, gap, whyNow,
//                 whyInteresting?, text?, origin?}),
//   expireDue({opKey?, now?, scope?, entry?, recordIds?}),
//   restore({opKey, recordId, state?, expiresAt?, validTo?, reviewed?,
//            reviewRef?, evidenceIds?}),
//   supersede({opKey, recordId, supersededBy}),
//   getContradiction(id), listContradictions(filter?),
//   method, auditActions, policyVersion
// }
```

- 每个 mutation 经 `repository.executeOperation`：method 为 `contradiction_open` /
  `contradiction_resolve` / `contradiction_follow_up` / `contradiction_expire` /
  `contradiction_restore` / `contradiction_supersede`；同 opKey 同 payload 回放 safe receipt
  （hydration 后仍带 canonical `contradiction`/`records` 等），同 opKey 改 payload → `STALE`。
  输入错误在事务内抛出并回滚占位 → 返回 `{ok:false, code, detail}`，同 opKey 可重试。
- `expireDue` 可省略 opKey：**每次隐式 sweep 都生成一个新的 opKey**（`nextId('expire')`），
  不按 now 回放旧回执（同一 now 后再有 record 到期也能扫到；迁移本身幂等：已 expired
  的行跳过）。显式 opKey 仍按 payload 幂等回放。无到期行时回滚占位（不写
  fm_idempotency、不写审计）；有行才留回执。
- 同 Op 方法的结果含 `replayed`；resolve/supersede 的重做返回 `unchanged:true`。
- 给 write-service 的**同事务** helper（不自己开 executeOperation）：
  - `validateConflictTargets(tx, conflictRecordIds)` → `{ok, ids, records}` | `{ok:false, code, detail}`
  - `openContradictionForAppraisal(tx, {questionId, newRecordId, conflictRecordIds, now, newId, policyVersion})`
    → `{contradictionId, contradiction, recordIds, evidenceIds}`

`write-service.appraiseAndCommit` 的冲突相关改动：

- 入参新增 `conflictsWith?: Id[]`（仅 appraise 好奇入口；anchor 无关）。为了保持事务原子性：
  在写 Appraisal **之前**检查 gate + 校验冲突目标；在写 record/关联 evidence/审计之后，
  gate 通过时调 `openContradictionForAppraisal`。
- 过门结果新增 `contradictionId`（仅冲突时）；`hydrateAppraisalResult` 补
  `contradiction`（以及 `followUpQuestion` 若已有）。
- 成功回执新增的只有 id/flag；正文不会进 `fm_idempotency.result_json`。
- 既有不传 `conflictsWith` 的路径逐字节保持原逻辑；`appraiseAndCommit` 的 replay 现在也
  hydrate 回 `contradiction`。

`CONTRADICTION_AUDIT` 导出：`contradiction_opened`、`record_disputed`、
`contradiction_resolved`、`contradiction_dismissed`、`contradiction_needs_more`、
`contradiction_follow_up_linked`、`record_state_changed`、`record_superseded`、
`record_supersedes_linked`、`record_retracted`、`record_expired`、`record_restored`、
`question_reopened`、`interest_state_changed`、`interest_reopened`。
所有审计用 id/枚举 note，带 before/after hash（sha256 of stable stringify）与 policyVersion；
opened/disputed 的 actor 为 provider，其余状态变更为 her（`supersede` 的双方 hash）。

## 3. 改动文件

- **新增** `src/services/contradiction-service.mjs`。
- `src/services/write-service.mjs`：import 上述 helper；appraise 的 `conflictsWith` 校验与
  同事务 open；return `contradictionId`；hydration；头部说明。
- **新增** `test/contradiction-service.test.mjs`（21 条）。
- `test/isolation.test.mjs`：临时 SQLite 白名单加入 contradiction-service 测试
  （与 schema/repository/cleanup 等同类例外）。
- `README.md`：计数改为 614，新增／更新「M15-10 矛盾／到期／supersede」小节。
- `design/m15-10-contradiction-report.md`（本文）。

未改 `migrations/`、`repository.mjs` 的实体逻辑、provider/handle、recall、touch、DNM、
indexer、cleanup 等无关路径；未新增表、依赖或 manifest tool。

## 4. 新增测试（21 条，真实临时 SQLite）

1. appraise 冲突 → Contradiction(open)、双方 disputed、证据并集、旧文本不改、无 belief 表、
   审计、同 opKey 重放不再写。
2. `conflictsWith` 非法（不存在 / 非 active-provisional）→ INVALID 且 Appraisal/record/
   contradiction 都不留；gate 拒绝（NOT_CURIOUS）只留 Appraisal，不建矛盾、不 dispute。
3. superseded：loser superseded + supersededBy、winner 回争议前 provisional、
   `supersedes` 链、审计、重放/unchanged、已 resolved 改判 INVALID。
4. provisional：两个 record 都回 provisional、写 record_state_changed。
5. retracted：显式 retractedRecordIds；坏 id 先 INVALID；retracted 一侧证据仍 active。
6. needs_more：state open、resolution needs_more、record 仍 disputed、重复 unchanged，
   之后仍可 provisional 结案。
7. dismissed：state dismissed、resolution null、record 回到 active/provisional、
   重复 unchanged。
8. resolve(needs_more)+followUp：空 herWords → NO_HER_WORDS（不吞 opKey），缺 gap →
   INVALID；成功后新题同 Interest、旧题仍 answered、Interest open + reopenedFrom 旧题、
   contradiction.followUpQuestionId=新题、审计；最后仍能结案并保留 followUp 链。
9. openFollowUp：同样输入门；abandoned Interest 拒绝；重复（新 opKey）拒绝；重放回放；
   新题 state open。
10. expireDue：expiresAt（deadline===now 含等号）与 validTo 分别到期；早 1ms 不到期；
    仅改 state/updatedAt，confidence/gist/curiosityState/证据不变；重放不重复审计；
    no-op 不写 receipt；disputed 不自动过期。
11. restore：无复核信号 INVALID（同 opKey 后用 reviewed=true 成功）；
    expiresAt 续期、validTo 旧期限清空、reviewRef 作为信号、新 evidenceIds 追加并保留旧证据、
    再续期后到点再次 expired。
12. supersede 三记录双向链：A→B→C 的 supersededBy 与 C→B→A 的 supersedes；记录数/
    证据不变；重放/重复 unchanged；改指别的 → INVALID；自指/不存在 → INVALID。
13. standalone `open`（已有 2 个 record）：recordIds/evidenceIds 并集、全 disputed、
    dismissed 恢复原来 active/provisional；enum 常量顺序。
14. **review R7-3（restore 门槛）**：零证据 + `state:'active', reviewed:true` → 仍
    provisional、confidence 0.3；仅 attested → provisional；两条独立 snapshot_verified →
    active（0.7）；把一条 strong 证据 staleAt 置为过期后 → 回 provisional 0.5。
15. **review R7-4（新证据门）**：已链接 evidenceId 复用 → INVALID、仍 expired、同 opKey
    不留 receipt；另一题 evidenceId → INVALID 且不链接；同题但 stale 的新 evidence →
    INVALID；真正新且同题 active 的 evidence 才接受并追加链接。
16. **review R7-6（disputed supersede）**：对旧/新 disputed record，或以 disputed record
    作 successor 的 supersede 均 INVALID，状态保持 disputed、矛盾仍 open；随后
    resolve(provisional) 正常结案。
17. **review R7-5（dismissed followUp）**：dismissed 后 openFollowUp 与
    resolve(dismissed, followUp) 均 INVALID；首次 resolve(dismissed, followUp) 也拒绝并
    回滚（矛盾仍 open）；question 数 / Interest / followUpQuestionId 均不变。
18. **review R7-7（同 now auto sweep）**：无 opKey 的 `expireDue({now})` 首次过期 A；
    同 now 新增 B 并到期 → 第二次（新隐式 opKey）`replayed:false` 且 B 也 expired。
19. **复验跟进（resolved 同 resolution + followUp 重放）**：已 resolved 且无 followUp →
    同 resolution 带 followUp 重放 `ok:true, unchanged:true, deduped:true`，不建题、
    Interest 不变、followUpQuestionId 仍 null；已带 followUp → 重放返回原 id/原
    followUpQuestion、question 数不变；不同 resolution → INVALID；needs_more open 后补
    followUp 成功且 `unchanged:false`，再重放 dedupe。
20. **B1（retract→resolve）**：两条 snapshot_verified strong 记录 active 0.7 → 矛盾 →
    撤回旧侧两条 evidence（confidence 0.3、state 仍 disputed）→ dismissed / superseded
    (winner=旧) / retracted(核错新) → 旧 record 均为 provisional（不 active）、confidence
    0.3、audit prior=active/eligible=false（详见 §9）。
21. **B1 正例（当前证据足够才 active）**：同 strong 冲突不撤回证据，三种 resolution 的
    winner/幸存侧回 active 0.7（activeEligible=true）。

运行：

```powershell
cd fish-memory-m0-sandbox
node --test --test-concurrency=1 --test-isolation=none test/contradiction-service.test.mjs
npm test
```

## 5. 完整回归

```text
ℹ tests 614
ℹ pass 614
ℹ fail 0
```

（2026-12-27 round-7 修复后；含并行 builder 的 shared-policy、inquiry-service 等当前
计数，以及 bug-hunt-m15-round7 7 条由红转绿与本轮 5 条 review 回归。round-7 修复前为
537/537 + 7 红。）

## 6. 未解 / 边界

1. **未接宿主/调度**：`expireDue` 是显式调用（传 now 或 service clock，无定时器）；没有
   provider maintenance 入口接入，也没有接 `consolidate`（M2-01 依赖本层）和设置页。
   到期读侧已由既有 recall 的 state 硬过滤挡住；本层没有改它们。
2. **无自动冲突判定**：只有 appraise 的显式 `conflictsWith`；没有语义比较规则、无
   evidence-quote 自动比对。设计未规定此类规则，故未造。
3. **恢复门槛（round-7 已修）**：`restore` 现在用 `computeConfidence` 按当前证据重算
   activeEligible/阈值，不足时 clamp provisional；`reviewed` 只是「复核发生」的信号，
   不能替代证据门槛。本层用的是默认 `computeConfidence`（未暴露自定义 confidencePolicy
   注入）；`allowActive` 的显式 review 入口按 activeEligible 判断后允许 active。
4. **followUp**：必须是矛盾 `questionId` 的同一 Interest；encounter origin 不能从这条
   路径进（要走 encounter 闸门）；同一 Interest 已有 live question 时不新建。
   `Interest.reopenedFrom` 是单 FK，重开多次会指向最近一次旧题（审计保留每一次），
   旧 chain 要通过审计查询。
5. **多 loser 的 supersedes 单 FK**：winner 只能 `supersedes` 第一个 loser；所有 loser 都
   有 `supersededBy=winner`。更长的链用 `supersede` 的逐对操作表达。
6. **终态/争议收紧**：`supersede` 拒绝对 forgotten/retracted 旧 record 或已终态新 record，
   也拒绝 disputed / 在 open 矛盾中的 record；旧限 active/provisional/expired，新限
   active/provisional。design 写「任意 → superseded」，这里用更保守口径（不复活终态，
   不绕过 resolve）。
7. **不写 belief**：系统本没有 belief 表；测试验证 `sqlite_master` 前后一致且无 belief
   名字。没有接任何信念/人格服务。
8. `write-service` 的 `handle.write` 会按原样透传未知 request 字段，因此经该入口的
   `appraise_and_commit` 理论上也收 `conflictsWith`；但本轮未为 M15-10 新增 provider
   内部方法/manifest tool，也未做 handle 级专门测试（本地层范围）。

## 7. Round-7 独立 review / bug hunt 修复（2026-12-27）

独立审查 + `test/bug-hunt-m15-round7.test.mjs`（r7-3…r7-7 属 M15-10）判「先修」的
五条全部已修并转绿：

1. **高 — restore 的 active 门槛**（r7-3）：`restore` 原来按调用方 `state:'active'` 直写，
   现在按当前 linked evidence 调 `computeConfidence`（带 now / entry / anchor 字段），
   仅 `activeEligible && eligibleStates.includes('active')` 才允许 active，否则 clamp
   provisional，并把重算的 confidence 写回。补正反例：0 evidence / 仅 attested 只能
   provisional；2 条独立 snapshot_verified（0.7）可 active；strong 行 staleAt 过期后
   又只能 provisional。
2. **中 — 对 disputed 独立 supersede**（r7-6）：`supersede` 拒绝任一方 state='disputed'
   或出现在 open contradiction recordIds 中的旧/新 record；且旧只许 active/provisional/
   expired、新只许 active/provisional。拒绝不改任何状态、不写审计，open 矛盾之后仍
   能用 resolve 正常结案。
3. **中 — dismissed 矛盾经 resolve(followUp) 重开**（r7-5）：把 dismissed 禁止 followUp
   的检查放进 `applyResolutionFollowUp` 共同路径（首次 resolve(dismissed,+followUp)
   与 alreadyDone 重复分支都抛 INVALID 并回滚）；`openFollowUp` 同样拒 dismissed。
   resolved/needs_more 仍可合理 followUp。
4. **中 — restore 把旧 evidence 当「新证据」**（r7-4）：`evidenceIds` 必须与现有
   `fm_record_evidence` 做差集后真正新增，且同 `fromQuestionId`、state='active'、
   staleAt 未过期；否则 INVALID。旧链接 / 异题 / stale 均不被接受，真正新的才 link。
5. **低 — 同 now 的 expireDue 自动回执**（r7-7）：隐式 opKey 不再由 payload hash 确定，
   每次 sweep 用新的唯一 opKey（`nextId('expire')`）；同 now 后续新增到期行也可被
   扫到；显式 opKey 的幂等回放语义不变；无变化仍无 receipt。

复验：`npm test` **614/614 pass / 0 fail**（round7 7 条全绿，其中 r7-1/r7-2 由 M15-09
并行 builder 修）；`test/contradiction-service.test.mjs` 由 13 → 21 条。

## 8. Reviewer 复验收尾（resolved 后同 resolution 重放带 followUp）

复验发现：`resolve` 的 alreadyDone 分支此前无条件调用 `applyResolutionFollowUp`，所以
「先 resolved（无 followUp）→ 同 resolution 再带 followUp」会在已终结的矛盾上新建
OpenQuestion/重开 Interest，却仍返回 `unchanged:true`。

修复（`resolve` alreadyDone 共同路径）：

- 已 resolved 且已有 followUpQuestionId：同 resolution 重放请求（`followUp` 或同 id）→
  直接返回 contradiction 原本的 `followUpQuestionId` / `followUpQuestion`（hydration），
  `unchanged:true`，不写、不建题；给不同 `followUpQuestionId` → INVALID。resolved 时
  带不同 resolution 仍走 `same` 检查 → INVALID。
- 已 resolved 但没有 followUp：同 resolution 重放带 followUp → `ok:true, unchanged:true,
  deduped:true`，忽略不建题（不写 question/interest/audit，followUpQuestionId 保持 null）。
- 仍 open 的 `needs_more` 后补 followUp 是真实写入：返回 `unchanged:false`（并带新的
  followUpQuestionId），下一次重放才返回 unchanged:true；不再出现副作用与回执矛盾。
- dismissed 仍拒绝任何 followUp（前一修复路径不变）。

回归：`test/contradiction-service.test.mjs` 新增 1 条（第 19 条），全量 **614/614 pass / 0 fail**。

## 9. Gap-review B1 修复（disputed 期间 retract 后 resolve 不得靠旧审计激活）

`m15-gap-review.md` B1：两条 `snapshot_verified` evidence 使 record 为 active 0.7 →
open contradiction 双方 disputed → 两条 evidence 都被 retract → `resolve(dismissed)`
原先直接按 opening audit 的 `from=active` 恢复，state/confidence 仍是 active 0.7，
与当前证据 (0.3 / activeEligible=false) 矛盾。

- 修复：`resolve` 的三条恢复路径（dismissed 全 records；superseded winner；retracted
  中非 retracted 的幸存侧）在写回前调 evidence-lifecycle 新导出的
  `evaluateRecordEligibility(record, 当前 linked evidence, { now })`（内部同一
  computeConfidence + activeEligible/eligibleStates 规则，allowActive:true，anchor
  字段也传）。desired=`stateBeforeDispute` 只作上限：desired=active 且
  `activeEligible!==true` → provisional；否则保持 desired。confidence 一律同步为当前
  重算值；审计 note 增 `prior=/eligible=/confidence=`。评估抛错按不合格（fail-closed）
  处理。`provisional` resolution 也同步重算各 record 的 confidence（state 仍恒 provisional）。
- `restore()`（expired 复核恢复）改用同一 `evaluateRecordEligibility` helper，行为不变；
  `restoreRecordState` / superseded winner 的 state 与 confidence 都走同一个重算。
- 证据侧（m15-gaps-evidence-builder）：retract 时对 disputed record 也重算 confidence /
  activeEligible，但 state 保持 disputed（否则 resolve 的 all-disputed 检查会拒）。
  consolidate 的 resolveContradiction 分支也由该 builder 复用同一 helper 修复（本 lane
  只改 contradiction-service + 它的 tests）。
- 回归（`test/contradiction-service.test.mjs` 第 20/21 条）：
  1. **两条 evidence retracted → resolve 不进 active**：disputed 期间通过
     `createEvidenceLifecycleService.retractEvidence` 撤回旧侧两条 strong evidence
     （confidence 0.3、state 仍 disputed），分别用 dismissed / superseded(winner=旧) /
     retracted(retractedRecordIds=[新]) resolve → 旧 record 全是 provisional（不 active），
     confidence 0.3，audit `prior=active` + `eligible=false`。
  2. **当前证据足够才可 active**：同一 strong 冲突不撤回证据，三种 resolution 的
     winner/幸存侧均回 active 0.7（activeEligible=true）。

最终测试：`test/contradiction-service.test.mjs` **21 条**；`npm test` 全量 **614/614 绿**
（含并行 lane 的 round7 / R8 / G 系列修复；详见顶层计数）。
