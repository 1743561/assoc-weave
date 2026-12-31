# M15 G4 补缺报告 — Evidence retract / 证据生命周期（含 B1/B2 复核修复）

- 日期：2026-12-27（Asia/Shanghai）
- 落点：`associative-memory`（隔离本地实现层）
- 任务：M15 gate Top5 的 **G4 — 架构/可选路径残留** 中 `证据 retract` 这一项
  （gate 报告 §3 #4 `PARTIAL`、§5 G4；架构验收 4 后半：
  “证据 `retract` 后相关引用不能再作依据，索引 / 状态重算且审计可追”）。
- 第二轮触发：`design/m15-gap-review.md` B1（disputed retract 跳过 / resolve 从旧
  audit 回 active）与 B2（只有 service，provider/handle 不可达）。

## 0. 结论

**G4 evidence retract 的服务层 + gated provider 入口已补；B1/B2 已闭合。**

- `src/services/evidence-lifecycle.mjs`（新）：
  `createEvidenceLifecycleService({ repository, now?, ... })` →
  `retractEvidence`、`markEvidenceStale`、`restoreEvidence`（别名
  `reviewEvidence` / `reReviewEvidence`）。
- 导出共享纯函数 `evaluateRecordEligibility(record, evidenceRows, { now,
  activeThreshold?, confidencePolicy? })`，供 contradiction.resolve /
  consolidate.resolve 在恢复 state 前按**当前 linked evidence** 重算
  `confidence` / `activeEligible`（不再信任 opening audit 的旧 from=active）。
- `src/storage/repository.mjs`：新增读法 `listRecordsForEvidence(evidenceId)`
  （`am_record_evidence` 反向 join，同一事务内找所有引用该证据的 record）。
- B1：retract 现在也对 `disputed` record 重算 confidence（state 仍 disputed，
  仅 Contradiction resolution 可离开）；`contradiction-service`（m15-10 builder
  修改）与 `consolidate-service`（本 lane 修改）的 dismissed / superseded
  winner / retracted survivor 恢复分支都必须过 `activeEligible`，不够就
  clamp 到 provisional；provisional resolution 也重算 confidence。
- B2：`associative-memory-provider` / `handle`（provider builder 修改）已创建并传入
  `evidenceLifecycleService`，暴露 gated
  `handle.internal.evidence.retract / restore / markStale`（`retractEvidence` /
  `restoreEvidence` / `markEvidenceStale` / `stale` / `review` 等别名），
  Session Gate + disposed + global pause + owner:desk channel + actor 归一。
- `test/evidence-lifecycle.test.mjs`：**12 tests**（+2：disputed/B1），全部真
  Repository + 临时 SQLite 文件；`test/m15-gaps-provider-wiring.test.mjs` 新增
  G4 provider 可达测试（14/14 该文件）；`test/consolidate-service.test.mjs`
  适配 current-evidence clamp（24/24）。
- 全量：**614/614 pass，exit 0**（见 §6）。

## 1. 缺口 → 实现对照（gate 原文）

| gate 原文要求 | 之前 | 现在（实现 / 测试） |
|---|---|---|
| evidence retract 入口（status 按 schema） | 只有 `updateEvidence` 原语 | `retractEvidence(...)` 把 `am_evidence.state` 置 `retracted`（不删行）；`markEvidenceStale` / `restoreEvidence` 补齐 active/stale/retracted 三态；test 1/2/7 |
| 相关引用不能再作依据 | 无重算；record 会留在 active + 旧 confidence | 同一事务里用同一个 `computeConfidence`（经共享 `evaluateRecordEligibility`）按**当前证据**重算所有 `am_record_evidence` 引用者；再写只链接 active 证据；test 1/2/3/9 |
| 不足 active 的降 provisional / disputed，不能静默 active | 无 | active 且 `activeEligible=false`（或策略抛错 fail-closed）→ provisional；仍过阈值（例如 3 条强证据撤 1 条剩 2 条）才保持 active；**disputed 也重算 confidence / eligibility**（state 保持 disputed），之后 resolve 不能把它直接恢复 active；test 1/3/10/11/12 |
| confidence 重算 | 无 | record.confidence 按 `computeConfidence(当前 evidence, {entry, now, allowActive:true})` 写回；test 1（0.7→0.5）、test 2（0.5→0.3）、test 6（attested 不给 active）、test 10（disputed 0.7→0.5→0.3） |
| 审计可追（谁/何时/原因） | 无 evidence retract 审计 | `am_audit`：`evidence_retracted` / `evidence_marked_stale` / `evidence_restored`，actor=owner 或 her，at=provider now，note 含 `from=…;to=…;reason=…;reasonHash=<sha256>`，前后 hash；每个变化 record 另有 `record_confidence_recomputed`（actor=provider，note 带 evidenceId/from/to/confidence/eligible）；test 1/5/7/10 |
| 证据保留链（retract 不删除、版本链保留） | — | 不 DELETE；quote/url/title/accessedAt/verification/snapshotHash/snapshotRef/sourceRef/credibility/staleAt/supersedes/createdAt 全部原样；`am_record_evidence` 链接保留；未被 link 的 successor.supersedes 仍指原证据；test 1 |
| 不写 belief / 不 touch | — | 无 belief 表、表集合不变；不写 `am_touch`，record 的 `curiosityState`/`lastTouchedAt`/`touchCount`/`touchKinds` 不变；只改 state/confidence/updatedAt；test 1/9 |
| 幂等 / 合法状态机 | 无 | 同状态重复=no-op（无第二条 audit）；可选 `opKey` 走 `executeOperation`（同 key 同 payload replay / 不同 payload STALE）；非法转换 INVALID；失败事务回滚不占 opKey；test 4/7/8 |
| 权限 / gated 可达 | 无 API；只有 service 文件自己 | 服务：actor 只许 `owner` / `her`，`channelId` 若给必须 `owner:desk`，可注入 `authorize(req)`；provider：`handle.internal.evidence.retract/restore/markStale` 经 Session Gate、disposed、descriptor enabled/paused、`control.global_paused`，channel 钉 owner:desk，actor `user`→`owner`、`her` 保留；test 8 + `m15-gaps-provider-wiring.test.mjs` G4 |

### 状态机（`am_evidence.state`）

| 操作 | 允许 from → to | 重复同态 | 非法 |
|---|---|---|---|
| `retractEvidence` | `active → retracted`、`stale → retracted` | 已 retracted → `changed:false`，不写 audit | 其他 → `INVALID` |
| `markEvidenceStale` | `active → stale` | 已 stale → no-op | 包括 `retracted → stale` → `INVALID` |
| `restoreEvidence`（re-review） | `retracted → active`、`stale → active` | 已 active → no-op | 其他 → `INVALID` |

设计允许证据三态（架构 `Evidence`：active / stale / retracted），但 `restore`
不是“无条件写回旧状态”：restore 后仍用 `computeConfidence` 的
`activeEligible` 判定（必须 snapshot_verified + 阈值，attested-only 永不够格），
且重审必须显式给 actor + reason（或 `reviewed:true` / `reviewRef`）。

### record 重算的具体规则（B1 修复后）

- 受影响 record = 通过 `am_record_evidence` 直接引用该 evidence 的行
  （`listRecordsForEvidence`；一证据多 record → 每个都重算，test 3）。
- 对 `active` / `provisional` / **`disputed`** 的 record 用
  `evaluateRecordEligibility` 按当前证据重算（返回 `confidence` /
  `activeEligible` / `eligibleStates` / `result`）：
  - **retract / stale**：只降不升。当前 active 且不再 `activeEligible` →
    `provisional`；当前 provisional 保持 provisional（即使数值过阈值也不在
    retract 时升）；`confidence` 按当前证据更新。策略抛错 → fail closed：
    active → provisional，绝不静默保持 active。
  - **disputed**：`confidence` 与 eligibility 重算并写审计（note 含
    `eligible=false`），但 **state 仍保持 `disputed`**——resolve 要求所有
    `record.state === 'disputed'`，提前改 state 会把 contradiction 永久卡死。
    `contradiction-service.resolve` 的 dismissed / superseded winner /
    retracted 非撤回侧在恢复前调用 `evaluateRecordEligibility`，把 opening
    audit 的 desired state 当 ceiling：desired=active 但当前不 eligible →
    clamp provisional 并写新 confidence；当前 eligible 才能恢复 active。
    `provisional` resolution 也重算 confidence。test 10/11。
  - **consolidate.resolveContradiction** 同一 clamp（本 lane 改）：dismissed /
    superseded winner / retracted survivor 都走 `restoredResolutionState`；
    provisional branch 同重算。`consolidate` 的 `SNAPSHOT_FIELDS` 加了
    `confidence`，rollback 才能把 resolution 改的 confidence 精确恢复。
    test 12 + 原 consolidate tests 适配。
  - 其余状态（expired / superseded / retracted / forgotten）不动 state 与
    confidence：不能靠证据 retract “复活”（test 10 的 expired 断言）。
  - anchor 用 anchor 规则重算（其可信来自 ownerConfirmed，不依赖 Evidence）。
- 只写 record 的 `state` / `confidence` / `updatedAt`（有变化才写）；不写
  gist / herWords / touch / 证据关联；每个 changed record 一条
  `record_confidence_recomputed` 审计。
- 索引：FTS eligibility 是 state ∈ {active, provisional}，active→provisional
  不改 FTS 行；test 9 用真 `createIndexer` rebuild + catchUp，并在 companion /
  task / mixed 三模式经 indexer 候选 recall，确认 hit 读回 canonical 的
  provisional + 0.5（不是旧 active / 旧 confidence），三模式同实际 linked
  evidence（顺手补 gate §4 跨模式证据断言）。

## 2. API 形状

```js
import {
  createEvidenceLifecycleService,
  evaluateRecordEligibility,
} from './src/services/evidence-lifecycle.mjs';

const lifecycle = createEvidenceLifecycleService({ repository: repo, now: () => clock.now });

lifecycle.retractEvidence(evidenceId, 'owner', '原网页已删除，撤回该来源');
lifecycle.restoreEvidence(evidenceId, 'owner', '复核：快照哈希重新对上');
lifecycle.markEvidenceStale(evidenceId, 'her', '资料过旧，待复核');

// 也可给 request 对象 + opKey / channelId / reviewRef：
lifecycle.retractEvidence({ opKey, evidenceId, actor: 'owner', reason: '…', channelId: 'owner:desk' });

// 给 contradiction-service / consolidate-service 用（导出纯函数，不写库）：
const e = evaluateRecordEligibility(record, tx.listEvidenceForRecord(record.id), { now });
// -> { entry, confidence, activeEligible, eligibleStates, recommendedState, result }
```

成功返回（hydrated）：

```
{ ok:true, evidenceId, actor, state, previousState, changed,
  recordIds, changedRecordIds,
  recordChanges:[{ recordId, previousState, state, previousConfidence,
                   confidence, changed, recomputed }],
  auditIds, evidence:<Evidence row>, records:<MemoryRecord[]>, replayed }
```

失败返回 `{ ok:false, code:'INVALID'|'NOT_OWNER'|'STALE'|'UNAVAILABLE', detail, replayed:false }`。
`opKey` 可选：对象调用提供时进 `am_idempotency`（method=`evidence_retract` /
`evidence_stale` / `evidence_restore`）；positional 调用没有 opKey 时仍靠状态机
幂等。`reason` 必填、非空；audit note 的 reason 截断到 400 字，`reasonHash`
始终是全 reason 的 sha256。权限及 gated 入口见 §1 表末行。

### provider / handle 入口（B2，provider builder 实现）

- `createAssociativeMemoryProvider` 用同一 repository 构造 `evidenceLifecycleService`
  并传入 `createHandle`。
- `handle.internal.evidence.retract / retractEvidence / markStale /
  markEvidenceStale / stale / restore / restoreEvidence / review /
  reviewEvidence` 都走 `evidenceLifecycleCall(methodName,args)`：
  disposed→NOT_OWNER；`gate.authorize(sessionId, context)`（Session Gate /
  授权）；`isGlobalAutoPaused(repository)`→NOT_OWNER；把 `channelId` 钉成
  `owner:desk`；`actor` 归一（缺省/user→owner，her 保留）；再调用 service。
  入口本身不写业务逻辑，全部复用本服务事务。
- 测试：`test/m15-gaps-provider-wiring.test.mjs:1039`（G4 evidence lifecycle）
  走真实 provider + file Repository：begin_inquiry → 2×fetch(snapshot) →
  2×record_evidence(snapshot_verified) → appraise(active 0.7) → wrong channel /
  global pause 拒且不写 → retract（actor=user 归一 owner）→ provisional →
  recall 见 provisional → restore（reviewed）→ active → markStale → provisional。
  该文件 14/14 pass。

## 3. 测试（`test/evidence-lifecycle.test.mjs`，12 tests）

| # | 测试（前段） | 覆盖 |
|---:|---|---|
| 1 | `evidence retract: active record is downgraded to provisional, confidence recomputed, audit has who/when/why, chain & touch untouched` | active→provisional、0.7→0.5、audit actor/at/reason/hash、evidence 全字段/链接/supersedes 保留、无 touch/belief、appraisal 不变 |
| 2 | `evidence retract: no usable evidence leaves confidence 0.3, no active eligibility, and a later appraise cannot cite the retracted row` | 撤完→0.3、`counts.counted=0/invalid=1`、retract 证据不再被 compute 计数、后续 appraise 不链接它 |
| 3 | `evidence retract: all citing records are recomputed, unrelated records are untouched, and a still-eligible record stays active` | 一证多 record 全部重算；仍够资格（3 强撤 1 剩 2）保持 active；不应改的不改 |
| 4 | `evidence retract: repeated retract is a no-op, opKey replay has one effect, same opKey with another payload is STALE` | 重复 no-op / 不增 audit / 不改 updatedAt；opKey replay；STALE |
| 5 | `evidence restore: re-review returns an eligible snapshot_verified record to active; repeated restore is a no-op with no extra audit` | retracted→active、provisional→active、confidence 0.5→0.7、restore audit、重复 no-op |
| 6 | `evidence restore: attested_by_her evidence never promotes a record to active, even with allowActive=true and a review` | 2 attested 只 provisional（0.7）；restore 后仍 provisional；activeThreshold=0 也不 active |
| 7 | `evidence stale state: active -> stale -> active and stale -> retracted are legal; illegal transitions are INVALID; repeats are no-ops` | active↔stale、stale→retracted、retracted→stale 非法 INVALID、重复 no-op、审计 |
| 8 | `evidence lifecycle failures: bad id, provider/stranger actor, non-owner channel, denied authorize and blank reason write nothing; a failed opKey stays retryable` | 坏 id / provider / 陌生人 / 非 owner channel / authorize 拒绝 / 空 reason / 坏 reviewed / 空 opKey 全部不写；失败 opKey 回滚可重试 |
| 9 | `evidence retract: recall in all three modes (real linked evidence + indexer) reads the downgraded provisional record and recomputed confidence; no touch` | 真 indexer + 三模式 recall 同 record/同 linked evidence；hit/file provisional 0.5/uncertainty；recall 零 touch |
| 10 | `evidence retract: a disputed record is recomputed to confidence 0.3 and stays disputed (only resolution may leave); expired is untouched` | disputed 0.7→0.5→0.3、state 仍 disputed、audit `eligible=false`；expired 不重算不动 |
| 11 | `B1 regression — contradiction.resolve (dismissed / superseded / retracted) after retracting the evidence only restores provisional, never active` | 三条 resolve 路径都 clamp provisional 0.3；B 仍 active .7；eligible 判定 |
| 12 | `B1 regression — consolidate resolveContradiction after retracting A evidence clamps the restored record to provisional 0.3` | consolidate dismissed 分支同 clamp；B active、A provisional .3 |

**新测**：`node --test --test-concurrency=1 --test-isolation=none --test-reporter=tap test/evidence-lifecycle.test.mjs`
→ **12 tests / 12 pass / 0 fail**（约 0.94 s）。
`test/m15-gaps-provider-wiring.test.mjs` 14/14；`test/contradiction-service.test.mjs`
21/21；`test/consolidate-service.test.mjs` 24/24。`test/isolation.test.mjs` 的临时
SQLite 白名单已含 `evidence-lifecycle.test.mjs`。

## 4. 其他 G4 残留 / 边界

- **anchor reviewAt 复核队列**：gate 说留 M2-04；本轮未动。
- **mode tone/tool 白名单**：fish 1.3.5 无 tone hook，本轮未动。
- **可选向量 / 邻接表 fallback**：本机无 sqlite-vec，本轮未动（仍是 G2 范围）。
- **G2 真实 host / shared / pre-tool**：仍未验，未关闭。
- **stale 只有显式 `markEvidenceStale`**：没有按 `staleAt` 时间触发（设计未
  指定调度者）；`staleAt` 字段保持原值，由 `computeConfidence` 的既有 stale
  判定继续处理。
- **索引自动触发**：本服务不改 FTS 行，也不自动调 indexer；FTS 仍从 canonical
  重建（test 9 已证 rebuild/catchUp 后 recall 正确）。若未来 record state 变成
  `retracted`，由既有 indexer.catchUp 移除。
- **global pause**：直接调用 service 时不受 `control.global_paused` 阻断（与
  control 同口径）；gated `handle.internal.evidence.*` 入口按 B2 要求阻断
  global pause（provider wiring 测试覆盖）。
- **B1 已解**：disputed record retract 重算 confidence 但 state 仍 disputed；
  contradiction / consolidate resolve 的前置 `evaluateRecordEligibility` clamp
  已接，原“两个 evidence 都 retracted 还 0.7/active”的独立复现现在应得
  provisional 0.3（对应 test 11/12）。独立 repro 脚本属于 reviewer，未改。
- **B2 已解**：service 通过 `createAssociativeMemoryProvider` 构造并经
  `handle.internal.evidence.*` 授门可达（provider wiring 测试覆盖）；不是只
  import 在测试里。

## 5. 测试断言口径（B1 修复后）

- 证据撤完：record.confidence 0.3、state provisional（或在 disputed 时仍
  disputed，resolve 后 clamp provisional）、`computeConfidence(...).activeEligible`
  false、`.counts.counted=0`。
- 仍有资格：3 条 snapshot_verified 撤 1 剩 2 → 仍 active .7。
- disputed retract → dismissed / superseded / retracted 三路：
  - 撤回侧：`state === 'provisional'`、`confidence === 0.3`（不是 active .7）。
  - 未撤回且有资格的侧：仍 active .7。
- consolidate 的 dismissed 同口径；consolidate rollback 仍能把 confidence 恢复
  （`SNAPSHOT_FIELDS` 加 `confidence`；原 rollback 回归 24/24）。
- provider G4：wrong channel / global pause 拒且 evidence 仍 active；retract 后
  recall 的记录 `state === 'provisional'`；review restore 后可回 active；
  markStale 再次降级。

## 6. 全量回归

- 新测单跑：`test/evidence-lifecycle.test.mjs` → **12 tests / 12 pass / 0 fail**，
  exit 0；`test/m15-gaps-provider-wiring.test.mjs` → **14/14**；
  `test/contradiction-service.test.mjs` → 21/21；
  `test/consolidate-service.test.mjs` → 24/24。
- 全量 `npm test`（2026-12-27 19:0x 复跑两次）：**614 tests / 614 pass / 0 fail /
  0 skipped**，exit 0；末次 duration_ms 9987.95（前一次 13634.86），wall ~10.5 s。
  `604` 是上一轮 review 的数字，本轮 +10（evidence-lifecycle 10→12 为 +2；
  provider wiring G4 新增；contradiction/consolidate 适配/新增）。`554` 是 gate
  冻结基线。
- 复现：`cd associative-memory; npm test`。
  `node design/m15-gap-review-repro.mjs`（reviewer 独立复现）在修复后不再应
  输出 `state:'active', confidence:0.7, actualActiveEligible:false`。
