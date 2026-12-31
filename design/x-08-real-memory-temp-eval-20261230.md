# X-08 真实记忆文件暂用评测（只读 pilot，2026-12-30）

> 主人授权说明：盲审/依赖/问卷继续等结果；**真实记忆文件（真实对话内容产生的数据）可暂时用来做数据评测**。本轮只做**只读抽样与结构统计**，不生成任何标签/问卷/研究结论，不把真实正文复制进仓库/报告/聊天；输出只在 `%TEMP%\opencode\` 临时目录。承接 `design/x-08-user-study-plan.md`、`x-08-harness-realdata-note.md`、`x-08-diary-sampling-note.md`（旧报告不改）。

## 1. 真实记忆文件盘点（只读）

| 来源 | 真实内容 | 结构统计（无正文） | 暂用采样（只读） |
|---|---|---|---|
| `~/.dsh/memory/memory.db`（dsh-self-improved real harness memory） | 123 条真实对话抽取记忆 | 全部 active；kind：preference 75 / fact 48；scope：project 84 / global 39；meta：provenance=derived 123、source=llm-extract 123、evidence 非空 123；importance 6–10（6:61, 7:36, 8:21, 9:4, 10:1）；confidence 0.55–0.95；2 projects / 17 sessions；journal_sessions 60 / journal_sources 1768 / journal_derived 123 | `node scripts/x08-sample-harness.mjs --out %TEMP%\opencode\x08-harness-packet-20261230` → eligible **123**、sampled **20**（`harness-native-packet.json` + `harness-native-meta.json`，标签 pending_owner_review） |
| `~/.dsh-fish/diary`（真实鱼日记 markdown） | 40 个日期文件、243 段、14,282 字符；日期 2026-10-31..2026-12-30（最新 2026-12-30.md） | 文件数 40 / 段落 243 / 日期范围如上 | `node scripts/x08-sample-diary.mjs --diary C:\Users\admin\.dsh-fish\diary --out %TEMP%\opencode\x08-diary-packet-20261230` → eligible **243**、sampled **20**（`diary-packet.json` + `diary-meta.json`，标签 pending_owner_review） |
| 真实 associative-memory SQLite `C:\Users\admin\.dsh-associative-memory\associative-memory.sqlite`（迁移的 2264 条旧对话记录） | 2264 条 curiosity/provisional（全来自 12-30 迁移） | 旧只读试跑：autoWrite 20/2264；answered 0；selfRecall 0 | 既有 `%TEMP%\opencode\x08-fm-real-20261230`（meta `evidence/x08-fm-real-20261230.sampling-meta.json`）；标签 0 |
| 真实 fish 会话/事件（元数据只读） | fish home 会话 `session-81eeba34…` 1517 行日志、41 turns、194 steps、166 tool calls、1 条真实 `memory-projection`（textLen 1171）；`events.jsonl` 5807 行 | 只作真实使用背景与运行期投影证据（见 `live-harness-verification-20261230.md`），不当作 am_record 样本 | — |

新 meta 副本（仅计数，无正文）：`evidence/x08-harness-native-20261230.sampling-meta.json`、`evidence/x08-diary-20261230.sampling-meta.json`。

## 2. 用途与边界（不夸大）

- 这些真实记忆文件可作为**临时真实数据评测/pilot 包**：验证 X-08 确定性抽样工具在真实内容上的可复现性、包生成字段过滤（opKey/herWords 等不进入特定包）、并给主人做**非强制**盲评预试；**不是** X-08 完成。
- **没有生成任何标签**：autoWrite/answered/selfRecall/记忆文件 packet 全部仍 `pending_owner_review`；`scripts/x08-review.mjs` 空标签输出 reviewed=0、rate=null（真实 associative-memory 包已试跑，计数见 `x-08-owner-review-workflow-report.md`）。
- 真实 `memory.db` 是 dsh-self-improved 的跨会话记忆（非 associative-memory `am_record`、非 X-08 10 条 answered、非真实 `am_touch` self_recall）；真实日记也是非 `am_record` 的 H4 式 pilot 文本；不能用来回填 X-02/X-07 dependency_autonomy 或替代主人问卷。
- 未改真实 DB/文件；采样脚本均 `readOnly:true` 只 SELECT/读文件；真实正文只在 `%TEMP%\opencode\...` 临时目录，不写入仓库/报告/聊天。
- 若后续需要真实记忆文件做更深的离线评测（如字段分布/召回对照），可继续只读汇总计数；任何需要“判定”的标签仍由主人给。

## 3. 复现命令

```powershell
cd D:\Documents\deepseek-harness\default-workspace\associative-memory-remaining-pack-20261230\associative-memory
node scripts/x08-sample-harness.mjs --out "$env:TEMP\opencode\x08-harness-packet-20261230"
node scripts/x08-sample-diary.mjs --diary C:\Users\admin\.dsh-fish\diary --out "$env:TEMP\opencode\x08-diary-packet-20261230"
node scripts/x08-sample.mjs --db C:\Users\admin\.dsh-associative-memory\associative-memory.sqlite --out "$env:TEMP\opencode\x08-fm-real-20261230"
node scripts/x08-review.mjs --packets "$env:TEMP\opencode\x08-fm-real-20261230" --out "$env:TEMP\opencode\x08-fm-real-20261230-review-empty.json"
```

（前两条为 2026-12-30 实跑；第三条为既有 20:20 只读输出，本轮未再写真实库；第四条为本轮空标签试跑，输出仅计数。）
