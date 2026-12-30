# M15 第三轮独立审查（M15-08 / 09 / 10）

日期：2026-12-27。依据任务表 M15-08/09/10、design/architecture 相关段、三份报告以及新代码/测试。实跑 Node v24.22.2。

## 裁决（≤500 字）

**先修，不可交付。** 实跑 npm test 537/537；新增 11/12/13 单跑同数，后两者用真 Repository。高：M15-09 recordEvidence 信调用方自报 snapshot_verified；经 handle 写两条伪造 hash/ref、0 次 transport，allowActive 时 appraise 即 active 0.7。handle 脱敏丢 sessionId，query 含当前 sessionId 仍到达 transport。中：M15-10 对 disputed 记录单独 supersede 会把 open 矛盾永久卡死；已 dismissed 矛盾经 resolve(...,followUp) 仍可新开问题且报 unchanged:true。低：shared clock 抛错/非数值时跳过超时校验并放行。M15-08 无 reader fallback、每次重验、缺/错 fail-closed 接口层成立；真实 M0-06/07、服务端快照证明与 M15-10 handle 接线未验收。

## 实跑与复核

- `npm test`：`tests 537 / pass 537 / fail 0 / skipped 0`，exit 0。
- `test/shared-policy.test.mjs` 11/11；`test/inquiry-service.test.mjs` 12/12；`test/contradiction-service.test.mjs` 13/13。
- 537 = 501 基线（报告）+ 11 + 12 + 13。未发现普通路径回归或计数虚报。
- 三份报告都如实披露了真实 shared API、真实 web 通路及 M15-10 provider 接线尚未完成；以下问题不是把这些已知缺口重复当成 bug，而是本地层本身已存在的绕过。

## 问题（按严重度）

### 1. 高 — `recordEvidence` 可自报 `snapshot_verified`，伪造两次证据即抬到 active

- 证据：`src/services/inquiry-service.mjs` 的 `recordEvidence`（约 684–707 行）完全取请求的 `verification`，对 `snapshotHash/snapshotRef` 只查非空；约 734–740 行直接存 `state:'active'`。没有把 `snapshot_verified` 绑定到 `fetchTransport` 的成功结果、`inquiry.steps` 或任何服务端签发的快照证明。`src/provider/handle.mjs` 的 `write`（约 1229–1236 行）又把这入口经 `handle.write(action:'record_evidence')` 开放给调用方。
- 复现：`allowActive:true`，owner:desk 下 `begin_inquiry` 后不调用任何 search/fetch，经 `handle.write` 写两条 `verification:'snapshot_verified'`、随意 `snapshotHash:'made-up-1'`/`snapshotRef:'made-up-ref-1'` 的 web evidence，再 `appraise_and_commit`：`transportCalls:0`，`record.state:'active'`，`confidence:0.7`，`evidenceIds.length:2`。测试 `test/inquiry-service.test.mjs:604–652` 本身也在没有 transport 的情况下用这种自报证明得到 active，说明现有断言固定了该缺口。
- 建议：`snapshot_verified` 只能是 provider 可信入口/服务端签发的一次性快照证明（绑定成功 fetch、内容 hash/ref）；公开 `record_evidence` 一律只收 `attested_by_her`，不能由调用方指定核实等级；若要使用快照，至少校验证明由本 provider 实际签发且关联本次 inquiry。补“伪造/无 fetch step 的 snapshot_verified 被拒，无法 active”的负测。

### 2. 高 — `handle` 路径的 query 脱敏丢失 `sessionId`，真实 session id 会被发出

- 证据：`src/provider/handle.mjs` 的 `requestOf`（1186–1190 行）删掉 `sessionId/context`；`inquiryStepCall`（1284–1289 行）只补回 `channelId`/`ownerId`，没有补回 sessionId。`src/services/inquiry-service.mjs` 的 `doStep`（792–799 行）却用 `request.sessionId` 作为脱敏上下文，因此 handle 路径拿到的是 `undefined`。只有直接调 service 并把 sessionId 放进请求的测试能拦住。
- 复现：绑定 session `desk-inquiry-1`，`handle.internal.begin_inquiry` 后调用 `handle.internal.curiosity_search({ query:'desk-inquiry-1 raven', ... })`：返回 `ok:true`、`used.search:1`，注入 transport 收到完整 `{kind:'web_search', query:'desk-inquiry-1 raven'}`。报告声称 session id 会在发送前拦下，对公开 handle 路径不成立。
- 建议：在 provider 边界把经 gate 验证的权威 `sessionId`（以及权威 turnId/上下文）作为独立的脱敏参数传给 inquiry service，不从可丢字段的请求白名单中推断；不要把该上下文写进回执；补 handle 路径含 sessionId、ownerId、inquiryId 的负测。

### 3. 中 — 对 disputed 记录单独 `supersede` 会把 open 矛盾永久卡死

- 证据：`src/services/contradiction-service.mjs` 的 `supersede`（1343–1354 行）只禁止旧记录为 superseded/forgotten/retracted、新记录为终态，因此旧记录为 `disputed` 时允许改成 `superseded`。但 `resolve` 的非 `needs_more` 分支（875–884 行）要求所有记录仍为 `disputed`。
- 复现：以 `conflictsWith` 建矛盾（两记录均 disputed）→ `supersede({recordId:旧记录, supersededBy:新记录})` 成功，旧记录变 superseded、新记录仍 disputed → `resolve({contradictionId, resolution:'superseded'})` 返回 `INVALID`（“record … is superseded, not disputed”），矛盾 state 仍 open。所有终态 resolution 都走同一状态校验，只剩 `needs_more` 永远无法收口。
- 建议：standalone `supersede` 拒绝与未结 Contradiction 有关的记录，或在 supersede 内同一事务同步落该矛盾的 resolution；`resolve` 对已在争议中被合法 supersede 的记录做一致映射。补此路径回归。

### 4. 中 — dismissed 矛盾可通过 `resolve(..., followUp)` 绕过 `openFollowUp` 的禁令，且错报 `unchanged:true`

- 证据：`openFollowUp`（807–809 行）明确拒绝 dismissed；但 `resolve` 的终态早返分支（855–873 行）在同一答案时仍调用 `applyResolutionFollowUp`，后者没有再次检查 dismissed，也没有禁止新建。`dismissed` + 新 `followUp` 甚至会创建新 OpenQuestion、重开 Interest、写 followUpQuestionId，却返回 `unchanged:true`。
- 复现：dismiss 后 `openFollowUp` 返回 `INVALID`；同一矛盾上调用 `resolve({resolution:'dismissed', followUp:{...}})` 返回 `ok:true, unchanged:true`，`question` 数 +1、`contradiction.followUpQuestionId` 有值、Interest 变 open。
- 建议：把“dismissed 不得承载 followUp”的判断放进所有共同路径（包括 resolve 的终态分支）；只在确实没有任何写入时返回 `unchanged:true`；补对 dismissed+followUp 的负测和返回标志断言。

### 5. 低 — shared 超时检查遇到不可读 clock 会 fail-open

- 证据：`src/services/shared-policy.mjs` 的 `check`（171–218 行）仅在 `started/ended` 都为有限 number 时检查 elapsed；`clock()` 抛错得到 null，或返回非数值，就直接跳过超时检查，随后有效 reader 可 `allowed:true`。例如第一次 clock 返回 0、第二次抛错，reader 返回 `{shared:false,generation:'g1'}`，结果是 `shared-false-owner-desk` 放行；clock 始终返回字符串也放行。默认 Date.now 时不会触发，但注入时钟/heartbeat 异常违反 fail-closed 口径。
- 建议：clock 不可用或 elapsed 非有限值/负值时拒为 `shared-reader-timeout` 或 `shared-reader-error`；补 clock 抛错、非数值的负测。

## 已核通过

- **M15-08 接口层**：无 reader 仅 owner:desk 且 `sharedKnown:false`/`sharedAccessEnabled:false`；reader 每次 bind/authorize 重读（测试计数）；shared=true、revoked、抛错、thenable、缺 shared/generation、非法类型、换代均拒；generation 绑定旧绑定后不自动放行；Session Gate 仍先核 ledger/context/owner:desk；provider 的 bind/recall/read/write/projectForStep 走 gate。未发现把 fallback 宣称成已启用 shared。
- **M15-09 正常路径**：仅 open/parked 可 begin，Q→in_check、I→probing；每 inquiry 2 search/3 fetch，失败（抛错/{ok:false}/Promise）也 used+1 并留 step；BUDGET 不再打 transport；opKey 重放不重复扣/插、改 payload STALE；自动日限按 UTC 窗口并占手动豁免（但触发来源仅调用方自报，见缺失验收），首次成功后失败也不退；record_evidence 的 url/http(s)、非空逐字保存 quote、accessedAt ISO 归一、snapshot 双字段/kind 校验；诚实标为 attested_by_her 时不抬 active。以上均有测试通过。
- **M15-10 正常路径**：appraise 显式冲突同事务建 open + 双方 disputed、证据并集、旧 gist/证据不改、无 belief 表；superseded/provisional/retracted/needs_more/dismissed 映射与重放基本正确；followUp 同 Interest 新题并重开 Interest（常规入口）；expireDue 在 `<= now` 到期、不改 confidence/证据；restore 有复核信号、续期/清除到期字段、保留旧证据；三节点 supersede 双向链与无静默删证据测试通过。全部为真 SQLite 测试。

## 缺失验收

1. M15-08 的真实 M0-06 shared/generation 读数、真实切换/撤权与宿主接入（本轮的 reader 只是注入接口）；真实 clock/超时语义。
2. M15-09 的 M0-07 真实受控通路、pre-tool hook/唯一通路证明、真实异步/超时/响应大小；**服务端签发快照证明并与 fetch 步骤绑定**；handle 路径的 query 脱敏端到端负测；自动/手动 trigger 的权威来源（当前 `trigger` 由调用方给，自报 `manual` 即不占日限）。
3. M15-10 的 provider/handle 可达入口与 Session Gate/全局 pause 端到端测试、跨模块真实回放；与 M15-09 证据链/控制面 retract 等状态变更的互操作。

## 修复复验（18:14）

- `npm test`：**553/553**（exit 0）。
- 原高 1 已闭合：重跑伪造场景，0 次 transport、自报 `snapshot_verified` 的两条证据均落 `attested_by_her` 且 `snapshotHash:null`，`allowActive:true` 下 appraise 仅 provisional。原高 2 已闭合：handle 的 query 含 `desk-inquiry-1` 时返回 `INVALID/includes_context_identifier`、step.query 为 null、used=0、transport 未收到；紧接着公开词可正常调用一次。
- 原中 3 已闭合：disputed 记录 `supersede` 返回 INVALID 且状态不变，随后 `resolve(superseded)` 成功、两边分别 provisional/superseded。原中 4 的 dismissed 入口已闭合：`openFollowUp` 与 `resolve(dismissed+followUp)` 均 INVALID、question 数不变、followUpQuestionId 为 null。原低项 shared clock 已闭合：clock 抛错/非数值均 `shared-clock-unavailable` 拒绝。
- **残留（原中 4 的 `unchanged:true` 语义）**：`resolve` 的已终结同答案早返分支仍无条件在 `applyResolutionFollowUp` 后返回 `unchanged:true`。复现：冲突先 resolve 为 provisional；新 opKey 重放同 resolution 并带 `followUp`，返回 `ok:true, unchanged:true`，但 `findQuestions` 数 +1、`followUpQuestionId` 已写入。dismissed 已拒，不再绕过；但“有实际写入却报 unchanged”在 resolved 矛盾上仍存在。建议该分支发生 followUp 新建/链接时返回 `unchanged:false`（或按写入前后差计算），并补 resolved+followUp 断言。
- **最终复验（18:20）**：`npm test` **554/554**。重跑同一复现：已 resolved 后以新 opKey 重放同 resolution 并带 followUp 的请求时，返回 `unchanged:true, deduped:true, followUpQuestionId:null`，question 数 +0；已有 followUp 的 replay 返回原 followUpQuestionId。残留闭合。
