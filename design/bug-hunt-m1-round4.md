# associative-memory 独立 bug hunt · round 4（M1-07 新接线）

日期：2026-12-27。角色：第 4 轮独立 bug hunter。范围仅 M1-07 新接线：
`write-service.mjs` 的 `appraiseAndCommit` / `recordAnchor` 前敏感门、
`sensitive-card.mjs` 的共用状态机、`control-service.mjs` 的
`listSensitiveCards` / `getSensitiveCard` / `resolveSensitiveCard`，以及
`associative-memory-provider.mjs` / `handle.mjs` 的共享 card/control 接线。

**审计结论（最终冻结快照）：本轮共发现 5 个新接线问题（R4-F1…F5），都在审计过程中被
builder 并发修复；我在最终版本逐条复验，5 条 round4 回归测试全绿。当前范围内没有
未修复的新 finding。** 我没有改任何 source；只写/改了本报告和
`test/bug-hunt-round4.test.mjs`。

## 0. 最终测试计数 / 快照

- 最终 `npm test`（`node --test --test-concurrency=1 --test-isolation=none`）：
  **tests 342 / pass 342 / fail 0 / skipped 0 / todo 0**。
- 其中 `test/bug-hunt-round4.test.mjs`：**5 tests / 5 pass**（最初是 4 条全红，
  后加 F5 又红；现在都成了回归测试）。
- 不含 round4 文件的基线：**337/337**。审计最开始（任何 round4 修复前）是
  **331/331**；builder 在审计中增补了 round4 回归测试，才有 337/342 的计数。
- 最终快照（约 15:51:18，源未再变动）的 SHA256：
  - `write-service.mjs` `AE9BFE3F7E279B09...`（15:47:10）
  - `sensitive-card.mjs` `A4D0326B80EFF6D4...`（15:47:50）
  - `control-service.mjs` `121512767B19E64F...`（15:50:32）
  - `associative-memory-provider.mjs` `FAA5BA848A4F0BC2...`（15:47:18）
  - `handle.mjs` `B138E40D0002773C...`（15:47:12）
- 审计中源文件在 15:43 → 15:47 → 15:50 被 builder 多次并发修改（不是我改的）。
  最初发现的三条中，有两项在 15:43 前就已被 concurrent 修改碰掉，之后每轮的
  finding 都即时被修；本报告用最终冻结版复验结果，不复述已失效的中间状态。
- 复现文件：`test/bug-hunt-round4.test.mjs`（`R4-F1..F5`，全为 `:memory:`
  SQLite，无真实数据写入）。

## 1. 发现（均已修复并复验；保留原始证据与建议）

### R4-F1【中】global pause 下 `sensitiveCardGate` 仍建 pending 卡、写审计并占 opKey —— 已修已验
- 位置：`src/services/write-service.mjs` 旧 `sensitiveCardGate`；pause 检查原先只在
  `runOperation` 里，敏感门在其之前直接 `stageSensitive` + `store.executeOperation`。
- 原始复现：`control.pauseGlobal(...)` 后，直调
  `write.appraiseAndCommit(sensitiveAppraise(...))` 返回
  `{ok:true,pending:true,cardId}`（0 record），pending 卡 1 张、staged 审计 +1、
  `am_idempotency[原 opKey]` 留下 pending 回执；`handle.write` 自己的 pause 预检
  会挡，但 `writeService` 公开服务层没有。违反“全局暂停阻断自动读写（控制面除外）”。
- 修复验证：最终 `sensitiveCardGate` 最前先 `if (isGlobalAutoPaused(store)) return null;`
  （`write-service.mjs:1060`），同时 `sensitive-card.mjs` 的 `stageWrite` /
  `stageSensitive` 也有 pause fail-closed。最终 R4-F1 测试通过：原请求得
  `NOT_OWNER`、无卡/无审计/无 opKey；暂停中重放也不在 claim 前落状态。
- 建议（已落地，保留回归）：所有敏感 staging / pending 回执前都先判 pause；覆盖
  curiosity、anchor 及 pending 重放。

### R4-F2【中】`resolveSensitiveCard` 外层 opKey 把可重试失败缓存成永久回执 —— 已修已验
- 位置：`src/services/control-service.mjs` `resolveSensitiveCard`（当时的
  `store.executeOperation(..., () => cardsService.resolve(delegated))`）。
  `commitStagedWrite` 内层瞬时错误被 `writeService.runOperation` 转成
  `{ok:false, code:'UNAVAILABLE'|'NOT_OWNER'}` 返回，外层把它当成已完成结果存入
  `am_idempotency`。
- 原始复现：`confidencePolicy` 抛一次 → accept 返回 `UNAVAILABLE, replayed:false`，
  0 record；恢复 policy 后同 opKey 重试仍 `UNAVAILABLE, replayed:true`（policy
  不再被调用），换 control opKey 才成功。pause 变体同样：暂停时 accept →
  `NOT_OWNER`；resume 后同 opKey 仍 `NOT_OWNER` 回放，换 key 才成功。
- 修复验证：控制面现在对 `NOT_OWNER`/`UNAVAILABLE` 在
  `executeOperation` 回调内 throw 回滚 placeholder；失败返回补 `replayed:false`，
  `am_idempotency` 无该 key。最终“confidence 瞬时失败→恢复→同 opKey 重试成功”
  和 pause→resume 同 opKey 成功均通过（builder 回归 + R4-F2 测试）。
- 建议（已落地）：可重试失败不写 result_json；终态业务失败（CARD_SETTLED /
  CARD_EXPIRED）才作为可回放结果。

### R4-F3【低】未知 `sensitiveCategories` 原文残留终态 meta / append-only 审计 —— 已修已验
- 位置：`sensitive-card.mjs` `normalizeCategoryToken` → `card.categories`；
  stage/accept/delete 审计旧 note 用 `categories=${...join(',')}`；
  `scrubDraft` 原来只清 `writeRequest/preview/reason`。
- 原始复现：把
  `sensitiveCategories:['抑郁症诊断书与身份证号110101199001011234']` 放进请求，
  pending 后 owner 点 delete：`preview===null`、0 record，但
  `JSON.stringify(findAudits({}))` 与 `JSON.stringify(listMeta())` 仍含原文；
  `getCard(cardId).categories` 也仍保留。TTL expire 同样。这打破
  “am_audit 只枚举/hash、终态 scrub 原文”的承诺。
- 修复验证：最终 `scrubDraft` 把 `categories: []`；所有 sensitive-card 审计 note
  不再插 category 原文（stage 用 `categoryCount=`，其余只留 entry/ids/by）。
  最终 R4-F3 测试通过：pending 阶段可见 unknown label；delete 后 am_audit 与
  am_meta 都不再含原文；TTL 回归同绿。
- 建议（已落地）：保留 unknown label 的保守 classification，但终态清 categories，
  审计绝不插 caller 标签（只要计数/hash）；不要退回“whitelist 丢弃未知标签”
  的 fail-open 变体。

### R4-F4【中（条件）】同一 provider 上两个 ownerId 共享敏感卡 —— 已修已验
- 位置：`associative-memory-provider.mjs:111-176` 的单一 `writeService` / 共享
  `sensitiveCards` 与 `createControlService` 的 owner scope；卡片无 owner 字段时
  只以 `owner:desk` channel 和 session 鉴权。
- 原始复现：同 provider 注册两个 fake service（ownerId 不同、各有自己的 owner:desk
  session；session id 不同即原本 F4）：A `handle.write` 敏感 appraise → pending；
  B 的 `handle.internal.control.listSensitiveCards(scopeB)` 返回 A 的 card 和
  `preview.herWords`/gist；B `resolveSensitiveCard(accept)` 还能写 A 的 record。
  M1 原是单 owner:desk 沙盒，records 本来也共享，所以列条件项；但 builder 的
  新 owner 隔离回归使其成为正式支持场景。
- 修复验证：最终 `handle.write` 附 `descriptor.ownerId`；卡片带 `ownerId`；
  `getCardByStageKey` / `card.stageKey` owner-scoped；control 的 list/get/resolve
  按 ownerScope 过滤/校验（跨 owner resolve 返回 NOT_OWNER）。最终 R4-F4
  （不同 sessionId）测试通过：B list=0、get 失败、resolve 失败，A 仍可自解。
- 建议（已落地）：ownerId 入卡与 Key；若真要支持多 owner，仍须注意 records /
  audits / recall 仍是全局（见 §2 边界）。

### R4-F5【中（条件）】同 sessionId + 同 opKey 的跨 owner 成功回执回放，仍能读到 A 的卡和 record —— 已修已验
- 位置：`control-service.mjs` `resolveSensitiveCard` 外层 opKey 的 payload 原为
  `payloadOf(req)`，不含 ownerId；`hydrateSensitiveResult` 的 `getCard/getRecord`
  原先也没带 owner scope。
- 复现：该轮修复后 A/B ownerId 不同、同一 sessionId（fake 的默认 session 也可）
  时，A 用 opKey `r4-replay-resolve` accept 成功；B 用自己的 scope + A 的
  cardId + 同一个 opKey 调 `resolveSensitiveCard`：Session Gate 过；外层
  `am_idempotency` 的 payload 相同 → replay A 成功回执；hydrate 的 getCard 没有
  owner 过滤 → B 拿到 `card.ownerId:'owner-A'`、`record.gist/herWords` 原文
  (`replayed:true`)。根因是 owner 未进外层幂等 scope 且 hydrate 未封口。
- 修复验证：最终 owner preflight 在碰 idempotency 前要求
  `cardsService.listCards({ownerId})` 含该 cardId（否则 NOT_OWNER）；外层 payload
  加 `{...payloadOf(req), ownerId: ownerScope}`；hydrate getCard 带 ownerScope，
  且只有 owner 过滤后的 card 的 recordId 与回执 recordId 相同才 getRecord 并
  attach（否则移除 record）。最终 R4-F5 测试通过：B 不能 replay，也不返回 record。
- 建议（已落地）：ownerId 同时入卡、入 stageKey、入工作幂等 payload；hydrate 必须
  owner-filter；owner preflight 早于 opKey。

## 2. 复核过、**不算**未决 bug / 已满足的验收点

- **pending 生命周期**：敏感请求（gate 过）→ pending 只落 `am_meta` 卡（`sensitive_card.v1:<id>`）
  和 pending opKey 回执；无 `am_record` / `am_appraisal` / `am_touch`，`recall` 无 hit、
  不算 touch。pending 原文只在 am_meta/preview（owner control）里，`recall` /
  `control.search` 不读 am_meta；没有对非 owner 的入口（control gate 先挡）。
- **TTL**：get/list/resolve/stage 懒过期 + `sweepExpired()`；到期边界
  `now>=expiresAt` 正确；expire 会 scrub writeRequest/preview/reason/categories，
  并写 expired 审计。无后台定时 sweeper——若从不再触达任何 card API，过期草稿
  在 am_meta 物理上不会自行消失；这是报告自陈的明示限制（非新 bug，不要把
  “TTL 到期”说成有定时清理保证）。
- **restart**：file SQLite 既有测试通过；pending 跨 close/reopen 仍 pending，
  dismissed 不会自动可写；同 opKey pending 重放仍 pending（不落 record）。
- **四按钮**：accept 仍走原 curiosity/anchor gate（只跳过敏感预检）；敏感 anchor
  省略 entry 的兼容性已通过 `writeRequest.entry` 归一化修好，实测 accept 得
  `entry:'anchor'` 1 条 record；doNotMention 写 record+active record-target DNM，
  recall/read 隐藏；doNotRemember/delete 不写 record；TTL/终态 scrub 见 F3。
- **绕过面**：`sensitiveCategories: []` 已被改为 additive（文本命中优先、无法
  清空），最终实测仍 pending；unknown explicit label 被保守保留；同 opKey
  异 payload 在 pending 回执 / commit 派生回执下都 STALE，不会双写；同 opKey
  pending 重放回同一 card；`handle.write` 全部 action 都走同一写路径。
  直接 repository / 内部 `commitStagedWrite` 仍可跳门，但需 in-process
  store/writeService（handle 不暴露），属既有可信进程边界。
- **opKey / replay**：pending 用原 opKey 回执，accept/doNotMention 的
  `sensitive-card-commit:<entry>:<opKey>` 独立；provider handle 完整链
  `handle.write(敏感)→pending→handle.internal.control.resolveSensitiveCard(accept)→ok→
  handle.recall 命中同一 record` 已复验（0→1 record）。control opKey 的可重试
  失败（pause/UNAVAILABLE）不缓存、同 key 可成功，见 F2。
- **control 鉴权 / shared handle**：group / private / wrong channel、缺 session、
  未绑定、release/dispose、disabled/paused 都由 Session Gate 拒绝；
  `handle.internal.control` 不是绕过门。不同 ownerId 的隔离只覆盖敏感卡
  （F4/F5 修复后）；records、audits、recall 等仍是全局旧设计，M1 文档是单 owner:desk。
  **如果产品真正支持同 provider 多 owner，剩余全局 records/audits/recall 是
  一个仍未做的跨 owner 边界**（本轮只修敏感卡新接线，不把旧设计重复计数）。
- **审计**：普通 herWords/gist 不进入 am_audit note / am_idempotency result；
  F3 的 unknown category 原文泄漏已修复；审计字段只剩 ids/count/enums。

## 3. 文件与测试

- 新增：`test/bug-hunt-round4.test.mjs`（5 条；全部 green，作为回归断言）：
  - `R4-F1` pause 敏感门（原红→绿）
  - `R4-F2` transient opKey 不缓存（原红→绿）
  - `R4-F3` categories 原文 scrubbing/审计（原红→绿）
  - `R4-F4` 不同 ownerId 共享 provider 的 list/get/resolve（原红→绿；builder 的
    `sensitive-card-integration` 也有同类回归）
  - `R4-F5` 同 sessionId+同 opKey 跨 owner 回执回放（原红→绿）
- builder 同时新增了 `test/sensitive-card-integration.test.mjs` 的 round4 回归
  4 条 + F5 1 条（总 13 个集成测试）及相关 `sensitive-card.test.mjs`、
  `README.md` 更新。最终全量 **342/342**。
- 结束建议：** freeze 本快照**；若后续再动 write-service / sensitive-card /
  control-service / provider / handle，请至少重跑本报告 R4-F1…F5 与 provider
  handle accept 链（见 §2）。文档 `design/m1-07-sensitive-report.md` 已由 builder
  同步到 342/342。
