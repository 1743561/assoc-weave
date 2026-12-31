# associative-memory 独立 bug hunt · round 3（M1-03 provider / M1-05 recall+projection）

日期：2026-12-27。角色：独立 bug 猎人。范围仅本轮新代码：
`src/provider/*.mjs`、`src/services/recall-service.mjs`、`src/services/projection.mjs` 及
`test/provider*`、`recall*`、`projection*`；另读了 M1-03／M1-05 任务行与两份 builder 报告。
**没有改任何现有 source / test / package**；只新增本报告和 `test/bug-hunt-round3.test.mjs`。

## 0. 基线 / 本轮计数

- 加 round3 repro **之前**：`npm test`（`node --test --test-concurrency=1 --test-isolation=none`）
  = **tests 282 / pass 282 / fail 0 / skipped 0**，确认 builder 自报属实。
- 加 `test/bug-hunt-round3.test.mjs` 的 5 条（断言设计要求、当前全红）后：
  **tests 287 / pass 282 / fail 5**。5 条失败全部来自 round3 文件；isolation 静态检查仍通过。
- 282 的组成实测：bug-hunt-round2 5 + confidence 35 + contract 15 + encounter 25 +
  idempotency 18 + isolation 6 + lifecycle 52 + projection 8 + provider-handle 14 +
  provider-recall-wiring 2 + provider-session-gate 9 + recall 14 + repository 15 +
  schema 17 + write-gates 19 + write-service 28 = 282。无重复计数、无 skip/todo。
- 单跑复现：`node --test --test-concurrency=1 --test-isolation=none test/bug-hunt-round3.test.mjs`
  → 5 fail（全为 R3-F1…F5）。所有 DB 都是 `:memory:`，未写盘。

## 1. 发现（按严重度；**无高危/重大**）

### R3-F1【中】DoNotMention 漏了 `questionId` 的 `gaps` 输出：禁词仍从 recall 返回
- 位置：`src/services/recall-service.mjs:482-499`（`recallAuthorized`）。
  `question = store.getQuestion(request.questionId)` → 立刻 `gaps.push(missing.trim())`
  （:489-491）；构造 `dnm` 匹配器在其后（:496-499）且**只**用在 `passesHardFilters` /
  `blocksQuestion`，从未过滤已生成的 `gaps`，最后 `return { gaps }`（:601-611）。
- 证据（R3-F1，真 Repository + 真 recall）：插入 question（gap.missing=
  “渡鸦的记忆能维持多久”）+ active DoNotMention `{scope:'owner:desk', target:{kind:'term',ref:'渡鸦'}}`，
  `recall.recall({sessionId, context:{channelId:'owner:desk'}, questionId:q.id})`
  → `questions: []`（候选本身确实被过滤）、`hits: []`，但
  **`gaps: ['渡鸦的记忆能维持多久']`**。`read` 也是同一匹配器，没问题。
- 违背：设计 v1.1 `:249` / `:408`、architecture `:22`：DoNotMention 对 `read`/`recall`/
  Context Projection **全路径硬过滤**，优先于相关性与 mode。gaps 是 recall 的正式输出
  （M1-05 任务行也写“recall 返回 hits 与 gaps”）。
- 说明：fish 1.3.5 自己的 `handle.recall` 调用点目前只传 query/topK，不传 questionId；但
  `recall-service` 的公开入参与 `handle.recall` 透传都支持 questionId（provider 内部 / 后续
  M1.5 会用），并且这是明确承诺的禁提边界。**不是旧问题**。
- 建议：在取 gaps 前先对 question 用 `dnm.blocksQuestion(question)`（以及必要时按 DNM term
  过滤每个 gap 字符串）；或把 gaps 生成移到 matcher 之后。加“term 覆盖 gap → gaps=[]”。

### R3-F2【低】`now` 不可读时时间过滤整体 fail-open：过期/未生效 record 被召回
- 位置：`src/services/recall-service.mjs:366-373` `currentMs()` 对 `toEpochMs` 的异常
  `catch → return null`；`timeValid()` `:214-215`：`if (nowMs === null) return true;`。
  `read` 同样（:652-658）。`activeDoNotMentions` 在 nowMs===null 时也跳过 expiresAt
  （:263-265，方向是过度保留 DNM，不泄露）。
- 证据（R3-F2）：record `expiresAt: '2026-12-26T00:00:00.000Z'`，`now: () => 'not-a-time'`
  → `recall(...query '渡鸦')` 返回 `ok:true, hits.length===1`；`read(id)` 也返回该 record。
  `now` 抛错同理（currentMs catch）。
- 违背：任务／报告的口径是“过期/未生效过滤是硬过滤”“内部异常/超时 → 空 UNAVAILABLE，不
  throw”。时间不可判定时应 fail-closed（UNAVAILABLE），而不是把 expiresAt 当不存在。
- 建议：`currentMs()` 返回 null 时让 recall/read 走 `emptyResult(UNAVAILABLE)` / null（读
  isAuthorized 之后再判）；单条 record 的时间字段非法时对该条 fail-closed。

### R3-F3【低】projection `maxChars` 预算漏算 header 与首条 clue 之间的换行：线索已入 `clues` 但注入文本被截断
- 位置：`src/services/projection.mjs:335`（`used = headerText.length`）、`:337-348`
  `addClue`（首条 `needed = line.length`，没有 `+1`；后续才有 `+1`），`:412` 真正拼装时
  是 `[headerText, ...lines].join('\n')`，`:422` 再 `clipText(text, maxChars)`。
- 证据（R3-F3）：真 `buildRecordClue`/`clueLine`，record 默认 gist/herWords；
  `header.length=49`，`line.length=106`，总预算 155 时：`out.clues.length===1`、
  `out.truncated===true`、`out.text.length===155` 但尾部只剩
  `…（confidence 0.5；尚未核…`（完整行尾是 `尚未核实）`），即结构化的 clue 与注入文本不一致。
  `maxChars=156` 才完整。修复前 `addClue` 应在首条也计入 join 的 1 个换行（或拼前缀时预算）。
- 影响：用户设的硬上限没被突破（clipText 兜底），但“线索被展示”的判定与实际注入内容不同，
  且 `truncated` 的语义（少放/不放）与 `clues` 不一致。`maxChars` 含头部的承诺只在字面
  上限上成立。

### R3-F4【低】`maxRecords` 不约束 callback clue：`maxRecords:0` 仍会投 1 条
- 位置：`src/services/projection.mjs:352-366` 只为 `hits` 计数 `recordCount`；
  callbacks 路径 `:389-410` 完全不看 `maxRecords`（`addClue` 只看 maxChars）。
- 证据（R3-F4）：`createProjection().project({mode:'companion', callbacks:[{record}],
  turnId:'x', maxRecords:0})` → `clues.length===1`、kind callback、text 非空。
- 影响：调用方用 maxRecords 限“单次最多投多少条记忆线索”时可被 callback 顶掉（每轮还会
  额外占 1 条 callback 配额）。建议 recordCount 共用，或把 maxRecords 定义为总数并写清。

### R3-F5【低／边界，builder 报告自陈归 M15-07】Context Projection 没有 DoNotMention / 状态 / paused 硬过滤，raw callbacks 可直投
- 位置：`src/services/projection.mjs:351-410` `project` 对 `hits` / `questions` / `callbacks`
  原样采用，`buildRecordClue` 无 state/paused/DNM 检查；模块不接 store（设计依赖的过滤在
  recall 里）。`callbacks` 目前还没有生产调用方，但这是 M1-05 新模块的公开入口。
- 证据（R3-F5，真 Repository）：record `rec_r3_dnm` 被 active DoNotMention(record target)
  后，`recall` 不返回它；但 `project({mode:'companion', callbacks:[{record: hidden}],
  turnId:'x'})` → `clues.length===1`，text 含 gist。同理，把 `state:'retracted'` 或
  `paused:true` 的 record 当 hit/callback 传进来也会被投。
- 说明：M1-05 report 已写明“projection 假定收到 recall 过滤后的候选，association/callback
  全路径属 M15-07”；故我把它列边界而非新重大。但设计 v1.1 `:249`、architecture `:22`
  明确 Context Projection 是 DNM 全路径；建议 entry 至少校验 `record.state ∈
  {active, provisional}` / `paused !== true` /（可选）传入已过滤的 DoNotMention matcher，
  或在接口上标注“必须喂过 recall 过滤”。
- 另（不单列）`projection` 的 `prior.includes(normalizeScan(record.id))` 是子串匹配：
  若 projection 文本里有 `rec_10`，`rec_1` 会被当已展示（测试用 id 会出现）；低危误跳过。

## 2. 读了但**不是** bug（对 lead 重点问题的答复）

- **Gate**：`bindSession` 要 `context.channelId === owner:desk` 且 ledger 同一 channel、ownsSession、
  sessions 有该 id、未 paused；group/private/session/other-owner、无 channel、`owner:desk/../group`
  都 `NOT_OWNER`；owner:desk 会话被伪装成 group 也被 ledger 挡；空 sessionId 拒。
  `authorize` 每次重验 enabled/paused/bound/ownsSession/sessions/ledger channel/bound=ledger
  （先 bind 后 ledger 改 channel → 拒）；release/dispose 后 recall/read/write/update/project/
  ingest/consolidate 全拒，dispose 幂等、gate 状态 final。descriptor 缺 19 个 key 之一即 throw
  且不建 handle。handle 方法是闭包，不依赖 this；`Object.keys(handle).filter(fn)` 正好 11。
  **bind 不查 isEnabled 是 stub 同款、报告已注明（“允许 owner 确认前先绑”）；不算 bug。**
  `authorize` 在 context.channelId 缺失时允许（只查 ledger）是 stub 同款测试明确固化的行为；
  channel 的权威是 ledger，不是调用方 context，所以不构成提权。
- **handle**：status 同步且仅 connected；dispose/close 后 connected=false；provider close 只
  关闭自己用 databasePath 开的 repo（caller 的 repo 仍 open），再 registerConsumer throw。
  registerConsumer 失败（descriptor throw）发生在注册计数／建 handle 前，无半成品。write 只
  强制 channelId 为 owner:desk 后进 write-service 的三条 action；`writeService.write` 的
  entry 路由也会回到同一 appraise/anchor gate，未发现 curious/herWords 绕过或第二写通道；
  `handle.internal.*` 走同一 `write` 且先 authorize。`recall/read` 都是 authorize 在端口之前，
  失败不触 store。
  **跨 session 读**：owner:desk 是同一共享记忆库，record 无 per-session 字段（只有 scope=
  owner:desk）；session A 读 owner:desk 的 B record 是 M1-05 的设计（sessionId 只用于
  DoNotMention scope 匹配），不是泄露。**hits 带完整 record**是设计 §4.3 的 recall 返回形状
  （`Array<{record:MemoryRecord; matchedWhy}>`），不是意外外泄。
- **recall**：50 次真 recall 的测试（`test/recall.test.mjs:378-422`）确实有 hits（‘渡鸦 能记多久’
  并按 topK 断言 ≥1），前后整行 deepEqual、touches/audits/meta 不变——这是有效覆盖。
  state 过滤 active/provisional；paused=true；scope=channel；validFrom/validTo/expiresAt；
  DNM term+record 对 hits / read / question candidate 生效（除 R3-F1 gaps 与 F5 projection）。
  全局 isPaused/isEnabled 回调 → NOT_OWNER；dormant 默认排除、强 cue ×0.3 且不改状态；mode
  仅 modeAffinity 加权（实测 task/companion 首条翻转）；topK 0..50 夹取、负数回退 5；
  questionId 缺 cue 用 question；并发调用无共享可变状态（deadline 每调一次新建）。
  `currentMs` 的 null 是 R3-F2；`scope === undefined` 被当 owner:desk（`recall-service.mjs:311`）
  是 fail-open 的加固点（真 Repository 有 NOT NULL，仓库路径不会出现；fake/旧数据才会）。
  `activeDoNotMentions` 把 `state === undefined` 当 active、DNM scope 缺省 false 等也同属
  “坏数据”边界，不单列。
- **只读**：读过 recall 的两个文件里没有 store 写调用；`findRecords` 等是只读。50 次
  `projection` 的验收（`test/projection.test.mjs:317-386`）只对 repo 做 findRecords，
  不调用任何写方法，只读证明偏弱但结论成立（该模块没有 I/O）。`lastShownTurnId` 从不写。

## 3. 测试质量观察（不是新 bug）

- **`test/provider-handle.test.mjs:677-701` 的 “50 recalls” 是空转**：`seedOneRecord()` 得到的
  record gist/herWords 都不含 `潮汐`，循环里 query 固定 `'潮汐'`（:689），所以 50 次全是
  `hits: []`；只断言了 `res.ok===true`。它证明不了“展示过 hit 后没 touch”。不过
  `test/recall.test.mjs:378-422` 与 `test/provider-recall-wiring.test.mjs:127-137` 用了能命中的
  query，整体验收仍有真覆盖。建议把 provider 这条的 query 改成 seed 的 `渡鸦` 并断言
  `hits.length>=1`。
- provider-handle 的 `EMPTY_RECALL_PORT` 注入让大部分测试与 M1-05 解耦；真正接线的 2 条在
  provider-recall-wiring（真 Repository + 懒发现）。旧测试都 import 真 source；未见
  assert.ok(true) 空转。contract 测试仍会因缺真实 contract 默认失败（沿用）。
- 新增 repro 用真 `Repository(':memory:')` 和真 recall/projection 实现，非 stub。
- README 仍停在 M0/M1-01 范围（“没有 Repository／业务写入”），是文档 stale，不是新代码 bug；
  本轮不占 finding。

## 4. 建议修复顺序

1. R3-F1（DoNotMention gaps，功能/隐私承诺；改动小）。
2. R3-F2（clock 失败 fail-open；改动小）；R3-F3 / R3-F4（纯预算）。
3. R3-F5 的接口边界（至少 validate state/paused；DNM 需设计 decide 是传 matcher 还是要求
   候选已过滤）。
