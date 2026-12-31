# M15 波独立审查（M15-06 / M15-07 / M2-03）

日期：2026-12-27。审查范围：任务清单原文、design/architecture 相关段、三份新报告、代码与测试；实跑全量与三份新增测试。

## 裁决（≤500 字）

裁决：先修，不可交付。npm test 480/480；新增18/8/15全过。高：M15-06日限/curious可由handle.write(open_question,origin=encounter)绕过，同日实测连开2题；M15-07 association的recordUnderstanding/markCandidate信任顶层channelId，附带伪值可绕过channel-scope DNM。中：DNM词过滤仅扫问题text/herWords/gap.missing，whyNow/gap.known随recall整对象泄露；forget后associationState仍回候选、residual=0；export/backup/rotate只到service，handle/provider不可达。缺：多入口日限、伪造scope、问题次字段、forget缓存与接线端到端负测。

## 修复复验（2026-12-27 17:44）

- 全量 `npm test`：**499/499**（exit 0）；encounter-service 24、dnm-fullpath 11、cleanup 16、cleanup-wiring 2、bug-hunt-round6 7 均单跑通过。
- 原问题 2（伪造顶层 channelId）、3（DNM 问题次字段）、4（forget 后 association 缓存）、5（cleanup 接入 handle）均已修复；旧复现脚本分别得到被拒/被滤/空候选，cleanup wiring 测覆盖 handle 路径。原问题 1 的日限部分已下沉到 `openQuestion` 同事务：同一 UTC 日经 `handle.write` 第一次成功、第二次 `DAILY_LIMIT`；ttlMs 配置也生效。002 迁移及旧断言无需再改，全套回归通过。
- **仍未闭合（原问题 1 的 curious 部分）**：`handle.write({action:'open_question', origin:'encounter', curious:false, ...})` 仍能成功开题（`handle.write` 路径同前，`write-service.mjs` 对 encounter-origin 只加了日限，没有 `curious===true` 闸门；`handle.internal.open_question` 同样直通）。复现：`../_tmp/m15-wave-rereview-curious-false.mjs`：显式 `curious:false` 的第一题 `openedOk:true`。按设计“只有 curious===true 且 herWords 非空才 open_question(origin='encounter')”，这仍是入口绕过，**暂不可交付**。
- 结论：其余原高/中项可判闭合；待补上 direct `open_question(origin='encounter')` 的 `curious===true` 强校验（或禁止该入口、仅允许 spark），并补 `curious:false`/缺 curious 的 handle/internal 负测后，可再判交付。
- **终验（17:50）**：`write-service.mjs` 已在 encounter-origin 分支强制 `request.curious === true`；`sparkEncounter` 传递 `curious:true`，两入口的负测已补。实跑 `npm test` **501/501**；旧 `../_tmp/m15-wave-rereview-curious-false.mjs` 两题均 `NOT_CURIOUS`、0 条 encounter 题。上述剩余项闭合，**可交付**。

## 实际测试

- 项目工作目录实跑 `npm test`：exit 0；`tests 480 / pass 480 / fail 0`（Node v24.22.2）。
- 新增文件单跑：`test/encounter-service.test.mjs` 18/18；`test/dnm-fullpath.test.mjs` 8/8；`test/cleanup.test.mjs` 15/15；合计 41（439 + 41 = 480）。数字与报告一致。

## 问题（按严重度）

### 1. 高 — M15-06 每日 1 问与 curious 闸门可从公开写入口绕过

- 证据：`src/services/write-service.mjs:603` 的 `openQuestion(origin='encounter')` 只校验 Encounter 存在、`state=noticed`、TTL；它不检查 `curious===true`，也没有每日 1 问限制。`src/provider/handle.mjs:1091` 的 `handle.write({action:'open_question'})`（以及 `handle.internal.open_question`，`handle.mjs:1295-1299`）直接转发到它；M15-06 的日限只存在 `src/services/encounter-service.mjs:526-535`（`sparkUsedToday`）。
- 复现：`../_tmp/m15-wave-review-repro.mjs`。绑定 `owner:desk` 后 `recordEncounter` 两次，再经 `handle.write({action:'open_question', origin:'encounter', originEncounterId, ...})` 两次，未传 `curious`；两次均 `ok:true`，同 UTC 日 `aw_question` 有 2 条 `origin='encounter'`。因此“所有入口守每日≤1”不成立；`curious/herWords` 闸门也可从该入口绕过（`herWords` 由 openQuestion 自身必填，`curious` 完全不要求）。
- 建议：将 `origin='encounter'` 的唯一合法写入口收敛到 Encounter spark（或让 write-service 对 encounter-origin 强制同事务日限 + `curious===true` 检查），拒绝绕过路径；为 `handle.write` / `internal.open_question` 两个入口补同日第二次被拒负测。

### 2. 高 — M15-07 association 的 DNM scope 可由调用者顶层 `channelId` 绕过

- 证据：`src/provider/handle.mjs:674-699` 的 `recordUnderstanding` 与 `:706-724` 的 `associationMarkCandidate` 把 `...args` 透传，没有像 `associate`（`:651-655`）那样强制 `channelId:'owner:desk'`；`src/services/association-service.mjs:734-739` 与 `:838-840` 优先取顶层 `request.channelId` 构造 DNM matcher。`src/provider/session-gate.mjs:150-159` 只校验 `context.channelId`，不校验顶层字段。
- 复现：`../_tmp/m15-wave-review-dnm-repro.mjs`。正常 `context.channelId=owner:desk` 时，scope 为 `channel:owner:desk` 的 record-target DNM 使候选在 `associationState` 中消失；保持同一有效 context、额外传顶层 `channelId:'channel:group:forged'`，`handle.internal.record_understanding` 成功创建 note，`handle.internal.association.markCandidate` 成功返回被隐藏候选（含 `targetMemoryId/why`）。说明作用域硬过滤可被上游参数字段击穿。
- 建议：provider 对这两个入口强制 `channelId=owner:desk`，或从 Session Gate 绑定推导并忽略调用者顶层 `channelId`；补带伪造顶层字段的 scope 负测（含 record/term、session/channel）。

### 3. 中 — M15-07 term DNM 只扫问题的部分文本字段，recall 仍回整对象

- 证据：`src/services/dnm.mjs:115-118` 的 `questionDnmHaystack` 只拼 `text / herWords / gap.missing`；`src/services/recall-service.mjs:633-647` 用 `dnm.blocksQuestion` 后把完整 `question` 放进 `questions[].question`。问题还有 `whyNow`、`gap.known`、`gap.guesses` 等明文。
- 复现：`../_tmp/m15-wave-review-dnm-question-repro.mjs`。term DNM=`渡鸦`；问题 `text='这种鸟能记多久'`、`gap.known=['渡鸦会认人']`、`whyNow='刚才看到渡鸦，所以好奇'`，query=`这种鸟`。`blocksQuestion=false`，`recall.questions[0].question` 原样带出 `whyNow` 和 `gap.known`（含禁提词）。
- 建议：DNM term 覆盖所有会返回的问题文本字段（至少 whyNow/gap.known/gap.guesses），或 recall 返回清洗后的 question 投影并统一硬过滤；补次级字段命中用例。

### 4. 中 — M2-03 `delete_residual=0` 不是全现场：forget 后 association 内存态仍回旧候选

- 证据：`src/services/cleanup-service.mjs:354-495` 的 `measureDeletionResidual` 只扫 canonical、FTS、vector guard、receipt、audit、meta（和可选注入 probe）；不扫 association 的 turn-state/notes。`src/services/association-service.mjs:345-365` 的 `stateView` 只按 DNM 过滤，不按 tombstone/forgotten 重检。forget 也没有失效 associationService 内存态。
- 复现：`../_tmp/m15-wave-review-forget-repro.mjs`。生成候选后经 `handle.internal.control.deleteRecord` 遗忘目标；canonical 已是 `state=forgotten, gist='', herWords=null` 且 `deletion_residual=0`，但同轮 `handle.internal.associationState` 仍返回 `assoc_fr_1`（fixture 的 `edge.why` 设为含该 gist），其 `why` 仍含被抹掉的 gist 文本。架构 §5 明确“可检索现场（canonical、FTS5、向量、注入与缓存）”为目标 0；当前报告把缓存/注入排除在 checks 外。
- 建议：forget 时使该记录的 association 候选/notes 失效或（读时）按 canonical state/tombstone 过滤；`deletionResidual` 自动接入 recall/association/投影可见性探针，至少不要对已存在缓存返回 0；补同 turn forget 后不可再读/不可再 record_understanding 的测试。

### 5. 中 — M2-03 导出/备份/轮转未接到 owner 可达入口

- 证据：全 `src/provider` 无 `cleanup/exportData/createBackup/rotateBackup` 引用；`src/provider/handle.mjs:1235-1244` 的 `transfer.exportSnapshot` 仍返回 `entries: []` 空 stub。`src/services/cleanup-service.mjs:1109-1118` 的这些能力只挂在直接创建的 service 对象上。报告自己列在“需别组接线”。
- 影响：测试能证明 service 级函数可用，但当前 provider/handle 没有主人可调用的导出/备份/轮转路径，无法满足 M2-03 的端到端验收；`transfer.exportSnapshot` 也不是可用保底。
- 建议：将 owner-gated 的 export/backup/rotate 接入明确入口（含 Session Gate、全局 pause、ownerId/路径边界测试），并加 provider→handle 的端到端测试；未接前不要把 M2-03 标完整交付。

## 已核通过/注意

- M15-06 服务层：`record_encounter` 只写 `aw_encounter`+audit，`state=noticed`、TTL=provider now+24h（非 occurredAt+24h），sourceKind 校验；spark 的 state/TTL/curious/herWords 判定与拒绝态；不写 record/evidence/touch，不触发 index；sweep 仅 noticed、`now>=ttlAt`、坏 ttlAt 隔离、显式 opKey 回放/冲突与 no-op 不膨胀回执均有测试且通过；provider 的 record/spark/ignore/sweep 入口做了 gate/pause 测试。但上述 bypass 不在这些测试内。
- M15-06 边界：日界使用 UTC（`encounter-service.mjs:179-183`），北京时间 08:00 换日；报告已自陈但“每天”的产品时区未定义，需 owner 确认（若要求本地日则应改口径+补边界）。另 `createEncounterService({ttlMs})` 只校验/暴露该值（`:262-264`），`recordEncounter` 的 `createEncounter` 调用未传 ttlMs，默认 24h 正常但自定义值不会生效（低危，未列入上表）。
- M15-07 正常路径：同一套 `dnm.mjs` 已覆盖 recall hits/files/gaps/questions、read、projection hits/questions/callbacks、association 新候选/重放/state、indexer.search、cleanup.exportData（service级）；source/expiresAt/revoked/失效边界及“只过滤不删”测试通过。Session Gate 下的 session/channel 正常 scope 矩阵无过度过滤；伪造顶层 `channelId` 是缺口（问题 2）。`indexer` 没有 read-by-id API；by-id 是 `recall.read`，已过滤。`control.list`/`recordView`/`whyRemembered` 对 owner 可见未过滤，属于管理面豁免：若按任务字面“全部 read”则需补显式设计/测试决策。
- M2-03 主体：forget 同事务 `state=forgotten`、gist=''、herWords=null、tombstone、hash-only audit、FTS DELETE；FTS 异常 DROP 失败则回滚；新 opKey/旧 forgotten 修复；重开/重启/rebuild 不复活；audit/receipt 无正文；backup rotation 只动前缀文件且旧备份保留至轮转；export 默认脱敏/owner gate/DNM；002 迁移保留行/索引/16 表和 FK 且只对 forgotten 放宽 CHECK。`schema.test`/`indexer.test` 把旧迁移版本预期改为 2，是必要的版本演进，不是弱化断言；全量通过。向量仍为不可用 fallback，只验证 canonical guard，真实 vector path 未验收。

## 缺失验收

1. M15-06：`handle.write(action=open_question, origin=encounter)` 与 `internal.open_question` 的日限、curious、herWords 负测；本地时区口径测试。
2. M15-07：带伪造顶层 `channelId` 的 association 负测；term DNM 命中 `whyNow/gap.known/gap.guesses` 的 recall 整对象负测；管理面是否豁免的明确决策。
3. M2-03：forget 后同轮 association/cache 不可读的负测和 `deletion_residual` 自动探针；provider/handle 的导出、备份、轮转 owner 端到端测试；真实向量路径只有在接入后才可宣称 residual 覆盖。
