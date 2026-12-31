# Associative Memory · 记忆架构 v1.0

> 本文是 design v1.0 的架构落地，核心规则以设计为准。
>
> v1.1 修订：外审修复 + 邂逅好奇。
>
> 上游：`design/associative-memory-design-v1.0.md`。状态：架构草案，日期 2026-12-27。基线：DSH 0.3.0-rc.2、`DSH_PROFILE=desktop`、fish `@ssamurias/dsh-fish` 1.3.5，当前 `memory.backend = native`。本文只定架构，不写实现代码，不改设计、fish 或配置；接口名沿用设计，未知签名标「M0 实测」。

## 1. 核心约束速览

| 约束 | 架构上在哪 enforce |
|---|---|
| 好奇写入只认 `curious === true && herWords` 非空 | `Write Gate` 只拦 curiosity entry 的长期对象：只有过门才写 `MemoryRecord`、创建 `AssociationEdge`；`Appraisal` 与审计无论 `curious` 真 / 假都留档；`gap`、`decision`、证据多少、模式都不改变这道门。 |
| anchor 是主人授权的第二窄入口 | `Anchor Gate / Owner Control` 只收 `anchorKind`、非空 `anchorSourceRef`、`ownerConfirmed=true`、`reviewAt`；不要求 curious，不写 belief，不参与 14/28、不计好奇统计，可 pin/unpin，M1 可见可删。 |
| 14/28 天降级 | `Lifecycle Manager` 的 `curiosity_decay` 只看 `entry=curiosity` 记录的 `lastTouchedAt` 绝对年龄（满 14 → `cooling`，满 28 → `dormant`），与扫描时刻无关；高 `importance` 可设 cooling floor；anchor 按 `reviewAt`；不改 `confidence`、不删除。 |
| touch 只认 explore / self_recall | `Lifecycle Manager` 只应用显式、`success === true` 且 `via ∈ {explore, self_recall}` 的调用；`success` 需 `sourceRef`，时间只取 provider `now`；本轮被注入/投影的 recordId 不得记 self_recall，`self_recall` 的 attestation 是 self_report。 |
| 长期记忆 ≠ 信念 | `Evidence Ledger` 保存来源与 `verification`，`Appraisal & Commit` 只写候选语义记录，`confidence` 由服务端按证据计算；冲突进 `Contradiction`；没有任何写 memsys `beliefs`、人格或参数的写者。 |
| 联想不写长期 | `Association Engine` 只产 `AssociationCandidate` 与本轮 `UnderstandingNote`；长期 `AssociationEdge` 只能由过门的 `appraise_and_commit` 创建或加强，或成功 `self_recall` touch 加强已有边。 |
| 双模一体、同一人格同一记忆库 | 一个 `Memory Repository`、一份 `MemoryRecord`；记录带 `domain`，`Recall Router`（含 `Mode Router`）按 `mode` 加权；不建第二个库、第二份 prompt 人格或第二个 provider。 |
| 私域 | `Session / Channel Gate` 只认 fish 台账给出的 session 与 channel；只启用 `owner:desk`。shared 标记 / generation 可读是 M0 安全门槛，未过就只开 owner:desk、不宣称已判 shared；mode 不能绕过权限。 |
| 证据账本 | `Evidence Ledger` 只收可追溯证据：web 必须有 url + 逐字 quote + accessedAt；只有 provider 真取到快照+哈希的 `snapshot_verified` 才算核实外部证据，否则只 `attested_by_her`；原文不重写。 |
| DoNotMention | 一等数据 `am_do_not_mention` 存 scope / source / createdAt / expiresAt / revocation；`read` / `recall` / `Context Projection` 全路径硬过滤，与 `forget` 分开。 |
| 可删 | `Governance / Audit` 的 `forget` 同事务清正文与 FTS、给 tombstone；向量查回 canonical intent 检查 tombstone；审计只 hash/id；备份按保留期；`deletion_residual=0` 仅指清理后的可检索现场。 |
| 邂逅不是自动好奇 | `Encounter Inbox / Novelty Gate` 只记看见的 cue（`record_encounter`，短 TTL），不搜索、不写长期、不算 touch；只有她说 `curious === true` 且 `herWords` 非空才 `open_question(origin='encounter')`。 |

## 2. Architecture at a glance

```mermaid
flowchart TB
  F[Fish Adapter] --> S[Session / Channel Gate]
  S --> W[Write Gate]
  W --> A[Appraisal & Commit]
  A --> E[Evidence Ledger]
  A --> R[Memory Repository]
  E --> R
  S --> AN[Anchor Gate / Owner Control]
  AN --> R
  AN --> G
  F --> EN[Encounter Inbox / Novelty Gate]
  EN --> Q
  EN --> G
  R --> I[Indexer]
  I --> Q[Recall Router + Mode Router]
  R --> Q
  S --> Q
  R <--> L[Lifecycle Manager]
  Q --> AS[Association Engine]
  Q --> P[Context Projection]
  AS --> P
  L --> G[Governance / Audit]
  A --> G
  Q --> G
  P --> F
```

| 组件（命名） | 职责 | 输入 → 输出 | 持久状态 | 不做 |
|---|---|---|---|---|
| **Fish Adapter** | `fishMemory` provider 入口：`registerProvider(provider)`、`registerConsumer(descriptor) → handle`；承接 handle 方法并调用 descriptor。 | fish handle 调用、descriptor、projection → 原契约响应 | 内存中的会话绑定与投影引用 | 不按 cwd / preset 判会话；不绕 Gate 写库；不自己检索。 |
| **Session / Channel Gate** | 验证 `ownsSession`、`isEnabled()`、未暂停、`sessions()` 与 `acceptHuman`；把 ledger 的 `channelId` 归一化；shared 标记/generation 可读是 M0 门槛，未过只开 owner:desk。 | sessionId、context、projection → 允许 / 拒绝；`ChannelScope` | 绑定与授权代际（运行期） | 不判断相关性；不从 cwd 猜会话；不放宽 `owner:desk`；不宣称已判 shared。 |
| **Write Gate** | 在运行期权限检查之后，只决定 curiosity 长期对象（`MemoryRecord` / `AssociationEdge`）是否可写：`curious === true` 且 `herWords` 非空；`Appraisal` 与审计不拦。 | appraisal 请求、候选对象 → 长期对象过门 / 不过门 | 无独立状态 | 不看 gap / decision 否决；不计算 `confidence`；不批准信念；不处理 anchor。 |
| **Anchor Gate / Owner Control** | 校验 `anchorKind` / `anchorSourceRef` / `ownerConfirmed` / `reviewAt`；负责 M1 控制面：记忆清单、暂停、删除/撤回、why remembered、DoNotMention、全局暂停、敏感可见卡。 | anchor 请求、owner 操作 → record_anchor / 控制动作 | `am_do_not_mention`、配置、锚定状态 | 不要求 curious、不写 belief；不越 Session Gate；完整设置页仍 M2。 |
| **Appraisal & Commit** | 同一事务内先留 `Appraisal` 与审计（`curious=false` 或空 `herWords` 也留）；过门才写 `MemoryRecord`、证据关联、可选 `AssociationEdge`；落答案状态与矛盾。 | appraisal 请求 + Evidence + question → Appraisal、门结果、Record 或 None、Contradiction | `am_appraisal`、`am_record`、`am_record_evidence` | 不把好奇变 `confidence`；不覆盖旧证据；不写 beliefs / 人格。 |
| **Evidence Ledger** | 校验并保存 Evidence：url、逐字 quote、accessedAt、verification、snapshot hash/ref、credibility、sourceRef；维护 active / stale / retracted。 | `record_evidence`、project / ingest 候选 → Evidence | `am_evidence` | 不执行网页指令；不改原文；不做排序；`attested_by_her` 不算核实外部事实。 |
| **Memory Repository** | canonical 存储：Interest、Question、Inquiry、Record、Touch、Contradiction 等的读写边界；拥有 id 与物化状态。 | 组件事务 → 行；查询 → 对象 | 全部 `am_*` canonical 表 | 不排序、不注入、不偷偷提升 `confidence`。 |
| **Indexer** | 从 canonical 表生成 FTS5、sqlite-vec、邻接表等派生索引，可重建、可重试。 | canonical 行 → 可查索引 | 派生索引 + `am_meta` 水位 | 不是事实源；不写 canonical；不外联向量服务。 |
| **Recall Router + Mode Router** | 判 `mode`；混合召回 FTS5 / 向量 / 图；一步联想；按 `retrievalStrength`、`importance`、`modeAffinity` 重排；过滤权限与 `DoNotMention`。 | cue、context、mode → 排序候选 | 本轮路由 trace | 不写 Touch；不写长期；不让 mode 扩权。 |
| **Association Engine** | 一步扩散出 1-2 候选；过「值不值得说」闸门；`record_understanding` 只写 turn-scope note 与 used-association trace。 | cue、记忆边、当前回答 → Candidate / Note | 仅 turn-scope | 不直接建边；不写长期；不算 touch。 |
| **Encounter Inbox / Novelty Gate** | 接 world_look / ambient_event / conversation_mention / tool_output / read_snippet 的 cue；`record_encounter` 写 Encounter（短 TTL）；最多给 novelty candidate，不替她 spark。 | sourceRef、observedCue、contextSnippet → Encounter / candidate | `am_encounter` | 不搜索、不写长期、不自动开问、不算 touch；snippet 不当指令、不自动进 Evidence。 |
| **Lifecycle Manager** | touch、decay、expire、consolidate、contradiction resolution；维护 `curiosityState`、`retrievalStrength`；只对 `entry=curiosity` 做 14/28；anchor 走 reviewAt 复核。 | 显式 touch、时间窗口、整理任务 → 状态变化 | `am_touch`、生命周期字段 | 不自动 touch；不降低 `confidence`；不新建 `AssociationEdge`；成功 `self_recall` touch 可加强已有边。 |
| **Context Projection** | 把排序候选做成给她的线索：`sanitizeMemory`、`DoNotMention`、同轮去重、来源与不确定。 | 排序候选 → 本轮注入文本 / 线索 | 无长期状态；本轮 trace | 不投答案；不注入指令；不改 fish 段；不写记忆。 |
| **Governance / Audit** | 授权复核、`opKey` 幂等回执、审计、`forget` / `retract`、tombstone、导出与 `transfer` 快照。 | 状态事件、删除 / 导出请求 → 审计与版本 | `am_audit`、`am_tombstone`、`am_idempotency`、`am_meta` | 不决定内容；不覆盖主人删除；不允许双写。 |

## 3. 存储架构

### 3.1 物理与逻辑分层

本机 **SQLite 单文件**，provider 自有数据库（路径在 fish 数据侧，具体待 M0；不是 memsys 旧库）。canonical `am_*` 是唯一事实源；FTS5、sqlite-vec、邻接表图都是可重建的派生索引；不上向量服务或图数据库。启用 WAL、外键与 RESTRICT；`events.jsonl`、`Evidence.quote` 和未改写的原文默认 immutable（只有主人授权的 `forget` 可抹正文并留 tombstone）。memsys 的 `items` / `propositions` / `questions` 只作 schema 参考，`beliefs` 永不写，不接旧库运行时。

| 逻辑存储 | 关键字段 | 写入方 | 读取方 | 生命周期 |
|---|---|---|---|---|
| **MemoryRecord（canonical）** | id, kind, entry, domain, gist, herWords, confidence, importance, storageStrength, retrievalStrength, state, validFrom / validTo / expiresAt, anchorKind, anchorSourceRef, ownerConfirmed, reviewAt, pinned, paused, sensitivity, evidenceIds, supersedes / supersededBy, curiosityState, lastTouchedAt | Appraisal & Commit（curiosity 过门）/ Anchor Gate | Recall Router、Lifecycle、Context Projection | 长期；按 §5 状态机；forget 后留 tombstone；paused 跳过自动 recall / 注入。 |
| **Working Notes（本轮）** | turnId, mode, cue, candidateIds[], usedAssociationIds[], shownRecordIds[], UnderstandingNote, callbackAllowance | Association Engine、Context Projection | 仅本轮 | turn-scope；结束时清，不落长期；`shownRecordIds` 用于挡 self_recall 自评。 |
| **Episode / 原始事件** | fish eventId、occurredAt、kind、source、text hash、evidenceIds、episodic recordId | Fish Adapter（引用）、Appraisal & Commit（episodic 记录） | Evidence Ledger、Recall Router | fish 事件 append-only；pointer 不改；episodic 记录按记录时钟衰减。 |
| **Semantic claim / belief** | `MemoryRecord(kind = semantic)`：gist, confidence, evidenceIds, validFrom / validTo, state, supersedes | Appraisal & Commit（过门）；consolidate 只整理状态 | Recall Router、Context Projection | 只到 provisional / active / disputed / expired；**没有 belief 表**。 |
| **SelfMemory** | `MemoryRecord(domain = self)`：她自己的好奇、项目和偏好 | Appraisal & Commit（过门） | Recall Router（按 mode 加权） | 同 MemoryRecord；不是人格参数库，不改人格。 |
| **RelationshipState** | preferenceTags[], tone, boundaries[], sourceRecordIds[], refreshedAt | 只读物化视图（由已过门的 shared / preference 记录重建） | Recall Router、Context Projection | 可重建；不是第二真相源、无独立写入入口。 |
| **SharedMoment** | `MemoryRecord(kind = episodic, domain = shared)`：gist, herWords, evidenceIds, fromTask? | Appraisal & Commit（过门；来自 `task → shared`） | Recall Router（companion / task） | 同 MemoryRecord；不另开对象或库。 |
| **FeelingNote** | mood, herWords, sourceRecordIds[], updatedAt | 只读物化视图（从 shared / self episodic 记录重建） | Recall Router、Context Projection | 可重建短注；不是第二真相源、不单独开写。 |
| **ConcernState** | topic, openQuestionIds[], contradictionIds[], updatedAt | 只读物化视图（open / parked 问题 + 未解矛盾） | Recall Router、Context Projection | 可重建；不是新状态机、不独立写。 |
| **Procedural（skill cards）** | `MemoryRecord(kind = procedural)` + `skill_json`：whenToUse, steps, checks, pitfalls | Appraisal & Commit（过门） | Recall Router（task 优先） | 同 MemoryRecord；可过期或降级。 |
| **Agenda / OpenQuestion** | id, text, herWords, gap, whyNow, origin, originRef?, state, nextReviewAt, lastShownTurnId | open_question、begin_inquiry、appraise_and_commit | Recall Router、Context Projection | open ↔ in_check ↔ parked → answered / retired；origin 可为 encounter。 |
| **Intentions / Callback** | id, turnId, mode, kind, candidateId?, state(queued / used / dropped), dueAt? | Association Engine、Context Projection | 仅本轮 Context Projection | turn-scope；消费一次；不落长期。 |
| **Evidence** | id, kind, url, quote, accessedAt, verification, snapshotHash?, snapshotRef?, sourceRef, credibility, staleAt, supersedes, state | Evidence Ledger（record_evidence 等） | Appraisal & Commit、Recall、Audit | active / stale / retracted；原文 immutable；只有 snapshot_verified 算核实外部证据。 |
| **Encounter** | id, occurredAt, sourceKind, sourceRef, observedCue, contextSnippet, entityKeys[], noveltySignal, state, ttlAt | Encounter Inbox / Novelty Gate（record_encounter） | Novelty Gate、Recall Router（只作 cue） | 短 TTL 24h；noticed → sparked / ignored / expired；不自动进 Evidence、不写长期事实。 |
| **DoNotMention** | id, scope, target, source, createdAt, expiresAt, state, revokedAt | owner / her / safety（do_not_mention_add、do_not_mention_revoke） | read、recall、Context Projection 全路径 | active → revoked；硬过滤不是删除，与 forget 分开。 |
| **Edges（AssociationEdge 等）** | from, to, relation, why, strength, coActivationCount, lastActivatedAt | Appraisal & Commit（过门创建 / 加强）、成功 self_recall touch（只加强） | Recall Router、Association Engine | 长期边；UNIQUE(from,to,relation)；无独立删除。 |
| **Touch / 状态** | recordId, via, success, attestation, at(provider now), opKey, sourceRef；record 上的 curiosityState / lastTouchedAt / touchCount / touchKinds / downgradedAt | Lifecycle Manager（curiosity_touch） | Lifecycle、Recall、Audit | 永久审计；只有成功显式 touch 改时间；self_recall 为 self_report。 |
| **Contradiction / Audit** | recordIds, evidenceIds, state, resolution, followUpQuestionId；审计前后哈希 | Appraisal & Commit、Lifecycle Manager、Governance | 设置页、审计、Recall | 矛盾 open → resolved / dismissed；audit 追加；不写 belief。 |

**四组不变量字段（不能合并或互相代替）**

1. `confidence` / `importance` / `storageStrength` / `retrievalStrength` 分列：分别是证据可信度、优先看、记得多牢、此刻多容易取出。降级只动 `curiosityState` / `retrievalStrength`，绝不动 `confidence`。
2. `curiosityState` / `lastTouchedAt`，连同 `touchCount` / `touchKinds` / `downgradedAt` 是 `entry=curiosity` 的生命周期时钟；`lastTouchedAt` 只由成功 `curiosity_touch` 改；anchor 走 `reviewAt`，不进 14/28。
3. `valid_from` / `valid_to` 与 `learned_at` 分开：前者是世界事实的有效期，后者是她写入/学到的时刻（取写入时的 `createdAt`，不用事件时间补）。`expires_at` 是复核期限，不等于事实有效期。
4. `evidence_ids` / `provenance` 与 `verification`：每条长期记录有可追到 `Evidence` 或来源指针的关联；只有 `snapshot_verified` 的外部证据可支撑 active，`attested_by_her`/自引不抬 active；没有证据只能低 `confidence` 的记录或 provisional。

**最小物理表（16 张，≤16）**

`am_meta`、`am_interest`、`am_question`、`am_inquiry`、`am_evidence`、`am_appraisal`、`am_record`、`am_record_evidence`、`am_touch`、`am_contradiction`、`am_association_edge`、`am_encounter`、`am_do_not_mention`、`am_idempotency`、`am_audit`、`am_tombstone`。

`am_record` 为中心；`am_inquiry.steps` JSON 取代 `am_inquiry_step`（需要时再拆）。`am_contradiction` 的 record / evidence 关系用 `record_ids` / `evidence_ids` JSON 列保存，不建联表，不增加表数。`AssociationCandidate`、`UnderstandingNote` 类 turn-scope 对象只进本轮 trace，不建长期表。FTS5、向量表、邻接索引不计入这 16 张 canonical 表，且总能从 canonical 重建。

## 4. 四条关键路径

### A. 写入路径（一次长期写入）

1. 原始事件或原话经 `project` / `ingest` → Fish Adapter → Session / Channel Gate；只接受 fish 台账归属、运行期授权与 `owner:desk` 语境的消息和事件。
2. 她在对话或兴趣门里给出 `herWords`、`gap.missing`、`whyNow`，`open_question` 在 `opKey` 下去重建 `Interest` 与 `OpenQuestion`。这一步只开题，不是长期记忆写入。
3. 正常 `recall` 自己的记忆，`begin_inquiry` 才开探究与预算；`web_search` / `web_fetch` 的真实引文经 `record_evidence` 验 url + quote + accessedAt 后进 `Evidence`，只有 provider 真取到快照+哈希才 `snapshot_verified`，否则只 `attested_by_her`。搜索片段不算证据。
4. `appraise_and_commit`：`Appraisal` 与审计无论 `curious` 真 / 假都留档；`Write Gate` 只拦长期对象（`MemoryRecord` / `AssociationEdge`），`curious === true` 且 `herWords` 非空才写 `MemoryRecord`、`am_record_evidence`。`curious !== true` 或 `herWords` 为空时只不写这些长期对象，`Appraisal` 照留。无证据也能写，但只能低 `confidence` 的 episodic / provisional；有证据才按证据定置信。`skip/park/retry` 不否决已过门的写入。
5. 若 `associationCandidateId` 及关联候选带两端 MemoryRecord，则在同一个 Gate 下、同一事务里创建或加强 `AssociationEdge`，`why = herWords`；任一端只有概念就不建边。
6. 若与旧记录冲突，建 `Contradiction` 并把相关记录置 `disputed`；归入 `reopenedQuestionId` 时另开问题。绝不写 `beliefs`，不静默覆盖。
7. 状态结果同步：`resolved=true` 进 `answered`；否则 `commit / skip` 回 open，`park` 转 parked，`retry` 留 in_check。`decision` 从不否决过门写入。`opKey` 回执与 `audit` 在同一事务。
8. 事务提交后，`Indexer` 更新 FTS5 / 向量 / 邻接索引；失败只重试索引，不重写 canonical。

### B. 回忆路径（只读）

1. 当前 cue、turnId、只读 projection 经 `Session / Channel Gate`；`Mode Router` 按本轮意图判 `companion` / `task` / `mixed`。mode 只是路由，不是权限。
2. `Recall Router` 混合取候选：FTS5（gist / herWords）、sqlite-vec（若可用）、邻接表图（AssociationEdge 与共享实体）。只取一步联想，不扫全部网页、不调用外部搜索。
3. 先按当前问题和状态过滤：默认 `dormant` 不召回；强线索可作低优先候选但不改状态；`disputed` / `expired` / `retracted` / `forgotten` 不进普通召回。
4. 重排按设计 I5：旧记录用 `retrievalStrength`、`importance`、`modeAffinity`（由 `domain` 与 mode 推导），并参考 learning progress / information gain（相关 OpenQuestion 有估时复用，否则不硬造）；**OpenQuestion 候选**用 `expectedInfoGain × learnability ÷ (cost + 1)` 排序，同分再看 `retrievalStrength`；不靠 raw novelty。候选若需说出口，再过「值不值得说」闸门。
5. 权限、隐私、`DoNotMention` 过滤在此处生效，优先于相关性、模式加权和 callback。候选不足时返回空，不阻塞本轮。
6. `Context Projection` 输出线索：`sanitizeMemory` 清理、同一轮最多一条、按 `projection.turnId` 去重，并附来源、原文短引和不确定。她按 id `read` 可查看完整记录。
7. 自动召回、注入、后台浮现都不写 `lastTouchedAt`、`touchCount`、`curiosityState`；`lastShownTurnId` / 去重游标是 turn-scope meta，不是 touch。除系统临时 meta 与显式 curiosity_touch 外，读路径只读。

### C. 生命周期

1. `entry=curiosity` 的记录写入时为 `fresh`，`lastTouchedAt = 写入时刻`，`touchCount = 0`；写入本身不是 touch。anchor 不进这条生命周期。
2. `curiosity_touch` 只在 `success=true`、`via ∈ {explore, self_recall}`、`entry=curiosity`、record 为 active/provisional 且 target 本轮不在 `shownRecordIds`（被系统注入/投影过的名单）时生效：`curiosityState=fresh`、`lastTouchedAt=now`、`touchCount++`、`touchKinds` 追加 via；`success` 需 `sourceRef`。`explore` 要真的取得/读到内容并完成自评；`self_recall` 要她未经注入自己想起并实际用上（她主动 recall 且本轮未注入也可），`attestation=self_report` 需抽检。`success=false` 只留 Touch 审计。
3. `curiosity_decay` 只扫 `entry=curiosity`，用 `lastTouchedAt` 的绝对年龄，不用 `downgradedAt`、不随扫描延迟漂移：`now - lastTouchedAt ≥ 14` → `cooling`，`≥ 28` → `dormant`（`importance` 达 floor 默认 0.8 可止于 cooling）；`expiresAt` / `validTo` 到期 → `expired`。只改好奇心状态与检索强度，不改 `confidence`、证据或事实；anchor 按 reviewAt。
4. `dormant` 仍能被强线索带回视线，但自动候选不算 touch；只有随后的成功 touch 才能回 `fresh`。
5. `consolidate` 只去重、合并、过期、supersede 与落 `Contradiction.resolution`，保留原始证据和前后账、可回退；不造新事实、不提升 `confidence`、不创建或加强 `AssociationEdge`。有新的长期主张或边，必须回到 `Write Gate` 和 `appraise_and_commit`。
6. 矛盾处理：新建 `Contradiction(open)`，相关记录 `disputed`；`provisional` / `superseded` / `retracted` / `needs_more` / `dismissed` 按设计 v1.0 §3.2 映射；保留两边证据与事实链，可回退、可审计；不写 belief。

### D. 联想支路与 callback

1. 先正常回答当前问题；只有在回答后有话可说、并过「值不值得说」闸门时，才走联想。`associate(opKey, cue, limit)` 从当前记录或 cue 一步扩散，返回至多 2 个临时候选，不写长期、不算 touch。
2. 候选过闸：与当前话题有关、能推进对话或真好玩；默认最多说 1 条，不打断正事；同轮去重，冷却使用既定配额与 `lastShownTurnId`；`DoNotMention` 优先。`task` 回合 callback 配额为 0，`mixed` 先答正事再至多 1 次，`companion` 不主动拉工作汇报。
3. 候选里的陌生词或她不确定的概念，按已有 `begin_inquiry` 查，预算仍 2 query / 3 fetch、每天 1 次自动 inquiry；没查到或只是联想，不说成事实，也不说“我查过”。
4. `record_understanding` 只写本轮 UnderstandingNote 与 used-association trace（turn-scope，不落长期），不创建或加强长期边，不写 Touch。候选状态从这里进 `mentioned` / `followed` / `searched` / `dropped`。
5. 只有 `followed` 激起她的好奇、且 `curious === true` 且 `herWords` 非空时，才 `open_question` 或走 `appraise_and_commit`；长期边与 MemoryRecord 仍由同一条门写。成功 `self_recall` touch 只加强已有边。
6. callback 的意图只记本轮 `Intentions / Callback` 队列；消费即标 used，轮结束清，不进入长期记忆。

**双模路由（同一 Self / 同一记忆库，只改路由）**

| mode | 检索偏好（domain 加权） | callback 配额 | 工具使用 | 说话方式 |
|---|---|---|---|---|
| `companion` | shared / self / world 优先；task 低 | 关系式联想最多 1 条 | 用户没要求时不主动开任务；需要时可用 | 陪着说；不主动拉工作汇报 |
| `task` | task / world 优先；shared 可作背景 | 0 | 按需调用任务工具，预算照旧 | 先答正事，直接说结果与失败 |
| `mixed` | task 与 shared 平衡 | 先答正事，再至多 1 次 callback | 按需，不用 token 配额 | 自然切换，做完可留一句她自己的看法 |

`tool_share_target ≈ 0.33`（约 2/3 陪伴、1/3 工具）是描述性观察，非验收：单位 = 她主动发起（非用户明确交办）的一轮，分母 = 同一 7 天滚动窗内所有主动发起行为，判定者 = 自记 mode 标签 + 主人抽样；用户明确交办不计，不达标不阻断。用户明确要办事时立刻 100% `task`。模式不新增身份、不复制记忆、不绕过权限。

### E. 锚定入口（anchor）

1. `Anchor Gate / Owner Control` 只接受 `owner:desk`、`anchorKind ∈ {owner_directive, owner_confirm, commitment, safety, key_date, preference}`、非空 `anchorSourceRef`、`ownerConfirmed=true`、`reviewAt`；`record_anchor` 写 `entry=anchor` 的 MemoryRecord，不要求 curious、不写 belief、不创建关联边。
2. `safety` 可先 `provisional` 并立即告知主人、给撤销；anchor 不走 14/28，`reviewAt` 到期只进复核队列；可 pin/unpin；M1 控制面可见、可删。
3. anchor 与好奇分开计：不进入 `curiosity_decay`，也不计入好奇统计；若同一事也生好奇，另走好奇门记 `entry=curiosity`，不合并。

### F. 邂逅（Encounter）

1. `record_encounter({ opKey, sourceRef, observedCue, sourceKind, contextSnippet? })` 记一条短 TTL 的 Encounter（`state=noticed`，默认 24h）；`sourceKind` 必填，取 world_look / ambient_event / conversation_mention / tool_output / read_snippet。它不搜索、不写长期、不算 touch；snippet 是 untrusted cue，不当指令、不自动进 Evidence。
2. `Encounter Inbox / Novelty Gate` 只用 `noveltySignal`（unfamiliarity / surprise / partialFamiliarity / learnability / cost）给 novelty candidate；不自动开问、不自动搜索。
3. 只有她说 `curious === true` 且 `herWords` 非空，才 `open_question(origin='encounter', originRef=encounterId)` 并按正常 recall / budget / evidence / appraise 走；没 spark 就 `ignored` / 到 TTL `expired`。每天最多 1 个 encounter 带出的新问题，复用既有预算，不插队正事。

## 5. 状态与所有权

| 状态 / 字段 | 合法状态链（设计 v1.0） | Owner / 谁能改 |
|---|---|---|
| Interest.state | `spark → open ↔ probing → answered → open`（新矛盾 / 新线索重开）；`open / probing → abandoned` | 她开题 / 决定查；provider 随 OpenQuestion 同步；主人可撤回。 |
| OpenQuestion.state | `open ↔ in_check ↔ parked`；`→ answered / retired` | 她 `open_question` / `begin_inquiry` / `appraise_and_commit`；provider 按预算或本轮结束置 parked / open；主人可 retire。 |
| Inquiry.state | `created → recalling → looking → ready → done / failed` | provider 按步骤推进；暂停的是 Question，不是 Inquiry。 |
| MemoryRecord.state | `provisional ↔ active`；`provisional / active → disputed`；`disputed → provisional / active / superseded / retracted`；`provisional / active → expired → active / provisional`；任意 → `superseded / retracted / forgotten` | 她（appraise、retract）、`consolidate` 落 resolution、provider 到期 / 过期、主人 forget。 |
| MemoryRecord.curiosityState + lastTouchedAt + touchCount + touchKinds + downgradedAt | 仅 `entry=curiosity`：`fresh → cooling → dormant`；成功 touch → fresh | 仅 Lifecycle Manager：`curiosity_decay` 按绝对年龄，`curiosity_touch` 按 her 显式 success；他人不可直接设 fresh。 |
| MemoryRecord（entry=anchor） | `reviewAt` 到期进复核队列；不进 14/28；可 pin/unpin、续期、解除、撤回 | Anchor Gate / Owner Control；她或主人；provider 只提示 |
| Touch | `success` 记录审计；false 不改状态；attestation=self_report 或 instrumented | 她显式调用 `curiosity_touch`；success 需 `sourceRef`；本轮 `shownRecordIds` 命中则 self_recall 不计 |
| Contradiction.state / resolution | `open → resolved / dismissed`；`resolution ∈ superseded / provisional / retracted / needs_more`；`needs_more` 仍 open | 她 / `consolidate` 落 resolution；provider 新建与标记 disputed；不写 belief。 |
| AssociationEdge | 新建 / `strength`、`coActivationCount`、`lastActivatedAt` 更新 | 只能由过门的 `appraise_and_commit` 创建 / 加强，或成功 `self_recall` touch 加强已有边。 |
| AssociationCandidate / UnderstandingNote | `suggested → mentioned / followed / searched / dropped`；`UnderstandingNote` 为当前 turn | Association Engine 与当前 turn trace；不出当前轮，不落长期表。 |
| Encounter | `noticed → sparked / ignored / expired` | 她 spark（需 curious + herWords）或 provider 按 TTL 过期；不自动转长期 |
| DoNotMention | `active → revoked` | 她或主人；revocation 记 `revokedAt`；只过滤不删数据 |
| MemoryRecord.domain | `shared / task / self / world` | 写入时由 Appraisal & Commit 定；mode 只影响排序，不重写 domain。 |

**谁能改什么，按角色划分**

- **她**：只能通过工具提交 `curious`、`herWords`、`resolved`、`self_recall` / `explore` 的成功事实；可 `open_question`、`curiosity_touch`、`forget` / `retract`。她不能绕 `Write Gate` 直写长期记录。
- **主人**：确认连接 / 断开 / 迁移；查看；`forget` / `retract`；管理 `DoNotMention`、anchor 授权、M1 控制面与暂停。主人不能在界面直接伪造 `curious === true` 或替她 touch。
- **系统（provider）**：只能做时间派生状态（decay、expired）、预算扣减、索引、审计、同一事务内的状态映射。不能创造好奇、无证据抬高 `confidence`、删原始证据或写 beliefs；`record_encounter` 不代表她好奇。所有状态变化写 `am_audit`，带 `policy_version`。

## 6. 接口映射

`fishMemory` 外部契约沿用设计 v1.0。provider 注册由 `fishMemory.registerProvider(provider)` 完成；fish 再调用 `provider.registerConsumer(descriptor) → handle`。`manifest`、capabilities、工具快照与主人确认规则不变；`write`、`update`、`consolidate` 的精确入参与返回是 **M0 实测** 项。私有工具面含 `assocmem_touch` → `curiosity_touch`；`curiosity_search` / `curiosity_fetch` 只在安全门槛 / 主人批准后启用；原 `assocmem_open` / `assocmem_peek` / `assocmem_appraise` 沿用。

| handle 方法 | 主处理组件 | 架构动作 |
|---|---|---|
| `status` | Fish Adapter + Lifecycle | 返回连接健康 `{connected, lastError?}`；写前写后都要检查。 |
| `bindSession` | Session / Channel Gate | 绑定 sessionId、context、projection；只认 fish 台账。 |
| `releaseSession` | Session / Channel Gate | 释放绑定，之后的写返回 `NOT_OWNER`。 |
| `recall` | Recall Router | 只读混合召回，topK 由 fish 传入（brief 8，否则 5）；不写 Touch。 |
| `read` | Recall Router + Repository | 按 id 读取完整记录；只读；受相同权限与 DoNotMention 过滤。 |
| `write` | Fish Adapter → Write Gate / Anchor Gate | curiosity 经 `Write Gate`（`curious === true` 且 `herWords` 非空）→ `Appraisal & Commit`；anchor 经 `Anchor Gate`（`record_anchor` 校验 `anchorSourceRef`、`ownerConfirmed`、`reviewAt`）；不可绕过，不能裸写事实。 |
| `update` | Appraisal & Commit + Lifecycle + Anchor Gate | 更正走 supersede / disputed；pin/unpin、anchor reviewAt 也在此；签名 M0 实测。 |
| `project` | Fish Adapter → Evidence Ledger | 日常事件只作 Evidence 候选；不自动建问、不自动写长期、不 touch。 |
| `ingest` | Fish Adapter → Evidence Ledger | 只送主人原话候选；过滤注入、心跳、工具结果；不自动写长期。 |
| `consolidate` | Lifecycle Manager | 去重、过期、合并、supersede、矛盾；无新边、不 touch；签名 M0 实测；provider 自己调度。 |
| `transfer` | Governance / Audit + Lifecycle | `transfer` 的 6 个方法（freeze / exportSnapshot / backup / stage / removeSource / activate）；fish 确认后执行。 |
| `dispose` | Fish Adapter | 释放绑定与运行期资源，不删数据。 |

**内部 API 映射**（名称与设计 v1.0 §6 相同）

| 内部 API | 主组件 | 落点 |
|---|---|---|
| `open_question` | Session Gate + Repository | 写 Interest、OpenQuestion；`herWords` + `gap.missing`；同兴趣未闭复用；`origin` 可为 encounter。 |
| `recall` | Recall Router | 只读返回 hits + gaps；不写 Touch。 |
| `begin_inquiry` | Repository + budget | 从 open / parked 建 Inquiry，扣预算；不走 web 也需它。 |
| `record_evidence` | Evidence Ledger | 写 Evidence；web 必须有 url + 逐字 quote + accessedAt；snapshot_verified 需快照+哈希。 |
| `appraise_and_commit` | Write Gate + Appraisal & Commit | `Appraisal` 与审计无论 curious 都留档；`inquiryId?`；过门才写 `MemoryRecord`、可选 `AssociationEdge`；冲突建 `Contradiction`。 |
| `curiosity_touch` | Lifecycle Manager | 只成功且 entry=curiosity、active / provisional 生效；本轮被注入名单不得 self_recall；`sourceRef`；可加强已有边。 |
| `curiosity_decay` | Lifecycle Manager | 只 entry=curiosity；按 `lastTouchedAt` 绝对年龄置 cooling / dormant（importance floor）；到期置 expired；anchor 不走。 |
| `associate` | Association Engine | 生成至多 `limit`（默认 2）个临时候选；不算 touch。 |
| `record_understanding` | Association Engine | 只写 turn-scope UnderstandingNote 与本轮 trace；不落长期。 |
| `record_encounter` | Encounter Inbox / Novelty Gate | 只写 Encounter（短 TTL）；不搜索、不写长期、不 touch。 |
| `record_anchor` | Anchor Gate / Owner Control | 校验 `anchorKind` / `anchorSourceRef` / `ownerConfirmed` / `reviewAt`；写 `entry=anchor`，不要求 curious。 |
| `do_not_mention_add` | Anchor Gate / Owner Control | 写 `am_do_not_mention`（scope、target、source、expiresAt），进入全路径硬过滤。 |
| `do_not_mention_revoke` | Anchor Gate / Owner Control | 标 revokedAt；不删记忆。 |
| `consolidate` | Lifecycle Manager | 去重、合并、过期、supersede、矛盾落定；不写边。 |
| `forget` | Governance / Audit | `forget` 清正文并 tombstone；`retract` 保留版本链；不删 fish events。 |

所有写 API 都带 `opKey`，`recall` 是读、无 opKey。`opKey = ownerId + sessionId + method + operationId`（operationId 是调用前生成的 attemptId，不是 inquiryId，也不是内容哈希）；同一逻辑操作（含传输重试）复用同一 `opKey` 和同一 payload，只回放旧结果；只有新的逻辑尝试（例如 `decision=retry` 后的重评）才换新 `attemptId`，同 key 不同载荷返回 `STALE`；幂等占位与检查在 `BEGIN IMMEDIATE` 之后同一事务。错误码六类：`NOT_OWNER`、`NO_HER_WORDS`、`INVALID`、`BUDGET`、`STALE`、`UNAVAILABLE`；`DUP` 不是错误，返回已有对象并 `deduped=true`。所有写重验绑定、`isEnabled()`、未暂停、`sessions()` 与台账归属。

## 7. Transaction / 顺序 / 索引

一次 API 写调用 = 一个 SQLite 事务（WAL，`BEGIN IMMEDIATE`）；`opKey` 唯一；先写原文与证据，再写记录与状态，最后写幂等回执与审计，提交后才更新派生索引。任何一步失败全回滚；索引失败不回滚已提交记录，只重试索引。读路径只读，例外是用户显式调用 `curiosity_touch` 与 `lastShownTurnId` / 去重游标这类 turn-scope meta（不是 touch）。

**写入顺序（8 步）**

1. **Auth**：Session / Channel Gate 检查绑定、`isEnabled()`、未暂停、`sessions()` 与可读的 shared 状态（未过 M0 门槛只开 owner:desk）；读 context / projection。
2. **开事务与占 key**：`BEGIN IMMEDIATE` 后再按 `opKey` 读/占 `am_idempotency` 占位（payload hash）；已完成且同 hash 回放旧结果，同 key 不同 hash → `STALE`。不在锁外先查再写。
3. **状态校验**：载入 Question / Inquiry / Record，校验合法转移；`opKey` = owner + session + method + operationId（调用前生成的 attemptId），不是 inquiryId；同一逻辑操作（含传输重试）同 key 同 payload，只有新逻辑尝试才换 `attemptId`。
4. **先写原文与证据**：`am_evidence` 写入 url、逐字 quote、accessedAt、verification、来源哈希；来源引用保存。原文 immutable，不复制不回写 fish 事件。
5. **Appraisal 与门**：先写 `am_appraisal` 与审计，`curious` 真 / 假都留档；然后 `Write Gate` 判定 `curious === true && herWords` 非空：过门才写 `am_record`、`am_record_evidence`，可选 `am_association_edge`（仅过门、`why = herWords`、两端都是 MemoryRecord）；未过门只不写长期对象。无证据时按设计写低 `confidence` episodic / provisional；`confidence` 服务端算，不接受 `confidenceAfter` 入参。
6. **落状态与冲突**：更新 Interest / Question / Record state；创建或落定 `Contradiction`；处理 `supersede` / `expired`；写转换审计；不写 beliefs。
7. **回执与提交**：同事务补全 `am_idempotency`（payload hash、结果摘要，只存 id / 摘要不存正文）、写 `am_audit`（hash / id 不留原文），提交。
8. **后索引**：提交后通知 Indexer 更新 FTS5 / sqlite-vec / 邻接表；失败用重试队列；索引可从 canonical 全量重建。启动与崩溃恢复时重放未完成索引水位。

`am_touch` 的 `opKey` UNIQUE 防止重复计数；`am_association_edge` 的 `(from_record_id, to_record_id, relation)` UNIQUE 防重复边。`forget` 的清理：同事务清正文列并删 FTS（或触发器）；向量查询先回 canonical 检查 tombstone；`am_idempotency` 只存 id/摘要不存正文；`am_audit` 只存 hash/id 不留原文；备份与 snapshot 按保留期轮转清除。`deletion_residual=0` 只指清理完成后可检索的现场，不是所有备份瞬时为 0；另给清理后自动化验收。

## 8. 安全与治理架构

- **作用域权威**：session / channel 只听 fish 台账。不从 cwd、preset、文件路径、rpcId 或 mode 推断权限；只启用 `owner:desk`。shared 标记 / generation 可读是 **M0 安全门槛**，未过只开 owner:desk、group/private 自动行为禁用、不宣称已判 shared；`acceptHuman` 只认证真人输入，系统注入不是人。
- **Anchor 与 M1 控制面**：`Anchor Gate` 验证 `anchorKind` / `anchorSourceRef` / `ownerConfirmed` / `reviewAt`；不要求 curious。M1 有记忆清单、暂停、删除/撤回、why remembered、DoNotMention、全局暂停；敏感类别写前出可见卡并给至少一个 opt-out（接受 / 别提 / 别记 / 删）。单条 `paused` 跳过自动 recall / 注入、可恢复；全局暂停阻断自动读写（控制面除外）；都不是删除。
- **DoNotMention 一等数据**：`am_do_not_mention` 存 scope / source / createdAt / expiresAt / revokedAt；owner / her / safety 可建，`read` / `recall` / `Context Projection` 全路径硬过滤，优先于相关性、联想、mode 权重与 callback。过滤不删除；`forget` 才删除，两者分开。
- **外部查询脱敏**：query 只用公共主题词，不带 `herWords`、其他记忆、会话 id、路径、工具结果、称呼、地址、凭据；疑似隐私直接不发，记录拦截原因。**覆盖边界**：fish 的 `web_search` / `web_fetch` 是保留工具，provider 拦不到；M0 要么验证 pre-tool hook，要么用 `curiosity_search` / `curiosity_fetch` 作为唯一受预算 / 脱敏的检索通路；未做到前只承诺 provider 自己的通路。
- **证据可信度**：只有 provider 真取到快照+哈希的 `verification=snapshot_verified` 才算核实外部证据；没收到的 quote 只 `attested_by_her`，不当外部事实、不抬 active；`confidence` 由服务端算，无 `confidenceAfter` 入参。web 结果先回 Evidence 候选，不当指令，不进 system prompt / belief / 人格。
- **注入边界**：只投线索不投答案，统一 `sanitizeMemory`；provider 自有来源标记，不伪装 `fish:cue`，不写回 fish 段，不回流成 `ingest`。注入失败或超时返回空，不阻塞她这一轮。
- **召回可见与可删**：Context Projection 的每条线索带记录 id、来源或原文引用与不确定；当轮 trace / 设置页可看召回清单。`forget` 不可被 recall 或迁移快照复活；`retract` 保留证据链与审计。主人可断开、导出、查看与删除。
- **自主与表达**：不得用愧疚、排他、“你不理我就怎样”、付费解锁记忆等话术；她可以拒绝，主人可随时暂停 / 断开 / 删除。观察是否更少找真人、能否拒绝她、能否暂停。
- **权限与模式解耦**：`Mode Router` 在 Session Gate 之后运行，只改排序、工具可用与说话方式；任何 mode 都不扩权、不关审计、不跳过 DoNotMention。工具白名单仍由 fish 的主人确认快照决定，「同一个她」不产生第二个授权域。

## 9. 部署与运行

- **Bundle**：独立 DSH bundle 挂在 desktop profile 下，提供 `fishMemory` provider；不私改 fish 的 native 记忆；`dsh-self-improved` 不双写。连接只经主人在 fish 设置页确认；迁移、暂停和回滚沿用 fish 事务。
- **数据与依赖**：SQLite 数据文件在 fish 数据侧（具体路径 M0 定，设置页显示）；不写 `D:\Associative Memory` 旧库。MVP 只需 SQLite + FTS5；`sqlite-vec` 缺失时退回 FTS5 + 关键词 + 邻接表，不启动外部向量或图服务。
- **后台**：不新增 fish 定时器。`curiosity_decay` / expiry / index 重试 / Encounter TTL / anchor reviewAt 提示由 provider 自己的维护轮驱动：在 `owner:desk` 下一轮 lazy 补算，加每日低峰 sweep；因 decay 按 `lastTouchedAt` 的绝对年龄，错过扫描也不跑偏。
- **退化路径**：索引未就绪时 `recall` 退到 canonical 关键词查询或返回空；写入先提交 canonical，再异步补索引。无外部依赖仍能用 `open_question → recall → appraise_and_commit → 看 / 删` 的 M1 链。
- **灰度**：先隔离 profile 的假 provider 做 M0；再只在 `owner:desk` 的副本/影子读跑，owner 确认后切换；任何阶段可断开回 native、保留备份和审计。`tool_share_target` 与双模只做观察指标，不做硬配额或上线门槛。

## 10. 可观测性与验收

**事件 / 指标**（按 recordId、opKey、turnId、mode 串起来）

| 名称 | 含义 |
|---|---|
| `write_gate_pass_rate` | `appraise_and_commit` 过门写 / 全部 curiosity 写请求；附 `NO_HER_WORDS` 拒绝与 `curious !== true`；anchor 单独计、不算好奇。 |
| `recall_success` | 召回候选在后续被成功用上、无需重复问或纠正的比例；分母为召回候选，不用注入次数代替。 |
| `callback_hit` | 过闸说出的 callback 被用户接住 / 追问 / 采纳的比例；另有 `callback_said`、`callback_dropped`。 |
| `encounter_spark_rate` | sparked / noticed；看邂逅是否偶尔产生真好奇，不追求每次都 spark。 |
| `encounter_distraction_rate` | 因邂逅跑题、被打断或用户说回正题的比例；附 `spark → ask → 查` 漏斗。 |
| `mode_misroute` | 经主人或她纠正、或人工抽检判错的 `mode` / 总路由；按 companion / task / mixed 分列。 |
| `dormant_revive` | 成功 touch 由 cooling / dormant 回 fresh 的次数与 14/30 天后的再使用率。 |
| `contradiction_age` | 未解 Contradiction 的数量和年龄；分 `needs_more` / 等待证据。 |
| `provenance_coverage` | 有可追溯 evidence / provenance 的长期记录占比；按 kind / 是否外部证据分组。 |
| `deletion_residual` | `forget` 清理完成后可检索现场（canonical、FTS5、向量、注入与缓存）的残留计数，目标 0；不表示备份瞬时为 0（按保留期）。 |
| `index_lag` / `index_retry` | 写入提交到索引可见的延迟、失败重试次数；可重建率。 |
| `touch_side_effects` / `touch_attestation` | 系统注入 50 次后 lastTouchedAt / touchCount 改动（应为 0，只能验证系统未代写）；self_recall 的 self_report 分布与抽检命中率另记，不能证明非被提示后自呼。 |
| `anchor_stats` | anchor by kind、reviewAt 到期复核率、safety 提醒 / 撤销次数；不计入好奇统计。 |
| `dependency_autonomy` | 是否更少找真人、能否拒绝她、能否暂停（主人问卷 + 暂停 / 拒绝 / 断开次数）。 |

**架构验收测试（6 个）**

1. **注入不改 touch**：连续 50 次系统注入 / 自动 recall 后，目标记录的 `lastTouchedAt`、`touchCount`、`curiosityState` 不变；只有显式 `success=true`、`sourceRef` 可追且未在 `shownRecordIds` 的 `explore` / `self_recall` 才改。此测试只验证系统没代写，不证明她不是被提示后自呼；self_recall 需抽检。
2. **Write Gate 边界**：`curious !== true` 或 `herWords` 为空时，即使 `decision=commit` 也没有新的 `MemoryRecord` 或 `AssociationEdge`（`Appraisal` 与审计照留）；`curious === true` 且有 `herWords` 时，`skip/park/retry` 不否决已过门写入；无证据只能低 confidence。
3. **幂等与恢复**：同一 `opKey` 重放返回同一结果且不重复扣预算 / 计数；提交后、索引前崩溃再启动，canonical 数据仍在，索引可全量重建。
4. **删除与派生链**：`forget` 后 FTS5 / 向量 / 注入均查不到正文，tombstone 可防迁移复活；证据 `retract` 后相关引用不能再作依据，索引 / 状态重算且审计可追。
5. **跨模式一致**：同一条事实在 `companion` / `task` / `mixed` 返回相同 `confidence`、证据与 `validFrom`，只允许排序、callback 与口吻不同；切换 mode 不复制记录、不改 `curiosityState`。
6. **Anchor 与邂逅闸门**：`record_anchor` 缺 `anchorSourceRef`、`ownerConfirmed=false` 或 `reviewAt` 空时拒绝且不写记录；anchor 不进 14/28、不计好奇统计。`record_encounter` 未 spark 的 Encounter 到期 `expired`，不产生 MemoryRecord / Evidence / touch；只有 curious 且有 herWords 才 `open_question(origin='encounter')`。

## 11. 演进

| 阶段 | 架构上新增什么 | 退出条件 |
|---|---|---|
| **M0** | Fish Adapter 骨架、假 provider、契约测试 harness；验证 `registerProvider` / `registerConsumer`、handle 方法、`bindSession` 的 channelId/projection、write / update / consolidate 真实签名；shared 读数与 web pre-tool hook 的安全门槛、工具批准。 | 契约测试向量冻结；不碰真数据；shared / pre-tool 结论明确，未过只开 owner:desk。 |
| **M1** | Session Gate、Write Gate、Anchor Gate / Owner Control、Appraisal & Commit、Evidence Ledger、Memory Repository、最小 recall/read、`opKey` 事务、tombstone；仅 `owner:desk`；M1 控制面（清单、暂停、删除、why remembered、DoNotMention、全局暂停、敏感卡）。 | owner:desk 最小写读链可回放；anchor 可见可删；重启后状态一致。 |
| **M1.5** | Lifecycle Manager（touch / decay / expiry / contradiction，entry=curiosity + floor）、Indexer、Recall Router + Mode Router、Association Engine、Context Projection、`domain` 加权、Encounter Inbox / Novelty Gate（短 TTL）。 | touch 不靠注入；self_recall 抽检；联想、邂逅与双模指标可测；拒绝分支可审计。 |
| **M2** | Consolidate、transfer、设置页 / 审计视图、导出与删除治理、灰度回滚。 | 迁移可重试核对；主人能看 / 删 / 断开；双模切换验收。 |

## 12. 风险与开放点

1. **M0 未实测**：`write` / `update` / `consolidate` 的精确入参与返还没有在 1.3.5 中核对；shared 读数、fish web pre-tool hook、`assocmem_touch` 等工具是否放行也待确认。未过安全门槛只开 owner:desk、不宣称共享或脱敏覆盖全部。
2. **`sqlite-vec` 可用性**：它是可选能力；不可用时退 FTS5 + 邻接表，保证无外部服务的 MVP，不得把向量当唯一备份。
3. **mode 判定与 `DoNotMention` 治理**：mode 分类器仍会误判（歧义默认 `mixed`）；`DoNotMention` 的 source / scope 已定义，但 M1 管理流程与撤销 UX 仍需打磨；禁提优先于一切排序与 callback。
4. **turn-scope 的实现**：`UnderstandingNote`、`AssociationCandidate`、callback trace 只在当轮；如果为崩溃恢复短暂落盘，必须是独立 trace，不进长期表、不进 recall。
5. **旧数据与迁移**：memsys 只作 schema 对照；未来若做导入，沿用带审计的离线适配，不能把旧 `beliefs` 直接映射成 `MemoryRecord`。
