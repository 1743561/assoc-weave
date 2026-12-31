# M15-08 — shared 判定／fallback 报告

日期：2026-12-27。项目：`associative-memory`。

## 0. 结论

- **本轮只落 owner:desk-only fallback + 可注入 reader 的接口/测试**：
  `src/services/shared-policy.mjs` 新增 `createSharedPolicy({reader?})`，默认无 reader 时
  `sharedKnown:false`、`sharedAccessEnabled:false`，只允许字面量 `owner:desk`。
- **DEC-08 未拍板；M0-06 未做**。1.3.5 没有可读的真实
  `privacy.sharedSession` / generation 读数，本轮没有接真实 fish shared API；
  注入 reader 只是未来 M0-06 的测试缝，**不能把 fallback 或测试 reader 说成“已验证 shared”**。
  本模块永远不会 `sharedAccessEnabled:true`：reader 说 `shared:true` 时是拒绝，不是放行。
- Session Gate 的**每次 bind 与每次 authorize** 都调用 shared policy；handle 的
  recall / read / write / projectForStep（以及走同一个 gate 的 control / maintenance /
  association / cleanup / index 等入口）都因此每次重验。不再把 bind 时的旧 allow 当通行证。
- 新增 `test/shared-policy.test.mjs` 11 条（R7 low clock 小修后 12 条）。首版落笔时
  `npm test` 全量 512/512 绿（501 基线 + 11）；小修后 **shared-policy 12/12 绿**，
  全量 545 项中 538 pass、7 fail 均为 `test/bug-hunt-m15-round7.test.mjs` 的
 其它组待修项（见 §7）。
- 只改 shared/session-gate/provider 相关与 README/报告/新测试；**未改** write-service /
  recall-service / indexer / schema。

## 1. 口径与方向

M15-08 原文：按 M0-06 结论，能读 shared／generation 就运行期每次重验并在切换／撤权时立即
fail-closed；读不到就 owner:desk-only 硬门，记录限制、永不宣称已判 shared；等待 fish 与否按
DEC-08。可先做 fallback／可注入读数接口。

本轮按 lead 口径先做后者：

| 情况 | 结果 |
|---|---|
| 没有 reader（默认／真实运营态） | 只允许 `owner:desk`；`sharedKnown:false`；**不是** shared 判定 |
| reader 有效返回 `{shared:false, generation:<有效>}`，且 channel=`owner:desk` | 允许（仅 owner:desk；`sharedAccessEnabled:false`） |
| reader 返回 `shared:true` | **拒绝**（shared access 未启用，绝不因 shared=true 放行） |
| reader 返回 `revoked:true` | 拒绝 `shared-revoked` |
| reader 抛错 / thenable / 超时 / 返回非对象 / 缺字段 / 未知 shared 值 / 非法 generation | 拒绝（fail-closed） |
| generation 与 bind 时接受的不同 | 拒绝 `shared-generation-changed`；旧绑定失效；显式重新 bind 才读新代际 |
| `group:*` / `private:*` / `session:*` / 其他 `owner:*` | 永远拒绝（Session Gate 原逻辑，且 shared policy 自身只认 owner:desk） |

权限不从 cwd / preset / mode / rpcId 推断：Session Gate 原逻辑不看这些字段；传给 reader 的
输入只有 `{sessionId, channelId, ownerId}`，不含 cwd/preset。

## 2. `createSharedPolicy`（src/services/shared-policy.mjs）

```js
const policy = createSharedPolicy({
  reader?,        // (input) => {shared, generation, revoked?} 或 {read(input)}；同步
  timeoutMs?,     // 默认 250ms；用 clock 量一次 reader 调用花了多久
  clock?,         // 默认 Date.now；测试可注入（只在 reader 返回后判 elapsed > timeoutMs）
});
const verdict = policy.check({
  sessionId, channelId, ownerId?, expectedGeneration?,
});
// => { allowed, reason, evidence }
```

- 返回对象：`{mode, sharedKnown, hasReader, sharedAccessEnabled:false, timeoutMs, check, __debug}`。
  `hasReader` 才是“是否配置了可重验 reader”的配置标志；policy 级 `sharedKnown` 初始 false，
  只反映**最近一次 check** 是否拿到了完整的 `{shared,generation}`（每次 verdict 的
  `evidence.sharedKnown` 同义）。配置了 reader 但还没读时仍是 false；读失败也回到 false。
- `check` 每次使用都**重新调用 reader**；不缓存上一次 allow。`__debug()` 的 `readerCalls` /
  `allowed` / `denied` 可验证调用次数。
- reader 返回值：`shared` 必须是 boolean；`generation` 必须是非空字符串或有限 number；
  `revoked` 可选但若给出必须是 boolean。`shared:false` 才可能通过；`shared:true` 直接拒。
  字符串 `'false'`、`'unknown'`、`null`、缺 `generation`、`undefined` 等都不做类型强制，
  一律拒绝。数组 / 原始值 / Promise 都 fail-closed（`shared-reader-invalid` /
  `shared-reader-async`）。
- 超时：在调用 reader 前后各取一次 `clock()`，差值 `> timeoutMs` 则 `shared-reader-timeout`
  （reader 即使返回了有效值也不算 allow）。注入同步 reader 的阻塞无法在 JS 单线程里抢占；
  返回后仍会按超时拒绝，**不宣称能中断同步死循环**。
- clock 不可用/无效 → **fail-closed**：`clock()` 抛错、返回非 number/非有限数值，或
  `ended < started`（倒流）都返回 `shared-clock-unavailable`，不会跳过超时判断放行。
  显式传非函数 `clock` 在创建时即 `TypeError`（严格无效不通过）；无 reader 的
  owner:desk fallback 不依赖 timeout clock。
- `expectedGeneration`：调用方（Session Gate）传 bind 时接受的代际。若 reader 本次的
  generation 不同 → `shared-generation-changed`（即使 `shared:false`）；不传
  `expectedGeneration` 时是全新绑定检查（可接受新的 generation，供显式重新 bind 用）。
- 所有 verdict 的 `evidence` 都带 `mode` / `source` / `sharedKnown` / `shared` / `generation` /
  `revoked` / `readerCalled` / `expectedGeneration` / `sharedAccessEnabled:false`。
  `sharedAccessEnabled` 恒为 false，`owner-desk-only` 也不等于“已判 shared”。
- 原因枚举 `SHARED_POLICY_CODE`：`owner-desk-only-fallback`、`shared-false-owner-desk`、
  `channel-not-owner-desk`、`invalid-session-id`、`shared-true`、`shared-revoked`、
  `shared-reader-error`、`shared-reader-timeout`、`shared-reader-async`、
  `shared-reader-invalid`、`shared-clock-unavailable`、`shared-field-missing`、
  `shared-generation-missing`、
  `shared-unknown`、`shared-generation-invalid`、`shared-revoked-invalid`、
  `shared-generation-changed`。

## 3. Session Gate / provider 接线

### 3.1 `src/provider/session-gate.mjs`

- `createSessionGate(descriptor, {sharedPolicy?, sharedReader?, sharedTimeoutMs?, sharedClock?})`；
  不传任何 shared 选项时内部建 `createSharedPolicy()`（无 reader → owner:desk-only fallback）。
  也接受直接传 policy 对象（第二参数有 `check`）。
- **bind**：`eligibility()` 在原有 ledger/channel 检查之后调用
  `checkShared(sessionId, ledger.channelId, undefined, 'bind')`；拒绝时
  `bind()` 返回原来的 `{ok:false, code:'NOT_OWNER', bound:false, reason}`，并清掉旧绑定。
  bind 成功把 `sharedGeneration`、`sharedKnown`、`sharedReason` 写进 binding（`getBinding()` 可见）。
- **authorize**：原有 disposed / enabled / paused / binding / ledger / context 检查之后，
  **每次**调用 `checkShared(..., binding.sharedGeneration ?? undefined, 'authorize')`；
  拒绝时返回 `{allowed:false, reason}`（reason 是上面的 shared 原因）。旧 allow 不缓存：
  reader 变化后下一次 authorize 就拒。
- `gate.getSharedEvidence(sessionId)` 返回该 session 最近一次 shared 校验
  `{allowed, reason, evidence, channelId, phase}`（只作诊断，非授权缓存）；
  `gate.__debug().shared` 带 `mode/sharedKnown/hasReader/policy/states`；
  gate 上也可直接取 `gate.sharedPolicy`。
- `group/private/session/其他 owner:*` 仍由原 Session Gate 在 shared 检查前拒绝，
  不能用伪造 context / cwd / preset 变 owner:desk。shared policy 自身也拒绝所有非 owner:desk。

### 3.2 `src/provider/associative-memory-provider.mjs`

- `createAssociativeMemoryProvider({..., sharedPolicy?, sharedReader?, sharedTimeoutMs?, sharedClock?})`：
  provider 级建**一个** shared policy（`sharedPolicy` 优先，直接注入；否则 `sharedReader`
  调 `createSharedPolicy({reader})`；都没有即默认 fallback），并传给每个
  `registerConsumer` 的 `createSessionGate(descriptor, {sharedPolicy})`。
- 返回对象新增 `sharedPolicy`（`sharedKnown` 默认 false；可读 `__debug()`）；
  `provider.__debug().sharedPolicy` 可查配置/调用计数。既有返回字段不改。
- 所有 handle 读写入口（`recall` / `read` / `write` / `update` / `project` / `ingest` /
  `consolidate`，以及 `internal.projectForStep` / control / maintenance / association /
  cleanup / index 等）都走 `gate.authorize`，所以 shared 拒绝会在它们每次调用上生效；
  handle 自己的 `authorize()` 还会先检 disposed。未做任何绕过 gate 的 shared 旁路。
- 默认（不注入 reader）下行为与原 501 测试一致：owner:desk 正常；`sharedKnown:false`，
  `sharedAccessEnabled:false`。

## 4. 新增测试（test/shared-policy.test.mjs，11 条）

1. `default no-reader fallback is owner:desk only and sharedKnown:false` —— 默认策略的字段/
   evidence；group/private/session/其他 owner/缺 channel 全拒；无 readerCalls。
2. `injected reader shared=false allows owner:desk; each check re-reads it` —— 允许与 evidence；
   每次 check readerCalls 递增（无缓存）；非 owner 不咨询 reader；`{read}` reader 也支持。
3. `shared=true and revoked always fail closed` —— shared=true 即使 generation 与
   expectedGeneration 相同也拒；revoked:true 拒；`sharedAccessEnabled:false`。
4. `reader throw, thenable, timeout and invalid results fail closed` —— throw、Promise、
   注入 clock 的超时、undefined/null/number/string/array 结果全拒。
5. `missing or unknown shared/generation/revoked fields fail closed` —— 缺 shared、缺
   generation、'false'/'unknown' 字符串、非法 revoked、空串/NaN/null/对象 generation 全拒。
6. `a changed generation revokes an older allow (expectedGeneration)` —— 同代通过；g1→g2
   用旧 expectedGeneration 拒且原因 `shared-generation-changed`；重复调用仍拒；无
   expectedGeneration 的全新绑定检查读到 g2。
7. `session gate: default shared fallback keeps owner:desk and exposes sharedKnown:false` ——
   默认 gate 能 bind/authorize；binding 的 sharedGeneration:null、sharedKnown:false；
   `getSharedEvidence` 的 fallback evidence；原 group 拒绝不变。
8. `session gate: injected reader is re-read on every authorize; shared/throw/missing deny` ——
   bind 记 g1；authorize 每次 reader 重读；shared=true / throw / 缺 generation 拒；
   恢复完整答案后可再通过；伪造 context channel 在 reader 前被拒。
9. `session gate: reader refusal at bind blocks binding; changed generation invalidates old bind` ——
   reader shared=true 时 bind 返回 NOT_OWNER；g1→g2 后 authorize 连续拒；
   binding.sharedGeneration 仍是 g1；重新 bind 才接受 g2。
10. `provider: default shared fallback is sharedKnown:false and owner:desk still works` ——
    provider 级默认 fallback：sharedKnown false；bind/recall/write 正常。
11. `provider: reader is re-read for bind/recall/read/write/projection; every denial is fail-closed` ——
    真 Repository（`:memory:`）+ 真 provider/handle；允许时 recall 有 hit、read 有值、write 建题、
    projectForStep ok；reader→shared:true 后 recall（空 hits/errors NOT_OWNER/带 reason）、
    read null、write NOT_OWNER（题库仍 1 条）、projection `ok:false` / `code:NOT_OWNER` /
    `reason:shared-true` / `text:''`；
    reader throw / 缺 generation / generation change / revoked 各自 fail-closed；
    reader 恢复 + 重新 bind 后可以再次通过。每步检查 readerCalls 增长（每次使用重验）。

### 4.1 复跑命令与全量结果

```powershell
cd associative-memory
node --test --test-concurrency=1 --test-isolation=none test/shared-policy.test.mjs   # 12/12
npm test        # 首版 512/512；R7 小修后 545 tests / 538 pass / 7 fail（均为其它组 round7）
```

```text
ℹ tests 512          （首版落笔时快照；R7 小修后见 §7）
ℹ suites 0
ℹ pass 512
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
```

## 5. 未解 / 边界（非本轮阻断）

1. **DEC-08 仍未拍板**（任务表 `[i]`）：若 M0-06 证明确无 shared API，是先上线
   owner:desk-only 还是等 fish，由主人决定。本轮没有替它拍板，只按 lead 当前口径
   （默认只开 owner:desk、不宣称已判 shared）落了可撤销的 fallback。
2. **M0-06 真实 shared／generation API 未做**：1.3.5 无该读数，本轮没有接真实 fish；
   `sharedReader` 是注入测试缝。真实 fish 的切换/撤权/generation 语义与取值类型未验证；
   拿到真实 API 后应以其契约替换 reader，并重跑切换/撤权测试与合同探针。
3. **`sharedAccessEnabled` 永远 false**：本轮不支持 shared 会话。reader 说 `shared:false`
   也只代表“当前不是 shared，owner:desk 可走 fallback”；不是“shared 已判过/已支持”。
4. reader 必须同步（Session Gate 是同步 API）。异步 reader（thenable）会
   `shared-reader-async` fail-closed；超时判定只能在同步 reader 返回后按注入 clock
   的 elapsed 得出，不能抢占 true 同步死循环。
5. generation 绑定与“每次重验”是 Session Gate 的进程内 binding；没有新增持久化列/表
   （不碰 schema）。跨进程/重启后的旧绑定本来就不存在（需重新 bind）。真实 fish
   是否把 generation 放在 ledger/descriptor 上也未定。
6. 未验证：真实 DSH/fish 宿主接入、真实 shared 读数、`acceptHuman` 相关门（本轮沿用
   既有 Session Gate，未改），以及 M0 gate 的其余未过项。

## 6. R7 low 小修：clock 不可用 → fail-closed

- **问题（bug hunt low）**：`createSharedPolicy` 的 `clock()` 抛错或返回非数值时，旧代码把
  started/ended 设为 null 并跳过 `elapsed > timeoutMs` 判断；reader 返回
  `{shared:false,generation:<有效>}` 时因此会被放行（fail-open，超时校验被绕过）。
- **修复**：新增 `readClock()`，在调用 reader 前后都要求得到有限 number；clock 抛错、
  返回 undefined/null/字符串/NaN/Infinity/boolean/bigint 等非 number 值，或
  `ended < started`（时钟倒流）→ `{allowed:false, reason:'shared-clock-unavailable'}`
  （新 `SHARED_POLICY_CODE.CLOCK_UNAVAILABLE`）。reader 调用前 clock 无效时不再调用
  reader；创建时显式传非函数 `clock` 直接 TypeError（严格无效不通过）。无 reader 的
  owner:desk fallback 不用 timeout clock，行为不变。
- **回归**：`test/shared-policy.test.mjs` 新增 1 条（现共 12 条）：
  clock 首调抛错（reader 尚未调用）、clock 返回 undefined/null/'0'/NaN/Infinity/true/10n、
  第二次调用抛错、第二次返回非数值、时间倒流全部 `allowed:false` +
  `shared-clock-unavailable`；非函数 clock 创建抛 TypeError；gate 的 `sharedClock`
  透传后 `bind` 被拒（`NOT_OWNER` / `shared-clock-unavailable`）。
- **复跑**：`test/shared-policy.test.mjs` **12/12 pass**；全量 `npm test`
  **545 tests / 538 pass / 7 fail**，7 红全在 `test/bug-hunt-m15-round7.test.mjs`
  （R7-1…R7-7，属其它组修，不是 shared-policy 回归）。本轮小修未新增失败。
