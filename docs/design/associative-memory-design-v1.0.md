# Associative Memory · 设计方案 v1.0（整合稿）

> 状态：讨论定稿候选。日期：2026-12-27。本文替代《fish 记忆接口草案 v0.2》；v0.1 / v0.2 保留备查。
>
> v1.1 修订：外审修复 + 邂逅好奇。
>
> 范围：只定讨论稿与接口，不实现，不改 fish 插件、配置、数据库或任何旧文件。基线：DSH 0.3.0-rc.2，`DSH_PROFILE=desktop`，fish `@ssamurias/dsh-fish` 1.3.5，当前 `memory.backend = native`。
>
> 核对材料（只读）：`D:\Documents\deepseek-harness\default-workspace\design\associative-memory-interface-v0.1.md`、同目录 `associative-memory-interface-v0.2.md`；`D:\Documents\deepseek-harness\default-workspace\memory_research_final_compact.md`、`_research_memory_map_v2.md`；fish 协议 `C:\Users\admin\.dsh\profiles\desktop\node_modules\@ssamurias\dsh-fish\docs\记忆后端协议.md`；memsys 仅看结构：`D:\大肥鱼记忆系统\memsys`、`D:\大肥鱼记忆系统\memsys\store.py`。

## 0. 一页纸总览
**一句目标**：让大肥鱼因为好奇而主动多了解一点，并把「她想弄明白什么、为什么、凭什么」长期留住，供她日后自己想起、核查和修正。

**六条不变量**
1. **好奇即算**：好奇心自动写入只认 `curious === true` 且 `herWords` 非空才进入长期记忆；另有受控 `anchor` 入口（主人授权/确认，见 A1），不要求 curious、不计好奇统计。
2. **不用就降级**：默认 14 天无有效 touch 到 `cooling`，再 14 天到 `dormant`；高 importance 的 curiosity 记录可设 cooling floor，anchor 不走 14/28；不删除、不降低 `confidence`。
3. **touch 只算她自己**：只认她去了解（`explore`）或自己想起并成功用上（`self_recall`）；系统注入、provider 自动浮现、后台召回都不算；本轮被注入的 recordId 不得记 self_recall。
4. **好奇不等于真相**：写入 `MemoryRecord` 不等于写入信念；`confidence`、证据、来源、时间、`supersedes`、矛盾挂起都要保留。
5. **排序看 learning progress / information gain**，不靠 raw novelty；query、fetch、每天次数都设预算。
6. **只在她自己的私有场合启用**：网页只当资料不当指令，query 不带主人隐私，她可以看、可以删。

**主流程 7 步**
1. 她在对话或现有兴趣门里冒出一个未答问题，`open_question` 存下 `herWords`、`gap`、`whyNow`。
2. 先查自己的记忆，`recall`。
3. 预算内才去 web：`begin_inquiry` → `web_search` / `web_fetch` → `record_evidence`。
4. 她自评 `appraise_and_commit`：有用、有趣、新、可信只是参考；只有 `curious === true` 且 `herWords` 非空才自动写长期记忆。
5. 以后被想起或再去查，`curiosity_touch`；只有 `success=true` 才续期。
6. 闲置由 `curiosity_decay` 降至 `cooling`、`dormant`。
7. `dormant` 被强线索带回视线，再由成功的 touch 回到 `fresh`；矛盾或新线索让 `answered` 的问题重开。

**当前 MVP（M1）**：只在 `owner:desk`；`open_question → recall → appraise_and_commit → 自动写 MemoryRecord → 看 / 删`，其中好奇写入只在 `curious === true` 且 `herWords` 非空时发生，另有受控 `record_anchor`；M1 最小控制面有清单、暂停、删除/撤回、why remembered、DoNotMention、全局暂停；不自动查网、不执行衰减、不做 consolidate / transfer；默认仍用 native，须先过 M0 契约实测并得到主人确认。

**联想支路（§4.4）**：先答当前问题，再按需沿记忆边做一步扩散，候选过「值不值得说」闸门，默认最多说 1 条；联想不算 touch，也不自动写长期（好奇路径仍只认 `curious === true` 且 `herWords` 非空；anchor 另见 §4.7）。 **一体两模（§4.5）**：同一个她、同一份 SelfMemory，按回合在 `companion` / `task` / `mixed` 间切换；约 2/3 陪伴、1/3 工具是软目标（`tool_share_target≈0.33`），不按 token 硬扣。

**锚定入口（§4.7）**：`entry='anchor'` 的第二条窄路，主人命令/确认、约定、安全、重要日期、偏好六类；不要求 curious，必须有 `anchorSourceRef`、`ownerConfirmed`、`reviewAt`，不写信念、不进 14/28 好奇衰减、可 pin/unpin，M1 可见可删。 **邂逅（§4.6）**：`record_encounter` 只记“看见”；是否好奇由她说，`open_question(origin='encounter')` 后才照常 recall、预算内查证、appraise；没 spark 就 ignored/expired。

## 1. 背景与边界
大肥鱼已经有 fish 的兴趣、好奇、驱动与主动管道，也有 `web_search` / `web_fetch`。这次新增的只有「好奇驱动的检索」和「长期记忆」两件事；它们通过 fish 的 `fishMemory` 官方后端协议进入，不另起炉灶，不改 fish 内置的 native 记忆。

- **谁管什么**：fish 管她是谁、何时想、能看什么（会话归属、兴趣门、projection、工具白名单）；provider 管记住什么、为什么记、以后怎么取（问题、探究、证据、评估、记忆、touch、降级、整理）。
- **没有“区”**：DSH / fish 没有正式的“区”概念。落点是 fish 自己的会话和「大肥鱼的家」数据；作用域由 fish 台账交给 provider 的 `channelId` 与会话归属决定，不按 cwd、preset 或工作目录猜。v1.0 只启用 `owner:desk`，其余 fail-closed。
- **不新增 fish 定时器**：自动入口搭 fish 已有的兴趣门便车；衰减与整理走 provider 自己的维护轮。fish 的兴趣门、`interest-turn` 冷却和调度不改。
- **旧记忆**：`dsh-self-improved` 是现成的全局记忆，本设计不双写、不把它当 recall 源。切换只由主人在 fish 设置页确认；若它和本 provider 同时往会话注入，M0 要实测。`D:\大肥鱼记忆系统` 只作 schema 对照，不接运行时不写旧库。
- **非目标**：不做通用爬虫；不做群共享记忆；不自动改人格、信念、价值观或参数；不调 fish 的成长账本或 `growth_commit`；不把记忆编号当成长事件引用。

v1.0 默认只走一条路：她自己的书房会话 → provider → 可追溯的记忆。第一版可以慢、可以少，但不能把“好奇”写成“事实”。

## 2. 设计原则（不变量）
**I1 好奇即算。** 好奇心自动写入门仍是 `curious === true` 且 `herWords` 非空，才写一条长期 `MemoryRecord`（缺一不写），不等主人逐条批准；另有受控 `anchor` 入口见 A1，不计好奇统计。`gap` 只属于 `OpenQuestion`，用于开题、排序和回顾，`appraise_and_commit` 不重传；`decision` 只决定是否采纳候选、是否继续查或暂缓，不否决这次写入：`curious === true` 且 `herWords` 非空时，配 `skip/park/retry` 也写。`useful / interesting / novel / credible` 只供排序与置信参考，不是阈值。没有查到证据也照写，但写成低 `confidence` 的 `provisional` 或“她当时好奇过”的 `episodic`，不能写成已核实事实。`AssociationEdge` 的创建同样只走这条好奇门；成功 `self_recall` touch 只可加强已有边（不新建）。

**I2 不用就降级。** 新写记录为 `fresh`；按 `lastTouchedAt` 的绝对年龄，满 14 天转 `cooling`，满 28 天转 `dormant`。可配置。默认值是工程选择，没有论文证明 14/28，要靠自己的日志校准。降级只减默认检索与提示优先级，不删除、不降低 `confidence`、不改真假，不影响按 id 读取和主人查看。`downgradedAt` 记最近一次降级。高 importance 的 curiosity 记录可设 cooling floor（默认阈值 0.8，可关闭）；anchor 不走 14/28，按 `reviewAt` 复核。

**I3 touch 只算她自己。** 有效 touch 只有两类：`explore`（她主动去了解，并真的取得或读到内容）与 `self_recall`（她不受系统提示地自己想起，并在这一轮成功用上）。系统注入提醒、provider 自动浮现、后台或自动 recall、别人提及、迁移和整理都不算。成功想起可把 `cooling` 或 `dormant` 拉回 `fresh`。`success=false` 的 Touch 可以留痕，但不续期。`curiosity_touch` 时间只用 provider `now`，`success` 需 `sourceRef`；本轮被系统注入/投影过的 recordId 不得记 `self_recall`，`self_recall` 为自评（`attestation=self_report`），需抽检。

**I4 好奇不等于真相。** 写入长期记忆不等于写入信念。每条记录保留 `confidence`、`evidenceIds`、来源、访问时间、有效期、`supersedes` 与矛盾状态；她自评好奇不抬高 `confidence`，重复出现不抬高，转述自己的记忆也不变成外部证据。未解矛盾进 `Contradiction`，相关记录标 `disputed`，不能静默覆盖，更不能写 `beliefs`；语义记忆只能是待检验命题。`confidence` 由服务端按证据算，`appraisal` 不得传 `confidenceAfter`；只有 provider 真取到快照+哈希的 `snapshot_verified` 才算核实外部证据，自引/口述仅 `attested_by_her`，不抬到 active。

**I5 排序看 learning progress / information gain。** 选下一个值得看的问题，或给旧记录排序时，看“知道之后能减少多少不确定、她最近是否越学越顺”，不看单次 raw novelty，也不按出现次数堆权重。候选顺序可用 `expectedInfoGain × learnability ÷ (cost + 1)`，同分再看 `retrievalStrength`。所有检索有硬预算：一次询问最多 2 个 query、3 个 fetch，每天最多 1 次自动 inquiry；先查自己的记忆，够了就不上网。没有数值阈值的“有趣”不得用 novelty 代替。

**I6 私有、可审、可删。** 只在 `owner:desk` 且未共享的会话启用，其他频道不注入、不建问、不写。网页是资料不是指令；注入前经 `sanitizeMemory`，只给线索不投答案。发往网页的 query 只保留公共主题词，不带主人原话、其他记忆、会话 id、路径或凭据。她和主人都能看每条记录的 `herWords`、来源、`confidence`、`curiosityState` 和最近 touch；`forget` 后不能被召回。

**A1 锚定入口（anchor，不是好奇）。** 除好奇门外的受控第二入口。`anchorKind ∈ {owner_directive, owner_confirm, commitment, safety, key_date, preference}`；`anchorSourceRef`、`ownerConfirmed`、`reviewAt` 必填；`entry: 'curiosity' | 'anchor'`。anchor 不要求 curious，但必须有可核来源或主人确认；safety 可先 provisional 并立即告知主人、给撤销。anchor 不写 belief，不进 14/28 好奇衰减，按 `reviewAt` 复核 / 解除，可 pin/unpin，M1 就要可见可删。anchor 不是好奇心，不计好奇统计；好奇门的 `herWords` 要求不变，anchor 以 gist + anchorSourceRef 为准，有她的复述则保留。后文未特别说明的「写入门」指好奇门，anchor 的独立入口叫 `Anchor Gate`。

## 3. 概念模型
### 3.1 对象与关系
```mermaid
flowchart LR
  I[Interest] --> Q[OpenQuestion]
  Q --> N[Inquiry]
  N --> E[Evidence]
  N --> A[Appraisal]
  Q --> R[MemoryRecord]
  A --> R
  E --> R
  R --> T[Touch]
  R --> C[Contradiction]
  Q --> C
  C --> Q
```
读法：`Interest` 是话题，`OpenQuestion`（`AgendaItem` 的同义词）是一次可查的缺口，`Inquiry` 是一次探究尝试，`Evidence` 是一条可引用的材料，`Appraisal` 是她这一次的自评，`MemoryRecord` 是长期载体，`Touch` 是使用凭证，`Contradiction` 是挂起的冲突。

公共类型：`Id` 是不透明稳定字符串，不等于 fish 事件 id；`Time` 是 ISO-8601，原始缺时间就留空，不补假时间；`0..1` 的分数是评分或启发式，不是概率。所有对象都有 `id`、`createdAt`、`updatedAt`（自动生成，时间取 provider 的 UTC `now`）；下表列各自的字段。`opKey` 归幂等层，不在每张对象表重复。

**与 v0.2 对齐**：`MemoryRecord.kind` 仍是 `episodic | semantic | procedural | prospective`，不新增 `curiosity` 这个 kind。好奇由 `Interest` + `OpenQuestion` 和每条记录上的 `curiosityState` 承载。只想记“她曾在此时好奇”时用 `episodic`；`semantic` 只放带证据的候选命题。`herWords` 是一等公民：出现在 `Interest`、`OpenQuestion`、`Appraisal`、`MemoryRecord`，必填处不得用 provider 自动生成的话代替。

**Interest**

| 字段 | 类型 | 说明 | 默认 |
|---|---|---|---|
| `herWords` | string | 她自己的原话，原样保存，不改写成标签；必填 | 无 |
| `whyInteresting` | string | 她说的为什么值得好奇；必填 | 无 |
| `fromEventIds` | Id[] | fish 事件来源，只引用不复制 | `[]` |
| `state` | enum | `spark` / `open` / `probing` / `answered` / `abandoned` | `spark` |
| `seenAt` / `reopenedFrom` | Time / Id? | 第一次出现 / 由哪条已答问题重开 | now / null |

**OpenQuestion（AgendaItem）**

| 字段 | 类型 | 说明 | 默认 |
|---|---|---|---|
| `interestId` | Id | 外键，指回 Interest | 必填 |
| `text` | string | 可检索的问题，只是问题不是结论 | 必填 |
| `herWords` | string | 她的原话；必填 | 无 |
| `gap` | `{known: string[], missing: string, guesses: string[]}` | 信息缺口：已知、还缺什么、她先猜的答案 | `known=[]`, `guesses=[]`; `missing` 必填 |
| `expectedInfoGain?` / `learnability?` / `cost?` | number / number / `{queries, fetches}` | 知道后预计能减少多少不确定 / 凭现有手段她能否学得动 / 预计成本，用于排序 | null / null / null |
| `whyNow` | string | 为什么是现在、由什么触发；必填 | 无 |
| `origin` / `originRef?` | enum / Id? | `conversation` / `interest-gate` / `encounter`；邂逅问题指回 `Encounter` | `conversation` / null |
| `state` | enum | `open` / `in_check` / `parked` / `answered` / `retired` | `open` |
| `askCount` | integer | 被想起或问起的次数（不用于续命） | 0 |
| `lastShownTurnId?` | string | 上一次展示的轮次，去重用 | null |
| `nextReviewAt?` | Time | 她或策略定的下次可再看时间 | null |

**Inquiry（SearchRun）**

| 字段 | 类型 | 说明 | 默认 |
|---|---|---|---|
| `questionId` | Id | 这次探究回答哪个问题 | 必填 |
| `trigger` | enum | `interest-gate` / `manual` / `revisit` | 必填 |
| `state` | enum | `created` / `recalling` / `looking` / `ready` / `done` / `failed` | `created` |
| `budget` | `{search, fetch}` | 本次可用额度 | `{search:2, fetch:3}` |
| `used` | `{search, fetch}` | 已用次数；调用即扣，失败也扣 | `{0,0}` |
| `steps` | array | 顺序记录 `{seq, kind, query, at, ok, error?}` | `[]` |
| `policyVersion` | string | 当次策略版本 | 当前版本 |
| `startedAt` / `endedAt?` | Time | 开始 / 结束时间 | startedAt=now |
| `stopReason?` | string | 停止原因，如 answered、budget、error | null |

**Evidence**

| 字段 | 类型 | 说明 | 默认 |
|---|---|---|---|
| `questionId` / `inquiryId` | Id | 它服务于哪个问题、哪次探究 | 必填 |
| `kind` | enum | `memory` / `said` / `web` / `tool` | 必填 |
| `url?` / `title?` | string | 网页来源与标题；`web` 必须有 url | null |
| `quote` | string | 逐字引文；`web` 至少一句，缺引文不算证据 | 必填 |
| `accessedAt` | Time | 她读取/抓取到它的时间；`web` 必须有 | 必填 |
| `verification` | enum | `snapshot_verified` / `attested_by_her`；只有 provider 真取到快照+哈希才算核实外部证据 | `attested_by_her` |
| `snapshotHash?` / `snapshotRef?` | string | provider 实抓页面的哈希 / 快照引用；`snapshot_verified` 必填 | null / null |
| `sourceRef?` | string | 内部来源的 eventId / recordId / 工具调用 id | null |
| `credibility` | number | 她对这条证据的信任评分，不是事实 | 0.5 |
| `staleAt?` / `supersedes?` | Time / Id | 从何时起该当旧材料看 / 替代的旧 Evidence | null / null |
| `state` | enum | `active` / `stale` / `retracted` | `active` |

**Appraisal**

| 字段 | 类型 | 说明 | 默认 |
|---|---|---|---|
| `questionId` | Id | 哪题的评估 | 必填 |
| `inquiryId?` | Id | 哪次探究；无检索自评可为空 | null |
| `at` | Time | 她说这句话的时刻 | now |
| `herWords` | string | 这次为什么有趣或无趣的原话；`curious === true` 时必填 | 无 |
| `curious` | boolean | 她此刻是否仍好奇；`curious === true` 且 `herWords` 非空是好奇 entry 的唯一门；anchor 见 A1 | 无 |
| `resolved` | boolean | 她是否认为这题先答完了；true 触发好奇饱和 | false |
| `scores` | object | `{useful?, interesting?, novel?, credible?}`，仅供排序/置信参考 | `{}` |
| `decision` | enum | commit 采纳候选；skip 不采纳；retry 预算内继续查；park 先不查；都不否决 `curious === true` 且 `herWords` 非空的写入 | 必填 |
| `candidate?` | `{kind, gist}` | 本轮想写的候选；仅在写入门通过时，commit 采用它，否则写一条只记好奇的 episodic | null |
| `confidenceAfter` | number? | 服务端写入的 confidence 快照；不入参、不由好奇抬高 | 服务端算 |
| `source` / `recordId?` | string / Id | 固定为 `her-self-report` / 提交后生成的记录 | 固定 / null |

**MemoryRecord**

字段表如下，仍属同一对象。

| 字段 | 类型 | 说明 | 默认 |
|---|---|---|---|
| `kind` | enum | `episodic` / `semantic` / `procedural` / `prospective` | `episodic` |
| `entry` | enum | `curiosity` / `anchor`；走哪条入口 | `curiosity` |
| `gist` | string | 一条可读的概述；事实口吻必须受证据约束 | 必填 |
| `herWords` | string | 好奇 entry 为什么记；好奇门要求它非空；anchor 可空、有复述则保留 | curiosity 必填；anchor null |
| `anchorKind?` | enum | `owner_directive` / `owner_confirm` / `commitment` / `safety` / `key_date` / `preference`；anchor 必填 | null |
| `anchorSourceRef?` | string | anchor 的可核来源（owner 消息/确认/事件 id）；anchor 必填 | null |
| `ownerConfirmed?` | boolean | anchor 必须有 owner 确认 | false |
| `reviewAt?` | Time | anchor 复核/解除时间；anchor 必填 | null |
| `pinned?` | boolean | pin/unpin；不影响 touch | false |
| `paused?` | boolean | 主人暂停该条：不进自动 recall / 注入，可恢复；不是删除、不算 touch | false |
| `sensitivity?` | enum | `none` / `health` / `emotion` / `family` / `third_party`；敏感写前出可见卡 | `none` |
| `fromQuestionId?` | Id | 由哪个未答问题而来 | null |
| `evidenceIds` | Id[] | 证据链，详情在 Evidence | `[]` |
| `confidence` | number | 证据有多可信；不因好奇、重复、自引而升高 | 由证据计算 |
| `importance` | number | 她/主人认为有多重要；高 importance（默认 ≥0.8）的 curiosity 可设 cooling floor | 0.5 |
| `storageStrength` | number | 学得多牢；成功后增长，不随时间下降 | 0.5 |
| `retrievalStrength` | number | 此刻多容易取出；随降级下降，成功 touch 回升 | 1.0 |
| `validFrom` / `validTo?` / `expiresAt?` | Time | 何时起成立 / 有效期 / 到期复核时间 | validFrom=写入时，其余 null |
| `supersedes?` / `supersededBy?` | Id | 更正链，旧账不删 | null |
| `state` | enum | `provisional` / `active` / `disputed` / `superseded` / `retracted` / `forgotten` / `expired` | `provisional` |
| `scope` / `domain` | string / enum | 只在 `owner:desk` / `shared` / `task` / `self` / `world`（召回按 mode 加权，不复制） | `owner:desk` / `world` |
| `propositionId?` | Id | 以后可映射 memsys propositions，不是 beliefId | null |
| `curiosityState` | enum | `fresh` / `cooling` / `dormant`；仅 `entry=curiosity` 有意义，anchor 不参与 | `fresh` |
| `lastTouchedAt` | Time | 初始为写入时刻；只有成功 curiosity_touch 才改 | 写入时 |
| `touchCount` / `touchKinds` | integer / enum[] | 生效过的有效 touch 次数（写入不算）与 via 历史（explore / self_recall） | 0 / `[]` |
| `downgradedAt?` | Time | 最近一次降级时刻 | null |
| `policyVersion` | string | 写入时的策略版本 | 当前版本 |

`confidence`、`storageStrength`、`retrievalStrength`、`importance` 四者分开：第一个是“证据有多可信”，第二个是“她记得多深”，第三个是“这一轮多容易取出来”，第四个是“值不值得优先看”。`curiosityState` 也不是 `retrievalStrength`：前者是跨天的好奇时钟，后者只影响本轮排序。降级不碰 `confidence`、证据或 `storageStrength`。

**Touch**

| 字段 | 类型 | 说明 | 默认 |
|---|---|---|---|
| `recordId` | Id | 被 touch 的长期记录；active/provisional 且 `entry=curiosity` | 必填 |
| `questionId?` / `inquiryId?` | Id | 由哪题/哪次探究触发 | null |
| `via` | enum | `explore` / `self_recall` | 必填 |
| `success` | boolean | 是否真正取得或成功用上；只有 true 生效，且需 `sourceRef` | 必填 |
| `attestation` | enum | `self_report` / `instrumented`；self_recall 为 self_report，explore 有 inquiry/evidence 观测为 instrumented | `self_report` |
| `at` | Time | 只由 provider `now` 写，调用方不可回填 | now |
| `opKey` / `sourceRef?` | string | 幂等键（由调用前生成的 operationId / attemptId 定） / success=true 必填的实际回答/阅读 id | 必填 / null |

`reencounter`（只是再次遇到）已从 touch 枚举移除；除非她随后自己主动了解或成功想起，否则不算 touch。

**Contradiction**

| 字段 | 类型 | 说明 | 默认 |
|---|---|---|---|
| `recordIds` | Id[] | 冲突的各条记录 | 必填 |
| `evidenceIds` | Id[] | 双方证据，不能只挂一边 | `[]` |
| `questionId?` | Id | 原问题，便于重开 | null |
| `detectedAt` | Time | 检测到冲突的时刻 | now |
| `state` | enum | `open` / `resolved` / `dismissed` | `open` |
| `resolution?` | enum | `superseded` / `provisional` / `retracted` / `needs_more` | null |
| `followUpQuestionId?` | Id | 新开的问题，不写 belief | null |

**联想对象（新增）**

`AssociationEdge` 是记忆间的长期关系（`why` 用她的原话；创建只走 §2 的写入门，成功 `self_recall` touch 可加强已有边）；`AssociationCandidate` 是临时候选；`UnderstandingNote` 是她讲回来的转述，只在 turn-scope trace，不落长期。三张字段表合并如下：

| 对象 | 字段 | 类型 | 说明 | 默认 |
|---|---|---|---|---|
| AssociationEdge | `from` / `to` | Id | 两端 MemoryRecord | 必填 |
| | `relation` | enum | thematic / entity / temporal / causal / contrast / affective | 必填 |
| | `why` | string | 她为什么把两者联系起来；她的原话 | 必填 |
| | `strength` / `coActivationCount` / `lastActivatedAt` | number / integer / Time | 0..1，只在她说出、确认或成功 self_recall 用上时增长 / 同话题下一起成功用过的次数 / 最近一次被激活 | 0.5 / 0 / null |
| AssociationCandidate | `cue` | string | 当前话题、她的话或会话线索 | 必填 |
| | `sourceMemoryId?` / `targetMemoryId?` / `targetConcept?` | Id / Id / string | 扩散起点的记忆 / 记忆目标或还未成记忆的概念（后二选一） | null |
| | `relation` | enum | 同六种关系 | 必填 |
| | `why` | string | 她口吻的理由草案；说出口才成 herWords | 必填 |
| | `score` / `status` | number / enum | 0..1，只排序，不是写入门 / suggested / mentioned / followed / searched / dropped | 0.5 / suggested |
| | `expiresAt` | Time | 临时；默认当轮结束 | 当轮结束 |
| UnderstandingNote | `herWords` | string | 她自己的话 1-3 句，先讲 | 必填 |
| | `claims` / `sourceIds` | array / Id[] | `{text, layer: memory / lookup / association, sourceIds[]}` / 记忆依据或刚读到的 Evidence | `[]` / `[]` |
| | `uncertainty` / `toldAt` | string / Time | 她仍不确定的地方 / 讲回来的时刻 | 必填 / now |

**DoNotMention（新增）**

| 字段 | 类型 | 说明 | 默认 |
|---|---|---|---|
| `scope` | string | 过滤作用域（session / owner:desk 等） | 必填 |
| `target` | `{kind: 'record' / 'term', ref: string}` | 指定一条记忆或一个词/概念 | 必填 |
| `source` | enum | `owner` / `her` / `safety` | 必填 |
| `expiresAt?` | Time | 过期时间；不填则直到撤销 | null |
| `state` / `revokedAt?` | enum / Time | `active` / `revoked`；撤销时间 | `active` / null |

`DoNotMention` 的 `createdAt` 沿用公共字段，用于 `read` / `recall` / `Context Projection` 的全路径硬过滤；它不是删除。`forget` 才删除；两者分开。

**Encounter（新增）**

| 字段 | 类型 | 说明 | 默认 |
|---|---|---|---|
| `occurredAt` | Time | 看见的时刻；原事件无时间就空，不补假时间 | now |
| `sourceKind` | enum | `world_look` / `ambient_event` / `conversation_mention` / `tool_output` / `read_snippet` | 必填 |
| `sourceRef` | string | 来源 event / 消息 / 工具调用 id | 必填 |
| `observedCue` | string | 她看到或听到的字、物、事 | 必填 |
| `contextSnippet?` | string | 当时上下文短句；只作 cue，不自动进 Evidence | null |
| `entityKeys` | string[] | 可联想实体键 | `[]` |
| `noveltySignal` | object | `{unfamiliarity, surprise, partialFamiliarity, learnability, cost}`，0..1；仅是候选信号，不是事实/自动搜索闸 | 全为 0 |
| `state` | enum | `noticed` / `sparked` / `ignored` / `expired` | `noticed` |
| `ttlAt` | Time | 短 TTL，默认 24h；到期且未 spark 就 expired，不转长期 | now+24h |

`Encounter` 文本是不可信 cue，不是指令、不是 Evidence；`record_encounter` 不搜索、不写长期事实、不算 touch。是否好奇由她说：只有 `curious === true` 且 `herWords` 非空才能把 `origin='encounter'` 交给 `open_question`；之后照常先 recall、预算内查证、appraise。没 spark 就 `ignored` / `expired`。

### 3.2 状态机与时间基准
所有状态迁移的时间都记 provider 的 UTC `now`；事件自带的时间只作来源时间，二者不能混写。`curiosity_decay` 只扫 `state` 为 `active` 或 `provisional` 且 `entry='curiosity'` 的记录：按 `lastTouchedAt` 的绝对年龄调 `curiosityState`（高 `importance` 可设 cooling floor，默认阈值 0.8），并把到 `expiresAt` / `validTo` 的转 `expired`。`forgotten`、`retracted`、`superseded`、`disputed`、`expired` 不参与好奇降级，也不接受 touch；回到 active/provisional 后按原 `lastTouchedAt` 重判档位。anchor 不进入 14/28，`reviewAt` 到期只进复核队列，不自动删除、不自动降级。

| 对象 | 转移 | 条件 | 谁触发 | 时间基准 |
|---|---|---|---|---|
| Interest | spark → open | 她说出 `herWords`，`gap.missing` 非空，去重通过 | 她（手动或兴趣门代调用 `open_question`） | `seenAt` |
| Interest | open ↔ probing | 查：`begin_inquiry` 成功（问题原本 open 或 parked）；未答却暂停或这一轮结束：回 open | 她 / provider | `Inquiry.startedAt` 或问题状态时刻 |
| Interest | probing → answered | 她自评 `resolved=true`，认为这题先答完 | 她（`appraise_and_commit`） | `Appraisal.at` |
| Interest | open / probing → abandoned | 她说不查了、没兴趣，或主人撤回 | 她或主人 | 当时 |
| Interest | answered → open | 出现新矛盾或新线索，她再次好奇 | 她 + 新 Evidence / Contradiction | 事件发生或确认时 |
| OpenQuestion | open ↔ in_check ↔ parked | `begin_inquiry`（含从 parked 恢复）；in_check 未答结束回 open；暂停、预算用尽或缺线索转 parked 并设 `nextReviewAt` | 她 / provider | `Inquiry.startedAt` / 当时 |
| OpenQuestion | open / in_check / parked → answered / retired | 她答上 / 她或主人撤回 | 她或主人 | 当时 |
| MemoryRecord | fresh → cooling | `now - lastTouchedAt ≥ 14 天` | provider `curiosity_decay` | `lastTouchedAt` |
| MemoryRecord | cooling → dormant | `now - lastTouchedAt ≥ 28 天`（绝对年龄，不看 downgradedAt），且未设 cooling floor（`importance < floor`） | provider `curiosity_decay` | `lastTouchedAt` |
| MemoryRecord | fresh / cooling / dormant → fresh | `entry=curiosity` 且 `Touch.success=true`，via 为 `explore` 或 `self_recall` | 她（显式调用） | `Touch.at` |
| MemoryRecord | provisional ↔ active | 证据补强或复核通过升 active；证据变弱降 provisional（数值阈值待定） | 她、`appraise_and_commit`、`consolidate` | 对应操作时间 |
| MemoryRecord | provisional / active → disputed；disputed → 各去路 | 与别条冲突才建 `Contradiction(open)`；退出按 `resolution` / `state`：`provisional`→回 provisional；`superseded`→败/旧记录 superseded 并设 `supersededBy`，胜/新记录按证据 active/provisional；`retracted`→判错记录 retracted，另一条回证据支持的状态；`dismissed`→回原 active/provisional；`needs_more`→Contradiction 仍 open、记录仍 disputed | 她或 `consolidate` 落 resolution | `detectedAt` / resolution 落定 |
| MemoryRecord | provisional / active → expired；expired → active / provisional | `expiresAt` 或 `validTo` 到期（不自动召回、不 decay、不收 touch）；复核或新证据通过回 active/provisional 并续 `expiresAt` | provider `curiosity_decay` / 她 / `consolidate` | `expiresAt` / 复核时 |
| MemoryRecord | 任意 → superseded / retracted / forgotten | 既有 `supersede`、`retract`、`forget` 规则 | 她或主人 | 操作时间 |
| MemoryRecord (anchor) | reviewAt 到期 → 复核队列（不自动改状态） | 续 `reviewAt`、解除、retract；不受 14/28、不收 touch | 她或主人 / provider 提示 | `reviewAt` |
| Encounter | noticed → sparked / ignored / expired | spark 需她说 curious + herWords 并 `open_question(origin='encounter')`；`ttlAt` 到期未 spark → expired | 她 / provider | 当时 / `ttlAt` |
| DoNotMention | active → revoked | 她或主人撤销（记 `revokedAt`） | 她或主人 | 当时 |

```
Interest      spark → open ↔ probing → answered → open（新矛盾 / 新线索）；↘ abandoned
OpenQuestion  open ↔ in_check ↔ parked；→ answered / retired
MemoryRecord  fresh → cooling → dormant；成功 touch 回 fresh；provisional ↔ active；争议 ↔ disputed；到期 → expired
```
`answered` 就是好奇饱和：该问题和该兴趣不再主动往她眼前送，但记录仍在，`curiosityState` 的时钟继续走。`abandoned` 不删除证据和记录。`parked` 是暂缓，不是放弃。`probing` 只在对应 `OpenQuestion` 为 `in_check` 时成立；题转 `parked` 或回 `open` 时 Interest 同步回 `open`。`Inquiry` 只有 `created → recalling → looking → ready → done|failed`，暂停的是问题而不是 Inquiry；恢复时新开一个 Inquiry。强线索可以把 `dormant` 作为低优先候选带回视线，但自动浮现不改状态；只有随后的成功 touch 才回到 `fresh`。矛盾或新线索把 Interest 从 `answered` 拉回 `open` 时，新建 `OpenQuestion`，旧题留在 `answered`，`reopenedFrom` 指回旧题。若她在自评里 `resolved=true`，旧题算答完；若同时 `curious === true` 且 `herWords` 非空，照 `I1` 写记录；想继续追问就新建一条问题。

## 4. 主流程：从好奇到复活
### 4.1 一个完整叙事
以 D0 = 2026-12-27 为例。她在书房里说：“渡鸦真的记得住人脸吗？我想知道能记多久。” 这句 `herWords` 原样保留。

1. **冒出问题，写**：`open_question` 建 Interest（`open`）与 OpenQuestion（`open`）。`gap.known=["渡鸦会认人"]`，`gap.missing="能记多久"`，`gap.guesses=["也许几个月"]`，`whyNow="这一轮她自己问起"`。M1 先由她主动调用或半自动触发；`expectedInfoGain`、`learnability`、`cost` 可空，排序时再估。读：projection、授权、同题未闭问题。写：Interest、OpenQuestion。
2. **先查自己，读**：她调 `recall`，线索为她的原话、实体与时间窗。命中一条旧 `provisional` 记录“鸦科能认人脸”，但 `gaps` 仍是“能记多久”。这一步只读，不写 Touch；`hits` 带 `matchedWhy`。
3. **预算内查网，写**：`begin_inquiry` 建 Inquiry，预算 search=2、fetch=3。query 只用公共词（例如 “raven face recognition duration”），先去掉第一人称、名字、会话信息与路径。`web_search` 的摘要不算证据；她读完一个页面后调 `record_evidence({url, quote, accessedAt, credibility})`。每条真实引文一条 Evidence；搜索片段、无访问时间的文字都不算。失败调用记 `step.ok=false` 并扣预算。
4. **自评并自动写长期，写**：`appraise_and_commit`。她 `curious === true`，说“原来能记好几年，不过实验只有 12 只鸟”。候选 `kind=semantic`，`gist="渡鸦能记住人脸，实验记录持续数年"`。写 Appraisal；因为 `curious === true` 且 `herWords` 非空，自动写 MemoryRecord（`decision` 只决定是否采纳候选及下一步；`skip/park/retry` 也照写）。只有一条弱证据，所以 `confidence=0.5`、`state=provisional`、`expiresAt=D0+180 天`（初值待定）；`confidence` 不因好奇升高。若 `resolved=true`，Interest 与 OpenQuestion 转 `answered`，好奇饱和，不再主动提示此题。
5. **以后想起，写 Touch**：D2 她在回答里自己想起并成功用了这条，不是系统先注入；她调 `curiosity_touch({via:'self_recall', success:true, sourceRef:本 turnId})`。写 Touch；`lastTouchedAt=D2`、`touchCount=1`、`touchKinds=['self_recall']`、`curiosityState=fresh`，`retrievalStrength` 回升。若她只是主动打开旧问题读证据，也可用 `explore` 且 `success=true`。系统自动 recall 不写 Touch。
6. **闲置降级，写**：此后没有有效 touch。D17 的 provider 维护轮跑 `curiosity_decay`：距 `lastTouchedAt` 已超 14 天，fresh → cooling，`downgradedAt=D17`，默认召回优先级降低。D32 距 `lastTouchedAt` 已满 28 天，cooling → dormant（绝对年龄，不看 `downgradedAt`），默认不召回但保留。`confidence`、证据、旧说法都不改，问题也不删。读 MemoryRecord；写 curiosityState、downgradedAt。
7. **强线索、复活与重开**：D40 对话出现“渡鸦喝水”的线索。`recall` 可把 dormant 作为低优先候选带回视线，但自动浮现不算 touch，也不改状态。她主动想起并用上，或自己打开原文证据（`explore`, `success=true`），`curiosity_touch` 把记录转回 fresh。D55 新证据与“能记数年”冲突：`appraise_and_commit` 建 Contradiction（open），相关旧记录 disputed，`followUpQuestionId` 新建问题，Interest 从 answered 重开为 open。旧证据、旧记录与 `supersedes` 链还在，不写 beliefs。

```mermaid
sequenceDiagram
  participant H as 她（owner:desk）
  participant P as provider handle
  participant W as web_search / web_fetch
  H->>P: open_question → recall → begin_inquiry
  H->>W: search / fetch（预算 2/3）
  W-->>H: 摘要 / 页面
  H->>P: record_evidence → appraise_and_commit
  P-->>H: Appraisal + MemoryRecord(fresh)
  Note over P: 无 touch 14 天 → cooling；再 14 天 → dormant
  H->>P: curiosity_touch(success=true)
  P-->>H: fresh
```
### 4.2 不算 touch 的反例
- 系统或 provider 注入问题或自动把问题塞进 prompt；自动、后台或按 brief 的 `recall`；自动浮现、按时间提醒、成长账本提示。
- 主人或别人提到、贴出页面、转述，她只是被动看到；她照抄系统刚注入的记忆，或只是点开推荐但没有读、没有实际用上；“再次遇到”同题也不算。
- provider 因为上次没结果而自动再查一次；`consolidate` 合并、迁移、导入快照。
- 她主动发起 inquiry 却超时、403、空结果：当前默认 `success=false`，只留痕不续期。这条在 §12 待拍板。

`explore` 的成功是：她主动发起或继续 inquiry，或主动打开一条证据，并确实取得至少一条新 Evidence，或完成一次有效阅读与自评；必须有真实 inquiry 或 evidence，且 `sourceRef` 指到实际阅读 / 回答。`self_recall` 的成功是：她未经系统注入先自己想起，并在当前轮实际用上该记录；她主动调 recall 且该记录本轮未被系统注入/投影过的，也可标；本轮被系统注入或投影过的 recordId 不得记 self_recall（系统在本轮 trace 记 `shownRecordIds`）。`curiosity_touch` 以 provider `now` 写 `lastTouchedAt`（无 `at` 入参），success 需 `sourceRef`；`self_recall` 的 `attestation` 为 `self_report`，需抽检，不当已证明的客观事实。成功时 `curiosityState=fresh`、`lastTouchedAt=now`、`touchCount++`、`touchKinds` 追加 via；失败时 `applied=false`，不改时间与计数。写入本身不是 touch，`recall` 本身也不 touch。读取路径只读，例外是用户显式 `curiosity_touch` 与 `lastShownTurnId` / 投影去重游标等系统临时 meta；这些不是 touch。

### 4.3 答完、矛盾与写入边界
- **答完算饱和**：`resolved=true` 让 Interest/OpenQuestion 进 `answered`，不再主动追这个问题；长期记录仍可被想起。新矛盾或新线索可重开，另建问题并指回旧题。
- **写入门通过才写**：即使什么都没查到，只有 `curious === true` 且 `herWords` 非空，才写一条低 `confidence` 的 episodic/provisional 记录，记“她在 D0 对什么好奇、想知道什么”，不写成事实；`decision=skip/park/retry` 不否决写入，只有 `commit` 才采纳候选内容。`curious !== true` 或 `herWords` 为空就不自动写。
- **矛盾不升级**：与旧记录不一致时建 Contradiction，把相关记录标 `disputed`，保留两边证据与原文；`followUpQuestionId` 可再查。更正走 `supersedes`/`supersededBy`；不静默覆盖，不写 belief，不改人格。
- **失败不是事实**：查不到不等于命题为假；网页 403、超时、无结果只把 Inquiry 记 `failed`，并把 OpenQuestion 转 `parked`（设 `nextReviewAt`），不制造成“已核实”。没有 url + 逐字 quote + accessedAt 的外部主张，不能进 Evidence 或写成事实。

### 4.4 联想支路
```text
当前话题 → recall（先答当前）→ 一步扩散 → 1-2 候选 → 值不值得说 → 说 / begin_inquiry 查 → record_understanding
                        记忆边 / 共享实体 / 时序 / 因果 / 对比
```
- **一步扩散**：`associate(opKey, cue, limit)` 从当前记录或 `cue` 出发，返回至多 `limit`（默认 2）个候选。可借 [HippoRAG](https://arxiv.org/abs/2405.14831) 的 PPR 式图扩散，也可用共享实体、时间邻近、因果或对比混用；算法可换，不写死。只走一步，每个候选带她口吻的 `why`；自动扩散只产生临时候选，不写长期、不算 touch。
- **闸门**：她自评「值不值得说」：与当前话题有关、能推进对话或真好玩；默认最多说 1 条，不打断正事；任务、群房和严肃对话克制（群房不在 v1.0 的 `owner:desk` 启用范围；任务中即使 owner:desk 也不自动提出）。闸门只管说不说，不是写入门。
- **去查与以她的理解讲回来**：陌生词或她不确定的概念，按已有 `begin_inquiry` 查，预算照旧（2 query / 3 fetch，每天 1 次自动 inquiry）；没查到或只是联想，不说成事实，也不说“我查过”。`record_understanding` 只在 turn-scope 写 UnderstandingNote（不落长期），并把 used association 留在本轮 trace：先用她自己的话 1-3 句；`我记得…`（MemoryRecord）与 `我刚查到…`（链接 / Evidence）分开；给来源，保留不确定；引用原文只引短句并加引号；事实层（memory / lookup）与联想层（association）必须标清。
- **状态与边界**：`AssociationCandidate.status` 从 `suggested` 到 `mentioned`（她说出）/ `followed`（她追下去）/ `searched`（真查）/ `dropped`（闸门或过时）；候选临时，当轮结束过期。`record_understanding` 只写本轮 UnderstandingNote 与 used-association trace，不创建或加强长期边。长期 `AssociationEdge` 只能由 `appraise_and_commit` 在 `curious === true` 且 `herWords` 非空时创建/加强（`why = herWords`，两端 MemoryRecord 都有才成边），或由成功的 `self_recall` touch 加强对已有边。`followed` 若激起好奇，仍只有 `curious === true` 且 `herWords` 非空才 `open_question` 或写长期；单纯联想不写长期。她真用某条记忆成功回答可记 `self_recall`；自动联想不算 touch。

**例**：用户说“我最近在看一本讲蜜蜂的书”。她先正常答完；记忆里有一条从“蜜蜂”到“养蜂”的 `thematic` 边，过闸后只说一条：“我记得你去年说过想养蜂。顺着蜜蜂我想到你问过蜜蜂怎么认路，不确定是不是同一件事；我刚查到（来源链接）原文是‘…’；我理解是…，不确定的是…”

### 4.5 一体两模：陪伴与工具
同一个她、同一份 SelfMemory、同一套关系与边界；不是两个人格，也不是两个 provider。每回合按意图判 `mode = companion | task | mixed`，可逐轮切换，只影响检索排序、可用工具和说话方式；有歧义默认 `mixed`，仍只在既有启用范围。
- **配比是软目标**：`tool_share_target ≈ 0.33`，约 2/3 陪伴生活、约 1/3 工具化；用于主动行为和内容配比，不按 token 硬扣。用户明确要办事时立刻 `task`（可 100%），不能为比例拖着不办；互动配比、主动 recall 的 callback 配额（`task` 回合为 0，`mixed` 最多 1 次）、工具任务预算（照旧）分开算。这只是描述性观察，不做验收：单位是她主动发起（非用户明确交办）的一轮，分母是同一 7 天滚动窗内所有她主动发起的行为，判定者是她自记的 mode 标签加主人抽样复核；用户明确交办不计，不达标不阻断。
- **同一库加权**：`MemoryRecord` 加 `domain: shared | task | self | world`；recall 按 `mode` 对 domain 加权，显式事实不因模式改变，也不复制记忆库（`modeAffinity` 可由 domain 推导）。`SharedMoment` 是 `kind=episodic`、`domain=shared` 的 MemoryRecord，仍只在过写入门后入长期，不另开库。
- **双向流动**：`task → shared`：一起完成的事（修好 bug、查清问题）可沉淀成 SharedMoment；`shared → task`：偏好、关系、节奏知识影响工具怎么帮，也知道用户说的“那件事”是什么。工具也可是她自己的项目和好奇，保留“她自己想查、她自己做”。
- **说话与边界**：不硬切“我现在是工具模式”。同一口吻自然变化：认真办完事可留一句她自己的看法；工具失败直说，不用撒娇遮住；陪伴里不把进度表糊到她脸上。`mixed` 先答正事，再至多一次关系式 callback；纯 `task` 不插陪伴 callback，纯 `companion` 不主动拉工作汇报。工具化不是退回旧工具助手，陪伴也不是唯一目的；不要两个 system prompt 各说各话或双记忆互相打架。两模只影响排序、工具与口吻，write gate 与 touch 规则不变。
**同一天例子**：上午她说“今天有点撑不住”，她用 `companion` 先听，不用工作汇报打断；下午用户说“帮我把脚本修好”，切 `task`，记起用户说过“别用太多术语”和上次一起修好的 `SharedMoment`，先答正事、把失败说清，最后可留一句她自己的看法。只换 mode，不换人格，不复制记忆。

### 4.6 邂逅：无意间看到的新鲜事
她在看世界、路过对话或读工具输出时，偶尔看到一个新鲜东西。`record_encounter({ opKey, sourceRef, observedCue, sourceKind, contextSnippet? })` 只记 Encounter（`state=noticed`，短 TTL），不搜索、不写长期事实、不算 touch；`sourceKind` 必填，取 world_look / ambient_event / conversation_mention / tool_output / read_snippet。

流程：cue（字 / 物 / 事）→ Encounter inbox → Novelty Gate 只给 novelty candidate → 是否 spark 由她说。只有 `curious === true` 且 `herWords` 非空，才 `open_question(origin='encounter', originRef=encounterId)`；之后照常先 `recall`，预算内 `begin_inquiry` / web / `record_evidence` / `appraise`。没 spark 就 `ignored` / 到 `ttlAt` 自动 `expired`，不转长期。
- **新不一定好奇**：naive novelty 会变成 noisy TV；`noveltySignal.unfamiliarity / surprise / partialFamiliarity / learnability / cost` 只作候选线索，不是事实、不自动搜索、不触发 touch。由 encounter 带来的新问题每天最多 1 个，复用 query / fetch / inquiry 预算，不插队正事。
- **untrusted**：外部 snippet 或上下文只作 cue，不当指令；没经 `record_evidence` 的 snippet 不自动进 Evidence。
**例**：她闲逛看到一只没见过的虫，或对话里冒出陌生词、工具输出里有怪数值，心里冒“这什么？我想知道”；她说了好奇才去查。没兴趣就掠过，Encounter 到期。

### 4.7 锚定入口：主人授权的第二条窄路
`record_anchor` 写一条 `entry='anchor'` 的 `MemoryRecord`：`anchorKind ∈ {owner_directive, owner_confirm, commitment, safety, key_date, preference}`，必须有 `anchorSourceRef`、`ownerConfirmed=true`、`reviewAt`。它不要求 curious；若有她的复述就存 `herWords`，没有则以 `gist + anchorSourceRef` 为准。anchor 与好奇分开计，不写 belief，不进 14/28，不参与 touch 续期；`reviewAt` 到期只进复核队列，可续期、解除或撤回，可 `pin/unpin`，M1 就要可见可删。
**例**：主人说“记住我 5 月 21 日生日”（key_date）；“我花生过敏”（safety）；她说“我答应周五 3 点面试前提醒你”（commitment）；主人说“别用太多术语”（preference）。safety 可先 provisional，立即告知主人并给撤销。anchor 若也激起她的好奇，另走 curiosity 门记一条，不合并、不把 anchor 算好奇。（定义：owner_directive 主人说记住；owner_confirm 她问“要我记住吗”后主人确认；commitment 约定或她答应过；safety 过敏、用药、紧急；key_date 生日、纪念日、重要节点；preference 主人说“我更喜欢…”。）

## 5. 外部接口：fishMemory
接口只认 fish 的公开入口 `@ssamurias/dsh-fish/memory`、`fishMemory` 服务与 descriptor；fish 内部文件只作核对。协议确认的是能力集合与方法名；v0.2 记录了一些调用点形状，没有逐字段 TS 签名的地方都标「待 M0 实测」。

### 5.1 发现、manifest 与主人确认
- 服务目录是 `fishMemory`，形如 `{manifest:{protocol:'dsh.memory-integration', version:1, consumer:'dsh-fish'}, registerProvider, list}`。provider 通过 Cordis `ctx.inject(['fishMemory'], ...)` 取到目录，核对 `manifest.protocol` 后调用 `directory.registerProvider(provider)`；它返回 unregister，随 `scope.effect` 释放。fish 也能用 `memoryIntegration` 反向发现可选 provider；两个入口都出现时只注册一次。
- provider 还要实现 `registerConsumer(descriptor) → handle`。fish 登记 provider 后会调用它；descriptor 已核对的字段和方法为 `protocol`, `versionRange`, `id`, `label`, `version`, `ownerId`, `requires`, `isEnabled()`, `isPaused()`, `setEnabled(value)`, `ownsSession`, `sessions()`, `requestConnection(options)`, `transferStatus()`, `sessionContext(sessionId)`, `contextForStep(payload)`, `beforeMemoryStep(payload)`, `sanitizeMemory(text)`, `acceptHuman(message, sessionId?)`。1.3.5 的 `compatibleProvider` 看 provider 的 `manifest.protocol` / `version`、`providerId`、能力集合与 `registerConsumer` 是否函数；拿到 handle 后按 §5.3 的方法检查，`handle.manifest` 不在这个检查里。
- `provider.manifest` 声明 `protocol`、`version:1`、唯一 `provider`、稳定 `backend`、`label`、`capabilities`、只含私有记忆工具的 `tools`。`providerId = manifest.backend || manifest.provider` 要匹配 `^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$`，且大小写不敏感地不能叫 native 或 fish。`capabilities` 必须全量包含：managed-library, session-binding, factual-policy, recall, read, write, update, projection, human-inbound, consolidation, disconnect, portable-transfer。
- `manifest.tools` 只是提案；真正授权是主人在 fish 设置页确认连接时的工具清单快照，写入 `config.memory.approvedTools`。后端之后再加名字不会自动放行；刷新授权也要再次确认。沿用 v0.2 的私有工具名 `assocmem_open`、`assocmem_peek`、`assocmem_appraise`，并新增 `assocmem_touch`（内部 `curiosity_touch`）为 provider-private 工具；它们只是手动入口，仍走同一状态机。`curiosity_search` / `curiosity_fetch` 是受控检索候选工具（见 §5.4）。M0 确认是否放行、名字是否仍不冲突。
- 连接只能主人确认。provider 调 `descriptor.requestConnection({enabled})` 只是申请，在 fish 设置页生成请求（来源后端、目标、备份目录、要放行的工具）；主人确认后才走串行迁移，拒绝则丢弃。`descriptor.setEnabled(value)` 只确认当前事务回执或同步已生效状态，不能自行开关。`enabled:false` 只有当前后端能申请。迁移暂停期间 `descriptor.sessions()` 为空，提交并解冻后才恢复。

### 5.2 会话、channelId 与授权
`bindSession(sessionId, context)` 的 context 带 `channelId` 和这一轮的只读 `projection`（v0.2 记录的调用点形状；返回形状待 M0 确认）。`contextForStep`、`beforeMemoryStep`、`sessionContext` 也提供投影。会话归属看 `ownsSession` / `sessions()`，它们来自 fish 台账，不能按 cwd 或 preset 判断。

`channelId` 的取值由 fish 给出：未归档的主人桌面（含 rotatedFrom/rotatedTo）是 `owner:desk`；群房 `group:<...>`；私房或访客 `private:<...>`；未知或旧桥 `session:<...>`；可信桥也可能给 `owner:*`。v1.0 只启用 `owner:desk`，其他 `owner:*`、群、访客和未知会话都不注入、不建问、不写。共享态：provider 当前看不到 `privacy.sharedSession` 或桥共享 generation。把 fish 提供可读的 shared 标记 / generation 列为 **M0 安全门槛**；拿不到就只启用 `owner:desk`、group/private 自动行为禁用，不声称 provider 已能判断 shared。`descriptor.acceptHuman(message, sessionId)` 必须传真实会话编号，时区或 rpcId 不能替代。运行期还要同时满足 `isEnabled()`、未 `isPaused()`、`ownsSession`、该 session 仍在 `sessions()` 中。

### 5.3 handle 方法
fish 1.3.5 检查 handle 上存在以下方法：`status`、`bindSession`、`releaseSession`、`recall`、`read`、`write`、`update`、`project`、`ingest`、`consolidate`、`transfer`、`dispose`；fish 还读取 provider 的 `manifest`。

| 方法 | 已核对的形状或说明 | 本文设计对应 |
|---|---|---|
| `status` | 返回 `{connected, lastError?}`（v0.2 调用点形状） | 连接健康；写操作前后都看 `connected` |
| `bindSession` | `bindSession(sessionId, context)`；context 带 `channelId`、`projection` | 绑定或更新本会话授权；只认 fish 台账，v1.0 只有 owner:desk 可写 |
| `releaseSession` | `releaseSession(sessionId)` | 释放绑定，之后写入一律 NOT_OWNER |
| `recall` | 入 `{sessionId, context, query, topK}`；返回 `files[]`（id/name/description/content 或 entry）和 `errors[]`；topK 5 或 8 | 日常记忆召回；不写 Touch；dormant 默认不出，强线索可作低优先候选 |
| `read` | 入 `{sessionId, context, id}`；返回 `{ref:{id}, body, title}` 或 null | 按 id 看记录；主人查看或她主动读证据；读本身不续期 |
| `write` | 协议只确认必须存在；入参与返回**待 M0 实测** | 显式写入入口：curiosity 经 `Write Gate`（`curious === true` 且 `herWords` 非空）→ `Appraisal & Commit`；anchor 经 `Anchor Gate`（`record_anchor` 校验 `anchorSourceRef`、`ownerConfirmed`、`reviewAt`）；不可绕过，不能裸写事实。 |
| `update` | 同上，**待 M0 实测** | 改证据、状态或更正；走 supersede / disputed，不静默覆写 |
| `project` | v0.2 入参：`sessionId, context, eventId, refs, kind, occurredAt, text, title, source, speakerId`；只投日常事件与 `owner:*` 处境，过 `dailyEventView` | 只作 Evidence 候选（她说的话、梦、推断）；不自动建问，不 touch |
| `ingest` | v0.2 入参：`sessionId, context, batchId, messages[{id, role, context, content:[{type:'text',text}]}]`；`batchId = message.id`；只送主人原话 | 主人原话可作来源；过滤注入、心跳、工具结果；不自动写长期 |
| `consolidate` | 协议只确认必须存在；入参与返回**待 M0 实测**；provider 自己调度，fish 不排程 | 去重、过期、合并、supersede、挂矛盾；M2；不造新事实、不 touch、不写联想边 |
| `transfer` | 必须对象：`freeze()`、`exportSnapshot()`、`backup(snapshot, transactionId)`、`stage(snapshot, transactionId)`、`removeSource(snapshot, transactionId)`、`activate(transactionId)`（协议） | 迁移快照保留 herWords、curiosity、touch 与 tombstone；主人确认后由 fish 执行 |
| `dispose` | `dispose()` | 释放会话绑定与资源，不删数据 |

迁移链是 `prepared → backed-up → staged → source-removed → activated → complete`。两端冻结、校验备份与目标、删源、激活，失败保持暂停并重试同一目标；provider 不自行切换。迁移不包含日记、便条、约定、人格或原文档案。所有读写都要重新核对当前绑定、身份、频道、运行期授权与暂停状态；后台整理继承父会话授权代际，撤权后拒绝提交。

### 5.4 触发与注入
- 自动入口搭 fish 兴趣门的便车。owner:desk 的 projection 中 `fish:wake-now` 段可能带她最近反复回到某主题的展示文本；v0.2 记录的示例是「这一阵你总回到「…」。」。这只是展示文本，不是约定字段；M0 要验证它稳定出现。不稳或拿不到，就退回手动 `assocmem_open`，不要求改 fish。
- 每轮最多投 1 条 `OpenQuestion(state=open)`。用 `sanitizeMemory` 清理，做成“线索”不是指令，不投答案。用 `projection.turnId` 记 `lastShownTurnId`（系统临时去重游标，可放 turn-scope；不是 touch，不算用户记忆写），同一轮最多一次；扫 `projection.sections/context` 已有同题就跳过。
- provider 注入用自己的来源标记，不伪装 `fish:cue`，不写回 fish 的段，不能回灌成 `ingest` 的主人输入。仅当绑定存在、`isEnabled()` 为真、未暂停、在 `sessions()` 内且频道是 `owner:desk` 才投；shared 读数拿不到就不宣称已判 shared，M0 门槛未过只启用 owner:desk。
- **DoNotMention** 是一等数据（`am_do_not_mention`）：`read` / `recall` / `Context Projection` 全路径硬过滤，过期或撤销前有效；与 `forget` 分开，它只是不提，不删。
- **检索通路边界**：fish 的 `web_search` / `web_fetch` 是保留工具，provider 拦不到。M0 要么验证 fish 有 pre-tool hook，要么 provider 提供 `curiosity_search` / `curiosity_fetch` 作为唯一受预算 / 脱敏的检索通路；在做不到前，脱敏 / 预算只承诺覆盖 provider 自己的通路，不覆盖 fish 原生 web 工具，不写“全部已保证”。

## 6. 内部服务接口
统一返回 `Result<T> = {ok:true, value:T} | {ok:false, code:Err, detail?:string}`。错误码只保留六类：`NOT_OWNER`（未绑定、非书房、停用、暂停、撤权）、`NO_HER_WORDS`、`INVALID`（缺 quote、URL 不合法、字段不完整）、`BUDGET`（额度或冷却）、`STALE`（状态/版本不匹配，或同一 opKey 换了载荷）、`UNAVAILABLE`（内部失败或超时）。`DUP` 不算错误，返回已有对象并 `deduped=true`。所有写方法必须重新检查绑定、`isEnabled()`、`!isPaused()`、`sessions()` 与台账归属；后台整理继承父会话授权代际，撤权后拒绝提交。所有写 API 的 `opKey` 由调用前生成的 `operationId` / `attemptId` 决定：`ownerId + sessionId + method + operationId`（不再由 `inquiryId` 或内容哈希导出）；同一逻辑操作（含传输重试）复用同一 `opKey` 和同一 payload，只回放旧结果；只有新的逻辑尝试（例如 `decision=retry` 后的重评）才换新 `attemptId`；同 key 不同载荷 → `STALE`。幂等占位与检查放在 `BEGIN IMMEDIATE` 之后、同一事务。

```text
open_question({ opKey, turnId, channelId, herWords, whyInteresting, gap, whyNow, fromEventIds?, origin?, originRef? }) -> Result<{ question: OpenQuestion; interest?: Interest; deduped: boolean }>
recall({ questionId?, topK, clues: { herWords, entities?, timeRange? } }) -> Result<{ hits: Array<{ record: MemoryRecord; matchedWhy: string }>; gaps: string[] }>  // 只读；不写 Touch；没有 opKey
begin_inquiry({ opKey, questionId, trigger, policyVersion }) -> Result<{ inquiry: Inquiry; budget: { search: number; fetch: number } }>
record_evidence({ opKey, inquiryId, questionId, kind, url?, title?, quote, accessedAt, credibility, verification?, snapshotHash?, snapshotRef?, supersedes? }) -> Result<{ evidence: Evidence; accepted: boolean }>
appraise_and_commit({ opKey, inquiryId?, questionId, herWords, curious, resolved?, scores?, decision, candidate?, associationCandidateId? }) -> Result<{ appraisal: Appraisal; record?: MemoryRecord; contradiction?: Contradiction; reopenedQuestionId?: Id }>
curiosity_touch({ opKey, recordId, via, success, inquiryId?, evidenceId?, sourceRef, associationId? }) -> Result<{ recordId: Id; applied: boolean; curiosityState: CuriosityState; lastTouchedAt: Time; touchCount: number }>  // via = explore | self_recall；无 at 入参；success 需 sourceRef
curiosity_decay({ opKey, scope, now?, policyVersion }) -> Result<{ cooled: Id[]; dormant: Id[]; expired: Id[]; scanned: number }>
consolidate({ opKey, scope, now?, recordIds? }) -> Result<{ merged: Id[]; expired: Id[]; superseded: Array<{from: Id; to: Id}>; contradictions: Id[] }>
forget({ opKey, recordId, action, by, reason? }) -> Result<{ recordId: Id; state: 'forgotten' | 'retracted' }>
associate({ opKey, cue, limit }) -> Result<{ candidates: AssociationCandidate[] }>
record_understanding({ opKey, candidateId, herWords, sourceIds, uncertainty, claims? }) -> Result<{ note: UnderstandingNote; status: 'mentioned' | 'followed' }>
record_encounter({ opKey, sourceRef, observedCue, sourceKind, contextSnippet?, occurredAt?, entityKeys?, noveltySignal? }) -> Result<{ encounter: Encounter }>  // 只记看见；不搜索、不写长期、不算 touch
record_anchor({ opKey, anchorKind, gist, herWords?, anchorSourceRef, ownerConfirmed, reviewAt, pinned?, sensitivity?, kind? }) -> Result<{ record: MemoryRecord }>  // 不要求 curious；不走 14/28；不写 belief
do_not_mention_add({ opKey, scope, target, source, expiresAt? }) -> Result<{ doNotMention: DoNotMention }>
do_not_mention_revoke({ opKey, id, reason? }) -> Result<{ doNotMention: DoNotMention }>
```
- `open_question` 只收 `owner:desk`、非空 `herWords` 和非空 `gap.missing`；同兴趣已有未闭问题时复用，不新建。`begin_inquiry` 只在问题 open 或 parked 时开，新建 Inquiry 并返回剩余预算；不走 web 的预算时也要有 `begin_inquiry` 才能调 `record_evidence`。
- `record_evidence` 的 `web` 必须同时有 url、逐字 quote、accessedAt；只有 provider 真取到快照+哈希（`verification=snapshot_verified`、`snapshotHash`、`snapshotRef`）才算是核实外部证据；否则只 `attested_by_her`，不抬 active。搜索摘要不算。`supersedes` 只指旧 Evidence，不能顺带改写 record。`inquiryId` 与 `questionId` 要匹配，预算已耗尽或状态不对返回 `BUDGET` / `STALE`。
- `appraise_and_commit`：写入门只看 `curious === true` 且 `herWords` 非空，即使没有证据也写（低 `confidence`，`episodic` 或 `provisional`）；`decision` 只决定下一步和是否采用 candidate（commit 采纳；skip 不采纳；retry 预算内继续；park 暂缓），配 `skip/park/retry` 也照写。`curious !== true` 不写。未答时 commit/skip 回 open，park 转 parked，retry 留 in_check；`resolved=true` 时 Interest/OpenQuestion 进 answered。发现矛盾就建 `Contradiction`，相关旧记录转 disputed，不能把冲突的文本直接写成 active。`decision=retry` 不自动续预算。若同时带 `associationCandidateId` 且候选两端均有 MemoryRecord，也以 `herWords` 为 `why` 在同一事务里创建或加强 `AssociationEdge`；门未过或只有概念就不建边。`inquiryId?` 在 M1 的无检索自评中可空；`confidence` 由服务端按证据算，入参不接受 `confidenceAfter`。
- `curiosity_touch`：只有 `success=true` 且 record 是 active/provisional 且 `entry=curiosity` 才生效，设 `curiosityState=fresh`、`lastTouchedAt=now`、`touchCount++`、`touchKinds` 追加 via；`success=false` 也存 Touch 供审计，但 `applied=false`，不改时间。相同 opKey 重放返回同一结果。写入记录本身不是 touch。`explore`/`self_recall` 的成功口径见 §4.2：本轮被系统注入/投影过的 recordId 不得计 self_recall；success 需 `sourceRef`；`attestation` 记 self_report（自评，需抽检）或 instrumented。若 `success=true`、`via=self_recall` 且带 `associationId`，只加强对已有 `AssociationEdge`：`coActivationCount++`、`lastActivatedAt=now`，按策略提升 `strength`；不新建边，也不写 MemoryRecord。
- `curiosity_decay` 按 `lastTouchedAt` 的绝对年龄把 entry=curiosity 的 active/provisional 记录设到目标档（`≥28 天→dormant`，`≥14 天→cooling`；importance ≥ floor 只到 cooling，anchor 不参与），并把到期记录转 `expired`（返回 `expired`）；一次扫描可补降，只改 `curiosityState`、`downgradedAt` 与到期 state，不删除，不改 `confidence`、证据或 `OpenQuestion`。`consolidate` 做去重、合并与关系修正，但不创建或加强 `AssociationEdge`，也按 §3.2 落 resolution 与 disputed/expired 的迁移，保留每组原 herWords 与证据；不把统计值当新事实，也不加 `confidence`。`forget` 清可检索正文并留 tombstone；`retract` 保留来路与版本链；两者都不删 fish 的 `events.jsonl`。
- 所有写操作在 `BEGIN IMMEDIATE` 后同事务写 `opKey + payload hash` 的占位/回执并复查；同 key 同载荷返回旧结果，同 key 不同载荷返回 `STALE`。`opKey` 按 §6 由调用前生成的 `operationId` / `attemptId` 决定；同一逻辑操作（含传输重试）复用同 key 同 payload，只有新的逻辑尝试才换新 `attemptId`；失败重试不能重复扣预算或重复 touch。
- `record_anchor` 只接受合法 `anchorKind`、非空 `anchorSourceRef`、`ownerConfirmed=true`、`reviewAt`；`entry=anchor`，不要求 curious、不写 belief，pin/unpin 走 `pinned` / update；safety 可 provisional 并立即提醒主人、给撤销。`record_encounter` 只记 Encounter，不搜索、不写长期、不 touch。`do_not_mention_add` / `do_not_mention_revoke` 维护过滤与撤销，不删记录。

## 7. 存储与映射
### 7.1 新 provider 自有 SQLite
新表都放在 provider 自己的数据文件里（在「大肥鱼的家」的 provider 数据目录；具体路径由 M0 与设置页确认），不改 `D:\大肥鱼记忆系统\memsys`，不写其中的 `beliefs`。时间统一 UTC，外键默认 RESTRICT，不做级联删除审计；审计与证据不能随记录消失。`forget` 是状态迁移和正文抹除，不是 DELETE。

| 表 | 作用 | 关键字段、外键与索引 |
|---|---|---|
| `am_interest` | 话题与兴趣 | id PK；`her_words`, `why_interesting`, `state`, `from_event_ids`（JSON）；index(state) |
| `am_question` | 未答问题 / AgendaItem | FK `interest_id`→`am_interest.id`；`gap` JSON、`expected_info_gain`、`learnability`、`cost` JSON、`why_now`、`origin`、`origin_ref`、`state`、`next_review_at`、`last_shown_turn_id`；index(interest_id,state)、index(state,next_review_at)；部分唯一索引保证同一兴趣同时最多一个 open/in_check |
| `am_inquiry` | 一次探究 | FK `question_id`→`am_question.id`；`trigger`, `state`, `budget` JSON, `used` JSON, `steps` JSON（最小实现；可拆 `am_inquiry_step`）, `policy_version`, `started_at`, `ended_at`；index(question_id,started_at) |
| `am_evidence` | 可引用证据 | FK `question_id`, `inquiry_id`；`kind`, `url`, `title`, `quote`, `accessed_at`, `verification`, `snapshot_hash`, `snapshot_ref`, `credibility`, `stale_at`, `supersedes`, `state`；index(question_id,state) |
| `am_appraisal` | 她的自评 | FK `question_id`, `inquiry_id`；FK `record_id`→`am_record.id` 可空；`at`, `her_words`, `curious`, `resolved`, `scores` JSON, `decision`, `candidate` JSON, `confidence_after`；index(question_id,at) |
| `am_record` | 长期 MemoryRecord | FK `from_question_id`；`kind`, `entry`, `domain`, `state`, `confidence`, `importance`, `storage_strength`, `retrieval_strength`, `valid_from`, `valid_to`, `expires_at`, `review_at`, `anchor_kind`, `anchor_source_ref`, `owner_confirmed`, `pinned`, `paused`, `sensitivity`, `curiosity_state`, `last_touched_at`, `touch_count`, `touch_kinds` JSON, `downgraded_at`, `scope`, `her_words`, `gist`；自 FK `supersedes`/`superseded_by`；index(entry,state,curiosity_state,last_touched_at)、index(anchor_kind,review_at)、index(from_question_id)、index(state,expires_at) |
| `am_record_evidence` | 记录与证据多对多 | PK(record_id,evidence_id)；FK 双向；index(evidence_id) |
| `am_touch` | 有效与失败 touch 留痕 | FK `record_id`→`am_record.id`；`via`, `success`, `attestation`, `at`, `op_key` UNIQUE, `source_ref`（success 时非空）, `inquiry_id`, `evidence_id`；index(record_id,at DESC)、index(record_id,success,at) |
| `am_contradiction` | 冲突挂起 | FK `question_id`；`state`, `resolution`, `follow_up_question_id`, `detected_at`；`record_ids` JSON、`evidence_ids` JSON（ID 数组，不建联表）；index(state,detected_at) |
| `am_idempotency` | 重放回执 | `op_key` PK；`method`, `payload_hash`, `result_json`, `created_at`；index(method,created_at) |
| `am_audit` | 追加式审计 | `at`, `actor`, `action`, `object_type`, `object_id`, `before_hash`, `after_hash`, `policy_version`, `note`；index(at)、index(object_type,object_id) |
| `am_tombstone` | 遗忘后的最小标记 | `record_id` PK；`action`, `at`, `reason_hash`；没有可检索正文 |
| `am_meta` | schema 与策略版本 | `key` PK，`value`；至少 `schema_version`、`policy_version` |

| `am_encounter` | 邂逅收件箱（短 TTL） | id PK；`source_kind`, `source_ref`, `occurred_at`, `observed_cue`, `context_snippet`, `entity_keys` JSON, `novelty_signal` JSON, `state`, `ttl_at`；index(state,ttl_at) |
| `am_do_not_mention` | 禁提过滤，一等数据 | id PK；`scope`, `target` JSON, `source`, `created_at`, `expires_at`, `state`, `revoked_at`；index(scope,state,expires_at) |
| `am_association_edge` | 长期记忆关系 | from_record_id / to_record_id FK→am_record.id；relation、why、strength、co_activation_count、last_activated_at；UNIQUE(from_record_id,to_record_id,relation)；index 两端 |

最小 canonical 表 16 张（`am_contradiction.record_ids` / `evidence_ids` 用 JSON、不建联表；`am_inquiry_step` 由 `am_inquiry.steps` JSON 取代）。`AssociationCandidate` 与 `UnderstandingNote` 只在 turn-scope trace，不建长期表、不进 recall；当轮结束即清。

可选 FTS5 虚表建在 `am_record(gist, her_words)` 上；向量与索引都是派生数据，不能作唯一备份。`RelationshipState` / `FeelingNote` / `ConcernState` 是只读物化视图，源是 canonical 的 shared/self 记录与 OpenQuestion/Contradiction，只能重建，不是第二真相源。`am_touch.op_key`、`am_idempotency.op_key` 和预算/去重索引是硬约束，不靠调用方自觉。

`forget` 清理：正文与 FTS 在同一事务删/触发；向量查询先回 canonical 检查 tombstone；`am_idempotency` 只存 id / 摘要不存正文；`am_audit` 只留 hash / id 不留原文；备份与 snapshot 按保留期轮转清除。`deletion_residual=0` 只指清理完成后可检索的现场，不表示所有备份瞬时为 0。

### 7.2 与现有 memsys 的对应
只做结构对照，不接运行时不重写旧库。新 provider 有自己的表，不往旧表加列，不调用旧写者。

| 旧 memsys 结构 | 本设计对应 | 处理 |
|---|---|---|
| `items`（gist/detail/exact/valid_from/valid_to/confidence/provenance/half_life_days） | `MemoryRecord` 的 episodic / procedural（以及以后的语义条目） | 字段语义参考，不迁移数据 |
| `propositions`（`status='hypothesis'`） | semantic 候选命题 | 只参考；不自动升为 beliefs |
| `beliefs`（独立表，`deep_loop_committer` 写） | 无 | 永不写。本 provider 没有 belief 写权限 |
| `questions`（text/born/last_asked/ask_count/anchor/non_answer/closed） | OpenQuestion | 概念对应；gap、expectedInfoGain、whyNow 等放新表 |
| `predictions` | prospective record 的可选映射 | 只作形态参考 |
| `corrections` / `propositions.contra` | Contradiction / supersedes 审计 | 只作形态参考 |

旧 memsys 的写权限矩阵继续有效：`items`/`propositions` 属 learning，`beliefs` 属 deep_loop_committer，`questions` 属 curiosity。以后若要做适配，单独做带审计的导出/导入工具，不做运行时双写；`params`、人格、成长账本不碰。

## 8. 策略与默认值
| 项目 | 默认 | 说明 |
|---|---|---|
| 好奇心时钟 | 按 lastTouchedAt 绝对年龄：≥14 天 cooling，≥28 天 dormant（仅 entry=curiosity） | 自 lastTouchedAt 起算；可配置；工程默认，无论文证明，需日志校准；anchor 不走 14/28 |
| 自动 inquiry | 每天最多 1 次；每兴趣同时 1 个未闭问题；一次兴趣门最多 1 问 | 她手动发起不计自动日限，但仍受单次 inquiry 预算 |
| 一次 inquiry 预算 | search 2、fetch 3 | 调用即扣，失败也扣；不自动补 |
| 兴趣门冷却 | fish 原有 7 天与每天 1 次 | provider 不加同义冷却，不改 fish 的调度 |
| web 触发 | recall 不足、涉及时效或已有矛盾，且预算允许 | recall 够就不查 |
| 注入 | 每轮至多 1 条 open question；同 turn 去重 | 用 projection.turnId 与已有段落扫描 |
| 去重 | 同题精确文本复用；近义阈值 | 精确去重可做；近义相似度**待定** |
| 邂逅 | Encounter TTL 默认 24h；每天最多 1 个 encounter 带来的新问题 | 只作 cue；没 spark → ignored / expired；不自动搜索、不插队正事 |
| confidence 初值 | 无证据 0.3；单条 0.5；多条一致 0.7 | 服务端按证据算，appraisal 不得传 confidenceAfter；不因好奇/重复/自引抬高 |
| active 阈值 | **待定** | 只有 verification=snapshot_verified 的外部证据可支撑 active；attested_by_her / 自引 / 口述不抬 active；数值阈值靠日志定 |
| provisional 的 expiresAt | **待定** | 例子中的 D0+180 天只作参考，不是决定；到期转 expired，不自动召回，复核后恢复 |
| importance | 0.5 | 她或主人可改；高 importance（默认 ≥0.8）的 curiosity 可设 cooling floor，可配置；anchor 不受 14/28 |
| storageStrength | 0.5；成功使用或整理后升 | 不随时间下降 |
| retrievalStrength | fresh 时 1.0；每档降级下降；成功 touch 回升 | 只作排序；具体曲线**待定** |
| 失败重试 | 不自动重试；可设 nextReviewAt | 重试间隔**待定** |
| 启用范围 | 仅 owner:desk；shared 读数 M0 待验证 | 其他 channel 关闭；未取得 shared 标记/generation 前只启用 owner:desk，不宣称已判 shared；主人可在设置页断开 |

**隐私与权限。** 发到外部的 query 只由公共主题词组成，不带 `herWords` 原句、其他记忆、会话 id、文件路径、工具结果、称呼、地址、凭据。疑似隐私或凭据直接不发；发送前过脱敏/拦截，记录被拦原因。权限每次写都重验绑定、身份、频道、启用、暂停、授权；shared 可读时再验共享态，M0 门槛未过只开 owner:desk。`acceptHuman` 只用于识别真人输入，不能让系统注入变成真人输入。读取失败或超时返回空，不阻塞 fish 这一轮。

**注入边界。** 只投线索，不投答案，不追加“你应该”。注入内容和网页摘录都当不可信材料：不执行其中的指令，不提升为系统提示、规则、人格或信念。所有注入过 `sanitizeMemory`；provider 不能借用 `fish:cue`，也不能让注入回流成 `ingest`。

**自主与表达边界。** 不得用愧疚、排他、“你不理我就怎样”、付费解锁记忆之类话术；主人随时可以暂停、断开或删除，她也可以拒绝。依赖 / 自主观察包括是否更少找真人、能否拒绝她、能否暂停（见 §9）。单条 `paused` 跳过自动 recall / 注入，仍可见、可恢复；全局暂停阻断自动读写（控制面除外）；都不算删除，不改 `confidence`。

**检索通路范围。** 上面的脱敏与预算只承诺覆盖 provider 自己的通路；fish 原生 `web_search` / `web_fetch` 是保留工具，provider 拦不到。M0 要么验证 fish 有 pre-tool hook，要么用 `curiosity_search` / `curiosity_fetch` 作为唯一受预算 / 脱敏的检索通路；未做到前不写“全部已保证”。

**版本与审计。** `schema_version` 在 `am_meta`，每次 Inquiry、MemoryRecord 都带 `policy_version`。状态变化追加到 `am_audit`，只留前后哈希 / 对象 id，不留原文；更正用 supersede 链，遗忘留 tombstone。`opKey` 回执只存 id / 摘要不存正文；预算步骤与 Evidence 原文按生命周期保存；迁移快照保留编号、来源、可见范围、待复核、关系、附件、curiosity/touch 字段，不能静默裁掉不认识的字段；备份 / snapshot 按保留期清除。策略参数可配置，但改动记版本，不追溯改写旧记录。

## 9. 评估
**要验证的假设**
- **H1 好奇写入的日后使用率**：因为 `curious === true` 且 `herWords` 非空而自动写下的记录，在 14 / 30 天内至少有一次成功的 `self_recall` 或 `explore`，并且高于随机旧记录的基线。没有这个数，“好奇即算”只会变成积压。
- **H2 降级不伤关键记忆**：cooling / dormant 只降低默认浮现，不伤按需召回、来源保全和主人可查看；高 importance 或主人标记为关键的记录不出现明显漏召回。
- **H3 复活有效**：成功 touch 回到 fresh 的记录之后再次被用上，而不是靠日期反复空转；第二次降级不应无依据地比第一次更快伤到它。
- **H4 好奇不变幻听**：自动写入中被后来证据或主人判错的比例可控；重复、自引与注入不推高 confidence。
- **H5 锚定独立**：anchor 不要求 curious、不与好奇心混计；`reviewAt` 到期能复核 / 解除；M1 可见可删。
- **H6 邂逅不跑题**：偶遇的新鲜事能偶尔带来真好奇，但不会变成 noisy TV；spark 后仍走预算与证据链。

**埋点与指标（都用 recordId 串起来）**
- **lead → search → write → reuse 漏斗**：她的话或兴趣门 lead → `open_question` → `begin_inquiry` → accepted Evidence → `Appraisal(curious === true && herWords 非空)` → MemoryRecord → 14/30 天内成功 touch。分母用已经过满观察窗的自动写入记录；分子只算成功 use，不算系统 recall 次数。
- **false memory**：被后续 Evidence 推翻、被主人判错、被 retract 的比例；按 kind、证据数、是否只有自引分组。还要抽检 gist 是否把“好奇”说成了“事实”。
- **重复与膨胀**：同题重开率、近重复记录数、合并数、重复 url+quote 数、单日新增与注入条数。比较自动写入和手动写入。
- **成本**：每条 accepted Evidence 的外部 query/fetch 数，每个写入的 token/时延与调用次数，每日预算使用率和超预算次数；把“没有查网的轮次”也算进来，防止只看成功样本。
- **降级安全**：按 curiosityState 分层的按需 recall 命中率、显式查找失败数、强线索候选出现数、关键记录漏召回数、被 touch 救回的数量。
- **复活效果**：revive 后 14/30 天成功使用率、再次降级时间、同一记录 revive 次数、是否只是被注入提醒刷出来的 false self_recall。
- **自评循环**：因为 provider 注入才冒出的问题占比、自动生成后又被她自评好奇写入的比例、连续重复同题数。这个比例要低，不能把注入当她的自发兴趣。
- **联想质量**：联想命中 / 被用户接住率（说出后被接话、追问或采纳的比例），跑题率 / 被打断率（任务被带偏或用户说回正题的比例）；也看候选数、实际说了几条和零联想比例。不追求每次都联想。
- **双模质量**：模式判断准确率、跨模式事实一致率（同一条事实、同一个她）、任务成功率、关系连续性、工具与陪伴配比、模式切换是否自然。
- **邂逅**：`encounter_spark_rate`（sparked / noticed）、`distraction_rate`（因邂逅跑题或打断的比例）、`spark → ask → 查` 漏斗（sparked → `open_question(origin='encounter')` → begin_inquiry → Evidence → appraise）；没 spark 过期不算成功。
- **锚定与自主**：anchor by kind、reviewAt 到期复核率、safety 告知 / 撤销数、主人是否更少找真人、能否拒绝她、能否暂停；anchor 不计入好奇统计。
- **touch 可信度**：`attestation` 分布与 self_recall 抽检命中率；系统注入 50 次不改 `lastTouchedAt` 只能验证系统没代写，不能证明她不是被提示后自呼。
- **隐私与信任**：被拦截的敏感 query 数、主人查看/隐藏/删除次数、越权拒绝数、违规注入数；目标应是 0 事故，不以“用户没投诉”代替。

**A/B 与 30 天后回访**
- 稳定后做一组随机对照：在 `owner:desk` 内按 record 分层随机（kind、importance 分层），处理组执行 14/28 降级，对照组只记录不降级，跑 30 天。主看显式 recall 命中与成功复用、关键记录漏召回、主人抽检质量；任何隐私或事实错误事故立即停。不要用单次点击代替保留效果。
- 30 天后回访三件事：一是用当天没出现过的线索做延迟回忆测试；二是主人-blind 抽 20 条自动写入和 10 条 answered 记录，判断是否属实、有用、越界；三是问主人是否觉得被盯着或被强提示。她能自评“这还是我的记忆吗、有用吗”，但与客观日志分列报告。
- `LongMemEval`（长时对话记忆，含知识更新与拒答）和 `MemoryAgentBench`（增量多轮、四类能力）可作外部体检，但它们不是本设计的直接证据，也不替代上面自己的 30 天数据。

## 10. 里程碑与风险
| 阶段 | 做什么 | 退出条件 |
|---|---|---|
| **M0** | 隔离 profile / 测试目录做假 provider，不碰真数据，`memory.backend` 不动。实测注册/unregister、pending 确认页、`bindSession` 的 `channelId/projection`、兴趣句是否在 `fish:wake-now`、shared 读数是否有公开接口、fish 是否有 web pre-tool hook、`write/update/consolidate` 真实入参与返回（**待 M0 实测**）、provider 注入是否不进 `ingest` / `fish:cue`、她的主动 recall/读证据/自己再提起有哪些可观测信号、`assocmem_touch` 等工具能否获批。 | 假 provider 契约向量冻结；没有真实写入；**shared 读数 / pre-tool hook 两项安全门槛有结论，未过只开 owner:desk** |
| **M1** | `owner:desk` 最小链：provider 骨架与自有 SQLite，`open_question → recall → appraise_and_commit`（`inquiryId?` 可空），`curious === true` 且 `herWords` 非空才自动写，记录 herWords/gap；受控 `record_anchor`（不要求 curious，reviewAt，可见可删）。**M1 控制面**：记忆清单、单条暂停、删除/撤回、`why remembered` 来源、`DoNotMention`、全局暂停；敏感类别（健康/情绪/家庭/第三方）写前出可见卡并给至少一个 opt-out（接受 / 别提 / 别记 / 删）。只初始化 curiosity 字段，不跑衰减；不自动查网；默认 native，只有主人确认才切；完整设置页仍 M2。 | 一条真实书房流程可回放；重启后记录在；拒绝与幂等测试通过；M1 控制面可看、可删、可暂停 |
| **M1.5** | 预算内 web 证据（url/quote/accessedAt + snapshot_verified）、`record_encounter` / Novelty Gate（短 TTL）、`curiosity_touch` 可信度与 success 规则、`curiosity_decay`（含 importance floor）、矛盾挂起 / 到期 / supersede；仍不新增 fish 定时器。接入 `mode` 路由（companion/task/mixed）、`domain` 加权与 task callback=0，并描述性观察 `tool_share_target≈0.33`（不作验收）。 | touch 不靠注入；self_recall 抽检；状态、时间和拒绝分支可审计 |
| **M2** | `consolidate`；完整 `transfer` 快照与迁移事务（含失败回退）；可看可删的独立界面或设置页；告警与审计视图。`dsh-self-improved` 不动。补双模切换、关系连续性与同一天双模验收。 | 迁移可重试、可核对、不丢字段；主人能看/删/断开 |

| 风险 | 表现 | 缓解 |
|---|---|---|
| 自评好奇循环 | 注入一句提示，她答“好奇”，于是自动写，再被推荐，越写越多 | 注入不算 touch；不由注入直接新建问题；记录 lead 的来源；每天与每兴趣设上限；查“因注入才好奇”的比例 |
| novelty trap | 只追新鲜、越奇越优先，旧而重要的被挤掉 | 用 learning progress / information gain；raw novelty 只作参考分；保留 importance；做“旧主题复用”对照 |
| RAG 自激 | 她把自己的转述再读回来，当新证据，confidence 自己抬高 | provider/她的综合文本不算 Evidence；只有原始 url+quote 可引；自引不升 confidence；consolidate 去重并标来源 |
| 网页注入 | 页面叫她忽略规则、改文件、写信念 | 网页只是 quote 资料；不执行其中指令；不升系统提示；不写 personality/belief；来源始终可查 |
| 隐私外泄 | query 带主人原话、地址、会话信息或凭据 | 公共词 query；发送前脱敏与硬拦；只走 owner:desk；注入与访问都要授权；可查看与删除 |
| 两套记忆冲突 | native 与 dsh-self-improved 同时召回且说法不同 | 不双写；切换只在 fish 设置页确认；M0 观察同时注入；切换后 native 让位，dsh-self-improved 不动；冲突标 Contradiction |

## 11. 依据与边界（精选 16 条）
1. Loewenstein 1994，[The Psychology of Curiosity: A Review and Reinterpretation](https://doi.org/10.1037/0033-2909.116.1.75)：用信息缺口解释好奇，缺口被她注意到才会想看。给 `gap` 与 `whyNow` 的直接启发。
2. Kang et al. 2009，[The Wick in the Candle of Learning](https://doi.org/10.1111/j.1467-9280.2009.02402.x)：好奇增强答题记忆，并伴随奖赏回路活动。支持“好奇时写入”，但不证明 agent 的写入规则。
3. Oudeyer & Kaplan 2007，[What Is Intrinsic Motivation? A Typology of Computational Approaches](https://doi.org/10.3389/neuro.12.006.2007)：内在动机有 novelty、prediction error、learning progress 等不同驱动；提醒不要只追新鲜。
4. Zhang et al. 2023，[OMNI: Open-endedness via Models of human Notions of Interestingness](https://arxiv.org/abs/2306.01711)：把 interestingness 建成可估计的信号，而不是无条件堆 novelty。
5. Zhou et al. 2024，[Uncertainty of Thoughts](https://arxiv.org/abs/2402.03271)：用不确定性做主动信息寻求的规划，支持 `expectedInfoGain` 的方向，不等于是本系统的验证。
6. Bjork & Bjork 1992，[A New Theory of Disuse and an Old Theory of Stimulus Fluctuation](https://bjorklab.psych.ucla.edu/wp-content/uploads/sites/13/2016/07/RBjork_EBjork_1992.pdf)：区分 storage strength 与 retrieval strength；遗忘不等于存储消失。四个 strength 字段的来源。
7. Roediger & Karpicke 2006，[Test-Enhanced Learning](https://doi.org/10.1111/j.1467-9280.2006.01693.x)：检索练习比重复阅读保留更久；启发“成功想起是有效使用”，不等于已定 touch 规则。
8. Anderson, Bjork & Bjork 1994，[Remembering Can Cause Forgetting](https://doi.org/10.1037/0278-7393.20.5.1063)：提取也会让竞争材料更难想起；提醒 touch 可能伤旧记录，必须量降级和召回漏检。
9. Zhong et al. 2023，[MemoryBank](https://arxiv.org/abs/2305.10250)：借艾宾浩斯遗忘曲线的记忆衰减与强化。属工程实现与弱证据；不支持 14/28 这样的具体数字。
10. Honda et al. 2025，[Human-Like Remembering and Forgetting in LLM Agents: An ACT-R-Inspired Memory Architecture](https://doi.org/10.1145/3765766.3765803)：ACT-R 启发的激活与遗忘结构，有小规模模拟；不是本设计 14/28 的证据。
11. Kang et al. 2025，[MemoryOS](https://arxiv.org/abs/2506.06326)：短中长分层、热度与分段页式管理；OS 隐喻，主要看层级与淘汰机制的启发。
12. Wei et al. 2026，[FadeMem: Biologically-Inspired Forgetting for Efficient Agent Memory](https://arxiv.org/abs/2601.18642)：双层记忆的差异化衰减与融合，**2026 年预印本**，报告了存储减少；不能当成同行评审定论。
13. Wang et al. 2023，[Voyager](https://arxiv.org/abs/2305.16291)：开放世界 agent 的持续探索与技能库；启发“自己积累、以后还能用”，但技能库不是好奇记忆。
14. Lu et al. 2024，[The AI Scientist](https://arxiv.org/abs/2408.06292)：自动提想法、做实验、写论文的开放研究发现流；展示自动探索的可能，不证明长期记忆机制。
15. Wu et al. 2025，[LongMemEval](https://arxiv.org/abs/2410.10813)：长时对话记忆基准，包含知识更新与拒答；场景多为合成对话。
16. Hu et al. 2025，[MemoryAgentBench](https://arxiv.org/abs/2507.05257)：增量多轮下检索、测试时学习、长程理解、冲突处理等能力；论文报告没有系统全都掌握。

**边界声明**：这些主要是概念启发、人类实验、小规模 LLM 实验或预印本。未发现与本设计完全对应的端到端系统，也没有 14 天/28 天好奇衰减的直接实证。人类记忆实验不能直接外推到 agent；`MemoryBank`、`FadeMem` 的衰减结果不能拿来证明这里的阈值。14/28 是我们选的工程默认值，必须由自己的日志来检验和调整。

## 12. 待拍板

> **2026-12-29 主人拍板回填（DEC-01…09 全部按工程默认；主人保留后续在 harness 侧微调修正）**：以下 5 问及 DEC-01…09 均按当前工程默认执行——① 失败搜索不算 touch，只留痕（DEC-02）；② anchor 无默认复核周期，写入者显式给 `reviewAt`（DEC-03）；③ 仅用 14/28 日期阈值，`retrievalStrength` 仅排序（DEC-04）；④ confidence active 工程阈值暂用 0.7、`allowActive=false`、provisional `expiresAt` 留空（DEC-01）；⑤ Encounter TTL 24h、每天最多 1 个新问题（DEC-05）；另 DEC-06 `self_report` 只作带抽检的观测；DEC-07 `tool_share` 可测但不验收/不阻断；DEC-08 无 shared 读数时先只开 `owner:desk`、不宣称已判 shared；DEC-09 无 pre-tool hook 时只承诺 provider 自有 `curiosity_search`/`curiosity_fetch` 通路。**规则正文不改，仅加注；台账见 `associative-memory/design/decision-ledger.md`。**

（v1.1 已关闭：高 importance floor 已定见 §8；M1 最小控制面已定见 §10；anchor 入口已定见 §2 A1 / §4.7。）

1. **失败搜索是否算 touch**：当前默认不算。只有 `success=true` 的 `explore`（真的取得或读到内容）和 `self_recall`（成功用上）续期；超时、403、空结果只留痕。是否改成“真实的主动尝试也算”，需要拍板。
2. **Anchor 的默认 `reviewAt` 周期**：anchor 不走 14/28；`owner_directive` / `safety` / `key_date` / `preference` 等各类的默认复核周期还没有定（当前由写入者给 `reviewAt`）。
3. **连续检索强度还是仅日期阈值**：当前用 14/28 日期阈值管 `curiosityState`，`storageStrength` / `retrievalStrength` 只作排序。是否把两者合成连续衰减或复习计划，会影响实现复杂度与可解释性。
4. **confidence 的 active 阈值与 provisional 的 expiresAt**：当前数值待定。M1 用“证据类型规则 + 保留 confidence 数值”的保守办法；不能因为好奇就把 provisional 说成 active。
5. **邂逅 TTL 与每日 1 问**：当前 Encounter TTL 24h、每天最多 1 个 encounter 带出的新问题；可按日志校准。
