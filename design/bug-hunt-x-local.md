# X-01 / X-07 / M0-05 独立 bug hunt（本地）

> 2026-12-27 · 独立 bug 猎人（x-local-bughunter）· 只新增
> `test/bug-hunt-x-local.test.mjs` 与本报告；**未改 source / 旧测试**。
> 范围：X-01 anchor pin/unpin + safety notice；X-07 metrics collector/埋点；M0-05 release gate 小修。
> 旧 bug 不重复。

## 结果一览

- 开工前全量：`npm test` → **698 tests / 698 pass / 0 fail**（exit 0，11.35s）。
- 新增 `test/bug-hunt-x-local.test.mjs` **9 tests → 9 fail**（均为 pre-fix repro：断言“应当正确”的行为）。
- 加新测后全量：**707 tests / 698 pass / 9 fail / 0 skipped**（exit 1）。
  复跑：`node --test --test-concurrency=1 --test-isolation=none test/bug-hunt-x-local.test.mjs`

| ID | 严重度 | 域 | 一句话 |
|---|---|---|---|
| BH-XLOCAL-01/02 | **中** | M0-05 | `releaseSession`/`dispose` 之后，已发出的异步 `projectForStep` 仍然 `ok:true` 返回 clues/text，并把 projection turn 状态写回（sessions 0→1） |
| BH-XLOCAL-03/04 | **中** | M0-05 | 同一窗口：async recallPort 的 `recall` 在 release 后返回 hits；`read` 在 dispose 后返回正文 |
| BH-XLOCAL-05 | 低 | X-01 | revoke 后用旧 ack opKey 重放，顶层 `status:'acknowledged'`，而 `notice.status:'revoked'`（record 已 forgotten） |
| BH-XLOCAL-06 | 低 | X-01 | revoked/acknowledged 的 notice `message` 仍写「请主人确认…可撤销」，与 status/canRevoke 矛盾 |
| BH-XLOCAL-07 | 低 | X-07 | 合法写用的 opKey 含中文/空格时，整条 `write_gate_attempt` 被 validator 拒：分母漏 1、`counters.invalid++` |
| BH-XLOCAL-08 | 低 | X-07 | sensitive anchor 被卡在 pending card（未写 record）却发 `write_gate_attempt anchor outcome:'passed'` |
| BH-XLOCAL-09 | 低 | X-07 | ring 逐出后 `snapshot.counts` 是生命周期累计（3）而 `summary.eventCounts`/分母是窗口（2），同一 snapshot 无法对账 |
| BH-XLOCAL-10（无测） | **中** | X-01 | safety「立即告知主人」仍只是写结果返回值 + am_meta + audit；没有 push / 设置页 / UI / 其他 owner 可见入口，owner 不主动 list 就看不到 |
| BH-XLOCAL-11（无测） | 低 | X-07 | 只要当前有任一 owner:desk binding，`handle.internal.metrics()` **不带任何 session/context** 也 `ok:true`（继承 maintenanceAuthorized 的 no-arg 回退） |

非 owner 绕过复核：未发现。`handle.update` pin/unpin、`internal.anchor.{pin,unpin,ack,revoke,list}` 都过
`authorize(args)` → `gate.authorize`；伪 context / 未绑定 session / 非 owner:desk context 都拒；
control 层 `opts.authorize` 是同一 gate。pin 只改 `pinned/updatedAt`，0 touch，`decay/touch/recall`
不消费 `pinned`（设计只说 pinned 不影响 touch，所以无异常）；pin 与审计 close→reopen 后仍在。
`handle.manifest` 是 `provider.manifest` 同一冻结对象；fish `compatibleProvider(service)` 只读
`service.manifest`（不读 handle.manifest），没有被误判。普通（非在途）release/dispose 后
recall/read/projectForStep/control/settings/maintenance/index/metrics 等实测全部 NOT_OWNER。

## 1. 主要发现（中）：release/dispose 只挡“入口”，不挡在途异步继续

**位置**：`src/provider/handle.mjs`
- `projectForStep` 569-642：591 `gate.authorize(...)` 只做一次；627 之后 `projectionRuntime.projectForStep` 是
  `async`（`src/provider/projection-runtime.mjs:237`），`await recallPort.recall(...)` 之后的 319-333 行直接
  `turnStates.set(sessionId, …)`；handle 的 `.then` 再 `noteProjectedTurn`。
- `recall` 386-430、`read` 433-467：`authorize(args)` 在调用 port 之前；`Promise.resolve(out).then(...)`
  **不再复验 gate / disposed**。

**证据（BH-XLOCAL-01）**：真 `createAssociativeMemoryProvider` + in-memory Repository，seed 一条记录。
先 `await handle.internal.projectForStep({...scope,query:'渡鸦',mode:'companion',projection:{turnId:'bh-warm',…}})`
（warm 让 lazy recall port 已加载，下一次 recall 同步完成、只剩 projection 自己的 await）。
再发 `const p = handle.internal.projectForStep(…turnId:'bh-late'…)`，紧接着 `handle.releaseSession(SESSION)`
（返回 `{released:true}`），再 `await p`：

```
out.ok === true, out.clues.length === 2, out.shownRecordIds.length === 1, out.text.length === 454
handle.__debug().projection.sessions === 1   // release 后原本 0
```

**证据（BH-XLOCAL-02）**：同上但紧接着 `handle.dispose()`：`__debug().disposed === true` 且
`gate.bound.length === 0`，但 await 来的 out 仍 `ok:true`、clues 2、text 454 字，且
`projection.sessions === 1`（dispose 的 `projectionRuntime.clear()` 被写回覆盖）。

**证据（BH-XLOCAL-03/04，async recallPort）**：
- `handle.recall({...scope,query:'q'})` → `handle.releaseSession(SESSION)` → 才 resolve port 的 promise：
  结果 `ok:true, hits:[secret-rec]`。
- `handle.read({...scope,id:'bh-record-1'})` → `handle.dispose()` → 才 resolve：返回 `{body:'需要藏起来的正文'}`。
（provider 明确支持 async recallPort；`test/provider-handle.test.mjs` 已有 async port 正例。）

**建议**：授权要跟生命周期绑定，而不是只在 await 前。给 handle 一个 release epoch / binding token（或
每次 `releaseSession`/`dispose` 递增 `state.epoch`），在 `projectForStep`/`recall`/`read` 的每个 await
之后、**在写 `turnStates`/`noteProjectedTurn`/返回 data 之前**复验 `state.disposed` + 同一个
`gate.authorize(args)`（或 epoch 未变）；`releaseSession` 已 reset 的 turn 状态不能被异步续体写回。
projection-runtime 的 `turnStates.set` 也要带这个校验（或在 handle 层把 post-await 的 out 降为
NOT_OWNER 且丢弃 state）。

## 2. X-01 safety notice：仍是「只存状态」+ 写结果返回，不是主动通知

**位置**：`src/services/write-service.mjs:1655-1679`（am_meta `anchor_safety_notice.v1:<id>` + audit
`anchor_safety_notified`）、`:630-646`（仅 `hydrateAnchorResult` 把 `safetyNotice` 塞回返回）、
`src/services/control-service.mjs:730-860`（owner 主动 list/ack/revoke）、
`src/services/anchor-safety-notice.mjs:71-91`（view）。
全仓 grep `safetyNotice` 只在 handle/control/write/anchor-safety-notice 出现；
`settings-service.mjs` 只有 3 个 delegates（1230-1233），`getViewModel`/settings-view/`src/ui/settings-page.mjs`
都不消费，也没有任何通知/推送/队列。

**判断**：X-01 的「safety 可先 provisional 并立即告知主人、给撤销」在本仓库只实现了 owner 写调用方
（实际是 her/handle 的调用方）能看到 result.safetyNotice + 主动 `control.listSafetyNotices`；
audit/meta 不算告知。测试 `x01-anchor-closure.test.mjs:169` 也只是断言 `created.safetyNotice` 返回值。
**建议**：至少把一个 owner 可见 surface 接上（settings view 的 pending safety notices / 未读计数 +
UI 入口），或明确把「立即告知」的验收降级为「同步返回 + owner 可查」；否则 owner 不主动查就永远不知道。

## 3. X-01 撤销后的状态一致性（低）

**BH-XLOCAL-05**：safety anchor → ack（opKey `bh-ack-replay`）→ revoke → 再用**同一个旧 ack opKey** 调
`acknowledgeSafetyNotice`。`runControlOperation` 直接回放旧 receipt：
`ok:true, replayed:true, status:'acknowledged'`，但 `notice.status:'revoked'`、`record.state:'forgotten'`。
新 opKey 的 ack 确实 INVALID（旧测试覆盖的只是这条）。顶层 `status` 给调用方/UI 的是错的。
**建议**：replay 后 hydrate 时以当前 record/meta 推导 status，或 revoked 后 ack（含旧 key）一律拒。

**BH-XLOCAL-06**：revoke 后 `listSafetyNotices` 的 notice（status revoked、canRevoke false、gist 已抹）
`message` 仍是 `安全相关记忆已暂存：。请主人确认；如不希望记住，可撤销。`；acknowledged 的
`message` 也仍写「请主人确认」。`anchorSafetyNoticeView` 不按 status 选 message。
**建议**：message 按 status 分支（pending/acknowledged/revoked），revoked 不再出现确认/撤销指引。

## 4. X-07 埋点/计数（低）

**BH-XLOCAL-07（分母漏样本）**：`handle.write({action:'appraise_and_commit', request:{opKey:'中文 opKey 带空格',
…}})` 是成功写（写服务只要求非空字符串）。`noteWriteTelemetry` 把它发成 `write_gate_attempt`
带该 opKey；`validateMetricEvent` 的 ASCII id slug 拒绝它 → 整条事件丢，`counters.invalid=1`、
`summary.writeGate.denominator=0`（应为 1）、`counts.write_gate_attempt` 无。同理 `turnId` 超 200 或
非 ASCII 会丢 `mode_route`/`recall_candidate`/`dnm_filtered` 等（`handle.recall` 的 request.turnId 可直接由
caller 给）。**建议**：producer 侧把 opKey 哈希成 `hash` 或省略不合规的可选 id（保留 outcome 样本），
别因为一个 id 字段丢掉整个门样本；或在写层明确限制 opKey/turnId 形状并一致校验。

**BH-XLOCAL-08（误标 passed）**：safety anchor gist 命中敏感类（实测「对花生严重过敏，吃到会休克」）→
`write` 返回 `{ok:true,pending:true}`、无 record；`noteWriteTelemetry` 的 anchor 分支只看
`out.ok===true` → 发 `{metric:'write_gate_attempt', entry:'anchor', outcome:'passed'}`。curiosity 分支
会标 `pending_sensitive` 且不被误当 passed；anchor 没有。**建议**：anchor 分支同样识别 `out.pending`
（pending_sensitive / 至少不要 passed）。

**BH-XLOCAL-09（counters 不归窗口）**：`createTelemetryCollector({maxEvents:2})` 连发 3 条
write_gate_attempt → snapshot：`counts.write_gate_attempt=3`，`summary.eventCounts.write_gate_attempt=2`，
`summary.writeGate.denominator=2`，`counters.evicted=1`。字典 §1 聚合约定写「所有计数…仅当前窗口」；
同一 snapshot 两个计数对不上，且没有 lifetime/window 标注。**建议**：ring 逐出时同步减 counts（或把
counts 标成 lifetime 并另给 window counts），别让 `counts` 与 `summary` 混读。

**BH-XLOCAL-11（no-arg metrics 读门）**：owner 有任一 bound 会话时，
`handle.internal.metrics()` / `metricsSnapshot()` / `metrics({context:{}})` 都是 `ok:true`（无任何 sessionId）。
`maintenanceAuthorized(1191-1213)` 的“不传 sessionId 就找任一 bound 授权会话”回退被新读入口继承；
release 全部后才会 NOT_OWNER。与既有 maintenance 读同源，不是新加的独有口子，但和「owner:desk only /
Session Gate checked」的字面印象有落差。**建议**：metricsSnapshot 要求显式 sessionId（或由 host 传入
已授权 token），不要沿用 background fallback。

## 5. 已复核、未发现问题的点

- 非 owner/伪 context/未绑定 session：pin/unpin（`handle.update` 与 `internal.anchor.*`）、
  list/ack/revoke 都 NOT_OWNER，不写审计、不改记录；状态仍 provisional。`control.pinRecord` 也拒。
- pin/unpin 幂等：同 opKey 重放 `replayed:true` 不重复审计；不同 opKey 重复 pin `changed:false` 不写审计；
  只改 `pinned/updatedAt`，0 touch；pin→unpin→pin、close→reopen 持久（已有 + 复核）。
- `pinned` 无 decay/touch/recall 消费方（设计只明确“不影响 touch；anchor 不进 14/28”）。
- telemetry 事件隐私：`herWords/gist/quote/...` 仍被拒（旧测）；本次没找到可让正文经允许字段泄漏的
  枚举/哈希/id/at 入口。ring 有界（events≤maxEvents），`counts` 键有限，未发现无界内存增长。
- `handle.manifest`：与 `provider.manifest` 同引用且冻结；`compatibleProvider` 只看 `service.manifest`；
  handle 方法检查只按 HANDLE_METHODS，不受新增 manifest 键影响。
- 非在途的 release 后，recall/read/projectForStep/settings/control/maintenance/index/metrics/
  cleanup/consolidate 实测全部 NOT_OWNER（含 no-arg 读等）；dispose 后抽查的
  recall/read/projectForStep/settings/control/metrics 也全拒。`transfer.status` 无 journal 时
  ok:true 只回 `{phase:null,frozen:false,journal:null}`，无数据。
- 新测试自身不是自比/空转：全部走真 `createAssociativeMemoryProvider` + 真 in-memory `Repository` +
  真实 handle 路径；没有手搓 service 或常量断言。但 `x01-anchor-closure` 的「safety 立即告知」只断言
  写返回值，不是 owner-visible 通知（见 §2）。

## 6. 给 lead 的优先顺序

1. **M0-05 in-flight race（01-04）**：这是唯一能绕开 release/dispose 的 `ok:true` 数据返回 + 状态回写，
   建议本轮修。修法见 §1。
2. **safety notice 的「立即告知」**（§2）：要么补 owner surface，要么把验收口径降级，别把写返回值当通知。
3. X-01 stale ack/status/message（05-06）、X-07 分母/误标/counters（07-09）、metrics no-arg（11）：
   低危口径/一致性问题，可排下一轮。

