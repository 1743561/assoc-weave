/**
 * M15 gap — Evidence lifecycle (evidence retract / stale / restore-by-review).
 *
 * Gate G4 原文: "证据 retract 后相关引用不能再作依据，索引 / 状态重算且审计可追"
 * (架构验收 4 后半). 在此之前全 src 只有 Repository.updateEvidence 原语:
 * 没有证据级入口, 也从不重算 record 的 confidence / state. 本服务补这个缺口。
 *
 * 设计依据 (只读, 不新增设计决策):
 *  - 架构 Evidence Ledger: Evidence 有 active / stale / retracted 三态, 原文
 *    immutable, 只有 snapshot_verified 算核实外部证据。
 *  - 设计 §4 "删除与派生链": retract 保留来路与版本链; forget 才抹正文。
 *    retract 不删 fm_evidence / fm_record_evidence, 不改 quote / url / hash /
 *    supersedes 链, 不写 belief (全库本就没有 belief 表), 不写 fm_touch。
 *  - 设计 §4.1 / M1-08: confidence 由服务端按当前证据重算; attested_by_her
 *    与自引永不抬到 active; active 需要 snapshot_verified 且过阈值 0.7.
 *  - 设计 §3.2: MemoryRecord.state 只有 provisional ↔ active 互转, 没有
 *    "只有 retract 证据才能把 record 升 active" 的规则; 本服务因此对被撤回
 *    影响的 record 只降不升 (provisional 保持 provisional); 只有显式
 *    restoreEvidence / 重审才重新按证据资格判断, 且仍由 computeConfidence
 *    的 activeEligible 把关 (attested-only 永远不够).
 *
 * 状态机 (evidence.state):
 *   active    -> retracted    retractEvidence
 *   stale     -> retracted    retractEvidence
 *   active    -> stale        markEvidenceStale
 *   retracted -> active       restoreEvidence (显式复核: actor + reason/reviewRef)
 *   stale     -> active       restoreEvidence (同上)
 *   同状态重复调用            幂等 no-op (changed=false, 不写第二条 audit)
 *   其他转换                   INVALID (不写任何行)
 *
 * 每次真实状态迁移, 在同一个 Repository 事务内:
 *   1. update fm_evidence (state, updatedAt); 原文/哈希/supersedes 全不动。
 *   2. 写 fm_audit (actor=actor, at=provider now, action, before/after hash,
 *      note 带 from/to/reason/reasonHash; reason 截断到 400 字)。
 *   3. 找所有通过 fm_record_evidence 引用它的 record (真 join, 没有就用
 *      findRecords + listRecordEvidence 的兼容回退), 对 active/provisional
 *      的 record 用 SAME computeConfidence + 当前证据 (含刚改 state 的行) 重算。
 *      - 当前 active 若 activeEligible=false -> 降 provisional, 并写新
 *        confidence; 当前 provisional 永不因 retract 被升 active。
 *      - 若 computeConfidence 抛错 / 返回非法 -> fail closed: active 降
 *        provisional (confidence 保持旧值), 绝不静默保持 active。
 *      - 受影响的 provisional record 的 confidence 也按当前证据更新。
 *      - 仅改 state/confidence/updatedAt; lastTouchedAt/touchCount/
 *        curiosityState 等 touch 字段、gist/herWords 一字不改, 不写 fm_touch。
 *      - 每个有变化的 record 另写一条 actor='provider' 的
 *        record_confidence_recomputed 审计 (note 带 evidenceId/from/to/confidence)。
 *      - disputed 也重算 confidence / activeEligible, 但 state 仍保持 disputed
 *        (它必须由 Contradiction resolution 离开; 提前改 state 会让 resolve 的
 *        "all records disputed" 检查永久拒掉). resolve 恢复前必须用同一资格
 *        重算 (evaluateRecordEligibility): 不够 active 的钳到 provisional.
 *        expired / superseded / retracted / forgotten 不动 state 与 confidence
 *        (不能靠证据撤回复活)。anchor record 用 anchor 规则重算 (它的可信来自
 *        ownerConfirmed, 本就不依赖 evidence)。
 *   4. restoreEvidence 的重审会对 active/provisional record 用 allowActive:true
 *      的同一资格判断: snapshot_verified 够格才回 active; attested-only 只回
 *      provisional。restore 不是"把旧状态无条件写回"。
 *
 * 调用形态 (两种都支持, positional 是 gate 任务的签名):
 *   service.retractEvidence(evidenceId, actor, reason, options?)
 *   service.retractEvidence({ evidenceId, actor, reason, opKey?, channelId?,
 *                             reviewed?, reviewRef? })
 *   service.markEvidenceStale(...), service.restoreEvidence(...) 同理;
 *   restoreEvidence 的别名 reviewEvidence / reReviewEvidence.
 *   actor: 'owner' | 'her' (owner:desk 视为 owner). 'provider' 不是可撤证据的
 *   主体 (设计: 她或主人; provider 只能时间派生), 返回 NOT_OWNER。
 *   channelId 若提供必须是 owner:desk; 也可注入 authorize(req) 做额外权限判断。
 *   reason 必填 (审计的 "原因"); restore 还接受 reviewed=true / reviewRef.
 *   opKey 可选: 提供时走 Repository.executeOperation (同 key 同 payload 回放,
 *   不同 payload -> STALE, 失败回滚不占 key)。不提供时用单事务 + 状态幂等:
 *   重复 retract 是 no-op, 不增审计。所有行为 (无论有无 opKey) 都是幂等的。
 *
 * 返回 (扁平 Result):
 *   成功 { ok:true, evidenceId, actor, state, previousState, changed,
 *          recordIds, changedRecordIds, recordChanges:[{recordId, previousState,
 *          state, previousConfidence, confidence, changed, recomputed}],
 *          auditIds, evidence: <hydrated Evidence>, records: [<hydrated records>],
 *          replayed }
 *   失败 { ok:false, code:'INVALID'|'NOT_OWNER'|'STALE'|'UNAVAILABLE',
 *          detail, replayed:false } —— 失败不写 evidence/audit/idempotency。
 *
 * 本服务不接 provider/handle (本波其他 builder 在改), 不改 write-service /
 * confidence / inquiry-service; 只新增 Repository.listRecordsForEvidence 读法。
 */

import { createHash, randomUUID } from 'node:crypto';

import { POLICY_VERSION } from '../core/constants.mjs';
import { MemoryRuleError } from '../core/errors.mjs';
import { stableStringify } from '../core/idempotency.mjs';
import { toIsoTime } from '../core/time.mjs';
import { computeConfidence } from './confidence.mjs';

export const EVIDENCE_LIFECYCLE_STATES = Object.freeze(['active', 'stale', 'retracted']);

export const EVIDENCE_LIFECYCLE_ACTORS = Object.freeze(['owner', 'her']);

export const EVIDENCE_LIFECYCLE_AUDIT = Object.freeze({
  EVIDENCE_RETRACTED: 'evidence_retracted',
  EVIDENCE_MARKED_STALE: 'evidence_marked_stale',
  EVIDENCE_RESTORED: 'evidence_restored',
  RECORD_CONFIDENCE_RECOMPUTED: 'record_confidence_recomputed',
});

export const EVIDENCE_LIFECYCLE_METHOD = Object.freeze({
  RETRACT: 'evidence_retract',
  STALE: 'evidence_stale',
  RESTORE: 'evidence_restore',
});

export const EVIDENCE_LIFECYCLE_CODES = Object.freeze({
  INVALID: 'INVALID',
  NOT_OWNER: 'NOT_OWNER',
  STALE: 'STALE',
  UNAVAILABLE: 'UNAVAILABLE',
});

/** Allowed transition source states for each target state. */
const TRANSITIONS = Object.freeze({
  retracted: Object.freeze(['active', 'stale']),
  stale: Object.freeze(['active']),
  active: Object.freeze(['retracted', 'stale']),
});

const TARGET_AUDIT = Object.freeze({
  retracted: EVIDENCE_LIFECYCLE_AUDIT.EVIDENCE_RETRACTED,
  stale: EVIDENCE_LIFECYCLE_AUDIT.EVIDENCE_MARKED_STALE,
  active: EVIDENCE_LIFECYCLE_AUDIT.EVIDENCE_RESTORED,
});

const PASSTHROUGH_CODES = new Set(['INVALID', 'NOT_OWNER', 'STALE', 'UNAVAILABLE']);
/**
 * Records whose confidence / eligibility is re-evaluated from current evidence.
 * `disputed` is included, but its state never changes here (Contradiction owns
 * that transition); its confidence is refreshed and its eligibility recorded
 * so resolve cannot blindly restore active from the opening audit.
 */
const RECOMPUTABLE_RECORD_STATES = new Set(['active', 'provisional', 'disputed']);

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

function sha256(value) {
  return createHash('sha256').update(stableStringify(value)).digest('hex');
}

/** Keep the audit note bounded; the hash below always covers the full reason. */
function boundedReason(reason) {
  const oneLine = String(reason).replace(/\s+/g, ' ').trim();
  return oneLine.length > 400 ? `${oneLine.slice(0, 400)}…` : oneLine;
}

/** `owner` and `her` are the two Evidence Ledger retract actors in the design. */
function normalizeActor(raw) {
  if (raw === 'owner' || raw === 'owner:desk') return 'owner';
  if (raw === 'her') return 'her';
  return null;
}

/**
 * Accept both the positional gate signature
 *   (evidenceId, actor, reason, options?)
 * and a request object ({evidenceId, actor, reason, opKey?, ...}).
 */
function normalizeRequest(args) {
  const [first, second, third, fourth] = args;
  if (isPlainObject(first)) return { ...first };
  const request = { evidenceId: first, actor: second, reason: third };
  if (isPlainObject(fourth)) Object.assign(request, fourth);
  return request;
}

function payloadOf(request) {
  const { opKey: _opKey, ...payload } = request;
  return payload;
}

/**
 * Pure helper shared with Contradiction / Consolidate resolution.
 *
 * Re-evaluate one record's evidence-based confidence and active eligibility
 * from its CURRENT linked Evidence rows. It never reads `confidenceAfter`, and
 * it never persists anything. `record.state` is deliberately NOT an input to
 * the confidence decision: callers use the returned `activeEligible` before
 * writing a restored state. Only snapshot_verified evidence (threshold 0.7 by
 * default) can make active eligible; attested_by_her gets `activeEligible:false`.
 *
 * `disputed` is not passed as a disputed-context flag: we want the raw
 * evidence eligibility so resolve can decide whether restoring active is legal.
 * Callers that want the pure function may pass `activeThreshold` (default
 * computeConfidence's 0.7) and/or a `confidencePolicy` with the same shape.
 * A policy failure throws; callers must treat that as not eligible (fail
 * closed -> provisional).
 *
 * @param {object} record MemoryRecord (entry / anchor fields are read)
 * @param {Array<object>} evidenceRows current linked Evidence rows
 * @param {{ now?: unknown, activeThreshold?: number,
 *           confidencePolicy?: Function }} [options]
 * @returns {{ entry: string, confidence: number, activeEligible: boolean,
 *             eligibleStates: string[], recommendedState: string|null,
 *             result: object }}
 */
export function evaluateRecordEligibility(record, evidenceRows, options = {}) {
  if (!isPlainObject(record)) {
    throw new MemoryRuleError('INVALID', 'evaluateRecordEligibility: record must be an object');
  }
  if (!Array.isArray(evidenceRows)) {
    throw new MemoryRuleError('INVALID', 'evaluateRecordEligibility: evidenceRows must be an array');
  }
  const opts = options ?? {};
  if (opts.confidencePolicy !== undefined && typeof opts.confidencePolicy !== 'function') {
    throw new MemoryRuleError('INVALID', 'evaluateRecordEligibility: confidencePolicy must be a function');
  }
  if (
    opts.activeThreshold !== undefined
    && (typeof opts.activeThreshold !== 'number'
      || !Number.isFinite(opts.activeThreshold)
      || opts.activeThreshold < 0
      || opts.activeThreshold > 1)
  ) {
    throw new MemoryRuleError('INVALID', 'evaluateRecordEligibility: activeThreshold must be in [0,1]');
  }
  const entry = record.entry === 'anchor' ? 'anchor' : 'curiosity';
  const context = { entry, allowActive: true };
  if (opts.now !== undefined) context.now = opts.now;
  if (entry === 'anchor') {
    context.anchorKind = record.anchorKind;
    context.anchorSourceRef = record.anchorSourceRef;
    context.ownerConfirmed = record.ownerConfirmed;
    context.reviewAt = record.reviewAt;
  }
  if (opts.activeThreshold !== undefined) context.activeThreshold = opts.activeThreshold;
  const policy = opts.confidencePolicy ?? computeConfidence;
  const result = policy(evidenceRows, context);
  if (isThenable(result) || !isPlainObject(result)) {
    throw new MemoryRuleError('UNAVAILABLE', 'evaluateRecordEligibility: policy returned no object');
  }
  if (
    typeof result.confidence !== 'number'
    || !Number.isFinite(result.confidence)
    || result.confidence < 0
    || result.confidence > 1
  ) {
    throw new MemoryRuleError('UNAVAILABLE', 'evaluateRecordEligibility: policy confidence is not in [0,1]');
  }
  const eligibleStates = Array.isArray(result.eligibleStates) ? [...result.eligibleStates] : [];
  return {
    entry,
    confidence: result.confidence,
    activeEligible: result.activeEligible === true && eligibleStates.includes('active'),
    eligibleStates,
    recommendedState: result.recommendedState ?? result.state ?? null,
    result,
  };
}

/**
 * @param {{
 *   repository?: object, store?: object,
 *   now?: unknown | (() => unknown),
 *   newId?: (prefix: string) => string,
 *   policyVersion?: string,
 *   authorize?: (request: object) => boolean | { allowed: boolean },
 *   isEnabled?: () => boolean,
 *   activeThreshold?: number,
 *   confidencePolicy?: Function,
 * }} [options]
 */
export function createEvidenceLifecycleService(options = {}) {
  const opts = options ?? {};
  const repository = opts.repository ?? opts.store ?? null;
  if (
    repository === null
    || typeof repository !== 'object'
    || typeof repository.transaction !== 'function'
    || typeof repository.getEvidence !== 'function'
  ) {
    throw new MemoryRuleError(
      'INVALID',
      'createEvidenceLifecycleService: repository with transaction/getEvidence is required',
    );
  }
  if (opts.authorize !== undefined && typeof opts.authorize !== 'function') {
    throw new MemoryRuleError('INVALID', 'createEvidenceLifecycleService: authorize must be a function');
  }
  if (opts.now !== undefined && typeof opts.now !== 'function') {
    // A fixed Time is allowed the same way write-service allows nowOption.
    try {
      toIsoTime(opts.now, 'now');
    } catch {
      throw new MemoryRuleError('INVALID', 'createEvidenceLifecycleService: now must be a Time or function');
    }
  }
  if (
    opts.activeThreshold !== undefined
    && (typeof opts.activeThreshold !== 'number'
      || !Number.isFinite(opts.activeThreshold)
      || opts.activeThreshold < 0
      || opts.activeThreshold > 1)
  ) {
    throw new MemoryRuleError('INVALID', 'createEvidenceLifecycleService: activeThreshold must be in [0,1]');
  }

  const nowOption = opts.now;
  const policyVersion = opts.policyVersion ?? POLICY_VERSION;
  const idFactory = opts.newId ?? ((prefix) => `${prefix}_${randomUUID()}`);
  const authorization = opts.authorize ?? null;
  const confidencePolicy = opts.confidencePolicy ?? computeConfidence;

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

  /** Same authorize shape as recall: true / {allowed:true}; then channel gate. */
  function isAuthorized(request) {
    try {
      if (typeof opts.isEnabled === 'function' && !opts.isEnabled()) return false;
      const channelId = isPlainObject(request.context) && request.context.channelId !== undefined
        ? request.context.channelId
        : request.channelId;
      if (channelId !== undefined && channelId !== null && channelId !== 'owner:desk') return false;
      if (authorization !== null) {
        const verdict = authorization(request);
        if (isThenable(verdict)) return false;
        if (verdict === true) return true;
        return Boolean(verdict && typeof verdict === 'object' && verdict.allowed === true);
      }
      return true;
    } catch {
      return false;
    }
  }

  function insertAudit(tx, {
    at, actor, action, objectType, objectId, before, after, note,
  }) {
    const id = nextId('audit');
    tx.insertAudit({
      id,
      at,
      actor,
      action,
      objectType,
      objectId,
      beforeHash: before === null || before === undefined ? null : sha256(before),
      afterHash: after === null || after === undefined ? null : sha256(after),
      policyVersion,
      note: note ?? null,
    });
    return id;
  }

  function linkedRecordsForEvidence(tx, evidenceId) {
    if (typeof tx.listRecordsForEvidence === 'function') {
      const rows = tx.listRecordsForEvidence(evidenceId);
      return Array.isArray(rows) ? rows : [];
    }
    // Compatibility for small test fakes without the join helper.
    if (typeof tx.findRecords !== 'function' || typeof tx.listRecordEvidence !== 'function') {
      return [];
    }
    const all = tx.findRecords({});
    return (Array.isArray(all) ? all : []).filter((record) => {
      const ids = tx.listRecordEvidence(record.id);
      return Array.isArray(ids) && ids.includes(evidenceId);
    });
  }

  /**
   * Recompute one linked record from the CURRENT evidence rows (the evidence's
   * new state is already committed inside this transaction). `disputed` rows
   * get their confidence/eligibility refreshed but keep state='disputed'
   * (Contradiction resolution owns that transition and MUST call
   * evaluateRecordEligibility before restoring active). A retract can only
   * downgrade; a restore may re-promote a provisional record only when the
   * server-side eligibility check says active is earned (snapshot_verified and
   * threshold; attested-only never).
   */
  function recomputeRecord(tx, record, at, {
    allowPromotion, evidenceId, triggerAction, byActor,
  }) {
    const before = record;
    const previousState = record.state;
    const previousConfidence = record.confidence;
    const change = {
      recordId: record.id,
      previousState,
      state: previousState,
      previousConfidence,
      confidence: previousConfidence,
      changed: false,
      recomputed: false,
    };
    if (!RECOMPUTABLE_RECORD_STATES.has(previousState)) return change;

    const evidenceRows = typeof tx.listEvidenceForRecord === 'function'
      ? tx.listEvidenceForRecord(record.id)
      : [];
    let evaluation = null;
    try {
      evaluation = evaluateRecordEligibility(record, Array.isArray(evidenceRows) ? evidenceRows : [], {
        now: at,
        ...(opts.activeThreshold === undefined ? {} : { activeThreshold: opts.activeThreshold }),
        confidencePolicy,
      });
    } catch {
      evaluation = null; // fail closed below
    }
    let validResult = false;
    let eligible = false;
    let nextConfidence = previousConfidence;
    if (evaluation !== null) {
      validResult = true;
      nextConfidence = evaluation.confidence;
      eligible = evaluation.activeEligible;
    }

    let nextState = previousState;
    if (!validResult) {
      // Never silently keep an active record active when eligibility cannot be
      // computed during a withdrawal. (Confidence is left as the last known
      // value; the state move is the fail-closed part.)
      if (previousState === 'active') nextState = 'provisional';
    } else if (previousState === 'active' && !eligible) {
      nextState = 'provisional';
    } else if (allowPromotion && previousState === 'provisional' && eligible) {
      nextState = 'active';
    }

    change.recomputed = validResult;
    change.state = nextState;
    change.confidence = nextConfidence;
    change.changed = nextState !== previousState || nextConfidence !== previousConfidence;
    if (!change.changed) return change;

    const updated = tx.updateRecord(record.id, {
      state: nextState,
      confidence: nextConfidence,
      updatedAt: at,
    });
    change.state = updated.state;
    change.confidence = updated.confidence;
    const auditId = insertAudit(tx, {
      at,
      actor: 'provider',
      action: EVIDENCE_LIFECYCLE_AUDIT.RECORD_CONFIDENCE_RECOMPUTED,
      objectType: 'fm_record',
      objectId: record.id,
      before,
      after: updated,
      note: `trigger=${triggerAction};evidenceId=${evidenceId};by=${byActor};`
        + `from=${previousState};to=${nextState};`
        + `confidence=${previousConfidence}->${nextConfidence};`
        + `recomputed=${validResult};eligible=${eligible}`,
    });
    change.auditId = auditId;
    return change;
  }

  function hydrateResult(result) {
    if (!isPlainObject(result) || result.ok !== true || !isNonEmptyString(result.evidenceId)) {
      return result;
    }
    const evidence = repository.getEvidence(result.evidenceId);
    if (!evidence) {
      throw new MemoryRuleError('UNAVAILABLE', 'evidence missing after evidence-lifecycle commit');
    }
    const recordIds = Array.isArray(result.recordIds) ? result.recordIds : [];
    const records = [];
    for (const recordId of recordIds) {
      let record = null;
      if (typeof repository.getRecordWithEvidence === 'function') {
        record = repository.getRecordWithEvidence(recordId);
      } else if (typeof repository.getRecord === 'function') {
        record = repository.getRecord(recordId);
      }
      if (record) records.push(record);
    }
    return { ...result, evidence, records };
  }

  function runOperation(request, method, perform, hydrate) {
    const outcome = (() => {
      const hasOpKey = request.opKey !== undefined && request.opKey !== null;
      if (!hasOpKey) {
        return {
          replayed: false,
          result: repository.transaction((tx) => perform(tx, request)),
        };
      }
      if (!isNonEmptyString(request.opKey)) {
        throw new MemoryRuleError('INVALID', 'opKey must be a non-empty string when provided');
      }
      const executed = repository.executeOperation(
        {
          opKey: request.opKey,
          method,
          payload: payloadOf(request),
          // The receipt is only ids / enums / numbers / booleans and
          // before-after confidence values; it has no body text. Keep the
          // useful recordChanges detail (the default projection would drop
          // previousState / previousConfidence).
          summarizeResult: (value) => value,
        },
        (tx) => perform(tx, request),
      );
      if (isThenable(executed)) {
        throw new MemoryRuleError('UNAVAILABLE', 'repository.executeOperation must be synchronous');
      }
      if (!isPlainObject(executed) || !isPlainObject(executed.result)) {
        throw new MemoryRuleError('UNAVAILABLE', 'repository.executeOperation returned no result');
      }
      return executed;
    })();
    const publicResult = typeof hydrate === 'function' ? hydrate(outcome.result) : outcome.result;
    if (!isPlainObject(publicResult)) {
      throw new MemoryRuleError('UNAVAILABLE', 'evidence-lifecycle hydration returned no object');
    }
    return { ...publicResult, replayed: outcome.replayed === true };
  }

  /** Validate the actor/channel/args shared by all three transitions. */
  function prepare(rawRequest) {
    if (!isPlainObject(rawRequest)) return { failure: fail('INVALID', 'request must be an object') };
    const request = { ...rawRequest };
    if (!isNonEmptyString(request.evidenceId)) {
      return { failure: fail('INVALID', 'evidenceId must be a non-blank string') };
    }
    if (request.actor === undefined || request.actor === null) {
      return { failure: fail('INVALID', 'actor is required (owner or her)') };
    }
    if (typeof request.actor !== 'string' || request.actor.trim().length === 0) {
      return { failure: fail('INVALID', 'actor must be a non-blank string') };
    }
    const actor = normalizeActor(request.actor);
    if (actor === null) {
      return {
        failure: fail(
          'NOT_OWNER',
          'only owner or her may retract / stale / restore evidence (provider is not an actor here)',
        ),
      };
    }
    request.actor = actor;
    if (!isNonEmptyString(request.reason)) {
      return { failure: fail('INVALID', 'reason must be a non-blank string (audit reason)') };
    }
    if (request.opKey !== undefined && request.opKey !== null && !isNonEmptyString(request.opKey)) {
      return { failure: fail('INVALID', 'opKey must be a non-blank string when provided') };
    }
    if (request.reviewed !== undefined && typeof request.reviewed !== 'boolean') {
      return { failure: fail('INVALID', 'reviewed must be a boolean when provided') };
    }
    if (
      request.reviewRef !== undefined
      && request.reviewRef !== null
      && typeof request.reviewRef !== 'string'
    ) {
      return { failure: fail('INVALID', 'reviewRef must be a string when provided') };
    }
    if (!isAuthorized(request)) {
      return {
        failure: fail(
          'NOT_OWNER',
          'evidence lifecycle is owner:desk-only (channelId) or was denied by authorize',
        ),
      };
    }
    return { request };
  }

  function transitionNote(from, to, reason, extra = '') {
    return `from=${from};to=${to};reason=${boundedReason(reason)};`
      + `reasonHash=${sha256(reason)}${extra}`;
  }

  /** One shared transaction body for retract / stale / restore. */
  function applyTransition(tx, request, targetState) {
    const at = nowIso();
    const evidence = tx.getEvidence(request.evidenceId);
    if (!evidence) {
      throw new MemoryRuleError('INVALID', `evidence ${JSON.stringify(request.evidenceId)} does not exist`);
    }
    const from = evidence.state;
    if (from === targetState) {
      return {
        ok: true,
        evidenceId: request.evidenceId,
        actor: request.actor,
        state: targetState,
        previousState: from,
        changed: false,
        recordIds: [],
        changedRecordIds: [],
        recordChanges: [],
        auditIds: [],
      };
    }
    const allowedFrom = TRANSITIONS[targetState] ?? [];
    if (!allowedFrom.includes(from)) {
      throw new MemoryRuleError(
        'INVALID',
        `evidence state ${JSON.stringify(from)} cannot transition to ${JSON.stringify(targetState)}`,
      );
    }
    if (targetState === 'active') {
      const hasReviewSignal = request.reviewed === true
        || isNonEmptyString(request.reviewRef)
        || isNonEmptyString(request.reason);
      if (!hasReviewSignal) {
        throw new MemoryRuleError(
          'INVALID',
          'restore requires an explicit re-review signal: reviewed=true, reviewRef or reason',
        );
      }
    }

    const updated = tx.updateEvidence(request.evidenceId, { state: targetState, updatedAt: at });
    if (!updated) {
      throw new MemoryRuleError('UNAVAILABLE', 'evidence update returned no row');
    }
    const action = TARGET_AUDIT[targetState];
    const evidenceAuditId = insertAudit(tx, {
      at,
      actor: request.actor,
      action,
      objectType: 'fm_evidence',
      objectId: request.evidenceId,
      before: evidence,
      after: updated,
      note: transitionNote(from, targetState, request.reason),
    });

    const records = linkedRecordsForEvidence(tx, request.evidenceId);
    const recordChanges = records.map((record) => recomputeRecord(tx, record, at, {
      allowPromotion: targetState === 'active',
      evidenceId: request.evidenceId,
      triggerAction: action,
      byActor: request.actor,
    }));
    const recordIds = recordChanges.map((change) => change.recordId);
    const changedRecordIds = recordChanges
      .filter((change) => change.changed)
      .map((change) => change.recordId);
    const auditIds = [
      evidenceAuditId,
      ...recordChanges
        .map((change) => change.auditId)
        .filter((id) => typeof id === 'string' && id.length > 0),
    ];
    // Do not persist the internal auditId inside recordChanges twice in a
    // way that leaks body text (ids are safe). Keep the shape small.
    const publicChanges = recordChanges.map((change) => ({
      recordId: change.recordId,
      previousState: change.previousState,
      state: change.state,
      previousConfidence: change.previousConfidence,
      confidence: change.confidence,
      changed: change.changed,
      recomputed: change.recomputed,
    }));
    return {
      ok: true,
      evidenceId: request.evidenceId,
      actor: request.actor,
      state: targetState,
      previousState: from,
      changed: true,
      recordIds,
      changedRecordIds,
      recordChanges: publicChanges,
      auditIds,
    };
  }

  function mapError(error) {
    let rawCode = typeof error?.code === 'string' && error.code.length > 0 ? error.code : null;
    if (rawCode === 'OPKEY_CONFLICT') rawCode = 'STALE';
    const code = rawCode !== null && PASSTHROUGH_CODES.has(rawCode) ? rawCode : 'UNAVAILABLE';
    return { ok: false, code, detail: error?.message ?? String(error), replayed: false };
  }

  function invoke(rawRequest, method, targetState, hydrate) {
    const prepared = prepare(rawRequest);
    if (prepared.failure) return { ...prepared.failure, replayed: false };
    try {
      return runOperation(
        prepared.request,
        method,
        (tx, request) => applyTransition(tx, request, targetState),
        hydrate,
      );
    } catch (error) {
      return mapError(error);
    }
  }

  function retractEvidence(...args) {
    return invoke(
      normalizeRequest(args),
      EVIDENCE_LIFECYCLE_METHOD.RETRACT,
      'retracted',
      hydrateResult,
    );
  }

  function markEvidenceStale(...args) {
    return invoke(
      normalizeRequest(args),
      EVIDENCE_LIFECYCLE_METHOD.STALE,
      'stale',
      hydrateResult,
    );
  }

  function restoreEvidence(...args) {
    return invoke(
      normalizeRequest(args),
      EVIDENCE_LIFECYCLE_METHOD.RESTORE,
      'active',
      hydrateResult,
    );
  }

  return {
    retractEvidence,
    retract: retractEvidence,
    markEvidenceStale,
    markStale: markEvidenceStale,
    restoreEvidence,
    restore: restoreEvidence,
    reviewEvidence: restoreEvidence,
    reReviewEvidence: restoreEvidence,
  };
}
