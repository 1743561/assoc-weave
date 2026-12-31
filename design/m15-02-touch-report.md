# M15-02 — touch 合约绑定 小组报告

- 日期：2026-12-27（Asia/Shanghai）
- 执行：m1-recall-lead（同一人接续 M15-02；无下级工具）
- 最新结果（复审回归修复后）：`npm test` **403 / 403 pass**（`test/touch-service.test.mjs`
  16 项 + `test/bug-hunt-round5.test.mjs` 9/9 全绿：7 touch + 2 indexer；indexer 10 项；
  round5 的 2 条 indexer R5-F3 由 m15-index-builder 并行修好）。
- 范围：新增 `src/services/touch-service.mjs`、`test/touch-service.test.mjs`、本报告；改
  `src/provider/projection-runtime.mjs`、`src/provider/handle.mjs`、
  `src/provider/associative-memory-provider.mjs`、`test/provider-handle.test.mjs`（manifest.tools
  期望一条）、`README.md`。未改 `src/storage/repository.mjs`、`src/core/*`、schema/migrations、
  `test/isolation.test.mjs`。未动任务清单。

## 交付 / 改动

| 文件 | 内容 |
|---|---|
| `src/services/touch-service.mjs` | `createTouchService({store\|repository, now?, newId?, policyVersion?, ownerId?})` → `{curiosityTouch, curiosity_touch, method, tool, ownerId}`；`buildTouchAttemptOpKey`、`strengthenedAssociationStrength`、`TOUCH_SERVICE_AUDIT`、`CURIOSITY_TOUCH_METHOD='curiosity_touch'`、`CURIOSITY_TOUCH_TOOL='assocmem_touch'` |
| `src/provider/projection-runtime.mjs` | 每个 session 的 turn 条目新增 `context{inquiryIds,evidenceIds}`；新增 `getTurn(sessionId,turnId?)` 与 `addTurnContext(sessionId,turnId,{inquiryIds,evidenceIds})`（只在内存） |
| `src/provider/handle.mjs` | `createHandle` 接 `touchService`；新增 `internal.curiosity_touch` / `curiosityTouch` / `assocmem_touch` / `tools.assocmem_touch`（同一 gated 实现）、`internal.noteTurnContext` / `getTurnContext` / `turnContext.{add,get}`；`__debug().projection` 暴露 turn 状态；releaseSession/dispose 清 turn state |
| `src/provider/associative-memory-provider.mjs` | 每个 descriptor 建 `createTouchService({store: repository, now, newId, policyVersion, ownerId: descriptor.ownerId})` 传 `createHandle`；`ASSOCIATIVE_MEMORY_PRIVATE_TOOLS=['assocmem_touch']`，`ASSOCIATIVE_MEMORY_M1_MANIFEST.tools` 由 `[]` 改为该提案数组 |
| `test/touch-service.test.mjs` | 10 tests（真 in-memory Repository）：见验收表 |
| `test/provider-handle.test.mjs` | manifest.tools 断言由 `[]` 更新为 `['assocmem_touch']`（其余不变） |
| `README.md` | 测试数 378（本轮时）/M15-02 说明；旧 342→378 同步 |

## 接口

### 内部服务 `curiosity_touch`

```js
const touch = createTouchService({ store|repository, now, newId, policyVersion, ownerId });
touch.curiosityTouch(request)  // 等价 curiosity_touch(request)
```

`request` 字段：

- `attemptId`（推荐；与 `sessionId`、options.ownerId 生成 opKey）——或显式 `opKey`；
  `sessionId` 与 attemptId 一起必填（opKey 不含它则用显式 opKey）。
- `recordId`, `via: 'explore' | 'self_recall'`, `success`, `sourceRef`,
  `inquiryId?`, `evidenceId?`, `associationId?`, `questionId?`（optional；现状没有额外入口）。
- 本轮上下文（由 provider 填，或 service 直调）：`injectedRecordIds`, `inquiryIds`,
  `evidenceIds`（顶层数组/Set）或 `turnContext: { injectedRecordIds?, inquiryIds?, evidenceIds? }`。
- **不接受 `at`**：只要 request 有 `at` 键 → `{ok:false,code:'AT_NOT_ACCEPTED'}`，不写任何东西。

返回（flat）：成功 `{ok:true, applied:true, recordId, touchId, via, attestation, curiosityState:'fresh', lastTouchedAt: now, touchCount:n+1, touchKinds:[...,via], associationId?, associationApplied?, replayed}`；
规则拒绝 `{ok:true, applied:false, code:<TOUCH_CODES>, recordId, curiosityState, lastTouchedAt, touchCount, touchKinds, touchId?(仅 success=false 的失败 am_touch), attestation?, replayed}`；
输入/幂等错误 `{ok:false, code:'INVALID'|'STALE'|'UNAVAILABLE'|'AT_NOT_ACCEPTED', ...}`。
调用方**必须看 `applied === true`** 才算生效（与 core applyCuriosityTouch 的 applied 一致）。

### attemptId → opKey

- `buildTouchAttemptOpKey({ownerId, sessionId, attemptId})` =
  `JSON.stringify([ownerId, sessionId, 'curiosity_touch', attemptId])`（与 repository.buildOpKey 同形）。
- handle 不把 request.ownerId 当 owner（传了也无效）：service 的 ownerId 来自 descriptor.ownerId。
- 同 attemptId 同 payload → executeOperation 回放同样结果（`replayed:true`）；不同 payload → `STALE`。
  payload hash 只含 caller 的逻辑字段（recordId/via/success/sourceRef/inquiryId/evidenceId/
  associationId/questionId）；provider 推导的注入/上下文名单是 state，不计入，所以传输重试能回放。
- 新 attemptId → 新 opKey → 新的一次 touch。`am_touch.op_key` 有 UNIQUE，`am_idempotency` 同 key。

### Provider-private 工具面

fish 1.3.5 没有 provider 工具调用 dispatch（只把 `manifest.tools` 作为提案进主人审批清单）。
本层的可选 provider-private 入口（都不进 Object.keys(handle) 的 11 方法）：

- `handle.internal.curiosity_touch(args)` / `handle.internal.curiosityTouch(args)`
- `handle.internal.assocmem_touch(args)`（manifest 工具名）
- `handle.internal.tools.assocmem_touch(args)`

三者同一个函数。args 是 her 工具字段 + host 给的 `sessionId` / `context`（可带 `turnId`）。
**每次 call 都 `gate.authorize(sessionId, context)` → `isGlobalAutoPaused` → service**；
未绑定/非 owner:desk/停用/暂停/撤权/disposed/全局暂停都 `NOT_OWNER` 且不写。
`handle.internal.noteTurnContext({sessionId, context, turnId, inquiryIds, evidenceIds})` 与
`getTurnContext(...)` 用于登记/读取本轮上下文（M15-09 的 `begin_inquiry` / `record_evidence`
以后调用它；现在测试也用它）；`handle.internal.turnContext.{add,get}` 同义。

### Provider 的 shownRecordIds = injectedRecordIds 真接线

- `projectForStep(...)` 的每 session 最近 turn 在 `projectionRuntime.turnStates` 里；
  `getTurn(sessionId)` 返回 `{shownRecordIds, shownQuestionIds, callbackUsed, inquiryIds, evidenceIds}`。
- `handle.internal.curiosityTouch` 每次取 provider 的**最新 turn**的 `shownRecordIds`
  作为 `injectedRecordIds`，覆盖 caller 传入的 `injectedRecordIds`/`turnContext`（防伪造）。
  **caller 给的 turnId 不能用来指到空/旧 turn 绕过**：甚至伪造任意 turnId 仍按最新 turn 判。
  新 turn 必须经 `projectForStep`（即使无 hit 也把 turn 切新、shown 清空）后才放行 self_recall。
- `inquiryIds`/`evidenceIds` 同样来自 runtime 的 turn context，caller 的同名字段/`turnContext`
  会被覆盖，不能自己扩权。

## 规则落实（对应验收）

| 验收 | 实现 / 测试 |
|---|---|
| provider now、拒 at | `nowIso()` 只用 options.now；`at` 在入口拒 `AT_NOT_ACCEPTED`（不写）|
| success 需 sourceRef | 直接用 core `applyCuriosityTouch` → `SOURCE_REF_REQUIRED`；无时间/计数改动 |
| via 只 explore/self_recall | core → `INVALID_TOUCH_VIA` |
| explore 要 inquiry/evidence 在本轮上下文 | `inquiryIds`/`evidenceIds` 名单（handle 从 runtime 的 turn context 注入）→ core 检查 `INQUIRY_NOT_IN_CONTEXT` / `EVIDENCE_NOT_IN_CONTEXT` / `EXPLORE_REQUIRES_INQUIRY_OR_EVIDENCE` |
| injectedRecordIds＝shownRecordIds 命中 → 拒 self_recall 不改状态 | handle 取 runtime 最新 turn.shownRecordIds；core → `INJECTED_THIS_TURN`；record deepEqual before；无 am_touch 行；只因 audit 增加 |
| attestation | self_recall→self_report；explore→instrumented（core 给）|
| success=false 留审计不改时间/计数 | 插 1 条 `am_touch(success=0)`（attestation 按 via），写 `curiosity_touch_rejected` audit；record 不变；无状态变化 |
| 成功置 fresh / lastTouchedAt / touchCount+1 / touchKinds | 只 update 这几项 + updatedAt；confidence/importance/gist/herWords/evidence 等不变；test 逐字段 |
| attemptId 级 opKey；同次重放只一次 | opKey=JSON 数组；executeOperation；同 attempt 同 payload → replayed；换 payload → STALE；新 attempt 再计一次 |
| 成功 self_recall 带 associationId 只加强已有边 | 只当 applied && via self_recall && associationId：get 已有 edge → coActivationCount+1、lastActivatedAt=now、strength 按 `strengthenedAssociationStrength`（0.5→0.625，再→接近 1，≤1）；缺边不创建；explore 不加强；audit `association_edge_strengthened` |
| 50 次投影零改动 | `test/touch-service.test.mjs` 最后一条：50 次真实 `handle.internal.projectForStep` 后整行 record、touch、audit、meta 不变；之后同一 turn self_recall 被 `INJECTED_THIS_TURN` 拒；前有 `test/projection-wiring` 的 50 次 |

另外：失败规则拒绝（非 success=false）也写一条 `curiosity_touch_rejected` 审计（带 code；不含原文）；
不是 `success=false` 的拒绝不插 am_touch；输入层错误（at / 缺 attemptId / 未知 record）不写 audit。
（如果后续要更全面的失败 touch 台账，可在 service 的 rejected 分支扩展。）

## 测试清单（`test/touch-service.test.mjs`，10 项）

1. self_recall success：fresh / lastTouchedAt=now / touchCount+1 / touchKinds / self_report / touch row / audit / 其它字段不变。
2. explore：inquiryId 或 evidenceId 在本轮 context → applied + instrumented；伪造上下文 → INQUIRY_NOT_IN_CONTEXT；无 inquiry/evidence → EXPLORE_REQUIRES_INQUIRY_OR_EVIDENCE。
3. injectedRecordIds 命中 → self_recall 拒 (`INJECTED_THIS_TURN`) 不改 record；explore 不被该名单阻。
4. success=false → 失败 am_touch + audit，不改时间/计数；缺 sourceRef、非法 via、at、disputed record、anchor → 各自 code & 无改。
5. attemptId 级 opKey：精确重放仅一次计数；改 payload → STALE；新 attempt 再计；显式 opKey 也可用；ownerId 不用 caller 的。
6. associationId：只加强已有边（计数/时间/strength 上升，≤1）；explore 不加强；缺边不创建。
7. 非法输入（缺 record、缺 attemptId/owner）不写且 INVALID；构造校验。
8. provider handle：internal.curiosity_touch / assocmem_touch / tools.assocmem_touch 同函数；manifest.tools 含 assocmem_touch；attemptId→owner 的 opKey；重放；group/未绑定/disabled/paused/全局暂停/release/dispose 全 NOT_OWNER 不写。
9. provider handle：projectForStep 的 shownRecordIds → self_recall 被拒；伪造 turnId 也不能绕过；新 turn projectForStep（无 hit）后才可；`noteTurnContext` 提供 inquiry context 后 explore 允许；无 context 拒。
10. 验收：50 次真实 `handle.internal.projectForStep` 后 record/touch/audit/meta 全部不变；第 49 turn 的 shown record self_recall 被拒且 count=0。

相关旧测：`test/projection-wiring.test.mjs` 5（含 50 次投影零改动）、`test/curiosity-decay.test.mjs` 21
（M15-01 未改坏）、`test/provider-handle.test.mjs` 14（仅 manifest.tools 期望更新）、
`test/provider-recall-wiring.test.mjs` 2、`test/bug-hunt-round3.test.mjs` 5、`test/m1-exit.e2e.test.mjs` 1
全绿。

## 证据

- 本组：`node --test --test-concurrency=1 --test-isolation=none test/touch-service.test.mjs` → **10/10 pass**。
- 全套：`npm test` → **tests 384 / pass 384 / fail 0**（当时；含 indexer 组并行新增 6 条）。
  indexer 未改 provider/handle；本报告交付时 handle/provider/projection-runtime 是我本轮最后改动。
- 无 schema/migration 修改；只写已存在的 `am_record` 生命周期字段、`am_touch`、`am_audit`、
  `am_idempotency`（executeOperation），不改 `confidence` / evidence / herWords / beliefs。
- 无真实数据/网络；测试全用 in-memory SQLite。

## 未解 / 交接

1. **fish 1.3.5 无 provider 工具 dispatch**：`assocmem_touch` 只是 manifest.tools 提案 + 本层
   provider-private 入口；真实宿主仍需一段 wrapper 用 host 提供的 sessionId/context 调
   `handle.internal.tools.assocmem_touch`（或在 DSH 侧注册工具呼 handle）。M0 的工具授权待主人确认。
2. **M15-09 的 begin_inquiry / record_evidence 尚未实现**：本轮用 `noteTurnContext` 供测试/未来
   接线提供本轮 inquiryIds/evidenceIds；这两个服务落地后应把其创建/读取的 id 写入同一个
   turn context（`projectionRuntime.addTurnContext` / `handle.internal.noteTurnContext`）。
3. **retrievalStrength 曲线**：设计写“成功 touch 回升”，具体曲线待定；M15-01 也没改。本轮按
   M15-02 验收只改 curiosityState/lastTouchedAt/touchCount/touchKinds/updatedAt，**未动 retrievalStrength**。
4. **association strength 曲线**是工程设计默认：`strength += (1-strength)*0.25`（cap 1），
   设计只写“按策略提升”。可按后续策略调整 `strengthenedAssociationStrength`。
5. **非 success=false 的规则拒绝只写 audit**（不写 am_touch，因 schema `success=1 ⇒ source_ref`
   且 `via` CHECK 不允许非法 via）；若后续要“所有失败尝试都入 am_touch”，需在 schema 约束内另立约定。
6. **Indexer（M15-03）交接点**：本轮结束后 `src/provider/handle.mjs`、
   `src/provider/associative-memory-provider.mjs`、`src/provider/projection-runtime.mjs` 可交给
   m15-index-builder。接线点：
   - `createAssociativeMemoryProvider.registerConsumer` 里（`recallBridge`/`controlService`/
     `curiosityDecay`/`touchService` 的创建块）加 `indexService`（或同形服务），并传入下面的
     `createHandle({...})` deps。
   - `createHandle` deps 已包含 `writeService`、`repository`、`recallBridge`、`controlService`、
     `decayService`、`touchService`；indexer 可再加 `indexer`/`indexService`。
   - handle 的 provider-private 内部面已经有 `internal.projectForStep`、`internal.curiosityTouch`、
     `internal.noteTurnContext`、`internal.maintenance.runDecay`、`internal.control`；可照此加
     `internal.maintenance.runIndex` 之类的 catch-up 入口。
   - 本轮没有改 `src/storage/repository.mjs` / `test/isolation.test.mjs`。

---

## Round5 审查修复（最新，覆盖本报告上文旧口径）

对应 `design/bug-hunt-m1-round5.md` 的 touch 项与 lead 的 M15-02「先修」清单。

1. **turn 状态所有权（R5-F1/F2，高）**
   - `projection-runtime` 现在区分：
     - `turnStates`：唯一权威 turn，**只有成功 `projectForStep` 且带权威 projection.turnId 才写**
       （handle 的 projectForStep 强制 `turnId` 只取 `projection.turnId`；
       `payload.turnId` 单独传入被忽略 → authoritativeTurnId=null）。
     - `looseStates`：turnId-less 投影的 shown 名单（不是 named turn，**不出现在
       `__debug().projection.turns`**）；`getTurn(sessionId)` 会把 loose 的 shown 并入当前 guard，
       因此没有 turnId 的投影也不再让 self_recall 通过（fail-closed）。
     - `contextByTurn`：`addTurnContext` 现在**只**写 `sessionId→turnId→{inquiryIds,evidenceIds}`，
       绝不创建/替换 `turnStates`/`looseStates`，也不清 shown。给“别的 turnId”登记 context 只
       返回该 turn 的空 shown 视图（R5-F2 断言的 `shownRecordIds: []`），权威 shown 保持不变。
   - `handle.internal.curiosityTouch` 的 `turnId` 只取 provider 权威 view（`getTurn(sessionId)`）；
     caller 的 `turnId` 不再用于查找、只作为 echo（实际 request.turnId 也被覆盖为权威值）。
     caller 的 `injectedRecordIds / inquiryIds / evidenceIds / turnContext` 一律覆盖，不能扩充或清空。
   - 新 turn 只能由 `projectForStep` 的权威 projection.turnId 切换（新 named turn 时会清旧 loose）；
     `noteTurnContext` 不能换 turn。
   - 回归：`bug-hunt-round5` R5-F1/R5-F2 + 本组 `test/touch-service.test.mjs` 新增
     “forged turnId / noteTurnContext 另一个 turn / 新 attemptId 不可绕过” 与
     “无 turnId 投影仍 pin shownRecordIds、__debug().turns 仍 []” 两条。
2. **R5-F4 坏 FK → UNAVAILABLE/无 audit**
   - `touch-service.applyInTransaction` 现在在写 am_touch 前用 tx 的 getInquiry/getEvidence/getQuestion
     校验存在性（方法不存在的小 fake 视为不阻塞）：
     - `explore` 的 inquiryId/evidenceId 若没有对应行 → 规则拒绝 `INQUIRY_NOT_IN_CONTEXT` /
       `EVIDENCE_NOT_IN_CONTEXT`，写 `curiosity_touch_rejected` audit、record 不变、不写 am_touch，
       不再 UNAVAILABLE。
     - 其它可选 FK（如 questionId、非 explore 的 inquiryId/evidenceId）不存在时**不写该字段**，
       不把本可生效的 touch 整个丢掉（R5-F4b 的 self_recall + 坏 questionId 仍 applied=true）。
     - `success=false` + 坏 inquiryId → 仍写失败 am_touch(success=0) + audit（R5-F4c）。
3. **R5-F5 缺 record 的 INVALID 被缓存**
   - record 不存在时在 executeOperation 回调内 `throw MemoryRuleError('INVALID')`，锁内
     placeholder/idempotency 回滚；补上 record 后同一 attemptId 同 payload 可重试并 applied=true。
4. **R5-F6 association 无关边**
   - `associationId` 只在 `edge.fromRecordId === recordId || edge.toRecordId === recordId` 时
     加强；无关边 `associationApplied:false`、coActivationCount/strength/lastActivatedAt 不变、
     不写 strengthened audit、不新建边。
5. **测试**：`test/touch-service.test.mjs` 从 10 → **16 条**（新增 2 条 turn-ownership 回归 +
   3 条 R5-F4/F5/F6 回归 + 1 条 loose shown 清理回归，test 名以 R5-F4 / R5-F5 / R5-F6 开头）：
   - **伪造 turnId**：payload.turnId only（无 projection.turnId）被忽略并回合 turnId=null；
     `context.projection.turnId` 伪造；touch 的 args.turnId 忽略（均仍 `INJECTED_THIS_TURN`）。
   - **清 shown**：`noteTurnContext` 传另一个 turnId → 返回 shownRecordIds=[]，但权威 shown 不变、
     touch 仍 `INJECTED_THIS_TURN`；`__debug().projection.turns` 仍是原 turn。
   - **缺 turnId**：projectForStep 不带 turnId 仍产 text/clues 且 shownRecordIds 被 pin（loose），
     `__debug().projection.turns===[]`；两个不同 attemptId 的 self_recall 都 `INJECTED_THIS_TURN`。
   - **换 attemptId**：新 attemptId（同一 shown）仍 `INJECTED_THIS_TURN`，touchCount 0。
   - **R5-F4**：explore 的 context 里有 missing inquiry → ok:true applied:false 非 UNAVAILABLE + audit；
     bogus optional questionId 被丢弃且 touch 仍 applied（touchCount 1）；
     success=false + missing inquiry 仍写 am_touch(success=0) + audit。
   - **R5-F5**：缺 record INVALID 后 `getIdempotency` 为 null，补 record 同一 attemptId 重试 applied。
   - **R5-F6**：无关边 `associationApplied:false`、边全字段不变、无 strengthened audit；相关边仍加强。
   `test/bug-hunt-round5.test.mjs` 9/9 全绿（R5-F1/F2/F4/F4b/F4c/F5/F6 我修；R5-F3/F3b
   indexer 由 m15-index-builder 修）。`npm test` **403/403**、README 计数已更新 403。
   **未做（按 lead 指示）**：真宿主 `assocmem_touch` 执行器/hook；M15-09 再接
   `noteTurnContext` 的真实 begin_inquiry/record_evidence 调用（本轮仍是 provider-private 入口）。

### 复审回归（loose shown 清理）

- 修正 `projection-runtime.projectForStep`：成功建立任何命名 turn 时**无条件** `looseStates.delete(sessionId)`
  （旧代码 `if (previous && previous.turnId !== turnId)` 导致“无 turnId 投影 → 第一个命名新 turn”时
  loose shown 残留、错拒 self_recall）。
- 新增回归（`test/touch-service.test.mjs` 第 16 条）：无 turnId 投影 shown=`rec_loose_old` → 新命名 turn
  `turn-after-loose-1`（query 命中另一条 rec_loose_new）→ `__debug().projection.looseStates.length===0`；
  本轮真 shown 的 `rec_loose_new` self_recall 仍 `INJECTED_THIS_TURN`（后续 attempt 也不行）；
  旧 loose 的 `rec_loose_old` self_recall 可 applied（touchCount 1）。`npm test` **403/403**；
  `touch-service.test.mjs` 16 条；README 计数已更新 403。
