# Associative Memory · 给 GPT-6.3 的任务交接包 v1.1

> 生成：2026-12-27 19:45（Asia/Shanghai）｜维护：lead｜v1.0 的 19:28 快照已更新为 19:41 任务表快照
> 项目：`associative-memory/`；规范：`design/associative-memory-design-v1.0.md`、`design/associative-memory-architecture-v1.0.md`
> 任务母表：`design/associative-memory-tasks-v1.0.pending-update.md`（19:41 快照；19:11 正本被占用尚未覆盖）
> 本包只做分工，不新增设计决策；边界与 DoD 全按任务母表 §6。

## 0. 先看结论：还剩多少

**最新任务母表账面（45 个编号任务行）：27 个 `[x]`、8 个 `[~]`、10 个 `[ ]`；另有 9 个 DEC 等主人拍板。全量 npm test：642/642。**

| 区 | 总数 | `[x]` | `[~]` | `[ ]` | 说明 |
|---|---:|---:|---:|---:|---|
| M0 契约／隔离验证 | 9 | 4 | 1 | 4 | M0 gate 仍未过；M0-05 为部分实测 `[~]` |
| M1 owner:desk 最小读写 | 10 | 10 | 0 | 0 | 含 M1-09-C1；gate PASS（仅隔离实现层） |
| M1.5 lifecycle／联想／双模 | 11 | 11 | 0 | 0 | M15 gate PASS（仅本地／隔离） |
| M2 consolidate／transfer／界面 | 6 | 2 | 1 | 3 | M2-01 已过独立 review；M2-04 只有后端无真实 UI |
| X 外审关闭／指标／研究／台账 | 9 | 0 | 6 | 3 | X-01…06 只写了“设计已回” |
| **合计** | **45** | **27** | **8** | **10** | 另 DEC-01…09 共 9 项 `[i]` |

**19:28→19:44 的新变化（已写入 19:41 的 pending-update；正本被占用、未覆盖）：**

- **M2-01 → `[x]`**：provider／handle／index／recall 接线完成并过独立 review（`design/m2-01-consolidate-report.md`）；`consolidate-provider-wiring` 12 测。修了 rollback 后旧 apply STALE、changeSet session 过滤。
- **M2-04 → `[~]`**：设置／审计**后端** view-model + JSON 完成（`design/m2-04-settings-report.md`），settings 10 测；修 export channel 归一、anchor 验证、now 固定。**没有真实 Electron／fish 设置页 UI，不能标 `[x]`。**
- **M0-05 → `[~]`**：隔离 host 部分验证（`.isolated/m0-05/REPORT.md`）：首绑无 projection、wake-now、release 门等。**未证**：release 后纯读 helper、真 `createAssociativeMemoryProvider` 的 Session Gate／projection-runtime、handle.manifest／status 仍只对 fake。
- **bug-hunt M2 round1**：`bug-hunt-m2-round1.test.mjs` 6 测；总全量 **642/642** = 614 baseline + consolidate wiring 12 + settings 10 + bug-hunt 6。**19:44 我复跑 `npm test`：642/642，exit 0**。注意：**642 只是本地／隔离基线，不代表 M0 或真实接入通过**。

**最新母表上还有 18 条没打 `[x]`（8 条 `[~]`、10 条 `[ ]`）**：M0-05（[~]）、M0-06、M0-07、M0-08、M0-09；M2-02、M2-04（[~]）、M2-05、M2-06；X-01…06（待关闭证据）、X-07、X-08、X-09。**最大阻塞仍是 M0 gate**：真实 host／shared／pre-tool／真实签名未验；真实接入、backend 切换、灰度一律不允许。M15 矩阵里还余 8 条 NOT_VERIFIED、1 条 GATE_PENDING（见 `design/m15-gate-report.md`；其中 reviewAt 队列已被 M2-04 后端部分补上，需复核）。

### 不要派给外援的（lead／主人自留）

- **M0-09** 停止门／向量冻结：要先收齐 M0-05…08，由 lead 判 stop/go。
- **M2-05** 灰度切换与回滚：被 M0-09 和真实 UI 卡住。
- **M2-06** 双模验收与 M2 exit：gate，必须 lead 复核。
- **X-08** 用户研究：要真人 30 天回访／盲评，不是工程活。
- **DEC-01…09**：待主人拍板，模型不能自定阈值或范围。

## 1. 给 GPT-6.3 的六张任务卡（按优先级）

> 通用要求：动手前先读任务母表对应行 + 设计／架构原文；只改你这一卡涉及的文件；不写新设计。做完交一份 `associative-memory/design/<ID>-report.md`（改动文件、测试命令与结果、未解边界），不要自己判 gate 通过，也不要把别人的状态行改成 `[x]`。基线：`npm test` 632/632、exit 0。

### 卡 A｜M2-02 transfer 六步（P0，代码，最大的一块）
**依赖**：M2-01 已完成并过独立 review（`design/m2-01-consolidate-report.md`），可开工。
**任务原文**：实装 `freeze → exportSnapshot → backup → stage → removeSource → activate`；快照保留 id、来源、scope、anchor、curiosity／touch、tombstone、未知字段；失败保持暂停并重试同一目标；不复活 forgotten；校验和与状态链（prepared → backed-up → staged → source-removed → activated → complete）；测每步失败、重试、激活；不自行切换。
**起手**：`src/provider/handle.mjs:2227-2257` 目前是占位 stub（`schema:'dsh.memory-snapshot'`, version 1）；`src/services/cleanup-service.mjs` 的 export 只能当参考，它**不**包含 tombstone／未知字段，不能直接当 transfer 快照。设计原文：`design/associative-memory-design-v1.0.md:399-402`。
**交付**：新 service（建议 `src/services/transfer-service.mjs`）＋provider/handle 接线＋`test/transfer-service.test.mjs` / `test/transfer-provider-wiring.test.mjs`＋`design/m2-02-transfer-report.md`。尽量用现有 16 张 canonical 表／`am_meta`／`am_audit` 存迁移状态；若必须加表/迁移，先写进报告向 lead 提，不擅自改 v1.1 schema。
**验收要点**：① 六步和链式状态真可重放／可核对，步骤失败后仍保持暂停且可用同一目标重试；② 快照 round-trip 不丢 id、source/provenance、scope、anchor 字段、curiosity/touch、tombstone、未知字段（`extensions` 等）；③ forgotten 不复活；④ 校验和、状态链、幂等；⑤ 每个失败点、重试、activate 有测试；⑥ 权限重验（Session Gate、enabled、未 global pause、generation），只 owner:desk；⑦ provider 不自行切 backend，不碰真实 profile。迁移不含日记、便条、约定、人格或原文档案。
**不做**：不做真实 fish 切换／真实后端；不把 M0 未验的真实 transfer 返回字段说成已验；真实 fish 的 transfer 验证对 `stage` 返回值若缺 hash/count 会停在 removeSource 前——本地实现先按隔离契约，有未知字段就写“未证实”。

### 卡 B｜X-07 指标字典与埋点（P1，代码＋文档，独立）
**任务原文**：指标名、单位、分母、观察窗、判定者成文并接事件（recordId／opKey／turnId／mode）：`write_gate_pass_rate`、`recall_success`、`callback_hit`（仅诊断，另记 `callback_said`／`dropped`）、`encounter_spark_rate`、`encounter_distraction_rate`、`mode_misroute`、`dormant_revive`、`contradiction_age`、`provenance_coverage`、`deletion_residual`、`index_lag`、`index_retry`、`touch_side_effects`、`touch_attestation`、`anchor_stats`、`dependency_autonomy`。以 fixture 验分母；不把观察指标当硬验收（`tool_share` 亦然）。
**起手**：定义见 `design/associative-memory-architecture-v1.0.md:278-297`；现状已有 index_lag／index_retry、cleanup 的 deletion_residual、touch 审计、confidence 等可复用。缺口是统一的指标事件／聚合与分母 fixture。
**交付**：`design/x-07-metrics-report.md`（每项：名称、单位、分母、观察窗、判定者、数据来源／事件、已知缺口）＋最小指标服务／事件契约＋fixture 测试＋必要的 provider 内部读入口。需真人问卷的 `dependency_autonomy` 等只定 schema，**不要编造数据**，标 X-08 未做。
**验收要点**：分母都有 fixture 反例；`callback_hit` 只作诊断，不参与硬验收；`write_gate_pass_rate` 的 anchor 不计好奇；`recall_success` 分母是召回候选不是注入次数；`deletion_residual=0` 只指清理后可检索现场；事件只带 id／枚举／hash，不带原文；不改 v1.1 规则。

### 卡 C｜M0-06 shared／generation 读数与真实 fail-closed（P0，只读实测）
**依赖**：M0-04（已有）＋ M0-05 的部分报告（19:23，`[~]`）。**任务**：查 1.3.5 是否真有公开接口可读 `privacy.sharedSession`／generation；有则验证切换／撤权后旧绑定立即失效；没有则把 owner:desk-only 与“不能宣称已判 shared”写成结论和回归，其他 channel 全部 fail-closed。
**起手线索**：`m15-08` 说 1.3.5 无此公开 API，`shared-policy` 的 reader 只是注入测试缝；要去实证而不是复述。隔离实测可照 `.isolated/m0-05/REPORT.md` 的隔离 headless 法；报告建议 `design/m0-06-shared-report.md`，探针放 `.isolated/m0-06/`。
**验收**：有可复现 probe／测试或明确“无公开 API”证据（文件/函数/调用点）；说明 shared 判定当前只到 fallback；不改真实 profile／backend；DEC-08 仍待主人拍板。

### 卡 D｜M0-07 pre-tool hook／检索通路（P0，只读实测）
**任务**：验证 fish 是否有 web pre-tool hook；没有则确认 `curiosity_search`／`curiosity_fetch` 是唯一受预算／脱敏的 provider 通路，并记录可批准工具；测能拦／不能拦的边界。未过只能承诺 provider 自己的通路，不写“全部已保证”。
**起手线索**：见 `design/associative-memory-design-v1.0.md:404-409`、`design/m15-09-web-report.md` 的未解。输出 `design/m0-07-pretool-report.md` + `.isolated/m0-07/` 探针／测试（若无需写产品代码就不写）。DEC-09 仍待主人拍板。
**验收**：有实际调用点/源码/探针证据；列明“覆盖／不覆盖”；真实 fish 原生 web 工具没被拦时要写清。

### 卡 E｜M0-08 write／update／consolidate 真实签名（P0，只读实测）
**依赖**：M0-05（部分报告已在，`[~]`）。**任务**：实测并记录 1.3.5 的 `write`／`update`／`consolidate` 真实入参、返回、错误码和调用点（含其余 handle 方法形状）；写进 fixture 契约向量并测真实向量漂移会失败。无调用点就记“未证实”，按 provider 自定义签名冻结并写清。
**验收**：报告 `design/m0-08-signatures-report.md`；每项有证据或“未证实”；改冻结向量／测试；不修改 fish 源码／真实数据。注意保持现有 contract-vector 测试与 M15-11 冻结矩阵的边界一致性。

### 卡 F｜X-09 文档与决策台账（P2，文档，低风险）
**任务**：建立 v1.1 条款 → 任务 → gate 证据的追溯表；维护 DEC 拍板台账（DEC-01…09 的状态／卡到哪／工程默认）；每 gate 把 probe report／测试证据挂回。**只回填，不改设计正文、不重写规则、不替 lead 判 gate。**
**交付**：新文件建议 `design/associative-memory-traceability-v1.0.md`（可另给 CSV）；每条有路径与行号或明确“未找到”；已拍板的 DEC 才移动状态；没有任何证据的项不得抄成 `[x]`。**验收**：任务 ID 全覆盖、无孤证、原文引用准确、能一页看出 ledger 和缺口。

**候补（先不动主表）**：X-01…X-06 外审关闭证据审计可以单独派给模型做：按母表每行逐项对证据，写“可关／缺什么”，不替 lead 改状态。

## 2. 交接边界（照任务母表 §6 再念一遍）

- **不碰真实数据**：不改真实 DSH profile、真实 fish `memory.backend`、native 记忆、`dsh-self-improved`、`events.jsonl`、memsys、真实 fish 文件；只能隔离目录／临时 SQLite（`os.tmpdir()` → 后置清理）／内存。
- **不写新设计**：不重开 v1.1 已定规则（anchor 第二入口、M1 控制面、cooling floor 等）；缺定义就在报告里列 lead 拍板点。不写 beliefs／人格／成长账本；不建群共享记忆；不接外部向量／图服务；不新增 fish 定时器；派生索引不当第二真相源。
- **权限口径**：只有字面量 `owner:desk`；shared 拿不到时只 owner:desk-only fallback，不能宣称“已判 shared”；不把 callback_hit 当成功验收；mode 不能扩权；不能伪造 curious／touch。
- **证据口径**：每个 `[x]` 要有测试/报告/可重跑命令；正反例＋拒绝分支；报告必须列改动文件、运行命令、实际 exit、未决边界。**632/632 只是本地隔离基线**，不能当 M0／实机／真实用户验收。
- **别抢文件**：新报告用各自 `<ID>-report.md`；不要改别人代码；不要给任务母表批量改状态。改完告知 lead 复核。

## 3. 推荐开工顺序

1. **卡 A｜M2-02 transfer**（唯一剩余的大块本地 M2 实现，解锁 M2-06 的一大半）。
2. **卡 C／D／E｜M0-06／07／08**（都是只读实测，可并行；过一阵就能补 M0 gate 的缺口）。
3. **卡 B｜X-07 指标**（可与卡 A 并行，独立）。
4. **卡 F｜X-09 台账**（低风险文档，随时）。
5. lead 这边：收 M0-05 的未证尾项（release 后纯读 helper、真 provider Session Gate／projection-runtime、handle.manifest／status）；M2-04 的后端已 `[~]`，下一拆是真实 UI；再决定 M2 gate 何时开。
