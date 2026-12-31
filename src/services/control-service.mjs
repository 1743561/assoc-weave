/**
 * M1-06 — minimal owner control plane (owner:desk only).
 *
 * 依据 design v1.1 / architecture v1.1 / 任务表 M1-06:
 *   - 记忆清单 / 搜索：gist、herWords、来源（question / evidence / anchor）、
 *     confidence、curiosityState、最近 touch、sensitivity、paused 等。
 *   - 单条暂停 / 恢复：只改 aw_record.paused，不是删除；不改 lastTouchedAt /
 *     touchCount / curiosityState，不写 aw_touch。
 *   - 删除（forget）/ 撤回（retract）：删除写 aw_tombstone 并置 state=forgotten；
 *     撤回只置 state=retracted。取消 recall / read 可见性。正文抹除 / FTS /
 *     向量 / 回执清理是 M2-03，不在本最小控制面里。
 *   - why remembered：从 record 追 fromQuestionId → question → appraisal →
 *     aw_record_evidence → evidence → aw_touch，并列出相关 aw_audit。
 *   - DoNotMention：add / list / revoke（scope、target、source、expiresAt）。
 *     recall / read 已按 active + scope + expiry 硬过滤；撤销或到期恢复可见。
 *   - 全局暂停：aw_meta 的 'control.global_paused'（'1'/'0'，只用现有
 *     getMeta/setMeta，不动 schema）。自动 read / write 在 control-flags 中
 *     读这个 flag 并 fail closed；控制面本身不读它，所以暂停期间仍可列出、
 *     恢复、删除。
 *   - 每个控制变更写一条 aw_audit（actor='owner'，before/after 只存 sha256，
 *     note 只含枚举，不含 herWords / gist / quote / term 原文）。
 *
 * ---------------------------------------------------------------------------
 * 接口
 * ---------------------------------------------------------------------------
 *   const control = createControlService({
 *     store,                 // Repository（同步）：findRecords/getRecord/updateRecord/
 *                            //   insertAudit/executeOperation/findDoNotMentions/
 *                            //   insertDoNotMention/updateDoNotMention/getTombstone/
 *                            //   insertTombstone/getMeta/setMeta
 *                            //   + whyRemembered 用的 getQuestion/getInterest/
 *                            //   findAppraisals/listEvidenceForRecord/findTouches/findAudits
 *     now,                   // 可选 () => Time | Time
 *     newId,                 // 可选 (prefix) => string
 *     policyVersion,         // 默认 core POLICY_VERSION
 *     authorize,             // 可选 (request) => boolean | {allowed:true|false, reason?}
 *                            //   缺省：sessionId 非空 且 context.channelId ?? channelId === 'owner:desk'
 *     isEnabled,             // 可选；返回 false 时全部拒绝（配 authorize 时通常由 gate 管）
 *   });
 *
 * 权限：所有方法先过上面的 owner 鉴权（provider 里传 Session Gate 的
 * gate.authorize）。拒绝返回 {ok:false, code:'NOT_OWNER'}，不读不写 store。
 * 写方法都必须带 opKey（与 design §6 一致），走 store.executeOperation 的
 * 同事务 opKey 占位 / 回放 / STALE；回执只存 id / flag（无正文）。
 *
 * 方法（camelCase 为主，附 design 的 snake_case 别名）：
 *   list(req) / search(req)        req: {sessionId, context?, channelId?, query?, state?,
 *                                        states?, entry?, paused?, sensitivity?, domain?,
 *                                        kind?, limit?, offset?}
 *                                  → {ok, records:[summary], total, count, globalPaused}
 *   get(req)                        req: {sessionId, context?, id} → {ok, record:summary}
 *   pauseRecord(req) / pause(req)   {sessionId, context?, opKey, recordId, reason?}
 *   resumeRecord(req) / resume(req)
 *   deleteRecord(req) / delete(req) / forget(req)   → tombstone + state=forgotten
 *   retractRecord(req) / retract(req)               → state=retracted（保留来源链）
 *   whyRemembered(req) / why_remembered(req)  {sessionId, context?, recordId}
 *                                  → {ok, record, question, interest, appraisal, appraisals,
 *                                      evidence, touches, audits, anchor, chain, why}
 *   listDoNotMentions(req)         req 可带 state / scope
 *   addDoNotMention(req)           {opKey, scope, target:{kind:'record'|'term', ref},
 *                                    source?:'owner'|'her'|'safety', expiresAt?}
 *   revokeDoNotMention(req)        {opKey, id, reason?}
 *   pauseGlobal(req) / pauseAll(req) / globalPause(req)   {opKey, reason?}
 *   resumeGlobal(req) / resumeAll(req) / globalResume(req) {opKey}
 *   setGlobalPaused(req)           {opKey, paused:boolean}
 *   globalState(req)               → {ok, paused}
 *   isGloballyPaused()             → boolean（无鉴权，给内部装配 / debug 读）
 *   listAudit(req) / auditLog(req) 可带 objectId / objectType / action / actor / limit
 *   listSensitiveCards(req)        req 可带 status / entry / pending? → {ok, cards, total, count}
 *   getSensitiveCard(req)          {sessionId, context?, cardId|id} → {ok, card}
 *   resolveSensitiveCard(req)      {sessionId, context?, cardId, action, by?, opKey?}
 *                                  action ∈ accept / doNotMention / doNotRemember / delete
 *                                  → 委托 sensitive-card 服务；审计由它写
 *
 * 审计动作名见 CONTROL_AUDIT。删除写 aw_tombstone(action='forget')，撤回不写。
 * M1-06 故意不做：完整设置页 / UI、正文物理抹除 / FTS / 向量清理（M2-03）、
 * 单条 pause 的 session 级新增语义（设计只有 record.paused 与全局暂停）。
 *
 * M1-07 控制面：listSensitiveCards / getSensitiveCard / resolveSensitiveCard
 * 先在这里做 owner 鉴权，再委托给共享的 sensitive-card 服务
 * （opts.sensitiveCards，或 opts.writeService.sensitiveCards；都没有时懒建一个
 * 同 store 的 writeService 用它自动创建的 card 服务）。卡片状态在 aw_meta
 * （sensitive_card.v1:<id>）。四按钮的审计由 sensitive-card 服务写
 * （objectType=aw_sensitive_card；note 只有枚举 / id，无原文）。
 */

import { createHash, randomUUID } from 'node:crypto';
import { POLICY_VERSION } from '../core/constants.mjs';
import { MemoryRuleError } from '../core/errors.mjs';
import { stableStringify } from '../core/idempotency.mjs';
import { toEpochMs, toIsoTime } from '../core/time.mjs';
import {
  GLOBAL_PAUSED_VALUE,
  GLOBAL_PAUSE_META_KEY,
  GLOBAL_RUNNING_VALUE,
  isGlobalAutoPaused,
} from './control-flags.mjs';
import {
  DELETION_RESIDUAL_STATE_VERSION,
  deletionResidualStateKey,
  measureDeletionResidual,
  readDeletionResidualState,
  removeRecordFromFts,
} from './cleanup-service.mjs';
import { createWriteService } from './write-service.mjs';
import { scrubEventLedgerTextForRecord } from './event-ledger.mjs';
import { emitTelemetry } from '../telemetry/collector.mjs';
import {
  anchorSafetyNoticeKey,
  anchorSafetyNoticeStatus,
  anchorSafetyNoticeView,
  isSafetyAnchorRecord,
  readAnchorSafetyNotice,
} from './anchor-safety-notice.mjs';

export const CONTROL_CODES = Object.freeze({
  NOT_OWNER: 'NOT_OWNER',
  INVALID: 'INVALID',
  STALE: 'STALE',
  UNAVAILABLE: 'UNAVAILABLE',
});

/** Audit action names written by the control plane (never contain body text). */
export const CONTROL_AUDIT = Object.freeze({
  RECORD_PAUSED: 'record_paused',
  RECORD_RESUMED: 'record_resumed',
  RECORD_PINNED: 'record_pinned',
  RECORD_UNPINNED: 'record_unpinned',
  RECORD_FORGOTTEN: 'record_forgotten',
  RECORD_RETRACTED: 'record_retracted',
  ANCHOR_SAFETY_ACKNOWLEDGED: 'anchor_safety_acknowledged',
  ANCHOR_SAFETY_REVOKED: 'anchor_safety_revoked',
  DO_NOT_MENTION_ADDED: 'do_not_mention_added',
  DO_NOT_MENTION_REVOKED: 'do_not_mention_revoked',
  GLOBAL_PAUSED: 'global_paused',
  GLOBAL_RESUMED: 'global_resumed',
});

const OWNER_DESK = 'owner:desk';
const DNM_SOURCES = Object.freeze(['owner', 'her', 'safety']);
const DNM_TARGET_KINDS = Object.freeze(['record', 'term']);
const CONTROL_ERROR_CODES = new Set(['NOT_OWNER', 'INVALID', 'STALE', 'UNAVAILABLE']);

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

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}

function fail(code, detail) {
  return detail === undefined ? { ok: false, code } : { ok: false, code, detail };
}

function errorCode(error) {
  const raw = typeof error?.code === 'string' ? error.code : null;
  if (raw === 'OPKEY_CONFLICT') return CONTROL_CODES.STALE;
  if (raw !== null && CONTROL_ERROR_CODES.has(raw)) return raw;
  return CONTROL_CODES.UNAVAILABLE;
}

function errorDetail(error) {
  return error?.message ?? String(error);
}

/** Payload for executeOperation: everything except the opKey itself. */
function payloadOf(request) {
  const { opKey: _opKey, ...payload } = request;
  return payload;
}

function sha256(value) {
  return createHash('sha256').update(stableStringify(value)).digest('hex');
}

function normalizeText(value) {
  return typeof value === 'string' ? value.normalize('NFKC').toLowerCase() : '';
}

function recordIdOf(request) {
  if (isNonEmptyString(request.recordId)) return request.recordId;
  if (isNonEmptyString(request.id)) return request.id;
  return null;
}

function normalizeLimit(value, fallback, max) {
  if (value === undefined || value === null) return fallback;
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  const integer = Math.trunc(number);
  if (integer < 0) return fallback;
  return Math.min(integer, max);
}

function isListOfStrings(value) {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function matchesAny(filter, value) {
  if (filter === undefined) return true;
  if (Array.isArray(filter)) return filter.includes(value);
  return filter === value;
}

function parseTimeSafe(value) {
  if (value === null || value === undefined || value === '') return null;
  try {
    return toEpochMs(value);
  } catch {
    return null;
  }
}

function isExpired(expiresAt, nowMs) {
  const at = parseTimeSafe(expiresAt);
  return at !== null && at <= nowMs;
}

/**
 * @param {{
 *   store: object,
 *   now?: unknown,
 *   newId?: Function,
 *   policyVersion?: string,
 *   authorize?: Function,
 *   isEnabled?: Function,
 * }} options
 */
export function createControlService(options = {}) {
  const opts = options ?? {};
  const store = opts.store;
  const required = [
    'findRecords',
    'getRecord',
    'updateRecord',
    'insertAudit',
    'executeOperation',
    'findDoNotMentions',
    'insertDoNotMention',
    'updateDoNotMention',
    'getDoNotMention',
    'getTombstone',
    'insertTombstone',
    'getMeta',
    'setMeta',
  ];
  if (
    store === null
    || typeof store !== 'object'
    || required.some((method) => typeof store[method] !== 'function')
  ) {
    throw new MemoryRuleError(
      'INVALID',
      `createControlService: store port with ${required.join('/')} is required`,
    );
  }
  if (opts.authorize !== undefined && typeof opts.authorize !== 'function') {
    throw new MemoryRuleError('INVALID', 'createControlService: authorize must be a function');
  }
  if (opts.isEnabled !== undefined && typeof opts.isEnabled !== 'function') {
    throw new MemoryRuleError('INVALID', 'createControlService: isEnabled must be a function');
  }
  if (opts.newId !== undefined && typeof opts.newId !== 'function') {
    throw new MemoryRuleError('INVALID', 'createControlService: newId must be a function');
  }
  if (opts.policyVersion !== undefined && !isNonEmptyString(opts.policyVersion)) {
    throw new MemoryRuleError('INVALID', 'createControlService: policyVersion must be a non-empty string');
  }
  if (
    opts.ownerId !== undefined
    && opts.ownerId !== null
    && (typeof opts.ownerId !== 'string' || opts.ownerId.trim().length === 0)
  ) {
    throw new MemoryRuleError('INVALID', 'createControlService: ownerId must be a non-empty string');
  }

  const nowOption = opts.now;
  const telemetry = opts.telemetry ?? null;
  const policyVersion = opts.policyVersion ?? POLICY_VERSION;
  const idFactory = opts.newId ?? ((prefix) => `${prefix}_${randomUUID()}`);
  /** M1-07: owner of the handle's cards (undefined = unscoped direct tests). */
  const ownerScope = typeof opts.ownerId === 'string' && opts.ownerId.length > 0 ? opts.ownerId : null;

  function nowIso() {
    const value = typeof nowOption === 'function' ? nowOption() : (nowOption ?? new Date());
    return toIsoTime(value, 'now');
  }

  function nextId(prefix) {
    const id = idFactory(prefix);
    if (!isNonEmptyString(id)) {
      throw new MemoryRuleError('INVALID', `newId(${JSON.stringify(prefix)}) returned an empty id`);
    }
    return id;
  }

  // -----------------------------------------------------------------------
  // M1-07 sensitive cards
  // -----------------------------------------------------------------------
  if (opts.sensitiveCards !== undefined && opts.sensitiveCards !== null) {
    if (
      typeof opts.sensitiveCards !== 'object'
      || typeof opts.sensitiveCards.listCards !== 'function'
      || typeof opts.sensitiveCards.resolve !== 'function'
      || typeof opts.sensitiveCards.getCard !== 'function'
    ) {
      throw new MemoryRuleError(
        'INVALID',
        'createControlService: sensitiveCards must expose listCards/getCard/resolve',
      );
    }
  }
  if (
    opts.writeService !== undefined
    && (opts.writeService === null || typeof opts.writeService !== 'object')
  ) {
    throw new MemoryRuleError('INVALID', 'createControlService: writeService must be an object');
  }
  /** The shared M1-07 card service; may be built lazily from opts.writeService / store. */
  let sensitiveCards = opts.sensitiveCards ?? null;
  let lazyWriteService = opts.writeService ?? null;

  /**
   * Return the card service. Production passes the same instance writeService
   * uses; standalone control-service tests may omit it, in which case we build
   * one over the same store (shared aw_meta / aw_idempotency state). Never
   * throws: a missing / incompatible store simply makes card methods UNAVAILABLE.
   */
  function sensitiveCardsForControl() {
    if (sensitiveCards !== null) return sensitiveCards;
    try {
      if (lazyWriteService === null) {
        lazyWriteService = createWriteService({
          store,
          now: nowIso,
          newId: idFactory,
          policyVersion,
        });
      }
      if (lazyWriteService && lazyWriteService.sensitiveCards) {
        sensitiveCards = lazyWriteService.sensitiveCards;
      }
    } catch {
      sensitiveCards = null;
    }
    return sensitiveCards;
  }

  // -----------------------------------------------------------------------
  // Owner gate (default is the same owner:desk shape the recall service uses)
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
    return fail(CONTROL_CODES.NOT_OWNER, 'control plane is owner:desk only');
  }

  // -----------------------------------------------------------------------
  // Audit helpers: ids + enum notes only, hashes of before/after snapshots.
  // -----------------------------------------------------------------------
  function auditChange(tx, { at, action, objectType, objectId, before, after, note = null }) {
    tx.insertAudit({
      id: nextId('audit'),
      at,
      actor: 'owner',
      action,
      objectType,
      objectId,
      beforeHash: before === undefined || before === null ? null : sha256(before),
      afterHash: after === undefined || after === null ? null : sha256(after),
      policyVersion,
      note,
    });
  }

  // -----------------------------------------------------------------------
  // opKey envelope for control writes (mirrors write-service.runOperation).
  // The receipt is the safe summary only; callers hydrate record rows after.
  // -----------------------------------------------------------------------
  function runControlOperation(request, method, fn) {
    if (!isNonEmptyString(request.opKey)) {
      return fail(CONTROL_CODES.INVALID, 'opKey must be a non-empty string');
    }
    try {
      const outcome = store.executeOperation(
        { opKey: request.opKey, method, payload: payloadOf(request) },
        fn,
      );
      if (isThenable(outcome)) {
        throw new MemoryRuleError('INVALID', 'store.executeOperation must be synchronous');
      }
      if (!isPlainObject(outcome) || !hasOwn(outcome, 'result')) {
        throw new MemoryRuleError(
          'UNAVAILABLE',
          'store.executeOperation must return {replayed, result}',
        );
      }
      const result = outcome.result;
      if (!isPlainObject(result)) {
        throw new MemoryRuleError('UNAVAILABLE', 'store.executeOperation returned a non-object result');
      }
      return { ...result, replayed: outcome.replayed === true };
    } catch (error) {
      return fail(errorCode(error), errorDetail(error));
    }
  }

  // -----------------------------------------------------------------------
  // Record helpers
  // -----------------------------------------------------------------------
  function isDeletedRecord(record) {
    if (record && record.state === 'forgotten') return true;
    if (record && isNonEmptyString(record.id) && typeof store.getTombstone === 'function') {
      return Boolean(store.getTombstone(record.id));
    }
    return false;
  }

  function evidenceForRecord(record) {
    if (typeof store.listEvidenceForRecord !== 'function') return [];
    const rows = store.listEvidenceForRecord(record.id);
    return Array.isArray(rows) ? rows : [];
  }

  function summarizeRecord(record) {
    const evidence = evidenceForRecord(record);
    return {
      id: record.id,
      kind: record.kind,
      entry: record.entry,
      domain: record.domain,
      state: record.state,
      scope: record.scope,
      gist: record.gist,
      herWords: record.herWords,
      confidence: record.confidence,
      importance: record.importance,
      curiosityState: record.curiosityState,
      lastTouchedAt: record.lastTouchedAt,
      touchCount: record.touchCount,
      touchKinds: record.touchKinds,
      sensitivity: record.sensitivity,
      paused: record.paused === true,
      pinned: record.pinned === true,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      fromQuestionId: record.fromQuestionId ?? null,
      source: {
        questionId: record.fromQuestionId ?? null,
        evidenceIds: evidence.map((item) => item.id),
        evidence: evidence.map((item) => ({
          id: item.id,
          kind: item.kind,
          title: item.title ?? null,
          url: item.url ?? null,
          sourceRef: item.sourceRef ?? null,
          verification: item.verification,
          state: item.state,
        })),
        anchor: record.entry === 'anchor'
          ? {
            anchorKind: record.anchorKind,
            anchorSourceRef: record.anchorSourceRef,
            ownerConfirmed: record.ownerConfirmed,
            reviewAt: record.reviewAt,
          }
          : null,
      },
    };
  }

  function hydrateRecord(result) {
    if (result?.ok !== true || !isNonEmptyString(result.recordId) || result.record) return result;
    const record = store.getRecord(result.recordId);
    return record ? { ...result, record } : result;
  }

  function hydrateDoNotMention(result) {
    if (result?.ok !== true || !isNonEmptyString(result.doNotMentionId)) return result;
    const row = store.getDoNotMention(result.doNotMentionId);
    return row ? { ...result, doNotMention: row } : result;
  }

  function recordView(request) {
    const req = isPlainObject(request) ? request : {};
    if (!isAuthorized(req)) return denied();
    try {
      const id = recordIdOf(req);
      if (id === null) return fail(CONTROL_CODES.INVALID, 'id must be a non-empty string');
      const record = store.getRecord(id);
      if (!record) return fail(CONTROL_CODES.INVALID, 'record not found');
      if (isDeletedRecord(record)) return fail(CONTROL_CODES.INVALID, 'record was forgotten');
      return { ok: true, record: summarizeRecord(record), globalPaused: isGlobalAutoPaused(store) };
    } catch (error) {
      return fail(errorCode(error), errorDetail(error));
    }
  }

  // -----------------------------------------------------------------------
  // list / search
  // -----------------------------------------------------------------------
  function list(request) {
    const req = isPlainObject(request) ? request : {};
    if (!isAuthorized(req)) {
      return { ...denied(), records: [], total: 0, count: 0 };
    }
    try {
      for (const key of ['state', 'states', 'entry', 'entrys', 'sensitivity', 'domain', 'kind']) {
        const value = req[key];
        if (value !== undefined && typeof value !== 'string' && !isListOfStrings(value)) {
          return fail(CONTROL_CODES.INVALID, `${key} must be a string or an array of strings`);
        }
      }
      if (req.paused !== undefined && typeof req.paused !== 'boolean') {
        return fail(CONTROL_CODES.INVALID, 'paused must be a boolean');
      }
      if (req.query !== undefined && typeof req.query !== 'string') {
        return fail(CONTROL_CODES.INVALID, 'query must be a string');
      }

      const query = normalizeText(req.query ?? '').trim();
      const stateFilter = req.states ?? req.state;
      const entryFilter = req.entrys ?? req.entry;
      const rows = store.findRecords({});
      const all = [];
      for (const record of Array.isArray(rows) ? rows : []) {
        if (!record || typeof record !== 'object') continue;
        if (record.state === 'forgotten') continue;
        if (typeof store.getTombstone === 'function' && store.getTombstone(record.id)) continue;
        if (!matchesAny(stateFilter, record.state)) continue;
        if (!matchesAny(entryFilter, record.entry)) continue;
        if (!matchesAny(req.sensitivity, record.sensitivity)) continue;
        if (!matchesAny(req.domain, record.domain)) continue;
        if (!matchesAny(req.kind, record.kind)) continue;
        if (req.paused !== undefined && (record.paused === true) !== req.paused) continue;
        if (query.length > 0) {
          const haystack = normalizeText(
            `${record.id ?? ''} ${record.gist ?? ''} ${record.herWords ?? ''} ${record.anchorSourceRef ?? ''}`,
          );
          if (!haystack.includes(query)) continue;
        }
        all.push(record);
      }
      all.sort((left, right) => {
        const leftAt = typeof left.createdAt === 'string' ? left.createdAt : '';
        const rightAt = typeof right.createdAt === 'string' ? right.createdAt : '';
        if (leftAt !== rightAt) return leftAt < rightAt ? 1 : -1;
        if (left.id === right.id) return 0;
        return left.id < right.id ? -1 : 1;
      });
      const limit = normalizeLimit(req.limit, undefined, 500);
      const offset = normalizeLimit(req.offset, 0, 100000);
      const sliced = limit === undefined ? all.slice(offset) : all.slice(offset, offset + limit);
      return {
        ok: true,
        records: sliced.map(summarizeRecord),
        total: all.length,
        count: sliced.length,
        globalPaused: isGlobalAutoPaused(store),
      };
    } catch (error) {
      return { ...fail(errorCode(error), errorDetail(error)), records: [], total: 0, count: 0 };
    }
  }

  function search(request) {
    return list(request);
  }

  // -----------------------------------------------------------------------
  // pause / resume one record (never deletes, never touches)
  // -----------------------------------------------------------------------
  function pauseInner(tx, request) {
    const recordId = recordIdOf(request);
    if (!isNonEmptyString(recordId)) return fail(CONTROL_CODES.INVALID, 'recordId must be a non-empty string');
    if (request.reason !== undefined && request.reason !== null && typeof request.reason !== 'string') {
      return fail(CONTROL_CODES.INVALID, 'reason must be a string');
    }
    const record = tx.getRecord(recordId);
    if (!record) return fail(CONTROL_CODES.INVALID, 'record not found');
    if (record.state === 'forgotten' || tx.getTombstone(recordId)) {
      return fail(CONTROL_CODES.INVALID, 'record was forgotten');
    }
    if (record.paused === true) return { ok: true, recordId, changed: false };
    const at = nowIso();
    const updated = tx.updateRecord(recordId, { paused: true, updatedAt: at });
    auditChange(tx, {
      at,
      action: CONTROL_AUDIT.RECORD_PAUSED,
      objectType: 'aw_record',
      objectId: recordId,
      before: record,
      after: updated,
      note: 'paused=true',
    });
    return { ok: true, recordId, changed: true };
  }

  function pauseRecord(request) {
    const req = isPlainObject(request) ? request : {};
    if (!isAuthorized(req)) return denied();
    const result = runControlOperation(req, 'control_pause_record', (tx) => pauseInner(tx, req));
    return hydrateRecord(result);
  }

  function resumeInner(tx, request) {
    const recordId = recordIdOf(request);
    if (!isNonEmptyString(recordId)) return fail(CONTROL_CODES.INVALID, 'recordId must be a non-empty string');
    if (request.reason !== undefined && request.reason !== null && typeof request.reason !== 'string') {
      return fail(CONTROL_CODES.INVALID, 'reason must be a string');
    }
    const record = tx.getRecord(recordId);
    if (!record) return fail(CONTROL_CODES.INVALID, 'record not found');
    if (record.state === 'forgotten' || tx.getTombstone(recordId)) {
      return fail(CONTROL_CODES.INVALID, 'record was forgotten');
    }
    if (record.paused !== true) return { ok: true, recordId, changed: false };
    const at = nowIso();
    const updated = tx.updateRecord(recordId, { paused: false, updatedAt: at });
    auditChange(tx, {
      at,
      action: CONTROL_AUDIT.RECORD_RESUMED,
      objectType: 'aw_record',
      objectId: recordId,
      before: record,
      after: updated,
      note: 'paused=false',
    });
    return { ok: true, recordId, changed: true };
  }

  function resumeRecord(request) {
    const req = isPlainObject(request) ? request : {};
    if (!isAuthorized(req)) return denied();
    const result = runControlOperation(req, 'control_resume_record', (tx) => resumeInner(tx, req));
    return hydrateRecord(result);
  }

  // -----------------------------------------------------------------------
  // pin / unpin one record (anchor acceptance; sets only the pinned field,
  // never a touch and never a state/decay change)
  // -----------------------------------------------------------------------
  function setPinnedInner(tx, request, desired) {
    const recordId = recordIdOf(request);
    if (!isNonEmptyString(recordId)) return fail(CONTROL_CODES.INVALID, 'recordId must be a non-empty string');
    const record = tx.getRecord(recordId);
    if (!record) return fail(CONTROL_CODES.INVALID, 'record not found');
    if (record.state === 'forgotten' || tx.getTombstone(recordId)) {
      return fail(CONTROL_CODES.INVALID, 'record was forgotten');
    }
    if ((record.pinned === true) === desired) return { ok: true, recordId, changed: false };
    const at = nowIso();
    const updated = tx.updateRecord(recordId, { pinned: desired, updatedAt: at });
    auditChange(tx, {
      at,
      action: desired ? CONTROL_AUDIT.RECORD_PINNED : CONTROL_AUDIT.RECORD_UNPINNED,
      objectType: 'aw_record',
      objectId: recordId,
      before: record,
      after: updated,
      note: `pinned=${desired}`,
    });
    return { ok: true, recordId, changed: true };
  }

  function pinRecord(request) {
    const req = isPlainObject(request) ? request : {};
    if (!isAuthorized(req)) return denied();
    const result = runControlOperation(req, 'control_pin_record', (tx) => setPinnedInner(tx, req, true));
    return hydrateRecord(result);
  }

  function unpinRecord(request) {
    const req = isPlainObject(request) ? request : {};
    if (!isAuthorized(req)) return denied();
    const result = runControlOperation(req, 'control_unpin_record', (tx) => setPinnedInner(tx, req, false));
    return hydrateRecord(result);
  }

  // -----------------------------------------------------------------------
  // X-01 safety-anchor notice: list -> acknowledge -> revoke (owner only).
  // The durable notice state is small aw_meta JSON (ids/status/timestamps);
  // the readable notice content is always derived from the canonical record.
  // -----------------------------------------------------------------------
  function safetyNoticeIdOf(request) {
    if (isNonEmptyString(request.noticeId)) return request.noticeId;
    if (isNonEmptyString(request.recordId)) return request.recordId;
    if (isNonEmptyString(request.id)) return request.id;
    return null;
  }

  function safetyNoticeRecord(tx, recordId) {
    const record = tx.getRecord(recordId);
    if (!record) return fail(CONTROL_CODES.INVALID, 'record not found');
    if (!isSafetyAnchorRecord(record)) {
      return fail(CONTROL_CODES.INVALID, 'not a safety anchor notice');
    }
    return { ok: true, record };
  }

  function hydrateSafetyNotice(result) {
    if (!isPlainObject(result) || result.ok !== true || !isNonEmptyString(result.recordId)) return result;
    const record = store.getRecord(result.recordId);
    if (!record) return result;
    const meta = readAnchorSafetyNotice(store, result.recordId);
    const notice = anchorSafetyNoticeView(record, meta);
    // The receipt may be an old replay: the current record/meta state always
    // wins over a stale top-level status carried by the stored receipt.
    return { ...result, status: notice.status, notice, record };
  }

  function listSafetyNotices(request) {
    const req = isPlainObject(request) ? request : {};
    if (!isAuthorized(req)) return denied();
    try {
      const all = store.findRecords({});
      let notices = (Array.isArray(all) ? all : [])
        .filter((record) => isSafetyAnchorRecord(record))
        .map((record) => anchorSafetyNoticeView(
          record,
          readAnchorSafetyNotice(store, record.id),
        ));
      if (isNonEmptyString(req.status)) {
        notices = notices.filter((notice) => notice.status === req.status);
      }
      return { ok: true, notices, total: notices.length };
    } catch (error) {
      return fail(errorCode(error), errorDetail(error));
    }
  }

  function acknowledgeSafetyNoticeInner(tx, request) {
    const recordId = safetyNoticeIdOf(request);
    if (!isNonEmptyString(recordId)) {
      return fail(CONTROL_CODES.INVALID, 'noticeId must be a non-empty string');
    }
    const found = safetyNoticeRecord(tx, recordId);
    if (found.ok !== true) return found;
    const record = found.record;
    if (record.state === 'forgotten' || tx.getTombstone(recordId)) {
      return fail(CONTROL_CODES.INVALID, 'record was forgotten');
    }
    const current = readAnchorSafetyNotice(tx, recordId);
    const status = anchorSafetyNoticeStatus(record, current);
    if (status === 'acknowledged') {
      return { ok: true, noticeId: recordId, recordId, changed: false, status };
    }
    if (status === 'revoked') {
      return fail(CONTROL_CODES.INVALID, 'notice was revoked');
    }
    const at = nowIso();
    const next = {
      noticeId: recordId,
      recordId,
      status: 'acknowledged',
      createdAt: current?.createdAt ?? record.createdAt ?? at,
      updatedAt: at,
      acknowledgedAt: at,
      revokedAt: null,
    };
    tx.setMeta(anchorSafetyNoticeKey(recordId), JSON.stringify(next));
    auditChange(tx, {
      at,
      action: CONTROL_AUDIT.ANCHOR_SAFETY_ACKNOWLEDGED,
      objectType: 'aw_record',
      objectId: recordId,
      before: current ?? { status: 'pending' },
      after: next,
      note: 'status=acknowledged',
    });
    return { ok: true, noticeId: recordId, recordId, changed: true, status: 'acknowledged' };
  }

  function acknowledgeSafetyNotice(request) {
    const req = isPlainObject(request) ? request : {};
    if (!isAuthorized(req)) return denied();
    const result = runControlOperation(
      req,
      'control_ack_anchor_safety_notice',
      (tx) => acknowledgeSafetyNoticeInner(tx, req),
    );
    const hydrated = hydrateSafetyNotice(result);
    // A previously stored ack receipt must not overrule a later revoke:
    // replaying the old ack opKey after the notice was revoked is refused.
    if (hydrated && hydrated.ok === true && hydrated.notice?.status === 'revoked') {
      return { ...hydrated, ok: false, code: CONTROL_CODES.INVALID, detail: 'notice was revoked' };
    }
    return hydrated;
  }

  function revokeSafetyNoticeInner(tx, request) {
    const recordId = safetyNoticeIdOf(request);
    if (!isNonEmptyString(recordId)) {
      return fail(CONTROL_CODES.INVALID, 'noticeId must be a non-empty string');
    }
    const found = safetyNoticeRecord(tx, recordId);
    if (found.ok !== true) return found;
    const record = found.record;
    const current = readAnchorSafetyNotice(tx, recordId);
    const status = anchorSafetyNoticeStatus(record, current);
    if (status === 'revoked' || record.state === 'forgotten' || tx.getTombstone(recordId)) {
      return { ok: true, noticeId: recordId, recordId, changed: false, status: 'revoked' };
    }
    // Revoking a safety notice is the owner's undo: forget the safety anchor
    // (same M2-03 scrub+tombstone transaction as any other forget), then mark
    // the notice revoked. Both happen under the one opKey envelope.
    const deleted = deleteInner(tx, { ...request, recordId });
    if (deleted.ok !== true) return deleted;
    const at = nowIso();
    const next = {
      noticeId: recordId,
      recordId,
      status: 'revoked',
      createdAt: current?.createdAt ?? record.createdAt ?? at,
      updatedAt: at,
      acknowledgedAt: current?.acknowledgedAt ?? null,
      revokedAt: at,
    };
    tx.setMeta(anchorSafetyNoticeKey(recordId), JSON.stringify(next));
    auditChange(tx, {
      at,
      action: CONTROL_AUDIT.ANCHOR_SAFETY_REVOKED,
      objectType: 'aw_record',
      objectId: recordId,
      before: current ?? { status },
      after: next,
      note: 'status=revoked;forgotten=1',
    });
    return {
      ok: true,
      noticeId: recordId,
      recordId,
      changed: true,
      status: 'revoked',
      deletion_residual: deleted.deletion_residual,
    };
  }

  function revokeSafetyNotice(request) {
    const req = isPlainObject(request) ? request : {};
    if (!isAuthorized(req)) return denied();
    const result = runControlOperation(
      req,
      'control_revoke_anchor_safety_notice',
      (tx) => revokeSafetyNoticeInner(tx, req),
    );
    return hydrateSafetyNotice(result);
  }

  // -----------------------------------------------------------------------
  // delete (forget) -> state=forgotten + tombstone; retract -> retracted
  // -----------------------------------------------------------------------
  /**
   * FM-08: persist a body-free disposition record for the last complete scan.
   * A later new-opKey forget has no body to rescan, so it reads this to avoid
   * turning an unresolved residual into a false zero. Incomplete scans never
   * overwrite a complete one.
   */
  function rememberDeletionResidual(tx, recordId, at, residual) {
    const completeScan = residual?.bodyScanned === true;
    if (!completeScan && readDeletionResidualState(tx, recordId) !== null) return;
    const state = {
      version: DELETION_RESIDUAL_STATE_VERSION,
      recordId,
      at,
      completeScan,
      bodyScanned: completeScan,
      residual: Number.isFinite(residual?.residual) ? residual.residual : null,
      status: typeof residual?.deletion_residual_status === 'string'
        ? residual.deletion_residual_status
        : null,
      checks: isPlainObject(residual?.checks) ? residual.checks : null,
    };
    tx.setMeta(deletionResidualStateKey(recordId), JSON.stringify(state));
  }

  function deleteInner(tx, request) {
    const recordId = recordIdOf(request);
    if (!isNonEmptyString(recordId)) return fail(CONTROL_CODES.INVALID, 'recordId must be a non-empty string');
    if (request.reason !== undefined && request.reason !== null && typeof request.reason !== 'string') {
      return fail(CONTROL_CODES.INVALID, 'reason must be a string');
    }
    const record = tx.getRecord(recordId);
    if (!record) return fail(CONTROL_CODES.INVALID, 'record not found');
    const tombstone = tx.getTombstone(recordId);
    // M2-03: remember the searchable body before scrubbing so the residual
    // scan can prove no copy survived in receipts / audit / meta.
    const bodyTexts = [record.gist, record.herWords]
      .filter((value) => typeof value === 'string' && value.trim().length > 0);
    const at = nowIso();
    if (record.state === 'forgotten' && tombstone) {
      // Idempotent repeat (same or new opKey) — but also repair rows forgotten
      // before M2-03 existed: if any body or FTS residue is left, scrub it in
      // THIS transaction. A clean row stays a true no-op (no extra audit).
      let changed = false;
      if ((record.gist ?? '') !== '' || record.herWords !== null) {
        tx.updateRecord(recordId, { gist: '', herWords: null, updatedAt: at });
        changed = true;
      }
      const fts = removeRecordFromFts(tx, recordId);
      if (fts.removed > 0 || fts.dropped) changed = true;
      // BH3 (FM-03): a previous forget may have left the event-ledger text
      // copy behind; a retry repairs it in the same transaction.
      if (scrubEventLedgerTextForRecord(tx, recordId) > 0) changed = true;
      const residual = measureDeletionResidual(tx, recordId, { bodyTexts });
      rememberDeletionResidual(tx, recordId, at, residual);
      return {
        ok: true,
        recordId,
        changed,
        state: 'forgotten',
        deletion_residual: residual.residual,
        deletion_residual_status: residual.deletion_residual_status,
        completeScan: residual.bodyScanned === true,
      };
    }
    // Same transaction: mark forgotten + erase the canonical body. Migration
    // 002 relaxed the two CHECKs conditional on state='forgotten' so the body
    // can be genuinely empty (not a placeholder that smells like content).
    const updated = tx.updateRecord(recordId, {
      state: 'forgotten',
      gist: '',
      herWords: null,
      updatedAt: at,
    });
    const reason = isNonEmptyString(request.reason) ? request.reason : null;
    if (!tombstone) {
      tx.insertTombstone({
        recordId,
        action: 'forget',
        at,
        reasonHash: reason === null ? null : sha256(reason),
      });
    }
    auditChange(tx, {
      at,
      action: CONTROL_AUDIT.RECORD_FORGOTTEN,
      objectType: 'aw_record',
      objectId: recordId,
      before: record,
      after: updated,
      note: `state=forgotten;tombstone=1;previousState=${record.state}`,
    });
    // M2-03: the FTS row goes in the SAME synchronous transaction as the
    // canonical scrub. If the delete fails the derived table is dropped
    // (rebuildable) and a second failure rolls the forget back.
    const fts = removeRecordFromFts(tx, recordId);
    // BH3 (FM-03): scrub the event ledger's raw text copy (project/ingest)
    // in the SAME transaction as the record/tombstone scrub, before the
    // residual scan measures what is left in aw_meta.
    scrubEventLedgerTextForRecord(tx, recordId);
    const residual = measureDeletionResidual(tx, recordId, { bodyTexts });
    rememberDeletionResidual(tx, recordId, at, residual);
    return {
      ok: true,
      recordId,
      changed: true,
      state: 'forgotten',
      deletion_residual: residual.residual,
      deletion_residual_status: residual.deletion_residual_status,
      completeScan: residual.bodyScanned === true,
      ftsRemoved: fts.removed,
      ftsDropped: fts.dropped,
    };
  }

  function deleteRecord(request) {
    const req = isPlainObject(request) ? request : {};
    if (!isAuthorized(req)) return denied();
    const result = runControlOperation(req, 'control_forget_record', (tx) => deleteInner(tx, req));
    const hydrated = hydrateRecord(result);
    // X-07: count-based deletion residual from the real forget result only
    // (never record prose); replay does not double-count a logical forget.
    if (hydrated && hydrated.ok === true && hydrated.replayed !== true
        && hydrated.completeScan === true
        && Number.isFinite(hydrated.deletion_residual)
        && typeof hydrated.recordId === 'string' && hydrated.recordId.length > 0) {
      emitTelemetry(telemetry, {
        metric: 'forget_cleanup',
        recordId: hydrated.recordId,
        count: hydrated.deletion_residual,
        outcome: hydrated.deletion_residual === 0 ? 'ok' : 'failed',
      });
    }
    return hydrated;
  }

  function retractInner(tx, request) {
    const recordId = recordIdOf(request);
    if (!isNonEmptyString(recordId)) return fail(CONTROL_CODES.INVALID, 'recordId must be a non-empty string');
    if (request.reason !== undefined && request.reason !== null && typeof request.reason !== 'string') {
      return fail(CONTROL_CODES.INVALID, 'reason must be a string');
    }
    const record = tx.getRecord(recordId);
    if (!record) return fail(CONTROL_CODES.INVALID, 'record not found');
    if (record.state === 'forgotten' || tx.getTombstone(recordId)) {
      return fail(CONTROL_CODES.INVALID, 'record was forgotten');
    }
    if (record.state === 'retracted') return { ok: true, recordId, changed: false, state: 'retracted' };
    const at = nowIso();
    const updated = tx.updateRecord(recordId, { state: 'retracted', updatedAt: at });
    auditChange(tx, {
      at,
      action: CONTROL_AUDIT.RECORD_RETRACTED,
      objectType: 'aw_record',
      objectId: recordId,
      before: record,
      after: updated,
      note: `state=retracted;previousState=${record.state}`,
    });
    return { ok: true, recordId, changed: true, state: 'retracted' };
  }

  function retractRecord(request) {
    const req = isPlainObject(request) ? request : {};
    if (!isAuthorized(req)) return denied();
    const result = runControlOperation(req, 'control_retract_record', (tx) => retractInner(tx, req));
    return hydrateRecord(result);
  }

  // -----------------------------------------------------------------------
  // why remembered: question -> appraisal -> evidence -> touch (+ audit)
  // -----------------------------------------------------------------------
  function sortByAtThenId(rows) {
    return [...rows].sort((left, right) => {
      const leftAt = typeof left.at === 'string' ? left.at : (left.createdAt ?? '');
      const rightAt = typeof right.at === 'string' ? right.at : (right.createdAt ?? '');
      if (leftAt !== rightAt) return leftAt < rightAt ? -1 : 1;
      if (left.id === right.id) return 0;
      return left.id < right.id ? -1 : 1;
    });
  }

  function whyRemembered(request) {
    const req = isPlainObject(request) ? request : {};
    if (!isAuthorized(req)) return denied();
    try {
      const recordId = recordIdOf(req);
      if (!isNonEmptyString(recordId)) {
        return fail(CONTROL_CODES.INVALID, 'recordId must be a non-empty string');
      }
      const record = store.getRecord(recordId);
      if (!record) return fail(CONTROL_CODES.INVALID, 'record not found');
      if (record.state === 'forgotten' || store.getTombstone(recordId)) {
        return fail(CONTROL_CODES.INVALID, 'record was forgotten');
      }

      const question = record.fromQuestionId && typeof store.getQuestion === 'function'
        ? (store.getQuestion(record.fromQuestionId) ?? null)
        : null;
      const interest = question && typeof store.getInterest === 'function'
        ? (store.getInterest(question.interestId) ?? null)
        : null;
      let appraisals = [];
      if (typeof store.findAppraisals === 'function') {
        if (question) appraisals = store.findAppraisals({ questionId: question.id });
        if (!Array.isArray(appraisals) || appraisals.length === 0) {
          appraisals = store.findAppraisals({ recordId: record.id });
        }
      }
      appraisals = sortByAtThenId(Array.isArray(appraisals) ? appraisals : []);
      const evidence = evidenceForRecord(record);
      let touches = typeof store.findTouches === 'function'
        ? store.findTouches({ recordId: record.id })
        : [];
      touches = sortByAtThenId(Array.isArray(touches) ? touches : []);

      const relatedIds = new Set([record.id]);
      if (question) relatedIds.add(question.id);
      if (interest) relatedIds.add(interest.id);
      for (const item of appraisals) relatedIds.add(item.id);
      for (const item of evidence) relatedIds.add(item.id);
      for (const item of touches) relatedIds.add(item.id);
      let audits = typeof store.findAudits === 'function' ? store.findAudits({}) : [];
      audits = sortByAtThenId(
        (Array.isArray(audits) ? audits : []).filter((row) => row && relatedIds.has(row.objectId)),
      );

      const appraisal = appraisals.find((item) => item.recordId === record.id) ?? null;
      const anchor = record.entry === 'anchor'
        ? {
          anchorKind: record.anchorKind,
          anchorSourceRef: record.anchorSourceRef,
          ownerConfirmed: record.ownerConfirmed,
          reviewAt: record.reviewAt,
        }
        : null;

      const chain = [];
      if (question) {
        chain.push({
          kind: 'question',
          id: question.id,
          at: question.createdAt ?? null,
          text: question.text,
          herWords: question.herWords,
          whyNow: question.whyNow,
          state: question.state,
        });
      }
      for (const item of appraisals) {
        chain.push({
          kind: 'appraisal',
          id: item.id,
          at: item.at ?? null,
          curious: item.curious,
          decision: item.decision,
          resolved: item.resolved,
          linkedToRecord: item.recordId === record.id,
        });
      }
      for (const item of evidence) {
        chain.push({
          kind: 'evidence',
          id: item.id,
          at: item.createdAt ?? item.accessedAt ?? null,
          evidenceKind: item.kind,
          verification: item.verification,
          state: item.state,
        });
      }
      for (const item of touches) {
        chain.push({
          kind: 'touch',
          id: item.id,
          at: item.at ?? null,
          via: item.via,
          success: item.success,
          attestation: item.attestation,
        });
      }
      if (anchor) chain.push({ kind: 'anchor', ...anchor });
      chain.push({
        kind: 'record',
        id: record.id,
        at: record.createdAt ?? null,
        entry: record.entry,
        state: record.state,
      });

      const evidenceIds = evidence.map((item) => item.id);
      const why = { question, appraisal, appraisals, evidence, touches, audits };
      return {
        ok: true,
        recordId: record.id,
        record: { ...record, evidenceIds },
        evidenceIds,
        question,
        interest,
        appraisal,
        appraisals,
        evidence,
        touches,
        audits,
        anchor,
        chain,
        why,
      };
    } catch (error) {
      return fail(errorCode(error), errorDetail(error));
    }
  }

  // -----------------------------------------------------------------------
  // DoNotMention add / list / revoke
  // -----------------------------------------------------------------------
  function normalizeTarget(raw) {
    if (!isPlainObject(raw)) return { error: 'target must be {kind, ref}' };
    const kind = raw.kind;
    const ref = raw.ref;
    if (!DNM_TARGET_KINDS.includes(kind)) {
      return { error: 'target.kind must be record or term' };
    }
    if (!isNonEmptyString(ref)) return { error: 'target.ref must be a non-empty string' };
    return { target: { kind, ref: ref.trim() } };
  }

  function findActiveDuplicate(tx, scope, target, nowMs) {
    const rows = tx.findDoNotMentions({});
    for (const row of Array.isArray(rows) ? rows : []) {
      if (!row || row.state !== 'active' || row.revokedAt) continue;
      if (row.scope !== scope) continue;
      if (!isPlainObject(row.target) || row.target.kind !== target.kind || row.target.ref !== target.ref) continue;
      if (isExpired(row.expiresAt, nowMs)) continue;
      return row;
    }
    return null;
  }

  function addDoNotMentionInner(tx, request) {
    if (!isNonEmptyString(request.scope)) {
      return fail(CONTROL_CODES.INVALID, 'scope must be a non-empty string');
    }
    const scope = request.scope.trim();
    const normalized = normalizeTarget(request.target);
    if (normalized.error) return fail(CONTROL_CODES.INVALID, normalized.error);
    const target = normalized.target;
    const source = request.source === undefined ? 'owner' : request.source;
    if (!DNM_SOURCES.includes(source)) {
      return fail(CONTROL_CODES.INVALID, 'source must be owner, her or safety');
    }
    let expiresAt = null;
    if (request.expiresAt !== undefined && request.expiresAt !== null) {
      try {
        expiresAt = toIsoTime(request.expiresAt, 'expiresAt');
      } catch (error) {
        return fail(CONTROL_CODES.INVALID, errorDetail(error));
      }
    }
    const at = nowIso();
    const nowMs = parseTimeSafe(at) ?? 0;
    const existing = findActiveDuplicate(tx, scope, target, nowMs);
    if (existing) {
      return { ok: true, doNotMentionId: existing.id, changed: false, deduped: true };
    }
    const id = nextId('dnm');
    const row = {
      id,
      scope,
      target,
      source,
      createdAt: at,
      expiresAt,
      state: 'active',
      revokedAt: null,
      updatedAt: at,
    };
    tx.insertDoNotMention(row);
    auditChange(tx, {
      at,
      action: CONTROL_AUDIT.DO_NOT_MENTION_ADDED,
      objectType: 'aw_do_not_mention',
      objectId: id,
      before: null,
      after: row,
      note: `targetKind=${target.kind};source=${source}`,
    });
    return { ok: true, doNotMentionId: id, changed: true, deduped: false };
  }

  function addDoNotMention(request) {
    const req = isPlainObject(request) ? request : {};
    if (!isAuthorized(req)) return denied();
    const result = runControlOperation(req, 'control_do_not_mention_add', (tx) => addDoNotMentionInner(tx, req));
    return hydrateDoNotMention(result);
  }

  function revokeDoNotMentionInner(tx, request) {
    const id = isNonEmptyString(request.id)
      ? request.id
      : (isNonEmptyString(request.doNotMentionId) ? request.doNotMentionId : null);
    if (id === null) return fail(CONTROL_CODES.INVALID, 'id must be a non-empty string');
    if (request.reason !== undefined && request.reason !== null && typeof request.reason !== 'string') {
      return fail(CONTROL_CODES.INVALID, 'reason must be a string');
    }
    const row = tx.getDoNotMention(id);
    if (!row) return fail(CONTROL_CODES.INVALID, 'do-not-mention entry not found');
    if (row.state === 'revoked') {
      return { ok: true, doNotMentionId: id, changed: false };
    }
    const at = nowIso();
    const updated = tx.updateDoNotMention(id, { state: 'revoked', revokedAt: at, updatedAt: at });
    auditChange(tx, {
      at,
      action: CONTROL_AUDIT.DO_NOT_MENTION_REVOKED,
      objectType: 'aw_do_not_mention',
      objectId: id,
      before: row,
      after: updated,
      note: 'state=revoked',
    });
    return { ok: true, doNotMentionId: id, changed: true };
  }

  function revokeDoNotMention(request) {
    const req = isPlainObject(request) ? request : {};
    if (!isAuthorized(req)) return denied();
    const result = runControlOperation(
      req,
      'control_do_not_mention_revoke',
      (tx) => revokeDoNotMentionInner(tx, req),
    );
    return hydrateDoNotMention(result);
  }

  function listDoNotMentions(request) {
    const req = isPlainObject(request) ? request : {};
    if (!isAuthorized(req)) return { ...denied(), doNotMentions: [], total: 0 };
    try {
      const rows = store.findDoNotMentions({});
      const nowMs = parseTimeSafe(nowIso()) ?? 0;
      const items = (Array.isArray(rows) ? rows : [])
        .filter((row) => {
          if (!row || typeof row !== 'object') return false;
          if (req.state !== undefined && row.state !== req.state) return false;
          if (req.scope !== undefined && row.scope !== req.scope) return false;
          return true;
        })
        .map((row) => ({
          ...row,
          expired: isExpired(row.expiresAt, nowMs),
          activeNow: row.state === 'active' && !row.revokedAt && !isExpired(row.expiresAt, nowMs),
        }));
      return { ok: true, doNotMentions: items, total: items.length };
    } catch (error) {
      return { ...fail(errorCode(error), errorDetail(error)), doNotMentions: [], total: 0 };
    }
  }

  // -----------------------------------------------------------------------
  // Global pause (aw_meta only; control plane itself stays available)
  // -----------------------------------------------------------------------
  function changeGlobal(tx, request, paused) {
    if (request.reason !== undefined && request.reason !== null && typeof request.reason !== 'string') {
      return fail(CONTROL_CODES.INVALID, 'reason must be a string');
    }
    const wasPaused = isGlobalAutoPaused(tx);
    if (wasPaused === paused) return { ok: true, paused, changed: false };
    const at = nowIso();
    const previous = tx.getMeta(GLOBAL_PAUSE_META_KEY);
    tx.setMeta(GLOBAL_PAUSE_META_KEY, paused ? GLOBAL_PAUSED_VALUE : GLOBAL_RUNNING_VALUE);
    auditChange(tx, {
      at,
      action: paused ? CONTROL_AUDIT.GLOBAL_PAUSED : CONTROL_AUDIT.GLOBAL_RESUMED,
      objectType: 'aw_meta',
      objectId: GLOBAL_PAUSE_META_KEY,
      before: { key: GLOBAL_PAUSE_META_KEY, value: previous },
      after: { key: GLOBAL_PAUSE_META_KEY, value: paused ? GLOBAL_PAUSED_VALUE : GLOBAL_RUNNING_VALUE },
      note: `paused=${paused}`,
    });
    return { ok: true, paused, changed: true };
  }

  function pauseGlobal(request) {
    const req = isPlainObject(request) ? request : {};
    if (!isAuthorized(req)) return denied();
    return runControlOperation(req, 'control_global_pause', (tx) => changeGlobal(tx, req, true));
  }

  function resumeGlobal(request) {
    const req = isPlainObject(request) ? request : {};
    if (!isAuthorized(req)) return denied();
    return runControlOperation(req, 'control_global_resume', (tx) => changeGlobal(tx, req, false));
  }

  function setGlobalPaused(request) {
    const req = isPlainObject(request) ? request : {};
    if (typeof req.paused !== 'boolean') {
      return fail(CONTROL_CODES.INVALID, 'paused must be a boolean');
    }
    return req.paused ? pauseGlobal(req) : resumeGlobal(req);
  }

  function globalState(request) {
    const req = isPlainObject(request) ? request : {};
    if (!isAuthorized(req)) return denied();
    try {
      return { ok: true, paused: isGlobalAutoPaused(store) };
    } catch (error) {
      return fail(errorCode(error), errorDetail(error));
    }
  }

  function isGloballyPaused() {
    return isGlobalAutoPaused(store);
  }

  // -----------------------------------------------------------------------
  // Audit list (owner view; append-only rows contain ids / hashes / enum notes)
  // -----------------------------------------------------------------------
  function listAudit(request) {
    const req = isPlainObject(request) ? request : {};
    if (!isAuthorized(req)) return { ...denied(), audits: [], count: 0 };
    try {
      if (typeof store.findAudits !== 'function') {
        return fail(CONTROL_CODES.UNAVAILABLE, 'store has no audit reader');
      }
      const filter = {};
      for (const key of ['objectType', 'objectId', 'action', 'actor', 'policyVersion']) {
        if (req[key] !== undefined) {
          if (typeof req[key] !== 'string') return fail(CONTROL_CODES.INVALID, `${key} must be a string`);
          filter[key] = req[key];
        }
      }
      const limit = normalizeLimit(req.limit, undefined, 1000);
      if (limit !== undefined) filter.limit = limit;
      if (req.orderBy !== undefined) filter.orderBy = req.orderBy;
      if (req.descending !== undefined) filter.descending = req.descending === true;
      const audits = store.findAudits(filter);
      const list = Array.isArray(audits) ? audits : [];
      return { ok: true, audits: list, count: list.length };
    } catch (error) {
      return { ...fail(errorCode(error), errorDetail(error)), audits: [], count: 0 };
    }
  }

  // -----------------------------------------------------------------------
  // M1-07 sensitive cards (owner control surface for the write-before card).
  // Owner auth is checked here; the delegated card service also checks its
  // own channel. Card state lives in aw_meta (sensitive_card.v1:<id>).
  // -----------------------------------------------------------------------
  function listSensitiveCards(request) {
    const req = isPlainObject(request) ? request : {};
    if (!isAuthorized(req)) return { ...denied(), cards: [], total: 0, count: 0 };
    try {
      for (const key of ['status', 'entry']) {
        if (req[key] !== undefined && typeof req[key] !== 'string' && !isListOfStrings(req[key])) {
          return fail(CONTROL_CODES.INVALID, `${key} must be a string or an array of strings`);
        }
      }
      if (req.pending !== undefined && typeof req.pending !== 'boolean') {
        return { ...fail(CONTROL_CODES.INVALID, 'pending must be a boolean'), cards: [], total: 0, count: 0 };
      }
      const cardsService = sensitiveCardsForControl();
      if (!cardsService) {
        return {
          ...fail(CONTROL_CODES.UNAVAILABLE, 'sensitive card service is not wired'),
          cards: [],
          total: 0,
          count: 0,
        };
      }
      const rows = cardsService.listCards(ownerScope === null ? {} : { ownerId: ownerScope });
      const filtered = rows.filter((card) => {
        if (!matchesAny(req.status, card.status)) return false;
        if (!matchesAny(req.entry, card.entry)) return false;
        if (req.pending !== undefined && (card.status === 'pending') !== req.pending) return false;
        return true;
      });
      const limit = normalizeLimit(req.limit, undefined, 500);
      const offset = normalizeLimit(req.offset, 0, 100000);
      const sliced = limit === undefined
        ? filtered.slice(offset)
        : filtered.slice(offset, offset + limit);
      return { ok: true, cards: sliced, total: filtered.length, count: sliced.length };
    } catch (error) {
      return { ...fail(errorCode(error), errorDetail(error)), cards: [], total: 0, count: 0 };
    }
  }

  function getSensitiveCard(request) {
    const req = isPlainObject(request) ? request : {};
    if (!isAuthorized(req)) return denied();
    try {
      const id = isNonEmptyString(req.cardId)
        ? req.cardId
        : (isNonEmptyString(req.id) ? req.id : null);
      if (id === null) return fail(CONTROL_CODES.INVALID, 'cardId must be a non-empty string');
      const cardsService = sensitiveCardsForControl();
      if (!cardsService) return fail(CONTROL_CODES.UNAVAILABLE, 'sensitive card service is not wired');
      const card = cardsService.getCard(
        id,
        ownerScope === null
          ? { channelId: OWNER_DESK }
          : { channelId: OWNER_DESK, ownerId: ownerScope },
      );
      if (!card) return fail(CONTROL_CODES.INVALID, 'sensitive card not found');
      return { ok: true, card };
    } catch (error) {
      return fail(errorCode(error), errorDetail(error));
    }
  }

  /** Re-attach the public card / record after an executeOperation receipt replay. */
  function hydrateSensitiveResult(result, cardsService) {
    if (!isPlainObject(result)) return result;
    const hydrated = { ...result };
    delete hydrated.record;
    let ownedCard = null;
    if (isNonEmptyString(result.cardId)) {
      const card = cardsService.getCard(
        result.cardId,
        ownerScope === null
          ? { channelId: OWNER_DESK }
          : { channelId: OWNER_DESK, ownerId: ownerScope },
      );
      if (card) {
        hydrated.card = card;
        ownedCard = card;
      } else if (ownerScope !== null) {
        // A receipt must never hydrate a card (or its record) belonging to a
        // different owner — the opKey payload is owner-scoped, but keep this
        // filter as defense in depth.
        return {
          ok: false,
          code: CONTROL_CODES.NOT_OWNER,
          cardId: result.cardId,
          detail: 'sensitive card belongs to another owner',
          replayed: result.replayed === true,
        };
      }
    }
    if (isNonEmptyString(result.recordId) && typeof store.getRecord === 'function') {
      // Records have no owner column in M1: ownership is proven by the
      // owner-filtered card's recordId link. Never hydrate a record reached
      // through someone else's receipt.
      const recordAllowed = ownerScope === null
        || (ownedCard !== null && ownedCard.recordId === result.recordId);
      if (recordAllowed) {
        const record = store.getRecord(result.recordId);
        if (record) hydrated.record = record;
      }
    }
    return hydrated;
  }

  function resolveSensitiveCard(request) {
    const req = isPlainObject(request) ? request : {};
    if (!isAuthorized(req)) return denied();
    try {
      const cardsService = sensitiveCardsForControl();
      if (!cardsService) return fail(CONTROL_CODES.UNAVAILABLE, 'sensitive card service is not wired');
      const delegated = {
        ...req,
        cardId: isNonEmptyString(req.cardId) ? req.cardId : req.id,
        // Owner auth was just checked here using the injected Session Gate;
        // pass the owner channel so the card service's default channel check
        // also holds when no authorize callback was injected into it.
        channelId: OWNER_DESK,
        ...(ownerScope === null ? {} : { ownerId: ownerScope }),
      };
      // Owner preflight BEFORE touching the idempotency envelope: an owner may
      // only resolve a card visible in its own owner-filtered card list. This
      // rejects a cross-owner resolve even if a same-opKey receipt exists.
      if (ownerScope !== null) {
        if (!isNonEmptyString(delegated.cardId)) {
          return fail(CONTROL_CODES.INVALID, 'cardId must be a non-empty string');
        }
        const ownedCards = cardsService.listCards({ ownerId: ownerScope });
        if (!ownedCards.some((card) => card.id === delegated.cardId)) {
          return fail(CONTROL_CODES.NOT_OWNER, 'sensitive card belongs to another owner');
        }
      }
      // Optional opKey (all other control writes require one): when supplied,
      // wrap the whole transition in the store's idempotency envelope so the
      // same opKey+payload replays the receipt instead of hitting CARD_SETTLED
      // on a retry. Without opKey, the card state machine still prevents any
      // second write (CARD_SETTLED).
      if (isNonEmptyString(req.opKey)) {
        // Do NOT cache recoverable failures (global pause → NOT_OWNER,
        // transient infra → UNAVAILABLE) under the opKey: throwing inside the
        // executeOperation callback rolls the receipt back, and the same
        // opKey can succeed after resume / retry.
        let transientFailure = null;
        let outcome;
        try {
          outcome = store.executeOperation(
            {
              opKey: req.opKey,
              method: 'control_resolve_sensitive_card',
              // The payload carries the owner scope (plus the caller's
              // sessionId/context/cardId/action already in payloadOf(req)).
              // Two owners using the same opKey can never share a receipt:
              // the second one gets STALE / NOT_OWNER instead of a replay.
              payload: { ...payloadOf(req), ownerId: ownerScope },
            },
            () => {
              const result = cardsService.resolve(delegated);
              if (
                result
                && result.ok !== true
                && (result.code === CONTROL_CODES.NOT_OWNER
                  || result.code === CONTROL_CODES.UNAVAILABLE)
              ) {
                transientFailure = result;
                throw new MemoryRuleError(
                  result.code,
                  result.detail ?? 'transient sensitive-card resolve failure',
                );
              }
              return result;
            },
          );
        } catch (error) {
          if (transientFailure !== null) return { ...transientFailure, replayed: false };
          throw error;
        }
        if (isThenable(outcome)) {
          throw new MemoryRuleError('INVALID', 'store.executeOperation must be synchronous');
        }
        if (!isPlainObject(outcome) || !hasOwn(outcome, 'result')) {
          throw new MemoryRuleError(
            'UNAVAILABLE',
            'store.executeOperation must return {replayed, result}',
          );
        }
        return {
          ...hydrateSensitiveResult(outcome.result, cardsService),
          replayed: outcome.replayed === true,
        };
      }
      return cardsService.resolve(delegated);
    } catch (error) {
      return fail(errorCode(error), errorDetail(error));
    }
  }

  const service = {
    list,
    search,
    get: recordView,
    getRecord: recordView,
    pauseRecord,
    pause: pauseRecord,
    resumeRecord,
    resume: resumeRecord,
    pinRecord,
    pin: pinRecord,
    unpinRecord,
    unpin: unpinRecord,
    listSafetyNotices,
    anchorSafetyNotices: listSafetyNotices,
    safetyNoticeList: listSafetyNotices,
    acknowledgeSafetyNotice,
    ackSafetyNotice: acknowledgeSafetyNotice,
    safetyNoticeAck: acknowledgeSafetyNotice,
    revokeSafetyNotice,
    safetyNoticeRevoke: revokeSafetyNotice,
    deleteRecord,
    forget: deleteRecord,
    delete: deleteRecord,
    retractRecord,
    retract: retractRecord,
    whyRemembered,
    why_remembered: whyRemembered,
    listDoNotMentions,
    doNotMentionList: listDoNotMentions,
    do_not_mention_list: listDoNotMentions,
    addDoNotMention,
    doNotMentionAdd: addDoNotMention,
    do_not_mention_add: addDoNotMention,
    revokeDoNotMention,
    doNotMentionRevoke: revokeDoNotMention,
    do_not_mention_revoke: revokeDoNotMention,
    pauseGlobal,
    resumeGlobal,
    globalPause: pauseGlobal,
    globalResume: resumeGlobal,
    pauseAll: pauseGlobal,
    resumeAll: resumeGlobal,
    setGlobalPaused,
    globalState,
    isGloballyPaused,
    listAudit,
    auditLog: listAudit,
    listSensitiveCards,
    list_sensitive_cards: listSensitiveCards,
    sensitiveCardList: listSensitiveCards,
    getSensitiveCard,
    get_sensitive_card: getSensitiveCard,
    sensitiveCardGet: getSensitiveCard,
    resolveSensitiveCard,
    resolve_sensitive_card: resolveSensitiveCard,
    sensitiveCardResolve: resolveSensitiveCard,
  };

  return service;
}
