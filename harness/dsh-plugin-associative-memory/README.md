# dsh-plugin-associative-memory

`associative-memory` 的 DSH 插件壳：通过 fish 的公开 `fishMemory` Cordis 服务注册 associative-memory provider（`associative-memory-m1`，`owner:desk` 本地实现），用于在 DSH harness 中测试并收集真实 `am_*` 数据。

- 数据文件：默认 `~/.dsh-associative-memory/associative-memory.sqlite`（独立 SQLite，16 张 `am_*` canonical 表＋`schema_migrations`）；可用 profile patch 的 `config.dataDir` / `config.databasePath` 或环境变量 `DSH_ASSOCIATIVE_MEMORY_DIR` 覆盖。
- 插件**不会**自动切换 fish 的 `memory.backend`：注册成功后仍是 fish 的 `fishMemory` 服务里的一个 `compatible` provider；要启用需在 fish 设置页由主人确认（`registerConsumer` → `requestConnection` 申请 → 主人 confirm）；`backend` 切换只由 fish 设置页/主人确认流程执行。
- 不含真实 fish 数据/凭据；安装到真实 profile 前请先读 `HARNESS_TEST_GUIDE.md`，建议先隔离 web profile 试。
