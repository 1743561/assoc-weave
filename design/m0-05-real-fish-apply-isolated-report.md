# M0-05 补测 — 真 fish `lib/index.js.apply` 在隔离 web profile 激活成功（2026-12-29）

> 任务行：`../../design/associative-memory-tasks-v1.1.md` M0-05；承接 `.isolated/m0-05/REPORT.md`（12-28）与 `.isolated/m0-05-fullfish/stub-web-server-attempt.json`（12-28 headless 未激活）。
> 性质：**隔离环境**（独立 `DSH_HOME`/`DSH_FISH_HOME`/`HOME`，独立端口 63112；未碰真实 `C:\Users\admin\.dsh` desktop profile、真实 `~/.dsh-fish`、真实 `memory.backend`/数据）。`@ssamurias/dsh-fish` 用 `link:` 指向已安装 1.3.5（只读加载，不修改安装文件）。

## 0. 一句话结论

12-28 在 headless profile 里真 fish `index.js` 因缺 `sessionController`/`connection` 而 **pending 未激活**；本轮改在隔离 **web** profile（这些宿主服务齐全）加载真 fish 1.3.5，**真 `lib/index.js` 的 `apply()` 成功执行并把公开 `fishMemory` 服务提供出来了**（`manifest`、`registerProvider`、`list`；`manifest.protocol='dsh.memory-integration'`、`version:1`、`consumer:'dsh-fish'`）。这补上了「真 fish `index.js.apply` 未跑起来」的隔离缺口。

**仍未证**：真实 desktop profile / 真实 fish 设置页 UI 确认流程 / 真实 provider 通过该真服务完成 `registerProvider → requestConnection → 主人确认 → bindSession`（本轮 probe 的 `list=[]`，未注册 provider）/真实数据与 backend。**M0-05 整项仍 `[~]`，M0-09 STOP 不变。**

## 1. 步骤（全部在 `.isolated/m0-05-webfish/`）

1. 新建隔离 `DSH_HOME=.isolated/m0-05-webfish/dsh-home`（空），`HOME`/`USERPROFILE=.isolated/m0-05-webfish/home`（空），`DSH_TELEMETRY_DISABLED=1`。
2. `dsh plugin --profile web add "C:/Users/admin/.dsh/profiles/desktop/node_modules/@ssamurias/dsh-fish"`：
   - 初始化隔离 web profile；pnpm 以 `link:` 添加 `@ssamurias/dsh-fish 1.3.5`（`node_modules/@ssamurias/dsh-fish` 为指向已安装包的 junction，只读使用）；
   - profile `package.json` 的 `dsh.profile.bundles` 自动包含 `@ssamurias/dsh-fish`。
3. 复制合成 fish root（`.isolated/m0-05-gate/fish-root` → `.isolated/m0-05-webfish/fish-root`；含 seed 的 `events.jsonl`、`home.json`、`config.json`、`home/`；移除旧 `memory-transfer.json`）；设置 `DSH_FISH_HOME` 指向它。
4. 在隔离 profile `cordis.patch.yml` 插入最小 probe 插件 `fish-applied-probe.mjs`（`export function apply(ctx)` 内 `ctx.inject(['fishMemory'], scope => …)`，把 `fishMemory` 服务是否存在/键/manifest/list 写入 `.isolated/m0-05-webfish/fish-applied-probe.json`）。
5. 启动隔离 web：`dsh --profile web --no-open --host 127.0.0.1 --port 63112`（后台），等待约 8 秒后检查 probe 文件、日志、fish-root 变动；测后停服务（63112 无监听）并删除含一次性 auth token 的临时日志。

## 2. 实测结果

- 日志只有一行 `dsh web: http://127.0.0.1:63112/?token=<一次性>`，**没有** `did not activate` / `pending (waiting for services…)` 警告。
- `fish-applied-probe.json`（真实写出）：
```json
{
  "stage": "fishMemory-service-available",
  "serviceType": "object",
  "keys": ["manifest", "registerProvider", "list"],
  "manifest": { "protocol": "dsh.memory-integration", "version": 1, "consumer": "dsh-fish" },
  "registerProviderType": "function",
  "listType": "function",
  "list": []
}
```
- 隔离 fish-root 出现真 fish 激活后的写入：`home.json`（更新）、`instance.json`、`logs/`、`derive-cache.json`、`home/` 变动等（全部只在 `.isolated/m0-05-webfish/fish-root`）。
- 结论：**真 fish 1.3.5 `index.js.apply` 在隔离 DSH web 宿主下完整激活，并 `ctx.provide('fishMemory', {manifest, registerProvider, list})` 成功**；与 M0-06 读到的服务面（仅这 3 键、无 shared/generation）一致。

## 2b. 追加 probe 2 — 真 provider 注册进真 fish 服务（同一隔离 web profile）

- 新增 probe 插件 `.isolated/m0-05-webfish/provider-register-probe.mjs`（插入隔离 profile 的 `cordis.patch.yml`）：`inject(['fishMemory'])` → 动态 import sandbox 的 `createAssociativeMemoryProvider`（`file:///…/associative-memory/src/provider/associative-memory-provider.mjs`），用**内存 Repository**（`openDb(':memory:')`、固定 now、`telemetry:null`）创建真实 provider → 调用真 fish 服务的 `svc.registerProvider(provider)`；800ms 后记录 `svc.list()` 到 `.isolated/m0-05-webfish/provider-register-probe.json`。
- 实测（`provider-register-probe.json`）：
  - `stage: 'registered'`、`offType: 'function'`；
  - `list = [{ id:'associative-memory-m1', label:'associative-memory m1 owner:desk', compatible:true, connected:true, tools:['assocmem_touch'], approved:['assocmem_touch'] }]`；
  - 真 fish 的 `compatibleProvider(provider.manifest)` 通过（12 capabilities 齐全、provider/backend=`associative-memory-m1`），`svc.registerProvider` 真的调用了本 provider 的 `registerConsumer(真 fish descriptor)` 并返回了期望的句柄；日志无 error / 无 `did not activate`。
- 说明：隔离 fish-root 的合成 `config.json` 是 `memory.backend=associative-memory-m1`、`approvedTools={associative-memory-m1:['assocmem_touch']}`（来自 m0-05-gate 合成副本），所以 `connected:true`/`approved` 是这份合成配置与真 provider 状态的结果；**不是**主人真实确认流程；真实 `~/.dsh-fish/config.json` 只读核对仍 `memory.backend=native`、`paused=false`、`approvedTools={}`（未被改）。测后已停 63112 并删含一次性 token 的临时日志。

## 3. 边界 / 仍缺

- probe 1 只验证 **fish 插件 apply + 公开 fishMemory 服务出现**（probe 1 的 `list=[]`）；追加 probe 2 已验证 **真 provider `createAssociativeMemoryProvider` 通过真 fish 服务 `registerProvider → compatibleProvider → registerConsumer → list()`**（`compatible:true, connected:true`，见 §2b）。
- 仍**没有**走 `requestConnection → 待确认 → 主人 confirm` 的真实设置页确认链路（m0-04 的 owner.confirm 是 headless 隔离假服务；真实 UI 未验）；真 provider 在本次 probe 里用内存 Repository、空库、`telemetry:null`，未接真实数据/provider DB。
- **真实 desktop profile / 真实设置页 UI**：未加载/未打开；未验证真实 Electron 设置页 pending/确认/工具清单/撤销（M0-04 unregister 也未补）。
- 隔离 fish-root 的 `config.json` 来自 m0-05-gate 合成副本（`memory.backend=associative-memory-m1`）；只用于激活探针，不是真实 backend；真实 `~/.dsh-fish/config.json` 仍是 `native`。
- 未碰真实 `C:\Users\admin\.dsh` / `~/.dsh-fish` 任何文件；临时 token 日志已删；服务已停。

## 4. 复现（隔离，不动真实 profile）

```powershell
$iso = 'D:\Documents\deepseek-harness\default-workspace\associative-memory\.isolated\m0-05-webfish'
$env:DSH_HOME = "$iso\dsh-home"; $env:DSH_FISH_HOME = "$iso\fish-root"
$env:HOME = "$iso\home"; $env:USERPROFILE = "$iso\home"; $env:DSH_TELEMETRY_DISABLED = '1'
dsh --profile web --no-open --host 127.0.0.1 --port 63112
# 另开终端等 ~8s 看 $iso\fish-applied-probe.json；检查日志无 pending 警告；然后停服务并删含 token 的日志
```

- 产物：`.isolated/m0-05-webfish/`（`fish-applied-probe.mjs`、`fish-applied-probe.json`、`dsh-home/profiles/web/*`、`fish-root/` 合成副本）
- 全量 `npm test` 仍 **766/766**（本补测未改源码/测试）。
- 关联：`design/m0-05-real-fish-apply-isolated-report.md`（本文件）；`design/m0-06-shared-report.md`、`design/m0-07-pretool-report.md`、`design/m0-08-signatures-report.md`、`design/m0-09-stopgo-report.md`。
