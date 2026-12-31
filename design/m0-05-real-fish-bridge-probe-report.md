# M0-05 补证 — 真实 fish 1.3.5 descriptor + 真实 DSH host pre-step 桥 + bind/projection/wake/release/unregister（隔离）+ 12-30 真部署只读回填

> 2026-12-30 · 任务行：`../../design/associative-memory-tasks-v1.1.md` M0-05（原验收：捕获完整真实 `bindSession(sessionId, context)`（含首次无 projection）、`contextForStep`/`beforeMemoryStep`/`sessionContext`、`projection.turnId`/`sections`/`context`、首绑不崩、`handle.manifest`/`status`、`fish:wake-now` 稳定结论、release 后拒绝）。
> 性质：**隔离环境**（`.isolated/m0-05-bridge/`，独立 `DSH_HOME`/`DSH_FISH_HOME`/`HOME`，合成 fish root 与合成 seed/记录；未碰真实 `C:\Users\admin\.dsh` desktop profile、真实 `~/.dsh-fish`、真实 `~/.dsh-associative-memory` 数据或 backend）。另外的「真实部署事实」只读引用 `evidence/`，不执行任何切换/重装。

## 0. 一句话结论

在隔离 headless DSH 真实宿主中，由真 fish 1.3.5 `lib/memory-provider.js` 提供真 `fishMemory` 服务与真 descriptor，把真 provider（`createAssociativeMemoryProvider` + 真 Repository + 默认 per-owner telemetry）通过新 host bridge 注册并走完整轮次：**真实 descriptor 的 `contextForStep`/`beforeMemoryStep`/`sessionContext` 全部为 function 且被真实调用；首次无 projection bind 成功不崩；pre-step 桥真实调用 `beforeMemoryStep → handle.internal.projectForStep` 并注入 provider-marked user message；`projection.turnId`/6 sections/4 context（含 `fish:wake-now`）捕获；release 后 recall/read/project 全部拒绝；`off()` unregister 后服务列表为空且 handle disposed。** 原 M0-05 验收点在隔离真实 fish 宿主上已全部复现；**12-30 真实部署事实（经 owner API 切换，非设置页点击）已只读回填**；真实设置页 UI 点击、真实 desktop profile 设置页、write/update/consolidate 真实语义仍未证（列为边界，不写成已验）。

## 1. 本轮隔离探针（`.isolated/m0-05-bridge/`）

### 1.1 组成

- 复制自 `.isolated/m0-05-gate` 的隔离 headless profile/session（合成环境），新增：
  - `m0-bridge-host.mjs`：复用真 fish `registerTurns`/`registerIdentity`/`registerMemoryProvider`，在真 DSH ctx 上提供真 `fishMemory` 服务与 owner API（`registerMemoryProvider` 的 `shell.provide('fishMemory', service)`）；
  - `m0-bridge-provider.mjs`：创建真 `createAssociativeMemoryProvider({ databasePath: .isolated/m0-05-bridge/provider-data/m0-05-bridge.sqlite, backupDirectory, transferBackupDirectory })`；先注册两侧 observer pre-step，再 `installHostBridge(ctx, provider)`，再包装 `registerConsumer` 捕获真 descriptor/handle 并以 `captureRegister` 注册进真 fish 服务；`requestConnection → host.owner.confirm → 初始 bind（无 projection）→ 写入合成开放问题+appraise 记录 → identity.setWakeSection('M0_05_BRIDGE_WAKE_TOKEN') → 真宿主两步 pre-step（fake LLM first call `get_goal`，second call `M0_05_STEP2_OK`）`；第二步内做 release / unregister 验证并写 `bridge-report.json`。
  - `plugin-shell-smoke.mjs`：对**同步后的活插件** `index.mjs + src/` 做 fake ctx 冒烟（不碰真实 profile）：providerRegistered=true、pre-step hook 1、`assocmem_touch` tool registered、bindOk=true、telemetryConfigured=true、空投影不注入且返回原 decision、warnings=[]，`ok:true`。
- 复现命令（隔离，cwd 必须是记录 session 的 workspace）：

```powershell
cd D:\Documents\deepseek-harness\default-workspace
$d = 'D:\Documents\deepseek-harness\default-workspace\associative-memory-remaining-pack-20261230\associative-memory\.isolated\m0-05-bridge'
$env:DSH_HOME="$d\dsh-home"; $env:DSH_FISH_HOME="$d\fish-root"
$env:HOME="$d\home-fake"; $env:USERPROFILE="$d\home-fake"; $env:DSH_TELEMETRY_DISABLED='1'
$env:M0_05_SESSION_ID='session-ac1a676b-2dd7-4008-bb38-dab679f7431e'
dsh --profile headless --session-id session-ac1a676b-2dd7-4008-bb38-dab679f7431e --json "渡鸦真的记得住人脸吗？我想知道它能记多久。"
node "$d\plugin-shell-smoke.mjs"
```

### 1.2 捕获结果（`bridge-report.json` / `bridge-observed-decisions.json` / `bridge-host-report.json`）

| 验收点 | 实测（隔离合成数据） |
|---|---|
| 真 descriptor 读口 | `descriptorKeys` 含 `sessionContext` / `beforeMemoryStep` / `contextForStep` / `ownsSession` / `sessions` 等 19 键；三者 `typeof=function` |
| provider 注册/确认 | `fishMemory.list()` 注册后 → `[{id:'associative-memory-m1', compatible:true, connected:false, tools:['assocmem_touch'], approved:[]}]`；`requestConnection` → `{ok:true,pending:true}`、`enabledAfterRequest=false`；`owner.confirm` 后 `backend='associative-memory-m1', paused=false, connected=true, provider='associative-memory-m1', capabilitiesCount=12, tools/approved=['assocmem_touch']`；`handle.status()={connected:true}`、`handle.manifest.provider='associative-memory-m1'`、capabilities 12 |
| 首次 bind 无 projection | `handle.bindSession(target,{channelId:'owner:desk'})` → `{ok:true,bound:true,code:null,reason:null}`；`gate.bound=[{sessionId:target, channelId:'owner:desk', hasProjection:false, projectionTurnId:null}]`；`recall` allowed（空 hits）不崩 |
| `contextForStep`/`sessionContext` | 两读口 keys `['channelId','projection']`；`channelId='owner:desk'`；`projection.projectionVersion=1`、`sessionId=target`、`turnId='session-ac1a676b-2dd7-4008-bb38-dab679f7431e:1'` |
| projection sections/context | `sections` 6 段（顺序）：`fish:identity, fish:tools, fish:wake, fish:catalog, fish:rules, fish:beliefs`；`context` 4 段（顺序）：`fish:handoff, fish:wake-now, fish:time, fish:cue` |
| `fish:wake-now` 结论 | 两步 `context` 均含 `fish:wake-now`；`setWakeSection('M0_05_BRIDGE_WAKE_TOKEN')` 后该段 `text` 正是 `M0_05_BRIDGE_WAKE_TOKEN`（长度 23），`present:true`；**结论：在本隔离真实 fish host 两步样本中稳定出现且能带出真实 wake 文本；样本仅 2 步/单会话，不宣称跨重启所有轮次永远非空** |
| 真实 pre-step 桥注入 | 第一步桥真实执行 `descriptor.beforeMemoryStep`（bind 带 projection：`hasProjection:true, projectionTurnId=target:1`）→ `handle.internal.projectForStep`（`recall_candidate`、`mode_route`、`touch_side_effects_check` 各 1；`touchSideEffects {checks:1,zero:1,allZero:true}`）→ 外层 observer 捕获最终 decision：末尾注入 `{role:'user', source:{kind:'plugin:dsh-fish-associative-memory', form:'memory-projection', provider:'associative-memory-m1', turnId:'session-…:1'}, content:[{type:'text', text:'[associative-memory-provider:clue] 回忆线索…' (len 459)}]}`；`bridge stats: injected=1, emptyText=0`；`getTurnContext` 显示 `shownRecordIds=[record_0fdb…]`、`shownQuestionIds=[question_8e06…]`；第二步因探针已 unregister，`noConsumer=1`（最终 observer 统计 `preSteps=2`） |
| release 后拒绝 | `handle.releaseSession(target)` → `{released:true}`；`recall` → `{ok:false, reason:'not-bound', errors:['NOT_OWNER'], hits/files/gaps:0}`；`read` → null；`projectForStep` → `{ok:false, code:'NOT_OWNER', reason:'not-bound', textLength:0}`；`gate.bound=[]`、`projection={sessions:0,turns:[]}`；同时 fish 纯读 helper 仍返回 `ownsSession=true`、`contextForStep/sessionContext channelId=owner:desk`、旧 `turnId=target:1` → **拒绝来自 provider Gate，不是 fish ledger 失效** |
| unregister | `off()`（unregister）后 `fishMemory.list()=[]`；`handle.status().connected=false`、`__debug().disposed=true`、`bound=[]`；`bridge.__debug().consumers=0`（handle.dispose 被桥包装并清理 consumer） |
| tool 注册 | `tools.get('assocmem_touch')` 存在（`toolRegistered=true`）；`assocmem_touch` 实际执行冒烟见 `test/associative-memory-plugin-bridge.test.mjs`（v3 pass，`applied:true`, replay 不双记，无 session/group 拒绝） |

### 1.3 证据文件

- `.isolated/m0-05-bridge/bridge-report.json`（ok=true, stage=done, error=null）
- `.isolated/m0-05-bridge/bridge-observed-decisions.json`（外层 observer 最终 decision，含注入消息）
- `.isolated/m0-05-bridge/bridge-host-report.json`（ok=true，真 fish registerTurns/registerIdentity/registerMemoryProvider 成功）
- `.isolated/m0-05-bridge/fake-llm-calls.jsonl`（两步模型调用，exit 0，`M0_05_STEP2_OK`）
- `.isolated/m0-05-bridge/provider-data/m0-05-bridge.sqlite`（隔离合成 DB）
- `.isolated/m0-05-bridge/plugin-shell-smoke.json`（活插件壳冒烟 ok=true）

## 2. 12-30 真实部署只读回填（不是本探针修改）

> 只读引用：`../../REAL_DEPLOYMENT_20261230.md`、`../../evidence/owner-switch-response.txt`、`owner-status-after.txt`、`memory-transfer.json`、`../../evidence/desktop-profile-package.json`。本轮只做只读核对，**未重装、未再切 backend、未改真实 profile/config/DB**。

- 安装：desktop profile 已通过 plugin_manager 装入 `dsh-plugin-associative-memory@0.1.0`（`link:` 指到 `associative-memory-harness-pack-20261229-extracted/harness-plugin/dsh-plugin-associative-memory`），在 `dsh.profile.bundles` 中；本轮同步的活插件正是该目录（备份在 `.isolated/live-plugin-backup-20261230`）。
- 切换：2026-12-30 00:31:04–06（+08:00）经本机 **owner API（签名 Cookie，不是设置页点击）** 确认，HTTP 200；`backend=associative-memory-m1`、`paused=false`、`connected=true`、`approvedTools['associative-memory-m1']=['assocmem_touch']`。
- 迁移：`native → associative-memory-m1`，`phase=complete`，`id=9242e7ed-bfd9-4029-b3c8-c73cbacebc98`，`count=2264`，`error=null`；备份 `C:\Users\admin\.dsh-fish\memory-transfer-backups\9242e7ed-…json` 2,143,968 bytes，snapshot hash 实测重算 `ec7bfd01…` 与 journal 一致，文件字节 sha256 `36e1afc1…`（两者口径不同，详见 M2-05 审计报告）。
- 真实 DB（只读）：`am_record=2264`（全 curiosity/provisional）、`am_question=0`、`am_touch=0`、`am_evidence=0`、`am_audit=0`、`am_appraisal=0`、`am_interest=0`、`am_inquiry=0`、`am_contradiction=0`、`am_encounter=0`、`am_do_not_mention=0`、`am_tombstone=0`、`am_idempotency=0`、`am_meta=20`；`PRAGMA integrity_check=ok`。**2264 条是迁移来的旧记录，不是新问答/touch。**
- 真实 `~/.dsh-fish/config.json` 只读：`memory.backend=associative-memory-m1`、`paused=false`、`approvedTools={associative-memory-m1:['assocmem_touch']}`。

## 3. 仍缺 / 不夸大

- **真实设置页 UI 的 `requestConnection → 待确认 → 主人 confirm` 点击链路**未验（12-30 是 owner API 确认）；真实 desktop 设置页 UI 未打开验证。该项与 M2-04/M2-05 的真实 UI/灰度缺口共用，不因本隔离探针关闭。
- `write`/`update`/`consolidate` 在 fish 1.3.5 无调用点（M0-08 已冻结：真实语义未证），本轮未改。
- 本探针的 fish root、seed、记录、session、项目文本全部是**合成隔离数据**，不写进任何真实指标/研究结论；M0-05 结论只覆盖上述验收点的隔离真实 fish 宿主复现 + 真实部署事实回填。
- 真实数据库在新 host bridge 同步后是否产生新 `am_question`/`am_touch` 需等 DSH 实际重启加载新插件并产生真实对话；本轮不重启、不写真实库、不伪造。

## 4. 本轮测试 / 合计

- `test/associative-memory-plugin-bridge.test.mjs` 4/4 pass（host bridge 单元/集成：注入、去重、错误隔离、tool 调用/回放/拒绝、unregister）；`test/x07-dependency-autonomy.test.mjs` 4/4；`test/x08-review.test.mjs` 4/4。
- 全量 `npm test`：**778 / 778 pass，0 fail，0 skipped**（2026-12-30）。
- 关联报告：`design/m0-05-real-fish-apply-isolated-report.md`（旧，不改）、`design/m2-05-real-deployment-readonly-audit-report.md`（新）。
