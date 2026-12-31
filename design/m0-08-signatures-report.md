# M0-08 报告 — write／update／consolidate 真实签名与契约向量冻结

> 2026-12-29 · 任务原文：`../../design/associative-memory-tasks-v1.1.md` M0-08。
> 性质：**只读实测**（安装的 fish 1.3.5 `lib/memory-provider.js`、`lib/memory-transaction.js` 等源码静态探针 + 漂移测试）。未修改 fish 源码/安装文件、真实 profile/数据/backend。
> 结论：**fish 1.3.5 对 `handle` 的 11 个方法做存在性检查，但实际调用点只有 8 个 handle 方法 + 6 个 transfer 方法 + manifest 读取；`write` / `update` / `consolidate` 在 fish 1.3.5 没有任何调用点 → 入参/返回「未证实」，按 provider 自定义签名冻结并写清。** 契约图已经写入 `fixtures/contract-vector.json`（`vectorVersion: m0-08-frozen-20261229`），并有真实源码漂移测试。

## 0. 证据快照（安装副本）

- fish：`C:\Users\admin\.dsh\profiles\desktop\node_modules\@ssamurias\dsh-fish`，版本 **1.3.5**。
- 关键文件 SHA-256 前 16 位：`lib/memory-provider.js` = `F780E0FEEA73C9E5`；`lib/memory-contract.js` = `3F5195EA935CB4E5`；`package.json` = `0F542E9866CD5543`；`lib/shared.js` = `96D5DDC3C09E3CD6`。
- 官方协议文档：`docs\记忆后端协议.md`（列出句柄方法：`manifest/status`、`bindSession/releaseSession`、`recall/read/write/update`、`project/ingest`、`consolidate`、`transfer`、`dispose`；但实现里的真实调用点见下）。

## 1. 方法与调用点总表

| handle 方法 | fish 存在性检查（:478） | fish 有实际调用点？ | 调用位置（memory-provider.js / memory-transaction.js） |
|---|---|---|---|
| `status()` | 是 | **是** | `:189` `:192` `:194`（读 `.connected` / `.lastError`）、`:336` `:411` `:426` `:438` `:493` `:494` `:527` `:534` |
| `bindSession(sessionId, context)` | 是 | **是** | `:493`（confirm 后对已知 sessions 绑定）、`:527`（claimed 事件）、`:540`（`prepareStep` 每轮） |
| `releaseSession(sessionId)` | 是 | **是** | `:529`（released 事件，`activeHandle()?.releaseSession(event.sessionId)`） |
| `recall(req)` | 是 | **是** | `:342`（`recallMemory`；`read` 优先，无 id 时 recall） |
| `read(req)` | 是 | **是** | `:340`（`args.id` 存在时） |
| `project(req)` | 是 | **是** | `:420`（`project(event)`，日常事件只读视图） |
| `ingest(req)` | 是 | **是** | `:558`（`prepareStep` 对主人原话逐条 ingest） |
| `dispose()` | 是 | **是** | `:500` |
| `write(...)` | 是 | **否（未证实）** | 全 `lib/*.js` 0 个 `handle.write(` / `activeHandle()?.write(` 调用点 |
| `update(...)` | 是 | **否（未证实）** | 0 个调用点 |
| `consolidate(...)` | 是 | **否（未证实）** | 0 个调用点 |
| `manifest`（属性） | 存在性检查不列，但被读 | **是（读）** | `:190-191` `provider: activeHandle()?.manifest?.provider`、`capabilities: activeHandle()?.manifest?.capabilities` |
| `transfer.freeze()` | 是（与下面 5 个一起，`:479`） | **是** | `memory-transaction.js:19` `await source.freeze?.()` |
| `transfer.exportSnapshot()` | 是 | **是** | `memory-transaction.js:26` `snapshot = await source.exportSnapshot()` |
| `transfer.backup(snapshot, id)` | 是 | **是** | `memory-transaction.js:27` `source.backup(snapshot, journal.id)`；`:29` `target.backup(snapshot, journal.id)` |
| `transfer.stage(snapshot, id)` | 是 | **是** | `memory-transaction.js:34` `await target.stage(snapshot, journal.id)` |
| `transfer.removeSource(snapshot, id)` | 是 | **是** | `memory-transaction.js:39` `await source.removeSource(snapshot, journal.id)` |
| `transfer.activate(id)` | 是 | **是** | `memory-transaction.js:43` `await target.activate(journal.id)` |

`calledHandleMethods`（8）= `bindSession, dispose, ingest, project, read, recall, releaseSession, status`；`declaredOnlyHandleMethods`（3）= `write, update, consolidate`；`calledTransferMethods`（6）= `backup, exportSnapshot, freeze, removeSource, stage, activate`。

## 2. 真实调用签名与 fish 读回字段（已证实）

| 方法 | fish 实际传入（源码原文） | fish 读回的字段 |
|---|---|---|
| `read` | `handle.read({ ...scope, id: args.id })`，`scope = { sessionId, context: contexts.get(sessionId) \|\| memoryContextFor(root, sessionId) }` | `read.ref.id`、`read.body`、`read.title` → 映射成 `{files:[{id, content, description}]}` |
| `recall` | `handle.recall({ ...scope, query: String(args?.query \|\| ''), topK: args?.brief ? 8 : 5 })` | `result.files`（每项 `id/name/content/description/entry{title,content}`）、`result.errors`；文本截断 brief→100 字 / 普通→1200 字 |
| `project` | `handle.project({ sessionId: sid, context: { ...context }, eventId, refs: [...refs], kind, occurredAt, text, title: \`${kind} ${text.slice(0,60)}\`, source, speakerId: event.who?.id \|\| null })` | 返回值不读（fire-and-forget，在 `try` 中，异常只记 warn） |
| `ingest` | `handle.ingest({ sessionId, context: messageContext, batchId: message.id, messages: [{ id: message.id, role: 'user', context: messageContext, content: [{ type: 'text', text }] }] })` | 返回值不读 |
| `bindSession` | `handle.bindSession(sessionId, context)`；`context = { ...stepContext(payload), projection: projectionFor(sessionId) }`；`channelId` 由 fish 给出（`owner:desk` / `group:*` / `private:*` / `session:*`），可带 `speakerId` 与 `projection`（projectionVersion 1） | 返回值不读 |
| `releaseSession` | `activeHandle()?.releaseSession(event.sessionId)` | 返回值不读 |
| `status` | `handle.status()` | `.connected`（boolean）、`.lastError`（status 汇总里读取） |
| `dispose` | `handle.dispose()` | 返回值不读 |
| `transfer.backup` | `source.backup(snapshot, journal.id)`、`target.backup(snapshot, journal.id)` | 返回文件名或 `{file, hash}`（fish 取 `typeof localFile === 'string' ? localFile : localFile.file`） |
| `transfer.stage` | `target.stage(snapshot, journal.id)` | 必须返回 `{ hash, count }`，fish 校验 `staged?.hash === journal.hash && staged.count === journal.count`（hash = snapshot 的 SHA-256，count = entries 数） |
| `transfer.exportSnapshot` | `source.exportSnapshot()` | `snapshot.entries`（fish 用 `snapshot.entries.length` 作 count；hash 用 `sha256(JSON.stringify(snapshot))` 口径） |

**说明**：`recall`/`read` 的 `scope` 都带 `sessionId` 与 `context`；`context` 只来自 fish 的 `stepContext`/`memoryContextFor`（`channelId` 等），不接受 provider 自定义字段。

## 3. 未证实项：write / update / consolidate

- fish 1.3.5 只在 `memory-provider.js:478` 做 `typeof handle?.[name] !== 'function'` 存在性检查；**全 `lib/*.js` 没有任何 `handle.write(`、`handle.update(`、`handle.consolidate(` 调用**（正则 `(?:handle|Handle\(\)|activeHandle\(\))\??\.(write|update|consolidate)\s*\(` 0 命中）。
- 因此 **fish 侧真实入参/返回/错误码「未证实」**（不是“已验”）；按任务要求，由 provider 自定义签名冻结并在本报告写清：
  - 本 provider 的 `handle` 对象（`src/provider/handle.mjs:2826-2845`）暴露 `manifest, status, bindSession, releaseSession, recall, read, write, update, project, ingest, consolidate, transfer, dispose`；
  - `write(args)` 走 `action: 'open_question' | 'appraise_and_commit' | 'record_anchor'`（以及内部别名 `openQuestion/appraiseAndCommit/recordAnchor`），由 M1-03/M1-04 的测试覆盖（`test/provider-handle.test.mjs`、`test/write-service.test.mjs` 等）；
  - `update(args)` 含 X-01 的 anchor pin/unpin（`test/x01-anchor-closure.test.mjs` 等）；
  - `consolidate(args)` 走 M2-01 consolidate gate（`test/consolidate-provider-wiring.test.mjs` 等）。
  - 以上都是 **provider 自定义契约**；在 fish 真调用它们之前，不能宣称与 fish 的写入/更新/整理调用语义对齐。
- 边界一致性：**没有改 `contract-shape.mjs` 既有快照常量与 M15-11 冻结矩阵/证据**；原有 `test/contract.test.mjs` 15 测照旧通过；向量只**追加**新字段（`vectorVersion`、`packageExports`、`fishMemoryServiceKeys`、`descriptorKeys`、`calledHandleMethods`、`declaredOnlyHandleMethods`、`calledTransferMethods`、`sharedReadout`、`preToolHook`），老字段不变。

## 4. 契约向量冻结与漂移测试

`fixtures/contract-vector.json` 追加：

```json
"vectorVersion": "m0-08-frozen-20261229",
"frozenOn": "2026-12-29",
"packageExports": [".", "./adapters", "./client", "./memory", "./package.json"],
"fishMemoryServiceKeys": ["manifest", "registerProvider", "list"],
"calledHandleMethods": ["bindSession","dispose","ingest","project","read","recall","releaseSession","status"],
"declaredOnlyHandleMethods": ["write","update","consolidate"],
"calledTransferMethods": ["backup","exportSnapshot","freeze","removeSource","stage","activate"]
```

`test/m0-08-signatures-probe.test.mjs`（7 测）直接读安装的 fish 源码并比对向量：
- 声明方法集合 == `HANDLE_METHODS` == `vector.handleMethods`；transfer 方法集合一致；
- 全 fish lib 扫描 `handle.*(` 调用集合 == `vector.calledHandleMethods`；若 fish 以后开始调用 `write/update/consolidate`，测试失败（必须重做 M0-08）；
- `read/recall/project/ingest/bind/release/dispose` 调用形状与读回字段逐条 needle 断言；
- `memory-transaction.js` 六步调用与 `stage` 校验原文逐条断言；
- 包 exports 与 `fishMemory` 服务键冻结一致；probe.json 与向量一致。

**可复现探针**：`node .isolated\m0-08\probe.mjs` → `.isolated\m0-08\probe.json`（只读源码 + 写该 JSON）。

## 5. 测试与复现

| 命令 | 结果 |
|---|---|
| `node .isolated\m0-08\probe.mjs` | exit 0，declared=11 / called=8 / declaredOnly=write,update,consolidate |
| `node --test --test-concurrency=1 --test-isolation=none test/m0-08-signatures-probe.test.mjs` | **7 / 7 pass**（2026-12-29） |
| `node --test --test-concurrency=1 --test-isolation=none test/contract.test.mjs` | 既有 15 测照旧通过（未改旧断言/旧常量） |

## 6. 改动文件

- 新增：`.isolated/m0-08/probe.mjs`、`.isolated/m0-08/probe.json`、`test/m0-08-signatures-probe.test.mjs`、`design/m0-08-signatures-report.md`
- 修改：`fixtures/contract-vector.json`（追加冻结字段）
- 未改：`src/contract/contract-shape.mjs` 旧常量、M15-11 冻结矩阵/证据、fish 安装文件、真实 profile/backend/数据。

## 7. 未决 / 不夸大

- `write` / `update` / `consolidate` 的 **fish 真实入参/返回/错误码未证实**（无调用点）；当前只有 provider 自定义签名与本地测试，不写成“已实测 fish 签名”。
- `project`/`ingest`/`bindSession` 返回值 fish 不读，所以这些“返回形状”只按 provider 实现；不冒充实测。
- `scope.context` 的 `projection` 字段属于 fish 1.3.5 私有定制（2026-12-14 issue #242），随 M0-05 记录；本向量只冻结调用形状与读回字段。
- 若 fish 升级改变任何 needle，`test/m0-08-signatures-probe.test.mjs` 会失败，需重新走 M0-08 与 M0-09。
