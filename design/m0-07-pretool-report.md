# M0-07 报告 — pre-tool hook／检索通路实测

> 2026-12-29 · 任务原文：`../../design/associative-memory-tasks-v1.1.md` M0-07。
> 性质：**只读实测**（fish 1.3.5 安装副本 + DSH 0.3.0-rc.2 的 `app.asar` API catalog）。没有改 fish 源码、真实 profile、真实 backend 或任何真实数据。
> 结论：**fish 1.3.5 没有 web 专用的 pre-tool hook**；fish 对 `web_search` / `web_fetch` 只在工具白名单层「给不给用」，不检查参数、不设预算、不脱敏。DSH 宿主本身提供通用 `tools/pre-execute` 瀑布（allow/deny/cancel/ask），但 fish 没有用它拦 web，本 provider 也没有注册它。**唯一受预算/脱敏覆盖的是 provider 自己的 `curiosity_search` / `curiosity_fetch` 通路**；fish 原生 web 工具（若主人放行）不在覆盖范围。DEC-09 仍待主人拍板。

## 0. 一眼结论

| 问题 | 结论 | 依据 |
|---|---|---|
| fish 有没有 web pre-tool hook？ | **没有** | fish 只在 2 个文件注册 `tools/pre-execute`：`doing.js:290`（消耗类工具每轮限一次，DOING_TURN）与 `restrict.js:1488`（`schedule_edit` 归属校验）。两处都不提 `web_search/web_fetch` |
| fish 怎么管 `web_search` / `web_fetch`？ | 只做工具面收窄：它们不是 `FISH_TOOLS`，fish 自己的工具里没有注册；只有主人把它们加进 `config.tools.allow`（`index.js:378`）才会通过 `toolsByConfig(...)` 进入 allow；再靠 `ctx.tools.restrict`（隐藏）+ `scopedTools.guard`（拦住调用）兜底 | `restrict.js:66-90`（23 件 FISH_TOOLS 无 web_*）、`:1074` allow 拼接、`:1363-1445` guard、`:1172` restrict；`index.js:378` |
| 宿主有没有可拦 web 工具的 hook？ | **有**：DSH 0.3.0-rc.2 API catalog 定义 `tools/pre-execute`（waterfall，返回 `PreToolDecision = allow | deny(reason) | cancel | ask`）与 `tools/execute`（around-dispatch）；fish 里也有 `doing.js` 用到的先例，且 `dsh-experimental-auto-review` 用它做审批前检查 | `.isolated/m0-07/probe.json` 的 `host.hooks`（读 `app.asar` → `@deepseek-ai/dsh-cordis-host-runner/lib/types/api-catalog.js`） |
| 本 provider 是否注册了 pre-tool hook？ | **没有**（`src/provider/*.mjs`、`src/services/inquiry-service.mjs` 中无 `tools/pre-execute`）。如需拦截 fish 原生 web 工具，属于新能力，须主人拍板 DEC-09 后另立设计 | `test/m0-07-pretool-probe.test.mjs` |
| 那预算/脱敏覆盖什么？ | **只覆盖 provider 自有通路** `curiosity_search` / `curiosity_fetch`：单次 inquiry 2 search / 3 fetch、每日最多 1 次自动 inquiry、query 脱敏、同步注入 transport（无真实网络）；实现见 `src/services/inquiry-service.mjs` | `design/m15-09-web-report.md`、`test/inquiry-service.test.mjs` 15 测 |

## 1. 证据明细

### 1.1 fish 里的 `tools/pre-execute` 注册点（全部）

| 文件:行 | 作用域 | 用途 | 涉及 web？ |
|---|---|---|---|
| `lib/doing.js:290` | `ctx`（根） | doing 回合的消耗限额：`consumeUsed` → `{kind:'deny', reason:'这一轮已经做过一件了，做完就收。'}` | 否 |
| `lib/restrict.js:1483-1488` | `agent.ctx`（仅她自己的 agent） | `schedule_edit` 的闹钟归属：不是她的闹钟就 `{kind:'deny', reason:'这条不在我这儿，我改不了。'}` | 否 |

- 探针对 `lib/*.js` 全文扫描 `tools/pre-execute` / `tools/execute`，仅此 3 行命中；所有 `.on('tools/pre-execute', ...)` 处理块内均无 `web_search` / `web_fetch`。
- `FISH_TOOLS`（23 件）不含 `web_search` / `web_fetch`，`index.js` 也没有注册名为 `web_search` / `web_fetch` 的工具；它们是宿主（`@deepseek-ai/dsh-tool-web`）的工具。

### 1.2 宿主 `tools/pre-execute`（只读 `app.asar` 内的 API catalog）

- 名称 `tools/pre-execute`，模式 **waterfall**，签名 `(this: Scoped<ToolsService>, exec: ToolExecution, next: () => Promise<PreToolDecision>) => Promise<PreToolDecision>`，摘要 “Allow, deny, cancel, or ask before dispatch.”；`next()` 代表放行；作用域过滤：agent-scoped 监听者只收到该 agent 的调用。
- `PreToolDecision = {kind:'allow'} | {kind:'deny', reason, info?} | {kind:'cancel'} | {kind:'ask', reason?, displayReason?}`。
- `tools/execute` 是 around-dispatch waterfall（可用于超时/重试/度量；wrapper 只能改 `exec.signal`）；`tools/result` 是只读 `emit`。
- **注意**：这说明宿主具备“拦 web 调用”的机制，但 fish 1.3.5 并未用它拦 web；本 provider 也未注册。要不要让 provider 注册 `tools/pre-execute` 去拦/记 fish 原生 web 工具，是 DEC-09 的设计/授权问题，本轮按任务要求只做只读实测，不擅自加。

### 1.3 可批准工具（provider 声明的私有记忆工具）

| 机制 | 事实 | 证据 |
|---|---|---|
| provider.manifest.tools | 只收「仅私有记忆工具」；名字形状 + 保留名单过滤：fish 自己的工具名/FISH_TOOLS、`her_`/`growth_`/`bili_`/`ask_`/`ops_` 前缀、宿主执行类别名（`bash`/`shell`/`exec`/`run_`/`computer_`/`powershell`/`cmd`/`terminal`/`python`/`node`/`read_`/`write_`/`edit_`/`apply_`/`web_`/`browser`/`open_url`）一律挡掉 | `lib/memory-events.js` 的 `memoryToolNames()` 与 `RESERVED_PATTERN`；`lib/memory-provider.js:30` 的 `PRIVILEGED_TOOLS` |
| 授权快照 | 主人在设置页确认连接时看到工具清单并提交 `approvedTools` 快照；只授权「快照 ∩ 后端当前有效声明」，写入 `config.memory.approvedTools[backend]`；后端后来新增的工具不会自动放行，需主人刷新授权 | `lib/memory-provider.js:198-216`、`:254-273`、`:467`；`lib/memory-events.js` 的 `integrationTools(config)`；`docs\记忆后端协议.md` |
| 进她的白名单 | `integrationTools(config)` 只取 `config.memory.approvedTools[backend]` 里且在当前声明的工具；`restrict.js` 的 `allow = [...herNow, ...extraNames, ...integrationTools(config)]` 才把它拼进工具面，`tools/restrict` + `guard` 强制 | `lib/memory-events.js` `integrationTools`；`lib/restrict.js:1074`、`:1363-1445` |
| 本 provider 当前声明 | `ASSOCIATIVE_MEMORY_M1_MANIFEST.tools = ['assocmem_touch']`。**M0-07/DEC-09 未定期间刻意不把 `curiosity_search` / `curiosity_fetch` 放进 manifest.tools**；它们只在 gated `handle.internal` 入口可用，transport 由测试注入（无真实网络） | `src/provider/associative-memory-provider.mjs:44-52`、`:118-130` |

## 2. 覆盖 / 不覆盖（能承诺与不能承诺）

| 通路 | 预算（2 search / 3 fetch、每日 ≤1 自动 inquiry） | 脱敏（query 不带主人原话/隐私） | 证据 |
|---|---|---|---|
| provider 自有 `curiosity_search` / `curiosity_fetch`（经 `begin_inquiry` / `record_evidence`） | ✅ 覆盖 | ✅ 覆盖 | `src/services/inquiry-service.mjs`；`test/inquiry-service.test.mjs` 15 测；m15-09 报告 |
| fish 原生 `web_search` / `web_fetch`（宿主工具，主人可加进 fish `tools.allow`） | ❌ 不覆盖 | ❌ 不覆盖 | fish 没有 web pre-tool hook；provider 未注册 `tools/pre-execute` |
| 宿主自带其他 exec/read/write 工具 | ❌ 不覆盖（fish 只在白名单层决定是否给她用；不在预算/脱敏范围） | ❌ | 同上 |

**不得写**：“全部检索已受控”“fish 原生 web 工具已脱敏/预算”。在 DEC-09 拍板并另立设计前，只能承诺 provider 自己的通路。

## 3. 测试与复现

| 命令 | 结果 |
|---|---|
| `node .isolated\m0-07\probe.mjs` | exit 0 → `.isolated\m0-07\probe.json`（fish 预执行点、FISH_TOOLS、宿主 API catalog 摘录） |
| `node --test --test-concurrency=1 --test-isolation=none test/m0-07-pretool-probe.test.mjs` | **4 / 4 pass**（fish 无 web pre-tool hook；web 工具不在 FISH_TOOLS/未注册；provider 未挂 pre-execute；probe 证据与 vector 一致） |
| `node --test --test-concurrency=1 --test-isolation=none test/inquiry-service.test.mjs` | 15 / 15 pass（provider 自有通路的预算/脱敏/回执） |

漂移保护：`test/m0-07-pretool-probe.test.mjs` 读当前安装 fish 源码；若 fish 以后新增 `tools/pre-execute` 或 `FISH_TOOLS` 变化、web 工具被 fish 注册/拦截，测试会失败并要求重评 M0-07 / DEC-09。宿主 API catalog 摘录只在 probe 可读 `app.asar` 时校验。

## 4. 改动文件

- 新增：`.isolated/m0-07/probe.mjs`、`.isolated/m0-07/probe.json`、`test/m0-07-pretool-probe.test.mjs`、`design/m0-07-pretool-report.md`
- 修改：`fixtures/contract-vector.json`（新增 `preToolHook` 冻结字段）
- 未改：fish 源码/安装文件、真实 profile/backend/数据。

## 5. 未决 / 不夸大

- **DEC-09 仍 `[i]`**：证明确无 fish web pre-tool hook 后，是“等 fish 提供 hook”还是“接受 provider 自有检索通路并写明覆盖边界”，由主人拍板；工程默认只承诺 provider 自有通路。
- 宿主 `tools/pre-execute` 的“瀑布签名/决策类型”来自安装包 API catalog 的只读摘录，**不是**本机一次真实 web 工具拒绝对话的 e2e 录像；本轮不宣称跑过宿主 web 拦截链。
- `curiosity_search`/`curiosity_fetch` 在沙箱里走注入 transport（同步 fake），**没有真实对外网络**；真 fish 宿主 dispatch 仍未接（M15-09 报告边界）。
