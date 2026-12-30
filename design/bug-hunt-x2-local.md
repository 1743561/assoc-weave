# 第四轮独立 bug hunt（X-07 新接 8 指标 / X-02 sampling / M2-04 probe / M0-05）

> 2026-12-28 · x-local-bughunter · 只新增 `test/bug-hunt-x2-local.test.mjs` 与本报告，未改 source。
> 基线：`npm test` → **721 tests / 721 pass / 0 fail**（本组开跑前实测）。
> 新增 3 条 repro **全红**；加测后全量 **724 tests / 721 pass / 3 fail**。
> 复跑：`node --test --test-concurrency=1 --test-isolation=none test/bug-hunt-x2-local.test.mjs`

## 发现（3 条，都在 X-07 新 readout / 事件接线上）

### BH-X2-01（中）anchorStats 的 `reviewed` 没有复核周期，续期一次之后永远算“已复核”

位置：`src/provider/handle.mjs:1929-1951`（`reviewed` = 全部 `anchor_reviewed` 审计的 objectId 集合，与当前
`reviewAt` / 审计时间无关）；纯函数 `anchorStats`（`src/telemetry/metrics.mjs:1005+`）。

证据（真 provider + in-memory Repository，`T0=2028-04-01`）：
1. 写 anchor，`reviewAt=2028-04-02`；clock→`2028-04-05`；`readouts.anchorStats` → due 1, reviewedDue 0, reviewRate 0。
2. `settings.reviewAnchor({decision:'renew', reviewAt:'2028-05-01'})` 成功（写 `anchor_reviewed`）。
3. clock→`2028-05-02`（**新**的 reviewAt 已过，本轮从未复核）→ anchorStats 却是
   **due 1, reviewedDue 1, reviewRate 1**。

即上一轮的 `anchor_reviewed` 审计被当成这一轮到期周期的复核。`
reviewRate = 已复核的已到期 anchor ÷ 已到期 anchor` 因此会被虚高，续期越多次越像“全复核”。
建议：reviewed 只认**本轮 reviewAt 之后的** `anchor_reviewed`（审计 at >= 当前 reviewAt / 记录该轮
reviewAt），或把审计绑到 reviewAt 值；没有本轮复核就 reviewedDue 0。

### BH-X2-02（低）anchorStats 把 forgotten/retracted anchor 继续算进 total/byKind/due

同上位置：`metricsReadouts` 用 `records.filter(r.entry==='anchor')` 不筛 state/tombstone（`anchorStats`
纯函数也不筛），而 `settings-service.anchorItems` 明确排除 forgotten/retracted/superseded + tombstone。

证据：两个 preference anchor（reviewAt 6-01 / 6-02），clock→6-03，`control.deleteRecord` 删掉一个 →
`anchorReviewQueue({includeUpcoming:true}).total === 1`，但 `readouts.anchorStats.total === 2`、
`byKind.preference === 2`（且 deleted 的仍进 due/upcoming）。该 anchor 已从复核队列消失却仍留在
anchor_stats 分子分母。建议：readout 复用 anchorItems 的 state/tombstone 过滤（与队列同源）。

### BH-X2-03（中）`cleanup.deletionResidual` 对**活记录**的只读探测也发 `forget_cleanup`，污染硬指标 deletion_residual

位置：`src/provider/handle.mjs:1192-1214` —— 只要 `out.ok && Number.isFinite(out.residual) &&
recordId` 就 `emitMetric({metric:'forget_cleanup', count:out.residual, outcome:residual===0?'ok':'failed'})`，
没有要求 record 已 forgotten / tombstoned。`createTelemetryAggregate` 的 `deletionResidual` 把它当
cleanup case，`allZero` 变 false。

证据：seed 一条活记录后只调用
`handle.internal.cleanup.deletionResidual({...scope, recordId})`（只读检查，未删）：
- 返回 `ok:true, residual:4, bodyScanned:false`（活记录当然有正文）；
- snapshot `summary.deletionResidual` 从 `{cases:0, allZero:null}` 变成
  `{cases:1, nonzero:1, maxResidual:4, allZero:false}`；events 多一条
  `forget_cleanup{recordId,count:4,outcome:'failed'}`；
- 之后真 `control.deleteRecord`（residual 0）→ `{cases:2, zero:1, nonzero:1, allZero:false}`。
`deletion_residual=0` 是仅有的两条硬验收不变式之一，现在会被一次只读探测判成“清理失败”。
建议：只在 record 已 forgotten/tombstoned（或 `controls.deleteRecord` 的 delete 成功结果）时发
`forget_cleanup`；`cleanup.deletionResidual` 的 live 记录读数不要计入 deletionResidual 聚合；
至少分 `kind:'probe'|'forget'`。

## 其它项的结论（未发现新 bug）

- **X-02 sampling helper**（`src/services/self-recall-sampling.mjs`）：候选条件
  success===true ∧ via=self_recall ∧ attestation=self_report 正确；同 seed 的 bucket 单调
  （10% ⊃ 5%）、rate 0/1/非法输入正常；纯读、无写入、未接自动调度。未发现隐私泄漏/权限入口
  （没有 handle 入口，只有 store 读包装）。**小瑕疵**（未单独开测）：`eligible` 把无 `id` 的候选
  也算进去而 samples 跳过（rate=1 时 eligible 1 / sampled 0）；重复 touch id 可产生重复 sampleId
  （samples 未按 touchId 去重）。另有文档小冲突：方案 §4.2 说盲评 packet 不给 opKey，但 helper 的
  sample 含 opKey/sourceRef（owner 侧可见；X-08 打包时需自己裁掉）。
- **M2-04 settings.section 隔离 probe**：`.isolated/ui-probe/dsh-home` 是独立 DSH_HOME/web profile；
  `package.json` 的 dependencies + `dsh.profile.bundles` 含 `@local/dsh-m2-04-settings-slot-probe`，
  `config.composed.yml` 含该插件。全量搜索真实 `C:\Users\admin\.dsh` 的
  package.json/cordis*.yml/config 未发现 probe 引用；真实 desktop profile mtime 未在探针时段变动；
  未发现残留 63111 监听；保留的 `.isolated/ui-probe` 文件未搜到 `token=`。bundle 的
  `window.__ModuleLoader__.load` 形态与 DSH asar 里真实 client bundle 一致；两个
  `dsh.client.inject` 包名在 DSH 中存在；`settings.section` 是真实 slot 名。
  **边界**：测试只在 VM 里 mock `slots.inject/register` 跑 client.js，并读一份预先写好的
  `evidence.json`（不会重跑 DSH 服务/不会发现 client 运行时报错）；没有真实浏览器挂载。
  文档已明说“未验浏览器渲染”，因此不算假成功，但也不能当“settings 面板已通过”。
- **M0-05 复验**：上轮 9 条 repro 现全绿（含在 `npm test` 721 中）；epoch/stillAuthorized 在
  recall/read/projectForStep await 后有复验，release/dispose 后不再返回数据。未发现新绕过。
- 其它旧结论保持：全 721 绿，除本报告 3 条外未发现新问题；无 source 改动。
