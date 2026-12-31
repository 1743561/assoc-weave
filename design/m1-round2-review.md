# associative-memory 独立审查 · round 2（M1-03 / M1-05）

- 日期：2026-12-27（Asia/Shanghai）
- 角色：独立审查者（只读代码；仅新增本报告，未改 source/test/package）
- 范围：`src/provider/*`、`src/services/recall-service.mjs`、`src/services/projection.mjs`、
  `test/provider-*.test.mjs`、`test/recall.test.mjs`、`test/projection.test.mjs`，对照
  `../design/associative-memory-tasks-v1.0.md` M1-03/M1-05 与 design/architecture 的 gate、接口、projection、验收。
- 结论：**先修**。M1-03 的 provider/gate 与 M1-05 的 recall 服务可交付；
  **M1-05 的 Projection 没有任何生产调用方**，“每轮 ≤1 条 / 同轮去重 / 注入不减 touch”
  只是在纯函数测试里成立，不能据此把 M1-05 记为完整完成。其余为低危与测试质量问题。

## 0. 测试基线（亲跑）

- Node v24.22.2，`npm test`：**tests 282 / pass 282 / fail 0 / skipped 0**（1.6s）。
- 排除 5 个新测试文件（provider-session-gate / provider-handle / provider-recall-wiring /
  recall / projection）另跑旧套件：**235 / 235 pass**，旧测全绿。
- 新测单独各跑：9 + 14 + 2 + 14 + 8 = 47，全 pass。
- 真实 `lib/memory-contract.js` 已加载（`compatibleProvider` 是实跑，不是 skip）。
- `npm test` 走 `--test-isolation=none`；per-file isolation（`test:isolated`）本轮未验证
  （上轮已知本沙箱 spawn EPERM）。

## 1. 已独立核实的正面项

- **真 contract**：实跑 `compatibleProvider(createAssociativeMemoryProvider(...)) === true`；
  `registerConsumer` 同步返回（`typeof .then === 'undefined'`）；handle 恰好
  11 个函数（含 dispose） + `transfer` 6 方法；`Object.keys(handle)` 无额外暴露。
- **Session Gate**：只认 descriptor 台账（`ownsSession()` 且 `sessions()` 含该 id），
  ledger 行兼容真实 1.3.5 的 `{id, context:{channelId}}`；context/台账必须都是
  `owner:desk`；不读 cwd/preset；缺 projection 可绑；任何 descriptor 抛错均 fail-closed。
  `isEnabled/isPaused/台账/绑定/context` 每次授权重验；release 后 NOT_OWNER，
  dispose 后 bind/recall/read/write 全拒；bind 失败会删旧绑定（fail-closed）。
- **写链**：`handle.write` → `writeService.{openQuestion|appraiseAndCommit|recordAnchor|write}`
  → 同一个**真 Repository（:memory: SQLite）**；open→dedupe→appraise→replay→anchor
  实测落库；`request.channelId` 被强制为 owner:desk；没有绕过 gate 的旁路写入口。
- **recall/read 接线**：`handle.recall/read` 经 gate 后委托懒发现的
  `createRecallService`（已真的 import 到 `src/services/recall-service.mjs`，
  `provider.__debug().recall.portReady === true`）。真 Repository 下：
  50 次 recall + read 后 record 整行、am_touch、am_audit 不变；
  DoNotMention(term/record)/暂停/非 owner/scope/dormant/mode 过滤均有真实断言。
- **形状**：`files[]` 具 `id/name/description/content` 与 `entry.{title,content}`，
  fish `memory-provider.js:343-350` 的消费路径能用；`errors[]` 为字符串数组；
  `hits` = `{record, matchedWhy, ...}`，`gaps` 来自 question.gap.missing。
  拒绝/异常/超时都返回空结果，不 throw。

## 2. 问题（按严重度）

### R2-M1-05-A【中，缺失验收】Projection 完全没有接到生产路径

- 证据：全 `src` 中 `createProjection` 只出现在 `src/services/projection.mjs` 自身的
  注释/实现与测试里；`src/provider/handle.mjs:207-276` 的 recall/read 只委托
  recallBridge，`src/provider/recall-bridge.mjs` 也只构造 recall service。没有
  任何生产代码调用 `project.project()` / `createTurnState()`，也没有代码持有跨步的
  turn-scope state。`lastShownTurnId` 从不被读/写（projection 只读一下 question 上的值）。
- 后果：每轮 ≤1 条 open question、同轮去重、task callback=0 / mixed≤1、
  sanitizeMemory 后注入、provider 自有标记这五项只在单测纯函数层面成立；没有
  “注入”这条实际路径，所以验收里的“50 次注入不变”也不存在（现有 50 次只测
  pure function 直接传 repo 记录）。按任务表 M1-05 不能算完整完成。
- 建议：在 provider 做一个每轮投影/注入的消费入口（并持有 turnState 跨步），
  或在任务表/报告中明确 M1-05 仅“库级”、实际注入留待后续；补一条从
  handle.recall → projection 的集成测试。

### R2-M1-05-B【中，验收未接线】provider 级从未启用超时预算

- 证据：`src/provider/associative-memory-provider.mjs:126-137` 的召回桥 `serviceOptions`
  只有 sanitizeMemory/authorize/isEnabled/isPaused，未传 `timeoutMs`；
  `recall-bridge.mjs:64-75` 构造 recall service 时也不传；`recall-service.mjs:363`
  的 `timeoutMs` 缺省为 null（deadline 恒 false）。所以“超时→空结果不阻塞本轮”
  只有在 `test/recall.test.mjs:558-579` 直接建服务时才成立，真实 handle 永不超时。
- 建议：provider/bridge 透传 timeoutMs（和 clock），补一条经 registerConsumer →
  handle.recall 的超时降级测试。

### R2-M1-05-C【低】projection maxChars 少算了一个换行

- 证据：`src/services/projection.mjs:335` `used = headerText.length`；
  `:339` `needed = line.length + (lines.length === 0 ? 0 : 1)`——header 与第一条
  clue 之间的 `\n` 没算。实测 maxChars=128 时 `clues.length===1`（被接纳），
  但拼出的 `text` 长 129，最终被 `clipText` 截成 128 且 `truncated=true`；
  clue 列表里有了，注入文本却少一字。极低概率的边界，但违背了“clues/text 一致”。
- 建议：`used` 初始化为 `headerText.length + 1`（或统一按 join 后长度预算）。

### R2-M1-05-D【低】projection 的 id 去重是裸子串匹配，会误伤

- 证据：`src/services/projection.mjs:358`（hits）与 `:399`（callbacks）
  `prior.includes(normalizeScan(record.id))`。实测投影文本含 `rec_10` 时，
  `rec_1` 被当作“已出现”直接丢弃（clues=0），反之亦然。
- 建议：按分隔符/词边界匹配 id，或在 projection 扫描里只认 `[id...]`/独立 token。

### R2-M1-05-E【低，测试质量】provider-handle 的“50 次 recall”是空转

- 证据：`test/provider-handle.test.mjs:677-701` 的 `ready()` 默认注入
  `EMPTY_RECALL_PORT`（`:59-69`），50 次 query 用的是 `'潮汐'`（`:689`），
  而 seed 记录是“渡鸦”；50 次都是 0 命中、从未走真 recall；该测试只能证明
  “空 port 不写”，证明不了 recall 路径的只读性。真正覆盖在
  `test/provider-recall-wiring.test.mjs:127-136`（真 lazily-loaded port + 渡鸦），
  所以整体验收未缺失，但这条容易造成虚假安心。
- 建议：改用真 port（不注入 recallPort），query 改为命中 seed 的词，并断言 hits>0。

## 3. 其它观察（不算 finding）

- README 仍是旧快照（`:35` 写 235、未列 provider/recall/projection）；文档 stale。
- 本轮未用**真实 fish `memory-provider.js` descriptor**走 gate（测试用
  `fake-associative-memory-service` 的 descriptor；真实 contract 函数与真 Repository 已用）。
  真实 ledger 形状的 `{id, context:{channelId}}` 只有 gate 单测覆盖。
- M1-03 明示的未实现：update/consolidate 返 UNAVAILABLE，project/ingest 只 gate 后
  空确认（stored:false），transfer 是会被 stage 校验拒绝的占位（不会 removeSource）。
  这些与报告一致，属于 M1-03 范围外，不算回归。

## 4. 缺失验收清单

1. Projection 的真实消费/注入路径与轮级 state（≤1 question / 同轮去重 / callback 配额 /
   sanitize 注入这几项目前只在纯函数单测成立）——未达成。
2. **handle 级** 超时→空返回 未接（只有 service 级单测）。
3. “50 次注入不改 lastTouchedAt/touchCount/curiosityState”没有实际注入入口可测。
4. 真 fish descriptor / 真 fish ledger 走一遍本 provider 的 attach→bind 未在本轮
   复核（M0-05 仍未过；本轮只 real contract + fake descriptor）。
5. README 的测试数/模块清单未更新。
