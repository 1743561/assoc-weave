# associative-memory 独立 bug hunt · round 5（M15-02 touch / M15-03 indexer）

日期：2026-12-27。角色：第 5 轮独立 bug hunter。范围仅本轮新代码：
`src/services/touch-service.mjs`、`projection-runtime.mjs` 的 turn context、
`handle.mjs` 的 curiosity_touch / index 接线、`associative-memory-provider.mjs` 的 touch/indexer 接线、
`src/indexer/indexer.mjs`、`repository.getRawConnection`、及 `test/touch-service.test.mjs` /
`test/indexer.test.mjs`。**没有改任何 source**；只新增 `test/bug-hunt-round5.test.mjs` 与本报告。

## 0. 计数 / 快照

- 加 repro **之前**：`npm test` → **tests 385 / pass 385 / fail 0**（基线，与报告一致）。
- 加 `test/bug-hunt-round5.test.mjs`（9 条）后：**tests 394 / pass 385 / fail 9**；
  9 条失败全是下面 R5-F1…F6 的 repro（期望的正确行为），其余全绿（含 isolation 静态检查）。
- 复现全部 `:memory:` SQLite、固定时刻、无文件写，不碰真实数据。

## 1. 发现（**无高危**；按严重度）

### R5-F1【中】`projectForStep` 不带 `turnId` 时仍真的注入，但 turnState 不落 → 本轮 shown 的 record 仍可 `self_recall`

- 位置：
  - `src/provider/projection-runtime.mjs:198-200`：`if (out.ok === true && turnId !== null) turnStates.set(...)`；
  - `src/provider/handle.mjs:480`：`curiosity_touch` 用 `projectionRuntime.getTurn(args.sessionId)` 取 `injectedRecordIds`。
- `turnId` 是 `projectForStep` 的**可选**参数（`turnId?: string|null`，`projection?.turnId` 也没有就得 null）；
  `descriptor.contextForStep` 也可能不给 projection.turnId。此路径里 projection 照常产出
  `clues` / `shownRecordIds` / 非空 `text`（宿主会注入），却因为 turnId===null 没有写入 `turnStates`，
  之后 touch 的 `injectedRecordIds` 是 `[]`。
- 复现 evidence（`R5-F1`；真 provider+handle+Repository）：
  `projectForStep({sessionId,context,query:'渡鸦'})` →
  `{ok:true, turnId:null, shownRecordIds:['rec_a'], clues:[rec_a], text.length:149}`，
  `handle.__debug().projection.turns === []`；随后
  `curiosity_touch({via:'self_recall', success:true, sourceRef:'turn-r5-no-turn-id', attemptId:'r5_no_turn_id'})`
  → **`{ok:true, applied:true, touchCount:1}`**（应 `applied:false, code:'INJECTED_THIS_TURN'`）。
- 违背：设计 v1.1 I3 / §4.2「本轮被系统注入或投影过的 recordId 不得记 self_recall」；
  该 record 真的在本轮被展示并注入（text 非空）。
- 建议：无 turnId 的 projection 也不能丢 shown（以 session 为 key 保留“最近一次 projection 的
  shown 列表/是否刚注入”，turnId 只是去重游标）；或 turnId 缺失时 fail-closed：注入后让
  `curiosity_touch` 拒 self_recall / 不允许无 turnId 的 projectForStep 注入。加回归：无 turnId
  的 `projectForStep` 后同一 record 的 self_recall 必须 `INJECTED_THIS_TURN`。

### R5-F2【中】`noteTurnContext` 换一个 turnId 会整体替换 turn 状态（shownRecordIds 被清空）→ self_recall 绕过

- 位置：`src/provider/projection-runtime.mjs:109-124` `addTurnContext`，尤其 115-119：
  `if (!entry || entry.turnId !== targetTurnId) { entry = {turnId:targetTurnId, state:createTurnState(targetTurnId), context:emptyContext()}; turnStates.set(...) }`。
  `handle.internal.noteTurnContext`（handle.mjs:508-522）可传任意 `turnId`（M15-09 begin_inquiry /
  record_evidence 即将接的就是它）。
- 复现 evidence（`R5-F2`）：先 `projectForStep(turnId:'r5-turn-1', query:'渡鸦')` →
  `shownRecordIds:['rec_a']`；再 `handle.internal.noteTurnContext({...scope, turnId:'r5-turn-2', inquiryIds:['inq_x']})`
  → 返回 `shownRecordIds: []`；随后 `curiosity_touch(..., turnId:'r5-turn-1')` →
  **`applied:true, touchCount:1`**（应 `INJECTED_THIS_TURN`）。传的 touch.turnId 还是原来的
  r5-turn-1 也没用，因为 handle 无视 call 的 turnId 只看最新 turn。
- 说明：`projectForStep` 是“切新 turn / 清 shown”的唯一合法入口（M15-02 报告自己的口径）；
  `addTurnContext` 是“登记 inquiry/evidence 上下文”，却也隐式开了新 turn 并把上一个 projection
  的 shown 丢掉。这不是仅恶意：只要 M15-09 的 turnId 与 projection.turnId 不同，同一个漏洞就会
  在正常流程里静默发生。
- 建议：`addTurnContext` 不得创建/替换 turnState。把 inquiry/evidence 上下文按 turnId 另存
  （如 `contextByTurn`）或只允许追加到“已由 projectForStep 建立”的 turn 条目；没有对应
  projection 的 turnId → 不改 `turnStates` 的 shown；只有成功的 `projectForStep` 才能切 turn /
  清 shown。回归：shown 后 `noteTurnContext` 换 turnId，再 self_recall 仍要 INJECTED_THIS_TURN。

### R5-F3【中】indexer.search 的候选窗口在可见性过滤之前 → tombstone ghost / paused 行会把可见命中挤出结果（永久）

- 位置：`src/indexer/indexer.mjs:804-808`
  `... WHERE record_index_fts MATCH ? ORDER BY bm25(...) LIMIT ?`，limit=`Math.max(limit*4, 50)`；
  之后 :810-824 才逐条 `repository.getRecord` + `visibleRecord`（state / paused / tombstone / scope）。
  fallback 只在 `hits.length === 0` 触发（:834）。
- 复现 evidence（`R5-F3`，真 indexer/Repository）：
  51 条同文 `渡鸦重复`（p00..p48, v1, v2），catchUp 后给 49 条插 `am_tombstone`（**不**catchUp，
  FTS 里是 ghost，`getStatus().pending===49`）。`search('渡鸦',{limit:5})` →
  `backend:'fts5', total:1, hits:['v1']`，**v2 消失**；`catchUp()` 后同查询 `total:2, hits:['v1','v2']`。
  `R5-F3b` 同样 49 条 `paused:true`（catchUp 永远会把 paused 留在 FTS，所以不是瞬态）→ total 1；
  `includePaused:true` 时 total 50（v1/v2 被 50 窗口挤掉）。
- 影响：没有返回 tombstoned 行本身（可见性复查有效），但**其他活记录被候选窗口挤掉**；这也是
  `handle.internal.index.search`（未来的 M15-04 候选源）的假阴性。记录删了/暂停后仍能“让别的
  命中消失”，且 paused 情形 catchUp 不会自愈。违背报告“tombstoned row never returned even
  while index stale”所隐含的查询正确性，也直接回应 lead 的“FTS 残留 ghost”问题。
- 建议：把可见性过滤下推 SQL（JOIN am_record 做 state/paused/scope，NOT EXISTS am_tombstone），
  过滤后再 LIMIT；或循环取下一批补足 limit 个可见 hit，不要 `LIMIT` 后过滤；同时考虑把 paused
  从 FTS desired 中移除（或至少 SQL 先过滤）。回归：49 ghost/paused + 2 活，limit 5 必须返回 2。

### R5-F4【低-中】touch 不校验 inquiryId / evidenceId / questionId 行存在：DB FK 异常 → `{ok:false,code:'UNAVAILABLE'}`，且**审计全丢**

- 位置：`src/services/touch-service.mjs:273-290` `touchRow` 原样把 `inquiryId/evidenceId/questionId`
  写入 am_touch（schema 有 FK）；`touch-service.mjs` 全文没有调用 store 的
  `getInquiry/getEvidence`，尽管文件头 :37-40 明确把 `getInquiry/getEvidence (FK rows must exist ...)`
  列进 store port。`applyInTransaction` 先 updateRecord 再 insertTouch/audit（:352-377），
  FK 异常直接把整个 executeOperation 事务回滚、被 :469-475 捕获成 `UNAVAILABLE`；`recordFailure`
  不写 audit（`applyInTransaction` 的 rejected 分支没到）。
- 复现 evidence：
  - `R5-F4` explore：context 里 `inquiryIds:['inq_missing']`、`inquiryId:'inq_missing'` → core 认为在
    context 通过 → `{ok:false, code:'UNAVAILABLE', detail:'FOREIGN KEY constraint failed'}`；
    **audit +0、touch +0**，record 未变。应是一个带 `curiosity_touch_rejected` audit 的规则拒绝
    （如 INQUIRY_NOT_IN_CONTEXT）。
  - `R5-F4b` 成功 self_recall 带一个坏的可选 `questionId:'q_missing'` → 同样 UNAVAILABLE；
    一个本可生效的 touch 整个丢失。
  - `R5-F4c` `success:false, via:'self_recall', inquiryId:'inq_missing'`（context 有）→ UNAVAILABLE，
    **应写的 am_touch(success=0) + audit 均无**（“success=false 也留审计”失败）。
- 建议：在 apply 前用 store 的 `getInquiry/getEvidence/getQuestion` 校验这些 id；不存在就按规则
  拒绝（带 audit，且不写 am_touch），或至少把 FK 错误转成带 audit 的业务拒绝码，不要抛成
  UNAVAILABLE。回归上三条，尤其是 success=false 仍应有失败 touch+audit。

### R5-F5【低】缺 record 的 `{ok:false, code:'INVALID'}` 被 executeOperation 落库缓存 → 补上 record 后同 attemptId 永远 replay INVALID

- 位置：`src/services/touch-service.mjs:293-297` 在 executeOperation 回**正常返回值**
  `{ok:false, code:'INVALID', applied:false, recordId}`（不是 throw）；:452-461 的
  `store.executeOperation(...)` 会把它当成功结果写进 `am_idempotency.result_json`。
- 复现 evidence（`R5-F5`）：空库调 `curiosity_touch(attemptId:'r5_missing_retry', recordId:'rec_later')`
  → `ok:false, code:'INVALID'`；随后 `insertRecord('rec_later')`，**同一 attemptId 同一 payload**
  重试 → `{ok:false, code:'INVALID', replayed:true}`，`am_idempotency` 里存着该 result，
  touchCount 0。即一次性的缺记录错误占死了这个 attemptId（和 round4 F2 的“瞬时失败缓存成
  永久回执”同类；`ok:false` 的输入错误不应作为最终 receipt 留存）。
- 建议：executeOperation 回调里对缺 record / 瞬时失败 `throw new MemoryRuleError('INVALID'...)`
  （回滚 placeholder，同 key 可重试）；或 executeOperation 不把 `ok:false` 结果落 result_json
  （只在成功/终态业务拒绝时存）。回归：补 record 后同 attempt 可 apply。

### R5-F6【低】`associationId` 只查存在，不查该 AssociationEdge 是否含被 touch 的 record（可加强无关边）

- 位置：`src/services/touch-service.mjs:381-412`：`const edge = tx.getAssociationEdge(associationId); if (edge) { ...coActivationCount+1, strength↑... }`；
  没有比较 `edge.fromRecordId / toRecordId` 与 `recordId`。
- 复现 evidence（`R5-F6`）：A 被 self_recall touch；edge_unrelated 只连 B↔C → 返回
  `applied:true, associationApplied:true`，`coActivationCount 0→1`、`strength 0.5→0.625`。
- 说明：设计字面只写“已存在的 AssociationEdge”，但没有成员校验时任意 record 的 touch 都能
  修改任何一条边（一条已经孤立/误配的 associationId 也会静默污染）。建议：仅当
  `edge.fromRecordId === recordId || edge.toRecordId === recordId` 才加强，否则
  `associationApplied:false`（不建边、不改边、不写 strengthened audit）。

## 2. 已核，不属于新 bug（对 lead 清单的答复）

- **`at`**：顶层 `hasOwn(request,'at')` 直接回 `{ok:false,code:'AT_NOT_ACCEPTED'}`，在任何写入前；
  `touchForCore` 只拷 `sourceRef/inquiryId/evidenceId/questionId`，`touch.at` 永远由 service 的
  `now` 生成（`touchRow.at=now`、core `lastTouchedAt=nowIso`）。经 `extra`/`turnContext`/
  `context.projection.at` 之类的 nested 字段不会进入 touch/record（无人读取）→ 无绕过。
- **success / sourceRef / via**：core 按 success===true → via → sourceRef → opKey 的顺序拒；
  非 true / 缺 sourceRef / 非法 via 都不改 record；失败审计 `curiosity_touch_rejected` 有写
  （除 R5-F4 的 FK 路）；success=false 真写 am_touch(success=0)，attestation 按 via；record
  非 active/provisional、anchor、terminal 均拒且不改；dormant 可被成功 touch 拉回 fresh（已测）。
- **attemptId / opKey**：ownerId(descriptor)+sessionId+method+attemptId 的 JSON 数组；同 key
  同 payload replay 不二次写；同 key 异 payload → STALE（无写）；caller 的 ownerId 被忽略；
  UUID 新 attempt 再计一次。没有发现 opKey 碰撞或跨 owner account 的 **写入** 绕过（显式 opKey
  可 replay 既有 receipt 但无状态变化、无新增权限）。
- **50 次注入**：`test/touch-service.test.mjs` 最后一条是真 `handle.internal.projectForStep`×50
  （每次都 `clues.length>=1` 且 shown 含该 record），结束后整个 records/touch/audit/meta
  deepEqual，再 self_recall 被 `INJECTED_THIS_TURN`——**不是空转**（`projectForStep` 里我也
  看到 text 非空/真 recall）。`touch-service.test.mjs` 与 `indexer.test.mjs` 都用真 Repository。
- **`assocmem_touch` / manifest / gate**：manifest.tools=['assocmem_touch']，handle.internal
  的 curiosity_touch/curiosityTouch/assocmem_touch/tools.assocmem_touch 同一 gated 函数
  （`Object.keys(handle)` 仍 11 + transfer）；group/unknown session/未绑定/disabled/paused/
  release/dispose/全局暂停全部 NOT_OWNER 且不写（test 覆盖）；无 owner:desk 的合法 session
  不能调。没有发现“manifest 有而 dispatch 无”或反过来的新问题（fish 1.3.5 本身无 provider
  tool dispatch 是已报告的范围缺口）。
- **indexer**：catchUp 是**全量 diff**（不信任 watermark），watermark/revision 只观测；失败时
  FTS/水位同一事务回滚，canonical 不动，index_retry 累加（trigger 注入已测），每 pass 同时
  catch 重复/孤儿 FTS；删除/遗忘/tombstone 后 search 复查 canonical → 不会返回已删 record
  （R5-F3 是**挤掉别的**可见记录，不是返回 ghost 本身）；重建从 canonical 可重复，16 am_* 未变。
  `sqlite-vec`：只有 `SELECT vec_version()` 探测，不 import/loadExtension/联网、无依赖；不可用
  时 `available:false, used:false` 走 FTS5+keyword；`schema.test` 17（16 am_*+schema_migrations）
  在独立新库上跑，indexer.test 另确认 am_* 仍 16，**不掩盖表数**（FTS 表及其 5 个 shadow 表在
  使用 indexer 后才是 6 张额外的非 am_ 表）。
- **getRawConnection**：只在 `createIndexer`（repository.getRawConnection）自动接线处和
  Repository 自身；handle/provider/`__debug` 都拿不到 raw db 或 repository；未发现外露给
  不应有的地方。`handle.internal.index.search` 走 gate+global pause；`includePaused:true` 是
  文档化的显式 option；DoNotMention / expiry / mode 仍是已声明的 M15-04 边界（未被 recall 使用，
  当前无生产 consumer），非本轮 leak。
- **索引只读**：50 次 search/keyword fallback 前后 am_meta、records deepEqual（test + 读代码：
  search 只 SELECT/prepare）。写后自动 catchUp 只发生在 handle.write 成功且非 replay；索引异常
  被 best-effort catch（recordFailure 的计费写失败也 catch）——设计如此。
- **吞错**：`createAssociativeMemoryProvider` 里 `createIndexer` 的 catch→indexer=null（构造失败静默
  退化为无索引，只能从 `__debug().indexerConfigured` 看出）是低可见性的设计取舍，未单独算
  finding；其余 `recordFailure` 内层 catch 仅在 DB 不可用时发生。

## 3. 测试质量备注

- `indexer.test.mjs` 7 条 / `touch-service.test.mjs` 10 条基本都用真 Repository（indexer 用
  临时文件 + 重开/trigger 注入），50 次 projection/recall 的只读断言真的能命中，不是空转。
- 但新测没有覆盖：turnId 为 null 的 projectForStep（R5-F1）、noteTurnContext 的 turnId 变化
  （R5-F2）、大量 ghost/paused 与候选窗口（R5-F3）、FK 坏 id / success=false 坏 FK（R5-F4）、
  缺 record 的同 attempt 重试（R5-F5）、不相关 associationId（R5-F6）。上述 9 条 repro 即补洞。

## 4. 建议修复顺序

1. R5-F1 / R5-F2（同一块 turnState 所有权：只有 projectForStep 成功才切 turn；无 turnId 也不丢 shown）。
2. R5-F3（indexer 可见性过滤下推 SQL 或按可见结果补足 limit）。
3. R5-F4（FK id 校验 + 失败审计）、R5-F5（ok:false 不缓存 / throw 回滚）。
4. R5-F6（association 成员校验）。
