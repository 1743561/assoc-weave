# M15-09 — web 证据与预算报告（本地接口层）

日期：2026-12-27。项目：`associative-memory`。

## 0. 结论

- 新增 `src/services/inquiry-service.mjs`：`createInquiryService({ store, now?, newId?,
  policyVersion?, searchTransport?, fetchTransport?, budget?, dailyAutoLimit? })`
  → `beginInquiry` / `begin_inquiry`、`recordEvidence` / `record_evidence`、
  `search` / `curiositySearch` / `curiosity_search`、`fetch` / `curiosityFetch` /
  `curiosity_fetch`。
- `begin_inquiry` 只从 `open` / `parked` 开；成功同事务：新 `am_inquiry`（state
  `created`、budget `{search:2, fetch:3}`、used 0、steps `[]`）、问题 → `in_check`、
  Interest → `probing`、审计 3 条。`in_check` / `answered` / `retired` 或重复 begin
  → `STALE`；日自动 inquiry 已满 → `BUDGET`；参数 / 版本 / 权限 → `INVALID` /
  `STALE` / `NOT_OWNER`。
- 预算调用：`search` 2 次、`fetch` 3 次；**调 transport 前先在同一事务里预留
  `used+1` + 占位 step**，transport 抛错或返回 `{ok:false}` 仍扣、仍写
  `step.ok=false`；再调 → `BUDGET`。同步重入（transport 内再调 search）读到已
  预留的 used/step，不会把内层扣费/步骤覆写掉（2 名额不会实发 3 次）。daily 自动
  名额按 UTC 日、`trigger !== 'manual'` 计 1 次；手动 begin 不占日限；**begin
  成功就占名额，后续 search 失败也不退**。
- `record_evidence`：`web` 必须有绝对 `http(s)` URL（拒 `javascript:` / `file:` /
  凭据 URL / 相对路径）、非空逐字 `quote`、合法 `accessedAt`（可带时区，归一为
  UTC ISO）；`verification` 缺省 `attested_by_her` 且**由服务端回执决定**：
  只有同一 inquiry 的成功 `web_fetch` step 记录了 fetchTransport 返回的快照回执
  （`snapshot:{hash,ref}` 或顶层 snapshotHash/snapshotRef）后，才可能写
  `snapshot_verified`（用服务端记录的 hash/ref，step 上另记服务端
  `snapshotProof`）；调用方自报的 verification/hash/ref 证不了就只落
  `attested_by_her`，未证实的 snapshot 字段清 null。全流程经真 Repository +
  真 confidence：两条 attested 在 `allowActive:true` 下仍 `provisional`，两条
  有 fetch 回执的 snapshot_verified 才 `active`。
- 预算查询只走可注入的 `searchTransport` / `fetchTransport`（测试全 mock，**没有
  任何真实网络代码**）；`sanitizeInquiryQuery` 基本脱敏：herWords / 问题全文、
  session/owner/inquiry id、URL、文件路径、邮箱、电话、地址、凭据词、第一人称
  都会在发送前被拦并留下 `step.ok=false, error='query_blocked:<reason>'`
  （`query:null`，不扣预算）。provider 自有通路之外 **不覆盖 fish 原生
  `web_search` / `web_fetch`**。
- 接线：`createWriteService` 新增 `beginInquiry`/`recordEvidence`/`curiositySearch`/
  `curiosityFetch`（snake_case 别名 + `writeService.inquiryService`），
  `createAssociativeMemoryProvider` 透传 `searchTransport` / `fetchTransport` /
  `inquiryBudget` / `dailyAutoInquiryLimit`；`handle.internal.begin_inquiry` /
  `.record_evidence` / `.curiosity_search` / `.curiosity_fetch`（`inquiry` 命名空间
  同函数），都过 Session Gate / disposed / descriptor enabled·paused / global pause。
  `handle.write({action:'begin_inquiry'|'record_evidence'})` 走同一 gated 路由。
  `manifest.tools` **不变**（仍只有 `assocmem_touch`）。
- 新增 `test/inquiry-service.test.mjs` **15 条**（真 Repository / `openDb(':memory:')`）。
  第三轮 review 修复后 `npm test` **553/553 绿**（501 基线 + shared-policy 12 +
  contradiction 18 + inquiry 15 + round7 7；`fail 0`、`skipped 0`）。未新增
  schema / 迁移 / 表；`steps` 存
  `am_inquiry.steps` JSON，审计存 `am_audit`（`inquiry_started`、
  `inquiry_step_recorded`、`evidence_recorded`，复用问题/兴趣状态审计名）。

## 1. 口径 / 入口

M15-09 原文：`begin_inquiry` 仅 open／parked 可开；预算 2 query／3 fetch、每日最多
1 次自动 inquiry；调用即扣，失败也扣；`record_evidence` 校验 url＋逐字 quote＋
accessedAt；snapshot_verified 必须有 snapshotHash／snapshotRef，否则
attested_by_her 不抬 active；query 走 M0-07 已批准的唯一受控通路并脱敏；
BUDGET／STALE 分支与 step 留痕。可先做本地预算／证据校验／step 的接口层，真实
通路验收等 M0-07。

本轮只做本地接口层：**没有 pre-tool hook，没有真 host web 通路，没有真网络，
没有改 manifest 工具清单**。这里只承诺“调用本 service 的 provider 自有通路”；
M0-07 / DEC-09 仍未拍板，不能把本节说成“全部检索已受控”。

### 1.1 service API（`src/services/inquiry-service.mjs`）

```js
const inquiry = createInquiryService({
  store,                 // Repository-compatible，同步 executeOperation
  now, newId, policyVersion,
  searchTransport,       // 函数(args) 或 {search?, fetch?}；仅被这里的调用触发
  fetchTransport,        // 单独覆盖 fetch
  budget: {search:2, fetch:3}, // 默认 INQUIRY_BUDGET；可配
  dailyAutoLimit: 1,     // 默认 1（UTC 日）
});

inquiry.beginInquiry({ opKey, questionId, trigger, policyVersion? })
inquiry.recordEvidence({ opKey, inquiryId, questionId, kind, url?, title?, quote,
  accessedAt, credibility?, verification?, snapshotHash?, snapshotRef?, snapshotProof?,
  sourceRef?, supersedes? })
inquiry.search({ opKey, inquiryId, query })
inquiry.fetch({ opKey, inquiryId, url })
```

所有写入口要显式 `opKey`（与 write-service 的调用方生成 attemptId 的约定一致，
不在这里从 inquiryId 或内容哈希派生）。四个入口都走 `store.executeOperation`：
method 分别是 `begin_inquiry` / `record_evidence` / `curiosity_search` /
`curiosity_fetch`；同 opKey 同 payload 回放，不重复扣预算 / 插 Evidence；同 opKey
改 payload → `STALE`。回执经白名单只留 id / 枚举 / 数字 / flag，不放 query、URL、
quote 或 herWords 正文。安全归一层（`global pause`）`runOperation` 在占 opKey 前
检查。

> 搜索/抓取的 transport 返回值（snippet 等）不进 canonical、不进
> `am_idempotency`；首次调用放进本次返回值，**同 opKey 回放不重发 transport 结果**
> （只有规范 inquiry/预算回执）。若要重查，要用新 opKey、消耗新额度。这是
> “搜索片段不算证据、原文不落库”的边界，不是可回放的外部快照。

### 1.2 transport 形状（M0-07 的测试缝，不是真实通路）

```js
searchTransport({ kind: 'web_search', query: safeQuery }) => result | throw
fetchTransport({ kind: 'web_fetch', url: validatedUrl })   => result | throw
```

- `searchTransport` 可为函数，或 `{search, fetch}`；只给函数时同时作为默认 fetch
  transport（仍由单独 `fetchTransport` 覆盖）。
- 参数**只有** `kind` + 已脱敏 query / 已验证 URL；不带 herWords、sessionId、
  owner、路径、`context`。
- **快照回执**（review 修复后新增）：`fetchTransport` 成功时可返回
  `{ok:true, snapshot:{hash, ref}}`（或顶层 `snapshotHash`/`snapshotRef`）；服务
  把两者写进该 `web_fetch` step 并签发随机 `snapshotProof`。`recordEvidence`
  只能用同一 inquiry 的这种 step 或 proof（或同一 URL 的已记录 hash+ref）得到
  `snapshot_verified`；无回执的自报只能是 attested。回执本身仍是注入 transport
  给的测试缝——本地层不能证明真实网页，只保证不再信调用方自报。
- transport 必须**同步**返回（与 Repository 事务同步一致）。返回 Promise 会记
  `step.ok=false, error='async_transport_unsupported'` 并返回 `UNAVAILABLE`
  （budget 已扣）；不 `await`、不建后台任务。真实异步宿主适配 / 超时 / 响应
  大小限制留给 M0-07 后的接线。
- 没注入 transport：返回 `UNAVAILABLE`，**不扣预算**（没有任何调用发出去）；
  这属于未配置，不是被计数的失败。

## 2. 状态 / 额度规则

| 情况 | 返回 | 写入效果 |
|---|---|---|
| `begin_inquiry` 且 question `open`/`parked` | `{ok:true, inquiry, budget:{search,fetch}（剩余）, used, question, interest, ...}` | 新 Inquiry；Q→in_check；I→probing；3 条 audit |
| question `in_check` / `answered` / `retired`（含重复 begin） | `STALE` | 无 |
| question 不存在 / id 不匹配 inquiry | `STALE` | 无 |
| 非 manual trigger 同日已自动 begin 过 | `BUDGET` | 无（question 保持原状态） |
| 缺 opKey / 坏 trigger / 坏 questionId / 坏字段 | `INVALID` | 无（不占 opKey 完成回执？见下） |
| `channelId` 明确非 owner:desk | `NOT_OWNER` | 无 |
| owner 全局 pause | `NOT_OWNER` | 无（占 key 前拒绝） |
| `policyVersion` 非空且 ≠ 当前 | `STALE` | 无 |
| search / fetch 的 `used[kind] >= budget[kind]` | `BUDGET` | 无新增 step / 不再调 transport |
| search / fetch 的 transport 抛错 / 返回 `{ok:false}` / Promise | `UNAVAILABLE` | `used+1`、`step.ok=false`、audit |
| search query 被脱敏规则拦 | `INVALID` + `reason` | `step {query:null, ok:false, error:'query_blocked:<reason>'}`，**不调 transport、不扣 used** |
| fetch URL 非法 / search query 空或非字符串 | `INVALID` | 无预算消耗、无 step |
| `record_evidence` 字段不合法 | `INVALID` | 无 Evidence |
| `record_evidence` 的 inquiry/question 不匹配、question 不是 in_check、inquiry 终态 | `STALE` | 无 Evidence |

说明：

- **调用即扣、失败也扣**落在 search / fetch：同一次事务内**先预留** `used+1` 与
  占位 step，再调用 transport；抛错也只把该 step 补成 ok=false 并提交（所以
  `used` 不因 transport 失败回滚）。预留后完成时只按 seq 合并**当前** row 的该
  步，绝不把旧 `used` / 旧 steps 写回——所以 transport 同步重入（call 中再 call）
  读到的已是扣过的 used，最多 2 次 search、3 次 fetch 实发，内外层 step 均保留。
  `begin_inquiry` 自身不预扣 search/fetch（单次 inquiry 额度从 0 开始），但自动
  inquiry 名额在**开始**时就消耗；后面查网失败也不退。
- **每日自动 inquiry**：UTC 日窗 `[floor(now/24h)*24h, +24h)`；统计当日 `am_inquiry`
  行中 `trigger !== 'manual'` 的数量（`interest-gate` 与 `revisit` 都按自动
  计）。`manual` 不占日限但仍受单次 2/3 预算。同日跨零点可再开。是否把 `revisit`
  视为自动是本次保守工程口径（文档只写“自动”；`manual` 是唯一被明确豁免的）。
- **begin_inquiry 的调用即扣**：开始成功即写入 inquiry 行；同 UTC 日第二次自动
  begin → BUDGET，即使第一笔 inquiry 后续搜索全失败。重放同 opKey 不重复占。
- **状态**：`PolicyVersion` 入参可选；给了非空但 ≠ 服务 policyVersion 就 STALE。
  question 状态不允许、inquiry 终态（`done`/`failed`）、inquiry / question id
  不匹配都归 `STALE`（对齐设计“状态/版本不匹配”）。
- **权限 / 脱敏上下文**：service 层的直调 caller 是受信层（与 write-service 一样）；实际
  provider 入口必须过 Session Gate / disposed / enabled / paused / sessions /
  owner:desk / global pause（见 §4 测试）。service 自身在请求带非 owner:desk
  的 `channelId` 时也拒绝 `NOT_OWNER`，并在 global pause 时拒绝。handle 的
  search/fetch 现在把 gate 验过的**权威** `args.sessionId` 覆写回 request
  （`requestOf` 会丢顶层字段）；nested `request.sessionId` 不能洗掉它。

## 3. `record_evidence` 校验

- 必填：`inquiryId`、`questionId`、`kind` ∈ `memory|said|web|tool`、非空
  `quote`、`accessedAt`。`quote` **原样保存**（只检查 trim 后非空，不改写、不
  trim）；`accessedAt` 复用 `toIsoTime`（接受带 Z / 显式 offset 的 ISO、裸日期、
  Date、有限毫秒数），存储时归一成 `...sssZ`；不合法的 accessedAt → `INVALID`。
- `url`：出现时必须是绝对 http/https、有 host、无嵌入 username/password、非空白；
  `kind='web'` 必须给 url。其它 kind 可无 url。`javascript:` / `file:` / 相对
  路径 / `ftp:` 等全拒（`validEvidenceUrl`）。
- `title` 可选 string/null；`sourceRef` 可选 string/null；`credibility` 可选，
  必须 0..1 有限数，缺省 0.5；`supersedes` 可选，必须是**同 question** 的既有
  Evidence id（不修改旧 Evidence，不连带动 record）。
- `verification` 只接受 `snapshot_verified` / `attested_by_her`（其他 → INVALID），
  但**调用方的 verification / snapshotHash / snapshotRef 只是自报，不能决定核实
  等级**。真正决定权在服务端：只有**同一 inquiry** 的成功 `web_fetch` step 从
  fetchTransport 返回值里记下了 `snapshotHash`+`snapshotRef`（并签发
  `snapshotProof`）时，`recordEvidence` 才能把该条写成 `snapshot_verified`，
  且落库 hash/ref 一律取服务端 step 的值。
- 可用的回执匹配：带该 step 的 `snapshotProof`；或回执 hash+ref（并要求请求 URL
  与该 fetch step 的 URL 相同）；或在请求 `verification='snapshot_verified'`
  且该 inquiry 有同 URL 的成功快照 fetch 时按 URL 取最近一步。无回执、URL
  对不上、拿别的 inquiry 的回执，都只落 `attested_by_her`。自报的未证实
  hash/ref 清为 null（不写假核实），缺省 verification 与 attested 均不升格。
- 写入 `state='active'`；`staleAt:null`。`snapshot_verified` 只对 kind=web/tool
  生效；不可用的 kind 自报快照同样落 attested。
- 写 Evidence 本身不改任何 MemoryRecord / Appraisal / confidence。后续
  `appraise_and_commit` 把该 question 的 active Evidence 交给服务器 confidence：
  `attested_by_her` 不参与 active 资格（`activeEligible:false`），只有独立
  snapshot_verified 可支撑 active。本轮用 `computeConfidence` 和 `allowActive:true`
  的写服务集成测试验证：2 条 attested → `provisional`；先经成功 fetch 回执、
  2 条独立 snapshot_verified → `active`。经 handle 自报两条 snapshot 但 0 次
  fetch 的伪造路径也只落 attested、record 仍 `provisional`（review 回归）。
- `record_evidence` 在预算用尽后仍可落 Evidence（引用来自已取回的页面；预算
  只管 query/fetch 调用）；`inquiryId` / `questionId` 必须匹配，question 必须
  `in_check`，inquiry 不能 `done`/`failed`；否则 `STALE`。
- “逐字”在本地只能校验非空并原样保存；没有页面内容可供比对。快照 hash/ref 现在
  只认服务端 web_fetch step 的记录（来自注入 fetchTransport 的返回值），不再认
  调用方自报——但真实网页的抓取/哈希生成/真伪仍属 M0-07 之后的真实 transport
  适配，本地注入回执只是测试缝。

## 4. 脱敏 helper

导出 `sanitizeInquiryQuery(raw, context)` → `{ok:true, query}` | `{ok:false, reason}`。
只做确定性基本规则，**不是完整隐私分类器**；fail-closed 是“不确定就不发”。
`search` 调用时自动带上 question 的 `herWords` / `text`、可选 `sessionId` /
`ownerId` / `channelId`、`inquiryId`；也支持 context `forbidden` / `privateTerms`
（测试用额外禁词）。**review 修复**：service 只读 `request.sessionId`，而
handle 的 `requestOf` 会丢掉顶层 gate 字段；`inquiryStepCall` 已把 gate 验过的
权威 `args.sessionId` 重新写回 request（覆盖 `request.sessionId` 的伪造值），
并设置权威 ownerId/channelId。handle 端到端负测：query 含当前 sessionId /
ownerId / inquiryId / `owner:desk` 都 `INVALID`，transport 0 调用。

当前规则（全部直接拒绝，不做改写）：

- 非字符串 / 空 / 超过 240 字符 / 含控制字符；
- 包含完整 herWords 或完整问题全文（归一空白、大小写后）；包含上下文 id；
  包含 forbidden/privateTerms；
- URL（`http(s)://`、`www.`、常见 TLD）、邮箱、电话（≥7 位且像号码格式）、
  地址（数字+号/街/路/巷/栋/单元/室/楼）、凭据词（password、api key、token、
  secret、密码、验证码、身份证、银行卡、信用卡、护照号等）；
- 文件路径（反斜杠、`~/`、盘符、UNC、常见绝对目录、常见文件扩展名）；
- 第一人称英文（I/me/my/we/our…）与中文（我/本人/咱们/俺）。

通过时只把连续空白归一成单个空格并 trim。被拦截的 search 会在 inquiry
`steps` 中留下 `query:null, ok:false, error:'query_blocked:<reason>'` 和一条
`inquiry_step_recorded` audit；**不调用 transport、不扣 search 预算**（因为
没有发出去）。这是对“调用即扣”的刻意边界：只有真正调用 transport 的尝试
（包括它失败）才扣；参数非法 / 脱敏拦截不是外部调用。`fetch` 的 URL 过
`validEvidenceUrl`，不走这个 query helper（合法网页 URL 本来就带 scheme/路径）。

## 5. 接线

### 5.1 `src/services/write-service.mjs`（只加相关段）

- `createWriteService` 新增可选 options：`searchTransport`、`fetchTransport`、
  `inquiryBudget`、`dailyAutoInquiryLimit`。
- 用同一 `store` / `now` / `newId` / `policyVersion` 建 `createInquiryService`；
  service 上新增 `beginInquiry`、`recordEvidence`、`curiositySearch`、
  `curiosityFetch`（及 `begin_inquiry` / `record_evidence` /
  `curiosity_search` / `curiosity_fetch` 别名与 `service.inquiryService`）。
- 原有 `openQuestion` / `appraiseAndCommit` / `recordAnchor` / `write` 的语义
  不变；`recordEvidence` 写 `am_evidence` 后，既有 appraise 的
  `listEvidenceForQuestion` 会自然看见（同一 Repository）。

### 5.2 `src/provider/handle.mjs`

- `handle.write({action:'begin_inquiry'|'record_evidence'})` 进同一 gated write
  路由（`request.channelId` 被强制 owner:desk，request 带 ownerId）。
- 非契约私有入口：
  `handle.internal.begin_inquiry` / `.beginInquiry`、
  `.record_evidence` / `.recordEvidence`、
  `.curiosity_search` / `.curiositySearch`、`.curiosity_fetch` / `.curiosityFetch`，
  以及 `.inquiry.{beginInquiry,recordEvidence,search,fetch}` 别名。
  begin/evidence 走 `write` 路由；search/fetch 在 `inquiryStepCall` 重验
  `authorize`、global pause 和 writeService 方法，再转（`opKey` 由调用方给）。
  **review 修复**：`inquiryStepCall` 以 `request.sessionId = args.sessionId`
  回填 gate 验证过的权威 sessionId（覆盖嵌套 request 中的伪造值），脱敏才能
  拦住当前 sessionId 原样出现在 query 里。
- 只对真正产生 MemoryRecord 的 write action 调度 index catch-up；inquiry /
  evidence 不触发索引器。

### 5.3 `src/provider/associative-memory-provider.mjs`

- `createAssociativeMemoryProvider` 把 `searchTransport` / `fetchTransport` /
  `inquiryBudget` / `dailyAutoInquiryLimit` 透传进 `createWriteService`。
- 返回对象新增 `inquiryService`（= `writeService.inquiryService`；自定义
  writeService 无此属性时 null），和已有 `associationService` / `encounterService`
  并列。`manifest.tools` 不改（仍 `['assocmem_touch']`）。

## 6. 审计与留痕

- `am_inquiry.steps`：顺序 `{seq, kind, query, at, ok, error?}`；
  kind 用设计接口的 `web_search` / `web_fetch`（`INQUIRY_STEP_KIND`）；fetch 的
  query 字段是已验证 URL；成功 step 不含 `error`。成功 web_fetch 且 transport
  给了快照回执时该 step 另有 `snapshotHash` / `snapshotRef` / `snapshotProof`
  （服务端记录的 proof，用于 recordEvidence 核实绑定）；未给则无这些字段。
  step 的 `used/seq` 在调 transport 前先预留写盘，完成后只按 seq 合并该步。
- `am_audit`：`inquiry_started`（auto/trigger/questionId，note 无 query 正文）、
  `inquiry_step_recorded`（kind/seq/ok）、`evidence_recorded`（kind/verification）、
  问题/兴趣状态变化分别用 `question_state_changed` /
  `interest_state_changed`。审计 note 只含 id/枚举/数字。
- 无 `am_inquiry_step` 新表：沿用 schema v1.1 的 `am_inquiry.steps` JSON；
  没有新迁移，16 张 canonical 表不变。
- 自动日限只看当日 `am_inquiry` 行（trigger ≠ manual）。不依赖 audit 计数，
  避免回放或 no-op 的审计噪音影响日限。

## 7. 测试（`test/inquiry-service.test.mjs`，15 条；真 Repository `:memory:`）

1. `sanitizeInquiryQuery` 通过干净公共词；herWords / session id / 路径 / 邮箱 /
   密码 / 电话 / 私密词 / URL / 第一人称 / 超长 / 控制字符被拒；URL validator
   正反例。
2. `begin_inquiry` 只 open/parked：新 inquiry 字段、budget/used/steps、
   Q→in_check、I→probing、审计；in_check/answered/retired/重复 → STALE。
3. `begin_inquiry` 缺 opKey / 坏 trigger / policy 不符 / 非 owner channel /
   未知问题 / global pause 均不写；policy 正确的 open 成功。
4. 2 search + 3 fetch 预算、step 序号/kind/query、BUDGET、transport 参数只有
   kind+query/url、不自动生成 Evidence、steps/audit 留痕。
5. **review 回归**：transport 同步重入 search（call 中再 call）—预留先写 used/step，
   外层完成后只按 seq 合并；2 名额下仅 2 次 transport、两个 step 都保留、
   第三次 BUDGET；`used.search===2`、steps seq `[1,2]` 且都 ok。
6. transport 抛错仍扣 used 且 step ok=false；预算用尽 BUDGET 不再调；隐私拦截
   不发 transport、不扣预算但留 step/error。
7. 自动日限（UTC）≤1：manual 不占，interest-gate/revisit 都占；失败 auto 仍占；
   同日第二 auto BUDGET、question 仍 open；跨日 reset。
8. 同 opKey 重放 begin/search/evidence 不重复计数/插行；改 payload → STALE；
   search replay 不再调 transport。
9. record_evidence 校验：缺/坏 url（ftp/javascript/凭据/相对）、空 quote、缺/
   坏 accessedAt、kind、credibility、title/sourceRef、verification 未知 →
   INVALID 且无行；合法 said 保留原文、时区归一、默认值；合法 web；supersedes
   只指向旧 Evidence 且不改旧行；不存在 supersedes → INVALID。
10. **review 回归**：snapshot_verified 由服务端决定——自报 snapshot_verified
    缺/带 hash/ref、kind=said 等都只落 attested 且 snapshot 字段 null；无 fetch
    回执的“made-up”与另一 URL 的合法回执也都不核实；成功 fetch 回执
    （snapshotProof 或 hash+ref 或同 URL）才能 snapshot_verified；对
    attested/strong 两组算 confidence：weak.activeEligible=false、strong=true。
11. 写服务集成（`allowActive:true`）：begin → 2 条 attested → appraise 的 record
    `provisional`；先成功 fetch 拿回执、2 条 snapshot_verified → `active`
    （evidenceIds 2 条）。
12. record_evidence / search 状态守卫：questionId 不匹配、inquiry 不存在、
    question 非 in_check、inquiry done → STALE；非法缺 inquiryId → INVALID；
    无一插 Evidence、无调 transport。
13. provider handle：gated begin（handle.internal 与 handle.write）、两次 search、
    第三次 BUDGET、fetch、record_evidence、manifest 仍仅 assocmem_touch；
    global pause / 错 channel / disabled / release 后 NOT_OWNER 且 transport
    调用数不增。
14. **review 回归**：`allowActive:true` 下经 handle（write 与 internal 两入口）
    自报两条 snapshot_verified、0 次 fetch → 两条都 attested、hash/ref 为 null、
    appraise record 仍 `provisional`（非 active）、transport 0 调用。
15. **review 回归**：handle search 的脱敏上下文——query 含当前 sessionId /
    ownerId / inquiryId / `owner:desk` 都 INVALID；nested `request.sessionId`
    不能覆写 gate 权威 sessionId；被拦不耗预算、不调 transport，干净 query 仍成功。

全量：**`npm test` 553/553 绿**（501 基线 + shared-policy 12 + contradiction 18 +
inquiry-service 15 + bug-hunt-m15-round7 7）。

## 8. 未解 / 边界（不得说成已保证）

- **M0-07 未做，DEC-09 未拍板**：fish 是否有 pre-tool hook 未验证；本轮只有
  provider 自有 `search` / `fetch` 接口的预算/脱敏。fish 原生 `web_search` /
  `web_fetch`（保留工具）**拦不到，不在承诺内**。没有把
  `curiosity_search` / `curiosity_fetch` 加进 `manifest.tools`；是否批准该
  通路仍等 M0-07 / 主人拍板。不能写“全部检索已保证预算/脱敏”。
- **没有真实网络/真实检索**。`searchTransport` / `fetchTransport` 都是注入
  测试缝；没接 fish 或任何外部 provider，无超时、无响应大小限制、无异步
  适配、无重试策略。transport 必须同步（Promise 会按失败 step 记）。
- **脱敏是基本规则**（`sanitizeInquiryQuery`），不是分类器。可能漏掉不含
  上述模式的私密信息；对这样的 query，本层只保证“模式命中就 fail-closed”与
  “不把 herWords/sessionId 等直接带上”，不保证完全匿名。它还以 `trigger` /
  调用方给的 context 为准。
- **“逐字 quote” 与 snapshot 证明**：本地只验 quote 非空并原样保存，无法比对
  页面内容。snapshot_verified 现在只认本 inquiry 成功 web_fetch step 的注入
  transport 回执 / 服务端签发 proof（不再认调用方自报），但回执本身仍来自
  注入 fetchTransport 的测试缝，不能证明真实网页；真实快照抓取、hash 生成与
  验证接线等 M0-07。
- **自动 inquiry 口径**：当前按 `trigger !== 'manual'` 计自动日限（`revisit`
  也计），设计原文只写“自动 inquiry”；`manual` 是唯一明示豁免。若主人认为
  `revisit` 应算手动，需要后续改口径。
- **预算用尽 / 失败后的 Q 状态**：本层只返 `BUDGET` / 留 step，不自动把
  question 转 `parked` 或设 `nextReviewAt`（该默认/策略未定，留给 appraise /
  provider 编排）；不自动把 inquiry 置 `failed` / `done`。
- **状态层权限边界**：service 的直接调用者是受信层；真正的 Session Gate /
  enabled / paused / sessions / owner:desk / global pause 由 handle 入口验证。
  直接调 service 的调用方需要自己保证这一点（与 write-service 的既有约定
  相同）。
- 未把 M15-09 记成 M15-11 gate 已过；未改任务清单 / 未改 schema / 未动
  contradiction、shared/session、recall、indexer 等并行工作。

## 9. 第三轮 review / round7 修复（2026-12-27）

独立 review 判“先修”的 3 个 M15-09 问题已修，回归在
`test/inquiry-service.test.mjs`（12 → 15 条）与官方
`test/bug-hunt-m15-round7.test.mjs`（7 条）里。

1. **高 — recordEvidence 不再信调用方自报 snapshot_verified。**
   - 旧：`recordEvidence` 取 request.verification/hash/ref，两个自报即让
     allowActive 的 appraise 到 active 0.7，0 次 transport。
   - 新：成功 `web_fetch` 只有 transport 返回 `snapshot:{hash,ref}`（或顶层
     snapshotHash/snapshotRef）时，服务才在该 step 记录这两个值并签发
     `snapshotProof`；`recordEvidence` 只接受**同一 inquiry** 的成功 fetch
     step（proof / 同 URL 的 hash+ref / 同 URL 已核实 fetch）才可
     `snapshot_verified`，hash/ref 取服务端记录值。否则一律
     `attested_by_her`，自报未证实的 snapshot 字段落 null，confidence
     `activeEligible=false`。`test/inquiry-service.test.mjs` #10/#14 覆盖：
     自报 5 种伪造（含 kind=said、空 hash）+ 伪造 hash/ref、另一 URL 的合法
     回执不能核实；**经 handle.write 与 handle.internal 两条路各写一条伪造
     snapshot_verified、0 fetch，appraise record 仍 provisional**。
   - 旧测试里“无 transport 自报两条 snapshot_verified → active”的断言已改为
     “先成功 fetch 回执 → snapshot_verified → active”；#9 的旧
     “自报 snapshot_verified 缺 hash → INVALID”改为“自报 → attested”。
2. **中 — handle 不再丢权威 sessionId 给脱敏。**
   - `handle.mjs` 的 `inquiryStepCall` 现在在 `requestOf(args)` 后显式
     `request.sessionId = args.sessionId`（Session Gate 刚验过的权威值，
     覆盖调用方 nested request 里的伪造值），并已有 ownerId/channelId/
     inquiryId 参与 `sanitizeInquiryQuery`。query 含当前 sessionId、ownerId、
     inquiryId、`owner:desk` 都 INVALID、transport 0 调用；被拦不扣预算。
     #15 + round7 r7-1 覆盖。
3. **中 — transport 同步重入不再超发/丢 step。**
   - `doStep` 现在在**调用 transport 之前**于同一事务写入
     `used+1` 与占位 step（seq）；transport 返回后只重读当前 inquiry、按 seq
     替换/补该步的 ok/error/snapshot 字段，不再写旧 used/旧 steps。
     同步重入读到预留后的行，拿下一个 seq 和剩余额度；外层完成后合并不会
     覆盖内层。2 search 预算下只有 2 次 transport、steps 两条均保留、
     第三次 BUDGET；#5 + round7 r7-2 覆盖。

复跑：`test/inquiry-service.test.mjs` 15/15；`test/bug-hunt-m15-round7.test.mjs`
7/7（r7-1、r7-2 已由红转绿；其余 5 条为 M15-10/shared 并行修复）；全量
**553/553**（`fail 0`、`skipped 0`）。

仍未解：注入的 fetchTransport 快照回执只是 M0-07 的测试缝，不是真实网页
抓取/独立哈希证明；本地层现在只关闭“调用方自报核实”的绕过，不能宣称真实
快照已验收。`trigger` 仍由调用方给（`manual` 自报可免日限）的权威来源问题
也仍需 M0-07/上层接线，本报告 §8 的其它边界不变。
