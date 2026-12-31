# Associative Memory · 外部审计 v1.0

> 审阅对象：`associative-memory-design-v1.0.md` + `associative-memory-architecture-v1.0.md`
>
> 时间：2026-12-27
>
> 方法：三个没参与撰写的审阅视角（架构一致性 / 陪伴体验与伦理 / 实现安全与可运维）独立读文档，并对照 fish 1.3.5 协议和契约源码。
>
> 性质：桌面审计，未跑实现、未做用户实验。

## 总裁决

方向与防线有不少过硬处，但**先不要直接进 M1 实现**；可以并行做 M0 契约探针。两个 P0 属于根问题：①“好奇硬门”会漏掉陪聊和任务上必须记住的事；②“自己想起/自己了解”的 touch 没有被真正观测，只能自报。另有隐私/预算/删除不够可执行，以及最小写链自身的契约漏洞。

## P0（先解决再进 M1）

### P0-1 好奇硬门与陪聊/工具的刚需冲突

**证据。** 设计 I1 说“唯一的自动写入门是 curious===true 且 herWords 非空”；架构说 SharedMoment 也须过此门。但“3月5日生日”“花生过敏”“周五面试，记得问我”“别用术语”可能都不触发好奇。主人原话经 ingest/project 只作候选，§4.5 的双模例子又预设她记得“别用太多术语”。

**后果。** 系统只记得好奇的事，会漏掉生日、过敏、承诺；task→shared 的转换与双模连续性都难成立。这是核心规则的取舍，不是实现 bug，需要主人拍板。

**裁决点。** 要么接受“她永远不记不好奇的事”，把它写进产品边界，并停止用“好奇”掩盖代价；要么开第二条入口（主人明确要求 / 承诺 / 安全关键事实，带来源、可复核、可撤回）。

### P0-2 “自己想起”无法仅凭接口证明，touch 依赖自报

**证据。** `curiosity_touch(success=true, via)` 的成功由她自报；设计写“她调 curiosity_touch”，但列出的 fish 工具面里对不上，且 `at?` 可回填时间。50 次注入不改 lastTouchedAt，只证明“系统没代写”，防不了“注入后她自己跟着调用”。

**后果。** 14/28 天降级和“复活”的时钟可以被人为或提示诱导地续期；“self_recall”不等于真正未经提示想起。

**最小修补。** 状态时间只用 provider now，不接受回填；同一轮目标被注入过就拒绝计 self_recall；success 要 sourceRef 指向真实使用（回答/阅读）；explore 依 inquiry/evidence 是否存在来认定；self_recall 标为自评并抽检。若做不到，就承认它只能自报，别把它当硬指标。同时把去重用的 lastShownTurnId 写入列为显式系统例外，和“读路径只读”的分寸说清。

### P0-3 安全、预算与隐私约束缺少执行点

- 框架拿到的 `channelId` 不足以识别 shared；`acceptHuman` 对 user 也会 true，且只判单条消息；group owner/bridge 也可能是 true。共享态的 fail-closed 没有 provider 侧可观察的信号。
- `web_search` / `web_fetch` 是 fish 的保留工具，provider 不能声明；在调用前做脱敏、原子扣预算都没有把手。
- `record_evidence` 只收她给的 url/quote/accessedAt，不等于 provider 真抓过、验过“逐字引文”。`DoNotMention` 只是原则，没有权威字段/表/API，§12 自己说来源未定。

**后果。** 今天这些拦住靠规范，不靠 enforce；注入内容也可能比预期更容易穿。

**最小修补。** fish 提供可读的 shared/generation 与 pre-tool hook，或由 provider 独占搜索/抓取；DoNotMention 落到 schema 并覆盖 read/recall/注入；quote 要有快照/哈希，另一类是“她说”。若做不到，就把预算、脱敏、fail-closed 的承诺写成“规范/尽力”，别写“保证”。M0 实测。

### P0-4 知情、暂停、删除晚于写入

**证据。** M1 已经自动写，完整设置页才是 M2；架构自己写 forget 不删 fish 的 events.jsonl，审计和证据保留；DoNotMention 只保证“当前轮不出”，不是“别记”。

**后果。** 用户的抗抑郁药、朋友病情、家庭矛盾被写进去时，他还看不到、停不了、删不干净。“被记得”会先变成“被建档”。

**要求。** 敏感类别应在写入时就可见、可拒、可删，至少 M1 给最小清单 + 暂停 + 删除（完整设置页可到 M2）。把“别提 / 别记 / 别推”拆成三种语义；自动写敏感类先问一句再存；给“为什么记得我”的说明。

### P0-5 最小写链自身有三处硬缺口

- 设计 §0 的 M1 链写 `open_question → recall → appraise_and_commit`，没有 `begin_inquiry`；而 `appraise_and_commit` 的 inquiryId 是必填。要么允许无检索自评时 inquiryId 为空，要么把 begin_inquiry 纳入 M1。
- 幂等预检放在 `BEGIN IMMEDIATE` 之前，并发同 opKey 可能双方都未命中再撞唯一键；`opKey=inquiryId` 在 decision=retry 后会变成“同 key 不同载荷”而报 STALE；open_question 的 key 含还没生成的 id。
- forget 依赖提交后才清的索引；索引失败时 FTS/向量仍可搜到已抹正文；`am_idempotency.result_json`、审计、备份快照、turn trace 都可能留原文；`deletion_residual=0` 无阻断机制。

**最小修补。** 锁内先占 opKey；改用 attempt 级 key；forget 的 FTS 删除随事务/触发器，向量检索回 canonical 核 tombstone，回执只留 id/摘要，定义备份保留；做并发、崩溃窗口测试，以及“删后、索引前杀进程”的测试。

## P1（进 M1.5 前处理或列为已知限制）

- **confidence 可被人为抬高。** 设计收 `confidenceAfter?` 入参；Evidence.kind 还含自述/记忆；I4 说自引不是外部证据。应由服务端算 confidence，分开“来源”与“证明力”：自述只证明她说过；active 阈值须在 M1 前定。
- **“约 1/3 工具化”不可证伪。** 没有定义单位（回合/主动发言/工具调用）、分母、观察窗、判定者；用户要办事时可 100% task。要么只做描述性观察、不进验收；要么定口径并报告。否则它可能逼出“凑比例”的主动找活。
- **派生层无来源。** 架构 §3.1 的 RelationshipState / FeelingNote / ConcernState 没有设计定义、来源字段、刷新与重建者；am_record 还漏 domain、valid_from/valid_to。要么 v1.0 先删派生对象，要么写清只读物化视图的来源与重建。
- **契约过度声明。** fish 1.3.5 没有调用 write/update/consolidate 的点，M0 不能从 fish 实测其签名；初次 bindSession 不带 projection，handle.manifest 又没在兼容检查里，而 status 会读。provider 需在 handle 上带 manifest，write/update 入参由 provider 自定义并冻结。
- **年度人情记忆会被降级。** 生日一年一次，3月5日写入、4月2日已 dormant；没有 importance floor 或“主人标记关键”的字段。应有按类型的免降级时钟（日期、承诺、重要事件），用户确认/被用可作续期；否则最该记住的东西最先沉底。
- **关系记忆和 callback 有算计味。** RelationshipState 是推断出的“tone/boundaries”；callback_hit（被接住/被追问）会被当成功指标，但没有禁止愧疚、排他、付费特权的条款。主动关心日上限/静默时段/默认关闭未写全。应把 callback_hit 只作诊断，禁止操控式话术；关系注记可更正。
- **依赖、自主、透明没落到验收。** 体验指标主要是召回/复活/callback_hit；30 天回访没有问“是否更离不开她、是否少找真人”。加“为什么记得”的说明、一键暂停、依赖/自主量表。

## 经得起推敲的部分

1. 一条 MemoryRecord，用 domain 加权；权限先于 mode，mode 不扩权；不复制第二个人格。
2. 按 lastTouchedAt 绝对年龄降级；confidence / importance / storageStrength / retrievalStrength 分开；证据账本、不写 belief、联想不自动入长期；可见可删。
3. 权限锚定 fish 台账、主人确认工具快照、transfer 串行；这些和 fish 1.3.5 源码对得上。

## 要主人拍板的 4 问

1. 陪聊/任务必需但不好奇的信息，接受它永远不进长期吗？不接受的话，加哪条入口、谁来复核？
2. 没有独立证据能证明“未经提示自己想起”时，你接受 touch 只能是自评吗？还是宁可把门槛定得更死？
3. “1/3 工具化”的单位、分母、观察窗、判定者是什么？何种观测会令你下调/删掉它？
4. 敏感记忆的同意、清单、暂停、删除要不要在 M1 就有？（建议要）

## 最小用户实验（可选，做审计的验证）

- 15–20 位用户各写 5 件“希望她记住”、5 件“愿意她好奇”的事，两周后测召回：人情类命中是否显著更低。
- 向新用户展示健康/情绪/第三方的自动写入卡，选项：接受 / 别提 / 别记 / 删；测选择率与信任。
- callback 高低频随机一周，每次后评“贴心 / 打扰 / 被监视”（1–5），看是否更愿找她而少找真人。
- M0 探针：向目标记录注入提示后再调用 touch 的比例；shared 状态切换/撤权后旧绑定是否立即失效。
