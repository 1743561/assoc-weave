# M15-05 Association / UnderstandingNote — 实现报告

日期：2026-12-27；范围：M15-05（依赖 M15-04、M1-04）。仅本地隔离层，无真实 fish 接入、无新表/新迁移、无第三方依赖。

## 改动文件

- 新增 `src/services/association-service.mjs`：turn-scope Association Engine + UnderstandingNote。
- 修改 `src/services/write-service.mjs`：仅 `appraise_and_commit`（curiosity entry）过门并写 MemoryRecord 后，按 `associationCandidateId` 创建/加强 `am_association_edge`；新增 audit 两动作。
- 修改 `src/provider/associative-memory-provider.mjs`：每 provider 建一个共享 associationService，注入 write-service 与 handle；返回对象带 `associationService`（可用于检查/测试）。
- 修改 `src/provider/handle.mjs`：新增 gated 内部入口；projectForStep 新 turn → beginTurn；release/dispose 清理 association turn state。
- 新增 `test/association-service.test.mjs` 18 条。
- 更新 `README.md` 的测试计数（416 → 439，含 bug-hunt-m15-05 的 5 条）与 M15-05 章节。

未改：package.json、schema/migration、core、confidence、recall-service、touch-service 逻辑（只 import 其已导出的 `strengthenedAssociationStrength`）。未新增表；AssociationCandidate / UnderstandingNote 只活在本进程内存对象里。

## Service API

```js
const association = createAssociationService({ store, now, newId, policyVersion? });
```

返回：`{ associate, record_understanding, recordUnderstanding, markCandidate, getCandidate, consumeCandidate,
getTurnState, beginTurn, resetSession, clear, __debug }`。

### associate

```js
associate({ opKey, cue, limit?, sessionId?, turnId?, mode?,
            sourceRecordIds?, excludeRecordIds? })
// -> { ok:true, turnId, candidates, gate, replayed }
//  | { ok:false, code, reason, candidates:[], replayed:false }
```

- 一步扩散（最小确定性实现）：cue 经 recall-service 的 `extractCueTerms` 得词项 → 命中的 eligible records 为 seed（另有显式 sourceRecordIds）；从 seed 出发只走**一条**已有的 `am_association_edge` 到另一端（relation/why/strength 读取旧边，candidate 带 `edgeId`）；非 top seed 的 cue 命中记录可产生一条弱 `thematic` 词法 fallback。不递归第二跳。
- eligible 过滤：`state ∈ {active, provisional}`、`scope='owner:desk'`、非 paused、valid 时间、非 tombstone、非 dormant；DoNotMention 复用 recall-service 的 `activeDoNotMentions` + `makeDoNotMentionMatcher`（即同一个 `scopeApplies`，含 `session:<id>`、`channel:owner:desk`、裸 channel、revokedAt）。只读过滤，不写任何东西。
- 至多 `min(limit, 2)`（缺省 2；`limit<0`/非整数 → INVALID）；候选字段：`id, cue, sourceMemoryId, targetMemoryId, targetConcept, relation, why, score, status, expiresAt, turnId, edgeId?, createdAt, updatedAt`。`relation` ∈ schema 六枚举；`why` 为她口吻草案（旧边取 edge.why）；score 0..1 只排序；`status` 初始 `suggested`；`expiresAt:null`（过期 = 当轮结束，新 turn 清）。
- **不落库**：不调用任何 insert/update；不写 am_record、am_touch、am_audit、am_idempotency；也不建边。opKey 幂等在 service 的 turn state `operations` 里（同 key 同 payload → `replayed:true` + 旧 candidates；不同 payload → `STALE`）；新 turn 清空。
- 同轮去重：已在本 turn 出现过的 target 不再作为候选；新 turn 可重新出现。`excludeRecordIds` 也可排除（handle 把本轮 shownRecordIds 同时放 source/exclude；seed 仍可用，但不会作为 target）。
- 候选状态是设计 5 个值（`suggested` + 4 个后态）：`mentioned` / `followed` / `searched` / `dropped`。`record_understanding` 进入 mentioned 或 followed；`markCandidate` 进入其余（也可 dropped）；dropped 终态。

### 值不值得说（不是写入门）

- 复用 `projection.callbackAllowance`：task=0；mixed/companion=1（每轮最多 1 条“说出”的关联）。
- `associate` 结果 `gate = {mode, allowance, used, remaining, candidateIds}` 只是报告；**真正强制在 `record_understanding`**：若 mode=task 或 `callbackUsed >= allowance`，该 candidate 置 `dropped`（`droppedReason='callback_gate'`），返回 `{ok:false, code:'BUDGET', reason:'CALLBACK_QUOTA', status:'dropped'}`，不写 note，不增 callbackUsed。
- 主观的“是否相关/是否值得说”由她自评：她选择对哪个 candidate 调 `record_understanding`。代码不做语义裁判，仅以 cue 词项相关度排序候选。
- 说过一次后 `callbackUsed+=1`；同轮再对另一 candidate 调 record_understanding 会 BUDGET+dropped。

### record_understanding

```js
record_understanding({ opKey, candidateId, herWords, sourceIds, uncertainty, claims?, followed?,
                       sessionId?, turnId?, mode? })
// -> { ok:true, turnId, candidateId, status:'mentioned'|'followed', note,
//      usedAssociationIds, usedEdgeIds, replayed }
//  | { ok:false, code, reason }
```

- 只接受本轮状态为 suggested 的 candidate；缺 / 非本轮 / dropped 的 → INVALID（reason 区分）。
- `herWords`、`uncertainty` 非空必填（与 design 字段表必填一致）。`claims` 每项 `{text, layer, sourceIds?}`，layer 只许 `memory | lookup | association`；`sourceIds` string[]。非法 → INVALID，不写 note、不消耗配额、candidate 仍 suggested。
- `followed:true`（provider 扩展，设计签名没有；等价地 claims 含任一 lookup 层）→ candidate.status/return `status`='followed'，否则 'mentioned'。两者都算一次“说出”，callbackUsed+1。
- 写：`state.notes` push（id, turnId, candidateId, herWords, claims, sourceIds, uncertainty, toldAt=now, createdAt, updatedAt）与 used 集合。**不写** MemoryRecord/AssociationEdge/am_touch/am_audit/am_idempotency；没有数据库调用在 record_understanding 里。
- 同 opKey+payload 的 replayed 不重复 note/callbackUsed；同 opKey 改 payload → STALE（同样只是内存 ledger）。

### markCandidate（searched / dropped 接缝）

```js
markCandidate({ candidateId, status, reason?, sessionId?, turnId? })
// -> { ok:true, candidate, unchanged } | { ok:false, code:'INVALID', reason }
```

允许：suggested → mentioned/followed/searched/dropped；mentioned → followed/searched/dropped；followed → searched/dropped；searched → dropped；dropped 终态。未来 begin_inquiry/record_evidence 成功后用它把候选标 `searched`；本轮没有自动调用者。只改内存 candidate，不建表。

### 生命周期

- `beginTurn(sessionId, turnId, mode?, ownerId?)`：turnId 变 **或 turnId 为 null（loose turn）** 即清空该 owner+session 的 candidates / notes / used / callbackUsed / seenTargets / 内存 op ledger；mode 只能由它（以及 handle.projectForStep 调用）设置，后续 caller mode 不能覆盖。
- `getTurnState(sessionId)` 可读当前 turn 的 candidateIds/candidates/notes/usedAssociationIds/usedEdgeIds/callbackUsed。
- `resetSession(sessionId)` / `clear()`：清 turn state（不触及数据库）。
- handle 的 `projectForStep` 成功返回后调用 beginTurn(sessionId, outcome.turnId, outcome.mode, descriptor.ownerId)；turnId 为 null 的成功投影同样会清旧态。`releaseSession` 与 `dispose` 清本 handle 用过的 session；state 的命名空间是 ownerId+sessionId。直接调用 service 时请显式 beginTurn/resetSession。

## Write-service 的长期边（过门才建）

`createWriteService({..., associationService?})` 新增可选注入（provider 自动传共享实例；未注入 → associationCandidateId 被忽略）。

`appraise_and_commit`（curiosity entry，**只有 gate.ok === true 且在本事务 insertRecord 之后**）才调用 `applyAssociationCandidate`：

1. 必须由 handle/provider 上下文带齐 `request.sessionId` + `request.turnId`（owner 用 descriptor 的 ownerId）；`getCandidate(id, {ownerId, sessionId, turnId})` 只在该 owner+session+当前 turn 的状态里找。候选必须 **status === 'followed' 且未 consumed**；suggested / mentioned / dropped / 跨 owner / 跨 session / 跨 turn / 伪造 id → 不建边，记录照写（associationApplied:false）。
2. 必须有 `sourceMemoryId` 与 `targetMemoryId` 都非空且不相等、`relation ∈ ASSOCIATION_RELATIONS`、`tx.getRecord` 都能取到（两端都是 MemoryRecord）；`targetConcept` only 或缺端点 → 不建边（写仍成功）。
3. 同 `(fromRecordId,toRecordId,relation)` 查找已有边：
   - 有 → strengthen：`strength = strengthenedAssociationStrength(old)`（与 touch-service 同一函数，25% headroom）、`coActivationCount+1`、`lastActivatedAt=now`、`why=this herWords`、`updatedAt=now`；审计 `association_edge_strengthened`。
   - 无 → insert：`strength=0.5, coActivationCount=0, lastActivatedAt=null, why=this herWords`；审计 `association_edge_created`。
4. 成功建/加强后调用 `associationService.consumeCandidate(id, scope)`：候选记录 `consumedAt`（消费一次），同 candidate 不能再次强化；返回对象新增（只有带 candidate 字段时）：`associationApplied`、`associationCandidateId`、`associationEdgeId?`、`associationCreated?`。这些都在 safe receipt 白名单（bool / *Id）里，replay 后仍可读到。

`decision=skip/park/retry`（gate 通过）也照样建/加强；`curious=false` / 空白 herWords（gate 不过）不建不改（Appraisal 仍留档）；record_anchor 不建边；candidate 生成与 record_understanding 从不建边。`self_recall` touch 的 `associationId` 加强逻辑保持原样（只已有且 incident，无关边不加强）——M15-02 旧测和本轮新增集成回归都通过。

## Provider / handle 内部入口

- `handle.internal.associate(args)`、`handle.internal.record_understanding(args)`、`handle.internal.recordUnderstanding(args)`
- `handle.internal.association.{associate, recordUnderstanding, record_understanding, markCandidate, state}`
- 每个入口都重验 Session Gate（`gate.authorize`）、disposed、全局暂停；成功会登记 associationSessions 供 dispose/reset。args 可带 `sessionId, context`；`turnId` 优先取 projectionRuntime 当前投影 turn，否则取 args.turnId（无投影时允许用于状态分轮）。`sourceRecordIds` / `excludeRecordIds` 会并入本轮 shownRecordIds。
- `manifest.tools` 不变（design 没给 M15-05 的 provider-private 工具名，沿用 assocmem_touch 提议）。

## 测试

`test/association-service.test.mjs` 18 条（全部真 in-memory Repository）：

1. 一步 edge 扩散 / 两跳不跟 / ≤2 / candidate 字段 / 无 record/touch/edge/audit/idempotency 写入。
2. limit 默认 2、1、>2→2、0、非法 → INVALID。
3. 同轮去重；新 turn 清；旧 candidate 不再存在；beginTurn 清。
4. 值不值得说：task=0 → record_understanding BUDGET 且 candidate dropped；mixed=1 说一次后第二个 BUDGET+dropped；companion=1。
5. record_understanding 三层 claims + note 字段 + usedAssociationIds/usedEdgeIds + 全在内存（无 DB 行）；lookup claim → followed。
6. claims layer / uncertainty / herWords 校验；非法不入 note、不耗配额；合法全层 accepted。
7. 五态与非法转移（suggested→mentioned→followed→searched→dropped，dropped 终态；followed:true）。
8. associate 同 opKey 重放、改 payload STALE。
9. record_understanding 同 opKey 重放、改 payload STALE。
10. 过门 appraise candidate：先 record_understanding→followed；新建边（why=herWords, 0.5/0/null）→ candidate 消费后同 candidate 被拒 → 新 turn 的新 followed candidate 用 skip appraise 加强（count 1、last=now、strength↑、why=新 herWords）；审计两条。
11. gate 失败（curious=false / 空白 herWords）：不建不改边，record 数不变。
12. concept-only / 缺 target / 非法 relation / 自环 / 未知 candidate：不建边但 record 仍写入（associationApplied false）。
13. self_recall touch 带 associationId 只加强已有且 incident 的边；无关边不变；缺边不新建。
14. provider handle 内部 associate/record_understanding 门控、别名、共享 turn state、拒绝非 owner、release 清态。
15. provider handle projectForStep 新 turn 清上一轮 candidates/notes。
16. 候选 scope：only followed + same owner+session+turn；suggested/mentioned/dropped/cross-owner/cross-session/cross-turn/缺 session/缺 turn/伪造 id 全拒；正确 scope 成功一次并消费；同 candidate 不得二次加强。
17. candidate 状态：mentioned → markCandidate(followed) 才能建边；task turn quota-dropped 不可建边。
18. provider handle.write 带 associationCandidateId：provider 从 descriptor.ownerId + 当前 projection turn + sessionId 解析，followed 候选成功写边。

全量：`npm test` **439/439**（416 基线 + 18 本文件 + bug-hunt-m15-05 5）；原 412 基线仍绿。测试无 `new Date()`/写文件；全部 `:memory:` SQLite。

## Review 修复（bug-hunt-m15-05，BH1–BH5）

- **BH-1 DNM scope**：association 的 eligibleRecords 改为复用 recall-service 的 `activeDoNotMentions` + `makeDoNotMentionMatcher`；`scopeApplies` 的 `session:<id>` / `channel:<channelId>` / 裸 channel / revokedAt 语义与 recall 一致。还排 `dormant`。
- **BH-2/3 caller mode**：handle 的 associate/record_understanding 入口剥离 `request.mode`（并传 provider 的 ownerId/channelId）；record_understanding 完全不读 caller mode。state.mode 一旦由 beginTurn 设置，caller 不得覆盖；未知 mode 不折成 mixed。唯一兼容：无 beginTurn 的直接 service 状态，associate 首次有效 mode 可作为初始默认（BH5 的 task 用例依赖此路径）；handle 的真实路径始终先 beginTurn。
- **BH-4 无 turnId 投影跨轮**：`beginTurn(sessionId, null, mode, ownerId)` 每次成功投影都新开 loose turn（null===null 也清）；handle 的 noteProjectedTurn 现已这么调用，candidate/notes/callbackUsed 全部清零。
- **BH-5 dropped candidate / scope**：写门后的关联候选必须带 sessionId+turnId，按 owner+session+turn scoped 查；只有 `status='followed'` 且未消费；consume 一次；suggested/mentioned/dropped 都不能建/加强。handle.write 自动注入当前 projection turn 和 sessionId（owner 取 descriptor.ownerId）。state 命名空间改为 ownerId+sessionId，候选不跨 owner 串态。
- 新增 `test/bug-hunt-m15-05.test.mjs`（bug hunter 的 5 条）现全绿；association-service 测试 15→18；全量 431→439。

## 未解 / 限制

1. 联想排序/扩散是最小确定性词法+既有边实现；未用 embedding/sqlite-vec（按 M15-03 的 fallback 说明）。
2. “与当前话题相关、能否推进、是否好玩”的主观闸门仍是她自评（选择 record_understanding）；代码只强制 task=0 / mixed,companion≤1 / 同轮去重 / 配额，未做语义裁判。
3. candidate→`searched` 只有 `markCandidate` 接缝，本轮尚无 begin_inquiry/record_evidence 自动调用。
4. 候选无 wall-clock TTL（expiresAt=null）；过期完全靠新 turn/releaseSession/dispose 清 turn state；如不调用 projectForStep，直接 service 调用需自行 beginTurn。
5. 没有把 `associate` 的输出接到 Context Projection 的 callbacks（M15-04 的 callback 入参仍是 caller-provided）。未改 recall-service/projection；后续若要自动“联想+注入”，需把 association candidates 映射成 callback 候选并复用同一 allowance。
6. provider 返回对象新增 `associationService` 字段（in-process 调试/注入用）；任何对外暴露仍应走 handle internal 的 gated 入口。
