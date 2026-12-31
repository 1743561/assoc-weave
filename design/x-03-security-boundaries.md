# X-03 — 安全 / 预算 / 隐私的真实边界（M0-06 / M0-07 结论已回；DEC-08 / DEC-09 未定）

> **2026-12-29 收口补记（以本段为准）**：M0-06 / M0-07 已完成只读实测并出报告——
> `design/m0-06-shared-report.md`：fish 1.3.5 **无公开 shared/generation 读数**（exports 仅 `.`/`./adapters`/`./client`/`./memory`/`./package.json`；`fishMemory` 服务只有 `manifest/registerProvider/list`；descriptor 无 shared/generation）→ 只能 owner:desk-only fallback；
> `design/m0-07-pretool-report.md`：fish 1.3.5 **无 web pre-tool hook**（仅在 `doing.js:290` 消耗限额与 `restrict.js:1488` `schedule_edit` 归属使用宿主的 `tools/pre-execute`；`web_search`/`web_fetch` 是宿主工具、不在 FISH_TOOLS，主人放进 `config.tools.allow` 才可用）；**DSH 宿主本身提供 `tools/pre-execute` 瀑布（allow/deny/cancel/ask）但 fish 未用于 web、本 provider 也未注册**；预算/脱敏只覆盖 provider 自有 `curiosity_search`/`curiosity_fetch`（manifest 当前只声明 `assocmem_touch`）。下文 §2 “没有 pre-tool hook” 措辞按此修正为“fish 没有 web pre-tool hook；宿主有通用 hook 但不在本 provider 承诺范围”。**DEC-08 / DEC-09 仍 `[i]` 待主人；本文件状态：本地文档 CLOSED（边界与证据已齐，不宣称实机/灰度）。**

> 日期：2026-12-28（Asia/Shanghai）· x-audit-closure-builder（2026-12-29 收口补记）
> 任务行：`../../design/associative-memory-tasks-v1.1.md` X-03（外审 P0-3 关闭：安全／预算／隐私执行点）。
> 上游：`../../design/associative-memory-external-audit-v1.0.md` §P0-3；设计 v1.1 §7 / §8 / §12；
> `design/m15-08-shared-report.md`；`design/m15-09-web-report.md`；`design/m15-gate-report.md`
> 的 G2 注记；`design/m15-07-dnm-report.md`；`test/m15-exit.e2e.test.mjs` 等证据。
>
> 状态：**CLOSED（本地文档，2026-12-29 收口）**。本文只写“本地已验能承诺什么”和“还没验、
> 不能承诺什么”。**M0-06 / M0-07 `[x]`（只读实测完成）；M0-09 STOP；DEC-08 / DEC-09 仍
> `[i]`；不宣称实机/灰度。**
> 不把 owner:desk-only fallback 写成“已判 shared”，不把 provider 自有通路写成“全部检索受控”。

## 0. 现在唯一可以对外承诺的三条（本地/隔离）

1. **只开放 `owner:desk`**。字面量以外的 channel（group / private / session / owner:other）在
   Session Gate 一律 `NOT_OWNER`；未绑定、release、disabled/paused、globallyPaused 全部
   fail-closed。默认没有 shared reader 时 `sharedKnown:false`、`sharedAccessEnabled:false`。
2. **只有 provider 自己的 `curiosity_search` / `curiosity_fetch` 通路受预算与脱敏**：
   `begin_inquiry` 的必要状态、2 search / 3 fetch、UTC 日自动 inquiry ≤1、发送前 query
   脱敏、同步注入 transport（无真实网络）。这条承诺**不覆盖** fish 原生的 `web_search` /
   `web_fetch` 或任何 host 自带工具（fish 没有 web pre-tool hook；宿主有通用
   `tools/pre-execute` 但未用于 web，见 §2）。
3. **DoNotMention 是 provider 读侧全路径硬过滤**：`read` / `recall` / `Projection`（含
   callbacks）/ association 候选与 state / indexer 候选 / export 都挡；scope（session /
   channel）、source、expiresAt、revokedAt、validTo/坏时间 fail-closed 有测试。
   DNM **只是不提**，不是删除；`forget` 是另一条路（清正文+FTS+tombstone）。

上述有真 Repository / 真 provider 测试：`test/shared-policy.test.mjs` 12/12、
`test/dnm-fullpath.test.mjs` 11/11、`test/inquiry-service.test.mjs` 15/15、
`test/bug-hunt-m15-round6.test.mjs`、`test/m15-exit.e2e.test.mjs` 4/4 等（本轮本地复跑这些
文件计数；全量见文末）。**这些全是隔离本地层，不是实机／M0 gate 通过。**

## 1. M0-06：shared / generation 读数——已只读实测（无公开读数）

- **任务表**：M0-06 `[x]`；M0-07 `[x]`；M0-09 `[x]`（STOP）。证据：
  `design/m0-06-shared-report.md`（+6 测）与 `.isolated/m0-06/probe.json`：
  fish 1.3.5 公开 `fishMemory` 服务只有 manifest/registerProvider/list，descriptor 无
  shared/generation；exports 未导出 `lib/shared.js`（不能按包名深引用），没有 generation
  协议概念。**无公开 shared/generation 读数 → 只 owner:desk-only fallback**。
- **当前实际**：`src/services/shared-policy.mjs` 默认 **no reader** → 只有字面量 `owner:desk`
  过，`sharedKnown:false`、`sharedAccessEnabled:false`；`createSessionGate` 每次 authorize
  重验（不缓存 allow）。`test/shared-policy.test.mjs:116` default fallback；
  `:147` 注入 reader 后每次重读；`:197` shared=true/revoked fail closed；`:229/:269` throw、
  thenable、timeout、坏 clock 全拒；`:370` generation 变了旧 allow 失效；`:503` bind 时拒
  或 generation 失效；`:537/:552` provider 真路径。
- **注入 reader 只是测试缝**（`createSharedPolicy({reader})` / provider `sharedReader` 选项），
  不是真实 fish 1.3.5 的 API。**没有任何主线代码真的连到 fish 的 shared 状态**。
- **旧回包探针更正**：`_review_fish_returns_20261227/REVIEW.md` §6 曾记
  `hasPublicSharedApi=true`（17 条 sharedMarkerHits，命中 `lib/shared.js` 的
  `isSharedSession` / `isSharedSessionSync` 等）。M0-06 已复核：那些是 fish **内部**
  模块（`exports` 未导出，不能按包名深引用；同进程绝对路径可读但非公开 API），fish 只用
  `!isSharedSessionSync(root)` 在自己内部判；**provider 不能从公开协议读到 shared 或
  generation**。因此以 `m0-06-shared-report.md` 的“无公开读数”为准；仍不得宣称已判 shared。
  `DEC-08` 仍 `[i]`；默认仍必须 owner:desk-only fail-closed。

**不能写的话**：不能说“shared 已判定/已 fail-closed 实测”“sharedKnown 为 true”“shared 接入
可用”。主线的 `sharedKnown=true` 只在注入 reader 返回完整 `{shared:false,generation}` 时出现；
那只是测试注入，不代表实机。

## 2. M0-07：pre-tool hook / 检索通路——已只读实测（fish 无 web hook）

- **当前实际**：fish 1.3.5 **没有 web pre-tool hook**（`design/m0-07-pretool-report.md`，
  +4 测）；DSH 宿主有 `tools/pre-execute` 瀑布（allow/deny/cancel/ask），但 fish 未用于
  拦 web，本 provider 也未注册。M15-09 只提供 provider 自有的
  `handle.internal.curiosity_search` / `curiosity_fetch`（经 `inquiry-service`），调用的是
  **注入的** `searchTransport` / `fetchTransport`（同步；无真实网络）。`manifest.tools`
  目前只有 `assocmem_touch`；`web_search` / `web_fetch` 不是 FISH_TOOLS（宿主工具，
  主人放进 `config.tools.allow` 才可用）、**拦不到**。
- `src/services/inquiry-service.mjs`：begin_inquiry 只 open/parked；每次 search 先扣 1/2、
  fetch 1/3；失败仍扣；UTC 日自动 inquiry ≤1（manual 不占）；query 发送前过
  `sanitizeInquiryQuery`（herWords/问题全文、session/owner/inquiry id、URL、路径、邮箱、
  电话、凭据词、第一人称 → block，不调 transport 不扣）；transport 必须同步。
  `test/inquiry-service.test.mjs` 15/15（预算 BUDGET、重入不超发、脱敏、失败扣、日限、snapshot
  回执等）；`test/m15-gaps-provider-wiring.test.mjs` 的自动 context / replay 回归。
- `record_evidence` 校验 url/quote/accessedAt；`snapshot_verified` 只认**同一 inquiry 的成功
  fetch step** 由注入 transport 返回的 snapshot 回执（hash/ref 服务端取）。**这仍是 M0-07
  的测试缝，不是真实网络拿到的快照**；`quote` 只做非空/原样保存，不能证明 provider 真抓过
  或“逐字引文”对外部来源成立。M15-09 的 8/10 验收里，**真实通路 + 真实 snapshot 证明两条
  仍 NOT_VERIFIED**（`design/m15-gate-report.md` 的 M15-09 行）。
- **旧回包走查**：`_review_fish_returns_20261227/REVIEW.md` 的探针同样是
  `hasPreToolHook=false`、`hasTouchDispatchReference=false`，与 M0-07 一致。
  DEC-09 仍 `[i]`；**只承诺 provider 自有通路**，不承诺“全部搜索受控/有全局预算”。
- 其它未够硬的口径：`sanitizeInquiryQuery` 是基本规则不是分类器；没有真实 host 的 trigger
  意图权威；没有真实 transport 的异步适配；预算用尽只返 BUDGET，不自动 park。

**不能写的话**：不能说“所有 web 检索已经被预算/脱敏管住”“pre-tool hook 已接”
“snapshot_verified 已被真实网络证实”。凡使用 fish 原生 web 工具的行为，不在本仓库的
provider 承诺内。

## 3. DNM 全路径的“全”到底指什么

**已测的全路径（provider 自己的读面）**：

- `read` / `recall`（hits、gaps/questions、files）→ 挡（`test/dnm-fullpath.test.mjs`）。
- Context Projection：hits/questions/callbacks 本身再过 DNM；producer 绕过 recallPort 时
  runtime 也自带 recordFilter（`projection-runtime`，`test/dnm-fullpath` / `bug-hunt*`）。
- association 候选 / replay / turn state / notes（隐藏候选不能写 UnderstandingNote）。
- indexer 候选：`src/indexer/indexer.mjs` 使用共享 matcher（record + term），带 scope/过期；
  `test/indexer.test.mjs` + `test/dnm-fullpath.test.mjs`。
- export：`cleanup.exportData`（脱敏/非脱敏都先 DNM）→ 不导出；owner control list/why 仍可
  看到被 DNM 的记录（**必须可见才能撤销**，设计 5.4 的硬过滤面是 read/recall/Projection）。
- scope（session/channel，owner/her/safety source）、expiresAt、revokedAt、validTo、坏时间
  fail-closed 都有测试；dnm add/revoke 不写断正文字段。`bug-hunt-m15-round6` 还修了 term
  扫 `whyNow/gap.*/anchorSourceRef`、伪造顶层 channelId 不得扩权。

**不包含 / 不是承诺**：

- DNM **不是删除**，记录还在；`revoke` 恢复可见是预期；要抹正文用 `forget`
  （M2-03：清 gist/herWords/FTS、tombstone、deletion_residual；审计/证据按设计保留）。
- 不是“fish 的 events.jsonl / 原始对话 / fish 原生 web 输出全部过滤”；provider 只能管自己的
  读面与自有通路（上游已经这样界定）。
- 不是“DNM 真值一定客观”：`source` 是调用方给的枚举；term 匹配是字符串/规范化，不是
  语义分类器；跨设备/原生 fish 侧不覆盖。
- 所有 DNM/full path/DNM 状态都是自 `owner:desk` 的隔离测试；非 owner 仍 fail-closed 由
  Session Gate，不靠 DNM。

## 4. 目标 / 已验 / 未验一览（不许混写）

| 目标（设计/外审） | 现在已验（本地） | 仍只是目标 / 未验 |
|---|---|---|
| 只有书房主人在用（owner:desk） | Session Gate + provider 真路径 owner:desk；其它 channel/未绑定/释放/暂停都拒 | 真 fish `index.js.apply` 完整加载/真实设置页 UI 未验；M0-05 仍 `[~]`；M0-09 STOP 不放行实机 |
| shared 状态与 generation 真 fail-closed | M0-06 只读实测：无公开 shared/generation 读数；注入 reader 12 条 shared-policy 测试；默认 owner-only 且 `sharedKnown:false` | DEC-08 `[i]`；无真实 shared reader；不宣称已判 shared |
| pre-tool hook 拦所有 web；全局限预算 | M0-07 只读实测：fish 无 web pre-tool hook；仅 provider 自有 `curiosity_search`/`curiosity_fetch` 的 2/3 预算、日限 1、脱敏、状态/去重、snapshot 回执校验 | DEC-09 `[i]`；无真实 transport / 真实 host dispatch；fish 原生 web 不受控 |
| quote/snapshot 是真实外部核实 | record_evidence 的字段/URL/quote/accessedAt；snapshot_verified 只认同 inquiry 成功 fetch 的注入回执（hash/ref 服务端） | 真实网络、真实逐字引文验证、真实快照证明仍 NOT_VERIFIED；attested_by_her 不抬 active |
| DNM read/recall/projection/callback/association/index/export 全路径 | dnm-fullpath 11/11 + indexer/bug-hunt 补测；scope/expiry/revoke/validTo fail-closed | 不覆盖 fish 原生/events.jsonl；不是删除；不是语义分类器 |
| 其它安全边界 | 见 X-07 / M2-03 / shared policy tests（预算/脱敏/删除的本地部分） | 不宣称真实接入、默认 native 切换、灰度、真实用户数据 |

## 5. DEC-08 / DEC-09 还没拍板，工程默认是什么

- **DEC-08（shared API 已证无公开读数，先 owner:desk-only 还是等 fish）**仍 `[i]`。
  工程默认：先只开 owner:desk，不宣称已判 shared。M0-06 已复核（无公开读数），
  拍板仍待主人。
- **DEC-09（无 pre-tool hook 时是否接受 provider 自有检索通路）**仍 `[i]`。工程默认：只
  承诺 provider 自有通路的预算/脱敏；不能演成“全部检索受控”。
- 本文件**不替领导拍板**，也不改任务状态；只把目前能承诺的范围和未验点写清。M0-09
  已裁决 **STOP（NO-GO）**：真实接入、`memory.backend` 切换、灰度仍不允许。

## 6. 复现与引用

```powershell
node --test --test-concurrency=1 --test-isolation=none test/shared-policy.test.mjs    # 12
node --test --test-concurrency=1 --test-isolation=none test/dnm-fullpath.test.mjs     # 11
node --test --test-concurrency=1 --test-isolation=none test/inquiry-service.test.mjs     # 15
node --test --test-concurrency=1 --test-isolation=none test/m15-exit.e2e.test.mjs        # 4
```

关键实现：`src/services/shared-policy.mjs`、`src/provider/session-gate.mjs`、
`src/services/inquiry-service.mjs`、`src/services/dnm.mjs`、`src/indexer/indexer.mjs`、
`src/services/cleanup-service.mjs`。关键结论：`design/m0-06-shared-report.md`、
`design/m0-07-pretool-report.md`（2026-12-29 只读实测，+6/+4 测）、`design/m0-09-stopgo-report.md`
（STOP）；`design/m15-08-shared-report.md`、`design/m15-09-web-report.md`；
外部回包 review：`_review_fish_returns_20261227/REVIEW.md` §6（旧探针信号已被 M0-06 复核）。

**一句话总边界**：现在能负责的是 **owner:desk 的本地隔离实现、provider 自己通路的预算/
脱敏与 DNM 全路径**；M0-06/07 已证 shared/generation 无公开读数、fish 无 web pre-tool hook；
真实 transport/snapshot、真 fish index apply/真实设置页仍未验；M0-09 STOP；DEC 未拍板前
不要写成保证。
