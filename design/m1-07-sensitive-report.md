# M1-07 敏感卡实施报告（已接写入路径）

日期：2026-12-27 · 实施者：m1-sensitive-builder · 状态：**M1-07 服务 + 写入路径 / 控制面 / provider 集成完成（含复核绕过 + round4 + gate-blocker F5 修复）** · 全量 `npm test`：**342/342 通过**。

本轮是在上一版「独立服务」报告上的集成：`write-service` 的 `appraiseAndCommit`、`recordAnchor` 现在默认在写 `am_record` 前过敏感卡；`control-service` 有 owner 鉴权的四按钮入口；provider 的 `handle.internal.control` 操作同一个共享卡实例。

## 0. 复核绕过修复（本轮）

- **绕过 A（opKey 未占）**：pending 阶段现在也用**原 opKey** + 归一化 payload 走 `store.executeOperation` 登记 pending 回执（`am_idempotency` 占位）：同 key 同 payload → 重放 pending 卡（`replayed:true`）；同 key 异 payload → `STALE`（外层事务连新建卡一起回滚）；不能在 pending 后改 payload 写 record。accept / doNotMention 的真实写入改用派生 key `sensitive-card-commit:<entry>:<opKey>`，不撞 pending 回执。原 provider accept 报 UNAVAILABLE（`writeService.write() succeeded without a recordId`，因为 accept 命中 pending 回执）由派生 key 一并修复。
- **绕过 B（自证清空）**：`sensitiveCategories: []` 曾能清空文本命中；现在分类器**总是跑文本分类**，显式 `sensitiveCategories` / `sensitivity` 只能并入追加，`[]` 或缺失不能把文本命中清空；干净文本 + `[]` 仍不敏感。
- 回归：`test/sensitive-card-integration.test.mjs` 新增 `bypass regressions` 用例（写入口 + provider `handle.write` 的同 key 重提/改 payload/首次 []）；旧「[] 覆盖」测试同步修正；全量 332/332 绿。

### round4 bug-hunter 修复

- **全局 pause 前置**：`sensitiveCardGate` 以及 sensitive-card 的 `stageWrite` / `stageSensitive` 都在 classify / getCard / stage 之前判 `isGlobalAutoPaused(store)`。paused 时直接走原 NOT_OWNER 路径（`runOperation` 在占 opKey 前也会判）：**不建卡、不占 opKey、不写审计**。与 handle.write 的前置一致。
- **可恢复失败不缓存 opKey**：`resolveSensitiveCard` 带 opKey 时，如果 cardsService 返回 `NOT_OWNER`（pause 等）或 `UNAVAILABLE`（confidence 瞬时失败等），在 `executeOperation` 回调里 throw，回执回滚（`am_idempotency` 无该 key），返回原失败并补 `replayed:false`；resume / 重试后**同 opKey 可成功**。可恢复码集合 = NOT_OWNER / UNAVAILABLE；其它终态错误照旧。
- **未知 category 标签脱敏**：pending 卡仍保留 `card.categories`（含 callers 传入的标签，供可见卡），但 `am_audit` 的 note 不再拼 categories（stage note 改 `categoryCount`，其它 note 去掉 categories 字段）；所有终态走 `scrubDraft` 时 `categories: []`（并清 writeRequest/preview/reason），所以 delete / TTL 后 `am_meta` 与 `am_audit` 都不再有 caller 标签原文。
- **owner 隔离**：provider 的 `descriptor.ownerId` 由 `handle.write` 写入 `request.ownerId` → 卡 `ownerId` + stageKey 前缀（`ownerId\x1fentry:opKey`）；`createControlService({ownerId})`（provider 按 handle 传入）在 `listSensitiveCards` / `getSensitiveCard` / `resolveSensitiveCard` 都按 owner 过滤 / 校验；sensitive-card 的 get/list/resolve 也接 ownerId 参数并校验（跨 owner resolve → NOT_OWNER，get/list 看不到）。两个 ownerId 共享一个 provider 的回归通过。
- 回归：`test/sensitive-card-integration.test.mjs` 新增 4 项（pause gate + pause→resume resolve 同 opKey、UNAVAILABLE 重试、未知标签 delete/TTL 清除、跨 owner provider），另有 `test/bug-hunt-round4.test.mjs` F1–F4；当时全量 340/340 绿。

### gate-blocker F5 修复：同 sessionId + 同 opKey 的跨 owner 回执回放

- **根因**：`resolveSensitiveCard` 的 opKey 外层 `am_idempotency` payload 之前只用 `payloadOf(req)`（sessionId/context/cardId/action 相同但**没有 ownerId**）。owner B 与 owner A 同 sessionId、同 cardId、同 opKey 时，`store.executeOperation` 会回放 A 的 accepted 回执；随后 `hydrateSensitiveResult` 的 `getCard/getRecord` 又没带 owner 过滤 → B 读到 A card/record 的 gist/herWords。
- **修复 ① owner 进幂等**：`resolveSensitiveCard` 的 opKey payload 现在为 `{...payloadOf(req), ownerId: ownerScope}`（同时仍含 sessionId/context/cardId/action/by 等 caller scope）。同 key 不同 owner → payload hash 冲突，`executeOperation` 抛出 `STALE`，不会回放别人的回执。owner 不一致另在**幂等之前**直接拒绝：owner scope 的 control 先 `listCards({ownerId})` 确认该 cardId 属于自己，否则返回 `NOT_OWNER`（不碰 idempotency）。
- **修复 ② 过滤 hydrate**：`hydrateSensitiveResult` 的 `getCard` 带 `{channelId:'owner:desk', ownerId: ownerScope}`；查不到（被 owner 过滤掉）直接返回 `NOT_OWNER` 且不包含 `record`；record 只有在 **owner 过滤后的 card 的 recordId === 回执 recordId** 时才 `store.getRecord` 并 attach。`listSensitiveCards` 仍用 `listCards({ownerId})`；`getSensitiveCard` 的 getCard 带 ownerId；resolve 委托前做 owner preflight。
- **回归**：`test/sensitive-card-integration.test.mjs` 新增「same sessionId + same opKey across two ownerIds」测试（A accept 成功后 B 用同 scope/同 opKey/A cardId → 拒绝且响应无 gist/herWords；B get 失败、B list 0；A 仍可 get/list；A accept hydrate 的 record 的 id === recordId 且 gist/herWords 正确）；`test/bug-hunt-round4.test.mjs` 的 F5 也通过。全量 **342/342** 绿。

## 1. 改了哪些文件

新增：

| 文件 | 内容 |
|---|---|
| `src/services/sensitive-card.mjs` | 六类分类器（纯函数）＋ pending card 状态机 + owner 权限 + 审计 + 四按钮 + `stageSensitive` 写入接缝 |
| `test/sensitive-card.test.mjs` | 20 个单测：分类（显式只追加不覆盖）/四按钮/pending 不可见/TTL/owner/anchor gate/去重/审计 |
| `test/sensitive-card-integration.test.mjs` | 13 个集成测试：真实 Repository 的写入口/控制面/过期/临时文件 SQLite 重启/完整 provider handle 通路/opKey+[] 绕过回归/round4 pause·UNAVAILABLE·未知标签·跨 owner/F5 同 session+同 opKey 跨 owner 回执 |

修改（都是为集成，未改 core / storage / migrations / recall / contract）：

| 文件 | 改动 |
|---|---|
| `src/services/write-service.mjs` | `appraiseAndCommit` / `recordAnchor` / `write` 加敏感前置门；`commitStagedWrite` 接缝；同 store 自动建 `sensitiveCards` 并挂到 `writeService.sensitiveCards` |
| `src/services/control-service.mjs` | 新增 `listSensitiveCards` / `getSensitiveCard` / `resolveSensitiveCard`（owner 鉴权、别名）；可注入 `sensitiveCards` / `writeService`，否则懒建同 store 的卡服务 |
| `src/provider/associative-memory-provider.mjs` | 每个 handle 的 control service 拿到 `writeService.sensitiveCards`（同一实例；`handle.internal.control` 因此可列出/处理 handle.write 产生的卡） |
| `test/write-service.test.mjs` | FakeStore 增加 meta / DoNotMention 方法；旧的「valid anchor」夹具从 health（会敏感）换成中性 preference，健康 anchor 的写前卡由集成测试覆盖 |
| `test/control-service.test.mjs` | harness 给 control 传 `sensitiveCards`；`seedRecord` 遇到 pending 时用 `resolveSensitiveCard(accept)` 取 record（原来那条 `sensitivity:'family'` 的记录） |
| `test/isolation.test.mjs` | 临时 SQLite 白名单加入 `sensitive-card-integration.test.mjs`（该文件仍受固定时间 / os.tmpdir mkdtemp+rmSync 检查；其它测试仍禁止写文件） |
| `README.md` | 计数 324→342；M1 当前实现里写清敏感卡已接写入路径与控制面与 round4/F5 修复 |

未改 `core/`、`storage/`、`migrations/`、`recall-service.mjs`、`session-gate`、handle 的方法形状；**没有新增表 / 迁移**（见 §5、§9）。

## 2. 写入路径集成（核心）

`createWriteService(...)` 在构造时创建（或用 `opts.sensitiveCards` 注入）共享卡服务，要求 store 具备 Repository 的 `getMeta / setMeta / listMeta / insertAudit / insertDoNotMention`；挂在 `writeService.sensitiveCards`。`createAssociativeMemoryProvider` 的每个 handle 把它传给 `createControlService`。

`appraiseAndCommit(request)`（默认 curiosity）流程：

1. 保持原有 shape / entry 校验与 `entry:'anchor'` 路由。
2. 调 `classifySensitivity(request)`。**非敏感** → `appraiseAndCommitUngated(request)`，返回与以前完全一致（record / Appraisal / 状态 / 审计 / replayed）。
3. 敏感但原 write gate 本来不过（如 `curious !== true`、herWords 空）→ 也走旧路径（Appraisal 仍归档、返回原 `NOT_CURIOUS` / `NO_HER_WORDS`），不产生卡。
4. 敏感且 write gate 过 → 不写 `am_record`。请求归一为 `{...request, entry, sensitivity: sensitivityForRecord(categories)}`；先查该 `entry+opKey` 是否已有卡（`getCardByStageKey`，**幂等检查先于重新判门**），没有卡才判 gate。然后在一个 `store.transaction` 里 `sensitiveCards.stageSensitive(request, entry)`：
   - 首次：建 pending 卡；再用**原 opKey + 归一化 payload** 调 `store.executeOperation` 登记 pending 回执（am_idempotency 占位），返回
     `{ok:true, entry, pending:true, cardId, status:'pending', card, classification, deduped:false, replayed:false}`。
     不写 am_record / am_appraisal / am_touch（所以 pending 不可召回、不算 touch、没有可被 touch 的 record）。
   - 同 key 同 payload：executeOperation 回放 pending 回执，返回同一 pending 卡（`replayed:true, deduped:true`），**不得再写 record**。
   - 同 key 异 payload（哪怕改成干净词，或追加 `sensitiveCategories: []`）：payload hash 冲突 → `STALE`；外层事务把新建卡一并回滚，0 record。
   - 若该 opKey 的卡已 `accepted` 或 `do_not_mention`：跳过重新判门，`commitStagedWrite(normalized)` 用派生 key `sensitive-card-commit:<entry>:<opKey>` 重放已接受的结果（`replayed:true`，同一 recordId），不二次写。
   - 已 `do_not_remember` / `deleted`：`CARD_SETTLED`；已 `expired`：`CARD_EXPIRED`（gate 判门先于时也一样，因先查卡）；均不写。
5. `recordAnchor(request)` 同构：敏感且 anchor gate 过 → pending 卡（`entry:'anchor'`）；非敏感/门拒依旧原路径（anchor 门拒绝码、`ANCHOR_REJECTED` 审计都没变）。`appraiseAndCommit({entry:'anchor'})` 与 `write(...)` 都路由到它。全项目 `insertRecord(` 只有 `appraiseCuriosity` 和 `recordAnchorInner` 两处，两条路径都已覆盖。

**accept 仍走正常 gate**：`sensitive-card` 的 resolve(`accept` / `doNotMention`) 调的是 `writeService.commitStagedWrite(card.writeRequest)`（`commitStagedWrite` 只跳过敏感卡预检；curious===true + herWords、anchor 的 anchorKind/anchorSourceRef/ownerConfirmed/reviewAt、question 状态、confidencePolicy、opKey 幂等都照旧）。旧 `writeService.write()` 现在也会再命中敏感门，所以不能再被直接用敏感请求绕过；非敏感仍等价于旧行为。

**归一化 / 双回执（已处理）**：卡片保存的 writeRequest 是归一化后的 `{...request, entry, sensitivity}`；pending 回执用原 opKey（method 与原写入一致：appraise_and_commit / record_anchor），accept 的实际写入用派生 commit opKey，因此两套回执互不覆盖。为让「原请求再调一次 appraise」正常重放：accepted/do_not_mention 分支用同一归一化 request 调 `commitStagedWrite`；测试覆盖了 `replay.replayed === true && replay.recordId === accepted.recordId`。stage 期间 opKey 被占，同 key 异 payload 即使在新的分类下被判非敏感，也会在 ungated executeOperation 里得到 STALE。

## 3. 控制面（owner 鉴权，`handle.internal.control` 可访问）

`src/services/control-service.mjs` 新增（camelCase + snake_case 别名）：

| 方法 | 入参 | 返回 / 语义 |
|---|---|---|
| `listSensitiveCards(req)` | `{sessionId, context?, status?, entry?, pending?, limit?, offset?}` | owner 才给；`{ok:true, cards:[公共卡…], total, count}`；默认返回全部卡（含终态）；`pending:true` 只列 pending；`status` / `entry` 可字符串或数组 |
| `getSensitiveCard(req)` | `{sessionId, context?, cardId?\|id?}` | `{ok:true, card}` / 失败；owner 才给 |
| `resolveSensitiveCard(req)` | `{sessionId, context?, cardId, action, by?, opKey?}` | owner 鉴权后委托卡片服务；`action ∈ accept / doNotMention / doNotRemember / delete`（也收 snake_case 别名）；`by ∈ owner/her/safety`，默认 owner。返回卡片服务的 `{ok,status,card,cardId,recordId?,record?,writeResult?,doNotMentionId?,doNotMention?}` 或 `{ok:false,code,…}`（`NOT_OWNER / INVALID / NOT_FOUND / CARD_EXPIRED / CARD_SETTLED / STALE`，并透传 gate 错误码） |

- 鉴权：control 自己先 `isAuthorized(req)`（provider 注入的是 Session Gate 的 `gate.authorize(sessionId, context)`）；随后给委托请求补 `channelId:'owner:desk'`，满足卡片服务的默认 channel 检查。错频道 / 无 session / 未绑定 → `NOT_OWNER`，不读不写卡。
- `opKey` 可选：提供时 `resolveSensitiveCard` 走 control-service 的 `store.executeOperation`（method `control_resolve_sensitive_card`），payload 为 caller scope（sessionId/context/cardId/action/by…）**加 `ownerId`**；同 key 同 payload 重放（`replayed:true`，回执后用 owner 过滤的 getCard/getRecord 补回来；同 key 不同 payload / 不同 owner → STALE）；不提供时同卡再按由卡状态机 → CARD_SETTLED。owner scope 的 control 在幂等前还先按 owner 的 listCards 做 card ownership preflight。集成测试覆盖 accept 的 opKey 重放与同 sessionId/同 opKey 跨 owner 拒绝。
- 卡片服务来源：`opts.sensitiveCards`（provider 传的就是 `writeService.sensitiveCards`）→ 否则 `opts.writeService.sensitiveCards` → 都没有时懒建同 store 的 writeService / 卡服务（这条 fallback 已手工 smoke；`control-service.test` 的 harness 现在直接传共享实例）。
- **审计**：四个动作 / stage / 过期都由 sensitive-card 服务写 `am_audit`：action `sensitive_card_staged|accepted|do_not_mention|do_not_remember|deleted|expired`，objectType `am_sensitive_card`，objectId 卡片 id，note 只有 entry/categoryCount/confidence/ids/by 等枚举（**无 herWords/gist/categories 原文**），before/after 只见 hash。控制面 `listAudit` 能看到这些行。
- provider：`createAssociativeMemoryProvider.registerConsumer` 里把 `writeService.sensitiveCards` 传给该 handle 的 `createControlService`；`handle.internal.control` 仍是原来那个非契约 private 对象（未改 handle 方法表）。
- 便捷：`control.listSensitiveCards(scope)`、`control.resolveSensitiveCard({...scope, cardId, action})` 即完成一轮「列卡 → 点按钮」。

### 四按钮语义（写路径版）

| 动作 | 结果 | record | DoNotMention |
|---|---|---|---|
| `accept` | `accepted`，`writeService.commitStagedWrite` 走原 gate 写 record，返回 recordId / record / writeResult | 写 | 否 |
| `doNotMention` | `do_not_mention`，同上写 record，然后 `insertDoNotMention({scope:'owner:desk', target:{kind:'record', ref:recordId}, source:by, state:'active', expiresAt:null})` | 写（不删） | **是**；recall/read 硬过滤，revoke 后可恢复 |
| `doNotRemember` | `do_not_remember`，**不调 writeService**，不写 record / Appraisal | 不写 | 否 |
| `delete` | `deleted`，**不调 writeService**；pending 还没 record 所以无 tombstone；草稿清掉 | 不写 | 否 |
| TTL（`expiresAt=createdAt+cardTtlMs`，默认 24h） | `expired`，边界 `now >= expiresAt`；懒过期（get/list/resolve/stageSensitive）＋ `sweepExpired()` | 不写 | 否 |

- pending 是 `am_meta` 里的卡，不是 `am_record`：**pending 不可被 recall/read，也没有可 touch 的 record**（集成测试断言 findRecords / findTouches 0、recall hits 0）。accept 后才进入普通 record 状态（curiosityState fresh、lastTouchedAt=now、touchCount 0，与旧写路径一致）。
- 终态不可迁移：同一卡再按钮 → `CARD_SETTLED`；到期的卡 → `CARD_EXPIRED`（若已懒过期后再 resolve 则为 CARD_SETTLED，都是 ok:false 且不写）。
- 终态（accept/doNotMention/doNotRemember/delete/expired）都会清掉 `writeRequest` / `preview` / `reason` / `categories` 原文；dead draft 与 caller category 标签不在 am_meta / am_audit 里。accepted/do_not_mention 的正文只在已获同意的 `am_record`。
- 同 opKey 已 dismissed / expired 后再用同请求 appraise：`CARD_SETTLED` / `CARD_EXPIRED`；换新 opKey（新的逻辑尝试）才会再出一张卡。

## 4. 分类器（纯函数，无 I/O）

导出：`classifySensitivity(input)`，`SENSITIVE_CATEGORIES`，`sensitivityForRecord(categories)`，`collectSensitivityText(input)`。

六类 canonical：`health` · `emotion`（含 mental / 心理）· `family` · `relationship` · `third_party` · `personal_info`。

- 输入 string 或对象（`text` / `herWords` / `gist` / `candidate.gist` / `preview.*`）。
- 返回 `{sensitive, categories, reason, confidence, source, matches}`；`source ∈ explicit|keyword|none`；`confidence` 是分类把握（显式=1、正则=0.95、关键词=0.82、第三方词=0.72），不是事实置信度。
- **文本分类总是运行**；显式 `sensitiveCategories` / `sensitivity`（non-none）只能**并集追加**命中，不能覆盖或清空文本命中：`sensitiveCategories: []` 或缺失不等于不敏感。别名归一：mental→emotion、personal-info→personal_info、third-party→third_party 等；未知显式标签仍算 sensitive（保守）。`sensitivity:'none'` 不追加任何东西。
- 关键词 + 个人信息正则（email / 手机号 / 18 位身份证 / 16–19 位卡号）；中英混合，英文按词边界（`friend` 不会命中 `boyfriend`）；特意处理 `男朋友/女朋友` 含“朋友”的误报。多类可同时命中。
- 写回 `am_record.sensitivity`（schema 四值 + none）折叠：relationship→family、personal_info→third_party；多类按 health > emotion > family > third_party 取一个；未知显式标签保守落 third_party。
- 局限：保守关键字/正则，不是医学判断；**pending 卡的 `categories` 保留多类（含 caller 标签），终态 scrub 后为空；record 的 `sensitivity` 只有单值**（多维明细见 §9 待补表）。`confidence` 来自规则权重，不是统计校准。

## 5. 持久化（没有新增表 / 迁移）

- 继续用现有 `am_meta`：key `sensitive_card.v1:<cardId>` → 卡片 JSON。不新增 `am_*` 表，16 张 canonical 表口径、schema tests / migration checksum 都不受影响（schema.test 17 项、repository 15 项保持绿）。
- 只依赖 Repository 现有方法：`getMeta/setMeta/listMeta/insertAudit/insertDoNotMention/getRecord`，迁移/状态更新在 `store.transaction()` 内。pending stage 还通过 `store.executeOperation` 在**原 opKey** 上登记 pending 回执（占位）；accept 写入用派生 `sensitive-card-commit:<entry>:<opKey>` 回执（两套回执独立）。
- **重启**：`test/sensitive-card-integration.test.mjs` 用 os.tmpdir 里的真实 SQLite 文件走 close → reopen（新 Repository + 新 write/control/recall 实例）：pending 卡仍在、仍是 pending；同请求 appraise 仍命中 pending（`pending:true, cardId` 相同），**不会悄悄写 record**；再 accept 仍可写。`doNotRemember` / `delete` 同样跨重启保持终态，同 opKey 再 appraise 返回 CARD_SETTLED、0 record。
- **TTL**：`expiresAt = createdAt + cardTtlMs`（默认 24h，`createWriteService({sensitiveCardTtlMs})` 可设）。`getCard/listCards/resolve/stageSensitive` 都先懒过期；另有 `sweepExpired()`；集成测试覆盖 999ms 仍 pending、边界 expired、同 opKey 再写被拒、草稿从 am_meta 抹掉。
- 终态 scrub：`writeRequest` / `preview` / `reason` 置空；`am_audit` note 不含原文；`requestHash` / `draftHash` / `stageKey`（含 opKey）只作幂等/审计用。pending 的写前草稿只在 meta 里短暂停留（这是出卡后还能 accept 的必要条件，尚未落 record）。
- 幂等：卡片 `entry:opKey` 去重；pending 也登记 am_idempotency 回执：同 key 同 payload → 重放 pending 卡（replayed），同 key 不同 payload → STALE（即使新 payload 被判非敏感，ungated executeOperation 也会因 payload hash 冲突拒绝）。accept/doNotMention 用派生 commit key 写入/重放；accept 后原样 appraise 再次调用会重放已接受结果（replayed，同 recordId）。
- 仍未做的：没有 `am_sensitive_card` 表 / 索引、没有后台定时 TTL sweeper、没有把 pending 卡纳入导出/迁移（M2）。

## 6. 测试

全量 `npm test`（写报告时）：

```text
ℹ tests 342
ℹ pass 342
ℹ fail 0
```

原 324 项全部保留（其中两处因语义变化做了夹具/辅助更新，见 §1）；新增 **13 项** 集成测试（`test/sensitive-card-integration.test.mjs`）+ 外部 round4 bug-hunter 5 项，加上之前的 20 项单测（`test/sensitive-card.test.mjs`）共 38 个敏感卡相关用例（其中本方 33、外部 round4 5；总数 342）。

集成测试覆盖：

1. **写入口**：敏感 appraise → `ok:true, pending:true, cardId`；0 record / 0 Appraisal / 0 touch / recall 0 命中；同请求重试 dedupe 同卡；非敏感直写原样；显式 `sensitiveCategories`（family）出卡；显式 `[]` 不能清文本命中（仍出卡）、干净文本+`[]` 直写；敏感但 `curious:false` 仍走原 NOT_CURIOUS + Appraisal 归档且不出卡。
2. **anchor**：敏感 anchor → pending；accept 后 entry=anchor、sensitivity=health、无 Appraisal；非敏感 anchor 直写；缺 ownerConfirmed 的敏感 anchor 仍返回 OWNER_CONFIRMATION_REQUIRED 不出卡。
3. **控制面四按钮**：`listSensitiveCards` / `getSensitiveCard` / `resolveSensitiveCard` 的 owner 鉴权（group 频道 / 缺失 session → NOT_OWNER）；accept 写 record 后原请求 appraise 重放同一 recordId；再点同卡 CARD_SETTLED 不二次写；doNotMention 写 record + DNM active target=record → recall/read 隐藏、其它 record 仍可见；doNotRemember / delete 不写 record；同 opKey 重试 CARD_SETTLED；审计含 staged/accepted/do_not_mention/do_not_remember/deleted 且无原文；过滤（status/entry）与计数。
4. **TTL**：`sensitiveCardTtlMs:1000` 固定时钟 → 999ms pending、边界 expired、`sweepExpired` 命中、同 opKey appraise `CARD_EXPIRED` 且 0 record、resolve 也 ok:false、meta 无原文。
5. **重启（临时文件 SQLite）**：pending 跨 close/reopen 仍 pending 且同请求 appraise 不写；accept 后写出 record；doNotRemember/delete 跨重启终态、同 opKey 永远 CARD_SETTLED、am_meta 无原文。
6. **完整 provider handle**：`handle.write` 敏感 appraise → pending；`handle.recall` 看不到；`handle.internal.control.listSensitiveCards` 列出 pending（group session 被 Session Gate 拒）；`resolveSensitiveCard(accept)` 后 handle.recall 命中；复用同一个 cards 实例。
7. **绕过回归（新增）**：pending 后同 opKey 同 payload 重放 pending 卡（replayed/deduped，0 record）；同 opKey 改 payload（仍然敏感，或改成干净文本 + `[]`）→ STALE、0 record；**首次**传 `sensitiveCategories: []` → 仍 pending；干净文本 + [] 正常直写；provider `handle.write` 同样通过（同 key 重提 pending，改 payload STALE，accept 返回 record）；以及原有 20 项单测（六类分类/显式合并/四按钮状态/pending 不可见/owner/anchor gate/去重/审计）。
8. **round4 回归**：全局 pause 下直调 appraise → NOT_OWNER、无卡/审计/opKey；pause→resume 后同 opKey resolve 成功（未缓存 NOT_OWNER）；confidence 瞬时 UNAVAILABLE 后同 opKey 重试成功（未缓存 UNAVAILABLE）；未知 category 标签仅在 pending 卡可见、delete/TTL 后 meta/audit 无原文；两个 ownerId 共享一 provider 时 B 不能 list/get/resolve A 的卡，A 仍可 accept。

为保持原有测试绿而做的测试侧改动（都属集成必要）：
- `test/write-service.test.mjs`：FakeStore 补 `meta / getMeta / setMeta / listMeta / doNotMention`（没有这些 `createWriteService` 会按设计抛 INVALID，因为敏感卡需要 Repository 的 meta 审计能力）；原「valid anchor」夹具的 `gist:'我花生过敏' / sensitivity:'health'` 改成中性的 `preference`，原来那条「health anchor 直接写」已不再符合 M1-07 语义，健康 anchor 写前卡由集成测试覆盖。
- `test/control-service.test.mjs`：`createHarness` 传 `sensitiveCards: write.sensitiveCards`；`seedRecord` 对 `sensitivity:'family'` 的 fixture 会先收到 pending，再通过新的 `resolveSensitiveCard(accept)` 取回 record（同时验证了这条控制面通路）。
- `test/isolation.test.mjs`：仅把新的集成测试文件加入「可写 os.tmpdir 临时 SQLite」的白名单（它确实需要 close/reopen 证重启），并对它同样施加固定时间 / mkdtemp under os.tmpdir / rmSync 清理 / 不碰真实数据的检查；其它规则测试的写禁止不变。
- README 计数更新；报告本文件。

## 7. 对照设计 / 任务

- M1-07「敏感类自动写不能静默落库」：**writeService 入口默认拦**（不是可选）。非敏感、gate 拒绝、和本来就要归档的 Appraisal 行为保持不变。
- 四按钮：accept / doNotMention / doNotRemember / delete 各有 `status`、record 写入断言、审计；`doNotMention` 映射到一等 `am_do_not_mention`（record 目标）并由 recall/read 硬过滤。
- 无确认不得不可逆长期化：pending 时无 `am_record`、无 `am_appraisal`、无 `am_touch`；accept 才走原写门。
- v1.1 anchor：accept 经 `writeService.commitStagedWrite → recordAnchorUngated`，不要求 curious，仍校验 anchor 四字段。
- DoNotMention / 隐私：「别提」只过滤不删；终态抹草稿；审计只留 hash/枚举；pending 卡在 `am_meta` 临时存放。
- 持久化：重启后 pending/dismissed 不悄悄变回可写（file SQLite 测试）。

## 8. 已知限制 / 取舍

- **没有 `am_sensitive_card` 表/迁移**：按「尽量小改」用 `am_meta` JSON，schema 16 表口径没动。代价：没有 status/expiresAt 索引（listCards 全表扫 meta）、没有表级 CHECK/外键、TTL 只能懒扫或调用 `sweepExpired()`、卡与 record/DnM 跨表原子性靠本次事务（同一 Repository transaction 内）。
- TTL 不是后台定时：没有定时器；到期在 get/list/resolve/stage 时懒触发，或调用 `sweepExpired()`。生产应每轮/低频调用 sweep。
- 分类器保守（关键字/正则），会误报；用卡让主人选是设计（不是自动决策）。文本分类总是运行；显式 `sensitiveCategories` / `sensitivity` 只做并集追加，`[]` 不会清空文本命中。
- record 上只有折叠后的单值 `sensitivity`（schema 四值）；卡上的多类明细不会写进 record（建议后续加 `am_record.sensitive_categories` JSON 或旁表）。
- 敏感且纯门通过、但其它字段非法（如 decision 非法、question 不存在）的请求会先得到 pending 卡；accept 时再由原 writeService 返回对应 INVALID / 状态错误，卡留 pending。不是绕过，只是卡片比旧错误晚一步。
- `commitStagedWrite` 是代码层内部接缝（只给卡的 accept/doNotMention）：它跳过敏感预检但其他仍走原 gate；没有外部 API 暴露。直接由可信进程调用它是设计内的信任边界（无网络接口）。
- 未增加任何 fish 契约方法 / UI；控制面仍是 `handle.internal.control`（owner 鉴权）的非契约 private 面，四按钮界面/HTTP 仍归 M1-06/M2 的入口。
- 未做物理删除（FTS/向量/备份残留）等 M2-03；M1 的 `delete` 只处理 pending 草稿（无 record 可 tombstone），已 accept 的 record forget/retract 仍走既有控制面。

## 9. 待补表（后续，不是本轮前置）

本轮刻意不改 schema。建议后续迁移新增 `am_sensitive_card`（解决索引/约束/TTL 扫描）与多类明细：

```sql
CREATE TABLE am_sensitive_card (
  id TEXT PRIMARY KEY NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending','accepted','do_not_mention','do_not_remember','deleted','expired')),
  entry TEXT NOT NULL CHECK (entry IN ('curiosity','anchor')),
  categories TEXT NOT NULL,            -- JSON array（多类明细）
  sensitivity TEXT NOT NULL CHECK (sensitivity IN ('health','emotion','family','third_party')),
  reason TEXT, confidence REAL, source TEXT,
  preview TEXT,                        -- JSON；终态置 NULL
  write_request TEXT,                  -- JSON 草稿；终态置 NULL
  draft_hash TEXT, request_hash TEXT,
  stage_key TEXT NOT NULL UNIQUE,      -- entry:opKey
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, expires_at TEXT NOT NULL,
  resolved_at TEXT, resolved_by TEXT,
  record_id TEXT REFERENCES am_record(id) ON DELETE RESTRICT,
  do_not_mention_id TEXT REFERENCES am_do_not_mention(id) ON DELETE RESTRICT
);
CREATE INDEX idx_am_sensitive_card_status_expires ON am_sensitive_card(status, expires_at);
```

迁移时把 `am_meta` 前缀 `sensitive_card.v1:` 的 JSON 卡导入即可（字段一一对应）。另建议给 `am_record` 增加多类敏感明细（`sensitive_categories` JSON 或旁表）或在后续把卡与 record 的关联存进表；当前 `sensitivity` 四值枚举放不下 relation/personal_info 之外的类别信息。
