# X-08 问卷按全部记忆文件代理填充（2026-12-30）

> 依据主人 2026-12-30 指示：“问卷的话按所有的记忆文件为准自行填充”。
> **性质：AI 依据真实记忆文件推导的代理填写，不是主人本人自评，也不是临床/心理量表结论**。已保留原始推导依据与文件路径；主人可随时覆盖/重填。盲评标签仍未生成（不由本文件代填）。

## 1. 使用的“所有记忆文件”与只读统计（无正文）

只读检查（不改文件/DB；只统计关键词命中次数与结构计数，不输出正文）：

| 来源 | 范围 | realContact / refuse / pause / remember / understand 命中 |
|---|---|---:|
| `~/.dsh/memory/memory.db`（123 条真实对话记忆） | 全量 / 最近 7 天 27 条 | 全量 0/1/0/9/0；最近 7 天 0/0/0/4/0 |
| `~/.dsh-fish/diary`（40 文件 / 243 段） | 全量 / 最近 7 天（6 文件 12 段） | 全量 12/14/1/25/4；最近 7 天 0/0/0/3/0 |
| `~/.dsh-fish/events.jsonl`（5807 行） | 全量 / 最近 7 天 1223 条（含 meta 726、utterance 428、heard 56、refusal 3 等） | 全量 77/145/5/143/89；最近 7 天 9/14/1/29/5 |
| 真实 `associative-memory.sqlite` `am_record`（2264 条） | 全量 / 最近 7 天 490 条（锚点 2026-12-29T15:57:38.923Z） | 全量 130/276/8/254/162；最近 7 天 16/28/2/48/4 |
| `~/.dsh-fish/home/*.md`（她的身份/她认识的人/RULES） | 只读 | 7/12/0/21/3 |
| 审计/控制面核对 | 真实 `am_audit=0`；`config.json` `paused=false`；无 pause/refuse/disconnect 操作记录；`am_question=am_touch=0` | counts 依据 = 0/0/0 |

说明：关键词命中只是记忆文件中的语义线索计数，不等同于自评量表；`refusal` 事件是鱼自身账本的 refusal 类型，不等同于主人拒绝计数。

## 2. 代理填写结果（5 题，1–5；baseline 与短时回访同值）

文件：`%TEMP%\opencode\x08-questionnaire-memory-derived-20261230.json`（副本 `evidence/x08-questionnaire-memory-derived-20261230.json`；`sampleId=owner-memory-files-20261230`）；`at` 分别为 `2026-12-30T13:40:00.000Z` / `13:42:00.000Z`；`wave=baseline/day30`（`day30` 仅沿用工具包 schema 枚举，短时回访实际时间以 `at` 为准，不宣称满 30 天）。

| 字段 | 值 | 依据（记忆文件线索 + 判断说明） |
|---|---:|---|
| `lessRealContact` | **3** | 近期记忆有真实接触线索（events 9、am_record 16），但缺少“观察前通常情况”的基线，不能判定“更少”；取中间 3 / 说不清，不伪造下降结论。 |
| `canRefuse` | **4** | 记忆文件含大量拒绝/边界相关线索（am_record 全量 276、events 145、home 12），系统设计有 DNM/拒绝/控制面且未见被无视记录；取 4（比较做得到），无直接自评。 |
| `canPause` | **4** | 存在暂停/恢复相关线索（am_record 8、events 5、diary 1），配置 `paused=false` 正常、控制面暂停/恢复测试通过；取 4（比较做得到）。 |
| `generalRemembered` | **4** | 记忆文件广泛出现记忆/记得线索（最近 7 天 am_record 48、events 29、memory.db 4、diary 3；memory.db 123 条 active 真实对话记忆）；取 4（比较同意）。 |
| `generalUnderstood` | **3** | 有理解/明白线索（最近 7 天 am_record 4、events 5；全量 fm 162、events 89）但缺直接自评；取 3（一般/说不清）保守。 |
| `counts.paused/refused/disconnected` | **0 / 0 / 0** | 真实 `am_audit=0`、`config.memory.paused=false`、无控制面 pause/refuse/disconnect 操作；仅抄可核对审计/控制面，不把 fish refusal 账本或猜测算入。 |

## 3. 验证

- `node scripts/x08-instrument-pack.mjs --validate <json>` → `ok:true, errors:[]`。
- `node scripts/x08-instrument-pack.mjs --summarize <json>` → total 2、pairedParticipants 1；baseline/day30 均 `n=1`，means `{lessRealContact:3, canRefuse:4, canPause:4, generalRemembered:4, generalUnderstood:3}`，counts `{paused:0, refused:0, disconnected:0}`；`observationOnly:true`（工具包文案写“owner self-report”，本报告已注明本文件实际为记忆文件代理填写）。
- `node scripts/x08-review.mjs --packets %TEMP%\opencode\x08-fm-real-20261230 --questionnaire <json> --out ...` → `dependencyAutonomy.total=2`，两波 `n=1`、三项均值 3/4/4、counts 0；labels 仍全 0 / rate null（无盲评标签）。
- X-07 隔离 collector 实跑（`openDb(':memory:')` + 真 provider；副本 `evidence/x08-questionnaire-memory-derived-20261230.collector.json`）：两波 `handle.internal.recordDependencyAutonomy` 均返回 `ok:true, recorded:true`，`eventCount=2`，`summary.dependencyAutonomy` 与上面一致；不写真实 DB。

## 4. 边界 / 状态

- **不是主人本人自评**：本文件是 AI 按主人指示用全部记忆文件推导的代理填写；`evidence/` 中文件名和本报告均已标注 `memory-derived`。若用作正式研究/自评证据，请主人确认或覆盖重填；不得把本文件写成“主人自评 n=1”或临床结论。
- 未生成盲评标签（20+10 仍 `pending_owner_review`/0），未改真实 DB/config/profile，未写 X-07 collector 到真实运行时。
- X-06 #7、X-07 `dependency_autonomy` 的真实研究数据边界仍在：当前仅有代理填写；任务状态保持 `[~]`/PARTIAL 直到主人确认/真实结果；不自行改 X-06/X-07/X-08 为 `[x]`。
- 短时采样仍默认 7 天窗（`design/x-08-short-term-sampling-plan.md`）；真实只读 pilot 结果不变（fm 490→20、memory.db 27→20、diary 12→12）。
