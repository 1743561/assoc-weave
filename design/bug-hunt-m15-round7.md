# associative-memory M15-08 / M15-09 / M15-10 独立 bug hunt · round 7

日期：2026-12-27。范围：本轮新增的共享态 gate（M15-08）、web 预算/证据
（M15-09）、矛盾/到期/supersede（M15-10）。**只新增**
`test/bug-hunt-m15-round7.test.mjs` 与本报告；未改 source、migrations 或旧测试。
新增测试全部用真 `Repository` + `:memory:` SQLite、固定时间，不写文件。

## 0. 计数

- 加复现前：全量 **537 tests / 537 pass / 0 fail**（实跑）。
- 加复现后：全量 **544 tests / 537 pass / 7 fail**；
  单跑新增文件 **7 tests / 0 pass / 7 fail**（7 条都是下列期望的失败复现）。
- M15-08 未发现新的实现层绕过；下列 7 条都在 M15-09 / M15-10。

## 1. 发现

### R7-1【中】M15-09：handle 的 search 路径丢掉已认证的 sessionId，会话号可原样发给 transport（test:216）

- 位置：`src/provider/handle.mjs:1186-1189` `requestOf(args)` 把顶层
  `sessionId` 解构丢弃；`:1284-1289` 的 `inquiryStepCall()` 只补 `channelId` 与
  `ownerId`，未把 `args.sessionId` 补回。`src/services/inquiry-service.mjs:792-799`
  `doStep()` 只读 `request.sessionId` 去调 `sanitizeInquiryQuery`，所以实际值为
  `undefined`。直接调 `sanitizeInquiryQuery(raw,{sessionId})` 是能拦的；漏的是
  provider 真实入口的上下文传递（同文件 `:1216-1220` 只有 association 路径补了
  `request.sessionId = args.sessionId`）。
- 复现：构造 `SESSION='cs-742915-orbital-zebra'`，绑定后经
  `handle.internal.curiosity_search({sessionId:SESSION, context:{channelId:'owner:desk'},
  opKey, inquiryId, query:SESSION})`。带 sessionId 的 context **直接调 sanitizer
  会 `includes_context_identifier`**，但 handle 路径 `search` 返回 `ok:true`,
  transport 实际收到 `{kind:'web_search', query:'cs-742915-orbital-zebra'}`。
  违反设计“query 不带会话 id”，且和报告声称的“search 自动带 sessionId”不符。
- 建议：在 `inquiryStepCall` 中（以及任何 search 转发处）用**权威** `args.sessionId`
  覆盖/设置 `request.sessionId`，不要信任调用方在 `request` 里填的值；顺带补
  `handle` 端到端负测（真实 sessionId 的 query 应 `INVALID` 且 transport 0 调用）。

### R7-2【中】M15-09：同步 transport 重入 search 会丢预算计数；预算 2 实际发出 3 次（test:225）

- 位置：`src/services/inquiry-service.mjs:784` 在调用 transport **前**读
  `{used,remaining}`；`:851` 调 transport；`:864` 用旧 `used` 算 `nextUsed`；
  `:906-911` 用该旧快照写回 `used/steps`。外层事务里的同步 transport 若再次调用
  `service.search`（新 opKey、同 inquiry；同线程下唯一可能的并发/重入），内层
  读取同一旧快照并先写 `used=1, steps=[inner]`；外层返回后把 `used=1` 和
  `steps=[outer]` 覆盖回去，内层扣费和 step 都丢失。Repository 的嵌套事务是
  SAVEPOINT，同一外层连接可重入。
- 复现：`searchTransport` 第一次被调用时在回调内用新 opKey 调
  `service.search({inquiryId, query:'...inner'})`。结果 outer 与 inner 都
  `ok:true`、都报 `used.search=1`，inquiry.steps 只剩 outer；再调第三次
  `search` 仍 `ok:true`，transport 共被调用 **3 次**，budget 只有 2。
  这和“2 query / 调用即扣 / 同事务计数”的硬预算矛盾。
- 建议：在调用 transport 前于事务内预留额度（先写 used/steps 再调用），或用
  基于 id/seq 的比较交换/逐次 update，至少检测重入并拒绝；回归应断言
  transport 成功调用次数永不超过 `budget.search`。

### R7-3【高】M15-10：`restore` 用 `state:'active' + reviewed:true` 可把零证据/仅 attested 记录升为 active，绕过 confidence / allowActive 门槛（test:278）

- 位置：`src/services/contradiction-service.mjs:1243-1246` 允许
  `targetState` 直接取 `'active'`；`:1268-1270` 的复核信号只是
  `reviewed===true`（调用方布尔）/`reviewRef`/非空 evidenceIds；`:1279` 直接
  `patch={state:targetState,...}` 写 active，**完全不调用 computeConfidence，
  不检查 activeEligible / snapshot_verified / allowActive，也不改 confidence**。
- 复现：无证据 `appraise_and_commit`（confidence=0.3, state=provisional）或两条
  仅 `attested_by_her` 的证据（state=provisional）→ 写 `expiresAt=T0` →
  `expireDue({now:T0})` → `restore({recordId, state:'active', reviewed:true})`
  返回 `ok:true`，record 变 `active`（0 证据时 confidence 仍 0.3）。
  这直接绕过 M15-09/M1-08“attested 不抬 active”；报告第 6 节虽把它写成边界，
  但新 `restore` 确实是另一条可写的 active 入口。
- 建议：`restore` 只能恢复 `provisional`，或在事务内重算 activeEligible 并
  要求有 snapshot_verified 证据且检查 allowActive；`reviewed` 不能替代证据门槛；
  补“0 证据/仅 attested 经 expiry→restore 仍不能 active”的负测。

### R7-4【中】M15-10：`restore` 把**已链接**的旧 evidenceId 当“新证据”复核信号；还能挂其他题的证据（test:307）

- 位置：`src/services/contradiction-service.mjs:1255-1267` 只校验 evidenceIds
  存在；`:1268-1270` 直接以 `evidenceIds.length > 0` 当作 `reviewSignal`；
  `:1274` 的报错文案写的是 `new evidenceIds`。随后 `:1310-1312` 不管是否已链、
  是否同题，直接 `linkRecordEvidence`。实现没有检查“新”或
  `evidence.questionId == record.fromQuestionId`。
- 复现：先给问题加 1 条 evidence，appraise 后该 evidence 已在
  `am_record_evidence` 里；到期后不传 `reviewed`/`reviewRef`，只传
  `evidenceIds:[已有 evidenceId]` → `restore` 成功（应为 INVALID，record 保持
  expired）。另实跑传**另一题**的 evidenceId 也成功并挂到 record；该 record
  没有重算 confidence。
- 建议：以 `existingLinks` 做差集，只有真正新增、同题且 active 的 evidence 才是
  复核信号并可 link；否则 INVALID。`restore` 的审查文案和测试应体现此门。

### R7-5【中】M15-10：`resolve(dismissed)` 仍能带 `followUp` 建新题/重开 Interest，绕过 `openFollowUp` 的 dismissed 硬门（test:330）

- 位置：`src/services/contradiction-service.mjs:807-808` 的 `openFollowUp()`
  明确拒绝 dismissed；但 `resolve()` 的 `alreadyDone` 分支（`:855-871`）只判
  `same` 后直接 `applyResolutionFollowUp`，终态路径 `:1112` 也无条件调用。
  因此 dismissed 的 contradiction 既可在第一次 dismissed 时带 followUp，也可
  在再次 `resolve({resolution:'dismissed', followUp})` 时创建新题并重开原 Interest。
- 复现：正常 conflict → `resolve(dismissed)` 成功；`openFollowUp` 对该 id 返回
  INVALID；接着用**新的 opKey**再调 `resolve({resolution:'dismissed', followUp:{...}})`
  返回 `ok:true`，`contradiction.followUpQuestionId` 被写入，新 question 落库，
  Interest 被“重开”。即同一边界由 resolve 入口绕过，并给已 dismissed（无新证据）
  的矛盾制造 follow-up/重开。
- 建议：dismissed 状态下禁止任何 followUp（包括首次 resolve 带 followUp 与
  alreadyDone 分支）；只允许 resolved/needs_more 的合理重开，补两入口同权的负测。

### R7-6【中】M15-10：`supersede` 可直接改 disputed 记录；open 矛盾留下永久不可 resolve 的撕裂状态（test:362）

- 位置：`src/services/contradiction-service.mjs:1349-1353` 只拒绝旧 record
  `forgotten/retracted`（以及旧 superseded 不同目标），**没拒绝 disputed /
  expired**；新 record 只拒绝 superseded/retracted/forgotten，**没拒绝
  disputed/expired**。但 `resolve()`（`:875-881`）要求所有记录仍为 disputed，
  否则 INVALID。
- 复现：正常 appraise 冲突建 open Contradiction，双方 disputed；另取一条
  provisional record 作为 successor，调
  `contradictionService.supersede({recordId: 任一方disputed, supersededBy: successor})`
  返回 `ok:true`，该方变 superseded；随后 `resolve(dismissed/retracted/...)` 都
  `INVALID`（record is superseded, not disputed），contradiction 永远停在 open。
  这是绕过 resolution 状态机静默改写争议记录，也使矛盾无法关闭。
- 建议：`supersede` 的旧/新 record 限定在合法状态（至少拒绝 disputed；建议 old
  仅 active/provisional/expired，新仅 active/provisional），或在 supersede 前
  强制先走 resolution；补“disputed 记录不得独立 supersede”“矛盾仍可结案”的负测。

### R7-7【低】M15-10：同一 `now` 的第二次 `expireDue` 自动 opKey 回放旧回执，跳过新到期记录（test:376）

- 位置：`src/services/contradiction-service.mjs:1195-1199` 无 opKey 时用
  `{now,scope,entry,recordIds}` 派生确定 opKey；`:1201-1208` 交给
  `executeOperation`。上次扫描有写会留下回执；同一毫秒/同一注入 `now` 后来
  新增的 due 记录不会触发新扫描，直接 replay 旧 `expiredIds`。
- 复现：T0 到期 record A → `expireDue({now:T0})` 过期 A；再建 record B并设
  `expiresAt=T0` → 再 `expireDue({now:T0})` 返回 `replayed:true` 且只列 A，
  B 仍 provisional（应过期）；把 now 加 1ms 才把 B 过期。到期 sweep 是读当前
  状态的操作，不能只按 now 做幂等键。
- 建议：未显式 opKey 的 sweep 不应写/回放固定回执（用唯一 nonce、仅按已改
  record 做幂等，或读取额外状态版本）；补“同一 now 前后各有一条 due 记录”的回归。

## 2. M15-08 复核结论

- 默认无 reader：只 `owner:desk`，`sharedKnown:false`、`sharedAccessEnabled:false`，
  不带 readerCalls；`group:*`/`private:*`/其他 owner 均拒。
- 注入 reader：每次 `createSharedPolicy.check` 与 `session gate.authorize` 都
  重读；`shared:true`/`revoked:true`/抛错/thenable/缺字段/非法 generation 都
  fail-closed；`shared:false` 且 generation 相同才允许。generation 切换后的下一次
  authorize 立即拒；再次显式 bind 可接新代际；reader 不可读时没有 fail-open。
- provider 的共享 policy 由各 handle 的 gate 引用，没有看到 bind 时 allow 缓存被
  作为授权通行证的路径；默认 owner:desk 正常。已有 11 条 shared-policy 测试与
  全量均通过。本轮未给 M15-08 增写失败复现。

## 3. 已核、未单列

- M15-09：`BUDGET`（用尽/自动日限）、`STALE`（状态、id、policyVersion、opKey
  改 payload）、失败仍扣、自动/手动、跨 UTC 日、snapshot_verified 空白/缺 hash、
  attested 不抬 active 的 appraise 路径，均有既有测试；未发现更简单的绕过。
  但 `doStep` 未把 `forbidden/privateTerms` 或请求里的 `whyNow/gap` 传给 sanitizer，
  且 `sanitizeInquiryQuery` 只匹配完整 herWords/text，属于同一“脱敏上下文不全”
  风险；相对 R7-1 未单列为阻断项。`validEvidenceUrl` 对 loopback/私网 IP 未拦截，
  M0-07 未接真实网络，暂列后续硬化项（SSRF 边界），本轮非 fail。
- M15-10：`needs_more` 可再落终态；同一 resolution 重复为 unchanged；
  supersede 三记录链/自指/普通环能拒；expiry 保持 confidence/证据；无 belief
  表写入。冲突 open 的两侧确实 disputed、旧文本/证据未改，证明不是“冲突后旧
  record 仍 active”。

## 4. 复跑

```powershell
cd associative-memory
node --test --test-concurrency=1 --test-isolation=none test/bug-hunt-m15-round7.test.mjs
# tests 7 / pass 0 / fail 7
node --test --test-concurrency=1 --test-isolation=none
# tests 544 / pass 537 / fail 7
```
