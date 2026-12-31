# associative-memory harness 测试与真实数据采集包（2026-12-29）

这个包把 Associative Memory（联想记忆，内部标识 `associative-memory`）的本地实现、设计/任务文档、采样脚本和一个 DSH 插件壳打包在一起，供你在 DSH harness 里安装测试并收集真实 `am_*` 数据。

> 重要边界：这是 `owner:desk` 本地实现（M0-09 在团队内仍是 STOP，仅限本地/隔离层继续；任务是主人本次自行在 harness 测试收集数据）。插件只通过 fish 公开的 `fishMemory` 服务注册 provider，**不会自动改 fish 的 `memory.backend`**；是否启用/切换仍只由 fish 设置页的主流程决定。不要把它指向真实 fish 数据/凭据；数据写它自己的 SQLite 文件。

## 包内容

```text
associative-memory-harness-pack-20261229/
├─ HARNESS_TEST_GUIDE.md                  # 本文件
├─ SHA256SUMS.txt
├─ design/                                 # 设计/架构/外审/任务表 v1.1/交接文档
├─ harness-plugin/
│  └─ dsh-plugin-associative-memory/              # 自包含 DSH 插件（index.mjs + src/ + migrations/ + package.json + cordis.patch.yml）
└─ associative-memory/                 # 完整源码/测试(766)/脚本/报告/设计说明；不含 .isolated
```

## 0. 先跑自检（不改任何 harness）

需要 Node >= 24（用到内置 `node:sqlite`，零第三方依赖）：

```powershell
cd associative-memory
npm test        # 期望 766 tests / 766 pass / 0 fail
```

## 1. 先隔离试装（推荐）

用隔离的 `DSH_HOME`/`DSH_FISH_HOME`/`HOME`，不碰真实 profile：

```powershell
$pack = 'D:\path\to\associative-memory-harness-pack-20261229'     # 改成你的解压目录
$iso  = Join-Path $env:TEMP 'associative-memory-harness-trial'
New-Item -ItemType Directory -Force -Path "$iso\dsh-home","$iso\home" | Out-Null
$env:DSH_HOME = "$iso\dsh-home"; $env:HOME = "$iso\home"; $env:USERPROFILE = "$iso\home"
$env:DSH_TELEMETRY_DISABLED = '1'

# 隔离 profile 先装真 fish 插件（只读 link 到已安装的 1.3.5）+ 本包插件
dsh plugin --profile web add "C:/Users/admin/.dsh/profiles/desktop/node_modules/@ssamurias/dsh-fish"
dsh plugin --profile web add "$pack\harness-plugin\dsh-plugin-associative-memory"

# 隔离 fish 数据根（可复制一个合成/测试根；不要指真实 ~/.dsh-fish）
$env:DSH_FISH_HOME = "$iso\fish-root"    # 需要含 events.jsonl(seed)/home.json/home/ 的最小 fish root

# 启动隔离 web（会打印带一次性 token 的 URL；不要外传日志）
dsh --profile web --no-open --host 127.0.0.1 --port 63113
```

预期：无 `did not activate`/`pending` 警告；插件在 `$iso\home\.dsh-associative-memory\associative-memory.sqlite` 建好 16 张 `am_*` + `schema_migrations` 表（2 条迁移）；fish 的 `fishMemory.list()` 出现
`{id:'associative-memory-m1', compatible:true, tools:['assocmem_touch'], ...}`。
测完停服务并删除含 token 的日志。

## 2. 在真实/你的 harness profile 测试 & 收集真实数据

1. **备份** profile 文件：`C:\Users\admin\.dsh\profiles\<profile>\package.json`、`pnpm-lock.yaml`、`pnpm-workspace.yaml`、`cordis.patch.yml`。
2. DSH Desktop 正在运行时安装会因 junction 占用失败（pnpm EPERM）——**先完全退出 DSH Desktop**，再执行：
   ```powershell
   dsh plugin --profile desktop add "<解压目录>\harness-plugin\dsh-plugin-associative-memory"
   ```
   然后重新打开 DSH Desktop。插件会作为 bundle 加载，启动时在 `~/.dsh-associative-memory/associative-memory.sqlite` 创建自己的数据库。
3. 启用/切换：本插件只在 fish 的 `fishMemory` 服务里注册一个 `compatible` provider，**不会自己切 backend**；按 fish 正常流程在主设置页确认连接/批准工具后才会成为当前后端（若设置页暂不显示，provider 仍已注册，`list()` 可见）。
4. 收集真实数据（都是只读 DB，输出到你自己指定的目录；采样包含真实内容，请勿提交/外传）：
   ```powershell
   cd "<解压目录>\associative-memory"
   # 1) associative-memory 自己的库（am_record/am_question/am_touch）→ 三包 + meta（自动写入 20 / answered 10 / self_recall 5%）
   node scripts/x08-sample.mjs --db "$HOME\.dsh-associative-memory\associative-memory.sqlite" --out "C:\temp\x08-fm-out" --seed x08-study-v1 --rate 0.05
   # 2) 真实 fish 日记 → 日记 pilot 包
   node scripts/x08-sample-diary.mjs --diary "C:\Users\admin\.dsh-fish\diary" --out "C:\temp\x08-diary-out" --size 20
   # 3) harness native memory（~/.dsh/memory/memory.db）→ 20 条真实 native memory pilot 包
   node scripts/x08-sample-harness.mjs --out "C:\temp\x08-harness-out" --size 20
   ```
   - 想换数据目录：profile `cordis.patch.yml` 里加 `- id: associative-memory-provider` + `config: {dataDir: ...}`，或设环境变量 `DSH_ASSOCIATIVE_MEMORY_DIR`。
5. 回滚/卸载：
   - 若只是卸载插件：退出 DSH Desktop 后 `dsh plugin --profile desktop remove dsh-plugin-associative-memory`（数据 DB 在 `~/.dsh-associative-memory\associative-memory.sqlite`，自行保留/删除）。
   - 若切换过后端：用 fish 设置页正常切回 native / 回滚（不要手改 `memory-transfer.json`）。
   - 遇到异常：查看 `~/.dsh-associative-memory\associative-memory.sqlite` 是否生成、DSH 日志是否有 `associative-memory provider ...` 行；不要删真实 fish 数据。

## 3. 这版已知边界（别当已验收）

- 团队内 **M0-09 STOP** 仍有效：真 fish `index.js.apply` 与真 provider 注册只在隔离 web profile 验过；真实设置页/真实数据面/灰度未验；本包是主人自测用，不代表 M0/M2 通过。
- fish 1.3.5 实际只调用 handle 8 个方法 + 6 个 transfer 方法；`write`/`update`/`consolidate` 无 fish 调用点（未证实，按 provider 自定义签名冻结）。
- 无公开 `sharedSession`/generation 读数 → 只 `owner:desk`，不称已判 shared；fish 无 web pre-tool hook → 预算/脱敏只覆盖 provider 自有 `curiosity_search`/`curiosity_fetch`。
- `am_touch` 的 `self_recall` 是自报（`self_report`），真实抽检标签/问卷需你本人做；`dependency_autonomy` 仍是 schema-only。
- telemetry collector 是 per-owner 内存态（重启丢）；`write/update/consolidate` 语义/真实迁移等以 `associative-memory/design/` 报告为准。
- 设计默认已按主人 2026-12-29「全默认」拍板（DEC-01…09 见任务表 §5）。
