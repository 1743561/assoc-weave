/**
 * M2-04 — owner settings / audit view service (owner:desk only, service layer).
 *
 * 依据 design v1.1 / architecture v1.1 / 任务表 M2-04:
 *   "主人界面：连接状态、记忆清单、暂停、删除／撤回、why remembered、
 *    DoNotMention 管理、全局暂停、anchor review 队列、审计记录、导出、断开；
 *    显示数据路径与 shared 限制；可访问与最小权限测试；不能伪造 curious／touch。"
 *
 * 本模块不画 Electron / fish 设置页。它给出一个可测试、可 JSON 序列化的
 * view-model（getViewModel）＋一组 owner-only 的治理动作，未来设置页只需
 * 以 fish 的 sessionId + context 调 handle.internal.settings.*（见 §挂接点）。
 *
 * ---------------------------------------------------------------------------
 * 挂接点（DSH / provider）
 * ---------------------------------------------------------------------------
 *   provider.registerConsumer(descriptor) 为每个 handle 建一个 settings-service：
 *     handle.internal.settings  （non-enumerable，不是 fish 11 方法契约）
 *   未来设置页 / DSH 设置区的数据面入口：
 *     const view = handle.internal.settings.getViewModel({ sessionId, context });
 *     const r = await handle.internal.settings.pauseRecord({ sessionId, context,
 *                                                            opKey, recordId });
 *   sessionId/context 必须来自 fish 台账；鉴权与 Session Gate 完全复用
 *   `authorize(request) => gate.authorize(request.sessionId, request.context)`。
 *   本服务不读 cwd/preset/mode 推断权限，也不增加 fish 的 manifest 工具。
 *   断开只是调 descriptor.requestConnection({enabled:false}) 生成 pending 请求，
 *   最终由 fish 设置页主人确认；本服务不会调 descriptor.setEnabled() 自行开关。
 *
 * ---------------------------------------------------------------------------
 * 接口
 * ---------------------------------------------------------------------------
 *   createSettingsService({
 *     store, control, cleanup?, gate?, descriptor?,
 *     authorize?, isEnabled?, now?, newId?, policyVersion?,
 *     providerId?, dataPath?, dataPathSource?,
 *   })
 *
 *   必填：store（Repository；找 anchor 队列 / 审计 / 审计写入）、
 *         control（M1-06 control-service，list/pause/delete/why/DNM/global/audit）。
 *         cleanup（M2-03 cleanup-service）可选；没有时 export 报 UNAVAILABLE。
 *   可选：gate/descriptor 用于 connection/shared 视图和 disconnect 请求：
 *         gate.authorize / getBinding / getSharedEvidence / sharedPolicy /
 *         isDisposed；descriptor.isEnabled / isPaused / requestConnection /
 *         ownerId。直接调用（不接 provider）时用 authorize 注入 + 忽略
 *         connection 的未知字段即可。
 *
 * 方法（全部先 owner 鉴权；拒绝时不读不写 store，返回 {ok:false,code:'NOT_OWNER'}）:
 *   getViewModel(req) / viewModel / getSettingsView
 *        → 平铺 view-model: {ok:true, schema, generatedAt, now, connection, data,
 *          shared, counts, memory, anchorReview, doNotMention, audit,
 *          capabilities, limitations, navigation}
 *          memory 传 offset / recordLimit（或 limit）/ query，默认 50、上限 500；
 *          返回 limit/offset/query/hasMore/hasPrevious，供 owner UI 分页定位。
 *          sensitiveCards 是 owner 待确认卡队列（public card，无 writeRequest），
 *          最多 200，可用 cardLimit/cardOffset 分页。
 *   getOverview(req) / overview         → 连接 + 数据路径 + shared + counts
 *   connectionStatus(req)               → {ok, connection, data, shared}
 *   list(req) / search(req) / get(req)  → 委托 control-service（同一 owner 鉴权）
 *   pauseRecord / resumeRecord / deleteRecord / retractRecord / whyRemembered
 *   listDoNotMentions / addDoNotMention / revokeDoNotMention
 *   pauseGlobal / resumeGlobal / globalState / setGlobalPaused
 *   listSensitiveCards / resolveSensitiveCard   （若 control 提供则委托）
 *   anchorReviewQueue(req) / anchorReview(req) → anchor reviewAt 队列 / 复核
 *   reviewAnchor(req)                   → 复核动作：renew / retract / delete
 *   listAudit(req) / auditView(req)     → 审计筛选视图（见下）
 *   exportData(req) / export(req)       → 委托 cleanup.exportData；默认脱敏；
 *                                         不含 DNM / forgotten / tombstone 记录；
 *                                         成功写一条 settings_exported 审计
 *   exportJson(req)                     → 同一导出的 JSON 字符串 + payload
 *   requestDisconnect(req) / disconnect(req) → descriptor.requestConnection({enabled:false})
 *                                         生成 pending（需 fish 主人确认），写审计
 *   listAudit / auditView 筛选:
 *     action/actions, actor/actors, objectType/objectTypes, objectId/objectIds,
 *     policyVersion/policyVersions, since, until, query, limit (默认 50, 最大 1000),
 *     offset, descending (默认 true), order:'asc'|'desc'
 *
 * 复核（reviewAt 到期只进队列，**不自动改状态 / 不自动降级 / 不删除**）:
 *   anchorReviewQueue(req)
 *     → {ok, now, items, total, count, dueCount, upcomingCount, includeUpcoming}
 *       requ: includeUpcoming:true 或 dueOnly:false → 含未到期（每项 due 标志）。
 *       item: {recordId, gist, herWords, anchorKind, anchorSourceRef, ownerConfirmed,
 *              reviewAt, reviewAtValid, due, overdueMs, state, paused, pinned,
 *              sensitivity, confidence, curiosityState, createdAt, updatedAt}
 *       默认只返回 due（reviewAt <= now 或 reviewAt 不合法）；已 forgotten /
 *       tombstoned / retracted / superseded 的 anchor 不进队列。
 *   reviewAnchor(req): {opKey, recordId, decision}
 *     decision='renew' + reviewAt(严格 > now) → 只改 reviewAt/updatedAt；
 *        写审计 action='anchor_reviewed'（note='decision=renew;anchorKind=…'），
 *        保留 state/confidence/curiosityState/lastTouchedAt/touchCount 不变，
 *        不写 touch；复核后该 record 离开 due 队列。
 *     decision='retract' → 委托 control.retractRecord（audit record_retracted）
 *     decision='delete' / 'forget' → 委托 control.deleteRecord（tombstone + 审计）
 *     decision 可省：给了 reviewAt 时默认 renew；其余无 decision → INVALID.
 *   reviewAnchor 的额外字段（curious / confidenceAfter / touchCount / lastTouchedAt …
 *   一律不被采纳；本服务没有 touch / curiosity 写入口（不能伪造 curious／touch）。
 *
 * 审计：
 *   SETTINGS_AUDIT.ANCHOR_REVIEWED = 'anchor_reviewed'（renew）
 *   SETTINGS_AUDIT.EXPORTED = 'settings_exported'（每次 owner export 成功一条）
 *   SETTINGS_AUDIT.DISCONNECT_REQUESTED = 'disconnect_requested'
 *   审计行 actor='owner'，before/after 只存 sha256，note 只含计数 / 枚举 / id，
 *   不含 gist / herWords / quote / term / reason 原文。
 *
 * 全局暂停语义：
 *   - 自动 recall/read/write 仍由 control-flags 阻断；settings 的全部 owner 方法
 *     （含 view/list/audit/export/disconnect/anchor 复核）是控制面，**不受**
 *     globallyPaused 阻断（getViewModel.connection.globallyPaused 会显示 true）。
 *   - 断开后 descriptor.isEnabled()=false → Session Gate 拒绝 → 本服务所有方法
 *     NOT_OWNER（包括 view/audit/export），fail closed。
 *
 * 导出边界（沿用 M2-03 cleanup-service.exportData）：
 *   - owner-only；默认 redact:true（sensitivity != none 的正文打码 +
 *     email/手机/路径/凭据等打码）；redact:false 是 owner 明确选择，仍需 owner
 *     鉴权，并且**仍然**过滤 DoNotMention 命中与 forgotten / tombstoned 记录。
 *   - 不导出 tombstone / audit 行（它们在库内保留；transfer 快照的 tombstone /
 *     未知字段保真是 M2-02 的范围，不是这个 owner 导出）。counts 里回报
 *     omittedForgotten / omittedDoNotMention / omittedScope。
 *   - 导出结果只含 M2-03 白名单字段；未知的额外字段不会偷偷带出。
 */

import { createHash, randomUUID } from 'node:crypto';
import { POLICY_VERSION } from '../core/constants.mjs';
import { MemoryRuleError } from '../core/errors.mjs';
import { stableStringify } from '../core/idempotency.mjs';
import { toEpochMs, toIsoTime } from '../core/time.mjs';
import { EXPORT_FORMAT } from './cleanup-service.mjs';
import { GLOBAL_PAUSE_META_KEY, isGlobalAutoPaused } from './control-flags.mjs';

export const SETTINGS_VIEW_SCHEMA = 'associative-memory-settings-view.v1';

export const SETTINGS_CODES = Object.freeze({
  NOT_OWNER: 'NOT_OWNER',
  INVALID: 'INVALID',
  STALE: 'STALE',
  UNAVAILABLE: 'UNAVAILABLE',
});

export const SETTINGS_AUDIT = Object.freeze({
  ANCHOR_REVIEWED: 'anchor_reviewed',
  EXPORTED: 'settings_exported',
  DISCONNECT_REQUESTED: 'disconnect_requested',
});

export const SETTINGS_CAPABILITIES = Object.freeze([
  'connection.read',
  'shared.read',
  'memory.list',
  'memory.search',
  'memory.get',
  'memory.pause',
  'memory.resume',
  'memory.delete',
  'memory.retract',
  'memory.why',
  'doNotMention.list',
  'doNotMention.add',
  'doNotMention.revoke',
  'globalPause.read',
  'globalPause.pause',
  'globalPause.resume',
  'anchorReview.list',
  'anchorReview.review',
  'sensitiveCards.list',
  'sensitiveCards.resolve',
  'safetyNotices.list',
  'safetyNotices.acknowledge',
  'safetyNotices.revoke',
  'audit.list',
  'export',
  'disconnect',
]);

export const SETTINGS_NAVIGATION = Object.freeze([
  Object.freeze({ id: 'connection', label: '连接状态' }),
  Object.freeze({ id: 'data', label: '数据路径' }),
  Object.freeze({ id: 'shared', label: '共享限制' }),
  Object.freeze({ id: 'memory', label: '记忆清单／暂停／删除撤回／why' }),
  Object.freeze({ id: 'doNotMention', label: 'DoNotMention' }),
  Object.freeze({ id: 'anchorReview', label: 'anchor 复核队列' }),
  Object.freeze({ id: 'sensitiveCards', label: '敏感卡待确认' }),
  Object.freeze({ id: 'safetyNotices', label: '安全告知（safety anchor）' }),
  Object.freeze({ id: 'audit', label: '审计记录' }),
  Object.freeze({ id: 'export', label: '导出' }),
  Object.freeze({ id: 'disconnect', label: '断开' }),
]);

export const SETTINGS_LIMITATIONS = Object.freeze([
  '仅 owner:desk；其他频道、未绑定、已释放、停用/暂停的会话都 NOT_OWNER 且不返回视图数据。',
  '仅 owner:desk；shared 状态不可读时 sharedKnown=false；本视图不宣称已判 shared，sharedAccessEnabled 恒为 false。',
  '连接启用/断开最终由 fish 设置页主人确认；settings 只提交 requestConnection 的 pending 请求。',
  '本服务没有 touch / curious / confidence 写入口；不能经设置面伪造这些字段。',
  '导出走 M2-03 owner 导出：默认脱敏，任何模式都不含 DoNotMention 命中与 forgotten/tombstoned 记录；tombstone/audit 保留在库内，不在导出中。',
]);

const OWNER_DESK = 'owner:desk';
const SETTINGS_ERROR_CODES = new Set(['NOT_OWNER', 'INVALID', 'STALE', 'UNAVAILABLE']);
const MAX_LIMIT = 1000;
const DEFAULT_AUDIT_LIMIT = 50;
const DEFAULT_VIEW_RECORD_LIMIT = 50;
const DEFAULT_VIEW_AUDIT_LIMIT = 20;
const DEFAULT_VIEW_ANCHOR_LIMIT = 200;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function isThenable(value) {
  return (
    value !== null
    && (typeof value === 'object' || typeof value === 'function')
    && typeof value.then === 'function'
  );
}

function fail(code, detail) {
  return detail === undefined ? { ok: false, code } : { ok: false, code, detail };
}

function errorCode(error) {
  const raw = typeof error?.code === 'string' ? error.code : null;
  if (raw === 'OPKEY_CONFLICT') return SETTINGS_CODES.STALE;
  if (raw !== null && SETTINGS_ERROR_CODES.has(raw)) return raw;
  return SETTINGS_CODES.UNAVAILABLE;
}

function errorDetail(error) {
  return error?.message ?? String(error);
}

function payloadOf(request) {
  const { opKey: _opKey, ...payload } = request;
  return payload;
}

function sha256(value) {
  return createHash('sha256').update(stableStringify(value)).digest('hex');
}

function normalizeLimit(value, fallback, max = MAX_LIMIT) {
  if (value === undefined || value === null) return fallback;
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  const integer = Math.trunc(number);
  if (integer < 0) return fallback;
  return Math.min(integer, max);
}

function parseTime(value) {
  if (value === null || value === undefined || value === '') return null;
  try {
    return toEpochMs(value);
  } catch {
    return null;
  }
}

function normalizeStringFilter(value, name) {
  if (value === undefined) return null;
  if (typeof value === 'string') return [value];
  if (Array.isArray(value) && value.every((item) => typeof item === 'string')) return [...value];
  throw new MemoryRuleError('INVALID', `${name} must be a string or an array of strings`);
}

function matchFilter(values, actual) {
  if (values === null) return true;
  return values.includes(actual);
}

/**
 * @param {{
 *   store: object,
 *   control: object,
 *   cleanup?: object | null,
 *   gate?: object | null,
 *   descriptor?: object | null,
 *   authorize?: Function,
 *   isEnabled?: Function,
 *   now?: unknown,
 *   newId?: Function,
 *   policyVersion?: string,
 *   providerId?: string | null,
 *   dataPath?: string | null,
 *   dataPathSource?: string | null,
 * }} options
 */
export function createSettingsService(options = {}) {
  const opts = options ?? {};
  const store = opts.store;
  const control = opts.control;
  const cleanup = opts.cleanup ?? null;
  const gate = opts.gate ?? null;
  const descriptor = opts.descriptor ?? null;

  const requiredStore = [
    'findRecords', 'getRecord', 'updateRecord', 'insertAudit', 'findAudits',
    'getTombstone', 'executeOperation',
  ];
  if (store === null || typeof store !== 'object'
    || requiredStore.some((name) => typeof store[name] !== 'function')) {
    throw new MemoryRuleError(
      'INVALID',
      `createSettingsService: store port with ${requiredStore.join('/')} is required`,
    );
  }
  const requiredControl = [
    'list', 'listDoNotMentions', 'pauseRecord', 'resumeRecord', 'deleteRecord',
    'retractRecord', 'whyRemembered', 'addDoNotMention', 'revokeDoNotMention',
    'pauseGlobal', 'resumeGlobal', 'globalState',
  ];
  if (control === null || typeof control !== 'object'
    || requiredControl.some((name) => typeof control[name] !== 'function')) {
    throw new MemoryRuleError(
      'INVALID',
      `createSettingsService: control port with ${requiredControl.join('/')} is required`,
    );
  }
  if (cleanup !== null && (typeof cleanup !== 'object' || typeof cleanup.exportData !== 'function')) {
    throw new MemoryRuleError('INVALID', 'createSettingsService: cleanup must expose exportData');
  }
  if (opts.authorize !== undefined && typeof opts.authorize !== 'function') {
    throw new MemoryRuleError('INVALID', 'createSettingsService: authorize must be a function');
  }
  if (opts.isEnabled !== undefined && typeof opts.isEnabled !== 'function') {
    throw new MemoryRuleError('INVALID', 'createSettingsService: isEnabled must be a function');
  }
  if (opts.newId !== undefined && typeof opts.newId !== 'function') {
    throw new MemoryRuleError('INVALID', 'createSettingsService: newId must be a function');
  }
  if (opts.policyVersion !== undefined && !isNonEmptyString(opts.policyVersion)) {
    throw new MemoryRuleError('INVALID', 'createSettingsService: policyVersion must be a non-empty string');
  }

  const nowOption = opts.now;
  const policyVersion = opts.policyVersion ?? POLICY_VERSION;
  const idFactory = opts.newId ?? ((prefix) => `${prefix}_${randomUUID()}`);
  const providerId = typeof opts.providerId === 'string' && opts.providerId.length > 0
    ? opts.providerId
    : null;
  const dataPath = typeof opts.dataPath === 'string' && opts.dataPath.length > 0
    ? opts.dataPath
    : null;
  const dataPathSource = typeof opts.dataPathSource === 'string' && opts.dataPathSource.length > 0
    ? opts.dataPathSource
    : (dataPath === null ? 'unavailable' : 'provider');
  const ownerId = descriptor && typeof descriptor.ownerId === 'string' && descriptor.ownerId.length > 0
    ? descriptor.ownerId
    : null;

  function currentEpochMs() {
    try {
      const raw = typeof nowOption === 'function' ? nowOption() : (nowOption ?? new Date());
      return toEpochMs(raw);
    } catch {
      return null;
    }
  }

  function currentIso() {
    const ms = currentEpochMs();
    if (ms === null) throw new MemoryRuleError('INVALID', 'now is not a valid time');
    return new Date(ms).toISOString();
  }

  function nextId(prefix) {
    const id = idFactory(prefix);
    if (!isNonEmptyString(id)) {
      throw new MemoryRuleError('INVALID', `newId(${JSON.stringify(prefix)}) returned an empty id`);
    }
    return id;
  }

  // -----------------------------------------------------------------------
  // Owner gate: same shape as control-service / recall-service. The provider
  // passes gate.authorize so every settings call re-verifies binding, enabled,
  // paused, session ledger and shared policy. Rejections never touch the store.
  // -----------------------------------------------------------------------
  function isAuthorized(request) {
    try {
      if (typeof opts.isEnabled === 'function' && !opts.isEnabled()) return false;
      if (typeof opts.authorize === 'function') {
        const verdict = opts.authorize(request);
        if (isThenable(verdict)) return false;
        if (verdict === true) return true;
        return Boolean(verdict && typeof verdict === 'object' && verdict.allowed === true);
      }
      const sessionId = request?.sessionId;
      if (typeof sessionId !== 'string' || sessionId.trim().length === 0) return false;
      const context = isPlainObject(request?.context) ? request.context : {};
      const channelId = context.channelId ?? request?.channelId;
      return channelId === OWNER_DESK;
    } catch {
      return false;
    }
  }

  function denied() {
    return fail(SETTINGS_CODES.NOT_OWNER, 'settings view is owner:desk only');
  }

  // -----------------------------------------------------------------------
  // Connection / data path / shared limitation views
  // -----------------------------------------------------------------------
  function connectionView(request) {
    let enabled = null;
    let paused = null;
    if (descriptor) {
      try {
        enabled = typeof descriptor.isEnabled === 'function' ? Boolean(descriptor.isEnabled()) : null;
      } catch {
        enabled = false;
      }
      try {
        paused = typeof descriptor.isPaused === 'function' ? Boolean(descriptor.isPaused()) : null;
      } catch {
        paused = true;
      }
    }
    let disposed = false;
    try {
      if (gate && typeof gate.isDisposed === 'function') disposed = gate.isDisposed() === true;
    } catch {
      disposed = true;
    }
    const repositoryOpen = typeof store.isOpen === 'boolean' ? store.isOpen : null;
    const globallyPaused = isGlobalAutoPaused(store);
    let binding = null;
    try {
      if (gate && typeof gate.getBinding === 'function') {
        const row = gate.getBinding(request?.sessionId);
        if (row && typeof row === 'object') {
          binding = {
            sessionId: typeof row.sessionId === 'string' ? row.sessionId : null,
            channelId: typeof row.channelId === 'string' ? row.channelId : null,
            hasProjection: row.hasProjection === true,
          };
        }
      }
    } catch {
      binding = null;
    }
    const connected = enabled === true
      && paused === false
      && disposed === false
      && repositoryOpen !== false;
    const disconnectSupported = Boolean(
      descriptor && typeof descriptor.requestConnection === 'function',
    );
    return {
      connected,
      enabled,
      paused,
      globallyPaused,
      automaticEnabled: connected && !globallyPaused,
      disposed,
      repositoryOpen,
      ownerId,
      channel: OWNER_DESK,
      sessionId: typeof request?.sessionId === 'string' ? request.sessionId : null,
      bound: binding !== null,
      binding,
      disconnectSupported,
    };
  }

  function dataView() {
    let schemaVersion = null;
    let metaPolicyVersion = null;
    try {
      schemaVersion = typeof store.getMeta === 'function' ? store.getMeta('schema_version') : null;
      metaPolicyVersion = typeof store.getMeta === 'function' ? store.getMeta('policy_version') : null;
    } catch {
      schemaVersion = null;
      metaPolicyVersion = null;
    }
    return {
      storage: 'sqlite',
      path: dataPath,
      pathKnown: dataPath !== null,
      pathSource: dataPathSource,
      providerId,
      policyVersion,
      schemaVersion,
      metaPolicyVersion,
      exportFormat: EXPORT_FORMAT,
    };
  }

  function sharedView(request) {
    let policy = null;
    try {
      policy = gate && gate.sharedPolicy ? gate.sharedPolicy : (opts.sharedPolicy ?? null);
    } catch {
      policy = null;
    }
    let debug = null;
    if (policy && typeof policy.__debug === 'function') {
      try {
        debug = policy.__debug();
      } catch {
        debug = null;
      }
    }
    let lastCheck = null;
    try {
      if (gate && typeof gate.getSharedEvidence === 'function') {
        const row = gate.getSharedEvidence(request?.sessionId);
        if (row && typeof row === 'object') {
          lastCheck = {
            allowed: row.allowed === true,
            reason: typeof row.reason === 'string' ? row.reason : null,
            phase: typeof row.phase === 'string' ? row.phase : null,
          };
        }
      }
    } catch {
      lastCheck = null;
    }
    const sharedKnown = debug !== null
      ? debug.sharedKnown === true
      : (policy ? policy.sharedKnown === true : false);
    return {
      mode: debug?.mode ?? (policy && typeof policy.mode === 'string' ? policy.mode : null),
      hasReader: Boolean(debug?.hasReader ?? policy?.hasReader),
      sharedKnown,
      sharedAccessEnabled: false,
      accessEnabled: false,
      ownerDeskOnly: true,
      limitation: SETTINGS_LIMITATIONS[1],
      lastCheck,
    };
  }

  // -----------------------------------------------------------------------
  // Anchor review queue (read) — reviewAt due only, never mutates anything.
  // -----------------------------------------------------------------------
  function anchorItem(record, nowMs) {
    const reviewAt = typeof record.reviewAt === 'string' ? record.reviewAt : null;
    const atMs = parseTime(record.reviewAt);
    const reviewAtValid = atMs !== null;
    const due = !reviewAtValid || atMs <= nowMs;
    return {
      recordId: record.id,
      gist: record.gist,
      herWords: record.herWords ?? null,
      anchorKind: record.anchorKind ?? null,
      anchorSourceRef: record.anchorSourceRef ?? null,
      ownerConfirmed: record.ownerConfirmed === true,
      reviewAt,
      reviewAtValid,
      due,
      overdueMs: due && reviewAtValid ? Math.max(0, nowMs - atMs) : 0,
      state: record.state,
      paused: record.paused === true,
      pinned: record.pinned === true,
      sensitivity: record.sensitivity,
      confidence: record.confidence,
      curiosityState: record.curiosityState,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
    };
  }

  function anchorItems(nowMs) {
    const rows = store.findRecords({ entry: 'anchor' });
    const items = [];
    for (const record of Array.isArray(rows) ? rows : []) {
      if (!record || typeof record !== 'object' || !isNonEmptyString(record.id)) continue;
      if (record.entry !== 'anchor') continue;
      if (record.state === 'forgotten' || record.state === 'retracted' || record.state === 'superseded') {
        continue;
      }
      let tombstone = null;
      try {
        tombstone = store.getTombstone(record.id);
      } catch {
        tombstone = { synthetic: true };
      }
      if (tombstone) continue;
      items.push(anchorItem(record, nowMs));
    }
    items.sort((left, right) => {
      if (left.reviewAtValid !== right.reviewAtValid) return left.reviewAtValid ? 1 : -1;
      if (left.reviewAtValid) {
        const leftMs = parseTime(left.reviewAt);
        const rightMs = parseTime(right.reviewAt);
        if (leftMs !== rightMs) return leftMs - rightMs;
      }
      return left.recordId < right.recordId ? -1 : left.recordId > right.recordId ? 1 : 0;
    });
    return items;
  }

  function anchorQueue(request, nowMs) {
    const req = isPlainObject(request) ? request : {};
    const all = anchorItems(nowMs);
    const due = all.filter((item) => item.due);
    const includeUpcoming = req.includeUpcoming === true || req.dueOnly === false;
    const selected = includeUpcoming ? all : due;
    const limit = normalizeLimit(req.limit, undefined, 500);
    const sliced = limit === undefined ? selected : selected.slice(0, limit);
    return {
      ok: true,
      now: new Date(nowMs).toISOString(),
      items: sliced,
      total: selected.length,
      count: sliced.length,
      dueCount: due.length,
      upcomingCount: all.length - due.length,
      includeUpcoming,
    };
  }

  function anchorReviewQueue(request) {
    const req = isPlainObject(request) ? request : {};
    if (!isAuthorized(req)) return { ...denied(), items: [], total: 0, count: 0, dueCount: 0, upcomingCount: 0 };
    try {
      const nowMs = currentEpochMs();
      if (nowMs === null) {
        return { ...fail(SETTINGS_CODES.UNAVAILABLE, 'now is unavailable'), items: [], total: 0, count: 0, dueCount: 0, upcomingCount: 0 };
      }
      return anchorQueue(req, nowMs);
    } catch (error) {
      return { ...fail(errorCode(error), errorDetail(error)), items: [], total: 0, count: 0, dueCount: 0, upcomingCount: 0 };
    }
  }

  // -----------------------------------------------------------------------
  // Audit view (owner only; filters / pagination / summary)
  // -----------------------------------------------------------------------
  function auditRows(request) {
    const req = isPlainObject(request) ? request : {};
    let rows = store.findAudits({});
    rows = Array.isArray(rows) ? rows : [];

    const action = normalizeStringFilter(req.actions ?? req.action, 'action');
    const actor = normalizeStringFilter(req.actors ?? req.actor, 'actor');
    const objectType = normalizeStringFilter(req.objectTypes ?? req.objectType, 'objectType');
    const objectId = normalizeStringFilter(req.objectIds ?? req.objectId, 'objectId');
    const policy = normalizeStringFilter(req.policyVersions ?? req.policyVersion, 'policyVersion');

    let sinceMs = null;
    let untilMs = null;
    if (req.since !== undefined && req.since !== null) {
      sinceMs = toEpochMs(req.since, 'since');
    }
    if (req.until !== undefined && req.until !== null) {
      untilMs = toEpochMs(req.until, 'until');
    }
    if (sinceMs !== null && untilMs !== null && sinceMs > untilMs) {
      throw new MemoryRuleError('INVALID', 'since must not be later than until');
    }
    let query = null;
    if (req.query !== undefined) {
      if (typeof req.query !== 'string') throw new MemoryRuleError('INVALID', 'query must be a string');
      const needle = req.query.normalize('NFKC').toLowerCase().trim();
      if (needle.length > 0) query = needle;
    }

    const decorated = [];
    for (let index = 0; index < rows.length; index += 1) {
      const row = rows[index];
      if (!row || typeof row !== 'object') continue;
      if (!matchFilter(action, row.action)) continue;
      if (!matchFilter(actor, row.actor)) continue;
      if (!matchFilter(objectType, row.objectType)) continue;
      if (!matchFilter(objectId, row.objectId)) continue;
      if (!matchFilter(policy, row.policyVersion)) continue;
      const atMs = parseTime(row.at);
      if (sinceMs !== null && (atMs === null || atMs < sinceMs)) continue;
      if (untilMs !== null && (atMs === null || atMs > untilMs)) continue;
      if (query !== null) {
        const haystack = `${row.action ?? ''} ${row.actor ?? ''} ${row.objectType ?? ''} ${row.objectId ?? ''} ${row.note ?? ''} ${row.policyVersion ?? ''}`
          .normalize('NFKC')
          .toLowerCase();
        if (!haystack.includes(query)) continue;
      }
      decorated.push({ row, index });
    }

    const descending = !(req.descending === false || req.order === 'asc');
    decorated.sort((left, right) => {
      const leftMs = parseTime(left.row.at);
      const rightMs = parseTime(right.row.at);
      const leftKey = leftMs === null ? '' : String(leftMs);
      const rightKey = rightMs === null ? '' : String(rightMs);
      const byTime = leftKey === rightKey ? 0 : (leftKey < rightKey ? -1 : 1);
      if (byTime !== 0) return descending ? -byTime : byTime;
      return left.index - right.index;
    });

    const byAction = {};
    const byObjectType = {};
    for (const { row } of decorated) {
      byAction[row.action] = (byAction[row.action] ?? 0) + 1;
      byObjectType[row.objectType] = (byObjectType[row.objectType] ?? 0) + 1;
    }
    const total = decorated.length;
    const limit = normalizeLimit(req.limit, DEFAULT_AUDIT_LIMIT, MAX_LIMIT);
    const offset = normalizeLimit(req.offset, 0, 1_000_000);
    const page = decorated.slice(offset, offset + limit).map(({ row }) => row);
    return {
      ok: true,
      audits: page,
      total,
      count: page.length,
      limit,
      offset,
      descending,
      summary: {
        total,
        byAction,
        byObjectType,
        oldestAt: total === 0 ? null : (descending
          ? decorated[total - 1].row.at
          : decorated[0].row.at),
        newestAt: total === 0 ? null : (descending
          ? decorated[0].row.at
          : decorated[total - 1].row.at),
      },
    };
  }

  function auditView(request) {
    const req = isPlainObject(request) ? request : {};
    if (!isAuthorized(req)) return { ...denied(), audits: [], total: 0, count: 0 };
    try {
      return auditRows(req);
    } catch (error) {
      return { ...fail(errorCode(error), errorDetail(error)), audits: [], total: 0, count: 0 };
    }
  }

  // -----------------------------------------------------------------------
  // Export (delegates to M2-03 cleanup.exportData; adds owner-export audit)
  // -----------------------------------------------------------------------
  /**
   * Build the request that cleanup.exportData sees. Two caller fields must
   * never influence governance decisions:
   *  - top-level channelId is not an authority; the gate-validated context (or
   *    the bound ledger channel) wins, exactly like handle.cleanupRequestOf;
   *  - caller `now` is ignored; the provider clock is frozen once for the
   *    export so DoNotMention expiry / exportedAt cannot be moved by a caller.
   */
  function exportRequestOf(request, at) {
    const req = { ...request };
    delete req.channelId;
    let channelId = null;
    if (isPlainObject(req.context) && typeof req.context.channelId === 'string') {
      channelId = req.context.channelId;
    }
    if (channelId === null && gate && typeof gate.getBinding === 'function') {
      try {
        const binding = gate.getBinding(req.sessionId);
        if (binding && typeof binding.channelId === 'string') channelId = binding.channelId;
      } catch {
        channelId = null;
      }
    }
    req.channelId = channelId ?? OWNER_DESK;
    req.now = at;
    return req;
  }

  function exportData(request) {
    const req = isPlainObject(request) ? request : {};
    if (!isAuthorized(req)) return { ...denied(), records: [], count: 0 };
    try {
      if (cleanup === null) {
        return { ...fail(SETTINGS_CODES.UNAVAILABLE, 'export is not configured'), records: [], count: 0 };
      }
      const at = currentIso();
      const result = cleanup.exportData(exportRequestOf(req, at));
      if (isThenable(result)) {
        return { ...fail(SETTINGS_CODES.UNAVAILABLE, 'export service must be synchronous'), records: [], count: 0 };
      }
      if (!isPlainObject(result) || result.ok !== true) return result;
      const records = Array.isArray(result.records) ? result.records : [];
      const counts = isPlainObject(result.counts) ? result.counts : {};
      const auditId = nextId('audit');
      const after = {
        format: result.format ?? EXPORT_FORMAT,
        exportedAt: result.exportedAt ?? at,
        redacted: result.redacted === true,
        count: records.length,
        counts,
      };
      store.insertAudit({
        id: auditId,
        at,
        actor: 'owner',
        action: SETTINGS_AUDIT.EXPORTED,
        objectType: 'export',
        objectId: null,
        beforeHash: null,
        afterHash: sha256(after),
        policyVersion,
        note: `records=${records.length};redacted=${result.redacted === true};omittedForgotten=${Number(counts.omittedForgotten) || 0};omittedDoNotMention=${Number(counts.omittedDoNotMention) || 0}`,
      });
      return { ...result, count: records.length, auditId };
    } catch (error) {
      return { ...fail(errorCode(error), errorDetail(error)), records: [], count: 0 };
    }
  }

  function exportJson(request) {
    const req = isPlainObject(request) ? request : {};
    const result = exportData(req);
    if (result.ok !== true) return result;
    const payload = {
      format: result.format ?? EXPORT_FORMAT,
      exportedAt: result.exportedAt ?? null,
      redacted: result.redacted === true,
      policyVersion: result.policyVersion ?? policyVersion,
      counts: result.counts ?? null,
      records: Array.isArray(result.records) ? result.records : [],
    };
    return { ...result, json: JSON.stringify(payload) };
  }

  // -----------------------------------------------------------------------
  // Anchor review action
  // -----------------------------------------------------------------------
  function runSettingsOperation(request, method, fn) {
    if (!isNonEmptyString(request.opKey)) {
      return fail(SETTINGS_CODES.INVALID, 'opKey must be a non-empty string');
    }
    try {
      const outcome = store.executeOperation(
        { opKey: request.opKey, method, payload: payloadOf(request) },
        fn,
      );
      if (isThenable(outcome)) {
        throw new MemoryRuleError('INVALID', 'store.executeOperation must be synchronous');
      }
      if (!isPlainObject(outcome) || !Object.hasOwn(outcome, 'result')) {
        throw new MemoryRuleError(
          'UNAVAILABLE',
          'store.executeOperation must return {replayed, result}',
        );
      }
      if (!isPlainObject(outcome.result)) {
        throw new MemoryRuleError('UNAVAILABLE', 'store.executeOperation returned a non-object result');
      }
      return { ...outcome.result, replayed: outcome.replayed === true };
    } catch (error) {
      return fail(errorCode(error), errorDetail(error));
    }
  }

  function hydrateRecord(result) {
    if (result?.ok !== true || !isNonEmptyString(result.recordId) || result.record) return result;
    const record = store.getRecord(result.recordId);
    return record ? { ...result, record } : result;
  }

  function renewAnchorInner(tx, request) {
    const recordId = isNonEmptyString(request.recordId)
      ? request.recordId
      : (isNonEmptyString(request.id) ? request.id : null);
    if (recordId === null) return fail(SETTINGS_CODES.INVALID, 'recordId must be a non-empty string');
    const record = tx.getRecord(recordId);
    if (!record) return fail(SETTINGS_CODES.INVALID, 'record not found');
    if (record.entry !== 'anchor') return fail(SETTINGS_CODES.INVALID, 'record is not an anchor');
    if (record.state === 'forgotten' || tx.getTombstone(recordId)) {
      return fail(SETTINGS_CODES.INVALID, 'record was forgotten');
    }
    if (record.state === 'retracted' || record.state === 'superseded') {
      return fail(SETTINGS_CODES.INVALID, `record state ${record.state} cannot be renewed`);
    }
    let reviewAt;
    try {
      reviewAt = toIsoTime(request.reviewAt, 'reviewAt');
    } catch (error) {
      return fail(SETTINGS_CODES.INVALID, errorDetail(error));
    }
    const at = currentIso();
    if (toEpochMs(reviewAt) <= toEpochMs(at)) {
      return fail(SETTINGS_CODES.INVALID, 'reviewAt must be strictly after now');
    }
    if (record.reviewAt === reviewAt) {
      return { ok: true, recordId, decision: 'renew', changed: false, reviewAt, at };
    }
    const updated = tx.updateRecord(recordId, { reviewAt, updatedAt: at });
    tx.insertAudit({
      id: nextId('audit'),
      at,
      actor: 'owner',
      action: SETTINGS_AUDIT.ANCHOR_REVIEWED,
      objectType: 'am_record',
      objectId: recordId,
      beforeHash: sha256(record),
      afterHash: sha256(updated),
      policyVersion,
      note: `decision=renew;anchorKind=${record.anchorKind ?? 'null'}`,
    });
    return { ok: true, recordId, decision: 'renew', changed: true, reviewAt, at };
  }

  /**
   * Every review decision (renew / retract / delete) must first pass the same
   * anchor-only + state guard: a plain curiosity record must never be
   * retracted/deleted by pretending it is an anchor review.
   */
  function reviewableAnchor(request) {
    const recordId = isNonEmptyString(request.recordId)
      ? request.recordId
      : (isNonEmptyString(request.id) ? request.id : null);
    if (recordId === null) {
      return { error: fail(SETTINGS_CODES.INVALID, 'recordId must be a non-empty string') };
    }
    const record = store.getRecord(recordId);
    if (!record) return { error: fail(SETTINGS_CODES.INVALID, 'record not found') };
    if (record.entry !== 'anchor') {
      return { error: fail(SETTINGS_CODES.INVALID, 'record is not an anchor') };
    }
    if (record.state === 'forgotten' || store.getTombstone(recordId)) {
      return { error: fail(SETTINGS_CODES.INVALID, 'record was forgotten') };
    }
    if (record.state === 'retracted' || record.state === 'superseded') {
      return { error: fail(SETTINGS_CODES.INVALID, `record state ${record.state} cannot be reviewed`) };
    }
    return { recordId, record };
  }

  function reviewAnchor(request) {
    const req = isPlainObject(request) ? request : {};
    if (!isAuthorized(req)) return denied();
    try {
      const target = reviewableAnchor(req);
      if (target.error) return target.error;
      const rawDecision = req.decision ?? req.reviewAction ?? req.action;
      const decision = typeof rawDecision === 'string' && rawDecision.length > 0
        ? rawDecision
        : (req.reviewAt !== undefined ? 'renew' : null);
      if (decision === 'renew') {
        return hydrateRecord(runSettingsOperation(req, 'settings_review_anchor_renew', (tx) => renewAnchorInner(tx, req)));
      }
      if (decision === 'retract' || decision === 'retractRecord' || decision === 'release') {
        return { ...control.retractRecord(req), decision: 'retract' };
      }
      if (decision === 'delete' || decision === 'forget') {
        return { ...control.deleteRecord(req), decision: 'delete' };
      }
      return fail(SETTINGS_CODES.INVALID, 'decision must be renew, retract or delete');
    } catch (error) {
      return fail(errorCode(error), errorDetail(error));
    }
  }

  // -----------------------------------------------------------------------
  // Disconnect request (descriptor.requestConnection({enabled:false}), audit)
  // The host/fish settings page remains the authority that flips enabled.
  // -----------------------------------------------------------------------
  function disconnectInner(tx, request) {
    if (!descriptor || typeof descriptor.requestConnection !== 'function') {
      return fail(SETTINGS_CODES.UNAVAILABLE, 'descriptor cannot request a disconnect');
    }
    let result;
    try {
      result = descriptor.requestConnection({ enabled: false });
    } catch (error) {
      throw new MemoryRuleError('UNAVAILABLE', `requestConnection failed: ${errorDetail(error)}`);
    }
    if (isThenable(result)) {
      return fail(SETTINGS_CODES.UNAVAILABLE, 'requestConnection must be synchronous');
    }
    if (!isPlainObject(result)) {
      return fail(SETTINGS_CODES.UNAVAILABLE, 'requestConnection returned an invalid result');
    }
    if (result.ok !== true) {
      return fail(
        SETTINGS_CODES.INVALID,
        typeof result.error === 'string' ? result.error : 'disconnect was not accepted',
      );
    }
    const pending = result.pending === true;
    const requestId = typeof result.requestId === 'string' ? result.requestId : null;
    const enabledAfter = result.status && typeof result.status.enabled === 'boolean'
      ? result.status.enabled
      : null;
    const at = currentIso();
    tx.insertAudit({
      id: nextId('audit'),
      at,
      actor: 'owner',
      action: SETTINGS_AUDIT.DISCONNECT_REQUESTED,
      objectType: 'connection',
      objectId: ownerId,
      beforeHash: sha256({ enabled: true, pending: false }),
      afterHash: sha256({ pending, requestId, enabled: enabledAfter }),
      policyVersion,
      note: `enabled=false;pending=${pending}`,
    });
    return {
      ok: true,
      pending,
      requestId,
      enabled: enabledAfter,
      changed: true,
    };
  }

  function requestDisconnect(request) {
    const req = isPlainObject(request) ? request : {};
    if (!isAuthorized(req)) return denied();
    return runSettingsOperation(req, 'settings_disconnect_request', (tx) => disconnectInner(tx, req));
  }

  // -----------------------------------------------------------------------
  // Counts and view-model
  // -----------------------------------------------------------------------
  function aliveRecords() {
    const rows = store.findRecords({});
    const out = [];
    for (const record of Array.isArray(rows) ? rows : []) {
      if (!record || typeof record !== 'object' || record.state === 'forgotten') continue;
      let tombstone = null;
      try {
        tombstone = store.getTombstone(record.id);
      } catch {
        tombstone = { synthetic: true };
      }
      if (tombstone) continue;
      out.push(record);
    }
    return out;
  }

  function countValues(request, nowMs, queue) {
    const records = aliveRecords();
    let paused = 0;
    let anchors = 0;
    for (const record of records) {
      if (record.paused === true) paused += 1;
      if (record.entry === 'anchor') anchors += 1;
    }
    let dnmActive = 0;
    let dnmTotal = 0;
    try {
      const listed = control.listDoNotMentions(request);
      if (listed && listed.ok === true) {
        dnmActive = listed.doNotMentions.filter((row) => row.activeNow === true).length;
        dnmTotal = listed.total ?? listed.doNotMentions.length;
      }
    } catch {
      dnmActive = 0;
      dnmTotal = 0;
    }
    let pendingSensitiveCards = null;
    try {
      if (typeof control.listSensitiveCards === 'function') {
        const cards = control.listSensitiveCards({ ...request, pending: true, limit: 500 });
        if (cards && cards.ok === true) pendingSensitiveCards = cards.total ?? cards.cards?.length ?? 0;
      }
    } catch {
      pendingSensitiveCards = null;
    }
    let pendingSafetyNotices = null;
    try {
      if (typeof control.listSafetyNotices === 'function') {
        const notices = control.listSafetyNotices({ ...request, status: 'pending' });
        if (notices && notices.ok === true) {
          pendingSafetyNotices = notices.total ?? notices.notices?.length ?? 0;
        }
      }
    } catch {
      pendingSafetyNotices = null;
    }
    let audits = 0;
    try {
      const all = store.findAudits({});
      audits = Array.isArray(all) ? all.length : 0;
    } catch {
      audits = 0;
    }
    return {
      records: records.length,
      paused,
      anchors,
      anchorReviewDue: queue.dueCount,
      doNotMentionActive: dnmActive,
      doNotMentionTotal: dnmTotal,
      pendingSensitiveCards,
      pendingSafetyNotices,
      audits,
    };
  }

  function getOverview(request) {
    const req = isPlainObject(request) ? request : {};
    if (!isAuthorized(req)) return denied();
    try {
      const nowMs = currentEpochMs();
      if (nowMs === null) return fail(SETTINGS_CODES.UNAVAILABLE, 'now is unavailable');
      const queue = anchorQueue({ ...req, includeUpcoming: true }, nowMs);
      return {
        ok: true,
        generatedAt: new Date(nowMs).toISOString(),
        now: new Date(nowMs).toISOString(),
        connection: connectionView(req),
        data: dataView(),
        shared: sharedView(req),
        counts: countValues(req, nowMs, queue),
        capabilities: [...SETTINGS_CAPABILITIES],
        limitations: [...SETTINGS_LIMITATIONS],
      };
    } catch (error) {
      return fail(errorCode(error), errorDetail(error));
    }
  }

  function getViewModel(request) {
    const req = isPlainObject(request) ? request : {};
    if (!isAuthorized(req)) return { ...denied(), view: null };
    try {
      const nowMs = currentEpochMs();
      if (nowMs === null) return { ...fail(SETTINGS_CODES.UNAVAILABLE, 'now is unavailable'), view: null };
      const generatedAt = new Date(nowMs).toISOString();
      const queue = anchorQueue({ ...req, includeUpcoming: true }, nowMs);

      const recordLimit = normalizeLimit(req.recordLimit ?? req.limit, DEFAULT_VIEW_RECORD_LIMIT, 500);
      const recordOffset = normalizeLimit(req.offset, 0, 1_000_000);
      const memory = control.list({ ...req, limit: recordLimit, offset: recordOffset });
      if (!memory || memory.ok !== true) {
        return { ...(memory && typeof memory === 'object' ? memory : fail(SETTINGS_CODES.UNAVAILABLE, 'memory list failed')) };
      }
      const memoryQuery = typeof req.query === 'string' ? req.query.trim() : '';
      const cardLimit = normalizeLimit(req.cardLimit, 50, 200);
      const cardOffset = normalizeLimit(req.cardOffset, 0, 100_000);
      let sensitiveCardsView = {
        cards: [],
        total: 0,
        count: 0,
        limit: cardLimit,
        offset: cardOffset,
        available: false,
      };
      if (typeof control.listSensitiveCards === 'function') {
        const listedCards = control.listSensitiveCards({
          ...req,
          pending: true,
          limit: cardLimit,
          offset: cardOffset,
        });
        if (listedCards && listedCards.ok === true) {
          sensitiveCardsView = {
            cards: listedCards.cards ?? [],
            total: listedCards.total ?? 0,
            count: listedCards.count ?? (listedCards.cards?.length ?? 0),
            limit: cardLimit,
            offset: cardOffset,
            available: true,
          };
        } else if (listedCards && listedCards.code === SETTINGS_CODES.NOT_OWNER) {
          return { ...listedCards, view: null };
        } else {
          sensitiveCardsView = {
            ...sensitiveCardsView,
            available: true,
            errorCode: listedCards?.code ?? SETTINGS_CODES.UNAVAILABLE,
            detail: listedCards?.detail ?? 'sensitive card queue failed',
          };
        }
      }
      const dnm = control.listDoNotMentions(req);
      if (!dnm || dnm.ok !== true) {
        return { ...(dnm && typeof dnm === 'object' ? dnm : fail(SETTINGS_CODES.UNAVAILABLE, 'do-not-mention list failed')) };
      }
      const auditLimit = normalizeLimit(req.auditLimit, DEFAULT_VIEW_AUDIT_LIMIT, 200);
      // Audit pagination is independent of the memory list's offset. The
      // owner UI sends auditOffset explicitly; direct callers that only pass
      // `offset` keep audit at page 0 instead of silently inheriting memory
      // pagination (which made page 2 of memories hide the first audits).
      const auditOffset = normalizeLimit(req.auditOffset, 0, 1_000_000);
      // The memory search term (`req.query`) must not filter audits. Audit
      // full-text search uses its own `auditQuery`; an absent auditQuery
      // deliberately clears the inherited query for the audit view.
      const audit = auditView({ ...req, query: req.auditQuery, limit: auditLimit, offset: auditOffset });
      if (audit.ok !== true) return audit;
      const anchorLimit = normalizeLimit(req.anchorLimit, DEFAULT_VIEW_ANCHOR_LIMIT, 500);
      const safetyResult = typeof control.listSafetyNotices === 'function'
        ? control.listSafetyNotices(req)
        : null;
      if (safetyResult && safetyResult.ok !== true) return safetyResult;
      const safetyNotices = safetyResult && safetyResult.ok === true
        ? safetyResult.notices
        : [];

      const connection = connectionView(req);
      const data = dataView();
      const shared = sharedView(req);

      return {
        ok: true,
        schema: SETTINGS_VIEW_SCHEMA,
        generatedAt,
        now: generatedAt,
        connection,
        data,
        shared,
        counts: countValues(req, nowMs, queue),
        memory: {
          records: memory.records,
          total: memory.total,
          count: memory.count,
          limit: recordLimit,
          offset: recordOffset,
          query: memoryQuery,
          hasPrevious: recordOffset > 0,
          hasMore: recordOffset + (memory.count ?? 0) < (memory.total ?? 0),
        },
        sensitiveCards: sensitiveCardsView,
        anchorReview: {
          items: queue.items.slice(0, anchorLimit),
          total: queue.total,
          count: Math.min(queue.count, anchorLimit),
          dueCount: queue.dueCount,
          upcomingCount: queue.upcomingCount,
          includeUpcoming: queue.includeUpcoming,
          now: queue.now,
        },
        safetyNotices: {
          notices: safetyNotices,
          total: safetyNotices.length,
          pendingCount: safetyNotices.filter((notice) => notice.status === 'pending').length,
        },
        doNotMention: {
          doNotMentions: dnm.doNotMentions,
          total: dnm.total,
        },
        audit: {
          audits: audit.audits,
          total: audit.total,
          count: audit.count,
          summary: audit.summary,
          limit: audit.limit,
          offset: audit.offset,
          descending: audit.descending,
        },
        export: {
          available: cleanup !== null,
          format: EXPORT_FORMAT,
          defaultRedacted: true,
          note: 'owner-only; excludes DoNotMention hits and forgotten/tombstoned records; tombstone/audit stay in DB, not in this export',
        },
        disconnect: {
          supported: connection.disconnectSupported,
          requiresOwnerConfirmation: true,
          connected: connection.connected,
          note: 'requestConnection({enabled:false}) creates a pending fish owner request; setEnabled is not called here',
        },
        capabilities: [...SETTINGS_CAPABILITIES],
        limitations: [...SETTINGS_LIMITATIONS],
        navigation: SETTINGS_NAVIGATION.map((item) => ({ ...item })),
      };
    } catch (error) {
      return fail(errorCode(error), errorDetail(error));
    }
  }

  function connectionStatus(request) {
    const req = isPlainObject(request) ? request : {};
    if (!isAuthorized(req)) return denied();
    try {
      return {
        ok: true,
        connection: connectionView(req),
        data: dataView(),
        shared: sharedView(req),
        globalPaused: isGlobalAutoPaused(store),
      };
    } catch (error) {
      return fail(errorCode(error), errorDetail(error));
    }
  }

  // -----------------------------------------------------------------------
  // Delegates (owner auth checked by control-service again with the same request)
  // -----------------------------------------------------------------------
  const delegates = {
    list: (request) => control.list(request),
    search: (request) => control.search(request),
    get: (request) => control.get(request),
    getRecord: (request) => control.get(request),
    pauseRecord: (request) => control.pauseRecord(request),
    pause: (request) => control.pauseRecord(request),
    resumeRecord: (request) => control.resumeRecord(request),
    resume: (request) => control.resumeRecord(request),
    pinRecord: (request) => control.pinRecord(request),
    pin: (request) => control.pinRecord(request),
    unpinRecord: (request) => control.unpinRecord(request),
    unpin: (request) => control.unpinRecord(request),
    deleteRecord: (request) => control.deleteRecord(request),
    delete: (request) => control.deleteRecord(request),
    forget: (request) => control.deleteRecord(request),
    retractRecord: (request) => control.retractRecord(request),
    retract: (request) => control.retractRecord(request),
    whyRemembered: (request) => control.whyRemembered(request),
    why_remembered: (request) => control.whyRemembered(request),
    listDoNotMentions: (request) => control.listDoNotMentions(request),
    addDoNotMention: (request) => control.addDoNotMention(request),
    revokeDoNotMention: (request) => control.revokeDoNotMention(request),
    pauseGlobal: (request) => control.pauseGlobal(request),
    resumeGlobal: (request) => control.resumeGlobal(request),
    setGlobalPaused: (request) => control.setGlobalPaused(request),
    globalState: (request) => control.globalState(request),
  };
  if (typeof control.listSensitiveCards === 'function') {
    delegates.listSensitiveCards = (request) => control.listSensitiveCards(request);
  }
  if (typeof control.resolveSensitiveCard === 'function') {
    delegates.resolveSensitiveCard = (request) => control.resolveSensitiveCard(request);
  }
  if (typeof control.listSafetyNotices === 'function') {
    delegates.listSafetyNotices = (request) => control.listSafetyNotices(request);
    delegates.acknowledgeSafetyNotice = (request) => control.acknowledgeSafetyNotice(request);
    delegates.revokeSafetyNotice = (request) => control.revokeSafetyNotice(request);
  }

  const service = {
    ...delegates,
    getViewModel,
    viewModel: getViewModel,
    getSettingsView: getViewModel,
    settingsView: getViewModel,
    getOverview,
    overview: getOverview,
    connectionStatus,
    getConnection: connectionStatus,
    anchorReviewQueue,
    anchorReview: anchorReviewQueue,
    listAnchorReview: anchorReviewQueue,
    reviewAnchor,
    review_anchor: reviewAnchor,
    listAudit: auditView,
    auditView,
    queryAudit: auditView,
    exportData,
    exportRecords: exportData,
    export: exportData,
    exportJson,
    requestDisconnect,
    disconnect: requestDisconnect,
    isGloballyPaused: () => isGlobalAutoPaused(store),
  };

  return service;
}
