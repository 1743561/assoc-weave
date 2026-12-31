# M2 round 2 独立 bug hunt — transfer / owner HTTP UI / metrics + X docs

日期：2026-12-27（Asia/Shanghai）。范围：M2-02 `transfer-service` + handle 接线、
M2-04 本地 HTTP owner UI/token、X-07 metrics（`src/telemetry/metrics.mjs`）与 X 文档
（decision-ledger / closure report）。只新增 `test/bug-hunt-m2-round2.test.mjs` 和本报告，
未改 source / 旧测试。旧 bug（m2 round1、m15 各轮）未复述。

## 0. 结果数字

- 开局全量：`npm test` → **668 tests / 668 pass / 0 fail / 0 skipped**。
- 加入本文件 7 条后：`npm test` → **675 tests / 668 pass / 7 fail / 0 skipped**；
  7 fail 全部是下列 7 个 bug 的复现（按既有约定，修复前故意红）。
  单跑 `node --test --test-concurrency=1 --test-isolation=none test/bug-hunt-m2-round2.test.mjs`
  → 7 tests / 0 pass / 7 fail。isolation 静态检查仍绿。

## 发现

### BH-M2R2-01【高｜功能阻断】fish 只 freeze source；associative-memory 当 **target** 时永远没有 journal，backup/stage 一律 STALE —— 六步只在“同 handle 自导自演”里成立

- 真实 fish 1.3.5（`_tmp/fish-1.3.5-embodied/lib/memory-transaction.js`）：
  :19 只调 `await source.freeze?.()`，**没有任何 target.freeze**；:27-35 随后
  `source.backup → target.backup(snapshot, id) → target.stage(snapshot, id)`，都不带 ctx。
- sandbox：`src/services/transfer-service.mjs:716-720` 的 `backup` 第一步
  `const journal = readJournal(); if (!journal) return failure('STALE', 'transfer has not been frozen')`；
  `stage` :820-821 同。`authorizationOf` 的 owner-confirmed receipt 路径（:447-463）
  根本没机会走到。
- 复现 `test/bug-hunt-m2-round2.test.mjs` BH M2R2-01：给一个带
  `transferStatus:()=>{id,from:'native',to:PROVIDER_ID,phase:'prepared'}` 的 target service，
  用 native `exportSnapshot()` 形状的快照调 `backup(snapshot, tx)` / `stage(snapshot, tx)`：
  两者均 `{ok:false, code:'STALE', detail:'transfer has not been frozen'}`。
- 影响：**native→fish（接入主路径）和 fish→fish 都走不下去**；fish 会在
  `target.stage` 后因 `staged.hash !== journal.hash` 抛
  “target memory verification failed; source retained”。仓库测试的 “full six-step chain”
  是同一个 handle 自己 freeze 自己，不覆盖 fish 的实际 source/target 分端编排。
  （M2-02 报告 §7 说未跑跨 provider，但没有说 target 在调用序列上必然失败。）
  另外 native 快照没有 `extensions.fishMemory.tables`，即使 target 有 journal，
  `validateSnapshot` :604-607 也会 INVALID —— 这一条报告 §7 已披露。
- 建议：fish 1.3.5 不会补 `target.freeze`，provider 的 target 侧需用
  owner-confirmed receipt + tx 采用 snapshot 来初始化/接受 journal（`backup`/`stage`
  在无 journal 时走 receipt-only 的 target 接纳路径），并补 generic
  dsh.memory-snapshot(entries-only) → fish tables 的映射（或明说该方向不支持）。
  回归需覆盖两个独立 endpoint 的 fish `transferMemory` 调用序列。

### BH-M2R2-02【中】rollback 后 `freeze()`（fish 无参调用）会拿 rolled-back 旧 tx id，拒绝新的 owner receipt → 下一次迁移永久 STALE

- `transfer-service.mjs:626-629`：
  `requested = req.transactionId ? ... : (existing && existing.phase !== 'complete' ? existing.transactionId : null) ?? receipt.id`。
  `rolled-back` 也算 `phase !== 'complete'`，所以旧的 tx id 盖过新的 receipt.id；
  随后 :456-460 的 receipt 校验因 `receipt.id !== transactionId` 返回 STALE。
- 复现 BH M2R2-02：receipt `tx-old-0001` → `freeze()` → `rollback('tx-old-0001')`
  → 换成新 receipt `tx-new-0002` → `freeze()` 返回 `{ok:false,code:'STALE'}`，
  detail 为 `transactionId \"tx-old-0001\" does not match ... \"tx-new-0002\"`。
  fish 的 `transferMemory` 只在 journal 为 null/complete 时新建 UUID，abandon 会移除它
  的 journal，下一次调用 `source.freeze()` 仍是无参 → 命中。
- 建议：把 `rolled-back` 当作 freeze 的终态（`!['complete','rolled-back'].includes(existing.phase)`），
  或在 receipt.id 合法且不同于旧 tx 时优先 receipt；断言 rollback 后再用无参 freeze 能开新 tx。

### BH-M2R2-03【中】`transfer-frozen` 只在 `handle.authorize()` 里查；settings / curiosityTouch / maintenance / contradiction / evidence / cleanup 直接用 `gate.authorize`，冻结期间仍能改源（settings.deleteRecord 返回 ok:true）

- `src/provider/handle.mjs:302-313` 的 `authorize()` 加了 `transferService.isFrozen() → transfer-frozen`；
  但 settings（`associative-memory-provider.mjs:515` `authorize: gate.authorize`）、
  `curiosityTouch`（handle:647）、`cleanupGate`（:975）、`maintenanceAuthorized`（:1131）、
  `contradictionCall`（:1418）、`evidenceLifecycleCall`（:1472）、association（:843/:892）
  都直接调 `gate.authorize`，不经 `authorize()`。冻结只对 recall/read/write/consolidate/control 生效。
- 复现 BH M2R2-03（真 provider/handle + in-memory Repository）：freeze(tx) →
  exportSnapshot → 此时 `handle.write` 正确 `NOT_OWNER/transfer-frozen` →
  `handle.internal.settings.deleteRecord({...owner, recordId, opKey})` 却 **ok:true**，
  record 变 `forgotten`；再 backup/stage 成功，`removeSource` 因内容 hash 不符返回
  `STALE: source memory changed during transfer; source retained`（phase 停在 staged）。
  冻结期内的合法动作因此把整条迁移打进 STALE；若 write 落在 source-removed 之后，
  `activate` 的整库 restore 还会把它静默抹掉（本轮只实测了前一种）。
- 建议：统一走带 transfer-frozen 的授权包装（或把 freeze 检查放进被共享的 gate wrapper），
  至少覆盖 settings / touch / cleanup / maintenance / contradiction / evidence；
  补“冻结期每个 provider-private 写入口都拒”的矩阵测试。

### BH-M2R2-04【中低】`transfer.current` 是 repository 全局，journal.ownerId 从不校验：另一个 owner handle（同 repo、不同 descriptor/ownerId）会被 A 的冻结连坐，并能 `internal.transfer.rollback` 取消 A 的迁移、读 A 的 journal

- `transfer-service.mjs` 的 journal 只有单一 `JOURNAL_KEY='transfer.current'`（:114），
  `createTransferService` 收了 `ownerId`（:350）但 authorization/rollback/status 都没有
  `journal.ownerId === ownerId` 的检查；`rollback` 的 txId 默认取 `journal.transactionId`
  （:1040），只查调用者自己的 Session Gate。
- 复现 BH M2R2-04：同一 Repository 上两个 descriptor：`owner-a/desk-a` 与
  `owner-b/desk-b`（provider 注释明确“two ownerIds can share one provider/repository”）。
  A freeze tx-owner-a 后，B 的 `handle.recall` 得到 `reason:'transfer-frozen'`；
  B 的 `internal.transfer.status` 可看到 `journal.ownerId==='owner-a'`；
  B 调 `internal.transfer.rollback({sessionId:'desk-b',context})` 返回 ok:true，
  A 的 journal 变 `rolled-back`。
- 建议：所有 service 入口校验 `journal.ownerId === ownerId`（不匹配 → NOT_OWNER/STALE），
  或把 `transfer.current`/`transfer.stage.*` 按 owner 命名空间隔离；冻结判定也别让
  other-owner journal 连坐。

### BH-M2R2-05【低】`exportSnapshot` 可以跳过：新 journal 的 snapshotHash/contentHash 还是 null，`backup` 照单全收并自行回填 hash，之后 stage/removeSource/activate 全链成功

- `transfer-service.mjs:728-740` 只在 journal hash **非 null** 时比较；:793/:800 把
  incoming snapshot 的 hash 写进 journal。`stage` :830 的 `snapshotHash === null → STALE`
  再也拦不住（backup 已经写上了）。
- 复现 BH M2R2-05：tx1 freeze→export 得 snapshot→raw service rollback（不触发 handle 的
  index catch-up，避免 am_meta index_* 让 contentHash 正当变化）→ handle freeze(tx2)
  （不 export）→ 把 tx1 的 snapshot 交给 `backup(snapshot,'tx-skip-2')` → 成功 →
  stage/removeSource/activate 全部 ok，phase complete。
- 影响：状态链的 “snapshot” 步可被跳过，调用方可用别处/旧快照作为本 tx 的快照；
  removeSource 的 contentHash 只保证表内容与源一致（仍防数据丢失），所以列低。
- 建议：`backup` 在 phase='prepared' 时要求 `journal.snapshotHash !== null`（必须先
  exportSnapshot），或在 freeze 时初始化不可为 null 的 nonce/hash。

### BH-M2R2-06【低】`validateMetricEvent` 与字典 §1 契约不一致：没有“至少一个 join id”，且 outcome/reason/via/entry 等“枚举”字段不校验枚举 —— 任意原文可直接进指标事件

- 字典 `design/metrics-dictionary.md:33-37`：“至少带一个可 join 的 id 或 sampleId”；
  `outcome/reason/fromState/toState/entry/via/attestation` 只放枚举、不放自由文本；
  红线是“绝不带原文”。
- `src/telemetry/metrics.mjs:226-264` 只校验字段名白名单，枚举里只有 `mode` 被查
  （:250-252）；未要求任何 join id。
- 复现 BH M2R2-06：`validateMetricEvent({metric:'write_gate_attempt',at})` → `ok:true`；
  `{...at, outcome:'她的原话：花生过敏', reason:'gist：猫头鹰能认出饲养员的脸', via:'这不是枚举', entry:'也不是枚举'}`
  → `ok:true`。也就是“只带 id/枚举/hash”的红线只靠字段名，不校验值。
- 建议：为每个枚举字段建 allow-set，并加“至少一个 join id/sampleId”断言；补上述两个反例。

### BH-M2R2-07【低｜凭据卫生】`design/m2-04-settings-report.md:392` 写死了本轮真实 owner token，并声称 “运行中的本地实例（端口 64321）”；实测现已无监听、无 node 进程，但报告里的永久凭据和 `.settings-ui` 的 DB/WAL 还在

- 原文：`http://127.0.0.1:64321/?token=<redacted-token>`。
  这是 owner capability（能 delete/抓全部记忆），不是占位符；report 里的
  `--token` 用法是固定值。任何读报告的人都能复用它（若端口/Token 被再次使用）。
- 实测（2026-12-27 本 hunt 时）：`Invoke-WebRequest http://127.0.0.1:64321/api/view?token=...`
  连接被拒；`Get-NetTCPConnection -LocalPort 64321` 无监听；无 node.exe 进程。
  `.settings-ui/associative-memory-settings-ui.sqlite(+ -wal 576KB, -shm)` 仍在（seed demo 数据）。
- 建议：从 report/任何文件里删掉 token 字面量（改 `<redacted>`），若曾用过就轮换；
  报告不要声称实例仍在运行；清理 `.settings-ui` 的 DB/WAL。server 自身未发现把 token
  写日志（只有 CLI 打印的 `urlWithToken` 和返回对象）。

## 已核实 / 未发现新问题（不计 bug）

- **M2-04 token 与 gate**：无/错 token 的 `/`、`/api/view`、`/api/action` 都 403；
  header/query token 都要 timingSafeEqual；body/query 的 sessionId/context/channelId 被忽略
  （ownerRequest 硬编码）；releaseSession / paused / disconnect.confirm 都按 gate 403。
  `global.pause` 之后 view 仍 200（设计如此）。
- **XSS / 静态文件**：settings-page 的 gist/herWords/DNM target/anchor/audit/result 全经
  `esc()` 或 textContent 输出（:165-169、:202-304、:336）；网页全部内联、无静态文件路由，
  路径只有 `/`、`/index.html`、`/api/view`、`/api/action`，其余 404；无路径穿越。
  token 用 tokenLiteral JSON 转义 `<`/U+2028/9；CSP `default-src 'none'` + frame-ancestors none。
- **UI 危险动作**：delete / retract / anchor-retract 有 `window.confirm`，anchor renew 用 prompt；
  `global-pause`、`dnm-revoke`、`disconnect-confirm` 没有二次确认（global pause 可 resume、
  dnm revoke 可重新加，故只作 UX 提醒，未立 bug）。
- **Origin/CSRF**：server 不校验 Origin/Host；因 token 是唯一门槛且未确认可被跨站拿到
  （页面 no-referrer/CSP connect-src self），未算可利用。建议加 `Origin`/`Host` allowlist
  作纵深（拒绝跨源 POST）。
- **token 泄露**：除 m2-04 报告那一条外，src/测试/README 无固定 token 字面量；
  server 的 error log 不打印 token/body。
- **绑定/端口冲突**：默认 `127.0.0.1`（`settings-server.mjs:44,157`），listen 失败会
  unregister/close provider/repo（:522-529）；`opts.host` 可覆盖为 0.0.0.0 是调用方参数，
  CLI 不暴露 host。
- **metrics 分母**：逐项对照 `metrics-dictionary.md` 的 fixture 与实现，未发现明确的
  分母/空分母错误：`rate(0,0)===null`；write_gate 的 anchor/replay/invalid 排除、
  recall 的 (turnId,recordId) 去重、callback 的 awaiting/dropped、encounter 的 open 不
  入 spark 分母、dormant 的 mature 门、anchorStats 的 due 边界，均与定义一致。
  `metrics.mjs` 只被 fixture import，未发现“观察指标悄悄当 gate”。
  仅：窗口只是 `METRIC_DICTIONARY.window` 的字符串（纯函数不筛窗，靠调用方）——报告已说
  “未接生产事件”，不算 bug；`touch_side_effects` fixture 的 50 次是同一 before 克隆
  （自证），真实验收在 touch-service 的既有测试里。
- **决策清单 / closure report（文档，不给测试）**：
  - `x-audit-closure-report.md:13` 把 X-01 判 **CLOSED（按 P0-1 关闭口径）** 的同一格
    自己写明“设计 A1 字面子项 pin/unpin、safety 主动告知仍缺（列遗留，不阻断 P0-1）”。
    我核了 source：`pinned` 只在 `record_anchor` 创建时收（write-service:1565/:1601），
    control/settings 无 pin/unpin 写入口；也没有 safety 主动通知通道。**不是隐瞒**，
    但“CLOSED”容易被下游读成无条件关闭 → 建议写“条件 CLOSED（按 P0-1 口径）”并保留缺口。
  - 状态互相矛盾：`decision-ledger.md:49/:75` 仍写 X-01…X-06 `[~]`，“不替它们判定关闭”；
    closure report 却已判 X-01/X-04/X-05 CLOSED。两份同为 668 快照，需 lead 统一。
  - closure report :62-64 还写 “X-07 指标字典仍是 `[ ]`（无 anchor_stats…）”，但当前
    `METRIC_NAMES` 已有 anchor_stats（19 个名字，fixture 16 tests）——是一处过期描述。
  - 未发现 ledger 的 9 个 DEC 默认文案与 `associative-memory-tasks-v1.1.md:166-174` 有出入。

## 复跑

```powershell
cd associative-memory
node --test --test-concurrency=1 --test-isolation=none test/bug-hunt-m2-round2.test.mjs
# 7 tests / 0 pass / 7 fail（全部是上面 7 条复现）
npm test
# 675 tests / 668 pass / 7 fail / 0 skipped（668 基线 + 本文件 7 条）
```
