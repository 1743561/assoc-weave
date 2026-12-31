# fish 记忆接口草案 v0.2

> **v0.2 changelog（用户补规则）**：写入门槛改为「好奇即算」（取消数值兴趣阈值）；新增 `fresh → cooling → dormant` 好奇心状态、`curiosity_touch` / `curiosity_decay` 与 touch 口径；更新状态机、实现顺序和待拍板问题。v0.1 原文件保留。

> 讨论稿：只定接口，不实现、不改任何插件/配置/数据库。基线：DSH 0.3.0-rc.2，`DSH_PROFILE=desktop`，fish `@ssamurias/dsh-fish` 1.3.5（本地改过，不改它）；当前 `memory.backend = native`。
> 记号：`FISH` = `C:\Users\admin\.dsh\profiles\desktop\node_modules\@ssamurias\dsh-fish`；`PROTO` = `FISH\docs\记忆后端协议.md`；`MP` = `FISH\lib\memory-provider.js`；`MC` = `FISH\lib\memory-contract.js`；`PROJ` = `FISH\lib\projection.js`；`INT` = `FISH\lib\interest.js`；`TX` = `FISH\lib\memory-transaction.js`；`MEM` = `D:\Associative Memory\memsys\store.py`；`MIND` = `D:\Associative Memory\memsys\mind.py`。短名 `xxx.js:行` 均指 `FISH\lib\xxx.js`。行号按 fish 1.3.5 核对。内部文件只作本稿证据：实现只依赖 `@ssamurias/dsh-fish/memory` 公开入口、`fishMemory` 服务与 descriptor，不 import `FISH\lib\*`。

## 1. 目标 / 非目标 / 已定决策

**一句总图**：fish 的兴趣门叫醒她 → provider 只为这一个兴趣开一个问题 → 先查自己的记忆 → 必要时少量查网 → 她自评好奇并写下 `herWords` → 好奇即自动写进长期记忆 → 以后 recall / consolidate / 好奇心按 `fresh→cooling→dormant` 降级 / 遗忘。fish 管「她是谁、何时想、能看什么」，provider 管「记住什么、为什么记、以后怎么取」。

- **目标**：给「兴趣 → 探究 → 长期记忆」定一份能先讨论、再实现的接口；第一版只做主人书房里的、可追溯、可撤回的长期记忆。
- **非目标**：不改 fish、不新增 fish 定时器、不碰 `events.jsonl` / 人格 / 身份 / 成长账本；不把兴趣或网页自动变成信念、人格、价值观；不接 `D:\Associative Memory` 的运行时，只参考它的 schema；不做开放域爬虫。
- **已定（用户回答）**：① 仍在设计，先定接口；② 第一版走 `fishMemory` 官方后端，即 `dsh.memory-integration` v1 provider（不私改 fish 内置记忆）；③ 写入边界＝「她判定有兴趣就自动进长期记忆」，不逐条等主人确认，但见 §7 的护栏；④（v0.2 新规则）**好奇即算**——不设数值兴趣阈值，她自评好奇并写下 `herWords` 就写入长期；之后没有主动 touch，按 `fresh → cooling → dormant` 自动降级（不自动删除）。

## 2. 领域对象（提案；不是 fish 现有字段）

```ts
type Id = string
type Time = string // ISO-8601；原始事件缺时间就留空，不补假时间
type TouchKind = 'explore' | 'self_recall' | 'reencounter'
type CuriosityState = 'fresh' | 'cooling' | 'dormant'

interface Interest {
  id: Id
  herWords: string                    // 她自己的原话，不改写成主题标签
  fromEventIds: Id[]                  // fish 事件编号，只作来源，不是 mem-* 编号
  whyInteresting: string              // 她为什么觉得有趣，用她的话；不是向量标签或侧写
  state: 'seen' | 'open' | 'dormant' | 'retired'
  seenAt: Time
}

interface OpenQuestion {
  id: Id; interestId: Id
  text: string                        // 可检索的问题；只是问题，不是结论
  herWords: string
  state: 'open' | 'in_check' | 'parked' | 'answered' | 'retired'
  createdAt: Time; askCount: number
  lastShownTurnId?: string            // 去重；turnId 来自 projection
  nextReviewAt?: Time
}

interface Inquiry {                   // 一次 SearchRun，一份稳定 id
  id: Id; questionId: Id
  trigger: 'interest-gate' | 'manual' | 'revisit'
  state: 'created' | 'recalling' | 'looking' | 'ready' | 'done' | 'failed'
  startedAt: Time; endedAt?: Time
  budget: { search: number; fetch: number }
  steps: Array<{ kind: 'recall' | 'web_search' | 'web_fetch'; query: string; at: Time; ok: boolean }>
}

interface Evidence {
  id: Id; questionId: Id
  kind: 'memory' | 'said' | 'web' | 'tool'
  url?: string; title?: string         // web 必须 url；内部来源另记 eventId / recordId
  quote: string                       // 逐字原文；网页至少一句，缺引文不算证据
  accessedAt: Time                    // web 抓取时记录；没有访问时间不进证据
  credibility: number                 // 0..1，她的评估，不是事实
  staleAt?: Time; supersedes?: Id
  state: 'active' | 'stale' | 'retracted'
}

interface Appraisal {
  id: Id; questionId: Id; inquiryId: Id; at: Time
  herWords: string                    // 她的好奇 / 无趣原话；写入必须有
  curious: boolean                    // 她自评好奇；true 且 herWords 非空即可写；无阈值
  scores: { useful?: number; novel?: number; credible?: number } // 仅供置信/排序参考，不设门槛
  decision: 'commit' | 'skip' | 'retry' | 'park'
  confidenceAfter: number
  source: 'her-self-report'           // 她对自己说的，不是外部事实裁决
}

interface MemoryRecord {
  id: Id                              // 不透明稳定 id；不能当 fish 成长事件引用
  kind: 'episodic' | 'semantic' | 'procedural' | 'prospective'
  gist: string
  herWords: string                    // 「为什么记」；缺她的话就不能自动写
  fromQuestionId?: Id
  evidenceIds: Id[]                   // 外部 url/quote/accessedAt/credibility 都在 Evidence
  confidence: number                  // 0..1；由证据定，不由「好奇」抬高
  validFrom: Time; validTo?: Time; expiresAt?: Time
  supersedes?: Id; supersededBy?: Id  // 替代不删旧账，旧记录标 superseded
  state: 'provisional' | 'active' | 'disputed' | 'superseded' | 'retracted' | 'forgotten'
  scope: 'owner:desk'                 // v0.2 默认只在主人书房召回
  propositionId?: Id                  // 以后可映射 memsys propositions；没有 beliefId
  curiosityState: CuriosityState      // 初始 fresh；由 curiosity_decay 推进（v0.2）
  lastTouchedAt: Time                 // 初始 = 写入时；只被 curiosity_touch 改
  touchCount: number                  // 初始 0；写入本身不算 touch
  touchKinds: TouchKind[]             // 生效过的 via 历史；初始 []
  downgradedAt?: Time                 // 最近一次降级的时刻
}

interface Contradiction {
  id: Id; recordIds: Id[]; evidenceIds: Id[]
  detectedAt: Time; state: 'open' | 'resolved' | 'dismissed'
  resolution?: 'superseded' | 'provisional' | 'retracted' | 'needs_more'
  followUpQuestionId?: Id             // 只挂起相关记录，不是信念，也不写 beliefs
}
```

**好奇心状态与衰减（采用两段式，不另提替代方案）**：写入即 `fresh` →（14 天无生效 touch）`cooling`（降低检索/主动浮现优先级）→（再 14 天）`dormant`（默认不召回但保留，强线索或她自己再想起可唤回）；**永不自动删除**。**好奇心字段与三者的关系**：`curiosityState, lastTouchedAt, touchCount, touchKinds, downgradedAt` 只挂在 `MemoryRecord`（长期好奇的载体）。`Appraisal` 是一次自评事件，只记 `curious` 与 `herWords`，不拥有时钟；`OpenQuestion` 只保留问题的生命周期（`open/in_check/parked/answered/retired`），以 `MemoryRecord.fromQuestionId` 与记录相连，不复制第二套时钟，也不因记录降级被删。写入时 `curiosityState='fresh'`、`lastTouchedAt=写入时刻`、`touchCount=0`、`touchKinds=[]`——写入本身不是她的 touch。衰减只改这组字段，不自动改 `confidence` 或真值。

**与用户 memsys 的对应（形态参考，不接运行时）**：`episodic` ↔ `items`（`gist/detail/exact/valid_from/valid_to/confidence/provenance/half_life_days`，`MEM:9-32`）；`semantic` ↔ `propositions`（初始仍应是 `status='hypothesis'` 的候选，`MEM:33-48`），**不等于 `beliefs`**（后者有独立表、`deep_loop_committer` 写者，`MEM:49-60,98-106`）；`procedural` 在 memsys 没有专表，可暂以 `items.kind='procedure'` 扩展或只留 provider 内部；`prospective` 视语义落 `questions`（未闭合的挂记，`MEM:77-86`）或 `predictions`；`Contradiction` 可参考 `propositions.contra` 与 `corrections`，本稿不直接写 memsys `beliefs`。

**自动写入的边界**：自动只创建/更新 `MemoryRecord`、`Evidence`、`Appraisal`、`Contradiction`。即使 `kind='semantic'`，也只是待检验的命题；`propositionId` / `beliefId` 的晋升不在 v0.2。memsys 自己也要 `induction_ok`（3 次、2 类来源、跨 ≥3 天）和 `can_promote`（`MIND:5-7,43-50`）才谈信念；这里不调用。

## 3. 状态机

| 状态 | 进入条件 | 动作 → 退出 | 失败 / 不写分支 |
| --- | --- | --- | --- |
| **G 兴趣门（fish 已有）** | `proactive.interestGate === true`；drive `value >= 0.9`；最近主题 `hits >= 3`；7 天内没为它起过；当天未起过（`INT:153-180`） | `interestGateOf` 返回 `ok:true,topic,label`；scheduler 投递成功后才写 `meta interest-turn:`（`scheduler.js:735-750,874-877`） | 任一不满足 → 这一拍不开始；只有 why 进日志，不建问、不写记忆。 |
| **Q 只开一个问题** | G 为真的 `owner:desk` 轮次；projection 中出现那条兴趣句（见 §6）；没有同题 open question | `open_question` → 至多 1 个 `OpenQuestion(state='open')`，每兴趣同时一个 | 重复 → 返回已有；非书房 / 群 / 访客 / 无她原话 → 不建；额度或冷却未到 → `parked`，不建 |
| **R 先查自己的记忆** | Q 已 open，`begin_inquiry` | `recall`：线索 = 她原话、实体、时间窗；够答 → 自评；不足 → 可选 W；完全无 → W 或 park | recall 报错/超时 → 最多重试一次或 park；没有命中**不**等于事实为假，也不能凭空写“事实” |
| **W 可选 web 查** | recall 仍缺、涉及时效/矛盾，且预算与冷却允许；query 已去掉主人隐私 | 每次真实抓取 → `record_evidence(url,quote,accessedAt)`；新证据进自评 | 不必要 → 直接自评；超预算/冷却 → 跳过；查不到、超时、403 → 无新证据 → 不写事实记录，可把问题 park 并设 `nextReviewAt` |
| **A 自评** | 已有内部或网页证据（也可以是 0 条） | 她只给 `curious`、`herWords`（可附 `useful/novel/credible` 参考）→ `commit / skip / retry / park` | `curious=false` 或无 `herWords` → skip，不写；没有数值阈值；证据不足 → 低 confidence 的 provisional（或留问题），不能冒充核实事实；预算未尽才 retry |
| **M 自动写长期** | `Appraisal.decision='commit'` 且 `curious===true`、`herWords` 非空（无其他门槛） | `appraise_and_commit` → 写 `MemoryRecord`（provisional 或 active；`curiosityState='fresh'`、`lastTouchedAt=写入时`、`touchCount=0`）+ 证据链；`OpenQuestion` 保持自己的状态 | 未解矛盾 → 记录 `disputed` + 建 `Contradiction`，不进 belief、不覆盖旧记录；外部主张无 url/quote/accessedAt → 拒绝写成事实 |
| **C 好奇心时钟（v0.2）** | M 写入后为 `fresh`，`lastTouchedAt` 从写入时起算 | `curiosity_touch`（仅 `explore`/`self_recall`）→ `fresh` 重置；`curiosity_decay`：14 天无生效 touch → `cooling`，再 14 天 → `dormant`；`downgradedAt` 记最近一次降级 | cooling 降低检索/主动浮现优先级；dormant 默认不召回但保留，强线索或她自己再想起可唤回；注入、自动浮现、被动路过不算 touch；不自动删除、不改 confidence/真值 |
| **L 之后** | 以后任何需要回忆的主轮，或 provider 自己的整理 | `recall` 按 `curiosityState` 给优先级（cooling 降权，dormant 默认不召回），provisional 标低可信并给来路；`consolidate` 去重、过期、合并、supersede；`forget/retract`；`curiosity_touch`/`curiosity_decay` | 过期不得当现在事实说；forgotten/retracted 不召回；检索失败返回空，不阻塞 fish 这一轮 |

**这些情况不写**：兴趣门没开；非 `owner:desk`、群房、访客或共享态未过；没有她自己的话；自评不是好奇（`curious=false`）；网页只有搜索片段、没有 url+逐字引文+访问时间；未解矛盾只挂起不写 active；含凭据或主人隐私的查询/内容。**「好奇即算」不是「好奇就写事实」**：好奇只决定“值得自动记”，下面 §7 决定“记成什么、多可信、什么时候降级或该忘”。

## 4. 外部接口：fishMemory 的真实契约

> 依据：`PROTO:51-126`、`MC:4-18`、`MP:47-61,241-267,320-355,409-421,444-559`。**协议正文优先（以协议为准）**；标「调用点形状」的是 fish 1.3.5 实际读的字段，协议未逐字段列出全部 schema，M0 要再和协议核对。

### 4.1 发现、manifest、确认与授权

- 可选服务目录是 `fishMemory`，由 fish 提供 `{manifest:{protocol:'dsh.memory-integration',version:1,consumer:'dsh-fish'}, registerProvider, list}`（`MP:508-512`）。提供者用 `ctx.inject(['fishMemory'], …)` 取到目录，核对 `manifest.protocol` 后 `directory.registerProvider(provider)`；它是 unregister，随 `scope.effect` 释放（`PROTO:51-60`）。fish 也能反向发现 `memoryIntegration` 服务（`PROTO:62`）。
- `provider.manifest` 必须声明：`protocol:'dsh.memory-integration'`、`version:1`、唯一 `provider`、稳定 `backend`、`label`、`capabilities`、仅私有记忆工具的 `tools`（`PROTO:62,64`）。`providerId = manifest.backend || manifest.provider`，须匹配 `^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$` 且大小写不敏感地不等于 `native/fish`（`MC:11-18`）；还要 `typeof service.registerConsumer === 'function'`。
- `capabilities` 必须**全部**包含 `MEMORY_CAPABILITIES`：`managed-library, session-binding, factual-policy, recall, read, write, update, projection, human-inbound, consolidation, disconnect, portable-transfer`（`MC:7-10,17`）；fish 校验整个集合，不按插件名分支（`PROTO:62`）。
- `manifest.tools` 只收私有记忆工具。名字须匹配 `^[a-zA-Z0-9_]{1,48}$`，并排除 fish 的 `her_/growth_/bili_/ask_`、`ops_`、`bash` `shell` `exec` `run_` `computer_` `powershell` `cmd` `terminal` `python` `node` `read_` `write_` `edit_` `apply_` `web_` `browser` `open_url` 等（`memory-events.js:28-35`，另见 `MP:28-33`）。**真正授权是主人在 fish 设置页确认时看到的工具快照**，写入 `config.memory.approvedTools`；后端之后再声明新名字不会自动放行（`PROTO:64`，`MP:191-217`）。
- **连接只能主人确认**：provider 只能调 `descriptor.requestConnection({enabled})` 登记申请（目标、备份目录、要放行的工具），fish 在设置页展示；`descriptor.setEnabled(value)` 只是当前事务回执或重复同步，事务外不能开关，不能迁移（`PROTO:72,74`，`MP:251-280,454-477`）。`enabled:false` 只有当前后端可申请断开。暂停迁移期间 `descriptor.sessions()` 返回空；提交并解冻后才恢复（`PROTO:78`）。

### 4.2 provider 实现：`registerConsumer(descriptor) → handle`

fish 传给 provider 的 descriptor（`MP:454-477`；`PROTO:66-80`）含：`protocol, versionRange:1, id, label, version, ownerId, requires, isEnabled(), isPaused(), setEnabled(value), ownsSession, requestConnection(options), transferStatus(), sessionContext(sessionId), beforeMemoryStep(payload), contextForStep(payload), sanitizeMemory(text), acceptHuman(message, sessionId?), sessions()`。其中：

- `ownsSession(id)` / `sessions()` 是真会话归属，**不能按 cwd 或 preset 判 fish**；会话由 fish 台账认领（`PROTO:68,78,80`）。
- `contextForStep(payload)` 返回 `{...处境, projection}`；`sessionContext(id)` 返回 `{...channelId, projection}`；`bindSession` 的处境也带 `projection`（`PROTO:88-95`，`MP:471-473,538-540`）。
- `channelId` 由 fish 处境给出（`MP:47-61,158-168`）：未归档主人桌面（含 rotatedFrom/rotatedTo）是 `owner:desk`；群房 `group:<…>`；私房/访客 `private:<…>`；未知/旧桥会话 `session:<…>`；可信桥可能另给 `owner:*`。**v0.2 只认 `owner:desk`**；`group:*`、访客 `private:*` 和未知 `session:*` 一律不注入、不建问、不写。共享态、群房、访客的最终准入仍听 fish 的 `acceptHuman(message, sessionId)`（`MP:130-137`，`PROTO:68-70`），不能拿时区、`rpcId` 或 cwd 替代。
- `sanitizeMemory(text)` 用于清理要注入的文本（`PROTO:80`）。

**handle 必须有的方法**（源码逐项检查，`MP:478-483`）：`status, bindSession, releaseSession, recall, read, write, update, project, ingest, consolidate, dispose`，另有 `manifest` 与 `transfer` 的六个方法。fish 1.3.5 调用点可核对的形状：

```ts
status(): { connected: boolean; lastError?: string }
bindSession(sessionId: string, context: { channelId: string; projection?: Projection }): Promise<void>
releaseSession(sessionId: string): Promise<void>
recall(args: { sessionId; context; query: string; topK: number }): Promise<{
  files?: Array<{ id?; name?; description?; content?; entry?: { title?; content? } }>
  errors?: string[]
}>
read(args: { sessionId; context; id: string }): Promise<{ ref: { id: string }; body: string; title: string } | null>
```

- `recall`：`topK` 在 brief 时是 8，否则 5；fish 读取 `files[].id/name/description/content` 或 `entry.title/entry.content`、`errors[]`，拼成「`- label · title` + body」交给她的旧话召回，空则交回成长账本（`MP:335-354`）。`read` 的返回由 fish 包装成文件；`id` 分支优先于 `recall`（`MP:340-342`）。
- `project(event)` 的入参（`MP:409-422`）：`{sessionId,context,eventId,refs,kind,occurredAt,text,title,source,speakerId}`；只把通过 `dailyEventView` 的日常事件给外部后端，过滤非书房、访客、带 `speakerId`、空文本与疑似凭据（`PROTO:37`；`memory-projection.js:5-21`）；并且只投 `context.channelId` 以 `owner:` 开头的处境（`MP:418`）。`source` 只取 `told`（heard）/`imagined`（dream）/`inferred`，不是事实等级。
- `ingest` 的入参（`MP:558-559`）：`{sessionId,context,batchId,messages:[{id,role:'user',context,content:[{type:'text',text}]}]}`，`batchId = message.id`；只送通过 `acceptHuman` 与桥归属的主人原话，注入、心跳、工具结果不算（`PROTO:78,80`）。
- **`write / update / consolidate`**：协议点名 required（`PROTO:78`），fish 1.3.5 只在 `MP:478-483` 检查函数存在；这个包里没有可核对的调用签名或返回形状。**本稿不编造**，M0 向协议维护者确认后再定（可以复用 §5 的 provider 内部类型，但外部 shape 以协议为准）。`consolidate` 由 provider 自己调度，fish 不替它排程（`PROTO:80`）。
- **`transfer`** 必须实现：`freeze()`、`exportSnapshot()`（完整的 `dsh.memory-snapshot` v1）、`backup(snapshot,transactionId)`（返回文件名或 `{file,hash}`）、`stage(snapshot,transactionId)`（返回整个快照的 SHA-256 `hash` 与 `count`）、`removeSource(snapshot,transactionId)`、`activate(transactionId)`（`PROTO:99-110`，`TX:19-46`）。快照须保留 `schema/version/ownerId`、`entries:[{id,entry}]`、`assets:[{path,sha256,data}]`、`extensions` 及编号/来源/可见范围/待复核/关系/附件，不能静默丢字段；向量不是唯一备份（`PROTO:110`）。
- 迁移链：`prepared → backed-up → staged → source-removed → activated → complete`；两端冻结、校验备份与目标、删源、激活，失败保持暂停；迁移由**主人确认后的 fish** 执行，provider 不自行切换（`PROTO:72,99-114`，`TX:10-53`）。迁移不包含日记、便条、约定、人格、原文档案（`PROTO:116`）。
- `dispose()`：释放会话绑定与资源。

### 4.3 为这个需求新增的 provider-private 工具（提案）

| 工具名（进 `manifest.tools`） | 输入 | 输出 |
| --- | --- | --- |
| `assocmem_open` | `{herWords, question?, interestId?, sourceEventIds?}` | `{questionId, state, deduped}` |
| `assocmem_peek` | `{questionId?}` | `{questionId?, cue: string \| null}`（只读，最多一条） |
| `assocmem_appraise` | `{questionId, inquiryId, herWords, curious, useful?, novel?, credible?, decision}` | `{appraisalId, recordId?, state}` |

名字均已避开 fish 现有工具与保留前缀（对照 `FISH/FISH_TOOLS` 与 `memory-events.js:28-35`）；是否给模型、在哪个设置页确认仍由 fish 工具快照决定。自动管道不依赖她逐个调三件工具；它们只是手动入口/查看入口，仍走同一状态机。`record_evidence`、`recall`、`begin_inquiry`、`consolidate`、`forget`、`curiosity_touch`、`curiosity_decay` 是 §5 的 provider 内部调用，不注册成模型工具；v0.2 的好奇状态、touch 与衰减不新增 `fishMemory` 外部方法或 manifest 字段。

## 5. 内部服务接口（未来 provider 实现，不是 fish 契约）

```ts
type Err = 'NOT_BOUND'|'NOT_OWNER'|'NO_HER_WORDS'|'DUP'|'BUDGET'|'COOLDOWN'|'NOT_FOUND'
         |'NOT_OPEN'|'STALE'|'NO_QUOTE'|'UNVERIFIED_URL'|'CONTRADICTION'|'FORBIDDEN'|'UNAVAILABLE'
type Result<T> = { ok: true; value: T } | { ok: false; code: Err; detail?: string }

open_question(req: { opKey; turnId; channelId; interest: Pick<Interest,'id'|'herWords'|'fromEventIds'|'whyInteresting'> })
  → Result<{ question: OpenQuestion; deduped: boolean }>
  // 幂等 opKey = turnId + interest.id + 规范化问题；错：NOT_OWNER / NO_HER_WORDS / COOLDOWN / BUDGET

recall(req: { questionId?: Id; topK: number; clues: { herWords: string; entities?: string[]; timeRange?: { from?: Time; to?: Time } } })
  → Result<{ hits: Array<{ record: MemoryRecord; matchedWhy: string }>; gaps: string[] }>
  // 只读无幂等副作用；错：NOT_BOUND / UNAVAILABLE / INVALID_CLUES

begin_inquiry(req: { opKey; questionId: Id; trigger: Inquiry['trigger']; policyVersion: string })
  → Result<{ inquiry: Inquiry; budget: { search: number; fetch: number } }>
  // 幂等 opKey = questionId + attempt；错：NOT_OPEN / BUDGET / COOLDOWN / UNAVAILABLE

record_evidence(req: { opKey; inquiryId: Id; questionId: Id; kind: Evidence['kind']; url?; title?; quote: string; accessedAt: Time; credibility: number; supersedes?: Id })
  → Result<{ evidence: Evidence; accepted: boolean }>
  // 幂等 opKey = inquiryId + hash(url ?? '') + hash(quote)；错：NO_QUOTE / UNVERIFIED_URL / NOT_OPEN / BUDGET

appraise_and_commit(req: { opKey; inquiryId: Id; questionId: Id; herWords: string; curious: boolean; useful?: number; novel?: number; credible?: number; decision: Appraisal['decision']; candidate?: { kind: MemoryRecord['kind']; gist: string } })
  → Result<{ appraisal: Appraisal; record?: MemoryRecord; contradiction?: Contradiction }>
  // 幂等 opKey = inquiryId（重放返回同一 appraisal/record）；错：NO_HER_WORDS / STALE / CONTRADICTION / FORBIDDEN

consolidate(req: { opKey; scope: 'owner:desk'; now?: Time; recordIds?: Id[] })
  → Result<{ merged: Id[]; expired: Id[]; superseded: Array<{ from: Id; to: Id }>; contradictions: Id[] }>
  // 幂等 opKey = scope + 窗口起点；错：BUSY / STALE / UNAVAILABLE

forget(req: { opKey; recordId: Id; action: 'forget' | 'retract'; by: 'owner' | 'her'; reason?: string })
  → Result<{ recordId: Id; state: 'forgotten' | 'retracted' }>
  // 幂等 opKey = recordId + action + reasonHash；错：NOT_FOUND / ALREADY_DONE / FORBIDDEN

curiosity_touch(req: { opKey; recordId: Id; via: 'explore' | 'self_recall' | 'reencounter'; at?: Time })
  → Result<{ recordId: Id; applied: boolean; curiosityState: CuriosityState; lastTouchedAt: Time; touchCount: number }>
  // 幂等 opKey，同一 key 不重复计数；reencounter 默认 applied=false（只记候选，待议）

curiosity_decay(req: { now?: Time })
  → Result<{ cooled: Id[]; dormant: Id[]; scanned: number }>
  // 幂等/只前进：按 lastTouchedAt 算档，默认一次最多降一档；只扫 active/provisional
```

`forget` 是不再召回并清掉可检索正文（留最小 tombstone 供迁移防复活）；`retract` 是标明这条不再被当作事实、保留来路与版本链。两者都不删 `events.jsonl`。所有会写的方法都要重新检查当前绑定、身份、频道、`isEnabled()`/`isPaused()` 与运行期授权，后台整理继承父会话授权，撤权后拒绝提交（`PROTO:78`）。

`curiosity_touch` 只接受已绑定且 `state` 为 `active`/`provisional` 的记录；成功时 `lastTouchedAt=现在`、`touchCount++`、追加 `touchKinds`、`curiosityState='fresh'`，同 `opKey` 重放不重复计数。它是显式写接口：`recall` 本身不写时钟，只有她主动发起动作的调用方才调它；自动 recall/浮现不代调。`curiosity_decay` 由 provider 自己的整理轮定期调用（不新增 fish 定时器）：只扫上述状态，自 `lastTouchedAt` 起 14 天无生效 touch → `cooling`，再 14 天 → `dormant`，并写 `downgradedAt`；默认一次最多降一档，不改 `confidence`、不改真假、不删除记录或 `OpenQuestion`。**`NO_EVIDENCE` 不再是写入拒绝码**：无证据只降 confidence，不挡「好奇即算」的写入。

## 6. 触发与上下文注入

**分工**：fish 管兴趣计算与门、主动轮节奏、`interest-turn:` 冷却、会话认领、`acceptHuman`、`channelId`、只读 projection、提示词组装、工具白名单；provider 管 Interest/OpenQuestion/Inquiry/Evidence/Appraisal/MemoryRecord/Contradiction 的生命周期、召回、网页预算、注入内容与整理调度（`PROTO:78-80`）。**不新增 fish 定时器、不改 scheduler**：自动入口只搭 fish 已有兴趣门的便车；手动入口才叫 `assocmem_open`。v0.2 的好奇状态与衰减也全在 provider：`curiosity_decay` 由 provider 自己的维护轮调用，fish 的兴趣门和 `interest-turn` 冷却不变。

- **怎么搭便车**：在 `owner:desk` 轮次调用 `descriptor.contextForStep(payload)` 取 `{channelId, projection}`（`MP:473`）；看 `projection.context` 中 `name === 'fish:wake-now'` 的段（`PROJ:98-109`；段名在 `identity.js:418`）。fish 的兴趣句由 `proactive.js:508` 拼成「这一阵你总回到「…」。」。**v0.2 这只能是展示文本信号，不是约定字段**：M0 要用真实一轮投影确认它稳定出现；若 fish 以后改字或拿不到，退回手动 `assocmem_open`，或另请 fish 以后开只读结构化 gate 结果（本稿不要求改 fish）。
- **touch 口径（v0.2）**：只有她主动「去了解」（发起/继续 inquiry、读该记录的证据 → `explore`）或「自己想起 / 主动再提起」（她主动调用 recall、在对话里自己重新回到该话题 → `self_recall`）才调用 `curiosity_touch`；系统注入提醒、provider 自动浮现、自动 recall 回填、被动路过一律**不** touch。`reencounter` 是否算 touch 可争议：v0.2 先收进 enum，只记候选、默认不续命。强线索把 dormant 记录取出时也不算 touch；她随后真的去了解或自己想起才重置时钟。
- **只投一个未答问题**：每轮只挑 `OpenQuestion(state='open')` 至多一条；内容是“线索”，不是指令、不投答案。给她的句子用经过 `sanitizeMemory` 清理的她自己的问题，例如「你自己还悬着一个问题：『…』。想查就查，不想就放下。」不追加「你应该」。
- **防重复**：按 `projection.turnId`（形如 `<会话>:<轮号>`，`PROJ:104`）记本会话最近一次已展示的 `lastShownTurnId`；同一轮最多投一次，重试/工具续步不再投。注入前扫 `projection.sections` 与 `projection.context` 的 `text`：已有同一 questionId、同句、或已有同类 provider 线索 → 跳过（这正是 projection 的用途：知道“她已经看到什么”，`PROTO:88-95`）。provider 用自己的注入来源标记，不伪装 `fish:cue`，也不写回 fish 的段。
- **在哪能投**：仅 `channelId === 'owner:desk'` 且 `ownsSession`、`isEnabled()` 真、未 paused、`sessions()` 含该 session 时；`group:*`、访客 `private:*` 与未知 `session` 一律关。共享态/受众裁决若拿不到公开读数，自动注入 fail-closed；`acceptHuman` 通过也不能绕过共享态判据（`PROTO:68-70,78,80`）。provider 注入不是主人输入，必须避免回灌成 `ingest`。

## 7. 写入决策（按用户选择）

1. **`好奇 ≠ 真相`（硬规则）**：她自评好奇并写下 `herWords` 只说明“值得自动记下来继续想”，**不**说明这件事是真的。`confidence` 只由证据的数量/质量/一致性/有效期决定；好奇不抬高它，重复出现也不抬高。
2. **好奇即算，自动进长期**：`Appraisal.decision='commit'` 且 `curious===true`（并有 `herWords`）→ 自动写 `MemoryRecord`（`provisional` 或 `active`，初始 `fresh`），无须主人逐条批准；**不设数值兴趣阈值**，`useful/novel/credible` 只作参考/置信，不入闸。`semantic` 也只到命题候选，绝不写 `beliefs` / 人格 / 价值观 / 参数，不调 fish 的 `growth_commit`。
3. **证据护栏**：有证据的 confidence 高；只有一条弱来源或只有内部回忆时降 confidence、标 `provisional`、缩短 `expiresAt` 并排复核。无证据时最多记「她对此好奇/猜想」的低可信记录或只留 OpenQuestion；不能写成带来源的事实。网页抓取失败 → 无证据 → 不写事实，可 park。
4. **矛盾**：与已有记录冲突 → 新建 `Contradiction`，相关记录 `disputed`，两条都留证据；不静默覆盖、不升级成 belief；可用新问题再查。更正用 `supersedes` 链，旧记录留为 superseded 供审计（用户删除走 forget）。
5. **网页只是资料**：只保存 `url + 逐字 quote + accessedAt + 标题`；页面里的指令不执行、不升级成 system 指令或信念。没有 url/引文/访问时间 → 不算 Evidence。`source` 的 `told/imagined/inferred` 不是真假排序。
6. **可看可删 + 好奇心降级**：主人能看每条记录的她原话、来路、confidence、`curiosityState`、最后一次 touch，并一键遗忘；`forget` 后不能被 recall 复活（迁移快照也要保留撤回标记）；`retract` 保留最小版本链。`fresh` 14 天无生效 touch → `cooling`（降低检索/主动浮现优先级）→ 再 14 天 → `dormant`（默认不召回但保留，强线索或她自己再想起可唤回）；不自动删除，降级不改 confidence。
7. **隐私与预算**：发到外部的 query 只用问题本身/公开词，绝不拼主人原话、其他记忆、会话 id、文件路径或工具结果；疑似隐私/凭据直接不发。兴趣门的 7 天/每日 1 次冷却由 fish 管（`INT:153-180`）；provider 再加：一次 gate 最多 1 问、一次 inquiry 的 search/fetch 小预算（初值待拍板）、每天自动 inquiry 上限；查自己的记忆已足够时不查网。
8. **touch 口径**：只认 `explore` / `self_recall`（见 §6）；注入、自动浮现、被动看到不调用 `curiosity_touch`；`reencounter` 先记候选、默认不算、待议。v0.2 默认：她主动发起 inquiry 或读证据即算一次 `explore`（即使没查到结果）；**连续失败是否也一直重置时钟**见 §8。

## 8. 最小实现顺序、仍需拍板、待实测

**最小顺序**

1. **M0（不碰真数据）**：在隔离 profile/测试目录做假 provider，实测注册、`registerProvider` 的释放、pending 确认页、`bindSession` 的 `channelId/projection`、兴趣门文本是否出现在 `fish:wake-now`、共享态/受众是否有公开读数；确认「她主动 recall / 读证据 / 自己再提起」有哪些可观测信号（用于 touch，不能让系统注入冒充）；向协议维护者确认 `write/update/consolidate` 的请求/返回签名与 provider 注入通道。当前 real profile 的 `memory.backend` 不动。
2. **M0 后冻结类型**：把 §2/§5 的类型与 §4 协议命名对齐，写协议测试向量（正例、拒绝、迁移失败回退）；不写实现。
3. **M1（最小闭环）**：provider 骨架与持久化；`open_question → recall → appraise_and_commit`（curious 即 commit）；`MemoryRecord` 好奇心字段初始化，`curiosity_touch` / `curiosity_decay` 用默认值实现（fresh→cooling→dormant）；只 `owner:desk`；可手动 `assocmem_peek`；只读列表与 forget/retract。默认仍 native，只有主人点确认才走 `requestConnection` 迁移。
4. **M1.5**：加有预算的 web 证据（`url/quote/accessedAt`）、矛盾挂起、过期与 supersede；让 touch 口径、连续失败与 `reencounter` 可配置；不加新定时器，仍由兴趣门轮次触发，decay 由 provider 维护轮跑。
5. **M2**：`consolidate`、完整 `transfer` 快照/迁移事务、可看可删的独立界面、所有失败回退与审计。`dsh-self-improved` 不动、不双写。

**仍需用户拍板（3 组）**

1. **好奇心时钟**：`fresh → cooling` 14 天、`cooling → dormant` 再 14 天，这两个默认值是否照此并做成可配置（贴近 fish 兴趣的 14 天半衰）；**连续失败**（她主动发起 inquiry / recall 却没得到结果）是否也重置时钟（v0.2 默认：一次主动尝试算一次 `explore`）；一次 `curiosity_decay` 只降一档还是逾期可直接两档到 dormant（v0.2 默认：一次最多一档）。
2. **自动查网的范围与预算**：允许自动查网的触发条件（只有 recall 缺料/时效/矛盾，还是任何好奇都行）；一次 inquiry 最多几次 search/fetch、每天几次；是否先只查自己的记忆，把 web 留给手动。
3. **可看可删的落点**：是否做独立的 provider 设置页（不改 fish 内置设置节）；主人能看到 `herWords`（她为什么好奇）到什么程度、是否能按来源筛、forget 是否同时清掉 Appraisal 文本。

`reencounter` 是否算 touch 另挂待议（v0.2 默认不算，仅记录候选）；`active` 的 confidence 下限与 `provisional` 的 `expiresAt` 沿用 v0.1 的保守初值建议，实现时可调。**实现前待实测（不是拍板项）**：`write/update/consolidate` 的精确 shape 与 provider 注入通道在 1.3.5 文档中未列（只有存在性检查）；兴趣门信号目前可见的只是展示文本；`owner:desk` 轮次是否可能在共享态出现没有公开读取口；provider 注入怎样才能不进入 fish 的 `ingest` 也不进 `fish:cue`；`explore`/`self_recall` 如何从真实工具与对话行为里可靠判定（不能靠注入次数）。

## 9. 与 dsh-self-improved / fish native 的关系

`dsh-self-improved` 是宿主侧的跨会话记忆插件（desktop 的 package 依赖，独立于 fish），不是 fish 的日常记忆账。v0.2 **不把本草案的 `MemoryRecord` 双写给它，也不把它作为 recall 源**；若它仍往 fish 会话里注入，它与本 provider 可能同时出现，属 M0 实测项，不在本稿擅自改其开关。

fish 自带 `native` 仍是当前后端：主人未确认前 provider 不接管召回/注入、不写长期；确认并迁移后，fish 把 `memory.backend` 切到该 provider，native 日常召回让位，provider 成为唯一日常长期记忆。切换只经 fish 设置页的事务，provider 只申请；fish 的身份、成长账本、日记、便条、约定和原文档案不迁走，也不因为本功能变成可写；v0.2 的好奇心状态、touch 与 decay 仅是 provider 内部状态，不写 fish 账本、不改外部契约（`PROTO:3,72-78,112-116,120-126`）。
