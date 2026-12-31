# M2-05 — 灰度切换与回滚：隔离演练 + 真实切换清单

> 2026-12-29 · 任务原文：`../../design/associative-memory-tasks-v1.1.md` M2-05。
> 状态：**进行中 `[~]`** —— 隔离演练已通过（真实 fish 1.3.5 `transferMemory` 六步 + 真实 provider `handle.transfer` + 真实 Repository），**真实灰度切换未执行**（被 M0-09 STOP、M2-04 真实设置页 UI、DEC 待拍板阻塞）。本文件同时是真实切换的操作清单。

## 0. 一眼结论

| 项 | 状态 | 证据 |
|---|---|---|
| 隔离／影子读 owner:desk 副本 | ✅ 演练通过 | `.isolated/m2-05/rehearsal-report.json` `scenarios.shadowRead` |
| owner 确认后切换（native → provider，真实 fish 六步事务） | ✅ 隔离演练通过 | `scenarios.switchIn`；journal `phase=complete`、无 error、召回仅 owner:desk（group scope 不泄漏） |
| 切换/回滚有备份 | ✅ 原生备份 + 目标备份目录存在，journal.backup 存在 | `providerBackupDirExists=true`、`nativeBackupExists=true`、`journalBackupExists=true` |
| 回滚（provider → native） | ✅ 隔离演练通过 | `scenarios.rollback`：`phase=complete`、`enabledAfter=false`、native 恢复 2 条、provider recall 0 |
| 故障即停回 native | ✅ 隔离演练通过 | `scenarios.failureToNative`：stage INVALID → `target memory verification failed; source retained`，journal 停在 `backed-up` 带 error，来源 2 条未动 → `releaseMemoryTransfer` 归档并移除 pending journal，enabled 仍 false |
| 默认 native 不动 | ✅ 演练/只读核对 | 未切换前 `flags.enabled=false`；真实 `~/.dsh-fish/config.json` 只读：`memory.backend=native`、`paused=false`、`approvedTools={}` |
| 真实设置页确认 / 观察 native 与 dsh-self-improved 是否同时注入 | ❌ **未证**（真实宿主/UI 不可用；M0-09 STOP） | 见 §3 清单第 2、4 步 |
| 真实灰度上线 | ❌ **未放行** | M0-09 STOP（NO-GO）；需 M0 gate 重开 + 主人确认 |

## 1. 隔离演练做了什么（`node .isolated/m2-05/rehearse.mjs`）

全部在 `.isolated/m2-05/work/`（每次重置）；脚本引用真实安装 fish 的 `lib/memory-transaction.js`（只 import，不改它），真实 `createAssociativeMemoryProvider` + `Repository`（隔离 SQLite），"native" 端是本地快照形状 fake（**不是**真实 fish native 端点）。没有碰真实 fish 数据、真实 profile、真实 `memory.backend`。产出 `rehearsal-report.json`。

### A. 影子读（owner:desk 副本）
- 用真实 handle 写 1 条记录（`open_question → appraise_and_commit`）→ 关闭；把 DB 及 WAL/SHM 复制为 `shadow-copy.sqlite`。
- 在副本上新建 provider + handle，`bindSession(owner:desk)` → `recall` 命中 1、`read` 返回该 gist；`group:g1` 会话 recall 被拒（`NOT_OWNER`）；**原 DB 文件 SHA-256 前后一致**（`originalDbUntouched=true`）。

### B. 切换（native → associative-memory-m1）与回滚（associative-memory-m1 → native）
- native 快照含 2 条：`owner:desk`（雨声旧事）与 `group:g1`（群聊见闻，不应进 owner:desk 召回）。
- 用真实 fish `transferMemory({root, from:'native', to:'associative-memory-m1', source: nativeFake, target: handle.transfer, pause, commit})`：
  - `pause(journal)` 写入 `descriptor.transferStatus()` 的 pending receipt 并置 `paused=true`；`commit(to)` 置 `enabled = (to === associative-memory-m1)`、`paused=false`（模拟 fish 设置页确认后的串行事务；provider 自身不切 backend）。
  - 结果：`memory-transfer.json` 最终 `phase=complete`、`error=null`；provider `internal.transfer.status(scope).phase=complete`；`bindSession` 后 recall 命中 owner:desk 旧事 1 条、group 见闻 0 条（scope 不泄漏）；`providerBackupDir`/`nativeBackupDir` 存在、`journal.backup` 文件存在。
  - 回滚：反向 `transferMemory({from:'associative-memory-m1', to:'native', source: handle.transfer, target: nativeFake2, pause, commit})` → `phase=complete`、`error=null`、`enabledAfter=false`（回到 native）、native 侧恢复 2 条、provider recall 0。
  - 说明：fixture 里每条记录都在 `am_record`/`extensions` 里按真实快照格式保存并恢复；不是只切一个标志。

### C. 故障即停回 native
- native 源故意导出 `ownerId` 不匹配的 snapshot；目标 `backup` 通过、`stage` 返回 `INVALID`（`ownerId does not match this provider owner`）→ fish 抛 `target memory verification failed; source retained`；`memory-transfer.json` 停在 `phase=backed-up`、`error` 记录在案；来源 1 条完好、未被 `removeSource`。
- 调用 fish `releaseMemoryTransfer(root)` → 返回 `phase=released` + archive 路径、`memory-transfer.json` 移除；`flags.enabled` 仍 false（native 继续可用）；provider recall 0（未激活任何目标数据）。

## 2. 真实切换 Checklist（**仅当 M0-09 STOP 解除、主人拍板 DEC-08/09、M2-04 真实设置页可用后执行**）

### 阶段 0 · 前置（缺一票否决）
- [ ] **M0 gate 重开**：`design/m0-09-stopgo-report.md` 的未证项至少补到可接受：真 fish `index.js.apply` 在隔离 profile 可跑通/替代路径、真实设置页 UI pending/confirm/工具清单/撤销、M0-04 unregister。
- [ ] **主人拍板** DEC-08（shared 无 API 时是否先 owner:desk-only 上线）/ DEC-09（是否接受 provider 自有检索通路）；其余 DEC 与本阶段有关的阈值记录工程默认。
- [ ] **M2-04 真实 UI 验证**：设置页渲染、连接状态、pending 请求、工具授权清单可见、确认/拒绝/断开按钮可用。
- [ ] **备份**：真实 fish 数据根（`~/.dsh-fish`）与 `~/.dsh` 相关配置快照（含 SHA-256）；确认 `memory-transfer.json` 无未完成事务；确认 `memory.backend=native`、`paused=false`。
- [ ] **工具授权快照**：`approvedTools` 仅勾选主人确认的私有记忆工具（当前 provider manifest 只声明 `assocmem_touch`）；`web_` 类工具不在可批准清单（M0-07）。
- [ ] 记录浮现/注入观察方法（用于第 4 步对比）。

### 阶段 1 · 影子读（隔离，不接真实）
- [ ] 复制 owner:desk 数据副本到隔离目录（DB + WAL/SHM，或用一致备份），按演练 A 用隔离 provider 读：`recall`/`read` 只读验证，记录命中数、差异；不改副本以外的任何文件。
- [ ] 验证非 owner:desk 会话（group/private/session/owner:other）全部 `NOT_OWNER`（fail-closed）；shared 只按 owner:desk-only fallback，不宣称已判 shared（M0-06 / DEC-08）。
- [ ] 对比 provider 召回与 native 近况，确认没有明显缺漏或越界（主人/lead 复核）。

### 阶段 2 · 切换（真实）
- [ ] 在隔离 profile 中先预演（若可以）；确认 `dsh-self-improved` 是否在切换后仍注入（这是 M2-05 必测项，不能只靠假设）。
- [ ] 主人在 fish 设置页点「确认连接」→ fish 生成 pending receipt → 观察 `memory-transfer.json` 状态链 `prepared → backed-up → staged → source-removed → activated → complete`；若任一步失败：**保持 paused、不手工删 journal**，按阶段 4 处理。
- [ ] 完成后：`memory.backend=associative-memory-m1`、`paused=false`；provider handle 绑定后 `recall/read` 正常；group scope 不泄漏；备份文件与审计（`am_audit`、`memory-transfer.json`、备份目录）留档。

### 阶段 3 · 切换后观察（灰度期）
- [ ] 观察 `native` 是否已停注入；`dsh-self-improved` 是否与 provider 同时注入（若同时注入：记录内容/频次并交 lead 评估，不私自关它）。
- [ ] 记录 `index_lag/index_retry`、`deletion_residual`、`touch_side_effects`（硬验收）、`contradiction_age`、召回失败/空结果、任何权限拒绝；观察 24–48h。
- [ ] 任何隐私/事实错误/注入事故 → 立即阶段 4 回滚。

### 阶段 4 · 回滚 / 故障处理
- [ ] 正常回滚：主人在 fish 设置页发起迁回 native（或断开）→ fish 六步反向事务 → 验证 native 恢复条数、provider recall 0、`enabled=false`、备份与 journal 留档。
- [ ] 失败保持暂停：不要手改 `memory-transfer.json`；按 fish 设置页三个出口处理——「重试迁移」（目标仍可用）、「放弃迁移」（按阶段：来源未清理可直接解冻；来源已清理必须先从校验过的备份恢复 native）、「只解除暂停」（`releaseMemoryTransfer`，仅当备份和目标都没了；不恢复数据）。
- [ ] 回滚演练（隔离）已由 `.isolated/m2-05/rehearse.mjs` B/C 覆盖；真实回滚后同样记录 journal 与备份校验。

## 3. 未证 / 阻塞（不能夸大）

- **真实灰度未做**：没有任何真实 `memory.backend` 改动；M0-09 STOP 仍然有效。
- **native / dsh-self-improved 是否同时注入**：未实测（需要真实隔离 DSH profile 同时加载两者；本轮未做）。
- **真实 fish 设置页确认路径**：未在真实 GUI 验证（M2-04 只到隔离 settings.section probe mock/HTML 200）。
- **本轮 "native" 端是本地 fake**：真实 fish native 端点（`nativeMemoryTransfer` 等）未在演练中运行；真实切换前需在隔离副本用真插件再演一遍（见阶段 0/2 checklist）。
- 不宣称 `dsh-self-improved` 已关闭/不注入；不宣称 shared 已判；不宣称灰度通过。

## 4. 复现与产物

- 演练：`node .isolated\m2-05\rehearse.mjs` → 全部 `ALL OK`，生成 `.isolated/m2-05/rehearsal-report.json`
- 产物：`.isolated/m2-05/work/`（隔离 DB、备份、fish 根、native fake 备份；可重复重建）
- 依赖：本机安装的 `@ssamurias/dsh-fish` 1.3.5 `lib/memory-transaction.js`（只读 import）
- 相关测试（既有）：`test/transfer-service.test.mjs`（15 测，含 fish dual 三场景）、`test/consolidate-provider-wiring.test.mjs`、`test/cleanup-wiring.test.mjs`
