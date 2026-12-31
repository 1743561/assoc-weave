# associative-memory M15-05 / M15-04 修复 独立 bug hunt

日期：2026-12-27。范围：新代码 `src/services/association-service.mjs`、write-service 的
`associationCandidateId` 边、handle 的 association 入口、`projectForStep` 的 beginTurn 接线，
以及 M15-04 的 pending-scan 修复。**未改任何 source / 既有测试**。仅新增：

- `test/bug-hunt-m15-05.test.mjs`（5 条 repro，全部当前红）
- `design/bug-hunt-m15-05.md`（本报告）

## 0. 计数

- 审计前：`npm test` → **431 / 431 pass**。
- 加 repro 后：`npm test` → **436 tests / 431 pass / 5 fail**（5 fail 全是下面 BH1–BH5 的
  期望正确行为；其余 431 条全绿，含 isolation）。
- 全部 repro 用真 in-memory Repository / 真 createAssociationService / 真 writeService，
  provider 用例用真 `createAssociativeMemoryProvider` + 真 handle + fake descriptor（recallPort 返回空，
  只让 projectForStep 成功；候选/边/记录均在真 Repository 中）。

## 1. 发现

### BH-M15-05-1【中】`associate` 的 DoNotMention 硬过滤与 recall 不同口径：忽略
`session:<id>` / `channel:owner:desk` 作用域 → 被 DNM 的记录仍作为候选泄露

- 位置：`src/services/association-service.mjs:278-292` `eligibleRecords()` 的 activeDnm：
  只保留 `scope === 'owner:desk' || scope === 'session' || '*' || 'all' || 'global'`，
  且 `eligibleRecords` 根本拿不到 sessionId/channelId。也没有 `revokedAt` 检查。
- recall 的同一语义：`recall-service.mjs` `scopeApplies()` 接受
  `channel:<channelId>`、`session:<sessionId>`（以及裸 channel 名），并由
  `makeDoNotMentionMatcher(..., {sessionId, channelId})` 应用；
  `test/recall.test.mjs:245-249` 明确断言 `scope: 'session:'+SESSION` 的 record DNM 在
  recall 里阻挡 `rec_raven`，`session:another-session` 不挡。
- 复现（`BH-M15-05-1`；tests:97-125）：
  - records `rec_raven`（cue 命中）→ edge → `rec_bee`（gist 含「蜜蜂」）；
  - 插 `am_do_not_mention(scope:'session:desk-bh', target:{kind:'record',ref:'rec_bee'})`
    和 `(scope:'channel:owner:desk', target:{kind:'term',ref:'蜜蜂'})`（control-service
    允许任意非空 scope，两者 recall 都生效）；
  - `association.associate({opKey, cue:'渡鸦 人脸', sessionId:'desk-bh', turnId:'t'})`
    **仍返回 target=`rec_bee` 的 candidate**（含从边复制来的 `why`）。
  - 断言 `candidates.some(c => c.targetMemoryId === 'rec_bee') === false` 失败（实际 true）。
- 影响：DoNotMention 是硬隐私过滤；association 可把明确不该提的 record/term 以候选
  targetMemoryId/why 暴露/注入。`scope:'session'` 还因没有 session 维度被当成全局生效
  （过度阻挡，非泄露）。`revokedAt` 不查（若 state 已 revoked 则不影响；仅当
  state=active 且 revokedAt 非空时多挡）。
- 建议：把 recall 的 `activeDoNotMentions`+`scopeApplies` 抽成共享实现，`eligibleRecords`
  接收 sessionId/channelId 并同口径过滤；同时修 `revokedAt`。回归：同一 DNM 下 recall 与
  associate 的可见集合一致（session:<本会话> 挡、session:<别会话> 不挡、
  channel:owner:desk 挡、owner:desk 挡）。

### BH-M15-05-2 / BH-M15-05-3【中】调用方 `mode` 覆盖 provider 判定的 turn mode → task(0) 配额变成
mixed(1) 并被永久改写

- 位置：
  - `association-service.mjs:510-518` `associate`：`request.mode ?? request.context?.mode`
    显式 mode 覆盖 `state.mode`，并 `state.mode = mode`；
  - `association-service.mjs:642-644` `recordUnderstanding`：
    `normalizeMode(request.mode ?? state.mode ?? 'mixed')` 并 `state.mode = mode`；
  - `handle.mjs:645-651`、`677-681` 把整个 `...args` 原样转发（含 `mode`）。
- 复现 A（service，tests:128-162）：`association.beginTurn(SESSION,'turn-task','task')`（= 
  `handle.noteProjectedTurn` 在 `projectForStep` 成功后的同一调用）→ 无 mode 的 associate
  `gate.mode==='task'、allowance===0` → `recordUnderstanding({..., mode:'mixed'})`
  **ok:true、status:'mentioned'、写 note、callbackUsed 变 1**（断言 BUDGET/0 失败）。
- 复现 B（gated provider handle，tests:189-242）：真 `handle.internal.projectForStep`
  query='帮我查一下渡鸦'（routeMode→task、outcome.mode='task'）→
  `handle.internal.associate(...)` 得 `gate.mode:'task', allowance:0` →
  `handle.internal.record_understanding({...,mode:'mixed'})` **ok:true**，task turn 的配额被绕过。
- 顺带：任意无法识别的 mode（如 `'garbage'`）经 `normalizeMode` 折成 `'mixed'`（allowance 1），
  对配额是 fail-open。
- 建议：配额用的 turn mode 只能由 provider/projectForStep 拥有——handle 两个 association
  入口不要转发调用方 `mode`/`context.mode`（或强制以 state.mode 为准）；
  `recordUnderstanding` 不接受 mode 或仅接受与 state.mode 相同；未知 mode 应拒绝/保持原
  mode，不要折成 mixed。回归即上面两条。

### BH-M15-05-4【中】无 turnId 的成功 `projectForStep` 永远触发不了 beginTurn 清态 →
跨 turn 残留（candidates/notes/callbackUsed/seenTargets）

- 位置：`handle.mjs:405-417` `noteProjectedTurn` 用 `outcome.turnId ?? null` 调
  `association.beginTurn(sessionId, null, mode)`；`association-service.mjs:763-775`
  只有 `existing.turnId !== nextTurnId` 才 newState。null===null → 什么都不清。
- 可达性：`projectForStep` 的 turnId 来自 projection.turnId，可为 null（`projection-runtime
  的 looseStates` 专门支持这种成功投影；R5-F1 已承认它是真投影）。M15-05 报告称
  “新 turn 自动清理依赖 handle.projectForStep 被调用”，但这条路径调用了也不清。
- 复现（tests:248-298）：真 handle 连续两次 `projectForStep({sessionId,context,query,
  cue})` 不带 projection.turnId（两次都 ok:true、turnId:null）；第一次后 associate 得
  1 candidate 并 record_understanding 成功（callbackUsed=1）；第二次**成功后** 
  `association.state(scoped)` 仍是 `candidates.length===1、notes.length===1、
  callbackUsed===1`（断言 candidates 0 失败）；seenTargetIds 仍在，下轮 associate 也
  不再给同 target。
- 影响：无 turnId 的宿主（合法路径）里候选/笔记/回调配额/去重表跨轮永久残留：
  第二轮永远拿不到新候选、配额已耗尽、旧候选仍可 record_understanding。
- 建议：handle 需要一个与 projectionRuntime 同口径的“新投影=新 turn”信号：turnId 缺失时也
  用 loose 代次（或每次成功 projectForStep 在 turnId 缺失时显式 reset/beginTurn 新代）；
  不能把 null 当稳定 turnId。回归：两次无 turnId 的 projectForStep 后状态清零。

### BH-M15-05-5【低-中】被配额 gate 置 `dropped` 的 candidate 仍能经 appraise 建/加强长期边；
candidate 不校验 status、不消费、不校验 session/turn

- 位置：`write-service.mjs:791-871` `applyAssociationCandidate` 只用
  `associationService.getCandidate(id)`（`association-service.mjs:745-752`，遍历**所有
  session**）和字段校验，不查 `candidate.status`、不查它是否属于本 session/当前 turn、
  用后也不改候选。`association-service.mjs:645-648` 在 BUDGET 时把 candidate 置
  `dropped`。
- 复现（tests:306-363）：task mode associate→candidate；`recordUnderstanding` 得
  BUDGET 且 candidate.status==='dropped'（终态）；随后正常 `write.openQuestion` +
  `write.appraiseAndCommit({curious:true, herWords:..., associationCandidateId:candidate.id})`
  → `ok:true, associationApplied:true`，预存 edge **coActivationCount 0→1、strength 被
  加强、why 被改成本次 herWords**（断言 associationApplied===false 失败）。同理
  `markCandidate(...,'dropped')` 后的 candidate 也可继续建边。
- 另外：candidate 使用后不消费 → 同一 candidate 可在同 turn 被多次 appraise 无限加强
  同一条边；getCandidate 不按 session 隔离 → A session 的 candidateId 可在 B session 的
  appraise 里落边（同一 owner 内，不扩权，但越 turn/session 作用域）。
- 建议：`applyAssociationCandidate` 应要求 `candidate.status` 仍是可用态（suggested 或
  经 recordUnderstanding 的 mentioned/followed），拒绝 dropped；并在 appraise 成功后把
  candidate 置 followed/used 或至少保证一 candidate 一次；getCandidate 接受
  sessionId/turnId 并只在本轮 scope 内解析。若“同 candidate 二次加强”是刻意设计（现测
  10 断言如此），至少拒绝 quota-dropped 的 candidate。

### 已核，未见新 bug（含对 lead 清单的答复）

- **≤2 / 一步 / 去重 / replay**：`normalizeLimit` 夹到 2；每次 associate 都 `slice(0,limit)`；
  edge 只一跳（2 跳 test 已覆盖）；同 turn target 去重；同 opKey 同 payload 回放旧
  candidates、异 payload STALE；新 turn（有 turnId）清旧 candidates（tests 覆盖）。跨调用
  累计候选可 >2（每 call 仍 ≤2）——属报告口径，未见绕过。
- **record_understanding 不写长期**：代码闭包内无 store 调用；测试前后 record/edge/touch/
  audit/idempotency 均未变（真 Repository）。
- **状态机**：`CANDIDATE_TRANSITIONS` 只有 suggested→所有后态、mentioned→followed/searched/
  dropped、followed→searched/dropped、searched→dropped、dropped 终态；`markCandidate` 对
  同态幂等、对回退/suggested 拒绝。
- **record_understanding 可写长期/touch**：无；`claims` 只是内存 note。
- **beginTurn 随意清 trace**：`handle.internal` 未暴露 beginTurn/resetSession；但
  `provider.associationService`（provider 返回对象）直接暴露了全套未 gate 的
  `associate/recordUnderstanding/markCandidate/beginTurn/clear/resetSession/getTurnState`。
  若只有宿主/测试能拿 provider 对象则属调试口；若算对外暴露则是绕过 Session Gate 的
  旁路（可无 sessionId 调 associate 读候选）。建议别放返回对象或只放只读 debug。
- **自带边加强/重复**：`applyAssociationCandidate` 在 tx 内按
  (from,to,relation) 找已有边再 `strengthenedAssociationStrength`+count+last+why+audit；
  唯一索引 `uq_am_association_edge_triple` 仍在；`edgeId` 不在 lookup 里（反向边会新建，
  这是可议语义，但报告口径就是 directed triple）。事务里 insertRecord 后建边，抛错会
  整体回滚（未找到绕过）。
- **self_recall 加强边**：`touch-service.mjs:410-441` 要求 `via==='self_recall'`、已有
  edge 且 `edge.fromRecordId===recordId || edge.toRecordId===recordId`，否则不改；
  R5-F6 的成员校验在。只加强 `associationId` 的既有边，不新建。
- **why**：新边/加强边都用本次 `request.herWords`（过 gate 必非空），不取 candidate.why。
- **两端必须 MemoryRecord**：`tx.getRecord(from)&&tx.getRecord(to)` + 非空/不相等 +
  relation∈六枚举；concept-only/缺端点/自环/非法 relation/未知 candidate 都不建边但
  记录照写（tests 12）。
- **M15-04 pending 修复**：union canonical scan 后仍逐条走 `passesHardFilters`
  （state/paused/scope/time）、`hasTombstone`、同一 `dnm` matcher 和 cue 词匹配，没有
  跳过 DNM/pause/权限；`known` set 去重；`indexed===null` 的 scan fallback 原样。没有
  发现扩权/重复。**性能观察**：index 候选路径现在每次 recall 调
  `indexer.getStatus()`→`analyzeIndex(db)`（全量 canonical walk，见 indexer.mjs:1081-1099），
  非 pending 0 时也有 O(n) 额外开销（此前 search 不用 analyze）；属低优先 perf notes，
  非正确性 bug。`getStatus()` 只读，未见写。
- **routeMode**：显式/意图/cue/默认分类与 `modeAffinity`/`callbackAllowance` 只影响排序和
  配额；recall 的授权在 mode 之前（旧测断言）。未见扩权；唯一配额问题是 BH2 的 mode 可被
  association 入口调用方覆盖。
- **测试是否只测 fake/空转**：15 条新测都用真 in-memory Repository；只有 provider case 的
  descriptor/recallPort 是 fake（gate/投影仍是真的）。缺口是上述 5 个 repro 场景都没测到。

## 2. 建议修复顺序

1. BH2（配额绕过，改动小：handle 别转发 mode）与 BH1（DNM 隐私）。
2. BH3（无 turnId 投影跨轮残留）。
3. BH4（dropped candidate 仍写长期边）。

## 3. 附：本报告对应测试

`test/bug-hunt-m15-05.test.mjs`：
- `BH-M15-05-1 (medium)` DNM session/channel scope 被忽略
- `BH-M15-05-2 (medium)` service-level mode 覆盖 → task 配额绕过
- `BH-M15-05-3 (medium)` 真 provider handle：projectForStep(task) 后 mode='mixed' 绕过
- `BH-M15-05-4 (medium)` 连续两次无 turnId 的 projectForStep 不清 association 状态
- `BH-M15-05-5 (low-medium)` quota-dropped candidate 仍 strengthen 既有边

当前 `npm test`：436 tests / 431 pass / 5 fail（这 5 条）。修复后应 436/436。
