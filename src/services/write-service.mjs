/**
 * M1-04 — Write Gate + Anchor Gate + appraise_and_commit (service layer).
 *
 * 依据 (design v1.1):
 *  - §2 I1: 好奇入口唯一门是 `curious === true` 且 `herWords` 非空；`decision`
 *    不否决已过门的写入，只有 `commit` 才采纳 candidate。
 *  - §2 A1 / §4.7: anchor 是独立入口，不要求 curious，不写 belief，不进 14/28。
 *  - §4.3 / §6: Appraisal 与审计无论 curious 真假 / herWords 是否为空都留档；
 *    Write Gate 只拦长期对象 (MemoryRecord)。`inquiryId?` 可空。
 *  - §6: confidence 由服务端算，入参不接受 `confidence` / `confidenceAfter`。
 *
 * 这一层是纯编排 (gate → appraisal → record → state → audit)，不直接开库。
 * 所有持久化与 opKey 幂等由注入的 `store` port 完成。
 * M1-06 全局暂停：store 有 getMeta 且 am_meta 'control.global_paused' = '1' 时，
 * runOperation 在占 opKey 前返回 NOT_OWNER，不写任何行；控制面不走这里。
 *
 * ---------------------------------------------------------------------------
 * store port (与 src/storage/repository.mjs 的 Repository 同名同形)
 * ---------------------------------------------------------------------------
 * 每个方法都是同步的，回调也必须同步返回 (Repository.executeOperation 在
 * BEGIN IMMEDIATE 里运行 fn，返回 Promise 会被判 INVALID 并回滚)。
 *
 *   executeOperation({opKey, method, payload}, fn) -> {replayed:boolean, result}
 *     同 opKey + 同 method + 同 canonical payload → 直接回放旧 result，不再调 fn。
 *     同 opKey 换了 method / payload → 抛 MemoryRuleError，code='STALE' (cause
 *     OPKEY_CONFLICT)；本层把旧的 OPKEY_CONFLICT 也归一成 STALE。
 *     fn 抛错 → 整个事务 (含占位) 回滚并原样抛出。
 *     result 只是 safe receipt（id / code / flag），首次和回放都是；本层在
 *     executeOperation 返回后用 canonical getter 重新加载公开结果。
 *   findLiveQuestionByInterest({herWords, whyInteresting}) -> Question | null
 *     live = state 为 open / in_check (与 partial unique index 的口径一致)。
 *   getQuestion(id) -> Question | null
 *   getInterest(id) -> Interest | null
 *   getInquiry(id) -> Inquiry | null
 *   insertInterest(interest) -> Interest
 *   insertQuestion(question) -> Question
 *   updateQuestion(id, patch) -> Question | null
 *   updateInterest(id, patch) -> Interest | null
 *   insertAppraisal(appraisal) -> Appraisal
 *   getAppraisal(id) -> Appraisal | null
 *   updateAppraisal(id, patch) -> Appraisal | null
 *   listEvidenceForQuestion(questionId) -> Evidence[]   (所有 state，由本层过滤 active)
 *   insertRecord(record) -> MemoryRecord
 *   getRecordWithEvidence(recordId) -> MemoryRecord & {evidenceIds} | null
 *     (或 getRecord(id) + listRecordEvidence(id))
 *   linkRecordEvidence(recordId, evidenceIds) -> string[]
 *   insertAudit(audit) -> Audit
 *   getEncounter(id) -> Encounter | null        (origin=encounter 必须存在)
 *   updateEncounter(id, patch) -> Encounter | null
 *
 * 行对象一律用 design / migration 里的 camelCase 字段名。传给 insert* 的
 * 对象必须带齐该表所有 NOT NULL 列 (时间也是调用方给，仓储不补 now)。
 * `evidenceIds` 不是 am_record 的列：本层先 insertRecord，再
 * linkRecordEvidence 写 am_record_evidence，返回给调用方的 record 才带
 * evidenceIds。审计行恰好用: id, at, actor, action, objectType, objectId,
 * beforeHash, afterHash, policyVersion, note；note 只放 id / 枚举 / 错误码，
 * 不放 herWords 或 gist 原文。
 *
 * Repository 的布尔列读出为 JS boolean、JSON 列读出为已解析值；读回的行
 * 不含 evidenceIds (getRecordWithEvidence 才有)。测试用的内存 fake 与此等价。
 * opKey 的 result_json 只留回执 id/code；本层 fn 只 return receipt，绝不把
 * question / appraisal / record 正文写进幂等回执。回放时按 id 从 canonical
 * 重新读取（getQuestion/getAppraisal/getRecordWithEvidence），所以首次与回放
 * 的公开结果形状一致，都带完整对象。Repository 的 safeResultSummary 会
 * 丢弃 detail 等非白名单字段，hydration 只依赖 receipt 中的 id / code / ok /
 * entry / deduped，不依赖 detail。
 *
 * ---------------------------------------------------------------------------
 * 注入项
 * ---------------------------------------------------------------------------
 * createWriteService({ store, now?, newId?, confidencePolicy?, policyVersion?,
 *                      allowActive?, sensitiveCards?, sensitiveCardTtlMs?,
 *                      associationService?, searchTransport?, fetchTransport?,
 *                      inquiryBudget?, dailyAutoInquiryLimit? })
 *   store             必填，上面的 port。
 *   now                 () => Time | Time；缺省 new Date()。只在 service 内取一次。
 *   newId               (prefix) => string；缺省 `<prefix>_<randomUUID>`。
 *   confidencePolicy    (evidence, context) => ConfidenceResult；缺省用 M1-08
 *                       的 computeConfidence(evidence, context)。context 对
 *                       好奇入口为 {entry:'curiosity', now, questionId,
 *                       inquiryId, herWords, decision, resolved, candidate,
 *                       domain, allowActive}；对 anchor 为 {entry:'anchor',
 *                       now, anchorKind, anchorSourceRef, ownerConfirmed,
 *                       reviewAt, kind, herWords, allowActive}。返回需有
 *                       `confidence` (0..1) 与 `recommendedState` (或 state)
 *                       ∈ {provisional, active}。policy 只能同步返回。
 *                       抛错 / 非法结果 → 在 executeOperation 回调里 throw，
 *                       整事务回滚（不留 Appraisal / state / 回执），同一 opKey
 *                       之后可重试；顶层返回 UNAVAILABLE。绝不接受调用方传
 *                       confidence / confidenceAfter（anchor 同样拒绝）。
 *   policyVersion      写进记录和审计；缺省 core 的 POLICY_VERSION。
 *   allowActive        透传给 confidencePolicy 的 context，缺省 false
 *                       (M1-08 DEC-01：M1 不自动升 active)。false 时即使策略
 *                       返回 recommendedState='active' 也会 UNAVAILABLE 回滚。
 *   sensitiveCards     M1-07：可注入的共享卡服务（需有 stageSensitive）。缺省
 *                       时用同一个 store 自动创建一个 createSensitiveCardService
 *                       实例，并挂到 writeService.sensitiveCards 供控制面 / provider
 *                       使用。store 需具备 Repository 的 getMeta / setMeta /
 *                       listMeta / insertAudit / insertDoNotMention（缺失会抛 INVALID）。
 *   sensitiveCardTtlMs 自建卡服务的 pending TTL（毫秒），缺省 24h。
 *   associationService M15-05：提供 getCandidate(id) → 本轮 AssociationCandidate
 *                       的服务（provider 共享同一个实例）。用于解析请求的
 *                       associationCandidateId；未注入时该字段被忽略（不建边）。
 *   searchTransport / fetchTransport  M15-09：仅传给 inquiry-service 的注入式
 *                       检索 / 抓取通路。未注入时 curiositySearch / curiosityFetch
 *                       返回 UNAVAILABLE 且不扣预算（无真实网络）。
 *   inquiryBudget / dailyAutoInquiryLimit  M15-09 默认 {search:2, fetch:3} / 1。
 *
 * M15-09 inquiry budget / Evidence validation 也挂在本 service 上：
 *   beginInquiry / begin_inquiry、recordEvidence / record_evidence、
 *   curiositySearch / curiosity_search、curiosityFetch / curiosity_fetch，
 *   以及写服务对象 writeService.inquiryService（同一个 createInquiryService）。
 *   实际实现在 src/services/inquiry-service.mjs；handle 的
 *   handle.internal.{begin_inquiry,record_evidence,curiosity_search,curiosity_fetch}
 *   是 Session-Gate 过的入口。未接真实 web；M0-07 / DEC-09 未定。
 *
 * M1-07 敏感卡（已接进本 service）：appraiseAndCommit / recordAnchor（以及
 * write 路由）在写 MemoryRecord 前调用 classifySensitivity(request)。敏感
 * （含显式 sensitiveCategories / sensitivity）且原 write gate / anchor gate
 * 能通过的请求 → 不写 record，改走 sensitiveCards.stageSensitive()，返回
 * `{ok:true, entry, pending:true, cardId, status:'pending', card, classification, deduped}`。
 * 此时没有 am_record / am_appraisal / touch，recall 也看不到；等主人四按钮
 * 走控制面（control-service.listSensitiveCards / resolveSensitiveCard）后，
 * accept 与 doNotMention 再用 commitStagedWrite() 继续原写入（仍过原来的
 * gate / state / confidence / opKey）。非敏感请求、或敏感但 gate 本就不过
 * 的请求（如 curious=false）走旧路径不变；敏感的已解除/过期卡同一 opKey
 * 重试返回 CARD_SETTLED / CARD_EXPIRED，不会悄悄变回可写。
 * commitStagedWrite(request) 是只给卡 accept/doNotMention 用的内部接缝：
 * 跳过的仅是敏感卡预检，其它照旧。
 *
 * 结果统一为扁平对象 (不是 {ok, value} 信封)：
 *   openQuestion -> {ok:true, question, interest, deduped, replayed}
 *                 | {ok:false, code, detail?, replayed}
 *   appraiseAndCommit -> 成功 {ok:true, entry:'curiosity', appraisal,
 *                     appraisalId, record, recordId, questionId, question,
 *                     interest, replayed}
 *                 | 门拒绝 {ok:false, entry:'curiosity', code:'NOT_CURIOUS'|
 *                     'NO_HER_WORDS', appraisal, appraisalId, questionId,
 *                     question, interest, replayed}   (Appraisal 已留档)
 *   recordAnchor -> {ok:true, entry:'anchor', record, recordId, replayed}
 *                 | {ok:false, entry:'anchor', code, detail?, replayed}
 *   appraiseAndCommit 带 entry:'anchor' 会走 record_anchor 的同一门；
 *   entry 缺省为 curiosity；未知 entry → UNKNOWN_ENTRY。record_anchor 只收
 *   entry:'anchor' (缺省 anchor)。
 *
 * 审计动作 (WRITE_SERVICE_AUDIT): question_opened / appraisal_recorded /
 * write_gate_rejected / question_state_changed / interest_state_changed /
 * record_created / anchor_recorded / anchor_rejected。
 *
 * 状态守卫：appraise 只接受当前 state ∈ {open, in_check, parked}；answered /
 * retired 等终态返回 INVALID（不入 Appraisal、不写 record、不回 open）。
 * origin='encounter' 的 open_question 要求 Encounter 存在、state='noticed'、
 * 未过 ttlAt，成功后置 sparked；否则抛 INVALID 回滚（无幂等占位）。每日
 * encounter 限额（UTC 日 ≤1）在本函数同一事务内用 encounter-limit helper
 * 强制，所有 origin='encounter' 入口共享；TTL sweeper 属 M15-06 encounter-service。
 *
 * M15-10 Contradiction：appraise_and_commit 可带显式 `conflictsWith: Id[]`
 * （旧 record 必须存在且 state ∈ {active, provisional}）。只有过了好奇写入门、
 * 真的写出本次 MemoryRecord 才生效：同一事务内新建 Contradiction(open)，新
 * record 与所有 conflictsWith 旧 record 都置 disputed，evidenceIds = 双方
 * am_record_evidence 的并集；返回 `contradictionId`，hydration 会补
 * `contradiction`（及 `followUpQuestion`，若已有）。旧 gist/herWords/证据
 * 不改、不删、不写 belief。目标非法 → INVALID 且整个 appraise 回滚（不留
 * Appraisal）。门拒绝时不建矛盾。自动语义冲突判定不在设计内，故只用显式清单。
 * 后续 resolve / 到期 / supersede / 幂等见 contradiction-service.mjs。
 * Encounter 的 TTL sweeper 属 M15-06 encounter-service；每日 encounter 限额已在
 * 本文件 openQuestion 强制。M1-07 敏感卡已接（见上）。
 *
 * M15-05 AssociationEdge：appraise_and_commit 可在同一事务里带上
 * associationCandidateId。候选由共享的 associationService 以 id 解析；只有当
 * 写了本次 MemoryRecord（即过好奇写入门）且候选两端 sourceMemoryId /
 * targetMemoryId 都是存在的 MemoryRecord、relation 是 schema 六枚举之一时，
 * 才创建或加强 am_association_edge：新建 strength=0.5、coActivationCount=0；
 * 同 (from,to,relation) 已有时加强为 strength↑（shared
 * strengthenedAssociationStrength）、coActivationCount+1、lastActivatedAt=now，
 * why 一律等于本次 herWords。门未过、只有 targetConcept、候选不存在或端点不存在
 * → 不建边但原写入照常（并返回 associationApplied:false）。associationService
 * 是可选注入（provider 会传）；不透传它时 associationCandidateId 被忽略。
 */

import { randomUUID } from 'node:crypto';
import { computeConfidence } from './confidence.mjs';
import {
  DEFAULT_IMPORTANCE,
  DEFAULT_RETRIEVAL_STRENGTH,
  DEFAULT_STORAGE_STRENGTH,
  ENTRY,
  POLICY_VERSION,
} from '../core/constants.mjs';
import { MemoryRuleError } from '../core/errors.mjs';
import { toEpochMs, toIsoTime } from '../core/time.mjs';
import { evaluateWriteGate } from '../core/write-gates.mjs';
import { isGlobalAutoPaused } from './control-flags.mjs';
import { ASSOCIATION_RELATIONS } from './association-service.mjs';
import { ENCOUNTER_SPARKED_AUDIT, encounterQuestionUsedToday } from './encounter-limit.mjs';
import { strengthenedAssociationStrength } from './touch-service.mjs';
import { createInquiryService } from './inquiry-service.mjs';
import {
  classifySensitivity,
  createSensitiveCardService,
  sensitivityForRecord,
} from './sensitive-card.mjs';
import {
  openContradictionForAppraisal,
  validateConflictTargets,
} from './contradiction-service.mjs';
import {
  anchorSafetyNoticeKey,
  anchorSafetyNoticeView,
  isSafetyAnchorRecord,
  readAnchorSafetyNotice,
} from './anchor-safety-notice.mjs';
import { newCuriosityRecord } from '../core/lifecycle.mjs';
import { EVENT_LEDGER_META_PREFIX } from './event-ledger.mjs';

/** Codes this service can return in addition to the core gate codes. */
export const WRITE_SERVICE_CODES = Object.freeze({
  INVALID: 'INVALID',
  NOT_CURIOUS: 'NOT_CURIOUS',
  NO_HER_WORDS: 'NO_HER_WORDS',
  UNKNOWN_ENTRY: 'UNKNOWN_ENTRY',
  NOT_OWNER: 'NOT_OWNER',
  STALE: 'STALE',
  /** Legacy/core spelling; runOperation normalizes it to STALE at the boundary. */
  OPKEY_CONFLICT: 'OPKEY_CONFLICT',
  DAILY_LIMIT: 'DAILY_LIMIT',
  UNAVAILABLE: 'UNAVAILABLE',
});

/** Audit action names written by this service (never contains raw words). */
export const WRITE_SERVICE_AUDIT = Object.freeze({
  QUESTION_OPENED: 'question_opened',
  ENCOUNTER_SPARKED: ENCOUNTER_SPARKED_AUDIT,
  APPRAISAL_RECORDED: 'appraisal_recorded',
  WRITE_GATE_REJECTED: 'write_gate_rejected',
  QUESTION_STATE_CHANGED: 'question_state_changed',
  INTEREST_STATE_CHANGED: 'interest_state_changed',
  RECORD_CREATED: 'record_created',
  ASSOCIATION_EDGE_CREATED: 'association_edge_created',
  ASSOCIATION_EDGE_STRENGTHENED: 'association_edge_strengthened',
  ANCHOR_RECORDED: 'anchor_recorded',
  ANCHOR_REJECTED: 'anchor_rejected',
  ANCHOR_SAFETY_NOTIFIED: 'anchor_safety_notified',
});

const DECISIONS = Object.freeze(['commit', 'skip', 'retry', 'park']);
const RECORD_KINDS = Object.freeze(['episodic', 'semantic', 'procedural', 'prospective']);
const DOMAINS = Object.freeze(['shared', 'task', 'self', 'world']);
const SENSITIVITIES = Object.freeze(['none', 'health', 'emotion', 'family', 'third_party']);
const QUESTION_ORIGINS = Object.freeze(['conversation', 'interest-gate', 'encounter']);
/** Only non-terminal questions may be appraised. answered/retired are closed. */
const APPRAISABLE_QUESTION_STATES = Object.freeze(['open', 'in_check', 'parked']);
const CURIOSITY = ENTRY.CURIOSITY;
const ANCHOR = ENTRY.ANCHOR;
/**
 * Codes that may cross the service boundary. Any other thrown error (e.g. raw
 * SQLite ERR_SQLITE_ERROR / ERR_CONSTRAINT) is reported as UNAVAILABLE, never
 * leaked as an internal code.
 */
const PASSTHROUGH_ERROR_CODES = new Set([
  'NOT_OWNER',
  'NO_HER_WORDS',
  'INVALID',
  'DAILY_LIMIT',
  'BUDGET',
  'STALE',
  'UNAVAILABLE',
  'OPKEY_CONFLICT',
  'UNKNOWN_ENTRY',
  'INVALID_REQUEST',
  'INVALID_ANCHOR_KIND',
  'ANCHOR_SOURCE_REQUIRED',
  'OWNER_CONFIRMATION_REQUIRED',
  'INVALID_REVIEW_AT',
  'REVIEW_AT_NOT_FUTURE',
]);

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function isPromiseLike(value) {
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

/** Payload for executeOperation: everything except the opKey itself. */
function payloadOf(request) {
  const { opKey: _opKey, ...payload } = request;
  return payload;
}

/**
 * Normalize gap to the design shape. Returns null when invalid.
 * @param {unknown} raw
 */
function normalizeGap(raw) {
  if (!isPlainObject(raw)) return null;
  if (!isNonEmptyString(raw.missing)) return null;
  const known = raw.known === undefined ? [] : raw.known;
  const guesses = raw.guesses === undefined ? [] : raw.guesses;
  if (!Array.isArray(known) || known.some((item) => typeof item !== 'string')) return null;
  if (!Array.isArray(guesses) || guesses.some((item) => typeof item !== 'string')) return null;
  return { known: [...known], missing: raw.missing, guesses: [...guesses] };
}

function normalizeFromEventIds(raw) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.some((item) => typeof item !== 'string')) return null;
  return [...raw];
}

/** `curiosity` is accepted as a friendly alias for the design's conversation. */
function normalizeOrigin(raw) {
  if (raw === undefined || raw === null) return 'conversation';
  if (raw === 'curiosity') return 'conversation';
  return QUESTION_ORIGINS.includes(raw) ? raw : null;
}

function withEncounterAlias(question) {
  if (question === null || question === undefined) return question;
  if (question.origin !== 'encounter') return question;
  return { ...question, originEncounterId: question.originRef ?? question.originEncounterId ?? null };
}

/** Tag every curiosity/anchor result with the gate that handled it. */
function withEntry(result, entry) {
  if (result === null || typeof result !== 'object' || result.entry !== undefined) return result;
  return { ...result, entry };
}

/** The next (question.state, interest.state) pair from an Appraisal. */
function nextStates(decision, resolved) {
  if (resolved === true) return { question: 'answered', interest: 'answered' };
  if (decision === 'park') return { question: 'parked', interest: 'open' };
  if (decision === 'retry') return { question: 'in_check', interest: 'probing' };
  return { question: 'open', interest: 'open' };
}

/**
 * @param {{ store: object, now?: unknown, newId?: Function,
 *           confidencePolicy?: Function, policyVersion?: string,
 *           allowActive?: boolean, sensitiveCards?: object,
 *           sensitiveCardTtlMs?: number }} options
 */
export function createWriteService(options = {}) {
  const opts = options ?? {};
  const store = opts.store;
  if (
    store === null
    || typeof store !== 'object'
    || typeof store.executeOperation !== 'function'
  ) {
    throw new MemoryRuleError(
      'INVALID',
      'createWriteService: store port with executeOperation is required',
    );
  }
  if (opts.confidencePolicy !== undefined && typeof opts.confidencePolicy !== 'function') {
    throw new MemoryRuleError('INVALID', 'createWriteService: confidencePolicy must be a function');
  }
  if (opts.newId !== undefined && typeof opts.newId !== 'function') {
    throw new MemoryRuleError('INVALID', 'createWriteService: newId must be a function');
  }
  if (
    opts.sensitiveCards !== undefined
    && (
      opts.sensitiveCards === null
      || typeof opts.sensitiveCards !== 'object'
      || typeof opts.sensitiveCards.stageSensitive !== 'function'
    )
  ) {
    throw new MemoryRuleError(
      'INVALID',
      'createWriteService: sensitiveCards must expose stageSensitive(request, entry)',
    );
  }
  if (
    opts.associationService !== undefined
    && opts.associationService !== null
    && (typeof opts.associationService !== 'object'
      || typeof opts.associationService.getCandidate !== 'function')
  ) {
    throw new MemoryRuleError(
      'INVALID',
      'createWriteService: associationService must expose getCandidate(id)',
    );
  }

  const confidencePolicy = opts.confidencePolicy ?? computeConfidence;
  const policyVersion = opts.policyVersion ?? POLICY_VERSION;
  const allowActive = opts.allowActive === true;
  const idFactory = opts.newId ?? ((prefix) => `${prefix}_${randomUUID()}`);
  const nowOption = opts.now;
  /** M1-07: the shared pending-card service; set after the service object exists. */
  let sensitiveCards = opts.sensitiveCards ?? null;
  /** M15-05: turn-scope candidate resolver shared with the provider handle. */
  const associationService = opts.associationService ?? null;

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

  /** Store transaction when the port supports it (Repository does); else sync fn. */
  function withStoreTransaction(fn) {
    return typeof store.transaction === 'function' ? store.transaction(fn) : fn();
  }

  function auditRow({ at, actor, action, objectType, objectId = null, note = null }) {
    return {
      id: nextId('audit'),
      at,
      actor,
      action,
      objectType,
      objectId,
      beforeHash: null,
      afterHash: null,
      policyVersion,
      note,
    };
  }

  /**
   * Run one operation through the store's opKey envelope and map thrown
   * store errors to the flat Result shape. `fn` must be synchronous and must
   * return only a small receipt (ids / code / entry), never canonical text:
   * that receipt is what am_idempotency.result_json is allowed to keep.
   * `hydrate(receipt)` then reloads the public response from canonical rows.
   *
   * A throw from fn (including transient confidence infrastructure errors)
   * rolls the whole transaction back, placeholder included; the same opKey
   * can be retried. Errors are not cached as completed receipts.
   */
  function runOperation(request, method, fn, hydrate) {
    // M1-06: the owner's persisted global pause blocks every automatic write
    // entry (open_question / appraise_and_commit / record_anchor / write).
    // Return NOT_OWNER before claiming an opKey: nothing is written and the
    // same opKey stays usable after the owner resumes.
    if (isGlobalAutoPaused(store)) {
      return fail(WRITE_SERVICE_CODES.NOT_OWNER, 'global pause is active');
    }
    if (!isNonEmptyString(request.opKey)) {
      return fail(WRITE_SERVICE_CODES.INVALID, 'opKey must be a non-empty string');
    }
    try {
      const outcome = store.executeOperation(
        { opKey: request.opKey, method, payload: payloadOf(request) },
        fn,
      );
      if (isPromiseLike(outcome)) {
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
      const publicResult = typeof hydrate === 'function' ? hydrate(result) : result;
      if (!isPlainObject(publicResult)) {
        throw new MemoryRuleError('UNAVAILABLE', 'operation hydration did not return an object');
      }
      return { ...publicResult, replayed: outcome.replayed === true };
    } catch (error) {
      let rawCode = typeof error?.code === 'string' && error.code.length > 0
        ? error.code
        : null;
      // Repository throws STALE (architecture's six-code vocabulary) with the
      // core IdempotencyLedger's OPKEY_CONFLICT message; normalise the legacy
      // spelling so every caller sees one conflict code.
      if (rawCode === 'OPKEY_CONFLICT') rawCode = 'STALE';
      const code = rawCode !== null && PASSTHROUGH_ERROR_CODES.has(rawCode)
        ? rawCode
        : WRITE_SERVICE_CODES.UNAVAILABLE;
      return {
        ok: false,
        code,
        detail: error?.message ?? String(error),
        replayed: false,
      };
    }
  }

  /**
   * Call the injected server-side confidence policy. Never accepts confidence
   * from the caller. Any failure THROWS so executeOperation rolls back the
   * whole transaction (including the Appraisal placeholder) and the same
   * opKey stays retryable. Only a gate rejection is archived Appraisal-wise.
   */
  function evaluateConfidence(evidence, context) {
    let result;
    try {
      result = confidencePolicy(evidence, context);
    } catch (error) {
      if (error instanceof MemoryRuleError && PASSTHROUGH_ERROR_CODES.has(error.code)) {
        throw error;
      }
      throw new MemoryRuleError(
        'UNAVAILABLE',
        `confidencePolicy failed: ${error?.message ?? String(error)}`,
      );
    }
    if (isPromiseLike(result)) {
      throw new MemoryRuleError('UNAVAILABLE', 'confidencePolicy must be synchronous');
    }
    if (!isPlainObject(result)) {
      throw new MemoryRuleError('UNAVAILABLE', 'confidencePolicy must return an object');
    }
    const confidence = result.confidence;
    if (
      typeof confidence !== 'number'
      || !Number.isFinite(confidence)
      || confidence < 0
      || confidence > 1
    ) {
      throw new MemoryRuleError(
        'UNAVAILABLE',
        'confidencePolicy.confidence must be a finite number in [0, 1]',
      );
    }
    const state = result.recommendedState ?? result.state ?? 'provisional';
    if (state !== 'provisional' && state !== 'active') {
      throw new MemoryRuleError(
        'UNAVAILABLE',
        `confidencePolicy recommended an unsupported record state: ${String(state)}`,
      );
    }
    // DEC-01: without explicit allowActive, active is refused at the boundary
    // even if an injected policy recommends it.
    if (state === 'active' && allowActive !== true) {
      throw new MemoryRuleError(
        'UNAVAILABLE',
        'confidencePolicy recommended active while allowActive=false (DEC-01)',
      );
    }
    return { confidence, state };
  }

  /**
   * The opKey receipt (the only thing am_idempotency.result_json may keep)
   * carries ids and codes, never prose. These helpers rebuild the public
   * response from canonical rows after executeOperation has committed — for
   * the first call and for a replay alike.
   */
  function loadRecordWithEvidence(recordId) {
    if (typeof store.getRecordWithEvidence === 'function') {
      return store.getRecordWithEvidence(recordId);
    }
    if (typeof store.getRecord !== 'function') return null;
    const record = store.getRecord(recordId);
    if (!record) return null;
    const evidenceIds = typeof store.listRecordEvidence === 'function'
      ? store.listRecordEvidence(recordId)
      : [];
    return { ...record, evidenceIds: [...evidenceIds] };
  }

  function hydrateOpenQuestion(receipt) {
    if (receipt.ok !== true || !isNonEmptyString(receipt.questionId)) return receipt;
    const question = store.getQuestion(receipt.questionId);
    if (!question) throw new MemoryRuleError('UNAVAILABLE', 'question missing after commit');
    const interest = isNonEmptyString(receipt.interestId)
      ? (store.getInterest(receipt.interestId) ?? null)
      : (store.getInterest(question.interestId) ?? null);
    return { ...receipt, question: withEncounterAlias(question), interest };
  }

  function hydrateAppraisalResult(receipt) {
    if (!isNonEmptyString(receipt.questionId)) return receipt;
    const question = store.getQuestion(receipt.questionId);
    if (!question) throw new MemoryRuleError('UNAVAILABLE', 'question missing after commit');
    const hydrated = {
      ...receipt,
      question,
      interest: store.getInterest(question.interestId) ?? null,
    };
    if (isNonEmptyString(receipt.appraisalId)) {
      const appraisal = store.getAppraisal(receipt.appraisalId);
      if (!appraisal) throw new MemoryRuleError('UNAVAILABLE', 'appraisal missing after commit');
      hydrated.appraisal = appraisal;
    }
    if (isNonEmptyString(receipt.recordId)) {
      const record = loadRecordWithEvidence(receipt.recordId);
      if (!record) throw new MemoryRuleError('UNAVAILABLE', 'record missing after commit');
      hydrated.record = record;
    }
    if (isNonEmptyString(receipt.contradictionId)) {
      const contradiction = typeof store.getContradiction === 'function'
        ? store.getContradiction(receipt.contradictionId)
        : null;
      if (!contradiction) {
        throw new MemoryRuleError('UNAVAILABLE', 'contradiction missing after commit');
      }
      hydrated.contradiction = contradiction;
      if (isNonEmptyString(contradiction.followUpQuestionId)) {
        const followUpQuestion = store.getQuestion(contradiction.followUpQuestionId);
        if (followUpQuestion) hydrated.followUpQuestion = followUpQuestion;
      }
    }
    return hydrated;
  }

  function hydrateAnchorResult(receipt) {
    if (receipt.ok !== true || !isNonEmptyString(receipt.recordId)) return receipt;
    const record = loadRecordWithEvidence(receipt.recordId);
    if (!record) throw new MemoryRuleError('UNAVAILABLE', 'anchor record missing after commit');
    const hydrated = { ...receipt, record };
    // X-01: a safety anchor carries an immediate, owner-visible notice view.
    // The durable notice state is a small am_meta row created by
    // recordAnchorInner; the message text is derived from the canonical
    // record here so am_meta never duplicates the body.
    if (isSafetyAnchorRecord(record)) {
      hydrated.safetyNotice = anchorSafetyNoticeView(
        record,
        readAnchorSafetyNotice(store, record.id),
      );
    }
    return hydrated;
  }

  // -----------------------------------------------------------------------
  // open_question
  // -----------------------------------------------------------------------

  /**
   * Minimal M1-03/M1-04 `open_question` entry: creates Interest +
   * OpenQuestion (state open) or returns a live question for the same
   * herWords + whyInteresting with deduped=true. It writes no long-term
   * MemoryRecord. For origin='encounter' the referenced Encounter must exist,
   * be state noticed and be before its ttlAt (otherwise INVALID is thrown so
   * the transaction rolls back with no idempotency placeholder). A successful
 * encounter-backed open marks it sparked. The one-per-UTC-day encounter cap is
 * enforced here (shared encounter-limit helper) for every origin='encounter'
 * entrance — handle.write / internal open_question / encounter-service.spark;
 * the TTL sweeper stays in the M15-06 encounter-service.
   *
   * @param {Record<string, unknown>} request
   * @returns {Record<string, unknown>}
   */
  function openQuestion(request) {
    if (!isPlainObject(request)) {
      return fail(WRITE_SERVICE_CODES.INVALID, 'request must be a plain object');
    }

    return runOperation(request, 'open_question', (tx) => {
      const now = nowIso();

      if (
        request.channelId !== undefined
        && request.channelId !== null
        && request.channelId !== 'owner:desk'
      ) {
        return fail(WRITE_SERVICE_CODES.NOT_OWNER, 'open_question only accepts owner:desk');
      }
      if (!isNonEmptyString(request.herWords)) {
        return fail(WRITE_SERVICE_CODES.NO_HER_WORDS, 'herWords must be a non-blank string');
      }
      if (!isNonEmptyString(request.whyNow)) {
        return fail(WRITE_SERVICE_CODES.INVALID, 'whyNow must be a non-blank string');
      }
      const gap = normalizeGap(request.gap);
      if (gap === null) {
        return fail(
          WRITE_SERVICE_CODES.INVALID,
          'gap must be {known?: string[], missing: non-blank string, guesses?: string[]}',
        );
      }
      // Interest.whyInteresting is NOT NULL in the schema. The design lists it
      // as required; a minimal caller that only gives whyNow falls back to it
      // (both are her own words, not a generated herWords replacement).
      const whyInteresting = isNonEmptyString(request.whyInteresting)
        ? request.whyInteresting
        : request.whyNow;
      if (!isNonEmptyString(whyInteresting)) {
        return fail(WRITE_SERVICE_CODES.INVALID, 'whyInteresting must be a non-blank string');
      }
      const fromEventIds = normalizeFromEventIds(request.fromEventIds);
      if (fromEventIds === null) {
        return fail(WRITE_SERVICE_CODES.INVALID, 'fromEventIds must be an array of strings');
      }
      const origin = normalizeOrigin(request.origin);
      if (origin === null) {
        return fail(
          WRITE_SERVICE_CODES.INVALID,
          `origin must be one of ${QUESTION_ORIGINS.join(', ')} (or curiosity)`,
        );
      }
      // M15-06: her curiosity is a precondition for EVERY origin='encounter'
      // open_question path (writeService, handle.write, internal open_question,
      // encounter-service.spark). Only her explicit `curious === true` passes;
      // missing/false/other values are refused with NOT_CURIOUS. herWords was
      // already required non-blank above (NO_HER_WORDS) for every origin.
      if (origin === 'encounter' && request.curious !== true) {
        return fail(
          WRITE_SERVICE_CODES.NOT_CURIOUS,
          'origin=encounter requires curious === true',
        );
      }

      let originRef = null;
      if (origin === 'encounter') {
        const encounterId = request.originEncounterId;
        const legacyRef = request.originRef;
        if (encounterId !== undefined && encounterId !== null && !isNonEmptyString(encounterId)) {
          return fail(WRITE_SERVICE_CODES.INVALID, 'originEncounterId must be a non-blank string');
        }
        if (legacyRef !== undefined && legacyRef !== null && !isNonEmptyString(legacyRef)) {
          return fail(WRITE_SERVICE_CODES.INVALID, 'originRef must be a non-blank string');
        }
        const chosen = isNonEmptyString(encounterId)
          ? encounterId
          : (isNonEmptyString(legacyRef) ? legacyRef : null);
        if (chosen === null) {
          return fail(
            WRITE_SERVICE_CODES.INVALID,
            'origin=encounter requires a non-blank originEncounterId',
          );
        }
        if (
          isNonEmptyString(encounterId)
          && isNonEmptyString(legacyRef)
          && encounterId !== legacyRef
        ) {
          return fail(
            WRITE_SERVICE_CODES.INVALID,
            'originEncounterId and originRef disagree',
          );
        }
        originRef = chosen;
        const encounter = typeof tx.getEncounter === 'function' ? tx.getEncounter(originRef) : null;
        if (!encounter) {
          throw new MemoryRuleError(
            'INVALID',
            `originEncounterId ${JSON.stringify(originRef)} does not exist`,
          );
        }
        if (encounter.state !== 'noticed') {
          throw new MemoryRuleError(
            'INVALID',
            `encounter state ${String(encounter.state)} does not allow a new question`,
          );
        }
        if (
          encounter.ttlAt !== undefined
          && encounter.ttlAt !== null
          && toEpochMs(now) >= toEpochMs(encounter.ttlAt, 'encounter.ttlAt')
        ) {
          throw new MemoryRuleError('INVALID', 'encounter TTL has expired');
        }
      }

      // M15-06: the one-per-UTC-day encounter-question budget is enforced for
      // EVERY origin='encounter' open_question path, inside this same
      // transaction (writeService.openQuestion, handle.write / internal,
      // encounter-service.spark). The helper is the single gate; the
      // encounter service has no separate quota.
      if (origin === 'encounter' && encounterQuestionUsedToday(tx, now)) {
        return fail(
          WRITE_SERVICE_CODES.DAILY_LIMIT,
          'daily encounter question limit reached (1 per UTC day)',
        );
      }

      const encounterToSpark = origin === 'encounter' ? originRef : null;
      const existing = tx.findLiveQuestionByInterest({
        herWords: request.herWords,
        whyInteresting,
      });
      if (existing) {
        if (encounterToSpark !== null) {
          tx.updateEncounter(encounterToSpark, { state: 'sparked', updatedAt: now });
          tx.insertAudit(auditRow({
            at: now,
            actor: 'her',
            action: WRITE_SERVICE_AUDIT.ENCOUNTER_SPARKED,
            objectType: 'am_encounter',
            objectId: encounterToSpark,
            note: `questionId=${existing.id};deduped=true`,
          }));
        }
        return {
          ok: true,
          questionId: existing.id,
          interestId: existing.interestId,
          deduped: true,
        };
      }

      const interestId = nextId('interest');
      const questionId = nextId('question');
      const interest = {
        id: interestId,
        herWords: request.herWords,
        whyInteresting,
        fromEventIds,
        state: 'open',
        seenAt: now,
        reopenedFrom: null,
        createdAt: now,
        updatedAt: now,
      };
      const question = {
        id: questionId,
        interestId,
        text: isNonEmptyString(request.text) ? request.text : request.herWords,
        herWords: request.herWords,
        gap,
        expectedInfoGain: null,
        learnability: null,
        cost: null,
        whyNow: request.whyNow,
        origin,
        originRef,
        state: 'open',
        askCount: 0,
        lastShownTurnId: null,
        nextReviewAt: null,
        createdAt: now,
        updatedAt: now,
      };

      tx.insertInterest(interest);
      tx.insertQuestion(question);
      if (encounterToSpark !== null) {
        tx.updateEncounter(encounterToSpark, { state: 'sparked', updatedAt: now });
        tx.insertAudit(auditRow({
          at: now,
          actor: 'her',
          action: WRITE_SERVICE_AUDIT.ENCOUNTER_SPARKED,
          objectType: 'am_encounter',
          objectId: encounterToSpark,
          note: `questionId=${questionId};deduped=false`,
        }));
      }
      tx.insertAudit(auditRow({
        at: now,
        actor: 'her',
        action: WRITE_SERVICE_AUDIT.QUESTION_OPENED,
        objectType: 'am_question',
        objectId: questionId,
        note: `origin=${origin}`,
      }));

      return {
        ok: true,
        questionId,
        interestId,
        deduped: false,
      };
    }, hydrateOpenQuestion);
  }

  // -----------------------------------------------------------------------
  // appraise_and_commit (curiosity entry)
  // -----------------------------------------------------------------------

  /**
   * M15-05 — create/strengthen a long-term AssociationEdge for a turn-scope
   * associationCandidateId. This is called ONLY from appraiseCuriosity AFTER
   * the curiosity write gate passed and the new MemoryRecord was inserted in
   * the same transaction. `why` is always this appraisal's herWords.
   *
   * Returns null when no edge may be written (unknown candidate, candidate
   * not from this exact owner+session+turn, status !== followed, already
   * consumed, only a concept target, a missing endpoint, invalid relation, or
   * no injected associationService). The caller's MemoryRecord write is
   * unaffected.
   */
  function applyAssociationCandidate(tx, request, now, recordId) {
    if (!isNonEmptyString(request.associationCandidateId)) return null;
    if (associationService === null) return null;
    // Provider-owned context is mandatory for candidate use; missing / forged
    // session or turn can never fall back to a global candidate lookup.
    if (!isNonEmptyString(request.sessionId)) return null;
    if (!hasOwn(request, 'turnId')) return null;
    if (request.turnId !== null && !isNonEmptyString(request.turnId)) return null;
    const associationScope = {
      ownerId: request.ownerId,
      sessionId: request.sessionId,
      turnId: request.turnId,
    };
    let candidate;
    try {
      candidate = associationService.getCandidate(request.associationCandidateId, associationScope);
    } catch {
      return null;
    }
    if (!isPlainObject(candidate)) return null;
    // only a followed candidate from this turn that has not been spent may
    // create/strengthen a long-term edge (a dropped gate candidate never).
    if (candidate.status !== 'followed') return null;
    if (candidate.consumedAt) return null;
    const fromRecordId = candidate.sourceMemoryId;
    const toRecordId = candidate.targetMemoryId;
    if (
      !isNonEmptyString(fromRecordId)
      || !isNonEmptyString(toRecordId)
      || fromRecordId === toRecordId
    ) {
      return null;
    }
    if (!ASSOCIATION_RELATIONS.includes(candidate.relation)) return null;
    if (typeof tx.getRecord !== 'function') return null;
    if (!tx.getRecord(fromRecordId) || !tx.getRecord(toRecordId)) return null;

    const edges = typeof tx.findAssociationEdges === 'function'
      ? tx.findAssociationEdges({ fromRecordId, toRecordId, relation: candidate.relation })
      : [];
    const existing = Array.isArray(edges)
      ? edges.find((edge) => (
        edge
        && edge.fromRecordId === fromRecordId
        && edge.toRecordId === toRecordId
        && edge.relation === candidate.relation
      )) ?? null
      : null;

    if (existing) {
      const previousStrength = Number.isFinite(existing.strength) ? existing.strength : 0.5;
      const previousCount = Number.isFinite(existing.coActivationCount)
        ? existing.coActivationCount
        : 0;
      tx.updateAssociationEdge(existing.id, {
        strength: strengthenedAssociationStrength(previousStrength),
        coActivationCount: previousCount + 1,
        lastActivatedAt: now,
        why: request.herWords,
        updatedAt: now,
      });
      tx.insertAudit(auditRow({
        at: now,
        actor: 'her',
        action: WRITE_SERVICE_AUDIT.ASSOCIATION_EDGE_STRENGTHENED,
        objectType: 'am_association_edge',
        objectId: existing.id,
        note: `candidateId=${candidate.id}`,
      }));
      if (typeof associationService.consumeCandidate === 'function') {
        associationService.consumeCandidate(candidate.id, { ...associationScope, recordId });
      }
      return { edgeId: existing.id, created: false };
    }

    const edgeId = nextId('edge');
    tx.insertAssociationEdge({
      id: edgeId,
      fromRecordId,
      toRecordId,
      relation: candidate.relation,
      why: request.herWords,
      strength: 0.5,
      coActivationCount: 0,
      lastActivatedAt: null,
      createdAt: now,
      updatedAt: now,
    });
    tx.insertAudit(auditRow({
      at: now,
      actor: 'her',
      action: WRITE_SERVICE_AUDIT.ASSOCIATION_EDGE_CREATED,
      objectType: 'am_association_edge',
      objectId: edgeId,
      note: `candidateId=${candidate.id}`,
    }));
    if (typeof associationService.consumeCandidate === 'function') {
      associationService.consumeCandidate(candidate.id, { ...associationScope, recordId });
    }
    return { edgeId, created: true };
  }

  function appraiseCuriosity(tx, request) {
    const now = nowIso();
    const questionId = request.questionId;
    if (!isNonEmptyString(questionId)) {
      return fail(WRITE_SERVICE_CODES.INVALID, 'questionId must be a non-blank string');
    }
    const question = tx.getQuestion(questionId);
    if (!question) {
      return fail(WRITE_SERVICE_CODES.INVALID, 'questionId does not exist');
    }
    // State-machine legality: only non-terminal questions may be appraised.
    // answered / retired are closed; continuing to wonder opens a NEW question
    // (with reopenedFrom) instead of walking a closed one back to open.
    if (!APPRAISABLE_QUESTION_STATES.includes(question.state)) {
      return {
        ok: false,
        entry: CURIOSITY,
        code: WRITE_SERVICE_CODES.INVALID,
        detail: `question state ${String(question.state)} is terminal; open a new question instead`,
        questionId,
      };
    }
    if (hasOwn(request, 'confidence') || hasOwn(request, 'confidenceAfter')) {
      return fail(
        WRITE_SERVICE_CODES.INVALID,
        'confidence is computed by the server; confidence/confidenceAfter input is not accepted',
      );
    }
    if (!DECISIONS.includes(request.decision)) {
      return fail(
        WRITE_SERVICE_CODES.INVALID,
        `decision must be one of ${DECISIONS.join(', ')}`,
      );
    }
    const resolved = request.resolved === undefined ? false : request.resolved;
    if (typeof resolved !== 'boolean') {
      return fail(WRITE_SERVICE_CODES.INVALID, 'resolved must be a boolean');
    }
    let scores = {};
    if (request.scores !== undefined && request.scores !== null) {
      if (!isPlainObject(request.scores)) {
        return fail(WRITE_SERVICE_CODES.INVALID, 'scores must be an object');
      }
      scores = { ...request.scores };
    }
    let candidate = null;
    if (request.candidate !== undefined && request.candidate !== null) {
      if (!isPlainObject(request.candidate)) {
        return fail(WRITE_SERVICE_CODES.INVALID, 'candidate must be {kind, gist}');
      }
      if (!RECORD_KINDS.includes(request.candidate.kind)) {
        return fail(WRITE_SERVICE_CODES.INVALID, 'candidate.kind is not a MemoryRecord kind');
      }
      if (!isNonEmptyString(request.candidate.gist)) {
        return fail(WRITE_SERVICE_CODES.INVALID, 'candidate.gist must be a non-blank string');
      }
      candidate = { kind: request.candidate.kind, gist: request.candidate.gist };
    }

    let inquiryId = null;
    if (request.inquiryId !== undefined && request.inquiryId !== null) {
      if (!isNonEmptyString(request.inquiryId)) {
        return fail(WRITE_SERVICE_CODES.INVALID, 'inquiryId must be a non-blank string or null');
      }
      const inquiry = typeof tx.getInquiry === 'function' ? tx.getInquiry(request.inquiryId) : null;
      if (!inquiry) {
        return fail(WRITE_SERVICE_CODES.INVALID, 'inquiryId does not exist');
      }
      if (inquiry.questionId !== questionId) {
        return fail(WRITE_SERVICE_CODES.INVALID, 'inquiryId does not match questionId');
      }
      inquiryId = request.inquiryId;
    }

    const domain = request.domain === undefined ? 'world' : request.domain;
    if (!DOMAINS.includes(domain)) {
      return fail(WRITE_SERVICE_CODES.INVALID, `domain must be one of ${DOMAINS.join(', ')}`);
    }
    const sensitivity = request.sensitivity === undefined ? 'none' : request.sensitivity;
    if (!SENSITIVITIES.includes(sensitivity)) {
      return fail(
        WRITE_SERVICE_CODES.INVALID,
        `sensitivity must be one of ${SENSITIVITIES.join(', ')}`,
      );
    }

    // M15-10: explicit conflict list only. Design v1.0 defines no automatic
    // semantic conflict predicate, so the caller names the contradicting old
    // record ids (`conflictsWith`). They are checked below once the write gate
    // has passed; a bad target rolls the whole appraisal back.
    let conflictsWith = [];
    if (request.conflictsWith !== undefined && request.conflictsWith !== null) {
      if (!Array.isArray(request.conflictsWith)) {
        return fail(WRITE_SERVICE_CODES.INVALID, 'conflictsWith must be an array of record ids');
      }
      if (request.conflictsWith.some((id) => !isNonEmptyString(id))) {
        return fail(WRITE_SERVICE_CODES.INVALID, 'conflictsWith must contain non-blank record ids');
      }
      conflictsWith = [...new Set(request.conflictsWith)];
    }

    // Gate is evaluated here, after validating the shape, but the Appraisal is
    // inserted BEFORE honouring the verdict. A gate rejection never skips the
    // archive.
    const gate = evaluateWriteGate(
      { entry: CURIOSITY, curious: request.curious, herWords: request.herWords },
      { now },
    );

    // M15-10: only a gate-passing new record can open a contradiction. Check
    // every conflict target BEFORE the Appraisal write; a non-disputable
    // target THROWS so the whole transaction (including the opKey placeholder)
    // rolls back — no Appraisal/record/receipt and the same opKey is retryable.
    if (gate.ok && conflictsWith.length > 0) {
      const conflictCheck = validateConflictTargets(tx, conflictsWith);
      if (!conflictCheck.ok) {
        throw new MemoryRuleError(WRITE_SERVICE_CODES.INVALID, conflictCheck.detail);
      }
    }

    const appraisalId = nextId('appraisal');
    const appraisal = {
      id: appraisalId,
      questionId,
      inquiryId,
      recordId: null,
      at: now,
      herWords: typeof request.herWords === 'string' ? request.herWords : null,
      curious: request.curious === true,
      resolved,
      scores,
      decision: request.decision,
      candidate,
      confidenceAfter: null,
      source: 'her-self-report',
      createdAt: now,
      updatedAt: now,
    };
    tx.insertAppraisal(appraisal);
    tx.insertAudit(auditRow({
      at: now,
      actor: 'her',
      action: WRITE_SERVICE_AUDIT.APPRAISAL_RECORDED,
      objectType: 'am_appraisal',
      objectId: appraisalId,
      note: `entry=curiosity;decision=${request.decision};gate=${gate.ok ? 'pass' : gate.code}`,
    }));

    // State outcome applies to the Appraisal regardless of the write gate:
    // the gate only blocks long-term MemoryRecord / AssociationEdge.
    const next = nextStates(request.decision, resolved);
    if (question.state !== next.question) {
      tx.updateQuestion(questionId, { state: next.question, updatedAt: now });
      tx.insertAudit(auditRow({
        at: now,
        actor: 'her',
        action: WRITE_SERVICE_AUDIT.QUESTION_STATE_CHANGED,
        objectType: 'am_question',
        objectId: questionId,
        note: `from=${question.state};to=${next.question}`,
      }));
    }
    const currentInterest = tx.getInterest(question.interestId);
    if (currentInterest && currentInterest.state !== next.interest) {
      const previousInterestState = currentInterest.state;
      tx.updateInterest(currentInterest.id, {
        state: next.interest,
        updatedAt: now,
      });
      tx.insertAudit(auditRow({
        at: now,
        actor: 'her',
        action: WRITE_SERVICE_AUDIT.INTEREST_STATE_CHANGED,
        objectType: 'am_interest',
        objectId: currentInterest.id,
        note: `from=${previousInterestState};to=${next.interest}`,
      }));
    }

    if (!gate.ok) {
      tx.insertAudit(auditRow({
        at: now,
        actor: 'her',
        action: WRITE_SERVICE_AUDIT.WRITE_GATE_REJECTED,
        objectType: 'am_question',
        objectId: questionId,
        note: `gate=${gate.code}`,
      }));
      return {
        ok: false,
        entry: CURIOSITY,
        code: gate.code,
        appraisalId,
        questionId,
      };
    }

    // ---- passed the curiosity write gate: write one MemoryRecord ---------
    const rawEvidence = typeof tx.listEvidenceForQuestion === 'function'
      ? tx.listEvidenceForQuestion(questionId)
      : [];
    const evidence = (Array.isArray(rawEvidence) ? rawEvidence : [])
      .filter((item) => item && (item.state === undefined || item.state === 'active'));
    const evidenceIds = evidence.map((item) => item.id);

    const confidenceContext = {
      entry: CURIOSITY,
      now,
      questionId,
      inquiryId,
      herWords: request.herWords,
      decision: request.decision,
      resolved,
      candidate,
      domain,
      allowActive,
    };
    const confidenceResult = evaluateConfidence(evidence, confidenceContext);

    // `decision` never vetoes a gated write. Only `commit` adopts candidate;
    // otherwise the record is "she was curious" episodic with her own words.
    const adopted = request.decision === 'commit' && candidate !== null;
    const recordKind = adopted ? candidate.kind : 'episodic';
    const gist = adopted ? candidate.gist : request.herWords;
    const recordId = nextId('record');
    const record = {
      id: recordId,
      kind: recordKind,
      entry: CURIOSITY,
      domain,
      gist,
      herWords: request.herWords,
      anchorKind: null,
      anchorSourceRef: null,
      ownerConfirmed: false,
      reviewAt: null,
      pinned: false,
      paused: false,
      sensitivity,
      fromQuestionId: questionId,
      confidence: confidenceResult.confidence,
      importance: DEFAULT_IMPORTANCE,
      storageStrength: DEFAULT_STORAGE_STRENGTH,
      retrievalStrength: DEFAULT_RETRIEVAL_STRENGTH,
      state: confidenceResult.state,
      validFrom: now,
      validTo: null,
      expiresAt: null,
      supersedes: null,
      supersededBy: null,
      scope: 'owner:desk',
      propositionId: null,
      curiosityState: 'fresh',
      lastTouchedAt: now,
      touchCount: 0,
      touchKinds: [],
      downgradedAt: null,
      policyVersion,
      createdAt: now,
      updatedAt: now,
    };

    tx.insertRecord(record);
    if (evidenceIds.length > 0) {
      tx.linkRecordEvidence(recordId, evidenceIds);
    }
    // M15-10 details are handled below (after the record exists): a conflict
    // is only acted on for a record that passed the curiosity write gate.
    // M15-05: only a gated appraisal may create/strengthen an edge. The
    // edge write stays in the same transaction as the MemoryRecord.
    const associationRequested = isNonEmptyString(request.associationCandidateId);
    const associationEdge = associationRequested
      ? applyAssociationCandidate(tx, request, now, recordId)
      : null;
    tx.updateAppraisal(appraisalId, {
      recordId,
      confidenceAfter: confidenceResult.confidence,
      updatedAt: now,
    });
    tx.insertAudit(auditRow({
      at: now,
      actor: 'provider',
      action: WRITE_SERVICE_AUDIT.RECORD_CREATED,
      objectType: 'am_record',
      objectId: recordId,
      note: `entry=curiosity;kind=${recordKind};state=${confidenceResult.state}`,
    }));

    // M15-10: explicit conflict with old records. One contradiction is opened
    // in this same transaction; the new record and every old target become
    // disputed, and the contradiction stores the union of BOTH sides' evidence
    // ids. Old rows, their wording and their evidence links are never edited.
    let contradiction = null;
    if (conflictsWith.length > 0) {
      contradiction = openContradictionForAppraisal(tx, {
        questionId,
        newRecordId: recordId,
        conflictRecordIds: conflictsWith,
        now,
        newId: nextId,
        policyVersion,
      });
    }

    return {
      ok: true,
      entry: CURIOSITY,
      appraisalId,
      recordId,
      questionId,
      ...(contradiction === null ? {} : { contradictionId: contradiction.contradictionId }),
      ...(associationRequested
        ? {
          associationApplied: associationEdge !== null,
          associationCandidateId: request.associationCandidateId,
          ...(associationEdge === null
            ? {}
            : {
              associationEdgeId: associationEdge.edgeId,
              associationCreated: associationEdge.created,
            }),
        }
        : {}),
    };
  }

  /**
   * Curiosity appraise-and-commit entry (default), or — with entry:'anchor'
   * — the anchor entry (delegates to recordAnchor; no Appraisal because
   * anchor has no question and is not an appraisal of one).
   *
   * @param {Record<string, unknown>} request
   */
  function appraiseAndCommitUngated(request) {
    if (!isPlainObject(request)) {
      return fail(WRITE_SERVICE_CODES.INVALID, 'request must be a plain object');
    }
    const entry = request.entry === undefined ? CURIOSITY : request.entry;
    if (entry === ANCHOR) return recordAnchorUngated(request);
    if (entry !== CURIOSITY) {
      return {
        ok: false,
        entry: typeof entry === 'string' ? entry : null,
        code: WRITE_SERVICE_CODES.UNKNOWN_ENTRY,
        detail: `unknown entry: ${String(entry)}`,
      };
    }
    return withEntry(
      runOperation(
        request,
        'appraise_and_commit',
        (tx) => appraiseCuriosity(tx, request),
        hydrateAppraisalResult,
      ),
      CURIOSITY,
    );
  }

  /**
   * M1-07 sensitive-card gate for the curiosity entry.
   *
   * Returns:
   *   null                    → not sensitive, or the normal write gate would
   *                             reject anyway: keep the old path unchanged.
   *   {ok:true, pending:true} → sensitive write held as a pending card; no
   *                             MemoryRecord / Appraisal / touch exists yet.
   *   {ok:false, ...}         → card already dismissed/expired (same opKey).
   */
  function sensitiveCardGate(request, entry) {
    if (sensitiveCards === null) return null;
    // M1-06 global pause blocks the automatic write BEFORE any card work:
    // no card, no opKey reservation, no audit. Let the normal path return
    // NOT_OWNER (runOperation checks the same flag before claiming an opKey).
    if (isGlobalAutoPaused(store)) return null;
    const classification = classifySensitivity(request);
    if (!classification.sensitive) return null;

    const normalized = {
      ...request,
      entry,
      sensitivity: sensitivityForRecord(classification.categories),
    };

    // Idempotency comes BEFORE gate re-evaluation: if this entry+opKey already
    // has a card, a same-payload retry must replay its state (even if the gate
    // would now fail for time-based reasons), and a different payload is STALE.
    const existingCard = typeof sensitiveCards.getCardByStageKey === 'function'
      ? sensitiveCards.getCardByStageKey(entry, request.opKey, request.ownerId)
      : null;
    if (existingCard === null) {
      const now = nowIso();
      const gate = entry === ANCHOR
        ? evaluateWriteGate({
          entry: ANCHOR,
          anchorKind: request.anchorKind,
          anchorSourceRef: request.anchorSourceRef,
          ownerConfirmed: request.ownerConfirmed,
          reviewAt: request.reviewAt,
        }, { now })
        : evaluateWriteGate(
          { entry: CURIOSITY, curious: request.curious, herWords: request.herWords },
          { now },
        );
      if (!gate.ok) return null;
    }

    try {
      // One store transaction wraps stage + opKey reservation: a conflicting
      // opKey throws STALE and rolls back the just-created card as well.
      return withStoreTransaction(() => {
        const staged = sensitiveCards.stageSensitive(request, entry);
        if (!staged || staged.ok !== true) {
          return {
            ok: false,
            entry,
            code: staged?.code ?? WRITE_SERVICE_CODES.UNAVAILABLE,
            detail: staged?.detail ?? 'sensitive card staging failed',
          };
        }
        if (staged.status === 'pending') {
          // Occupy the write opKey exactly like a normal write would: same
          // key+payload replays this pending receipt, same key+other payload
          // throws STALE, and no record is written.
          const method = entry === ANCHOR ? 'record_anchor' : 'appraise_and_commit';
          const outcome = store.executeOperation(
            { opKey: request.opKey, method, payload: payloadOf(normalized) },
            () => ({
              ok: true,
              entry,
              pending: true,
              cardId: staged.cardId,
              status: 'pending',
            }),
          );
          if (!isPlainObject(outcome) || !isPlainObject(outcome.result)) {
            throw new MemoryRuleError(
              'UNAVAILABLE',
              'store.executeOperation must return {replayed, result}',
            );
          }
          const card = typeof sensitiveCards.getCard === 'function'
            ? (sensitiveCards.getCard(staged.cardId) ?? staged.card)
            : staged.card;
          if (card.status !== 'pending') {
            return statusFailureForCard(card, entry);
          }
          return {
            ok: true,
            entry,
            pending: true,
            cardId: staged.cardId,
            status: 'pending',
            card,
            classification,
            deduped: staged.deduped === true,
            replayed: outcome.replayed === true,
          };
        }
        if (staged.status === 'accepted' || staged.status === 'do_not_mention') {
          // The owner already made a choice and the original write happened.
          // commitStagedWrite uses a distinct accept-opKey receipt, so this
          // replays the accepted result instead of the pending receipt.
          return commitStagedWrite(normalized);
        }
        return statusFailureForCard(staged.card ?? { id: staged.cardId, status: staged.status }, entry);
      });
    } catch (error) {
      const rawCode = typeof error?.code === 'string' ? error.code : null;
      const code = rawCode === 'OPKEY_CONFLICT'
        ? 'STALE'
        : (rawCode !== null && PASSTHROUGH_ERROR_CODES.has(rawCode) ? rawCode : 'UNAVAILABLE');
      return {
        ok: false,
        entry,
        code,
        detail: error?.message ?? String(error),
      };
    }
  }

  /** Error result for a card that is no longer pending. */
  function statusFailureForCard(card, entry) {
    if (card.status === 'expired') {
      return {
        ok: false,
        entry,
        pending: false,
        code: 'CARD_EXPIRED',
        cardId: card.id,
        status: card.status,
        card,
        detail: 'sensitive card expired before a choice was made',
      };
    }
    return {
      ok: false,
      entry,
      pending: false,
      code: 'CARD_SETTLED',
      cardId: card.id,
      status: card.status,
      card,
      detail: `sensitive card is ${card.status}; nothing was written`,
    };
  }

  /**
   * M1-07 gated curiosity entry. Sensitive requests that pass the write gate
   * are held as a pending card (no record); everything else is unchanged.
   * @param {Record<string, unknown>} request
   */
  function appraiseAndCommit(request) {
    if (!isPlainObject(request)) {
      return fail(WRITE_SERVICE_CODES.INVALID, 'request must be a plain object');
    }
    const entry = request.entry === undefined ? CURIOSITY : request.entry;
    if (entry === ANCHOR) return recordAnchor(request);
    if (entry !== CURIOSITY) {
      return {
        ok: false,
        entry: typeof entry === 'string' ? entry : null,
        code: WRITE_SERVICE_CODES.UNKNOWN_ENTRY,
        detail: `unknown entry: ${String(entry)}`,
      };
    }
    const gated = sensitiveCardGate(request, CURIOSITY);
    if (gated !== null) return gated;
    return appraiseAndCommitUngated(request);
  }

  // -----------------------------------------------------------------------
  // record_anchor (Anchor Gate)
  // -----------------------------------------------------------------------

  function anchorRejected(tx, at, code, detail) {
    tx.insertAudit(auditRow({
      at,
      actor: 'owner',
      action: WRITE_SERVICE_AUDIT.ANCHOR_REJECTED,
      objectType: 'am_record',
      objectId: null,
      note: `gate=${code}`,
    }));
    return detail === undefined
      ? { ok: false, entry: ANCHOR, code }
      : { ok: false, entry: ANCHOR, code, detail };
  }

  function recordAnchorInner(tx, request) {
    const now = nowIso();
    if (hasOwn(request, 'confidence') || hasOwn(request, 'confidenceAfter')) {
      return anchorRejected(
        tx,
        now,
        WRITE_SERVICE_CODES.INVALID,
        'confidence is computed by the server; confidence/confidenceAfter input is not accepted',
      );
    }
    const gate = evaluateWriteGate(
      {
        entry: ANCHOR,
        anchorKind: request.anchorKind,
        anchorSourceRef: request.anchorSourceRef,
        ownerConfirmed: request.ownerConfirmed,
        reviewAt: request.reviewAt,
      },
      { now },
    );
    if (!gate.ok) return anchorRejected(tx, now, gate.code);

    if (!isNonEmptyString(request.gist)) {
      return anchorRejected(tx, now, WRITE_SERVICE_CODES.INVALID, 'gist must be a non-blank string');
    }
    const kind = request.kind === undefined ? 'episodic' : request.kind;
    if (!RECORD_KINDS.includes(kind)) {
      return anchorRejected(tx, now, WRITE_SERVICE_CODES.INVALID, 'kind is not a MemoryRecord kind');
    }
    const domain = request.domain === undefined ? 'world' : request.domain;
    if (!DOMAINS.includes(domain)) {
      return anchorRejected(tx, now, WRITE_SERVICE_CODES.INVALID, `domain must be one of ${DOMAINS.join(', ')}`);
    }
    const sensitivity = request.sensitivity === undefined ? 'none' : request.sensitivity;
    if (!SENSITIVITIES.includes(sensitivity)) {
      return anchorRejected(tx, now, WRITE_SERVICE_CODES.INVALID, `sensitivity must be one of ${SENSITIVITIES.join(', ')}`);
    }
    if (request.pinned !== undefined && typeof request.pinned !== 'boolean') {
      return anchorRejected(tx, now, WRITE_SERVICE_CODES.INVALID, 'pinned must be a boolean');
    }
    let herWords = null;
    if (request.herWords !== undefined && request.herWords !== null) {
      if (typeof request.herWords !== 'string') {
        return anchorRejected(tx, now, WRITE_SERVICE_CODES.INVALID, 'herWords must be a string or null');
      }
      if (request.herWords.trim().length > 0) herWords = request.herWords;
    }
    const reviewAt = toIsoTime(request.reviewAt, 'reviewAt');

    const confidenceResult = evaluateConfidence([], {
      entry: ANCHOR,
      now,
      anchorKind: request.anchorKind,
      anchorSourceRef: request.anchorSourceRef,
      ownerConfirmed: true,
      reviewAt,
      kind,
      herWords,
      allowActive,
    });

    const recordId = nextId('record');
    const record = {
      id: recordId,
      kind,
      entry: ANCHOR,
      domain,
      gist: request.gist,
      herWords,
      anchorKind: request.anchorKind,
      anchorSourceRef: request.anchorSourceRef,
      ownerConfirmed: true,
      reviewAt,
      pinned: request.pinned === true,
      paused: false,
      sensitivity,
      fromQuestionId: null,
      confidence: confidenceResult.confidence,
      importance: DEFAULT_IMPORTANCE,
      storageStrength: DEFAULT_STORAGE_STRENGTH,
      retrievalStrength: DEFAULT_RETRIEVAL_STRENGTH,
      state: confidenceResult.state,
      validFrom: now,
      validTo: null,
      expiresAt: null,
      supersedes: null,
      supersededBy: null,
      scope: 'owner:desk',
      propositionId: null,
      // anchor does not take part in the 14/28 curiosity lifecycle. These are
      // the schema's NOT NULL inert defaults (entry=anchor excludes decay/touch).
      curiosityState: 'fresh',
      lastTouchedAt: now,
      touchCount: 0,
      touchKinds: [],
      downgradedAt: null,
      policyVersion,
      createdAt: now,
      updatedAt: now,
    };
    tx.insertRecord(record);
    tx.insertAudit(auditRow({
      at: now,
      actor: 'owner',
      action: WRITE_SERVICE_AUDIT.ANCHOR_RECORDED,
      objectType: 'am_record',
      objectId: recordId,
      note: `entry=anchor;anchorKind=${request.anchorKind};state=${confidenceResult.state}`,
    }));
    // X-01 §A1: safety anchors are provisional and must tell the owner
    // immediately, with an undo path. Persist only the notice status row
    // (ids/status/timestamps — never the body); the readable notice view is
    // returned on the write result and in control.listSafetyNotices.
    if (request.anchorKind === 'safety') {
      if (typeof tx.setMeta === 'function') {
        tx.setMeta(anchorSafetyNoticeKey(recordId), JSON.stringify({
          noticeId: recordId,
          recordId,
          status: 'pending',
          createdAt: now,
          updatedAt: now,
          acknowledgedAt: null,
          revokedAt: null,
        }));
      }
      tx.insertAudit(auditRow({
        at: now,
        actor: 'owner',
        action: WRITE_SERVICE_AUDIT.ANCHOR_SAFETY_NOTIFIED,
        objectType: 'am_record',
        objectId: recordId,
        note: 'notice=pending;anchorKind=safety',
      }));
    }
    return {
      ok: true,
      entry: ANCHOR,
      recordId,
    };
  }

  /**
   * Anchor Gate entry, 设计 §4.7 `record_anchor`. Does NOT require curious;
   * does NOT write an Appraisal or belief; writes entry='anchor'.
   *
   * @param {Record<string, unknown>} request
   */
  function recordAnchorUngated(request) {
    if (!isPlainObject(request)) {
      return fail(WRITE_SERVICE_CODES.INVALID, 'request must be a plain object');
    }
    if (request.entry !== undefined && request.entry !== ANCHOR) {
      return {
        ok: false,
        entry: typeof request.entry === 'string' ? request.entry : null,
        code: WRITE_SERVICE_CODES.UNKNOWN_ENTRY,
        detail: 'record_anchor only accepts entry=anchor',
      };
    }
    return withEntry(
      runOperation(
        request,
        'record_anchor',
        (tx) => recordAnchorInner(tx, request),
        hydrateAnchorResult,
      ),
      ANCHOR,
    );
  }

  /**
   * M1-07 gated `record_anchor` entry. Sensitive anchors that pass the anchor
   * gate are held as a pending card (no record); everything else is unchanged.
   */
  function recordAnchor(request) {
    if (!isPlainObject(request)) {
      return fail(WRITE_SERVICE_CODES.INVALID, 'request must be a plain object');
    }
    if (request.entry !== undefined && request.entry !== ANCHOR) {
      return {
        ok: false,
        entry: typeof request.entry === 'string' ? request.entry : null,
        code: WRITE_SERVICE_CODES.UNKNOWN_ENTRY,
        detail: 'record_anchor only accepts entry=anchor',
      };
    }
    const gated = sensitiveCardGate(request, ANCHOR);
    if (gated !== null) return gated;
    return recordAnchorUngated(request);
  }

  /**
   * M1-07 integration seam, ONLY for sensitive-card accept/doNotMention:
   * commit a card's stored request without the sensitive-card pre-check.
   * It still runs the exact same write gate / anchor gate / validation /
   * confidence policy / opKey idempotency as the normal path.
   */
  function commitStagedWrite(request) {
    if (!isPlainObject(request)) {
      return fail(WRITE_SERVICE_CODES.INVALID, 'request must be a plain object');
    }
    // FM-03/BH2: a sensitive event held as a pending card is materialized only
    // after the owner's accept/doNotMention. It has no questionId (projected
    // events are not appraisals), so it takes this explicit event-projection
    // branch instead of appraiseAndCommitUngated.
    if (request.eventProjection === true) return commitStagedEvent(request);
    const entry = request.entry === undefined ? CURIOSITY : request.entry;
    if (entry !== CURIOSITY && entry !== ANCHOR) {
      return {
        ok: false,
        entry: typeof entry === 'string' ? entry : null,
        code: WRITE_SERVICE_CODES.UNKNOWN_ENTRY,
        detail: `unknown entry: ${String(entry)}`,
      };
    }
    // The original opKey is occupied by the PENDING receipt written at stage
    // time. Use a deterministic, separate receipt key for the actual commit
    // so the normal write can execute (and later replay) without colliding
    // with that pending receipt.
    const committed = isNonEmptyString(request.opKey)
      ? { ...request, opKey: `sensitive-card-commit:${entry}:${request.opKey}` }
      : request;
    return entry === ANCHOR
      ? recordAnchorUngated(committed)
      : appraiseAndCommitUngated(committed);
  }

  /** Materialize one owner-accepted event card into a provisional episodic record. */
  function commitStagedEvent(request) {
    const eventId = typeof request.eventId === 'string' && request.eventId.length > 0
      ? request.eventId
      : null;
    const text = typeof request.herWords === 'string' && request.herWords.trim().length > 0
      ? request.herWords
      : null;
    if (eventId === null || text === null) {
      return fail(WRITE_SERVICE_CODES.INVALID, 'event projection requires eventId and herWords');
    }
    const at = nowIso();
    const recordId = nextId('record');
    const record = newCuriosityRecord({
      id: recordId,
      now: at,
      gist: text,
      herWords: text,
      domain: request.domain === undefined ? 'world' : request.domain,
      ...(typeof request.sensitivity === 'string' ? { sensitivity: request.sensitivity } : {}),
      policyVersion,
    });
    delete record.evidenceIds;
    store.insertRecord(record);
    if (typeof store.insertAudit === 'function') {
      store.insertAudit({
        id: nextId('audit'),
        at,
        actor: 'owner',
        action: 'event_projection_accepted',
        objectType: 'am_record',
        objectId: recordId,
        beforeHash: null,
        afterHash: null,
        policyVersion,
        note: `eventId=${eventId};card=accepted`,
      });
    }
    // Update the event ledger's record link (never re-add raw text).
    try {
      if (typeof store.getMeta === 'function' && typeof store.setMeta === 'function') {
        const raw = store.getMeta(EVENT_LEDGER_META_PREFIX + eventId);
        if (typeof raw === 'string') {
          const entry = JSON.parse(raw);
          if (entry && typeof entry === 'object' && !entry.recordId) {
            store.setMeta(EVENT_LEDGER_META_PREFIX + eventId, JSON.stringify({
              ...entry,
              recordId,
              status: 'accepted',
              acceptedAt: at,
              text: null,
              title: null,
            }));
          }
        }
      }
    } catch {
      // The record is the durable result; a ledger-link failure is recoverable.
    }
    return { ok: true, entry: CURIOSITY, recordId, record };
  }

  /**
   * Optional convenience router matching the handle's `write`: entry picks
   * exactly one gate and unknown entries are rejected. Missing entry defaults
   * to curiosity (appraise_and_commit) so it cannot be used to skip a gate.
   */
  function write(request) {
    if (!isPlainObject(request)) {
      return fail(WRITE_SERVICE_CODES.INVALID, 'request must be a plain object');
    }
    if (request.entry === ANCHOR) return recordAnchor(request);
    if (request.entry === undefined || request.entry === CURIOSITY) {
      return appraiseAndCommit(request);
    }
    return {
      ok: false,
      entry: typeof request.entry === 'string' ? request.entry : null,
      code: WRITE_SERVICE_CODES.UNKNOWN_ENTRY,
      detail: `unknown entry: ${String(request.entry)}`,
    };
  }

  const service = {
    openQuestion,
    appraiseAndCommit,
    recordAnchor,
    write,
    commitStagedWrite,
  };
  // Design names are snake_case; expose both spellings without duplicating code.
  service.open_question = openQuestion;
  service.appraise_and_commit = appraiseAndCommit;
  service.record_anchor = recordAnchor;
  service.commit_staged_write = commitStagedWrite;

  // -----------------------------------------------------------------------
  // M15-09 inquiry budget / Evidence validation, exposed beside the other
  // write entries. This is the provider-owned local path only (the injected
  // transport is the only code that could leave the process); M0-07 / DEC-09
  // are still open, so fish's native web tools are not covered or claimed.
  // -----------------------------------------------------------------------
  const inquiryService = createInquiryService({
    store,
    now: nowOption,
    newId: idFactory,
    policyVersion,
    ...(opts.searchTransport === undefined ? {} : { searchTransport: opts.searchTransport }),
    ...(opts.fetchTransport === undefined ? {} : { fetchTransport: opts.fetchTransport }),
    ...(opts.inquiryBudget === undefined ? {} : { budget: opts.inquiryBudget }),
    ...(opts.dailyAutoInquiryLimit === undefined
      ? {}
      : { dailyAutoLimit: opts.dailyAutoInquiryLimit }),
  });
  service.beginInquiry = inquiryService.beginInquiry;
  service.begin_inquiry = inquiryService.beginInquiry;
  service.recordEvidence = inquiryService.recordEvidence;
  service.record_evidence = inquiryService.recordEvidence;
  service.curiositySearch = inquiryService.curiositySearch;
  service.curiosityFetch = inquiryService.curiosityFetch;
  service.curiosity_search = inquiryService.curiosity_search;
  service.curiosity_fetch = inquiryService.curiosity_fetch;
  Object.defineProperty(service, 'inquiryService', {
    enumerable: true,
    configurable: true,
    value: inquiryService,
  });

  // -----------------------------------------------------------------------
  // M1-07 sensitivity gate wiring.
  //
  // The project's real store (Repository) has the metadata + DoNotMention +
  // audit methods createSensitiveCardService needs. We create the shared
  // card service here so appraiseAndCommit/recordAnchor can never silently
  // write a sensitive record; the same service is exposed as
  // writeService.sensitiveCards for the control plane / provider.
  //
  // (sensitiveCards can be injected in tests / alternate wiring, but it must
  // expose stageSensitive; there is intentionally no "disable the gate" flag.)
  // -----------------------------------------------------------------------
  if (sensitiveCards === null) {
    const requiredCardStore = ['getMeta', 'setMeta', 'listMeta', 'insertAudit', 'insertDoNotMention'];
    const missingCardStore = requiredCardStore.filter((method) => typeof store[method] !== 'function');
    if (missingCardStore.length > 0) {
      throw new MemoryRuleError(
        'INVALID',
        `createWriteService: M1-07 sensitive cards need store.${missingCardStore.join('/')} (Repository-compatible store)`,
      );
    }
    sensitiveCards = createSensitiveCardService({
      store,
      writeService: service,
      now: nowIso,
      newId: nextId,
      policyVersion,
      ...(opts.sensitiveCardTtlMs === undefined ? {} : { cardTtlMs: opts.sensitiveCardTtlMs }),
    });
  }
  Object.defineProperty(service, 'sensitiveCards', {
    enumerable: true,
    configurable: true,
    value: sensitiveCards,
  });
  return service;
}
