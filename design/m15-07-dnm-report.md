# M15-07 — DoNotMention 全路径硬过滤 报告

日期：2026-12-27。项目：`associative-memory`。

## 0. 结论

- **完成**：read / recall（含 files、gaps、questions）/ Context Projection（hits、questions、callbacks）/
  association 候选与 turn-state / index search / owner export 都走**同一个** DoNotMention 语义；
  scope、source、expiresAt、revoked、未过期 active 全部覆盖。
- **只过滤，不删除**：DNM 生效期间 `am_record` 行与原字段保持不变；撤销或到期后恢复可见；
  control 面（owner 管理入口）仍能看到记录与 DNM 条目，便于撤销。
- **新增测试**：`test/dnm-fullpath.test.mjs` 11 条（真 Repository、真 provider/handle、真 recall /
  projection / association / indexer / cleanup export）。**本报告落笔时 `npm test` 全量 496/496 绿**。
  首轮新增 8 条 + review 回归 3 条；并行 M15-06（encounter）等新测试同时为绿。
- 50 次 recall/projection 只读（无 record/touch/audit/meta 写入）、M15-04/05 既有测试全部保持绿。

## 1. 共享 DNM 语义（单一实现）

新增 `src/services/dnm.mjs`，把原先散在 recall-service、association-service、indexer 的
DoNotMention 判定收拢成一份：

| 导出 | 作用 |
|---|---|
| `scopeApplies(scope, sessionId, channelId)` | 作用域匹配：`*`/`all`/`global`；`owner:desk` 或 `channel:owner:desk`；`session:<id>` 或裸 `<id>`；裸 `session` 覆盖任意已绑定 session；大小写不敏感；不匹配的 scope **不**过滤 |
| `activeDoNotMentions(rows, nowMs)` | 仅 active / 未 revoked / 未过期（`expiresAt <= now` 视为过期）；无 state 视为 active；不可解析的 expiresAt **保持 active（fail closed）**；`nowMs === null` 不会关掉过滤 |
| `parseDoNotMentionTarget(raw)` | 同时接受 Repository 已解析对象与 SQLite 原始 JSON 字符串；`{kind:'record',ref}` / `{kind:'term',ref}` |
| `makeDoNotMentionMatcher(entries, {sessionId,channelId})` | 返回纯 matcher：`blocksRecord`（id 或 gist/herWords 含归一化 term）、`blocksQuestion`（text/herWords/gap.missing）、`blocksText`、`blocksRecordId` |
| `loadDoNotMentionMatcher(store, {nowMs,sessionId,channelId})` | 只读 `store.findDoNotMentions({})` 后套 active + scope；同步 Promise 直接抛错 → 调用方 fail closed |
| `passesHardFilters(record, {channelId,nowMs,dnm})` | state∈{active,provisional}、paused!=true、record scope、validFrom/validTo/expiresAt、DNM；不可读时间 fail closed（原 recall 硬过滤原样抽出） |

`recall-service.mjs` 仍 re-export `scopeApplies` / `activeDoNotMentions` / `makeDoNotMentionMatcher`
（旧 import 不断）。`source` 只作审计元数据：owner / her / safety 的 active 条目**一律**过滤。

## 2. 各条读路径的落点

| 路径 | 本次落点 | 证据（dnm-fullpath 测试） |
|---|---|---|
| recall hits / files | recall 每次读 `findDoNotMentions` → active+scope matcher → `passesHardFilters`（indexer 候选与 canonical scan 都二次过滤） | add→仅 bee；revoke→两者恢复；expiry 边界 |
| recall gaps | `dnm.blocksQuestion(question)` 时 gaps 不产出（原 R3-F1 保持） | add→`gaps=[]`；revoke→恢复 |
| recall questions | 候选 OpenQuestion 逐个 `blocksQuestion`；term 覆盖 text/herWords/gap.missing | add→`questions=[]`；revoke 恢复 |
| read by id | 同 `passesHardFilters`（含 DNM）；tombstone 之后照旧 | add→null；revoke→非空 |
| Context Projection | `createProjection({dnm})` / `project({dnm})` 对 hits、questions、callbacks 都过滤。生产 `projection-runtime` 每次从 Repository 造 matcher + 全量 `recordFilter`（含 tombstone），不再假设 recallPort 一定已过滤 | 纯 projector：hits/questions/callback 皆被过滤；跨 session 不挡；revoked/expired 不挡；无 dnm 无 recordFilter 的 raw callback 仍 fail-closed |
| Context Projection 生产入口 | `createProjectionRuntime({store, now})` 由 handle 传入（`repository`、`now`）；DNM/time 不可读 → `UNAVAILABLE` 空结果 | handle `projectForStep` add→text 无「渡鸦」/无题目；callback 被过滤 |
| callback（Projection callbacks） | 现在由 dnm + 生产 recordFilter 才可进入（之前生产入口无 recordFilter，callback 永远不投）；仍受 mode 配额（task=0，其余≤1）、dedupe、state/paused/scope/有效期限制 | before callback=1；add→0；revoke→1；task 仍 0 |
| association 候选 | `eligibleRecords` 用共享 matcher（原 M15-05-1 修复保持）。**新增**：已存在 turn-state 的候选/notes 在读取时也动态检查当前 DNM：associate 同 opKey replay 过滤、`getTurnState`/`beginTurn` 的 state view 过滤候选与 notes、`getCandidate`/`consumeCandidate`/`markCandidate`/`recordUnderstanding` 对隐藏候选视作不存在 | 同 turn 建候选 → add DNM(record/term) → replay/assocState 无候选、无 note；revoke → 状态恢复；hidden 候选 record_understanding ⇒ `CANDIDATE_NOT_FOUND` |
| index/search | 共享 matcher（JSON target 解析 / scope / expiry / revoked 一致）；recall 用 indexer 候选后仍会重新过全部硬过滤 | add→无 raven hit；revoke→恢复；source/session scope 生效 |
| owner export | `createCleanupService(...).exportData`（并行 M2-03 实现）调用共享 `loadDoNotMentionMatcher` + `blocksRecord`；`omittedDoNotMention` 计数；读 DNM 抛错 fail-closed；默认脱敏与 `redact:false` 都不漏；按 session scope 过滤 | 导出无 raven、bee 仍在、omittedDoNotMention≥1；revoke 恢复；other-session scope 不影响本 session |
| control list / listDoNotMentions | **不**过滤（owner 管理面）：设计只把 read/recall/Context Projection 列为“不提”面；`control.list` 是 owner 授权管理，必须能看到被禁提的记录与 DNM 条目才能撤销。DNM 的 add/revoke 走 M1-06 `handle.internal.control`，本轮测试全程用真入口添加/撤销 | add 后 `control.list` 仍含 raven；`listDoNotMentions` 有 1 条 activeNow |

### 2.1 补充说明：到期、撤销、scope、source

- **add→隐藏**：`handle.internal.control.addDoNotMention`（owner opKey）写入后，下一次读路径即过滤。
- **revoke→恢复**：`revokeDoNotMention` → state=revoked；所有读路径按同一 active 判定恢复；记录从未被改/删。
- **expiry**：`expiresAt` 到 `now`（含等号）失效；测试覆盖 04:59:59.999 仍隐藏 → 05:00:00 恢复。
  过期是读时判定，不写 state。
- **scope**：`session:<本会话>` 挡本会话不挡另一会话；`session:<别会话>` 反向；`channel:owner:desk` 挡；
  `channel:group:g1` 不挡 owner:desk；`*`/`all`/`global` 挡。
- **source**：owner / her / safety 三种 active 条目都挡（用 record target 逐个验证）。
- **fail closed**：DNM 行/时间不可读 → recall `UNAVAILABLE` 空、projection `UNAVAILABLE` 空、
  association `UNAVAILABLE`/null、index search 空、export `ok:false` 空；不会因为读失败而关掉过滤。
  不可解析的 expiresAt 保持过滤（测试中直接插入坏 expiresAt 验证）。

## 3. 改动的文件

- **新增** `src/services/dnm.mjs`：共享 DNM 核心 + hard-filter helper。
- `src/services/recall-service.mjs`：删本地重复 DNM/time-haystack 实现，import/re-export 共享；
  用 `loadDoNotMentionMatcher` 读 store（同步 Promise/非数组行为更稳）。
- `src/services/projection.mjs`：新增 `dnm` option/单次参数；hits/questions/callbacks 都过 DNM；
  callback 可在 dnm 或 recordFilter 存在时进入（仍 basic+配额）。
- `src/provider/projection-runtime.mjs`：新增 `store`/`now` option；每次 `projectForStep` 从 Repository
  构造 active+scope matcher + 完整 recordFilter（state/paused/scope/time/DNM/tombstone）；读失败空 UNAVAILABLE。
- `src/provider/handle.mjs`：createProjectionRuntime 传 `store: repository` 与 `now`；deps 增 `now`。
- `src/provider/associative-memory-provider.mjs`：createHandle 传 `opts.now`（已有并行 encounter 改动保留）。
- `src/services/association-service.mjs`：import 共享 DNM；新增 `dnmForContext` / `candidateBlocked` /
  `stateView(state,dnm)` 动态过滤（replay、state、notes、markCandidate、recordUnderstanding、getCandidate、consumeCandidate、beginTurn）。
- `src/indexer/indexer.mjs`：`loadDoNotMentionMatcher` 改为共享 matcher（删除本地 scope/JSON 解析重复实现）。
- **新增** `test/dnm-fullpath.test.mjs`：11 条验收（见下）。
- `README.md`：新增 M15-07 小节与计数。
- `design/m15-07-dnm-report.md`（本文）。

未改：repository schema/entity 写逻辑、control-service、cleanup-service（是并行 M2-03 builder 的 DNM 接线，
我只加验收测试）、M15-06 encounter-service。

## 4. 新增测试（test/dnm-fullpath.test.mjs，11 条）

1. `add via M1 control hides read/recall/projection/callback/association/index; revoke restores; data is never deleted`
   —— 真 Repository（`:memory:` 临时 SQLite）+ 真 provider/handle + 真 indexer 重建；add→所有路径隐藏→revoke 恢复；
   `gaps/questions` 也在范围；record 数目/行保持不变；owner control list 仍可见。
2. `DNM expiry restores visibility at the boundary; an invalid expiry fails closed (still filters)`
   —— 04:59:59.999 隐藏、05:00:00 恢复；expiresAt 为坏值仍保持过滤（fail closed）；过期不改 DNM state。
3. `scope is honoured per session/channel (no over-filter, no leak) and all sources filter`
   —— session/channel/global scope 矩阵、另一 session 不被误挡、channel:group:g1 不挡 owner:desk；
   owner/her/safety 三种 source 的 record-target 都挡；index 也一致。
4. `Context Projection itself filters DNM for hits, questions and callbacks (pure projector)`
   —— createProjection({dnm}) hits/questions/callback 三路；raw hit 不过 recall 仍被过滤；
   task 配额仍为 0；跨 session 不挡；revoked/expired 不挡；无 dnm 无 recordFilter 的 raw callback 仍 fail closed。
5. `association candidates are DNM-filtered on replay/state and hidden candidates cannot become notes`
   —— 同 turn 已有候选 → add record-target DNM → 同 opKey replay/associationState 都无候选、无 notes、
   record_understanding 返回 CANDIDATE_NOT_FOUND；revoke 后 state/replay 恢复；term DNM 也隐藏 edge why。
6. `direct recall service re-checks scope/expiry/revoked (no provider-only filtering)`
   —— createRecallService 直连也挡（含 gaps）；另一 session 不挡；坏时钟 → UNAVAILABLE 空结果。
7. `owner export is a DNM hard-filtered read path too (redacted and full, per session scope)`
   —— createCleanupService.exportData 默认脱敏/`redact:false` 都没 raven、bee 在、omittedDoNotMention≥1；
   revoke 恢复；`session:other` 的 DNM 不影响本 session 导出、但挡 other session 的导出。
8. `production projection runtime re-filters a bypassing recallPort output itself`
   —— 注入故意返回被 DNM 记录/题目的 recallPort，runtime 仍按 Repository 的 DNM + recordFilter
   过滤 hits/questions/callback，只留 bee；revoke 后恢复。
9. `(review high): forged top-level channelId cannot bypass channel-scope DNM in association entries`
   —— record/term DNM + `channel:owner:desk`；伪造顶层 channelId 的 record_understanding /
   markCandidate 均 `INVALID/CANDIDATE_NOT_FOUND`；normal path / revoke 恢复。
10. `(review medium): term DNM covers question.whyNow/gap.known/gap.guesses and record.anchorSourceRef`
    —— 3 个仅次级字段含 term 的问题 + anchorSourceRef 含 term 的 record 全部隐藏（整对象）；
    revoke 后恢复。
11. `(review time): validTo===now is hidden and an unreadable now fails closed in the projection runtime`
    —— projection runtime 的 recordFilter 对 validTo 等号隐藏；坏 now → `UNAVAILABLE` 空结果。

### 4.1 全量结果

```text
ℹ tests 496
ℹ suites 0
ℹ pass 496
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
```

（并行 builder 的 M15-06/M2-03 新测也计在这 496 里；基线 439 + 本波 dnm 11 + 其余并行新增。）

## 5. 未解 / 边界（非本轮阻断）

1. `handle.transfer.exportSnapshot()` 仍是 M2-02 契约占位（entries: []，无 canonical 内容），没有可泄露的
   导出内容；本轮覆盖的是并行 M2-03 已实现的 `createCleanupService(...).exportData()` 读侧导出。
   待 M2-02 实装 snapshot 时需复用 `loadDoNotMentionMatcher`（或直接调 exportData）。
2. `control.list` / `control.recordView` / `whyRemembered` / `listDoNotMentions` 仍可见被禁提的记录文本，
   **这是 owner 管理面的有意设计**（要能撤销 DNM）；设计第 5.4 节只规定 read/recall/Context Projection
   三个“不提”面。若 M2-04 设置页要把 owner 视图导出为分享文本，那属于另一个 owner-authorized 出口，
   须另过 DNM（`exportData` 已经过）。
3. Context Projection 的 record 有效期仍依赖生产 runtime 的 recordFilter；直接调用纯 `createProjection()`
   时，不传 `dnm`/`recordFilter` 就只做 basic state/paused/scope（与 M1-05 原约定一致；callbacks 依然
   fail-closed）。生产 `handle.internal.projectForStep` 总是传，故无漏。
4. 真实 fish 宿主接入 / 真实数据尚未验证（M0 gate 仍待）；这是整个沙盒的既有边界，不是本轮新增。
5. association 候选除 turn boundary 外仍无 wall-clock TTL（M15-05 既有边界）。

## 6. 独立 review / round-6 修复（2026-12-27 先修后复验）

- **高（已修）association 入口信任顶层 `channelId`**：`handle.recordUnderstanding` 与
  `handle.associationMarkCandidate` 现在在组装 request 时强制 `channelId: OWNER_DESK_CHANNEL`
  （与 handle.associate 一致），并把调用者顶层值覆盖掉；`association-service` 的 `channelIdOf`
  同时改为 gate-validated `context.channelId` 优先、顶层值仅作无 context 的 fallback，DNM
  matcher 的 channel 维度不再能被伪造顶层字段绕过（record-target 与 term-target 都补了回归）。
  回归：`M15-07 (review high): forged top-level channelId cannot bypass channel-scope DNM in
  association entries`。reviewer 的 `_tmp/m15-wave-review-dnm-repro.mjs` 复跑：
  record_understanding / markCandidate 伪造顶层 channel 均 `INVALID/CANDIDATE_NOT_FOUND`。
- **中（已修）DNM term haystack 只扫部分字段**：`dnm.mjs` 新增 `dnmTextHaystack`，递归收集
  对象**全部字符串值**（带 WeakSet 循环保护），`recordDnmHaystack` / `questionDnmHaystack`
  都改用它：`question.whyNow`、`gap.known[]`、`gap.guesses[]`（以及其它随完整对象返回的字段）
  与 `record.anchorSourceRef` 都过同一 term 判定；recall 仍返回完整对象，但命中这些次级字段
  的记录/问题会被整条隐藏（隐私过滤宁可多挡，不可少挡）。回归：`M15-07 (review medium):
  term DNM covers question.whyNow/gap.known/gap.guesses and record.anchorSourceRef`。
  bug-hunt `BH-R6-3` / `BH-R6-4` 已转绿。
- **时间/边界检查（已核，无改动）**：DNM/projection 自己的时间规则正确——`dnmTimeValid` 的
  `validTo <= now` 隐藏（等号也隐藏）、`validFrom > now` 隐藏、`expiresAt <= now` 隐藏；坏
  now 时 projection runtime → `UNAVAILABLE` 空、recall → `UNAVAILABLE` 空、association 抛错后
  fail closed。新增回归 `M15-07 (review time): validTo===now is hidden and an unreadable now
  fails closed in the projection runtime`。reviewer 报的 cleanup vector 边界/坏 now（BH-R6-5/
  R6-6）属 `cleanup-service`（M2-03 builder 修复），不在本文件的改点。
- **协作（M2-03）**：review 第 4 项 `forget` 后 association turn-state 仍回旧候选，由
  M2-03 builder 在 `candidateBlocked`/`noteBlocked` 加 canonical state/tombstone 复查；
  本轮未改该段。

### 6.1 复验计数

`test/dnm-fullpath.test.mjs` 由 8 条增加到 **11 条**；本报告落笔时（M15-06 与 M2-03 修复后）
`npm test` 全量 **496/496** 绿（round6 的 7 条 repro 也全部转绿）。`BH-R6-3` / `BH-R6-4` 已绿。
