# M15-04 — Recall Router + Mode Router 小组报告

- 日期：2026-12-27（Asia/Shanghai）
- 执行：m1-recall-lead
- 最新结果：`npm test` **604 / 604 pass**（403 起点 + `test/recall-router.test.mjs` 15 条；无 skip）。
- 本轮改动：新增 `src/services/mode-router.mjs`、`test/recall-router.test.mjs`、本报告；
  改 `src/services/recall-service.mjs`（mode 决策接入 + indexer 候选源 + 结果 trace）、
  `src/provider/associative-memory-provider.mjs`（把自动创建的 M15-03 indexer 传入 recall 的
  serviceOptions）；`README.md` 计数/说明。未改 core / schema / migrations / repository /
  indexer / projection / handle。不涉及写路径，无新表/迁移。

## 交付

| 文件 | 内容 |
|---|---|
| `src/services/mode-router.mjs` | `routeMode(input)` → `{mode, source, reason, signals}`；`probeModeSignals`、`modeCueText`、`isValidMode`、`MODE_DEFAULT='mixed'`、`MODE_ROUTER_VERSION`、`describeModeShare(turns)`（描述性 tool_share，无配额） |
| `src/services/recall-service.mjs` | recall 用 `routeMode`；结果加 `modeSource/modeReason/modeSignals`；`createRecallService({..., indexer})` 可用 M15-03 `indexer.search` 候选源（失败/空回退 scan）；结果加 `candidateSource` / `indexBackend`；`RECALL_INDEX_CANDIDATE_LIMIT=100` |
| `src/provider/associative-memory-provider.mjs` | registerConsumer 的 recallBridge serviceOptions 传 `indexer`（同一 repository，M15-03 自动创建的那个） |
| `test/recall-router.test.mjs` | 15 tests（真 in-memory Repository + 真 FTS indexer）：见验收表 |
| `design/m15-04-recall-router-report.md` | 本报告 |
| `README.md` | test count 604、M15-04 一节、旧“recall-service 未改”句改为已接 indexer |

## Mode Router（输入 / 默认 / 可解释）

`routeMode(input)`，input 可为 cue 字符串或 recall 风格对象。决策顺序（先命中者胜）：

1. **显式 mode**：`input.mode` 或 `input.context.mode` 是 companion/task/mixed 之一
   → `{mode, source:'explicit', reason:'caller-supplied mode=…'}`。
2. **显式 intent**：`input.intent` / `input.modeIntent`（合法 mode 值）→ source `'intent'`。
3. **确定性 cue 关键词**（只读 cue 文本；不看 novelty/scores/历史状态）：
   - 只有 task 词（如 帮我/报错/代码/调试/实现/查一下/查询/算法/…）→ `task`, source `cue-task`；
   - 只有 companion 词（如 想你/抱抱/好累/陪我/聊聊/晚安/…）→ `companion`, source `cue-companion`；
   - 两类都有 → 歧义 → `mixed`, source `ambiguous`；
   - 都没有 → 默认 `mixed`, source `default`。
4. 结果带 `signals: {task: [...], companion: [...]}` 与 `reason` 文本；纯函数、确定性、
   不写状态 → 可重算的 turn-scope trace。没有任何 mode 授权含义：`isAuthorized` 仍在
   最前；测试断言 companion/task/mixed 的非 owner 一律 `NOT_OWNER`。

**Mode 只改排序/配额，不扩权**：

- 排序：`modeAffinity(mode, domain)` 表不变（companion: shared 1.25/self 1.15/world 1.05/task 0.6；
  task: task 1.25/world 1.15/shared 0.8/self 0.7；mixed: task/shared 1.1、self 1.0、world 1.0）。
- 回调配额：`callbackAllowance`（projection）：task=0，mixed/companion≤1；projection 测试路径
  也验证（`mode policy reaches projection`）。
- 跨 mode 同一条事实：同一 record 的 confidence / validFrom / state / gist / herWords 等完全相同，
  只有 hit 顺序变化；三 mode 全跑后 record/touch 行不变。
- `describeModeShare(turns)`：只把她主动发起的 turn 按 mode 计数（`userRequested:true` /
  `selfInitiated:false` 不计）、`taskShare` 四舍五入到 6 位、`target:0.33`、`descriptiveOnly:true`；
  不设硬配额，不阻断任何 turn。**未加任何 tool_share 路由条件**。

**排序（M1-05 延续，M15-04 验证）**：

- candidates 先过硬过滤：state∈{active,provisional}，paused / scope / validTo / expiresAt /
  validFrom / DoNotMention(record+term) / tombstone 全部排除（与 mode 无关）。
- relevance = 命中线索词权重和 / 全部词权重；
  `score = (0.60·relevance + 0.22·importance + 0.18·retrievalStrength) × modeAffinity
  × (dormant?0.3:1) (+0.03 timeRange 命中)`；tie：retrievalStrength↓ → importance↓ → createdAt↑ → id↑。
- dormant：默认不进普通召回；`strongCue:true` / entities 权重 2.2 命中 / ≥3词覆盖≥0.5 才低优先候选，
  返回 `dormant:true` + matchedWhy 标明「dormant 强线索低优先」，record.curiosityState 不改。
- OpenQuestion（state=open，排除当前 questionId，做 cue 词过滤 + DoNotMention）：
  `expectedInfoGain × learnability ÷ (cost.queries + cost.fetches + 1)`；缺任一估值 → score=null
  排在有估值之后（不硬造）。**novelty / noveltySignal / scores.novel 完全不读**（新 test 用含
  novelty=1 的 fake question 断言 score 不变、排序不被抬）。「学习进展」即 learnability 项。
- 空候选、空 cue、未授权、超时、store 异常原口径不变。

## M15-03 Indexer 候选源（M15-04 接线）

- `createRecallService({..., indexer})` 新增可选 indexer。`recallAuthorized` 在当前有 cue terms 时：
  1. 调 `indexer.search(cueText, {limit: RECALL_INDEX_CANDIDATE_LIMIT(100), now: 当前 ISO,
     sessionId, channelId})`（cueText 含 query/clues.herWords/entities/question 文本+gap）。
  2. 只用返回的候选 `recordId`（不是 record），`store.getRecord(id)` 重新水化。
  3. 对每条记录**再次**执行 recall 自己的 `passesHardFilters`、tombstone、cue 词命中与全部排序；
     不信任 indexer 的 score/dormant/匹配（indexer 的 hit 是候选-only）。
  4. 返回 `candidateSource:'indexer'`、`indexBackend`（'fts5'|'keyword'|null）。
  5. indexer 缺失、抛错、返回 ok:false、hits 空/全无 record 时回退 canonical `store.findRecords({})`
     关键词扫描 → `candidateSource:'scan'`。
- 即使 indexer 被“投毒”返回所有 recordId（含 paused/disputed/expired/scope/DNM 的），
  recall 自己的过滤仍只留合法记录（test 专门断言）。
- provider 的 registerConsumer 把同一个 repository 的 indexer 放进 recallBridge
  serviceOptions（不新建 indexer、不改变 indexer 只读语义）。新增 provider 级 test：写记录 +
  `handle.internal.maintenance.runIndex(...)` + `handle.recall(...)` → `candidateSource==='indexer'`。
- 没有绕开 Session Gate：indexer 搜索发生前已经是 `isAuthorized` 之后；search 的 session/channel
  只用于 scope/DNM，不是授权。索引是派生只读数据（M15-03 可 rebuild），本轮没有改它。

## 验收 ↔ 测试（`test/recall-router.test.mjs` 15 条）

| 任务/验收 | 测试 |
|---|---|
| mode 三值、歧义默认 mixed、显式/意图/关键词/默认的来源可解释、signals | #1 mode router…explains itself |
| 三轮 mode：cue→task / cue→companion / ambiguous→mixed；只在排序变，同事实同 confidence/validFrom；无写 | #3 three mode turns |
| mode 不扩权：各 mode 的 state/paused/scope/DNM/dormant 过滤一致；非 owner 三种 mode 都 NOT_OWNER | #4 mode never widens permission（含 dormant 强线索 low-priority + 状态不改） |
| domain weighting / modeAffinity 使排序翻转 | #3（并测 MODE_AFFINITY 与 modeAffinity 相对大小） |
| retrievalStrength / importance 在同 relevance、同 affinity 下高者排前 | #8 ranking… |
| M15-03 indexer search 作候选源；重新水化+自己硬过滤；投毒 indexer 不绕过；错误/空回退 scan | #5 M15-04 indexer… |
| OpenQuestion：expectedInfoGain×learnability÷(cost+1) 排序、缺估值排后、raw novelty 不入排序 | #6 open questions… |
| task callback=0、mixed/companion≤1；mode 路由结果送到 projection 配额 | #7 mode policy reaches projection + #1 的 callbackAllowance 断言 |
| tool_share 只描述性：自发起计数、userRequested 不计、descriptiveOnly/target 字段、无阻断 | #2 describeModeShare is descriptive only |
| provider 的自动 M15-03 indexer 真接 recall 候选源 | #9 provider handle wiring… |
| 跨 mode 事实一致（同 record 的 confidence/validFrom/state 等 deepEqual；evidence 数不变） | #3（深比较 same record）；#4 状态过滤矩阵 |
| 原 M1-05/recall 验收（50 次只读、DoNotMention、dormant、mode 等）不回归 | 旧 `recall.test` 14、`projection-wiring` 5、`touch-service` 16 等全绿 |

## 证据

- 新测试：`node --test --test-concurrency=1 --test-isolation=none test/recall-router.test.mjs`
  → **9/9 pass**。
- 全量：`npm test` → **tests 604 / pass 604 / fail 0**。
- 旧测未被破坏（403 baseline → +9）：`recall.test`、`projection-wiring`、`provider-recall-wiring`、
  `touch-service`、`m1-exit e2e`、`indexer.test` 等全绿。
- 实测 candidateSource：真 Repository + 真 createIndexer.catchUp 后 `candidateSource==='indexer'`；
  indexer 抛错或空 hits 时回退 `scan`；投毒 indexer 的全部候选经过滤只剩合法 record。
- 无 schema/migration 改动；无新持久化；所有新增 mode/trace 均为本轮派生、可重算。

## 未解 / 边界（本轮范围外）

1. **口吻 / 工具可用面**：`mode` 只接了排序、projection callback 配额与 trace；真正 tone/prompt
   切换与 tool 白名单不在这次 recall/projection 范围（鱼类 1.3.5 无 provider tone hook）。没加任何
   新授权；工具白名单仍 fish 主人确认快照。
2. **mode 分类器**是保守的确定关键词启发（`TASK_SIGNALS`/`COMPANION_SIGNALS`）；歧义默认 mixed。
   误判只影响排序/配额，不影响授权与事实；不用 raw novelty/历史行为。
3. **indexer 候选窗口**：`search` 的 `limit` 最大 100（M15-03 的 MAX_SEARCH_LIMIT）；本层用 100。
   极端 >100 匹配时可能在 recall 重排前被 indexer 截断；未来可加「按 mode 重排后再配额」的索引
   API。当前 topK≤50，已满足。
4. **embedding / sqlite-vec**：仍未用（M15-03 报告：无 vector，FTS5+keyword）。Association Edge
   一步联想不在 M15-04。`tool_share` 只做纯函数统计、未接真实事件埋点（X-07 范围）。
5. **派生视图**：本轮没有新增可重建视图（route trace 只在 recall 返回值里，turn 级不落库）；
   旧 memory 结构未复制、未改。
6. 没有连接真实 fish / 真实数据 / 网络；测试全部 in-memory SQLite + 固定 now。

## Round2 review 修复（最新）

1. **indexer pending → 立即 recall**
   - `recall-service.recallAuthorized`：indexer 候选返回非空后，读 `opts.indexer.getStatus()`（只读；不写 am_meta）
     → `indexPending`。若 `pending>0`，把 canonical `store.findRecords({})` 的 record 按 id 并入候选
     → `candidateSource:'indexer+scan'`；`pending===0` 仍为 `'indexer'`；结果新增 `indexPending`。
   - 修掉「写后立刻 recall 2→1」：FTS 仍只有旧命中时 search 不会 fallback，现在 pending 检测触发
     canonical scan 并集，刚写未索引的新记录可见。（getStatus 读取失败则保持原 indexer 路径。）
   - 新增两条测试：repo canonical 写后立即 recall（先断言直接 `indexer.search` 只看到旧 hit）；
     `handle.write(record_anchor)` → 立即 `handle.recall`（不 await whenIdle）收到两条，且 `indexPending>0`、
     `candidateSource==='indexer+scan'`。
2. **projectForStep 缺省 mode 不再先归一成 mixed**
   - `projection-runtime` 现在直接 `routeMode(request)`（显式 mode → intent → cue 关键词 → 默认 mixed），
     把同一个判出的 mode 传给 `recallPort.recall()` 与 `projector.project()` → 三种 mode 的排序
     与 callback 配额真正进入投影；成功返回加 `modeSource/modeReason/modeSignals`。
   - 新增两条测试：`handle.internal.projectForStep` 不传 mode，'帮我查一下渡鸦'→task（shown 第一条
     rec_proj_task），'今晚好累，陪我聊聊渡鸦'→companion（rec_proj_shared），'渡鸦能记多久'→mixed default；
     显式 mode:'mixed' 仍胜出。`createProjectionRuntime({recordFilter:()=>true, recallPort})`：
     task 带 callbacks → clues=0 callbackUsed=0 且 recall 收到 mode task；mixed → clues=1 callbackUsed=1；
     companion → 1。
3. **计数**：`test/recall-router.test.mjs` 9 → **15 条**；`npm test` **604/604**（README 已更新）。
## G5 F1 修复 — evidenceIds hydration（最新）

- 问题（`design/m15-gaps-e2e-report.md` F1）：真 Repository 有 `am_record_evidence` 链接时，
  `handle.recall` 的 `hits[].record.evidenceIds` 是 undefined；`projectForStep` record clue
  `source.evidenceIds===[]`；`read().record` 也缺。原因是 recall 用 `store.getRecord(id)`，
  scan 用 `store.findRecords({})`，两条都拿不到 join 字段。
- 修（`src/services/recall-service.mjs`，只读）：
  - `candidatesViaIndexer` 的候选水化、pending union/scan 候选统一经 `hydrateEvidenceIds`：
    优先 `store.getRecordWithEvidence(id)`（`Repository` 已有，返回 `{...record, evidenceIds}`）；
    无此方法时退到 `store.listRecordEvidence(id)`（只喂给有该方法的 store），否则保持原 record
    （最小 fake 不改变）。绝不改写 record、不改变过滤/权限。
  - `read()` 用同一个 `readRecordForRecall`（优先 getRecordWithEvidence），返回 record/clue.source
    带 evidenceIds，`source.evidenceIds` 也补；`fileForHit` 顶部补 `evidenceIds`。
  - projectForStep 的 clue 来自 `buildRecordClue(record)`，record 已带 evidenceIds →
    `clue.source.evidenceIds` 为真实链接（无链接时 []）。
- 回归（`test/recall-router.test.mjs` 新 2 条 → 15 条）：
  1) `recall hit/file/read and three-mode records carry the real record evidence links`：
     真 Repository 插入 question→inquiry→evidence→`linkRecordEvidence`；三 mode 均
     `hit.record.evidenceIds===[evidenceId]`、`file.evidenceIds` 同、read 的 record/clue.source/
     source.evidenceIds 同，三 mode record 深等；附带一个 evidence-linked 的 disputed record
     仍被状态过滤（证明只读、不绕权限），records/evidence 全量 deepEqual 不变。
  2) `projectForStep record clue source carries evidenceIds and handle.read record does too`：
     真 provider/handle 的 projectForStep clue.source.evidenceIds 与 handle.read record 均带
     `[evidenceId]`（fromQuestionId 也同）。
- 全量：`npm test` **tests 604 / pass 604 / fail 0**（602 基线 + 2 回归）；README 计数/说明已更新。