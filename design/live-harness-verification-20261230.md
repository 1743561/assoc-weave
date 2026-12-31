# 真实 harness 核实报告 — 新 host bridge 已生效、真实会话投影注入、DB 只读、未确认项清单（2026-12-30）

> 只读核实（真实 `C:\Users\admin\.dsh` 会话日志/ZSTD 解压后仅统计元数据；不打印、不落盘真实对话正文；真实 `associative-memory.sqlite` 用 `readOnly:true`）。未重装、未切 backend、未改真实 profile/config/DB/native 记忆/`dsh-self-improved`、未做真实灰度/回滚。
> 证据 JSON：`design/live-harness-bridge-observation-20261230.json`；旧报告不改（`m0-05-real-fish-bridge-probe-report.md`、`m2-05-real-deployment-readonly-audit-report.md`）。

## 0. 结论

- **已核实：新 host bridge 已在真实 DSH 中生效**。DSH 于 2026-12-30 21:14:06（+08）重启（新进程 PID 4336/10944/12232/17600/30340/30740/32260；live plugin `index.mjs` mtime 21:02:12、`src/plugin/host-bridge.mjs` mtime 21:07:08，均早于重启）；真实 fish 自己的会话 `session-81eeba34-459a-406d-871c-3487c9cd3fad`（cwd bucket `--C-Users-admin-.dsh-fish-home--`）的会话日志中出现 **1 条 `user/message`，source kind=`plugin:dsh-fish-associative-memory`、form=`memory-projection`、provider=`associative-memory-m1`、turnId=`session-81eeba34-…:1`、text length=1171**（event time `2026-12-30T13:15:17.080Z` = 本地 21:15:17；turn 41 step 1；日志行 1504）。这是新桥 `agent/pre-step` 真实调用 `descriptor.beforeMemoryStep → handle.internal.projectForStep → 注入` 的证据。
- **same session 中 native recall 未出现**：会话日志中 `form=memory-recall`/native 日常注入计数为 0；当前 `memory.backend=associative-memory-m1`，与 fish `memory-provider.js:365/:380` 的 `backend==='native'` 硬门一致（native 注入关闭）。
- **`assocmem_touch` 工具已出现在真实会话请求的工具面**（`request/header` / `system/message` / `developer/message` 等字符串出现各 1 次；无 `tool/call` 名为 `assocmem_touch`）。真实会话工具调用统计里 **assocmem_touch 调用次数 0**，与真实 DB `am_touch=0` 一致；工具已注册/暴露但尚未被实际调用。
- **dsh-self-improved 在同会话活跃**：该 fish 会话真实工具调用里 `memory_search=2`、`conversation_search=2`（其自有工具）；`~/.dsh/memory/memory.db` 有 123 条真实记忆（preference 75 / fact 48；全部 active；provenance=derived、source=llm-extract、evidence 非空 123；scope project 84 / global 39；2 projects / 17 sessions；journal_sessions 60 / journal_sources 1768）。**同一真实会话中 associative-memory 投影注入与 dsh-self-improved 工具活动并存**；但本会话日志里没有观察到 dsh-self-improved 的独立“注入 user message”（它是 system prompt/tool 层），所以「两套记忆同时注入文本」仍只算部分观察，不写成完整运行期对照实验。
- **真实 associative-memory DB 保持只读未变**：`am_record=2264`、`am_question=0`、`am_touch=0`、`am_evidence=0`、`am_appraisal=0`、`am_interest=0`、`am_inquiry=0`、`am_audit=0`、`am_contradiction=0`、`am_encounter=0`、`am_do_not_mention=0`、`am_tombstone=0`、`am_idempotency=0`、`am_meta=20`；文件 mtime 仍 `2026-12-30T00:31:06+08:00`。`memory-sync.json` cursor 从之前的 `ev_01MB3FQEQ3WKMS65RFZM71JKW8` 前进到 `ev_01MB3HEH9T1QB136YP874TK7AP`（mtime 21:15:20），`events.jsonl` 5807 行（最后事件 `ev_01MB3HEH9T1QB136YP874TK7AP` at `2026-12-30T13:15:20.762Z`, type=utterance），说明真鱼继续活动、fish 同步游标推进；`projectForStep` 只读，所以 DB 无新行符合设计。
- **真实 config 只读**：`memory.backend=associative-memory-m1`、`paused=false`、`approvedTools={associative-memory-m1:['assocmem_touch']}`；未改动。

## 1. 逐项“未确认/待确认”核实状态

| 之前列出的未确认项 | 核实结果 | 结论 |
|---|---|---|
| 新 host bridge/telemetry/tool 是否在 DSH 重启后加载生效 | 真实会话 `session-81eeba34…` 出现 `plugin:dsh-fish-associative-memory / memory-projection` user message（textLen 1171，turn 41 step 1，21:15:17）；`assocmem_touch` 出现在请求工具面（未调用）；真实 DB 未变 | **已核实生效（投影注入）；tool 已暴露未调用** |
| native 是否同时注入 | 会话日志 native recall 形式计数 0；代码硬门 `backend==='native'` 当前 false | **已核实 native 不注入** |
| dsh-self-improved 是否同时活跃 | 同会话真实调用 `memory_search`/`conversation_search`；`~/.dsh/memory/memory.db` 123 条真实记忆、journal 活跃 | **同会话活跃；独立注入文本未做完整对照，保持 PARTIAL/观察** |
| 真实设置页 UI 点击确认链路 | 仍未打开/未点击；12-30 切换仍是 owner API 确认（非页面点击）；M2-04 真实 settings.section 数据面也未接 | **仍未确认（需主人/真实 UI 验证）** |
| 真实灰度/回滚 | 未调用、未授权、未做 | **仍未确认（需主人明确放行）** |
| X-08 盲评 20 条 + 依赖/自主问卷 | `%TEMP%\opencode\x08-fm-real-20261230` 下没有 labels/questionnaire 文件；真实 DB answered=0、selfRecall=0；真实记忆文件可作暂用评测数据（见下报告） | **等待主人结果；未编造** |
| X-06 #6 callback_hit 口径 | 代码/测试事实不变：`callback_hit` 仅 `record_understanding` 自报 followed、只诊断；技术事实已可由旧报告/测试核对；措辞关闭仍需 lead/主人确认 | **技术事实已核；关闭待确认** |
| X-06 #7 / X-07 dependency_autonomy / X-02 | 均等待真实 X-08 问卷/抽检/真实 touch；X-07 工程入口已接但真实响应 0；真实 `am_touch=0` | **仍 `[~]` / 等待真人数据** |
| M2-06 exit | M2-04 真实 UI、M2-05 真实灰度/回滚、X-08 真人数据仍缺 | **仍 NOT PASSED，不自行改** |

## 2. 真实会话统计口径（只读、仅元数据）

- `session-81eeba34-459a-406d-871c-3487c9cd3fad`（fish home）：日志解压 1517 行；事件类型计数：41 turn/start、194 step/start、166 tool/call、194 assistant/message、65 user/message；user/message source 分布：`user` 38、`runtime-context` 10、`time-context` 9、`fish-wake` 3、`ptc-mode` 3、`skill-catalog` 1、`plugin:dsh-fish-associative-memory/memory-projection/associative-memory-m1` **1**。
- 同会话工具调用名统计：`pwsh`70、`bagu_guard`46、`read`16、`write`8、`send_meme`4、`grep`4、`her_recall`3、`memory_search`2、`conversation_search`2、`glob`2、`her_note`1、`her_soul`1、`cua_run_code`1、`book_shelf`1、`book_read`1、`growth_commit`1、`bili_look`1、`bili_watch`1、`read_image`1；**无 assocmem_touch**。
- 其他真实会话：`295b50c1…`（workspace）无 memory-projection；`session-f0da0bca…`（workspace）无 memory-projection，self-improved 工具 `memory_search=3`、`conversation_search=2`；说明当前 projection 只在 fish 自己的 owner:desk 会话真实命中（其他 workspace 会话不在 fish session ledger/非 owner:desk 时 gate 正确拒绝，符合 Session Gate 设计；未做额外验证）。

## 3. 复现/证据

```powershell
# 只读检查真实会话 ZSTD 日志中的事件元数据（不输出正文）
node "$env:TEMP\opencode\inspect-real-sessions.cjs"   # 已在本地生成；本报告数字来自该只读检查
# 只读检查真实 associative-memory.sqlite 计数
node "$env:TEMP\opencode\fm-counts2.cjs"
# 只读查看 fish 配置/同步游标
Get-Content C:\Users\admin\.dsh-fish\memory-sync.json
```

- 结构化证据：`design/live-harness-bridge-observation-20261230.json`（仅计数/元数据，无正文）。
- 未改任何真实文件/DB/配置/日志；未重启或停止 DSH；只读访问 `.dsh` 会话 ZSTD 与 `.dsh-fish`/`.dsh/memory` 文件。
