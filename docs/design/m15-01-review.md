# M15-01 curiosity_decay 独立审查

日期：2026-12-27（Asia/Shanghai）
裁决：**可交付（M15-01 本地层）**；无 P0/P1，下列 P2 为健壮性／调度闭环事项。

## 实测

- `npm test`（Node v24.22.2，项目根 `associative-memory`）：`tests 361 / pass 361 / fail 0`，exit 0。
- 单独跑 `test/curiosity-decay.test.mjs`：18/18 pass（真实 `Repository` 临时 SQLite，非 fake store）。
- 阅读 `src/services/curiosity-decay.mjs`、`src/core/lifecycle.mjs`、`src/provider/{associative-memory-provider,handle}.mjs`、`src/storage/repository.mjs`、新测试与 design/architecture 相关条目。

## 通过项

1. **绝对年龄与边界**：服务委托 `applyDecay → curiosityStateAt`，只用 `now - lastTouchedAt`；`≥14d→cooling`、`≥28d→dormant`
   含等号（13.999d / 27.999d / 40d 用例均过）。不看 `downgradedAt`，一次扫描可 fresh→dormant；只降不升；
   已 cooling/dormant 的年轻记录不回升、不写。14d/28d/跨档均有测试。
2. **floor**：默认 `importance≥0.8` 止于 cooling（0.79→dormant，0.8/1.0→cooling）；`coolingFloorThreshold` 可配、
   `coolingFloorEnabled:false`／threshold null 可关；core 与 service 测试均覆盖（service 只测了 false 与 0.9）。
3. **过滤与到期**：只扫 `entry=curiosity` 且 `state∈{active,provisional}`；anchor（含 provisional anchor）不扫描不改、
   reviewAt 不入状态；其它 state 及非 owner:desk scope 跳过。`expiresAt`/`validTo` 含等号到期、优先于降级；
   到期只改 `state,updatedAt`，降级只改 `curiosityState,downgradedAt,updatedAt`；confidence、importance、证据链接、
   gist/herWords、strengths、touchCount/touchKinds、lastTouchedAt 实测均不变；无删除。
4. **幂等**：`repository.executeOperation` 用同一 BEGIN IMMEDIATE 事务包住扫描、更新、审计与回执；method=`curiosity_decay`，
   payload 含 now/scope/policyVersion/阈值。同 now 自动 opKey 或显式 opKey 重放，不重复审计、不改记录；同 key 改 now
   返回 STALE；新一轮 now 对已降级行是 no-op（scanned 1、无 audit、记录深等）；关库重开状态与回执仍在。
5. **provider**：`createAssociativeMemoryProvider` 注入同一 repository 的 decay service，`now`/newId/policyVersion/阈值/scope 透传；
   `handle.internal.maintenance.runDecay` 每次经 Session Gate（绑定、isEnabled/isPaused、ownsSession、sessions 再验）
   + owner 全局 pause 检查；未绑定/停用/暂停/全局暂停均 NOT_OWNER 无写。`provider.runMaintenance` 只经活的 handle
   入口。源码无 setInterval/setTimeout；`now` 可由构造 options 或每次请求注入，默认 new Date()。
6. **测试质量**：新测试全部使用真实 SQLite Repository 与真实 provider path，含审计条数、时间戳、深等、回滚/重开断言；
   没看到假断言。18 条覆盖了要求的 13.99/14/27.99/28/40 天、跨档、只降不升、floor、expiry、字段保全、幂等、重开、
   tick、provider 授权拒绝。
7. **touch 兼容**：decay 只动 curiosityState，不动 record.state（仍 active/provisional），因此 `applyCuriosityTouch`
   纯规则可将 dormant/cooling 成功 touch 回 fresh、lastTouchedAt=now（我另用 node 探针验证 applied=true，随后再 decay
   按新 lastTouchedAt 计算）。没有与 touch 的规则冲突。

## 问题（按严重度）

- **P2-1 单条坏 `lastTouchedAt` 卡死整轮维护**：服务无逐条隔离； `entry=curiosity,state=active/provisional` 中只要有一条
  `lastTouchedAt` 为空串/畸形（schema 是 NOT NULL 但无格式 CHECK），`toEpochMs` 抛 INVALID，事务全回滚，整轮返回
  `ok:false,code:INVALID,scanned:0`，其他本可到期/降级的记录全被阻塞。数据没被错改（fail-closed），但可用性问题。
  同理坏 deadline 字符串也会卡整轮。无对应测试。建议逐条跳过并记录，至少加测试明确约定。
- **P2-2 “下一轮 lazy 补算＋每日低峰 sweep”的自动触发没有接**：仓库内只有
  `handle.internal.maintenance.runDecay` / `.runMaintenance` / `.tick` 与 `provider.runMaintenance` 手动入口，
  没有任何调用点；README 也写“由宿主……调用”。不是新定时器（符合“不新增 fish 定时器”），但本地层无法自动跑，
  与任务表“provider 自有维护（下一轮 lazy＋每日低峰 sweep）”尚有差距（可能属真实 host/M0 之后）。
- **P3-1 配置/请求路径的小不一致**：provider 有 `decayScope` 选项，但 handle 固定传 `scope=owner:desk`，该选项经
  provider 维护入口无效；`handle.internal.maintenance.runDecay` 只透传 now/opKey/policyVersion，不透传请求上的
  floor/阈值覆盖（配置只能在构造时给）。不算设计违背，但接口语义不一致。

## 缺失

- 没有 malformed/blank `lastTouchedAt`、malformed `validTo`/`expiresAt` 的测试（也是上面 P2-1）。
- 没有 decay→touch→fresh→再次 decay 的整合测试（core 纯函数可回 fresh，M15-02 touch 服务尚未接，无服务级验证）。
- 没有自动触发（lazy／每日低峰）实现或测试；没有对“无定时器”的显式断言（仅源码静态可证）。
- 少量边界未测：`validTo` 的 1ms 前、threshold:null 与请求级 threshold 覆盖、releaseSession/disposed/非 owner:desk channel
  的 maintenance 拒绝、`paused:true` 记录（现规则未排除）。
