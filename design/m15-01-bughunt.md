# associative-memory M15-01 独立 bug hunt（curiosity_decay）

日期：2026-12-27。范围仅 M15-01 新代码：`src/services/curiosity-decay.mjs`、
`src/provider/handle.mjs` 的 `maintenance.runDecay`、`src/provider/associative-memory-provider.mjs`
的 `runMaintenance` / decay 构造，以及 `test/curiosity-decay.test.mjs` 的 18 条。
未改任何现有 source 或既有测试。只新增：

- `test/bug-hunt-m15-01.test.mjs`（4 tests：2 条 repro 红、2 条绿）
- `design/m15-01-bughunt.md`（本报告）

## 0. 最终快照

- 审计开始时（未加 repro，源未变）：`npm test` → **tests 361 / pass 361 / fail 0**。
- 审计结束时（加入本 repro）：`npm test` → **tests 365 / pass 363 / fail 2**；
  两条 fail 就是 M15-BH1 / M15-BH2，期望的正确行为；其余 363 保持绿。
- 审计期间源未变（SHA256 前缀）：
  - `src/services/curiosity-decay.mjs` `B88A495F23FEF9AD`
  - `test/curiosity-decay.test.mjs` `D77ACCA407978403`
  - `src/provider/handle.mjs` `B67F67D81D5A9F76`
  - `src/provider/associative-memory-provider.mjs` `A2A5A0551B780EED`
- 全部 probe 用 `:memory:` 或 os.tmpdir() 临时 SQLite，无真实数据；新 repro 用
  `:memory:`，不触碰 `isolation.test.mjs` 的“只有 4 个 integration 文件可写文件”白名单。

## 1. 发现

### M15-BH1【中】一条非法的 expiresAt / validTo / lastTouchedAt 让整轮 decay 永远 INVALID（毒丸，整轮回滚）

- 位置：`src/services/curiosity-decay.mjs`
  - `dueExpiryField`（159–168）对每个有效候选直接 `toEpochMs(raw, field)`（164）；
  - `decayInTransaction`（282–342）逐条 `applyDecay`（313–319）→
    `curiosityStateAt` → `toEpochMs(record.lastTouchedAt)`；
  - 任何一条抛 `MemoryRuleError('INVALID')` 都会冒出 `executeOperation` 的
    `BEGIN IMMEDIATE` 事务，整轮回滚，`run` 捕获后返回 `{ok:false, code:'INVALID'}`。
- 证据 / 复现（`test/bug-hunt-m15-01.test.mjs` 的 M15-BH1；`npm test` 当前红）：
  在 T0 插入 `healthy`（lastTouchedAt=T0）与 `bad-expiry`
  （expiresAt='not-a-date'，active/provisional）。T0+40d 调
  `decay.run({now})`：
  ```json
  {"ok":false,"code":"INVALID","detail":"expiresAt must be an ISO-8601 time, Date, or epoch milliseconds; got \"not-a-date\"","cooled":[],"dormant":[],"expired":[],"scanned":0,"replayed":false}
  ```
  `healthy` 仍是 `fresh`、0 条 audit；换 `now=T0+41d` 重试仍是同一条 INVALID。
  ad-hoc probe：把 bad 的 expiresAt 改成合法值后，同一 now 立即返回 ok，
  `healthy` → dormant、bad → expired。即：**一条坏时间永久挡住所有合法记录的衰减/到期，
  自己也不修，永远 INVALID**。
- M15-BH2 覆盖同因的另外两个字段（当前也红）：
  - `validTo: '   '` → `{"ok":false,"code":"INVALID","detail":"validTo must be ... got \"   \""}`；
  - `lastTouchedAt: '2027-01-01 00:00:00'`（无时区的日期时间，toEpochMs 依设计拒绝）→ INVALID
    （ad-hoc probe；BH2 在 validTo 处先断言失败，同一根因）。
  - 注意：**即使记录已 `curiosityState='dormant'`（本轮不可能变化）**，`applyDecay` 仍会先解析
    `lastTouchedAt` 并抛错；因为候选按 record.state=active/provisional 选，不按 curiosityState。
  - `expiresAt` 非法但 `validTo` 已到期、或反之：先遇到非法那个就抛，不会走另一字段。
- 可达性：schema 对 `valid_to` / `expires_at` 只是可空 TEXT（`migrations/001_initial.sql`
  198–200，无格式 CHECK）；import / 迁移 / 旧数据 / 直接 `updateRecord` 都能落非法串。
  现有 `recall-service.mjs` 对同一批字段用 `timeField`（223–232）**按记录 fail closed**、
  继续扫其它记录（`timeValid` 234–246）；新的 scheduler 是唯一会因一条坏时间让整轮抛错的地方。
- 建议：按记录隔离解析异常（`dueExpiryField` catch `toEpochMs`；`applyDecay` 的
  lastTouchedAt 也 catch）：该条不改/跳过并计数（或按 recall 的保守语义），
  **不要让异常冒出 `executeOperation` 回滚全轮**；至少返回 skipped 以便告警。
  加回归：合法记录 + 各一种坏 `expiresAt`/`validTo`/`lastTouchedAt` → ok:true 且合法记录照常降级；
  下一次 scan 仍能进展。

### M15-BH2【中】同 BH1：非法 validTo / lastTouchedAt 同样一条毒全轮

见上。复现：`test/bug-hunt-m15-01.test.mjs` 的 M15-BH2（`npm test` 当前红）。
同一个修复点即可覆盖两测试。

### M15-BH-INT【中·验收缺口，待 lead 判定】provider 没有 lazy / 每日低峰 的自动调用点

- design M15-01：「`curiosity_decay`＋provider 自有维护（下一轮 lazy 补算＋每日低峰 sweep，
  不新增 fish 定时器）」；README 65 行则说“由宿主在 owner:desk 下一轮 lazy 或每日低峰调用”。
- 代码里 `runDecay` / `runMaintenance` 只有定义（`handle.mjs:466–515`,
  `associative-memory-provider.mjs:286–316`），**整个 src 无任何调用点**（全仓 grep 只在测试里被调用）；
  没有 setInterval 也没有在 recall/write/projectForStep 等 owner:desk 路径的 lazy 补算。
  也就是说：除非外部宿主主动拿私有 `handle.internal.maintenance.runDecay()` 调，否则
  `curiosityState` 永不变化。
- 18 条新测里 provider 两条（679–712、714–764）都是**直接手调** internal.runDecay /
  provider.runMaintenance，所以只测了“有入口”这个自定契约，没测“维护轮会自动发生”。
- 建议：在 owner:desk 的可信入口（如 handle.recall/write 成功后的下一轮 lazy 点）或
  provider 自己的低峰 hook 里触发（带 Session Gate 授权、caller now）；若本轮 scope
  就是只交付手动入口，请把 M15-01 的“下一轮 lazy＋每日低峰 sweep”记为未交付/转 M15-02+。
  这条是集成缺口，不是权限绕过或写坏数据的 bug。

### M15-BH-OBS【低·观察】每个 distinct now 的无变更扫描仍写一行 am_idempotency；表无清理

- `curiosity-decay.mjs:370–372` 自动 key 由 payload（含规范化 now、阈值）sha256 派生；
  每个不同的 now 都是新 key，于是 `executeOperation` 每次都 INSERT 一行 am_idempotency
  （repo `executeOperation` 697–786），即使整轮 0 变化。
- Probe / characterization：`test/bug-hunt-m15-01.test.mjs` M15-BH-OBS 当前绿：
  1 条记录、先 14d cooling，随后 100 个 distinct now 的 no-op 扫描
  → **am_idempotency +100 行**、**am_audit 0 增长**。`npm test` 之前的 100 次 probe 同样：
  audit 只 2 行（两个真实 transition），idempotency 100 行。
  （audit 本身不爆：每状态变化恰好 1 条，no-op 0 条，已核。）
- 影响：若宿主每一轮 lazy/低峰都传新的 now，这张表按轮次无界增长（每年 8760 行起），
  且没有 retention / 清理入口。对已有 opKey 表是既有模式，但 M15 自动 key 把频率放大。
  建议：给自动 key 加保留/滚动窗口，或 no-op 窗口不落持久回执（需权衡同窗口重放）。
  不是紧急 bug，但属于“审计是否爆”的答案：审计不爆，回执表会长。

### 其它边界结论（已核，未发现 bug）

- **参数形状**：`run(now)` / `run({now})` / `tick(now)` / `tick({now})` / `run()` / `tick()`
  均通；Date/number/ISO 串都行，非法 now（'bad'、null、''、NaN、true、{}、[]、无时区 date-time）
  全部 `{ok:false,code:'INVALID'}` 且**不写任何行**（am_idempotency 0、状态 fresh）。
  缺省 now 回落到 options.now 或 `new Date()`（有 now 选项时按它走，probe 验证）。
- **未来 lastTouchedAt**：age<0 → target fresh，不升档、无 audit、updatedAt 不动（probe 验证）。
- **`>=` 边界**：13.999d/27.999d 不动，14d→cooling、28d→dormant、40d 跨档，均有 18 测覆盖。
- **floor**：默认 0.8、可配、false/null 关闭都有效；`coolingFloorEnabled` 只有
  `=== true` 才开启（`'true'`、1 等全关）与 core `applyDecay` 的既有契约一致（lifecycle test
  370–382），不算新 bug。`coolingFloorThreshold` 只查 finite number，`2`/`-1` 也接受
  （2 等于关 floor、-1 全止于 cooling）——类型/范围校验可收紧，低优先。
- **importance NaN**：真实 Repository 的 `importance REAL NOT NULL CHECK 0..1` 落不进去
  （probe：updateRecord(NaN) → NOT NULL constraint failed）；只有非真实 store 才会给出 NaN，
  `applyDecay` 会当“不在 floor 之上”→ dormant，与 `Number.isFinite` 的保守性可议但不可达。
  数值串 `'0.9'` 经 SQLite 亲和变成 0.9，正常。
- **anchor / terminal**：`findRecords` 只 entry=curiosity + state∈{active,provisional}，
  anchor（即使 state active/provisional、reviewAt 到期）永不被扫；disputed/expired/
  retracted/superseded/forgotten 不扫；dormant 的 curiosityState 不升档。18 测覆盖。
- **validTo/expiresAt 的 null**（与 `''`）按“无期限”跳过（与 recall 一致）；仅非法串有毒丸问题。
- **时区**：带 +08:00 的 now 与带 +08:00 的 lastTouchedAt 在恰好 14d 正确 cooling（probe）；
  now 统一 toIsoTime 成 Z；无时区 date-time 被拒（靠 toEpochMs，既有设计）。
- **幂等真伪**：
  - 同窗口重复：第二次 replayed:true，audit 不增（18 测 + probe）。
  - **并发**：用两个 worker_threads + 两个已先打开好的 SQLite 连接（避开 openDb 并发的既有
    非 M15 问题）同时对 50 条同一 now 调 run：一个 `replayed:true`、一个 `replayed:false`；
    audit=50、idempotency=1 → BEGIN IMMEDIATE 下串行，未双写。
  - **失败**：newId 抛错（或事务内抛）→ 返回错误，am_audit=0、am_idempotency=0、状态未变；
    修好后同 now/同 auto key 重试成功（probe）。显式 opKey 同 key 不同 payload → STALE。
  - 审计只在实际状态变化时各 1 条；expired 只 1 条；同记录不会一轮两写。
  - `lastTouchedAt`、touch 计数/kinds、confidence、证据、字句：全部不变（18 测已覆盖；
    am_touch 行数 0，probe）。
- **provider maintenance 权限/泄漏**：
  - 未绑定、解绑、disabled、paused、全局暂停、错 context channel、unknown session、
    dispose、provider.close：全部拒绝，0 写（18 测 + probe：release/dispose/wrong context）。
  - 传 `scope:'*'`、`coolingFloorEnabled:false`、`coolingFloorThreshold:null` 都被
    `handle.runDecay` 只挑 now/opKey/policyVersion + 强制 scope=owner:desk 而忽略：
    shared scope 记录保持 fresh、高 importance 仍止于 cooling（probe + M15-BH-CHECK 绿）。
  - 返回只有 ids/计数，无 gist/herWords（probe + CHECK）；未 INSERT 任何 am_touch。
  - `provider.runMaintenance` 遍历 handles，first NOT_OWNER 继续；错误码非 NOT_OWNER
    早返（同一共享 decayService，未发现可绕过）。无权限绕过发现。
- **与 touch/applyDecay 校验**：候选状态集合直接复用 `TOUCHABLE_RECORD_STATES` 和
  `applyDecay`，没有矛盾（applyDecay 自身对 anchor/terminal 相同；touch 只收
  active/provisional 也一致）。`applyCuriosityTouch` 把 curiosityState 置 fresh 不改
  downgradedAt 是既有行为，与 M15-01 无关。

## 2. 测试质量备注（“是否只测自定契约”）

18 条确实用真实 Repository、固定时刻，覆盖设计列出的 13.99/14/27.99/28/40 天、跨档、
floor 0.8、expiry 边界、不改 confidence/证据、重启、同窗口幂等、provider Gate。
但只测了“手动调用 scheduler / internal 入口”的 happy path 边界，**未测**：

- 非法/缺失时效字段、非法 lastTouchedAt（本报告 BH1/BH2）；
- 同窗口并发与失败回滚后的同 key 重试（我用 ad-hoc probe 补了，但 repo 测试里没有）；
- provider 是否真的被自动 lazy/sweep 触发（当前无任何调用点，见 BH-INT）；
- provider 请求字段试图放宽 scope / 关 floor 的降级尝试（我用 M15-BH-CHECK 补绿）。

## 3. 建议优先级

1. 修 M15-BH1/BH2（按记录隔离无效时间，禁止整轮回滚）→ 新 repro 转绿。
2. 明确 M15-BH-INT：补自动维护调用点，或把“仅入口、由宿主调”记为范围缺口。
3. 低：给自动 opKey 的回执加保留；阈值范围校验可加 [0,1]。
