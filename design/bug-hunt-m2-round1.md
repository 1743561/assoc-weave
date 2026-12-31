# M2 round 1 独立 bug hunt — settings / consolidate provider wiring / M0-05

日期：2026-12-27（Asia/Shanghai）。范围：本轮新增的
`src/services/settings-service.mjs`、settings 的 provider/handle 接线、
`handle.consolidate`＋consolidate provider/index 接线、`.isolated/m0-05` 的
M0-05 报告。**只新增** `test/bug-hunt-m2-round1.test.mjs` 和本报告，未改
source / 旧测试。旧 bug（m15 round 6/8 等）未复述。

- 开局全量：`npm test` → **632 tests / 632 pass / 0 fail**。
- 加入本文件 6 条后：`npm test` → **638 tests / 634 pass / 4 fail / 0 skip**；
  其中 4 条是下列 4 个 bug 的复现（按既有 bug-hunt 约定，修复前故意红），
  2 条是通过的 M0-05 核实。单跑：
  `node --test --test-concurrency=1 --test-isolation=none test/bug-hunt-m2-round1.test.mjs`
  → 6 tests / 2 pass / 4 fail。

## 发现

### BH-M2-04【中低】settings.exportData 没走 handle 的 channelId 归一，伪造的顶层 channelId 切换了 cleanup 的 scope 过滤

- 位置：`src/services/settings-service.mjs:728-767`（`exportData` 在 :735 直接
  `cleanup.exportData(req)`，`exportJson` 走同一路）；`src/services/cleanup-service.mjs:1009`
  `const channelId = req.channelId ?? req.context?.channelId ?? OWNER_DESK;`
  随后 :1054 用它过滤 `record.scope`，:1017-1021 用它构造 DNM matcher。
- 对照：`src/provider/handle.mjs:963` 的 `cleanupRequestOf` **会删掉顶层
  channelId、从 gate 验证过的 `context.channelId` 重写**；`test/cleanup-wiring.test.mjs:170`
  明确断言“forged top-level channelId cannot weaken the DNM/scope channel”。
  settings 新入口绕过了这个 wrapper。
- 复现（`test/bug-hunt-m2-round1.test.mjs:216`）：真 Repository 里插入一条
  `scope:'group:g1'` 的 record（id `rec_bh_group_secret`，gist/herWords 是
  “群聊里的秘密”）。`settings.exportData(owner())` 不含它；把
  `{...owner(), channelId:'group:g1'}` 传给 **owner 上下文已通过 gate** 的
  `settings.exportData` → `ok:true`，返回那条 group-scope record；
  `handle.internal.cleanup.exportData` 同一请求则正确地不含（被归一）。
- 影响：授权是 owner:desk，但导出可按调用方字段改到别的 scope；与
  “沿用 M2-03 scope+DNM 边界”的报告矛盾。当前 `write-service` 只写
  `scope:'owner:desk'`（:1230/:1615），所以需要已有非 owner-scope 记录
  （import/未来 channel/直接写库）才泄，故中低而非直接越权。
- 建议：settings 的 export（含 exportJson 的同一调用链）先按 Session Gate
  的 `context.channelId` 归一（复用 `handle.cleanupRequestOf` 的规则/提成共享
  helper），丢弃请求里的顶层 `channelId`；补“settings 与 handle.cleanup
  对伪造 channelId 结果一致”的回归。

### BH-M2-01【低】reviewAnchor 的 retract / delete 跳过 anchor-only 校验

- 位置：`src/services/settings-service.mjs:863-879`。`renew` 走
  `renewAnchorInner`（:820-861）有 entry==='anchor'、forgotten/tombstone /
  retracted / superseded 校验；`retract|retractRecord|release` 和
  `delete|forget` 只把 `req` 直接交给 `control.retractRecord/deleteRecord`
  （:873-878），没有做 anchor/状态前置检查。
- 复现（:191）：对一个普通 curiosity record 调
  `settings.reviewAnchor({...owner, opKey, recordId, decision:'retract'})` →
  `ok:true`，repo 里该 record `state` 变 `retracted`（`delete` 同样会
  tombstone）。对照报告 §4 的“非法（非 anchor …）→ INVALID，不改行”。
- 影响：reviewAnchor 成了可对任意 record 执行 retract/delete 的旁路，破坏
  “anchor review 只处理 anchor”的契约；owner 本来就能在 control 面
  retract/delete，所以实际提权有限 → 低。
- 建议：所有 decision 进 control 前先在同一请求上做 anchor/state 前置校验
  （至少 `entry==='anchor'` 且非 forgotten/retracted/superseded）；并明确
  retract/delete 是否也要求 reviewAt 到期，补非 anchor 的 retract/delete 测试。

### BH-M2-02【低】settings.exportData 透传调用方 now，可让未到期的 DoNotMention 提前失效

- 位置：settings `exportData` :735 把整个 req（含 `now`）交 cleanup；
  `src/services/cleanup-service.mjs:1010` `currentIso(req.now ?? opts.now)` →
  :1020 `loadDoNotMentionMatcher(store,{nowMs,...})` 按调用方时间判断 DNM 过期。
- 复现（:250）：T0 时加 term DNM（`ref:'渡鸦'`，`expiresAt:T1`），记录 gist
  含“渡鸦巢穴”。`settings.exportData(owner())` → 0 条（正确挡住）；
  `settings.exportData(owner({now:T2}))` → `ok:true`，1 条，含“渡鸦”原文。
  报告承诺“任何模式都不含 DNM 命中”。
- 影响：owner-only 入口，且 owner 本人可 revoke；但 DNM 也可能是 source
  `safety`/她自动写的，调用方改一个 now 就能让 expiry 形同虚设。注意
  cleanup/其它服务的请求接受 now 是既有接口（不是新造），本处只报 settings
  新导出链没有固定 provider 时间 → 低。
- 建议：settings export 不给调用方 now 覆盖（删 `req.now` 或固定
  provider/opts.now）；给“now 不影响 DNM 过期判定”的回归。若全服务统一允许
  调用方 now，则报告需写明这个边界。

### BH-M2-03【低/待定】apply 被 rollback 后重放旧 opKey，仍返回 ok:true + replayed:true

- 位置：`src/services/consolidate-service.mjs:1434-1439`（apply 返回
  `{...outcome.result, replayed, changeSet}`；回执由 `repository.executeOperation`
  原样回放）+ :1611-1622（rollback 后 changeSet.status 才是 rolled_back）。
- 复现（:282）：apply 一个 merge（opKey=K，revision 1）→ rollback
  （revision 2，member 回 provisional）→ 再用原 K/baseRevision/actions 调
  `handle.consolidate` → `ok:true, replayed:true, revision:'1'`，而 canonical
  仍是未 merge。返回的 `changeSet.status` 本可见 `rolled_back`，细心的调用方
  能看出；但 ok:true 的旧回执让自动化/重试容易误以为已应用。
- 影响：无数据错写（rollback 后没有复活）；属幂等语义/易误判 → 低（也待
  lead 决定是否算 bug，报告原文“同 opKey 同载荷回放旧回执”）。
- 建议：apply replay 后若 `readChangeSetById(...).status !== 'applied'`，
  返回 e.g. `{ok:false, code:'STALE', detail:'replayed receipt refers to a rolled-back change set'}`
  或至少 `applied:false/replayedStatus:'rolled_back'`；并断言 replay 的
  `changeSet.status`。

## 已核实（未发现新问题）

- consolidate 新接线：gate / owner / wrong-channel / unbound / disabled /
  paused / released / disposed / global pause 均拒；成功 apply / rollback
  的 index catchUp 只在非 replay 且 ok 时同步调用，catchUp 失败不改已提交
  canonical；`redactConsolidateResult` 去掉 generation，handle 两套入口一致；
  `recordIds`、scope、baseRevision、opKey replay/冲突、LIFO 与 rollback
  状态核对（含 tombstone、generation）与报告一致。dryRun 真事务 abort，无写。
- settings：非 owner/释放/暂停/断开后 view/list/audit/anchor/export 都
  NOT_OWNER 且不返回视图；history/audit 默认上限 50/20，anchor 500 内；
  reviewAt 边界 `<=now` 为 due、renew 必须严格 `>now`；renew 只改
  reviewAt/updatedAt、不改 confidence/touch/curiosity；`auditView` 的过滤、
  排序、分页与返回摘要无可写入口（返回值不是 store 的引用）。export 默认
  脱敏与 forgotten/tombstone 过滤的既有测试、全局暂停语义仍绿。
- M0-05 报告：`m0-05-report.json` 与 `m0-05-full.json.summary` 逐字段相等；
  binds 3 条 = before-agent（**无 projection**）→ turn=2 step=1（有 projection）
  → step=2；steps 均为 turn 2 且 `turnId=session-ac1a…:1`；wake-now 两次
  [0,20] 且第二次为 `M0_05_WAKE_NOW_TOKEN`；host-report 的
  `registered.turns/identity=true`。**报告数字属实，非手填**（meta 测试
  `:155` 通过）。
- M0-05 报告的 `turnId` 是 fish 真 `projection.js` 的进程内 `slot.turn += 1`：
  跨进程回 1 确实如此（host payload.turn=2 vs `:1`），报告已披露；本项目
  `projectionRuntime` 的 turn state 也只在内存，当前没有持久化碰撞。**不是
  可立即利用的 bug**；若以后按 turnId 做持久化去重，必须带进程/会话代号。
- **绑定失败恢复**（M0-05 没测）：我补了 `:173` —— 用 wrong channel 令
  `handle.bindSession` 失败后，view 与 recall 都 NOT_OWNER（不保留旧授权）；
  再用正确 context 重新 bind 成功，view 与 `handle.read` 恢复。**恢复路径
  正常，未复现新 bug**。报告里的“release 后拒绝”只证明 fish 的
  `own(sessionId)` 分支 + fake handle 不再被调用；真正 Session Gate 的拒绝
  仍在既有 provider-session-gate 测试里。
- M0-05 的报告还明确是 fake provider（`m0-05-fake`）接到 fish 真
  registerMemoryProvider 上；它**没有**跑 `createAssociativeMemoryProvider` 的
  Session Gate/projection-runtime。`handle.manifest`/`status` 是 fake handle
  的，别把这个样本当成真 provider 的验证。这是覆盖范围说明，不另计 bug。

## 复跑

```text
cd associative-memory
node --test --test-concurrency=1 --test-isolation=none test/bug-hunt-m2-round1.test.mjs
npm test     # 638 tests / 634 pass / 4 fail（4 fail = 本文件 4 条复现）
```
