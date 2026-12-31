# M1-05 — Recall + Projection 小组报告（round2 审查 + round3 bug hunt 修复后）

- 日期：2026-12-27（Asia/Shanghai）
- 执行：m1-recall-lead（delegation depth 已满，无下级工具，独立完成）
- 最新结果：`npm test` **324 / 324 pass**（本组 29 项 = recall 14 + projection 10 + projection-wiring 5）。
- 本轮修改范围：`src/services/recall-service.mjs`、`src/services/projection.mjs`、
  `src/provider/{handle,associative-memory-provider}.mjs`、新增 `src/provider/projection-runtime.mjs`、
  本组测试（含 `test/projection-wiring.test.mjs`）、`test/provider-handle.test.mjs` 的 50 次
  recall 测试、`README.md` 的过期测试数/模块说明、本报告。未改 core/storage/migrations/contract。

## 本轮修复（对应 `design/m1-round2-review.md` 与 `design/bug-hunt-m1-round3.md`）

1. **R2-M1-05-A / 缺失验收：Projection 接到生产路径。**
   - 新增 `src/provider/projection-runtime.mjs`：`createProjectionRuntime({recallPort, sanitizeMemory})`，
     按 sessionId 持有 `turnState`（只在 handle 闭包内存；新 turnId 重置、releaseSession reset、
     dispose clear），调 read-only recall 后调用 `createProjection().project(...)`。
   - `handle.internal.projectForStep(payload)` / `projectionForStep`（非契约、不可枚举、与
     Session Gate 和全局暂停一致的门）：每次 `gate.authorize` → `isGlobalAutoPaused` 检查 →
     recall → project；传入 fish step payload 且没有显式 context 时，调用
     `descriptor.contextForStep(payload)` 取 `{channelId, projection}`。
   - 真实产出投影注入：`out.text` 以 `[associative-memory-provider:clue]` 开头，带记录 id / 来源 /
     原文短引 / 不确定；空候选时 `text === ''`（不要注入）。fish 1.3.5 没有 provider 注入的
     handle 方法（只有 `recall` 的 files 路径）；这里用评审允许的“可选 handle 路径”作为生产入口。
   - `test/projection-wiring.test.mjs`：经真实 `createAssociativeMemoryProvider → registerConsumer →
     bindSession → handle.internal.projectForStep` 测了 clue、≤1 question、同轮去重、新轮重置、
     contextForStep、gate、release 拒绝；**50 次投影走真实 handle 路径**，整行 record /
     am_touch / am_audit / am_meta 全部不变（`lastTouchedAt` / `touchCount` / `curiosityState`）。
2. **R2-M1-05-B：timeout 已接。** `createAssociativeMemoryProvider` 新增
   `recallTimeoutMs`（缺省 `DEFAULT_RECALL_TIMEOUT_MS = 500`）与可注入 `recallClock`，
   经 `recallBridge.serviceOptions` 传 `timeoutMs` / `clock` 给 recall-service。
   `test/projection-wiring.test.mjs` 用真实 provider + 递增 clock 验证 `handle.recall`
   超时后返回空 `UNAVAILABLE`。
3. **R2-M1-05-C / R3-F3：maxChars 预算漏 header 后 `\n`。** `used` 从
   `headerText.length + 1` 起算，`clues` 与 `text` 一致；恰好 `header+line` 放不下（clues 0），
   +1 才放得下。
4. **R2-M1-05-D：id 去重裸子串。** `projection.sections/context` 的文本扫描改用 token 边界
   （`scanHasId`：`rec_10` 不会挡 `rec_1`，反之亦然）；问题同题文本比较改 whitespace-insensitive
   （`scanHasText`）。
5. **R3-F4：maxRecords 不计 callback。** hits 与 callbacks 共用 `recordCount`，`maxRecords:0`
   不再投 callback；`maxRecords` 上限内 callback 也占数。
6. **R3-F5：callback 可直投被禁 record。** projection 每条 record 先过基本硬过滤
   （`state ∈ {active,provisional}`、`paused !== true`、scope 若存在须 `owner:desk`）；
   **callbacks 没有调用方 `recordFilter` 时一律不投（fail-closed）**。`recordFilter`
   可放 `createProjection` option 或单次 `project({recordFilter})`；生产入口只喂 recall 已过滤
   的 hits，当前没有 callback 生产来源。`recordFilter` 可按需接 DoNotMention/到期等
   完整硬过滤（M15-07 接上 association/callback 时使用）。
7. **R3-F1：DoNotMention 漏 gaps。** `gaps` 改在 DNM matcher 之后构建；`dnm.blocksQuestion(question)`
   （term 命中 question.text / herWords / gap.missing）为真时该 question 的 gaps 不返回。
8. **R3-F2：now 非法时时间过滤 fail-open。** `currentMs() === null` 时 recall 抛错→
   `emptyResult(UNAVAILABLE)`，read 返回 null；`timeValid` 对单条 record 的非法
   validFrom/validTo/expiresAt fail-closed（不再当作“无此界”）；now 仍是 null 也 fail-closed。
9. **R2-M1-05-E / 测试质量：provider-handle 的 50 次 recall。** 该测试改为
   `providerOptions: { recallPort: null }`（懒发现真 recall-service，不用 EMPTY_RECALL_PORT），
   query 改成 seed 的“渡鸦”，`await` 并断言 `hits.length >= 1` 且命中 seed record。
10. **README 过期说明更新**：测试数 324、M1 当前实现/文件说明；其余历史 M1-01 段落保留。

## 交付文件

| 文件 | 内容 |
|---|---|
| `src/services/recall-service.mjs` | 只读 Recall Router：lexical scan、状态/暂停/scope/DoNotMention 硬过滤、mode 加权、OpenQuestion 候选、`files/errors` 映射、`read`；M1-06 的全局暂停/tombstone 接入保留 |
| `src/services/projection.mjs` | Context Projection：sanitizeMemory 复用 + fallback、id/source/uncertainty/quote、每轮 ≤1 open question、同轮去重、callback 配额、记录硬过滤、turn-scope state（不落库） |
| `src/provider/projection-runtime.mjs` | 生产 wiring：per-session per-turn state、recall→project、reset/clear、真实 handle 注入入口的 runtime |
| `src/provider/handle.mjs` | 新增 `handle.internal.projectForStep` / `projectionForStep`（gate + global pause + descriptor.contextForStep）；release/dispose 清 turn state |
| `src/provider/associative-memory-provider.mjs` | recall 超时默认/选项透传（`recallTimeoutMs`、`recallClock`）与既有 sanitize/authorize/isEnabled/isPaused serviceOptions |
| `test/recall.test.mjs` | 14 tests：形状、过滤、DoNotMention、暂停/权限、dormant、mode、50 次只读、question/gaps、read、空集/异常/超时、provider handle 接线 |
| `test/projection.test.mjs` | 10 tests：线索字段、截断、去重、问题配额、callback 配额/失败关闭、id 边界、sanitize、空输入、50 次投影只读 |
| `test/projection-wiring.test.mjs` | 5 tests：真实 handle.internal.projectForStep 投影、contextForStep/sections 去重、gate、50 次投影只读、provider 超时透传 |
| `test/provider-handle.test.mjs` | 50 次 recall 测试改为真命中；await + hits≥1 |
| `design/m1-05-recall-report.md` | 本报告 |

Repository 不需要新增查询方法：仍用现有 `findRecords({})`、`getRecord(id)`、
`findDoNotMentions({})`、`findQuestions({})`、`getQuestion(id)`。

## 接口

```js
const recall = createRecallService({
  store,                // Repository 读方法
  now,                  // 可选 () => Time | Time
  authorize,            // 可选；缺省 sessionId 非空 + channelId === 'owner:desk'
  sanitizeMemory, isPaused, isEnabled,
  timeoutMs, clock,     // 可选；扫描超预算 → 空 UNAVAILABLE，不阻塞
});
recall.recall({ sessionId, context?, channelId?, query?, topK?, mode?, questionId?,
                clues?: { herWords?, entities?, timeRange? }, strongCue? })
// { ok, hits:[{record, matchedWhy, score, relevance, matchedTerms, dormant, ...}],
//   files, errors, gaps, questions:[{question, score, matchedWhy}], mode, topK, candidateCount? }
recall.read({ sessionId, context?, id })
// {ref:{id}, body, title, record, clue, source, uncertainty} | null
```

```js
// 纯函数投影（provider 内部也可直接用）
createProjection({ sanitizeMemory, maxChars = 1200, maxRecords, recordFilter })
  .project({ hits, questions, callbacks, mode, turnId, projection, turnState,
             maxChars?, maxRecords?, maxQuestions?, recordFilter? })
// → { ok, mode, turnId, clues, text, state, shownRecordIds, shownQuestionIds, errors, truncated }

// 生产入口（非 fish 契约的 provider-private handle path）
await handle.internal.projectForStep({
  sessionId, context?, query?, mode?, turnId, projection?, clues?, questionId?,
  topK?, strongCue?, maxChars?, maxRecords?, maxQuestions?, callbacks?,
})
// → 与 project() 相同的投影 outcome；out.text 是带 provider 标记的注入块
```

- 生产路径：`gate.authorize(sessionId, context)` → `isGlobalAutoPaused` → `recallBridge.recall`（懒发现
  recall-service，带 sanitizeMemory / authorize / timeoutMs 等 serviceOptions）→
  `createProjection().project(hits, questions, ... turnState)`。**turnState 只存在于 handle
  闭包中的 Map<sessionId,{turnId,state}>**：同 turnId 复用，新 turnId 重置，releaseSession 删
  该 session，dispose 清空。**不写任何 record / touch / audit / meta / lastShownTurnId。**
- 没有显式 context 时，handle 会调用 `descriptor.contextForStep(payload)` 取 `{channelId, projection}`；
  当前 fish 1.3.5 没有向自定义 provider 注入 prompt 的 handle 方法（只有 recall 的 files 路径）。
  所以该可选 handle 路径是把投影接到真实 provider/handle 的入口；`out.text === ''` 时不要注入。

## 实现口径（含本轮修复）

- **硬过滤**：`state ∈ {active, provisional}`；`paused === true` 排除；`scope` 必须等于当前
  channel（`owner:desk`）；`validFrom > now`／`validTo <= now`／`expiresAt <= now` 排除；
  DoNotMention 硬过滤；`now` 不可解析或 record 时间字段非法 → fail-closed；tombstone 过滤保留。
- **DoNotMention**：`state=active`、无 `revokedAt`、未过 `expiresAt`。scope 命中 `owner:desk` /
  `channel:<id>` / session id / `session:<id>` / 字面 `session` / `*|all|global`；target
  `record` 命中 id；target `term` 做 gist/herWords（问题另加 text/herWords/gap）子串命中。
  作用于 recall 的 hits / questions / **gaps** 与 read；过期或撤销后恢复可见，record 始终在。
- **权限**：缺省 `sessionId` 非空且 `context.channelId ?? channelId === 'owner:desk'`；
  传 `authorize` 时以它为准（provider 的 Session Gate 是权威）；另有可选 isPaused/isEnabled。
  M1-06 的 `am_meta 'control.global_paused'` 也由 recall-service 读（isGlobalAutoPaused）。
  拒绝返回 NOT_OWNER 空结果、不读 store；内部异常/超时返回 UNAVAILABLE 空结果、不 throw。
- **mode**：`companion|task|mixed`，缺省/未知 → mixed；只乘 `MODE_AFFINITY`：
  companion shared 1.25/self 1.15/world 1.05/task 0.6；task task 1.25/world 1.15/shared 0.8/self 0.7；
  mixed task 1.1/shared 1.1/self 1.0/world 1.0。不改 record。
- **排序**：relevance = 命中词权重和 / 全部词权重（CJK bigram + 原词 + 拉丁词；entities 2.2）
  → `(0.60·relevance + 0.22·importance + 0.18·retrievalStrength) × modeAffinity
  × (dormant ? 0.3 : 1) (+0.03 timeRange 命中)`；同分 retrievalStrength↓ → importance↓ →
  createdAt↑ → id↑。无 FTS/embedding 依赖。
- **dormant**：`entry=curiosity && curiosityState=dormant` 默认不召回；强线索 = `strongCue===true` /
  entities 命中 / ≥3 个线索词且 relevance≥0.5；低优先（×0.3），不改 curiosityState/lastTouchedAt/touchCount。
- **OpenQuestion**：state=open、排除当前 questionId、可用 cue 词过滤；按
  expectedInfoGain×learnability÷(cost.queries+cost.fetches+1) 排序；缺字段 score=null 排后。
- **topK**：缺省 5；0..50 夹取，非法回退 5。fish brief 的 8 正常。
- **Projection**：文本头 `[associative-memory-provider:clue]`，不出现 `fish:cue`；每条 clue 有 id、
  source、uncertainty、quote、matchedWhy；sanitizeMemory（失败回退内置）；同轮去重；
  每轮 ≤1 open question（`lastShownTurnId===turnId` 也跳）；callback 配额 task=0 / mixed|companion≤1；
  `maxChars` 含 header + join 换行；`maxRecords` 同管 hits+callbacks；`recordFilter` 可选、callbacks
  无 recordFilter 一律 fail-closed；基本 state/paused/scope 硬过滤；`truncated` 标出截断。
- **只读验收**：本组服务只调用 store 读方法、不调用 curiosity_touch；50 次 recall、50 次投影、
  50 次真实 handle 投影之后，整行 record、am_touch、am_audit、am_meta 不变。

## 验收 ↔ 测试

| 验收项 | 测试 |
|---|---|
| hits(record+matchedWhy)/gaps/files/errors、topK | recall #1 |
| 状态/暂停/scope/到期过滤，不改 record | recall #2 |
| DoNotMention record/term、撤销/过期/scope；gaps 也过滤 | recall #3、#4；round3 R3-F1 |
| 非 owner:desk / 缺 session / authorize 拒绝且不读 store | recall #5 |
| dormant 默认不召回；强 cue 低优先、不改状态 | recall #6 |
| mode 只改排序（task↔companion 翻转） | recall #7 |
| 50 次 recall 不改三字段（整行/审计/触达/元数据） | recall #8 |
| questionId→gaps、问题候选排序 | recall #9 |
| read 按 id / fish 形状 / 同硬过滤 / dormant 可显式读 | recall #10 |
| 空候选、空 query、null 请求、store 抛错 | recall #11 |
| 超时预算 → 空 UNAVAILABLE（service 级） | recall #12 |
| cue 词法（CJK bigram + entity）、timeRange 仅加分 | recall #13 |
| provider handle 懒发现接线（recall/read 真命中） | recall #14 + provider-recall-wiring.test.mjs |
| 投影 clue 字段/标记、截断、去重、配额、sanitize、空输入、50 次投影只读 | projection #1–#10 |
| **生产路径**：handle.internal.projectForStep、contextForStep、gate、50 次投影只读、超时透传 | projection-wiring #1–#5 |
| maxChars 换行边界 | round3 R3-F3 |
| maxRecords 约束 callback | round3 R3-F4 + projection 新测 |
| callback fail-closed / state / paused / scope | round3 R3-F5 + projection 新测 |
| id token 边界（rec_10 不挡 rec_1） | projection 新测 |
| now 非法 fail-closed | round3 R3-F2 |

## 证据

- 本组：`node --test --test-concurrency=1 --test-isolation=none test/recall.test.mjs
  test/projection.test.mjs test/projection-wiring.test.mjs` → **29 tests / 29 pass**
  （recall 14 + projection 10 + projection-wiring 5）。
- `npm test`（全部落盘后）→ **tests 324 / pass 324 / fail 0 / skipped 0**。
- `test/bug-hunt-round3.test.mjs` → 5/5 pass（R3-F1…F5 全绿）。
- provider 组 `test/provider-recall-wiring.test.mjs` 2 项通过；本组 `test/recall.test.mjs`
  的 provider handle wiring 也通过；`handle.internal.projectForStep` 路径另有 5 项。
- 独立 probe：真 `Repository`（in-memory）→ `createAssociativeMemoryProvider` → `registerConsumer` →
  `bindSession({channelId:'owner:desk'})` → `handle.recall({query:'渡鸦',topK:5})` →
  hits=1/files=1/errors=[]；`handle.read` 得 `{ref:{id}}`；未绑定 session → NOT_OWNER；
  `repo.findTouches({}).length === 0`；`provider.__debug().recall.portReady === true`。

## 未解 / 交给后续（不是 M1-05 阻塞项）

1. **Mode Router (M15-04)**：本层接受 `request.mode` / `context.mode`，但 provider handle
   仍不传 mode 分类（fish 入参无此字段），未传时默认 mixed。按意图判 mode 的路由器未做。
2. **FTS / embedding / AssociationEdge 一步联想（M15-03/04）**：未做；现为全表 lexical scan。
   `projection.project` 的 callbacks 入口需要调用方提供 recordFilter 才能放行。
3. **强线索**是确定性启发（strongCue / entities / ≥3 词覆盖 ≥0.5），没有学习式分类器。
4. **DoNotMention 全路径（M15-07）**：recall/read/gaps/questions 已硬过滤；projection 的
   hits 只接受 recall 已过滤的候选，callbacks 无 recordFilter 则 fail-closed。associations
   与 callback 的生产来源未做。
5. **全局暂停**：M1-06 的 `am_meta control.global_paused` 已由 recall-service 读取并在
   handle 侧二次检查；`isPaused`/`isEnabled` 可选回调仍在。record 级 paused 已过滤。
6. **lastShownTurnId 从不在本层写**（turn-scope only）；同轮续步通过 handle.internal 的
   in-memory turnState 复用，新 turnId / release / dispose 重置；不落长期。
7. **read 返回额外字段**（record/clue/source/uncertainty）——fish 只读 ref/body/title。
8. **未做**任何真实数据 / 真实 profile / 网络调用；全部测试用 in-memory SQLite 或 fake store。
