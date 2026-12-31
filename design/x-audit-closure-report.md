# X-01 / X-04 / X-05 外审关闭审计

> 日期：2026-12-27（Asia/Shanghai）｜执行：x-audit-closure-builder（独立复核）
> **21:15 复审后修订**：X-01 已补 anchor pin/unpin 的 `handle.update` / provider-private
> 面，以及 safety notice → acknowledge → revoke（新增 3 条真 file SQLite 测试），改判
> **CLOSED**；X-04 / X-05 维持 CLOSED。（历史：20:24 曾因 pin/unpin、safety 缺口改判
> PARTIAL；21:07 lead 复审要求补齐后重新收口。）
> 对象：外审 P0-1 / P0-4 / P0-5 的“关闭证据”，不是重做功能设计，也不改 gate 矩阵或任务表。
> 原文来源：工作区 `design/associative-memory-external-audit-v1.0.md` §P0-1（L17-23）、§P0-4（L43-49）、
> §P0-5（L51-57）；任务行见 `associative-memory-tasks-v1.0.pending-update.md`（锁读出）X-01/X-04/X-05；
> 设计 v1.1 见 `associative-memory-design-v1.0.md` A1（L61）、§4.7（L366）、§11 M1（L546）。
> 行号是 21:15 文件快照（之后并行改动可能漂移）；以引用的函数名 / 测试名为准。

## 0. 总裁决

| 项 | 外审项 | 裁决 | 一句话 |
|---|---|---|---|
| X-01 | P0-1 好奇硬门与陪聊刚需 | **CLOSED** | anchor 第二条窄入口可用：不要求 curious、不计好奇、不能绕过好奇门、写审计；21:15 已补 anchor pin/unpin 的 `handle.update` 面＋safety 立即告知/确认/撤销（新 3 测） |
| X-04 | P0-4 知情、暂停、删除晚于写入 | **CLOSED** | 写前敏感卡（可见/可拒/可删）＋M1 控制面（清单/暂停/删除/why/DNM/全局暂停）全部有实现与测试；四按钮＝接受/别提/别记/删 |
| X-05 | P0-5 最小写链三缺口 | **CLOSED** | inquiryId 可空；opKey 在 BEGIN IMMEDIATE 内占位且并发只有一个业务效果；attempt 级 key 有新回归；forget 同事务清正文+FTS，回执/审计只 id/hash，备份按保留期 |

**基线**：审计开始（20:04）`npm test` = tests 642 / pass 642 / fail 0；21:07 lead 复审时
687/687；21:27 bug hunt 时 707 tests（9 红）。本 lane 累计新增 8 条测试：
`test/write-service.test.mjs` +1（X-05）、`test/control-service.test.mjs` +1（pin/unpin）、
`test/x01-anchor-closure.test.mjs` +3（update pin/unpin 持久、safety notice 内容、
ack/revoke）、`test/settings-service.test.mjs` +2、`test/settings-ui.test.mjs` +1
（21:27 bug hunt 收尾：viewModel/UI 可见 ack/revoke + sensitive accept）。
**21:30:21 全量 `npm test` = 713 tests / 713 pass / 0 fail / 0 skipped**（含并行 lane 的
M0-05/X-07 修复与新增测试）。本 lane 未改 README、迁移、任务表。

## 1. X-01 — 外审 P0-1 好奇硬门与陪聊/任务刚需（CLOSED）

### 1.1 原文

外审 P0-1：「唯一自动写入门是 curious===true 且 herWords 非空」会漏掉生日、过敏、承诺；
裁决点：要么接受「永远不记不好奇的事」，要么**开第二条入口（主人明确要求/承诺/安全关键事实，
带来源、可复核、可撤回）**。任务行要求：「v1.1 已加 anchor 第二入口；关闭证据：M1-04 测试
证明 anchor 不要求 curious、不计好奇统计、不能绕过好奇门；写审计台账。」

设计 v1.1 的落地：A1/§4.7 `record_anchor`，`anchorKind ∈ {owner_directive, owner_confirm,
commitment, safety, key_date, preference}`；`anchorSourceRef`、`ownerConfirmed`、`reviewAt`
必填；不要求 curious；不写 belief；不进 14/28 衰减；不参与 touch；可见可删；reviewAt
到期只进复核队列。

### 1.2 逐项：验收 → 现有证据 → 判定

| # | 验收点 | 实现/测试证据（本仓库） | 判定 |
|---|---|---|---|
| 1 | **第二条入口存在、可经 provider 调用** | `src/core/write-gates.mjs:71` `gateAnchor`；`src/services/write-service.mjs:1546` `recordAnchorInner` / `:1720` `recordAnchor`；`src/provider/handle.mjs:2001` `write({action:'record_anchor'})` 路由、`:2659/:2662` internal 别名；`test/m1-exit.e2e.test.mjs:467` 经真 handle/provider 写 anchor（entry=anchor、无 question/Appraisal、why 可见） | PASS |
| 2 | **必填四字段、六种 anchorKind** | `test/write-gates.test.mjs:86` 全部 kind 通过、`:99/:109/:119/:129/:139` 缺/错 kind、source、confirm、reviewAt 拒、`:149` now 缺失抛 INVALID；`test/write-service.test.mjs:1019` 12 个反例全拒且 `anchor_rejected` 逐条审计；`test/confidence.test.mjs:634/:652/:681` anchor 0.7 规则与缺字段不升 active | PASS |
| 3 | **不要求 curious；herWords 可空；不写 Appraisal、不写 belief** | `test/write-service.test.mjs:954`（无 curious、无 Appraisal、无 question、`herWords` 可 null、`belief` 键不存在）；`test/write-gates.test.mjs:80`（带 curious:false 也过 gateAnchor）；e2e:467 实际 `ownerConfirmed/anchorSourceRef/reviewAt` 落库 | PASS |
| 4 | **不计好奇统计（不进 14/28、不被 touch）** | `test/curiosity-decay.test.mjs:333` anchor 永不 decay/expire、无 decay audit；`test/lifecycle.test.mjs:312/:682` anchor 不过 14/28、不接受 touch；`test/write-service.test.mjs:994-1000` 90 天后 curiosityState/lastTouchedAt 不变；`src/services/settings-service.mjs:1021-1028` counts 把 `record.entry==='anchor'` 单独计入 `counts.anchors`（settings 测试 view 也断言） | PASS（结构性排除；没有聚合指标，见遗留） |
| 5 | **不能绕过好奇门 / 反向也不能绕 anchor gate** | `test/write-gates.test.mjs:173` anchor 字段不能救失败的 curiosity；`:211` curiosity 字段不能补 anchor 的 ownerConfirmed/reviewAt；`:235` 未知/缺 entry 拒；`test/write-service.test.mjs:886` 真写路径两方向反例 + `anchorRejected` | PASS |
| 6 | **写审计台账** | `anchor_recorded`：`test/write-service.test.mjs:991`、`test/control-service.test.mjs:648`（whyRemembered.audits 含 anchor_recorded）；`anchor_rejected`：`test/write-service.test.mjs:1051` = 反例数（12）；`anchor_reviewed`：settings 测试 L573-577；`record_forgotten` 对 anchor 同样（cleanup 测试 L985） | PASS |
| 7 | **M1 可见/可删（含重启后）** | `test/m1-exit.e2e.test.mjs:822-838` 重启后 list 仍有该 anchor、control.delete 后 forgotten+tombstone+read null；`test/control-service.test.mjs:582` whyRemembered 返回 `chain=[anchor,record]` 与 anchor 来源；`test/cleanup.test.mjs:985` anchor 的 gist 可抹、来源指针保留 | PASS |
| 8 | **reviewAt 复核（可复核/可撤回）** | 不在 M1-04 原证据里，但 **M2-04 已补**：`src/services/settings-service.mjs:585` `anchorQueue`、`:605` `anchorReviewQueue`、`:917` `reviewAnchor`；`test/settings-service.test.mjs:498` due 队列只读、到期不自动改状态、renew 只改 reviewAt/updatedAt 并写 anchor_reviewed、retract/delete；`:906` 所有 decision 都必须 anchor 且可复核（curiosity/已 retracted 不得借道）。经 `handle.internal.settings`（handle.mjs:2692）可达 | PASS（M2-04 后端） |
| 9 | **范围/入口是否真有人用得上** | 六 kind 都有 gate 正例；e2e 用 preference 走 `handle.write`；`test/settings-service.test.mjs:149/:498` 经 settings 读 anchor 队列。`record_anchor` 不是 fish 契约 11 方法，而是 provider-private 路由（设计如此，manifest 不加 tool） | PASS（本地/隔离） |
| 10 | **anchor pin/unpin（control + update + provider-private 面，20:24→21:15 补）** | `src/services/control-service.mjs` `pinRecord`/`unpinRecord`（别名 pin/unpin）＋`CONTROL_AUDIT.RECORD_PINNED/RECORD_UNPINNED`、settings delegates；`src/provider/handle.mjs` 的 fish 契约 `update` 现支持 `{recordId, opKey, pinned:true|false}` / `action:'pin'|'unpin'`（其他 update 载荷仍拒），`handle.internal.anchor.{pin,unpin}` 为 gated provider-private 面。`test/control-service.test.mjs` + `test/x01-anchor-closure.test.mjs` #1：只改 pinned/updatedAt、`record_pinned` 审计、opKey 重放不重写、changed:false、非 owner/伪 context/未绑定 session/forgotten/缺 opKey 拒、0 touch；**close→reopen 后 pinned 状态与审计仍在** | PASS |
| 11 | **safety 立即告知（21:15 补）** | safety anchor 写成功后：`am_meta` 建 `anchor_safety_notice.v1:<recordId>`（只 noticeId/recordId/status/时间戳，**无正文**，不污染 deletion_residual）＋ `anchor_safety_notified` 审计；`record_anchor` 返回带 `safetyNotice`（gist/anchorSourceRef/reviewAt/ownerConfirmed/message/canRevoke/status）。`control.listSafetyNotices` / `handle.internal.anchor.listSafetyNotices` owner-only 可读。`test/x01-anchor-closure.test.mjs` #2：内容、审计、list、非 owner 拒、opKey 重放不重复 | PASS |
| 12 | **safety 确认 / 撤销（21:15 补）** | `control.acknowledgeSafetyNotice` / `revokeSafetyNotice`（= `handle.internal.anchor.*`）：pending→acknowledged→revoked；ack 写 `anchor_safety_acknowledged`；revoke 复用 `deleteInner`（state=forgotten、清 gist/herWords、tombstone、FTS 清、deletion_residual=0）＋ `anchor_safety_revoked` 审计；opKey 幂等、new-key 再做 changed:false、revoked 后 ack=INVALID。`test/x01-anchor-closure.test.mjs` #3：伪造 owner 拒、ack/revoke 幂等、revoke 后 read null、重启仍 revoked | PASS |

### 1.3 21:07→21:15 补齐的两个缺口

1. **pin/unpin 的 update/fish 面（已补）**：`src/provider/handle.mjs` 的 fish 契约
   `update` 不再只是 UNAVAILABLE；它只接受 anchor pin/unpin：`pinned:true|false`，或
   `action:'pin'|'unpin'`（别名 `anchor_pin` / `anchor_unpin`），要求 owner:desk gate、
   recordId + opKey。`handle.internal.anchor.{pin,unpin}`（= `anchorPin/anchorUnpin`）
   是 provider-private 接口，走 handle.authorize（disposed / transfer-frozen 亦拒）。
   底层 control 的 `pinRecord`/`unpinRecord` 只改 `pinned`/`updatedAt`、写
   `record_pinned`/`record_unpinned` 审计、opKey 幂等、0 touch。**新测试 #1**：真
   file SQLite + provider；伪 context / 未绑定 session 拒且不写；同 key 重放不重复
   审计；pin→unpin→重新 pin；close→reopen 后 pinned 与审计仍在；再 unpin→reopen
   保持 false。
2. **safety 告知 / 确认 / 撤销（已补）**：
   - 写 safety anchor 成功：同事务 `am_meta` 建 `anchor_safety_notice.v1:<recordId>`
     （只 noticeId/recordId/status/时间戳，**不含正文**；不污染 deletion_residual）＋
     `anchor_safety_notified` 审计。`record_anchor` 的返回立即带 `safetyNotice`
     （noticeId、recordId、anchorKind:'safety'、status:'pending'、gist、anchorSourceRef、
     reviewAt、ownerConfirmed、canRevoke、message：“安全相关记忆已暂存：<gist>。请主人
     确认；如不希望记住，可撤销。”）。
   - owner-only `control.listSafetyNotices({status?})` / `handle.internal.anchor.listSafetyNotices`
     读回同一内容。
   - `acknowledgeSafetyNotice`：pending→acknowledged（写 `anchor_safety_acknowledged`）；
     `revokeSafetyNotice`：复用 `deleteInner` 的 M2-03 forget（state=forgotten、清
     gist/herWords、tombstone、FTS、deletion_residual=0），再写 `anchor_safety_revoked`。
     两者都 owner-gated、opKey 幂等（同 key 回放 replayed；新 key 再做 changed:false 不
     重复审计）；revoked 后 ack → INVALID。
   - **新测试 #2/#3**（`test/x01-anchor-closure.test.mjs`）：notice 内容/审计/列表、
     非 owner / 伪 context / 未绑定 session 不能 list/ack/revoke、ack/revoke 幂等、
     revoke 后 record forgotten + gist '' + tombstone + read null + 重启仍 revoked。
3. **fish 私有接口**：`handle.internal.anchor.*` 已加并测试（gated owner）。
   **未改 manifest.tools**（仍只有 `assocmem_touch`，不发明无设计授权的 tool 名）；
   fish 契约的 `update` 面是上面第 1 条；`handle.update` 对 pin/unpin 之外的载荷仍
   明确拒绝（无签名，不扩范围）。
4. **仍属本地/隔离边界（不阻断 X-01 本地关闭）**：M0-08 已实测——fish 1.3.5 无
   update/ write/consolidate 调用点（真实语义未证实，自定义签名冻结）；M0-09 裁决 STOP
   未放行实机；无真实 DSH 设置页；无 push 通知通道（notice 由 record_anchor
   同步返回 + owner 列表）；reviewAt 队列为 M2-04 settings 后端、`M15-01-09` 旧矩阵仍
   NOT_VERIFIED 待 lead 回填；“不计好奇统计”是 entry 结构排除 + settings counts 单列
   （X-07 已改；未拿它做统计证明）。

### 1.4 X-01 裁决

**CLOSED（21:15 补齐后；本地/隔离）**。外审 P0-1 的核心第二入口与四条 gate 证据
闭合；点名缺口已补：anchor pin/unpin 有 fish `update` 面（+ provider-private anchor 面）
与持久化/伪造 owner/去重测试；safety 写入立即返回 notice、owner 可 list/ack/revoke，
撤回复用 forget 并带审计。未声称真实 fish 实机 / M0 gate 已过。

### 1.5 21:27–21:30 bug hunt 收尾（reviewer 4 点）

1. **owner 可见路径补上**：`settings.getViewModel` 新增 `safetyNotices: {notices,total,
   pendingCount}` 与 `counts.pendingSafetyNotices`（ack/revoke 也经 settings delegates）；
   `src/ui/settings-page.mjs` 加「安全告知（safety anchor）」段（status/gist/来源/message；
   pending→「确认」`data-ui=safety-ack`，canRevoke→「撤销并遗忘」`safety-revoke`）；
   `src/ui/settings-server.mjs` 加 owner 的 `safety.list/safety.ack/safety.revoke` action
   （固定 ownerRequest scope + owner token，不许 body/query 换 owner）；capabilities 与
   navigation 加 `safetyNotices`。非 owner 仍 `view:null`、不泄露 notice。
   **sensitive-card 交互**：敏感 safety anchor 先 pending card（无 record → view 0 条）；
   `resolveSensitiveCard(accept)` 后 record 落库，view 顶层 `safetyNotices` 立刻能查到
   pending notice。新增 settings-service 测 2 条 + settings-ui 测 1 条（HTTP ack→revoke）。
2. **revoke 后旧 ack 重放**：`hydrateSafetyNotice` 按当前 record/meta 重算 notice 并把顶层
   `status` 对齐；`acknowledgeSafetyNotice` 对已 revoked 的回放返回 `ok:false,
   code:INVALID`（顶层 status=revoked，不再承认旧 acknowledged）。BH-XLOCAL-05 绿。
3. **message 随状态**：pending=“请主人确认…可撤销”；acknowledged=“已确认保留…仍可撤销”
   （不再请确认）；revoked=“已撤销并遗忘”（不含请确认/可撤销）。BH-XLOCAL-06 绿。
4. **pending 敏感 anchor 埋点**：`noteWriteTelemetry` anchor 分支对 `out.pending===true`
   → outcome `pending_sensitive`（不再 passed）。BH-XLOCAL-08 绿。

并行 lane 同批修了 BH-XLOCAL-01/02/03/04（M0-05 epoch 后置复验 + projection guard）与
BH-XLOCAL-07/09（X-07 non-ASCII opKey / window counts）；**21:30:21 全量 713/713 pass、
0 fail**（`test/bug-hunt-x-local.test.mjs` 9/9；`settings-service` 12、`settings-ui` 5、
`x01-anchor-closure` 3）。本 lane 此轮新增 3 条测试：settings-service +2、settings-ui +1。

## 2. X-04 — 外审 P0-4 知情、暂停、删除晚于写入

### 2.1 原文

外审 P0-4（L43-49）：「敏感类别应在写入时就可见、可拒、可删，至少 M1 给最小清单 + 暂停 +
删除（完整设置页可到 M2）。把『别提 / 别记 / 别推』拆成三种语义；自动写敏感类先问一句
再存；给『为什么记得我』的说明。」任务行：M1-06 控制面＋M1-07 写前敏感卡：
可见、可拒、可删；why remembered、DoNotMention、全局暂停均有测试。

### 2.2 逐项：验收 → 现有证据 → 判定

| # | 验收点 | 实现/测试证据 | 判定 |
|---|---|---|---|
| 1 | **写前可见**：敏感类别先出卡、不静默落库 | `src/services/sensitive-card.mjs:467` 六类分类（health/emotion/family/relationship/third_party/personal_info）；`:968` `stageWrite`；`test/sensitive-card.test.mjs:220` 敏感写 → pending 卡、0 record/0 Appraisal/0 touch、recall 看不到；`:137` 文本总是分类且 `sensitiveCategories:[]` 不能清文本命中（防绕过）；`:782` 各终态审计无原文、草稿不留 am_meta；`test/sensitive-card-integration.test.mjs:146/:244/:535/:614`（写前卡、绕过回归、TTL 草稿清除、重启终态） | PASS |
| 2 | **可拒**：四按钮＝接受/别提/别记/删 在写入时可用 | `test/sensitive-card.test.mjs:342/:387/:433/:469/:503`（accept 回原 gate 写；doNotMention 写 record 后加 record 目标 DNM；doNotRemember 不写 record；delete 清草稿）；`test/sensitive-card-integration.test.mjs:385` 经 owner-only control 走四按钮；`:663` 经真 provider handle 出卡→list→accept 后 recall 能命中；`:324` anchor 同样先出卡 | PASS |
| 3 | **可删**：写后能否删干净 | M1 控制面 `deleteRecord`（control-service.mjs:729）→ M2-03 同事务清 `gist/her_words`+FTS+tombstone：`test/cleanup.test.mjs:208`（同事务后 canonical 正文空、FTS 行 0、read/recall/control.search 不可见、`deletion_residual:0`）；`:290` 回执/审计只有 id/hash；`:347` 删后未 catchUp 就“杀进程”重开仍不可见；`:401` tombstone 写失败全回滚；`:560` 向量候选回查 canonical/tombstone；`:611` residual 检出器非恒 0 | PASS |
| 4 | **单条暂停 / 全局暂停（别推）** | `test/control-service.test.mjs:318` pause → recall/read 隐藏，记录仍在、3 个 touch 字段不变、0 am_touch；resume 恢复；`:661` 全局 pause 阻断自动 recall/read/write，control（list/get/why/pause）仍可用，resume 后同一 opKey 可写；`test/settings-service.test.mjs:446` view 显示 paused；`src/services/control-flags.mjs` fail-closed | PASS |
| 5 | **DoNotMention（别提）** | 一等数据 + add/revoke：`test/control-service.test.mjs:458` add→recall/read/projection 过滤→revoke 恢复→record 未删；`test/dnm-fullpath.test.mjs` 11 条覆盖 read/recall/Projection/callback/association/index/export 全路径、scope/expiry/revoke、validTo/坏 now fail-closed、record 与 term 两类；`test/bug-hunt-m15-round6.test.mjs` 修了 term 扫 `whyNow/gap.*/anchorSourceRef` 与伪造 channelId | PASS |
| 6 | **为什么记得（why remembered）** | `test/control-service.test.mjs:582` question→appraisal→evidence→touch→anchor→record 链 + 相关 audits、纯读；`test/m1-exit.e2e.test.mjs:497` 走 provider control；anchor 的 anchorKind/sourceRef/ownerConfirmed/reviewAt 也带出 | PASS |
| 7 | **控制面/owner 鉴权/审计无原文** | `test/control-service.test.mjs:180` 非 owner 全方法拒且不写；`:247` list/search 字段与只读；`:770` 每个 mutation 恰一条 hash-only audit；`:825` opKey 幂等；control 在 handle.internal（handle.mjs:2669） | PASS |
| 8 | **三种语义分开（别提≠别记≠别推≠删）** | 别提 = DNM 硬过滤、记录仍在（control 458）；别记 = 敏感卡 `doNotRemember` 不写 record（sensitive-card 433）；别推 = `paused`/全局 pause 跳过 recall/注入但可恢复（control 318/661）；删 = forget 抹正文+tombstone（cleanup 208）。四条状态互不等价，各有审计 | PASS |
| 9 | **敏感面也走同一控制面/权限** | `test/sensitive-card-integration.test.mjs:385` list/get/resolveSensitiveCard owner-only；`:790/:835/:869/:913/:994` 全局 pause、UNAVAILABLE、未知类目、双 owner、同 sessionId 同 opKey 跨 owner 回放等回归；settings 委托 `listSensitiveCards/resolveSensitiveCard`（settings-service.mjs:1220-1224） | PASS |

### 2.3 遗留（不阻断 X-04）

- **真实界面**：本审计开始点（20:04）只有 M2-04 后端 view-model；并行 lane 之后补了
  本地 HTTP settings 页 + 3 条 `settings-ui.test.mjs`（这在我基线之后）。它不是 X-04
  的 M1 最小控制面要求；完整 DSH 原生 settings.section 插件仍未装。
- `forget` 不删 fish 原生 `events.jsonl`（设计明说，不在 provider 权限内）；按设计保留
  evidence quote / question / appraisal / touch 来路文本（不是可检索面、不进
  `deletion_residual`；若要连同来路一起抹需另立任务，见 m2-03 report §未解最后一条）。
- DNM 不是删除、暂停不是删除（设计语义）；DNM 过期/撤销恢复可见是预期（dnm-fullpath）。
- 敏感卡的 TTL 是懒过期 + `sweepExpired()`，没有后台定时器（设计：不新增 fish 定时器）；
  依赖宿主下一轮/低频调用。

### 2.4 X-04 裁决

**CLOSED**。对 P0-4 的四个要求（写前可见/可拒、M1 最小清单+暂停+删除、三语义分开、
「为什么记得我」说明）逐项有真 Repository / provider 测试；「可删」已由 M2-03 的
同事务清理与删后未索引重开测试补齐，不再只是 state 标记。

## 3. X-05 — 外审 P0-5 最小写链三处硬缺口

### 3.1 原文

外审 P0-5（L51-57）三个缺口：
① `appraise_and_commit` 的 inquiryId 必填，但 M1 链没有 `begin_inquiry`；要么允许
   `inquiryId?` 为空，要么把 begin_inquiry 纳入 M1。
② 幂等预检在 `BEGIN IMMEDIATE` 之前（并发同 opKey 会撞唯一键）；`opKey=inquiryId` 在
   decision=retry 后变成同 key 不同载荷 → STALE；open_question 的 key 含还没生成的 id。
③ forget 依赖提交后才清的索引（失败就被搜到）；`am_idempotency.result_json`、审计、
   备份快照、turn trace 可能留原文；`deletion_residual=0` 无阻断机制。

### 3.2 逐项：验收 → 现有证据 → 判定

| # | 验收点 | 实现/测试证据 | 判定 |
|---|---|---|---|
| 1 | **inquiryId? 可空；给了必须同 question 且存在** | `src/services/write-service.mjs:1039-1052`（undefined/null→null；非法/不存在/不匹配 → INVALID，未写 Appraisal）；`test/write-service.test.mjs:828` 无 inquiry → ok + appraisal.inquiryId null；有 inquiry 同题 → 存；missing→INVALID；别题 inquiry→INVALID；本轮新真 Repository 回归 `test/write-service.test.mjs:1440` 第二次尝试不带 inquiryId 也 ok | PASS |
| 2 | **锁内占 opKey（并发同一 key 只一个业务效果）** | `src/storage/repository.mjs:635-682` 顶层 `BEGIN IMMEDIATE`；`:733` `executeOperation` 整个 `this.transaction(...)` 内读 `am_idempotency`→INSERT 占位（:757）→fn→UPDATE 回执；`test/repository.test.mjs:1066` 两个独立 SQLite 连接/Worker 同时同 opKey race：一个 replayed:false、一个 replayed:true，am_encounter=1、am_idempotency=1；`:491` 同 key 异载荷 STALE 无副作用；`:814` 写原语 BEGIN IMMEDIATE | PASS |
| 3 | **attempt 级 key；同 key 改载荷 STALE、新 attempt 成功** | `src/storage/repository.mjs:50` `buildOpKey(ownerId,sessionId,method,operationId)`；`test/repository.test.mjs:423` 同 attempt 回放不重跑、新 attempt 再跑、buildOpKey 不按 inquiryId；`test/write-service.test.mjs:633`+`:737` 的 skip/park/retry 与“retry→第二次 commit”都用新 opKey 成功。**本轮新增** `test/write-service.test.mjs:1440`：真 Repository + 真 begin_inquiry；用 inquiryId 作 opKey 第一次 retry 成功，第二次 commit 复用同 key → STALE（旧约定必踩），换新 opKey 成功且可不再给 inquiryId | PASS（调用方约定，非服务端派生；见遗留） |
| 4 | **forget 同事务清 canonical 正文 + FTS** | `src/services/cleanup-service.mjs` `removeRecordFromFts`(:163) 被 `control-service.mjs` 的 delete 同事务调用（:661-723）；`migrations/002_cleanup_forget.sql` 放宽 forgotten 的 CHECK；`test/cleanup.test.mjs:208` 同事务后 gist='' herWords=null FTS 0、read/recall/search/control.search 不可见、deletion_residual 0；`:347` 删后未跑 catchUp 即 close/reopen 仍不可见、ghost FTS 过滤、rebuild 不复活；`:401` 同事务回滚；`:444` 坏 FTS 表被 drop；`:481` 从未建索引也成；`:1012` 002 原位升级保留行/FK | PASS |
| 5 | **向量候选回查 canonical tombstone** | 本机无 sqlite-vec（`detectVectorSupport().available===false`，FTS5+keyword 为 active path）；`src/services/cleanup-service.mjs:226` `filterVectorCandidateIds` 回 canonical 判 state/tombstone/paused/有效期/DNM；`test/cleanup.test.mjs:560` tombstone/retracted/missing/DNM 全被挡且报告 vector.available:false fallback；`test/cleanup.test.mjs:611` residual.checks.vector 非恒 0 | PASS（仅闸 + fallback；无真向量，见遗留） |
| 6 | **回执 / 审计 / meta / 备份不留原文** | `test/cleanup.test.mjs:290` forget 后 receipt.result_json 无 gist/herWords；全库扫描 audit/idempotency 不含原正文；`:611` 往 audit note / receipt / meta / ghost FTS 塞正文→residual>0，清掉→0；`:747` 轮转 keep/maxAgeDays/前缀隔离/dryRun；`:821` createBackup owner 门+VACUUM+sha256+rotate，旧备份保留期含原文（不宣称瞬时 0）；`:887` export owner-gated + 默认脱敏；`cleanup-wiring.test.mjs:124` handle.internal.cleanup gated | PASS |
| 7 | **turn trace / 同轮内存态不残留** | `test/cleanup-wiring.test.mjs:234` associate→record_understanding（candidate.why 含正文）→forget 后 associationState candidates/notes/used 全空、record_understanding/markCandidate 拒、recall/read/export/projection 无正文、deletion_residual.visibility 1→0；projection runtime 只存 shown ids/context ids（src/provider/projection-runtime.mjs 第 88-105 行），不存正文 | PASS |
| 8 | **deletion_residual 自动算且不是常数 0** | `test/cleanup.test.mjs:611` 删除前 canonical/fts/indexSearch >0；人工塞回 audit/receipt/meta/ghost FTS/visibility 逐项检出；删后=0；`:1103` 一字正文不误报；`cleanup.test.mjs:227` delete 返回 `deletion_residual:0` | PASS |

### 3.3 遗留（不阻断 X-05）

- **opKey 仍由调用方生成**：服务端只认传入 opKey，不能验证它是否真来自新 attemptId；
  `buildOpKey` 已导出但 write-service 内部不自动派生（设计 §6 明说由调用前生成）。本轮
  新增 1440 的回归把这个约定钉住：`opKey=inquiryId` 的第二次 retry 会 STALE，新 key 才过。
- **真向量路径没实现**：无 sqlite-vec；只做了 canonical 回查闸与 FTS5+keyword fallback，
  不称“向量已验”。
- **备份不是瞬时 0**：按 keep/maxAgeDays 轮转（默认 createBackup 后转一次，其余靠调用方
  触发；无 timer）；`deletion_residual` 不含备份；after-forget 新备份已无正文（:821）。
- **按设计保留的来路**：evidence quote / question / appraisal / touch 文本保留，不在
  `deletion_residual` 的检索面（m2-03 report）；fish `events.jsonl` 不碰（设计）。
- **没有新崩溃注入测试的进程级实现**：cleanup 的 `347` 是 close/reopen（同进程内 close
  + 新 Repository）模拟“提交后索引前死”，不是 kill -9；结论按已测范围说。

### 3.4 X-05 裁决

**CLOSED**。外审三缺口逐项有对应实现与新/旧测试：inquiryId 可空已测；opKey 占位在
`BEGIN IMMEDIATE` 之后并由双连接 race 证明；attempt 级 key 有 `buildOpKey` 与 retry 回归
（本轮补 1 条）；forget 同事务清正文+FTS、删除后索引前重开、回执/审计安全、残检查与
备份保留期都有测试。

## 4. 本轮改动

- `test/write-service.test.mjs`：文件末尾新增 1 条真 Repository 回归（X-05）
  `real Repository integration: a new appraisal attempt needs a new opKey (inquiryId is not an opKey); inquiryId stays optional`（:1440）。
  断言：begin_inquiry → 以 inquiryId 为 opKey 的 retry 成功 → 同 key 换 decision=commit
  （同 inquiry）→ `STALE` 且不新增 record → 新 opKey + 省略 inquiryId → commit 成功
  （appraisal.inquiryId=null、question answered、2 record）。
- 20:24（review 后）为 **anchor pin/unpin** 补最小实现（不改大）：
  `src/services/control-service.mjs` 加 `CONTROL_AUDIT.RECORD_PINNED/RECORD_UNPINNED`、
  `setPinnedInner`、`pinRecord`/`unpinRecord`（别名 pin/unpin）并挂到 service；
  `src/services/settings-service.mjs` 加 4 个 delegates；`test/control-service.test.mjs`
  加 1 条 pin/unpin 测试，原「every mutation...」audit 测试的断言 8→10 并补 pin/unpin
  调用，owner-gate 测试补 2 个 denied 调用。只改 `pinned`/`updatedAt`，不是 touch/state。
- 21:15（lead 复审后）补齐 X-01 的剩余缺口：
  - 新 `src/services/anchor-safety-notice.mjs`：notice 文案/状态/`anchor_safety_notice.v1:`
    key 的纯 helper（`anchorSafetyNoticeView`、`readAnchorSafetyNotice`）。
  - `src/services/write-service.mjs`：safety anchor 写入同事务建 am_meta notice + 写
    `anchor_safety_notified` 审计；`hydrateAnchorResult` 返回 `safetyNotice`。
  - `src/services/control-service.mjs`：新增 `CONTROL_AUDIT.ANCHOR_SAFETY_ACKNOWLEDGED`
    /`ANCHOR_SAFETY_REVOKED`；`listSafetyNotices`、`acknowledgeSafetyNotice`、
    `revokeSafetyNotice`（revoke 用 deleteInner → M2-03 forget + 审计）。
  - `src/services/settings-service.mjs`：加 safety 三个 delegates（有则委托）。
  - `src/provider/handle.mjs`：fish 契约 `update` 只对 anchor pin/unpin 放开
    （`pinned:boolean` 或 `action:'pin'|'unpin'`），其他 update 载荷 INVALID；
    `anchorControlCall` + `handle.internal.anchor.{pin,unpin,listSafetyNotices,
    acknowledgeSafetyNotice,revokeSafetyNotice}`。
  - 新 `test/x01-anchor-closure.test.mjs`（3 条，真 file SQLite + provider；使用
    m1-exit harness 的 os.tmpdir 临时库并清理）；`test/control-service.test.mjs`
    的 audit 全覆盖测试加 safety ack/revoke（10→13 行、forgotten 2 条）。
- 21:27→21:30（bug hunt 收尾）：`settings-service.mjs` viewModel 加 `safetyNotices` /
  `counts.pendingSafetyNotices` / capabilities / navigation；`settings-page.mjs` 加「安全告知」
  段与 ack/revoke 按钮；`settings-server.mjs` 加 `safety.{list,ack,revoke}`；
  `anchor-safety-notice.mjs` message 按 status 分支；`control-service.mjs` hydrate 用当前
  state 对齐顶层 status 并拒 revoked 的旧 ack 回放；`handle.mjs` 的 anchor telemetry 把
  pending_sensitive 与 passed 分开；settings-service +2 / settings-ui +1 测试。
- 新增 `design/x-audit-closure-report.md`（本文件）。
- 验证（21:30:21）：`npm test` = **713/713 pass / 0 fail / 0 skipped**；
  `test/x01-anchor-closure.test.mjs` 3/3、`test/write-service.test.mjs` 29/29、
  `test/control-service.test.mjs` 11/11、`test/settings-service.test.mjs` 12/12、
  `test/settings-ui.test.mjs` 5/5、`test/bug-hunt-x-local.test.mjs` 9/9。

## 5. 复现命令

```powershell
cd associative-memory
npm test                                        # 21:30:21 快照：713/713 pass
node --test --test-concurrency=1 --test-isolation=none test/x01-anchor-closure.test.mjs # 3
node --test --test-concurrency=1 --test-isolation=none test/write-service.test.mjs   # 29
node --test --test-concurrency=1 --test-isolation=none test/control-service.test.mjs # 11
node --test --test-concurrency=1 --test-isolation=none test/m1-exit.e2e.test.mjs     # 1
node --test --test-concurrency=1 --test-isolation=none test/settings-service.test.mjs # 12
node --test --test-concurrency=1 --test-isolation=none test/settings-ui.test.mjs       # 5
node --test --test-concurrency=1 --test-isolation=none test/bug-hunt-x-local.test.mjs  # 9
node --test --test-concurrency=1 --test-isolation=none test/cleanup.test.mjs         # 16
node --test --test-concurrency=1 --test-isolation=none test/repository.test.mjs      # 15
```

## 6. 给 lead 的更新建议（本审计不改任务表/gate 矩阵）

1. **X-01 / X-04 / X-05 均可改 `[x]`**（X-01 21:15 补齐 pin/unpin 的
   `handle.update` 面＋safety notice/ack/revoke，证据见 §1.2 #10-12 与
   `test/x01-anchor-closure.test.mjs`）。
2. `m15-acceptance-matrix.csv` 的 `M15-01-09`（reviewAt 队列）保留旧 NOT_VERIFIED 会
   误导；M2-04 settings 后端与 settings-service 测试已覆盖，请复核后改 PASS（或写
   “M2-04 后端已覆盖，仍无 UI”）。
3. X-07 未做前不要写“anchor 已计入统计证明不计好奇”；X-01 的证据是结构排除 + counts 单列。
4. 不要把这三项 CLOSED 的本地/隔离层结论说成 M0 gate 已过或实机 anchor/敏感卡已接入
   （M0-09 STOP：write/update/consolidate 的 fish 真实语义未证实；shared 只
   owner:desk-only fallback；fish 无 web pre-tool hook）。

## 7. 后续 X-02 / X-03 / X-06（2026-12-29 状态更新）

- `design/x-02-self-recall-sampling-plan.md` + `src/services/self-recall-sampling.mjs`
  （+3 测）：X-08 盲评抽检方案 + 5%/10% 确定性抽样 helper；**X-02 仍 PARTIAL（等 X-08 抽检记录）**。
- `design/x-03-security-boundaries.md`：2026-12-29 已收口——M0-06/07 只读实测结论已回
  （fish 1.3.5 无公开 shared/generation 读数 → owner:desk-only fallback；无 web pre-tool
  hook；只 provider 自有 search 受预算/脱敏；DNM 读侧全路径）；**X-03 `[x]`（本地文档
  CLOSED）**；DEC-08/09 仍 `[i]`，不宣称实机/灰度。
- `design/x-06-p1-matrix.md`：2026-12-29 更新后——M0-06/07/08/09 `[x]`（M0-09 STOP）、
  M0-05 `[~]`、X-08 `[~]`；逐项 **CLOSED 3（confidence / 契约 / floor）· PARTIAL 4
  （tool_share / 派生层 / callback / 依自主）· 外等 0**；**X-06 总评仍 PARTIAL**；
  X-07 wiring 16 PARTIAL / 3 NOT_WIRED。
- 2026-12-28 21:41 全量 `npm test` = **718/718 pass / 0 fail / 0 skipped**（新增
  `test/self-recall-sampling.test.mjs` 3）。2026-12-29 23:03 全量 `npm test` =
  **749/749 pass / 0 fail / 0 skipped**（M0-06…09、X-08 等新增测试已并入）。
