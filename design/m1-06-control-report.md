# M1-06 — 最小控制面（owner:desk）小组报告

- 日期：2026-12-27（Asia/Shanghai）
- 执行：m1-control-lead（delegation depth 已满，无下级工具，独立完成）
- 范围：新增 M1-06 控制面服务与测试；为「全局暂停阻断自动读写」对
  recall / write / handle 做了小范围接线。**未改** `src/core/*`、`src/storage/*`、
  `migrations/*`、`src/contract/*`、`package.json`、`README.md`、任务清单；
  **无 schema 变更**（全局暂停只用现有 `am_meta` 的 `getMeta/setMeta`）。
- 基线：开工时 `npm test` 为 282/282（同任务清单快照）。并行期间独立 bug hunter
  新增了 `test/bug-hunt-round3.test.mjs`（R3-F1…F5）与另一个组新增了
  sensitive-card 测试；这些不是本组改动。**lead 已明确 R3-F1…F4 转 Recall 组长统一处理，
  本组不修**，F5 同属 recall/projection 边界。

## 1. 交付文件

| 文件 | 内容 |
|---|---|
| `src/services/control-service.mjs`（新） | M1-06 最小控制面：list/search、get、单条 pause/resume、delete(forget)/retract、whyRemembered、DoNotMention add/list/revoke、全局暂停、listAudit；全部 owner 鉴权，写走 opKey + 审计 |
| `src/services/control-flags.mjs`（新） | 全局暂停 flag 的共享读写 helper；`GLOBAL_PAUSE_META_KEY='control.global_paused'`，值 `'1'`/`'0'`；`isGlobalAutoPaused(store)` 失败时 fail-closed |
| `test/control-service.test.mjs`（新） | 10 tests：权限、list/search 字段与只读、pause/resume、delete/tombstone、retract、DoNotMention、whyRemembered 链、全局暂停+写入阻断、审计、opKey、provider 接线 |
| `design/m1-06-control-report.md`（新） | 本报告 |
| `src/services/recall-service.mjs`（改，3 处） | 见 §4；全局暂停 + tombstone 硬过滤 |
| `src/services/write-service.mjs`（改，1 处） | 见 §4；全局暂停时自动写入口返回 `NOT_OWNER` |
| `src/provider/associative-memory-provider.mjs`（改） | 见 §4；每个 handle 建一个用该 handle Session Gate 鉴权的 control service |
| `src/provider/handle.mjs`（改） | 见 §4；`handle.internal.control` 非枚举入口 + handle 层全局暂停兜底 |

## 2. 接口

```js
const control = createControlService({ store, now?, newId?, policyVersion?, authorize?, isEnabled? });
```

- **owner 鉴权**：所有方法先过 `authorize(request)`；缺省要求 `sessionId` 非空且
  `context.channelId ?? channelId === 'owner:desk'`。provider 里传的是
  `(request) => gate.authorize(request.sessionId, request.context)`（Session Gate 权威）。
  authorize 返回 Promise / 抛错 / false → 一律 `NOT_OWNER`。拒绝时不读不写 store。
  control service **不**读全局暂停 flag，所以全局暂停时控制面仍可用。
- **写方法必须带 opKey**：走 `store.executeOperation` 同事务占位 / 回放 / STALE；回执只存
  id / code / flag（Repository 的 safeResultSummary），正文只在 canonical 行里。
- 成功返回扁平 `{ok:true, ...}`；失败 `{ok:false, code, detail?}`，code ∈
  `NOT_OWNER | INVALID | STALE | UNAVAILABLE`。成功写带 `replayed`。
- `createControlService` 的 store 必填方法：`findRecords/getRecord/updateRecord/insertAudit/
  executeOperation/findDoNotMentions/insertDoNotMention/updateDoNotMention/getDoNotMention/
  getTombstone/insertTombstone/getMeta/setMeta`；另有可选读方法
  `getQuestion/getInterest/findAppraisals/listEvidenceForRecord/findTouches/findAudits`。

### 方法（camelCase；design 的 snake_case 为别名）

| 方法 | 入参（均需 sessionId/context 鉴权） | 结果要点 |
|---|---|---|
| `list(req)` / `search(req)` | `query?, state?/states?, entry?, paused?, sensitivity?, domain?, kind?, limit?, offset?` | `{ok, records:[summary], total, count, globalPaused}`；summary 含 `gist, herWords, confidence, curiosityState, lastTouchedAt, touchCount, touchKinds, sensitivity, paused, state, entry, kind, domain, scope, source{questionId,evidenceIds,evidence[],anchor}, createdAt, updatedAt`；按 createdAt↓（同刻 id↑）；排除 forgotten/tombstoned。`search` 即带 query 的 list |
| `get(req)` / `getRecord(req)` | `id` | `{ok, record: summary, globalPaused}`；已删/不存在 → INVALID（暂停/DNM 仍可看） |
| `pauseRecord(req)` / `pause(req)` | `recordId, reason?` | `{ok, recordId, record, changed, replayed}`；只改 `paused=true` + `updatedAt`；不动 `lastTouchedAt/touchCount/curiosityState`，不写 am_touch；已暂停→changed:false 无新审计 |
| `resumeRecord(req)` / `resume(req)` | 同上 | 同上，`paused=false`；恢复后 recall/read 重新可见 |
| `deleteRecord(req)` / `delete(req)` / `forget(req)` | `recordId, reason?` | 置 `state='forgotten'`，写 `am_tombstone{action:'forget', at, reasonHash=sha256(reason)}`，审计 `record_forgotten`；已有 tombstone → changed:false；之后 read/recall/控制面 list/get/why 均不可见，但记录行与审计还在 |
| `retractRecord(req)` / `retract(req)` | `recordId, reason?` | 置 `state='retracted'`（不写 tombstone），审计 `record_retracted`；recall/read 不可见，来源链仍可由 why 查看；控制面 list 仍显示 state=retracted |
| `whyRemembered(req)` / `why_remembered(req)` | `recordId` 或 `id` | `{ok, recordId, record(+evidenceIds), evidenceIds, question, interest, appraisal(主), appraisals[], evidence[], touches[], audits[], anchor, chain[], why{...}}`。chain 顺序 question→appraisal→evidence→touch→(anchor)→record；anchor 记录的 anchor 来源取 `anchorKind/anchorSourceRef/ownerConfirmed/reviewAt`；audits 只取这些对象 id 相关的行。已 forgotten → INVALID |
| `addDoNotMention(req)` / `doNotMentionAdd` / `do_not_mention_add` | `scope, target:{kind:'record'|'term', ref}, source?('owner' 缺省|'her'|'safety'), expiresAt?` | `{ok, doNotMentionId, doNotMention, changed, deduped, replayed}`；同 scope+target 的 active 未过期行 dedupe；审计 `do_not_mention_added` |
| `revokeDoNotMention(req)` / `doNotMentionRevoke` / `do_not_mention_revoke` | `id` 或 `doNotMentionId`, `reason?` | 置 `state='revoked', revokedAt=now`；审计 `do_not_mention_revoked`；已撤销→changed:false；撤销后恢复可见（记录未删） |
| `listDoNotMentions(req)` / `doNotMentionList` / `do_not_mention_list` | 可选 `state`, `scope` | `{ok, doNotMentions[], total}`；每行额外 `expired`, `activeNow` |
| `pauseGlobal(req)` / `globalPause` / `pauseAll` | `reason?` | `{ok, paused:true, changed, replayed}`；`am_meta['control.global_paused']='1'`；审计 `global_paused` |
| `resumeGlobal(req)` / `globalResume` / `resumeAll` | — | `{ok, paused:false, changed, replayed}`；值写 `'0'`；审计 `global_resumed` |
| `setGlobalPaused(req)` | `paused:boolean` | 路由到 pauseGlobal/resumeGlobal |
| `globalState(req)` | — | `{ok, paused}`（鉴权） |
| `isGloballyPaused()` | — | 同步 boolean，无鉴权，供装配/调试读 |
| `listAudit(req)` / `auditLog` | `objectId?, objectType?, action?, actor?, policyVersion?, limit?, orderBy?, descending?` | `{ok, audits[], count}` |

### 审计

`CONTROL_AUDIT` 的 8 个 action：`record_paused / record_resumed / record_forgotten /
record_retracted / do_not_mention_added / do_not_mention_revoked / global_paused /
global_resumed`。每条：`actor='owner'`、`at=now`、`objectType`、`objectId`、
`beforeHash/afterHash = sha256(stableStringify(变更前后行))`（新增 DNM 的 beforeHash=null）、
`policyVersion`、`note` 只含枚举/标志（如 `paused=true`、`targetKind=term;source=owner`），
**不含** gist / herWords / quote / term 原文 / reason 原文。一次成功状态变更恰一条；
no-op（changed:false）与 opKey 回放不重复写审计。

## 3. 验收 ↔ 测试（`test/control-service.test.mjs`，10 条）

| 验收 | 测试 |
|---|---|
| owner 才能调；非 owner / 错 channel / authorize 拒绝 / async authorize 全拒且不读不写不占 opKey | #1 owner gate |
| 主人可看：list/search 的 gist、herWords、来源、confidence、curiosityState、最近 touch、sensitivity；过滤/分页；50 次读不改行 | #2 list/search read-only |
| 单条暂停 → 跳过自动 recall/read，但记录还在、不是删除、不算 touch（三字段不动、0 touch 行）；resume 后召回恢复；审计 | #3 pause/resume |
| 暂停记录不出现在 recall，但控制面可看可 why | #3（同上） |
| delete → tombstone → read/recall 不可见、list 排除、审计还在且无正文；retract 保留链但不可召回 | #4 delete/retract |
| DoNotMention add → recall/read/projection 统一过滤；record 仍在；list 可看；revoke 恢复；expiry/scope/record-target；dedupe；审计 | #5 DoNotMention |
| why remembered 的 question→appraisal→evidence→touch 链 + 相关审计；anchor 来源；纯读 | #6 whyRemembered |
| 全局暂停 → recall/read 空、projection 无文；write service 三个入口 NOT_OWNER 且不占 opKey；暂停时控制面仍可 list/get/why/pauseRecord；resume 后用原 opKey 能写；审计 | #7 global pause |
| 每动作一条审计行，hash、actor、policyVersion、无正文；listAudit 过滤 | #8 audit |
| 控制写 opKey 幂等、同 key 不同 payload/方法 STALE、缺 opKey INVALID、回放不重复审计 | #9 opKey |
| provider 的 `handle.internal.control` 走同一 Session Gate；release 后拒；pause/DNM/全局暂停真正驱动 handle.recall/read/write；delete 后 handle.read null、recall 空、audit 在 | #10 provider wiring（contract-gated） |

## 4. 全局暂停接线点（逐文件 / 函数）

`src/services/control-flags.mjs`
- `GLOBAL_PAUSE_META_KEY = 'control.global_paused'`；`GLOBAL_PAUSED_VALUE='1'`，`GLOBAL_RUNNING_VALUE='0'`。
- `isGlobalAutoPaused(store)`：无 `getMeta` 的读 fake → false；有 getMeta 时读 key，
  `'1'/'true'/'paused'` 视为暂停，getMeta 抛错 → true（fail closed）。只读不写。

`src/services/recall-service.mjs`
- 顶部 import；`isAuthorized()`（约 :395）在 isPaused/isEnabled 之后加
  `if (isGlobalAutoPaused(store)) return false;` → `recall` 返回 NOT_OWNER 空结果，`read` 返回 null
  （即使调用方传了 authorize 也会被挡；控制面不走它）。
- 新增 `hasTombstone(store, recordId)`（约 :327）：store 有 `getTombstone` 才查；
  `recallAuthorized` 的候选循环（约 :529）与 `read`（约 :677）各加一条过滤；
  forgotten 的 record 即使 state 被改回也召回不了。
- 头部注释补全局暂停 / tombstone 口径。**未改**排序、权重、topK、dormant 等 M1-05 逻辑。
- 既有「50 次 recall/read 只读」仍通过（整个 recall.test + provider-recall-wiring 重跑 57 tests 全绿）。

`src/services/write-service.mjs`
- 顶部 import；`runOperation()`（约 :347）最前面：
  `if (isGlobalAutoPaused(store)) return fail(WRITE_SERVICE_CODES.NOT_OWNER, 'global pause is active');`
  在 opKey 校验/executeOperation 之前 → 不占 am_idempotency、不写任何行；resume 后
  同一个 opKey 可重试成功。`openQuestion/appraiseAndCommit/recordAnchor/write` 都经它；
  控制面直接走 Repository，不经过 write-service，因此暂停期间仍可用。
- 头部注释补一句。

`src/provider/handle.mjs`
- import `isGlobalAutoPaused`；`createHandle(deps)` 增加可选 `controlService`（默认 null）。
- `recall(args)`：gate 允许后、调用 recallBridge 之前加
  `if (isGlobalAutoPaused(repository)) return deniedRecall('global-paused');`
  （自定义注入 recallPort 也会被挡）；`read(args)`：gate 后 global paused → null；
  `write(args)`：gate 后 global paused → `{ok:false, code:'NOT_OWNER', reason:'global-paused'}`。
- `handle.internal`（非枚举）新增 `control: controlService`；不新增 enumerable handle 字段：
  fish 的 11 methods / transfer 6 方法 / `Object.keys(handle)` 不变。

`src/provider/associative-memory-provider.mjs`
- import `createControlService`；`registerConsumer` 在建立 gate 后、`createHandle` 前：
  ```js
  const controlService = createControlService({
    store: repository, now: opts.now, newId: opts.newId, policyVersion: opts.policyVersion,
    authorize: (request) => gate.authorize(request?.sessionId, request?.context),
  });
  ```
  并传入 `createHandle`。每个 handle 一个 control service（独立 gate 闭包）。
- 未新增 manifest / capability / 工具；`handle.internal.control` 不是 fish 契约方法（fish 1.3.5 无控制面方法；设置页 M2）。

## 5. 证据

- `node --test --test-concurrency=1 --test-isolation=none test/control-service.test.mjs`
  → **10 tests / 10 pass / 0 fail**。
- 排除并行新增的 `test/bug-hunt-round3.test.mjs`，其余全量（含本组 10 条）：
  `node --test --test-concurrency=1 --test-isolation=none <除 round3 外的 test/*.test.mjs>`
  → **312 tests / 312 pass / 0 fail**。
- 原样 `npm test`：**317 tests / 312 pass / 5 fail**；5 fail 全在
  `test/bug-hunt-round3.test.mjs`（R3-F1 gaps DNM、R3-F2 invalid now、R3-F3 projection
  maxChars、R3-F4 maxRecords callbacks、R3-F5 projection callbacks DNM）。该文件是
  本组工作期间独立 bug hunter 新增的；按 lead 指示 R3-F1…F4 转 Recall 组长处理，
  本组未改 `projection.mjs`，也未修这 5 条。除该文件外全绿。
- 重新跑过的相关套件：`control-service` + `recall` + `projection` + `provider-handle` +
  `provider-recall-wiring` + `provider-session-gate` → 57 tests / 57 pass；
  其中既有 50 次 recall/read 只读断言仍通过。
- 所有测试只用 `:memory:` SQLite；不写磁盘、不用真实时钟（固定 NOW）。

## 6. 未解 / 接口摩擦（留给 lead 记录）

1. **`npm test` 非全绿是外部 5 条 round3 红**：`R3-F1…F5` 由并行 bug hunter 加在
   `test/bug-hunt-round3.test.mjs`；lead 已转 Recall 组长。本组未碰 `projection.mjs`。
2. **Projection 还没有生产消费/注入入口**（round2 review R2-M1-05-A）：本组只能证明
   「recall 已被过滤 → 交给 projection 的 hits/questions 无被禁内容，暂停/全局暂停时
   hits 为空、projection text=''」；raw callbacks 绕过 DNM 的 F5 属该缺口/M15-07。
   控制面不能凭此宣称「注入链路已完整接通」。
3. **删除是 M1 最小语义**：`state='forgotten'` + `am_tombstone` + 全读路径过滤；
   **未物理抹除** gist/herWords/evidence.quote，未清 FTS/向量/回执/备份——按任务表留 M2-03。
   审计仅存哈希/id，不含正文。
4. 只做**单记录 `paused` + 全局暂停**两个设计已定的暂停；没有新增 session 级暂停。
   全局暂停存 `am_meta` 运行时 key（`control.global_paused` = `'1'/'0'`），无 schema 变更；
   除审计 at 外不单独记录暂停时间戳。
5. 没有 UI / 设置页（M2）；「最小可见入口」是 `createControlService` API 与
   `handle.internal.control`（非 fish 契约、非枚举）。`handle.internal.control` 是
   M1-03 provider 文件上的小接线，复查时看 `handle.mjs` / `associative-memory-provider.mjs`。
6. 对已暂停记录再次 pause / 已撤回再次 retract / 已删再次 delete（新 opKey）返回
   `ok:true, changed:false`，不写新审计；同 opKey 回放返回 `replayed:true` + 原回执
   （不再执行）。缺 `opKey` 的写返回 INVALID；未找到 record/DNM 返回 INVALID。
7. 全局暂停时自动写被拒后不会留下候选/占位/审计；恢复后同 opKey 可成功。控制面
   list/search/get/why/DNM/暂停记录/恢复全局这些 owner 操作均不受 flag 阻断。
