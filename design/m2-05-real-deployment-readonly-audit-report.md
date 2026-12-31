# M2-05 只读审计 — 12-30 真实部署的 transfer / 备份 / DB / 注入面（不切换、不灰度、不回滚）

> 2026-12-30 · 任务行：`../../design/associative-memory-tasks-v1.1.md` M2-05（L159 原文）；承接 `design/m2-05-gray-rollback-plan.md` 与 `.isolated/m2-05/rehearse.mjs`（不改旧报告/旧证据）。
> 性质：**只读核对真实环境**（`C:\Users\admin\.dsh-fish\`、`C:\Users\admin\.dsh-associative-memory\associative-memory.sqlite` 用 `readOnly:true`、desktop profile `package.json`/node_modules 只读解析）。**本轮未调用 owner API、未重装、未再切 backend、未做真实灰度/回滚、未改真实 profile/config/DB/native 记忆/`dsh-self-improved`。**

## 0. 结论

- 12-30 的真实 `native → associative-memory-m1` 迁移证据**完整且自洽**：journal `phase=complete`、`count=2264`、`error=null`；备份文件存在、大小 2,143,968 bytes、`snapshot` 对象的 fish 口径 hash 实际重算与 journal `hash` 完全一致；真实 DB 只读计数 2264 条 record、其余业务表 0、`integrity_check=ok`；真实 fish config 只读为 `backend=associative-memory-m1, paused=false, approvedTools={associative-memory-m1:['assocmem_touch']}`。
- **注入面静态只读观察**：fish 1.3.5 自带的 native 日常记忆 pre-step 注入有硬门 `backend === 'native'`（`memory-provider.js:365` 与 `:380`），当前 `backend=associative-memory-m1`，所以 **fish native 自动注入不会同时运行**；但 desktop profile 同时加载 `@asheghi/dsh-self-improved@0.2.1`（其 `lib/inject.js:164` 自己注册 `agent/pre-step` 做跨会话记忆注入，独立于 fish backend），**因此它仍可能与 associative-memory 的投影注入同时出现**——这是静态代码/安装事实，**不是真实会话运行期观察**；真实灰度/同时注入观察仍需主人放行后再做。
- **M2-05 保持 `[~]`**：真实设置页点击确认、真实灰度/回滚、真实会话同时注入观察均未获授权/未执行；隔离演练（影子读 owner:desk 副本、六步切换/回滚/故障停回 native）仍以旧证据 `m2-05-gray-rollback-plan.md` 为准，本轮不重做、不扩大结论。

## 1. transfer journal 与备份（只读）

- `memory-transfer.json`（`C:\Users\admin\.dsh-fish\memory-transfer.json`）：
  - `id=9242e7ed-bfd9-4029-b3c8-c73cbacebc98`，`from=native`，`to=associative-memory-m1`，`phase=complete`，`count=2264`，`error=null`；
  - `startedAt=2026-12-29T16:31:04.277Z`，`completedAt=2026-12-29T16:31:06.421Z`（即 Asia/Shanghai 12-30 00:31:04–06）；
  - `hash=ec7bfd01b53a913e5433987c7e0b705f26b965d9d0c9fbe3ec2a8fc8b3f755e6`；
  - `backup=C:\Users\admin\.dsh-fish\memory-transfer-backups\9242e7ed-bfd9-4029-b3c8-c73cbacebc98.json`。
- 备份文件实测：存在；大小 **2,143,968 bytes**；mtime `2026-12-30T00:31:04.3228308+08:00`；文件字节 sha256 = `36e1afc180c94f79cd11a130712834be99ba5798f1387b807130fed4b640bce5`。
- **hash 口径核对**（`src/services/transfer-service.mjs:153`：`sha256(JSON.stringify(snapshot))`，不是备份文件字节 hash）：
  - 备份顶层 keys = `['hash','snapshot']`；
  - `sha256(JSON.stringify(snapshot))` 实测 = `ec7bfd01b53a913e5433987c7e0b705f26b965d9d0c9fbe3ec2a8fc8b3f755e6` = journal `hash` = 备份 `hash`；**匹配**；
  - `snapshot` meta：`schema='dsh.memory-snapshot'`、`version=1`、`ownerId='ev_01M66QVJM4XSPQ13FTWPBBSNK3'`、`throughEventId='ev_01MB18B07B2DRABX8TCFH7WHSX'`、`entries` 数组长度 **2264**、`assets` 长度 0。
- 结论：备份文件完整（可解析、snapshot 对象可按 fish 算法验证）、与完成的 journal 一一对应；`count=2264` 与 snapshot 条目数、真实 DB `am_record=2264` 三处一致。

## 2. 真实 DB 只读盘点

连接：`node:sqlite` `DatabaseSync('C:/Users/admin/.dsh-associative-memory/associative-memory.sqlite', { readOnly: true })`（只 SELECT/PRAGMA，无写）。

| 表 | 行数 |
|---|---:|
| `am_record` | 2264（全部 `entry=curiosity, state=provisional`） |
| `am_question` / `am_touch` / `am_evidence` / `am_audit` / `am_appraisal` | 0 / 0 / 0 / 0 / 0 |
| `am_interest` / `am_inquiry` / `am_contradiction` / `am_encounter` | 0 / 0 / 0 / 0 |
| `am_do_not_mention` / `am_tombstone` / `am_idempotency` | 0 / 0 / 0 |
| `am_meta` | 20 |

- `PRAGMA integrity_check` → `ok`。
- 说明：2264 条全部来自迁移（旧 native 记忆的 episodic/world/curiosity 数据），没有真实新问答/touch/证据；与 `REAL_DEPLOYMENT_20261230.md`、X-08 只读试跑一致。DB 文件 `mtime` 仍为 2026-12-30 00:31:06（本轮只读未改）。

## 3. fish config 与注入面（只读）

- `C:\Users\admin\.dsh-fish\config.json` 只读解析：`memory.backend='associative-memory-m1'`、`paused=false`、`prefetch=true`、`approvedTools={'associative-memory-m1':['assocmem_touch']}`；其余 `docBudget/sleepEveryDays/selfWake/sleepKeep/beliefsShown/hearEvery/echo` 未改。真实 fish-root 仅被读取，无写入。
- fish 1.3.5 native 预注入代码事实（只读安装包 `lib/memory-provider.js`）：
  - `:365` `if (paused || backend !== 'native' || !own(sessionId) || decision?.kind !== 'enter' || !Array.isArray(decision.messages)) return decision`
  - `:380` `if (!result?.found || paused || backend !== 'native') return decision`
  - 即当前 `backend=associative-memory-m1` 时 **native 自动回忆注入分支不会执行**；`fishMemory` 的 `sessionContext/contextForStep/beforeMemoryStep` 是只读/桥接口，本插件新桥（本轮同步到活插件磁盘文件，需 DSH 重载后生效）才会调用 `handle.internal.projectForStep` 并注入 `plugin:dsh-fish-associative-memory` 消息；**当前运行中的 DSH 进程未重启，不能宣称新桥已在真实会话生效**。
- `dsh-self-improved` 只读事实：
  - desktop profile `package.json` dependencies 含 `@asheghi/dsh-self-improved`，bundles 也含；安装目录 `...\node_modules\@asheghi\dsh-self-improved` version `0.2.1`；
  - `lib/index.js:1243` 起注释 `⑤ Recall injection (M3): ... at agent/pre-step`，调用 `installRecallInjection(ctx, recall, injectionCtl)`；`lib/inject.js:164` 自己注册 `ctx.on('agent/pre-step', ...)` 并向 decision 追加 recall 消息（`:469 messages: [...decision.messages, createRecallContextMessage(block)]`），由自身 store/`~/.dsh/memory/memory.db`（只读存在，2,547,712 bytes）驱动，**不读 fish 的 `memory.backend`**。
  - 因此：**native 不会同时注入；dsh-self-improved 与 associative-memory 投影可能并存（静态结论）**；两者都用 `agent/pre-step` 注入 user 消息，消息 source kind 不同（associative-memory 为 `plugin:dsh-fish-associative-memory`，self-improved 自有），互不吞并但可能同时占用上下文；真实同时注入的文本/顺序/是否跑题未观察。
- 真实设置页 UI：未打开、未点击；12-30 切换是 owner API 确认，**不是设置页点击**（同 `REAL_DEPLOYMENT_20261230.md`）。

## 4. 回滚 / 灰度观察 checklist（仅计划，当前不执行）

> 前置：必须等主人明确放行；本轮及之前均未获真实灰度/回滚授权；不要自行调用 owner API / `connect` / 设置页。

- [ ] 主人明确书面放行真实灰度/回滚的时间窗与范围（只限 owner:desk；是否允许切换时暂停 fish 记忆）。
- [ ] 只读复核 journal（`phase=complete`、`from=native,to=associative-memory-m1`）与备份文件可解析、`sha256(JSON.stringify(snapshot))===hash`、`entries.length===2264`；记录文件字节 sha256。
- [ ] 明确回滚目标为 `native`（`provider.owner.connect({backend:'native', confirmed:true, owner:true})` 只能由主人在设置页/经主人确认执行）；不得改 `dsh-self-improved`。
- [ ] 灰度观察窗（只读）：记录 `memory-transfer.json` 状态；对比 associative-memory `handle.internal.metrics`（in-memory）与真实 DB 表计数；抽样看 `plugin:dsh-fish-associative-memory` 与 `dsh-self-improved` 注入消息是否同时出现、是否互相打断/跑题；任何事实错误/隐私事故/不适立即停并回滚。
- [ ] 故障即停：迁移失败保持 paused（fish 语义）→ 停回 native；验证 native 恢复（`owner.status().backend==='native'`、`connected=false` 对 fish provider、native 记忆/备份仍在）；记录审计/备份。
- [ ] 回滚后复核：`~/.dsh-fish/config.json` backend/paused/approvedTools、`memory-transfer.json`（新回滚 receipt）、备份目录、DB 只读完整性；不删除迁移备份。
- [ ] 观察结果写入新报告；不把静态观察当真实灰度结果。

## 5. 证据 / 复现

- 只读核对脚本临时输出（未入仓库、无真实正文）：`%TEMP%\opencode\m205-audit.cjs` → 本报告 §1–§2 数字（journal hash 匹配、文件字节 sha、snapshot 2264、DB counts、integrity ok）。
- 原始证据（不改）：`../../evidence/memory-transfer.json`、`owner-switch-response.txt`、`owner-status-after.txt`、`desktop-profile-package.json`、`../../REAL_DEPLOYMENT_20261230.md`。
- 旧隔离演练（不改）：`design/m2-05-gray-rollback-plan.md`、`.isolated/m2-05/rehearse.mjs`。

## 6. 状态

- **M2-05 仍 `[~]`**：只读审计补证已完成；真实设置页点击确认、真实灰度/回滚、真实会话同时注入观察未做/未获放行。不得把本报告写成 M2-05 完成或 M2 exit PASS。
