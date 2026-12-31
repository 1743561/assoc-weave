# M1-03 — Session Gate + provider handle 小组报告

- 日期：2026-12-27（Asia/Shanghai）
- 执行：m1-provider-lead（delegation depth 已满，无下级工具，独立完成）
- 范围：只新增本组文件；**未改** `src/core/*`、`src/storage/*`、`migrations/*`、
  `src/contract/*`、`src/services/*`、`README.md`、任务清单或 recall 组文件。

## 交付文件

| 文件 | 内容 |
|---|---|
| `src/provider/session-gate.mjs` | fish descriptor 契约校验 + Session / Channel Gate（only `owner:desk`，每次读写重验） |
| `src/provider/handle.mjs` | 11 个 fish handle 方法 + transfer 6 方法；`write` 接 M1-04 write-service；recall/read 接 M1-05 recall-service |
| `src/provider/recall-bridge.mjs` | 可注入 recallPort + 懒发现 `src/services/recall-service.mjs`（已实际接到 M1-05） |
| `src/provider/associative-memory-provider.mjs` | `manifest` + `registerConsumer(descriptor) → handle` 同步；Repository / write-service 装配 |
| `test/provider-session-gate.test.mjs` | 9 tests：descriptor 19 keys、通道 fail-closed、无 cwd/preset fallback、runtime 重验、release/dispose、bridge |
| `test/provider-handle.test.mjs` | 14 tests：真 contract compatibleProvider、11+6、status、binding、release/dispose、真 Repository 写链、recall port、50 次 recall 只读、transfer |
| `test/provider-recall-wiring.test.mjs` | 2 tests：懒发现 M1-05 recall-service 并走通 recall/read + 50 次只读；release 后 NOT_OWNER |
| `fixtures/provider-recall-fixture.mjs` | 仅测试用：懒发现加载形状的 fixture（不被生产代码引用） |
| `design/m1-03-provider-report.md` | 本报告 |

## provider 外部接口

```js
import { createAssociativeMemoryProvider } from './src/provider/associative-memory-provider.mjs';

const provider = createAssociativeMemoryProvider({
  repository,          // 或 databasePath（则由 provider 打开 Repository，close 时关）
  now, newId,          // 可注入，测试用固定 NOW；不传沿用 write-service 默认
  confidencePolicy, policyVersion, allowActive,
  writeService,        // 可注入已构造的 write service
  recallPort,          // 可注入 { recall(req), read(req) }; 不传则懒发现 recall-service.mjs
});
// provider = { manifest, registerConsumer(descriptor) -> handle, close(), __debug() }
```

- `manifest`: `protocol:'dsh.memory-integration'`, `version:1`,
  `provider/backend:'associative-memory-m1'`, `label:'associative-memory m1 owner:desk'`,
  12 项 `CAPABILITIES_SNAPSHOT`, `tools:[]`。
  已用真实 `memory-contract.js` 的 `compatibleProvider(provider) === true` 与
  `FakeAssociativeMemoryService.registerProvider/connect` 实测通过。
- `registerConsumer(descriptor)` **同步**返回 handle；descriptor 必须是真实契约的
  19 个 keys（7 data + 12 functions）、protocol/versionRange/id/ownerId/... 检查复用
  `provider-stub.assertDescriptorShape`，缺 key 直接 TypeError，不会建半个 handle。
- `close()` 释放全部 handle；仅当 `databasePath` 模式下由 provider 打开的 Repository
  才 close（caller 传入的 Repository 仍归 caller）。`handle.dispose()` 只清绑定/资源，
  不关 Repository，不删数据。

## Session / Channel Gate 规则

- 只认 fish 台账：`ownsSession(sessionId)` 必须 true，`sessions()` 必须包含该 id 且
  channelId（top-level 或 `context.channelId`，1.3.5 真实形状）必须恰为 `owner:desk`。
- 只开 `owner:desk`；`group:*` / `private:*` / `session:*` / 其他 `owner:*` 绑定与访问
  都返回 `NOT_OWNER`（`{ok:false, code:'NOT_OWNER', bound:false, reason}`）；不落 bound。
- **不读 cwd / preset / mode / rpcId**（源码里没有这些字段）；`channelId` 缺失也不从
  任何其他字段推断，直接拒绝；`context.channelId` 与台账不一致也拒绝。
- 每次读/写：未 disposed → `descriptor.isEnabled()` → `!descriptor.isPaused()` →
  本 handle 有绑定 → 台账仍 owned 且仍在 sessions、channel 仍 `owner:desk` 且等于绑定
  → context.channelId（若给）一致。descriptor 任一步抛错都按 fail-closed 返回拒绝。
- `bindSession` 允许 owner 确认前先绑定（stub 同款），但 `isEnabled()===false` 时
  read/write/recall 一律拒绝；绑定前 `isPaused()===true` 也拒绝。
- `bindSession(sessionId, {channelId})` 不带 projection 不崩（projection 可选）；
  projection 原样保存（`hasProjection`/`projection`，不做解释）。
- `releaseSession` 删除绑定（可再绑）；`dispose` 清空绑定并封死（幂等，之后全部
  `NOT_OWNER`/null/空）。`dispose` 后 `status().connected === false`。

## handle 方法

- `status()` **同步**返回 `{connected}`，出错时 `{connected, lastError}`；`connected` 还
  要求 Repository 仍 open（`repository.isOpen`）。对 fish 的 `status().connected`
  同步读取安全。
- `bindSession`：同步结果字段（`ok/bound/sessionId/channelId`），同时 thenable
  （非枚举 `then/catch/finally`）。原因：fish 1.3.5 `memory-provider.js` 在 line 493/527
  直接 `handle.bindSession(...).catch(warn)`，纯同步对象会 `TypeError`；M0 probe 式同步
  读取 `.ok` 也仍可用。`await` 得到普通结果对象。
- `recall({sessionId, context, query, topK})` → `{ok, hits, gaps, files, errors, ...}`；
  经过 Gate 后委托 M1-05 recall-service（带 topK 归一：缺省 5，fish brief=8；带
  `channelId:'owner:desk'`、binding、projection）；`read({sessionId, context, id})` →
  `{ref, body, title, ...}|null`。拒绝→`{ok:false, hits:[], files:[], errors:['NOT_OWNER']}`
  / null；端口异常/超时→空 `UNAVAILABLE` / null，不 throw。
  首次懒加载是 async：`handle.recall` 首调返回 Promise（fish 自己 `await`）；之后同步。
- `write` — **provider 自定入口，不是 fish 1.3.5 约定**（fish 只检查 write/update/
  consolidate 存在，无调用点；M0-08 未实测）：

```js
handle.write({
  sessionId, context,                         // Gate 必验
  action: 'open_question' | 'appraise_and_commit' | 'record_anchor',
  request: { opKey, ...原 write-service request 字段 },
});
// 也接受扁平的 gate 字段 + action + write-service 字段；省略 action 走 write-service.write
// （entry='anchor' → record_anchor，否则 appraise_and_commit）。
// handle.internal.open_question / appraise_and_commit / record_anchor 是同一 gated 路径
// 的非契约便利别名。
```

  `request.channelId` 被强制写为 `owner:desk`（Gate 权威）；`opKey` 由调用方按设计传入，
  原样进 write-service 的 Repository opKey 幂等（同 key 同 payload 回放，异 payload STALE）。
  返回 write-service 原结果（`ok/question/interest/deduped/replayed/...record...`）。
- `update` / `consolidate`：Gate 通过后返回 `{ok:false, code:'UNAVAILABLE'}`（M1-03 骨架，
  未实现）；`project` / `ingest`：Gate 通过后返回 `{ok:true, accepted, stored:false}`，
  **不落库**（Evidence Ledger 未接；`ingest` 的 accepted 只数 role=user 的 message）。
  这四个方法解绑/dispose 后都先返回 `NOT_OWNER`。
- `transfer`：6 方法齐全、async、stub 形状（freeze/backup/stage/removeSource/activate
  返回 `{ok:true, stub:true,...}`，exportSnapshot 是空 `dsh.memory-snapshot` v1）。
  `stage` 故意不回 hash/count，fish transfer 校验会在 removeSource 前失败；真正快照
  /迁移是 M2。**不是可用的迁移实现**。

## 已接的真 Repository 写链（M1-04 闭环）

`handle.write({action:'open_question'|'appraise_and_commit'|'record_anchor',...})`
→ write-service（`openQuestion`/`appraiseAndCommit`/`recordAnchor`/`write`）
→ 同一同步 SQLite Repository（`openDb(':memory:')` 测试、`databasePath` 生产路径）。
集成 smoke 实测：open_question 建 Interest+Question（herWords/gap.missing/whyNow 校验
`NO_HER_WORDS`/`INVALID`）→ 同兴趣未闭 dedupe（同 questionId/interestId，`deduped:true`）
→ appraise curious=true+herWords 得 record（confidence 0.3、provisional）→ 同 opKey
replay（`replayed:true`，无重复）→ record_anchor（entry=anchor，不写 Appraisal）→
真 Repository `findQuestions/findRecords/findAppraisals` 可见。

## 与 M1-05 的接线

- M1-05 落盘后：`createRecallService({repository, store:repository, now, authorize,
  sanitizeMemory, isEnabled, isPaused})` 由 `recall-bridge.mjs` 懒发现并逐 handle 构造；
  `authorize` 就是该 handle 的 `gate.authorize(request.sessionId, request.context)`，
  `sanitizeMemory` 是 descriptor 的，isEnabled/isPaused 也传了。
- 实测：`createAssociativeMemoryProvider({repository})`（不注入 port）
  → `registerConsumer` → `bindSession(owner:desk, projection)` →
  首次 `await handle.recall(...)` 得 `{ok:true,hits,files,errors:[],...}`（file 带
  `provider:'associative-memory-provider'`）、`handle.read(...)` 得 `{ref,body,title,...}`；
  release 后同调 `errors:['NOT_OWNER']`；50 次 recall 不改 lastTouchedAt/touchCount/
  curiosityState，am_touch 0 行。既有 recall 组 `test/recall.test.mjs` 的 wiring 也过。
- 无 recall-service / 无注入 port 的兜底：`recall` 空成功、`read` null，不写任何东西。

## 测试

- 本组：`node --test --test-concurrency=1 --test-isolation=none test/provider-session-gate.test.mjs test/provider-handle.test.mjs test/provider-recall-wiring.test.mjs` → **25/25 pass**。
- 全量：`npm test` → **282/282 pass**（基线 235 + M1-05 组 22 + 本组 25；无失败/skip）。
- 关键验收：owner:desk 绑定成功；group/private/session/other-owner 绑定与访问 NOT_OWNER；
  无 cwd/preset fallback；bind 无 projection 不崩；release/dispose 后不可用；11 + 6 方法齐全
  （`Object.keys(handle).filter(function).sort()` 恰为 11）；真实 contract
  `compatibleProvider(provider)===true`；descriptor 19 keys 缺一即拒；临时 SQLite
  （`openDb(':memory:')`，不碰真实数据，也不触发 isolation 的 temp-file 限制）上的
  Repository 集成；50 次 recall 无 touch。

## 与 design 不一致 / 未解点（已如实标 ⚠）

1. **write/update/consolidate 的外部 shape 未证实**：fish 1.3.5 只在
   `memory-provider.js:478-483` 检查函数存在，没有调用点；本组 `handle.write` 的
   `{action, request}` 是 provider 自定并冻结的入口，不是 fish 约定；等 M0-08 实测。
2. 未做：`update`、`consolidate` 的实际逻辑（Gate 后 `UNAVAILABLE`）；`project`/`ingest`
   接 Evidence Ledger（现仅 Gate 通过的空确认，`stored:false`）；transfer 真实现（M2）；
   全局暂停/DoNotMention/控制面（M1-06 等）。
3. 共享态 / generation 不可读：只开 `owner:desk`，不宣称已判 shared；M0-06 未过。
4. `status().connected` 额外把 `repository.isOpen` 纳入（Repository 关闭 → false）——
   比 stub 更严，不是 fish 要求的字段扩展。
5. `handle.manifest` 未加：1.3.5 不读它（contract test 对 stub 也明确不做要求）；
   只有 provider.manifest。
6. `bindSession` 是“同步字段 + thenable”的混合结果（原因见上 fish .catch）；
   `releaseSession` 返回 `{released}`（fish 忽略返回值）。
7. 临时 DB 用的是 `:memory:` 而不是磁盘临时文件：`test/isolation.test.mjs` 只允许
   schema/repository 两个既有测试使用 `os.tmpdir()` 文件 API，本组测试文件不能违反
   它的静态规则；`databasePath` 生产路径另有 `close` 测试。
