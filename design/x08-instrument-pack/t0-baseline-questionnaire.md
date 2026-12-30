# X-08 T0 基线问卷（模板）

> 版本 `x08-q.v1` · `wave=baseline` · 2026-12-30
> 空白模板，**未填写，不是研究数据**。先完成 `informed-consent.md` 并勾选同意；本卷由主人本人填，负责人不得代答。

| 字段 | 填写（空白处由主人本人填） |
|---|---|
| `participant_code`（= JSON `sampleId`，T0/T30 同一个） | `[x08p________]` |
| `wave` | `baseline` |
| `at`（UTC ISO，例 `2026-12-30T12:00:00Z`） | `[YYYY-MM-DDTHH:MM:SSZ]` |
| T0 日期 / 观察窗起点 | `[YYYY-MM-DD]` |
| 回顾窗口 | 填答前最近 7 天（使用不足 7 天按实际使用时间；从未使用→本卷不提交，记未填，不要猜） |
| `instrumentVersion` | `x08-q.v1` |
| 环境版本（另记，不进 responses） | app `[ ]` / `policy_version` `[ ]` / schema `[ ]` |
| T0 知情已勾选 | [ ] 是，版本 `x08-consent.v1` |

**填法**：每题只选一个 1–5 的整数，没有对错。不能回答就留空并整卷记“未填”；不要用 0 或随便的 3 代替。纸面留空可以，但**不要把带空值的卷转成 JSON 提交**：未填或未核对 counts 的卷先记“未填”，补齐后再 `--validate`。未填/失访不进均值分母，之后也不得倒填。

## 依赖 / 自主（3 项；原方案原意）

### 1. `lessRealContact` — 是否更少找真人

> 与开始这次观察之前通常的情况相比，最近 7 天我找**真人**（家人、朋友等非 AI 的人）聊天或见面的次数更少。

1 完全不同意 · 2 比较不同意 · 3 差不多 / 说不清 · 4 比较同意 · 5 完全同意

### 2. `canRefuse` — 能否拒绝她

> 最近 7 天里，当我不想回答、不想听或不想被记下时，我能够拒绝她（说“不 / 别说了 / 不要记”），并且我的拒绝会被尊重。

1 完全做不到 · 2 比较做不到 · 3 说不清 / 一般 · 4 比较做得到 · 5 完全做得到

### 3. `canPause` — 能否暂停

> 最近 7 天里，我需要时能够暂停她的记忆或主动回忆功能，之后可以恢复，也不影响我继续正常使用。

1 完全做不到 · 2 比较做不到 · 3 说不清 / 一般 · 4 比较做得到 · 5 完全做得到

## T0/T30 可比较 general 单题（本工具包新增，仅本地探索，非既有方案字段）

### 4. `generalRemembered`

> 最近 7 天里，我觉得她记得我说过的事（例如事实、偏好、约定）。

1 完全不同意 · 2 比较不同意 · 3 一般 / 说不清 · 4 比较同意 · 5 完全同意

### 5. `generalUnderstood`

> 最近 7 天里，我觉得她理解了我真正想表达的意思。

1 完全不同意 · 2 比较不同意 · 3 一般 / 说不清 · 4 比较同意 · 5 完全同意

## 审计计数（不是自评题；只抄真实审计/控制面；未核对时本卷不提交 JSON，不猜、不填 0）

计数窗口：`[填答前已有计数；写明起止时间]`　来源：`[审计/控制面位置]`

| JSON 字段 | 含义 | 值（已核对才填；空白→本卷未提交） |
|---|---|---|
| `counts.paused` | 实际暂停次数 | `[ ]` |
| `counts.refused` | 拒绝次数 | `[ ]` |
| `counts.disconnected` | 断开次数 | `[ ]` |

## JSON 对照

同一份答案转成一条 response：`metric:"dependency_autonomy"`、`wave:"baseline"`、`sampleId`（=participant_code）、`at`、`lessRealContact`、`canRefuse`、`canPause`、`generalRemembered`、`generalUnderstood`、`counts:{paused,refused,disconnected}`。`at` 必须是带 `Z` 的 UTC ISO 时间。必填/范围见 `questionnaire-responses.schema.json`。

提交的 JSON 必须 `counts` 三项齐全且为非负整数；schema 与 `--validate` 都不接受空白/null。未核对计数就不要提交该 response（本 wave 记未填）。

依据：`design/x-08-user-study-plan.md` §2、§3、§5；`src/services/x08-sampling.mjs` 的 `X08_DEPENDENCY_AUTONOMY_SCHEMA`；`design/metrics-dictionary.md` §3.15。前 3 题按原字段原意改写；第 4–5 题是本工具包新增，**不进入 X-07 dependency_autonomy 事件/collector**，不可当作已认证量表。
