# dsh-plugin-assoc-weave

**v0.2.2-test.2**：R03-G 可选只读联想，默认沿用 legacy。启用 `metamemory.associationPolicy: "r03g"` 须由可信宿主配置；保持原有工作区隔离与事实召回。没有数据库迁移或自动切换后端。

`assoc-weave` 的 DSH 插件壳：通过 fish 的公开 `fishMemory` Cordis 服务注册 assoc-weave provider（`assoc-weave-m1`，`owner:desk` 本地实现），用于在 DSH harness 中测试并收集真实 `aw_*` 数据。

- 版本：`0.2.2-test.2`；DSH 兼容声明：`engines.dsh = "^0.4.0-rc.2"`（本机验证基线 DSH `0.4.0-rc.2`，Node `>=24`）；fish 兼容基线：`1.4.7`（含其 `doing.js` / `restrict.js` / `turns.js` pre-execute 钩子与现行为已核对）。
- 设置页首屏为“敏感卡待确认”分区：导航首项、首个面板，打开页面即显示；接受／别提／别记／删除四种处理仍走原有权限与确认流程。
- 数据文件：默认 `~/.dsh-assoc-weave/assoc-weave.sqlite`（独立 SQLite，16 张 `aw_*` canonical 表＋`schema_migrations`）；可用 profile patch 的 `config.dataDir` / `config.databasePath` 或环境变量 `DSH_ASSOC_WEAVE_DIR` 覆盖。
- 插件**不会**自动切换 fish 的 `memory.backend`：注册成功后仍是 fish 的 `fishMemory` 服务里的一个 `compatible` provider；要启用需在 fish 设置页由主人确认（`registerConsumer` → `requestConnection` 申请 → 主人 confirm）；`backend` 切换只由 fish 设置页/主人确认流程执行。
- 不含真实 fish 数据/凭据；安装到真实 profile 前请先读 `HARNESS_TEST_GUIDE.md`，建议先隔离 web profile 试。
