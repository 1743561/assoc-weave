# X-02 — self_recall 可证性 / X-08 抽检方案

> 日期：2026-12-28（Asia/Shanghai）· x-audit-closure-builder
> 任务行：`../../design/associative-memory-tasks-v1.1.md` X-02（外审 P0-2 关闭：self_recall 可证性）。
> 上游：`../../design/associative-memory-external-audit-v1.0.md` §P0-2；设计 v1.1 §4.2 / DEC-06；
> `design/m15-02-touch-report.md`；`design/metrics-dictionary.md` §3.13；`design/x-07-metrics-report.md`。
>
> 状态：**PARTIAL / 等 X-08 真人抽检**。本文件是 X-08 的抽检**方案**（local 可做部分）＋一个
> 最小 sampling helper（3 条测试，见 §5）。2026-12-29 补：X-08 已 `[~]`（方案＋采样工具＋
> 隔离干跑，`design/x-08-user-study-plan.md`），但**真人抽检记录仍未做**；不能把本文件或
> helper 当作“X-08 已做”或“self_report 已有客观证明”。DEC-06 仍 `[i]`。

## 0. 一句话

`self_recall` 的 `success=true` 是**她自己说**“我想起来了/用上了”，M15-02 的 `attestation`
只能把它标成 `self_report`；真正“未经提示”无法从接口客观证明。本方案用 **M15-02 的
`am_touch` 审计行**做抽检框，按 5% / 10% 抽出一小批给 X-08 做**主人盲评**，把“确认率”
只当**观察**（带样本量和不确定度），永远不当硬验收或客观证明（DEC-06 工程默认）。

## 1. 原缺陷与已有防线（先分清“已证什么”）

外审 P0-2 的原话：`curiosity_touch(success=true, via)` 的成功由她自报；`at?` 可回填；
50 次注入不改 `lastTouchedAt` 只证明系统没代写，证明不了“注入后她自己跟着调用”；touch 的
“自己想起”只能自评。设计 v1.1 的回应落点（`../../design/associative-memory-design-v1.0.md`
§4.2 / §4.3 / §11）与 M15-02 实装：

| 外审担心 | v1.1 + M15-02 已做 | 证据 |
|---|---|---|
| success 由她自报 | 接受；`self_recall → attestation:'self_report'`；`explore → instrumented`。不称客观证明 | `src/services/touch-service.mjs`；`test/touch-service.test.mjs:122`（成功）/:180（explore） |
| `at?` 可回填 | `curiosity_touch` **拒绝 `at`**（AT_NOT_ACCEPTED），时间只取 provider `now` | `touch-service.mjs`；`test/touch-service.test.mjs:293`（validation rejections do not touch） |
| 50 次注入只证系统没代写 | 成功 touch 的 `lastTouchedAt/state/touchCount` 只由显式 touch 改；**50 次真 projectForStep 对 record/touch/audit/meta 零变化** | `test/touch-service.test.mjs:819`（50 次真调用 + 随后 shown 拒 self_recall） |
| 注入后自称想起 | `injectedRecordIds =` 本轮 projection `shownRecordIds`；命中 → `INJECTED_THIS_TURN`，不改状态；caller 不能清/加名单 | `touch-service.mjs`；`test/touch-service.test.mjs:251/:702/:872` |
| 无来源 | success 必须 `sourceRef`（非空）；explore 必须有本轮上下文里的 inquiryId / evidenceId | `test/touch-service.test.mjs:180/:293` |
| 重放重复计 | `attemptId` 级 opKey，同 key 回放只计一次；同 key 改 payload → STALE；新 attempt 才再计 | `test/touch-service.test.mjs:363/:558` |

**证不了的部分（必须留白）**：`sourceRef` 只查非空，不证明她真的读/用；`explore` 的
`instrumented` 只说明本轮有 inquiry/evidence context，同样不证明“读了内容”；**self_report
的 self_recall 没有独立客观证据**。抽检是拿主人/评审的人工判断作“观察”，不是把它升级成
客观事实。`touch-service.test.mjs` 当前 16 条（本轮实测 16/16）。

## 2. 抽样框（样本来自 M15-02 touch audit）

- **单位**：一行 `am_touch`：`success = true` ∧ `via = 'self_recall'` ∧
  `attestation = 'self_report'`。
- **排除**：`explore` / `instrumented`；`success = 0` 的失败 touch（它们只留痕，不是 touch
  credit）；同一 `opKey` 的 replay（唯一索引保证只有一行）；未落 touch 的 rejected 调用。
- **时间窗**：X-08 启动后的每个 **30 天滚动窗**；不追溯启动前的旧 touch 作为抽样记录。
- **字段**：只用 `touch.id / recordId / at / opKey / sourceRef` 和该 record 的 gist 等
  owner-可见信息；**不把 herWords/长原文写进指标事件**（X-07 只允许 id/枚举/数值/hash）。
  `touch_attestation` 的现有口径见 `metrics-dictionary.md` §3.13（分布＋抽检，观察，不硬验收）。

## 3. 怎么抽（本轮已做 helper）

`src/services/self-recall-sampling.mjs`（纯函数，无 I/O；不写库）：

- `isSelfRecallSampleCandidate(touch)`：只认上面的三条件。
- `sampleSelfRecallTouches(touches, { rate = 0.05, seed = 'x-02-self-recall-v1' })`：
  以 `sha256(seed + '\0' + touch.id)` 的前 8 个 hex 位作为确定性 bucket（[0,1)），
  `bucket < rate` 的入选。**同 seed 可复现同一批**；改 seed / rate 产生新批次（X-08 必须记录
  用过的 seed 和实际 rate，方便复核）。
- `sampleSelfRecallTouchesFromStore(store, opts)`：只调 `store.findTouches({})` 后交给上面
  的纯函数；**不写任何行**。
- 返回 `{ok, schema:'x-02-self-recall-sampling.v1', seed, rate, eligible, sampled, samples}`；
  每个 sample 是 `{sampleId, touchId, recordId, via:'self_recall', attestation:'self_report',
  at, opKey, sourceRef, reviewStatus:'pending_x08_owner_blind_review', sampled:true,
  sampleConfirmed:null}`。`sampleId` 是 blind packet 的稳定别名。
- **不是**自动批准、不是 touch、不改 `lastTouchedAt/touchCount/curiosityState`；X-08 的
  人工标签不在本模块落库。测试见 §5。

## 4. X-08 抽检协议（草案；由 X-08 负责人/主人最终定稿）

### 4.1 抽样率、样本量与停止条件（建议值）

| 项 | 草案 |
|---|---|
| 基线抽样率 | **5%**（`SELF_RECALL_SAMPLING_RATES.baseline`） |
| 加密 | 若一个 30 天窗的 eligible 按 5% **不足 30 条已评样本**，升到 **10%**；仍不足 → 该窗 **100%**。实际 rate 必须记录，不能只看结论 |
| 每窗目标 | **有效盲评 N ≥ 30**（可报告的最小样本）；**60 条**为止损/停止观察的优先上限（不是硬门槛） |
| 观察窗 | 30 天滚动窗（从 X-08 开始）；最多 8 周仍 <30 条 → 只报 n 与 Wilson 95% CI，**不下“确认率高/低”的结论** |
| 停止 / 升级 | 数据只观察、不自动改规则/降级。出现 ≥2 条**已确认与注入/提示一致仍记 self_recall**（人工判定），或单条明显伪造 → 暂停按 self_recall 作正向信号、回 lead 重开 DEC-06；不是自动判罚。连续窗确认率 <70% 也只是触发复核，不自动动数据 |
| 每个 packet | 10–20 条随机次序；不告诉评审本批抽样率/前批确认率/该条预测；避免学习效应 |
| 停止规则 | 到 30 天且 N≥30 → 出一次观察报告；之后可继续 5%；N≥60 或 8 周 → 该窗停在 N，不再为凑样本继续抽；未评样本单列，不能混进分母 |

> 以上是**方案**，不是已经发生的测量，也不是硬阈值；DEC-06 工程默认只把 self_report 当
> 带抽检的观测。真实评分与停止由 X-08（目前 `[~]`；方案+工具+隔离干跑已交，真人未做）执行并留档。

### 4.2 盲评怎么做（X-08 执行）

1. **Packet**：用 helper 的 `samples`，按 `sampleId` 随机打乱（`sha256(seed+sampleId)` 排序即可），
   每批 10–20 条。只给：`sampleId`、record 的 gist（owner 可见）、`at`、`sourceRef`、
   必要的最小上下文。**不告诉**：抽样率、此前的确认率、opKey、任何前次标签。
2. **不盲的内容**：owner 知道这是 self_recall 抽检（无法也不应假装不是）；盲的是“本次是否
   真被接住/是否被提示”的成见和先前标签。能看实际对话/回答/阅读记录去核 sourceRef。
3. **四选标签**（逐条、互相排斥）：
   - `confirmed`：sourceRef 能定位到实际回答/使用，且无未处理的注入提示证据；
   - `not_confirmed`：有系统注入/提示痕迹、或 sourceRef 对不上实际用途；
   - `uncertain`：材料不足/记不清（**不能并入 confirmed**）；
   - `not_reviewed`：无材料/未评（不进分母，单列）。
   可选 anchor 复核：`reason ∈ {source_missing, injected_seen, paraphrase_only, other}`。
4. **独立/盲评**：X-08 负责人或主人盲评；有第二位评审时也先各自独立看 packet，分歧交
   X-08/lead 裁决并原样保留；不能把 herWords 当“她自己想起”的证据。评审记录只留
   `sampleId + 标签 + reason 枚举 + 时间`，不把长原文写进指标。
5. **防自证**：评审前不看抽样率、不看 X-07 聚合；不得改 history；抽取样本或评完不允许改
   touch 记录。任何没读过的样本记 not_reviewed，不拿 it “凑 N”。

### 4.3 指标（观察，不是 gate）

- `eligible_n`、`sampled_n`、`reviewed_n = confirmed+not_confirmed+uncertain`
  （`not_reviewed` 单列）。
- `self_recall_self_report_confirmed_rate = confirmed / reviewed_n`；**同时报 n 与
  Wilson 95% CI**，必须同时报 `uncertain_n`（不藏）。
- `coverage = sampled_n / eligible_n` 与 `actual_rate`。
- 现有 X-07 `touchAttestation(...).sampling` 的 `{sampled, confirmed, rate}` 只接 X-08
  完成的抽检标签；未评不算，`rate=null` 当 0/0。**它永远只是 `touch_attestation` 的观察
  分量，不是 `self_recall` 的客观证明，不设硬验收**（字典 §3.13 的原话）。
- 其它观察：`attestation` 分布（self_report vs instrumented）用于看覆盖，不作“质量分”。

## 5. 本轮新增文件 / 测试 / 复现

- `src/services/self-recall-sampling.mjs`：上面 §3 的纯 helper。
- `test/self-recall-sampling.test.mjs` **3 tests**：
  1. 只选 `success=true` + `via='self_recall'` + `attestation='self_report'`；
     explore/instrumented/failed 全部排除；不改输入；sample 字段完整。
  2. 固定 seed 可复现；5%/10% 的确定性 bucket；0/1 边界；非法 rate/类型抛错；
     换 seed 改样本。
  3. `sampleSelfRecallTouchesFromStore` 只调 `findTouches({})` 一次（只读），缺 store 抛错。
- 本轮不会改变任何 touch 字段、不会发事件、不会写 `am_touch`/`am_audit`/`am_meta`；
  不把 sampling helper 接进 scheduler / 自动维护（X-08 才决定怎么用）。
- 复现：`node --test --test-concurrency=1 --test-isolation=none test/self-recall-sampling.test.mjs`
  → **3/3 pass**。

## 6. X-02 结论与遗留

- **X-02 现在仍是 PARTIAL，不是 CLOSED**：M15-02 的“provider now／注入不续期／sourceRef／
  attestation／attemptId”证据齐；X-08 的**抽检记录**（真正盲评样本、n、CI、停止情况）还没
  有。按任务原文“M15-02 测试＋X-08 抽检记录”两项，缺第二项不能标关闭。
- 本轮新增：计划 + 最小 helper + 3 测试。**不**宣称 X-08 已做；DEC-06 仍 `[i]`；
  `touch_attestation` 的 `sampling` 仍为 0，直到 X-08 回填真实标签。
- 后续：X-08 按 §4 执行（同意/知情、样本量、盲评、停止/升级记录）；回来由 lead 复核 X-02
  是否可关。任何结论必须带 n 与 CI，且只能写成“观察”，不能写“已证明 self_recall 为真”。
