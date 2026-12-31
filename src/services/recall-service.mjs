/**
 * M1-05 — Recall Router (read-only service) for owner:desk.
 *
 * 设计依据 (design v1.1 / architecture v1.1):
 *  - 同一份记忆库、同一个 Repository；mode 只影响排序（domain 权重），不改 record。
 *  - 只读：不调用 curiosity_touch，不写 record / touch / audit / meta。
 *    50 次 recall / 自动浮现 / 注入都不改 lastTouchedAt、touchCount、curiosityState。
 *  - 状态过滤：state ∈ {active, provisional}；disputed / expired / retracted /
 *    forgotten / superseded 不进普通召回；paused 跳过；scope 必须是 owner:desk。
 *  - DoNotMention 是一等硬过滤（state=active、未过期、scope 命中；target=record 或 term），
 *    优先于相关性与 mode；过期 / 撤销后自然恢复可见（记录从未被删）。
 *  - dormant（entry=curiosity 且 curiosityState='dormant'）默认不召回；强线索
 *    （调用方 strongCue:true、entities 命中，或 ≥3 个线索词且覆盖 ≥0.5）才可作为
 *    低优先候选（score × 0.3）；状态不变。
 *  - topK 缺省 5（fish 的 brief 会给 8）；关键是不依赖 embedding / FTS。
 *  - 权限 / 内部错误 → 空结果，不阻塞本轮（不 throw）。
 *  - M15-04: mode decision comes from `routeMode` (explicit mode → explicit
 *    intent → deterministic cue words → ambiguous/default mixed) and the
 *    result reports modeSource/modeReason/modeSignals for explainability.
 *    Optional `indexer` (M15-03 `createIndexer().search`) is the candidate
 *    source; its candidate ids are re-hydrated and put through ALL recall
 *    hard filters again (indexer is never a permission bypass). If the
 *    indexer is absent/fails/returns no usable candidate, fall back to the
 *    canonical keyword scan. `candidateSource` records which path was used.
 *
 * ---------------------------------------------------------------------------
 * Provider handle 接法（供 M1-03 的 provider / handle 使用）
 * ---------------------------------------------------------------------------
 *   import { createRecallService } from '../services/recall-service.mjs';
 *   const recallService = createRecallService({
 *     store: repository,                      // 真 Repository（只读方法）
 *     now: () => new Date().toISOString(),     // 或 () => fixedIso
 *     authorize: (request) => gate.allowsRecall(request), // 可选；见下
 *     sanitizeMemory: descriptor.sanitizeMemory,          // 可选
 *     isPaused: () => descriptor.isPaused(),               // 可选（全局暂停）
 *     isEnabled: () => descriptor.isEnabled(),             // 可选
 *   });
 *
 *   // handle.recall(args: { sessionId, context, query, topK }) -> 直接可交回 fish：
 *   handle.recall = (args) => recallService.recall({ ...args, mode: modeForThisTurn });
 *   //   { ok, hits, files, errors, gaps, questions, mode, topK }
 *   //   fish 直接读 files[] / errors[]；拒绝/失败时 files=[] errors=['NOT_OWNER'|'UNAVAILABLE']。
 *   //   hits: [{ record, matchedWhy, score, relevance, matchedTerms, dormant, ... }]
 *   //   questions: [{ question, score, matchedWhy }] （projection 用，最多每轮展示 1 条）
 *
 *   // handle.read(args: { sessionId, context, id }) -> fish 的 read 形状（或 null）：
 *   handle.read = (args) => recallService.read(args);
 *   //   { ref:{id}, body, title, record, clue, source, uncertainty } | null
 *
 * 入参 (recall)：
 *   { sessionId, context?, channelId?, query?, topK?, mode?, questionId?,
 *     clues?: { herWords?, entities?: string[], timeRange?: {from?, to?} },
 *     strongCue?: boolean }
 *   - query 是 fish handle 的入参；clues 是设计 §6 内部接口的形状；两者可同时给。
 *   - mode ∈ companion|task|mixed；缺失 / 歧义 → mixed。也读 context.mode。
 *   - questionId 会读取 am_question（getQuestion）来补 cue 与 gaps；不写任何字段
 *     （尤其不写 lastShownTurnId —— 去重游标由 projection 的 turn-scope state 管）。
 *
 * 权限：
 *   - 缺省：sessionId 非空 且 context.channelId（或 top-level channelId）=== 'owner:desk'。
 *   - 传入 authorize(request) 时以它为准（它必须自己完成 M1-03 Session Gate 的
 *     绑定 / isEnabled / 未暂停 / sessions / 台账归属 / owner:desk 检查）。
 *   - 另可传 isPaused() / isEnabled()：任一为 true/false 时拒绝（NOT_OWNER）。
 *   - M1-06 全局暂停：store 提供 getMeta 时读 am_meta 'control.global_paused'；
 *     值为 '1' 时自动 recall / read 一律拒绝（NOT_OWNER / null），控制面不受影响。
 *   - M1-06 tombstone：store 提供 getTombstone 时，已 tombstone 的 record 一律过滤。
 *   - 拒绝时返回 { ok:false, code:'NOT_OWNER', hits:[], files:[], errors:['NOT_OWNER'], ... }。
 *   - 内部异常同样返回空结果 { ok:false, code:'UNAVAILABLE', errors:['UNAVAILABLE'], ... }。
 *   - 可选 timeoutMs + clock()：扫描超过预算即放弃并返回空 UNAVAILABLE（不阻塞本轮）。
 *
 * store port（与 src/storage/repository.mjs 的 Repository 同名同形，全同步）：
 *   findRecords({}) -> MemoryRecord[]
 *   getRecord(id) -> MemoryRecord | null
 *   findDoNotMentions({}) -> DoNotMention[]
 *   findQuestions({}) -> OpenQuestion[]          （可选）
 *   getQuestion(id) -> OpenQuestion | null       （可选）
 *   —— 只调用这些读方法；本模块没有任何写 store 的调用。
 *
 * 排序（最小实现，无 embedding）：
 *   relevance = 命中线索词权重 / 全部线索词权重
 *   score = (0.60·relevance + 0.22·importance + 0.18·retrievalStrength)
 *           × modeAffinity(mode, domain) × (dormant ? 0.3 : 1) (+0.03 if timeRange 命中)
 *   tie-break: retrievalStrength ↓, importance ↓, createdAt ↑, id ↑
 *   modeAffinity 表见 MODE_AFFINITY（companion: shared/self 高、task 低；
 *   task: task/world 高、shared 背景；mixed: task/shared 平衡）。
 *   OpenQuestion 候选：state=open，按 expectedInfoGain × learnability ÷ (cost+1)
 *   排序（缺字段不硬造分数，排在有估值的之后）；每轮最多展示 1 条由 projection 管。
 */

import { MemoryRuleError } from '../core/errors.mjs';
import { DEFAULT_IMPORTANCE, DEFAULT_RETRIEVAL_STRENGTH } from '../core/constants.mjs';
import { toEpochMs } from '../core/time.mjs';
import {
  buildRecordClue,
  clueBlock,
  normalizeMode,
} from './projection.mjs';
import { isGlobalAutoPaused } from './control-flags.mjs';
import { routeMode } from './mode-router.mjs';
import { emitTelemetry } from '../telemetry/collector.mjs';
import { planSemanticCues, expandedSemanticTerms, matchSemanticCues } from './semantic-cues.mjs';
import {
  activeDoNotMentions,
  loadDoNotMentionMatcher,
  makeDoNotMentionMatcher,
  passesHardFilters,
  scopeApplies,
} from './dnm.mjs';

// Backward-compatible re-exports: the DNM matcher is now shared through
// services/dnm.mjs (M15-07) rather than implemented privately here.
export { activeDoNotMentions, makeDoNotMentionMatcher, scopeApplies };

export const RECALL_CODES = Object.freeze({
  NOT_OWNER: 'NOT_OWNER',
  INVALID: 'INVALID',
  UNAVAILABLE: 'UNAVAILABLE',
});

export const RECALL_DEFAULT_TOP_K = 5;
export const RECALL_MAX_TOP_K = 50;
export const RECALL_INDEX_CANDIDATE_LIMIT = 100;
export const RECALL_PROVIDER_SOURCE = 'associative-memory-provider:recall';

/** Domain weighting per mode. Mode only re-orders; it never mutates a record. */
export const MODE_AFFINITY = Object.freeze({
  companion: Object.freeze({ shared: 1.25, self: 1.15, world: 1.05, task: 0.6 }),
  task: Object.freeze({ task: 1.25, world: 1.15, shared: 0.8, self: 0.7 }),
  mixed: Object.freeze({ task: 1.1, shared: 1.1, self: 1.0, world: 1.0 }),
});

export function modeAffinity(mode, domain) {
  const table = MODE_AFFINITY[normalizeMode(mode)];
  return typeof domain === 'string' && Object.hasOwn(table, domain) ? table[domain] : 1;
}

const WORD_RUN = /[\p{L}\p{N}]+/gu;
const HAN_RUN = /^\p{Script=Han}+$/u;
const HAN_STOP_CHARS = new Set(Array.from('的了呢吧啊我你他她它是吗在有就也和与这那个一会能要想要说把被给到去来上下里中么什很还又都只而或但因所之其及等着过得地'));
const HAN_STOP_BIGRAMS = new Set([
  '什么', '怎么', '为什么', '这个', '那个', '就是', '还是', '我们', '你们', '他们', '她们',
  '可以', '一个', '没有', '不是', '但是', '然后', '因为', '所以', '如果', '知道', '真的',
  '已经', '现在', '时候', '觉得', '记得', '一下', '这样', '那样', '这里', '那里', '可能',
]);
const LATIN_STOP = new Set([
  'the', 'and', 'for', 'are', 'was', 'were', 'that', 'this', 'with', 'from', 'have', 'has',
  'had', 'you', 'your', 'but', 'not', 'can', 'will', 'would', 'should', 'could', 'about',
  'into', 'then', 'than', 'them', 'they', 'its', 'it', 'is', 'in', 'on', 'of', 'to', 'a', 'an', 'i',
]);

/**
 * CJK bigrams + latin words from a cue text. Returned with more specific
 * terms (entities, whole short runs) weighted higher.
 * @param {string | string[]} cue
 * @returns {Array<{term: string, weight: number}>}
 */
export function extractCueTerms(cue) {
  const text = Array.isArray(cue)
    ? cue.filter((part) => typeof part === 'string').join(' ')
    : (typeof cue === 'string' ? cue : '');
  const normalized = text.normalize('NFKC').toLowerCase();
  const weights = new Map();
  const add = (term, weight) => {
    if (!term) return;
    const previous = weights.get(term);
    if (previous === undefined || previous < weight) weights.set(term, weight);
  };

  for (const run of normalized.match(WORD_RUN) ?? []) {
    if (HAN_RUN.test(run)) {
      const chars = Array.from(run);
      if (chars.length === 1) {
        if (!HAN_STOP_CHARS.has(run)) add(run, 0.5);
      } else {
        for (let index = 0; index + 1 < chars.length; index += 1) {
          const bigram = chars[index] + chars[index + 1];
          if (!HAN_STOP_BIGRAMS.has(bigram)) add(bigram, 1);
        }
        if (chars.length <= 8) add(run, 1.2);
      }
    } else if (run.length >= 2 && !LATIN_STOP.has(run)) {
      add(run, 1.4);
    }
  }
  return [...weights.entries()].slice(0, 48).map(([term, weight]) => ({ term, weight }));
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isPromiseLike(value) {
  return value !== null
    && (typeof value === 'object' || typeof value === 'function')
    && typeof value.then === 'function';
}

function normalizeText(value) {
  return typeof value === 'string' ? value.normalize('NFKC').toLowerCase() : '';
}

function recordHaystack(record) {
  return `${normalizeText(record?.gist)} ${normalizeText(record?.herWords)}`;
}

function questionHaystack(question) {
  const gap = question?.gap && typeof question.gap === 'object' ? question.gap.missing : '';
  return `${normalizeText(question?.text)} ${normalizeText(question?.herWords)} ${normalizeText(gap)}`;
}

function unitNumber(value, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(1, Math.max(0, number));
}

function unitOrNull(value) {
  if (value === null || value === undefined || value === '') return null;
  const number = Number(value);
  if (!Number.isFinite(number)) return null;
  return Math.min(1, Math.max(0, number));
}

function parseTime(value) {
  if (value === null || value === undefined || value === '') return null;
  try {
    return toEpochMs(value);
  } catch {
    return null;
  }
}

function parseTimeRange(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const from = parseTime(raw.from);
  const to = parseTime(raw.to);
  if (from === null && to === null) return null;
  return { from, to };
}

function inTimeWindow(record, range) {
  if (range === null) return false;
  const stamps = [record.validFrom, record.lastTouchedAt, record.createdAt]
    .map(parseTime)
    .filter((value) => value !== null);
  return stamps.some((stamp) => (range.from === null || stamp >= range.from)
    && (range.to === null || stamp <= range.to));
}

function normalizeTopK(raw) {
  if (raw === undefined || raw === null) return RECALL_DEFAULT_TOP_K;
  const number = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(number)) return RECALL_DEFAULT_TOP_K;
  const integer = Math.trunc(number);
  if (integer < 0) return RECALL_DEFAULT_TOP_K;
  return Math.min(integer, RECALL_MAX_TOP_K);
}

/**
 * A tombstone wins over any leftover record flags: a forgotten record must
 * never be recalled or read, even if its state were changed afterwards.
 * Stores without getTombstone (small read-only fakes) skip this check.
 */
function hasTombstone(store, recordId) {
  if (typeof store.getTombstone !== 'function') return false;
  return Boolean(store.getTombstone(recordId));
}

function isDormant(record) {
  return record.entry === 'curiosity' && record.curiosityState === 'dormant';
}

/** expectedInfoGain × learnability ÷ (cost + 1); null when values are absent. */
function questionValue(question) {
  const gain = unitOrNull(question.expectedInfoGain);
  const learnability = unitOrNull(question.learnability);
  if (gain === null || learnability === null) return null;
  const cost = question.cost && typeof question.cost === 'object' ? question.cost : {};
  const queries = Number(cost.queries);
  const fetches = Number(cost.fetches);
  const totalCost = (Number.isFinite(queries) && queries > 0 ? queries : 0)
    + (Number.isFinite(fetches) && fetches > 0 ? fetches : 0);
  return (gain * learnability) / (totalCost + 1);
}

/**
 * @param {{ store: object, now?: Function|unknown, authorize?: Function,
 *           sanitizeMemory?: Function, isPaused?: Function, isEnabled?: Function,
 *           timeoutMs?: number, clock?: Function, indexer?: object }} options
 */
export function createRecallService(options = {}) {
  const opts = options ?? {};
  const telemetry = opts.telemetry ?? null;
  const store = opts.store;
  if (
    store === null
    || typeof store !== 'object'
    || typeof store.findRecords !== 'function'
    || typeof store.findDoNotMentions !== 'function'
    || typeof store.getRecord !== 'function'
  ) {
    throw new MemoryRuleError(
      'INVALID',
      'createRecallService: store port with findRecords/findDoNotMentions/getRecord is required',
    );
  }
  if (opts.authorize !== undefined && typeof opts.authorize !== 'function') {
    throw new MemoryRuleError('INVALID', 'createRecallService: authorize must be a function');
  }
  if (opts.sanitizeMemory !== undefined && typeof opts.sanitizeMemory !== 'function') {
    throw new MemoryRuleError('INVALID', 'createRecallService: sanitizeMemory must be a function');
  }
  const nowOption = opts.now;
  const sanitizeMemory = opts.sanitizeMemory;
  const timeoutMs = Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : null;
  const clock = typeof opts.clock === 'function' ? opts.clock : () => Date.now();

  function currentMs() {
    const raw = typeof nowOption === 'function' ? nowOption() : (nowOption ?? new Date());
    try {
      return toEpochMs(raw);
    } catch {
      return null;
    }
  }

  /** X-07: mode-route and candidate events from the real recall result. */
  function emitRecallTelemetry(request, result, decision) {
    if (!result || result.ok !== true) return;
    const turnId = typeof request?.turnId === 'string' && request.turnId.length > 0
      ? request.turnId
      : null;
    if (turnId !== null) {
      emitTelemetry(telemetry, {
        metric: 'mode_route',
        turnId,
        mode: decision.mode,
        ...(typeof request?.selfInitiated === 'boolean'
          ? { selfInitiated: request.selfInitiated }
          : {}),
        ...(typeof request?.userRequested === 'boolean'
          ? { userRequested: request.userRequested }
          : {}),
      });
    }
    for (const hit of Array.isArray(result.hits) ? result.hits : []) {
      const recordId = hit?.record?.id ?? hit?.id;
      if (typeof recordId !== 'string' || recordId.length === 0) continue;
      emitTelemetry(telemetry, {
        metric: 'recall_candidate',
        recordId,
        mode: decision.mode,
        ...(turnId === null ? {} : { turnId }),
      });
    }
  }

  function isAuthorized(request) {
    try {
      if (typeof opts.isPaused === 'function' && opts.isPaused()) return false;
      if (typeof opts.isEnabled === 'function' && !opts.isEnabled()) return false;
      // M1-06: the owner's persisted global pause (am_meta) blocks automatic
      // recall / read for every caller, even one with an injected authorize.
      if (isGlobalAutoPaused(store)) return false;
    } catch {
      return false;
    }
    if (typeof opts.authorize === 'function') {
      try {
        const verdict = opts.authorize(request);
        if (isPromiseLike(verdict)) return false;
        if (verdict === true) return true;
        return Boolean(verdict && typeof verdict === 'object' && verdict.allowed === true);
      } catch {
        return false;
      }
    }
    const sessionId = request?.sessionId;
    if (typeof sessionId !== 'string' || sessionId.trim().length === 0) return false;
    const channelId = request?.context?.channelId ?? request?.channelId;
    return channelId === 'owner:desk';
  }

  function contextOf(request) {
    const context = isPlainObject(request?.context) ? request.context : {};
    const channelId = typeof context.channelId === 'string'
      ? context.channelId
      : (typeof request?.channelId === 'string' ? request.channelId : 'owner:desk');
    return {
      sessionId: typeof request?.sessionId === 'string' ? request.sessionId : '',
      channelId,
    };
  }

  /** Boolean deadline probe; with no timeoutMs it always returns false. */
  function makeDeadline() {
    if (timeoutMs === null) return () => false;
    const started = clock();
    return () => clock() - started > timeoutMs;
  }

  function emptyResult(code, mode, topK, detail) {
    const out = {
      ok: code === null,
      hits: [],
      files: [],
      errors: code === null ? [] : [code],
      gaps: [],
      questions: [],
      mode,
      topK,
    };
    if (code !== null) out.code = code;
    if (detail !== undefined) out.detail = detail;
    return out;
  }

  function buildTerms(request, question) {
    const parts = [];
    if (typeof request.query === 'string') parts.push(request.query);
    const clues = isPlainObject(request.clues) ? request.clues : {};
    if (typeof clues.herWords === 'string') parts.push(clues.herWords);
    if (question) {
      if (typeof question.herWords === 'string') parts.push(question.herWords);
      if (typeof question.text === 'string') parts.push(question.text);
      if (question.gap && typeof question.gap.missing === 'string') parts.push(question.gap.missing);
    }
    const weights = new Map();
    for (const term of extractCueTerms(parts)) weights.set(term.term, term.weight);
    if (Array.isArray(clues.entities)) {
      for (const entity of clues.entities) {
        if (typeof entity !== 'string') continue;
        const term = normalizeText(entity).trim();
        if (term.length === 0) continue;
        weights.set(term, Math.max(weights.get(term) ?? 0, 2.2));
      }
    }
    return [...weights.entries()].map(([term, weight]) => ({ term, weight }));
  }

  /**
   * M15-04 follow-up (G5 F1): recall's read views carry the record's
   * evidenceIds exactly as the Repository's record<->evidence link has them.
   * This is a read-only join; it never changes filtering or permission.
   * Minimal store fakes without evidence support are left untouched.
   */
  function hydrateEvidenceIds(record) {
    if (!record || typeof record !== 'object') return record;
    if (Array.isArray(record.evidenceIds)) return record;
    if (typeof record.id !== 'string' || record.id.length === 0) return record;
    if (typeof store.getRecordWithEvidence === 'function') {
      const hydrated = store.getRecordWithEvidence(record.id);
      if (isPromiseLike(hydrated)) throw new Error('store.getRecordWithEvidence returned a promise');
      if (hydrated && typeof hydrated === 'object') return hydrated;
    }
    if (typeof store.listRecordEvidence === 'function') {
      const ids = store.listRecordEvidence(record.id);
      if (isPromiseLike(ids)) throw new Error('store.listRecordEvidence returned a promise');
      if (Array.isArray(ids)) return { ...record, evidenceIds: [...ids] };
    }
    return record;
  }

  function readRecordForRecall(id) {
    const getter = typeof store.getRecordWithEvidence === 'function'
      ? store.getRecordWithEvidence
      : store.getRecord;
    if (typeof getter !== 'function') return null;
    const record = getter.call(store, id);
    if (isPromiseLike(record)) throw new Error('store record read returned a promise');
    return record ?? null;
  }

  function fileForHit(hit) {
    const clue = buildRecordClue(hit.record, { sanitizeMemory, matchedWhy: hit.matchedWhy });
    const content = clueBlock(clue);
    return {
      id: hit.record.id,
      name: `记忆线索：${clue.title}`,
      title: clue.title,
      description: `${hit.matchedWhy}｜不确定：${clue.uncertainty}`,
      content,
      entry: { title: clue.title, content },
      provider: 'associative-memory-provider',
      source: RECALL_PROVIDER_SOURCE,
      recordId: hit.record.id,
      matchedWhy: hit.matchedWhy,
      uncertainty: clue.uncertainty,
      confidence: clue.confidence,
      state: hit.record.state ?? null,
      curiosityState: hit.record.curiosityState ?? null,
      evidenceIds: Array.isArray(hit.record.evidenceIds)
        ? [...hit.record.evidenceIds]
        : (Array.isArray(clue.source?.evidenceIds) ? [...clue.source.evidenceIds] : []),
      dormant: hit.dormant === true,
    };
  }

  function buildIndexerCue(request, question) {
    const parts = [];
    if (typeof request.query === 'string') parts.push(request.query);
    const clues = isPlainObject(request.clues) ? request.clues : {};
    if (typeof clues.herWords === 'string') parts.push(clues.herWords);
    if (Array.isArray(clues.entities)) {
      for (const entity of clues.entities) if (typeof entity === 'string') parts.push(entity);
    }
    if (question) {
      if (typeof question.text === 'string') parts.push(question.text);
      if (typeof question.herWords === 'string') parts.push(question.herWords);
      if (question.gap && typeof question.gap.missing === 'string') parts.push(question.gap.missing);
    }
    return parts.join(' ');
  }

  /**
   * M15-04 candidate source: M15-03 Indexer.search (FTS5 + keyword fallback).
   * Returns null when the indexer is unavailable/fails/yields no usable
   * record so the caller falls back to the canonical scan. Candidate ids are
   * hydrated here but remain subject to recall's own hard filters + scoring.
   */
  function candidatesViaIndexer(request, question, context, nowMs, deadline, cueOverride = null) {
    const indexer = opts.indexer;
    if (!indexer || typeof indexer.search !== 'function') return null;
    let found;
    try {
      found = indexer.search(cueOverride ?? buildIndexerCue(request, question), {
        limit: RECALL_INDEX_CANDIDATE_LIMIT,
        now: new Date(nowMs).toISOString(),
        sessionId: context.sessionId,
        channelId: context.channelId,
      });
    } catch {
      return null;
    }
    if (isPromiseLike(found)) return null;
    if (!found || found.ok === false || !Array.isArray(found.hits)) return null;
    const records = [];
    const seen = new Set();
    for (const hit of found.hits) {
      if (deadline()) throw new Error('recall timeout');
      const id = hit && typeof hit === 'object' ? hit.recordId : null;
      if (typeof id !== 'string' || id.length === 0 || seen.has(id)) continue;
      seen.add(id);
      const record = readRecordForRecall(id);
      if (record) records.push(record);
    }
    if (records.length === 0) return null;
    return {
      records,
      source: 'indexer',
      backend: typeof found.backend === 'string' ? found.backend : null,
    };
  }

  function recallAuthorized(request, mode, topK, deadline) {
    if (deadline()) throw new Error('recall timeout');
    const nowMs = currentMs();
    // round3 R3-F2: an unreadable clock must fail closed (UNAVAILABLE, no hits)
    // rather than skipping validTo / expiresAt filtering.
    if (nowMs === null) throw new Error('recall time unavailable');
    const { sessionId, channelId } = contextOf(request);

    let question = null;
    if (typeof request.questionId === 'string' && request.questionId.length > 0
        && typeof store.getQuestion === 'function') {
      question = store.getQuestion(request.questionId);
      if (isPromiseLike(question)) throw new Error('store.getQuestion returned a promise');
    }

    const terms = buildTerms(request, question);
    const totalWeight = terms.reduce((sum, term) => sum + term.weight, 0);

    const dnm = loadDoNotMentionMatcher(store, { nowMs, sessionId, channelId });
    const semanticPlan = opts.semanticRecall === true ? planSemanticCues(buildIndexerCue(request, question)) : [];
    const expandedTerms = expandedSemanticTerms(semanticPlan);

    // Gaps are recall output too: DoNotMention hard-filters them (round3 R3-F1).
    const gaps = [];
    if (question && !dnm.blocksQuestion(question)) {
      const missing = question.gap?.missing;
      if (typeof missing === 'string' && missing.trim().length > 0) gaps.push(missing.trim());
    }

    const range = parseTimeRange(isPlainObject(request.clues) ? request.clues.timeRange : null);
    const ranked = [];
    let candidateCount = 0;
    function compareHits(left, right) {
      if (right.score !== left.score) return right.score - left.score;
      if (right.retrievalStrength !== left.retrievalStrength) {
        return right.retrievalStrength - left.retrievalStrength;
      }
      if (right.importance !== left.importance) return right.importance - left.importance;
      const leftCreated = left.record.createdAt ?? '';
      const rightCreated = right.record.createdAt ?? '';
      if (leftCreated !== rightCreated) return leftCreated < rightCreated ? -1 : 1;
      if (left.record.id === right.record.id) return 0;
      return left.record.id < right.record.id ? -1 : 1;
    }
    // Only hold the top-K entries, preserving the original stable order and total count.
    function offerHit(hit) {
      candidateCount += 1;
      if (topK === 0) return;
      if (ranked.length === topK && compareHits(hit, ranked[topK - 1]) >= 0) return;
      let lo = 0;
      let hi = ranked.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (compareHits(ranked[mid], hit) <= 0) lo = mid + 1;
        else hi = mid;
      }
      ranked.splice(lo, 0, hit);
      if (ranked.length > topK) ranked.pop();
    }
    let candidateSource = 'scan';
    let indexBackend = null;
    let indexPending = null;

    if (terms.length > 0 && totalWeight > 0) {
      let candidateRecords = null;
      const indexed = candidatesViaIndexer(
        request,
        question,
        { sessionId, channelId },
        nowMs,
        deadline,
      );
      if (indexed !== null) {
        candidateRecords = indexed.records;
        candidateSource = indexed.source;
        indexBackend = indexed.backend;
        // Preserve the original literal candidate budget. Run a separate
        // bounded index lookup for concept aliases and union by record id.
        // A literal search returning no records already triggers the normal
        // canonical scan fallback; that fallback also evaluates aliases.
        if (expandedTerms.length > 0) {
          const expanded = candidatesViaIndexer(request, question, { sessionId, channelId },
            nowMs, deadline, expandedTerms.join(' '));
          if (expanded !== null) {
            const known = new Set(candidateRecords.map(record => record.id));
            for (const record of expanded.records) {
              if (!known.has(record.id)) {
                known.add(record.id);
                candidateRecords.push(record);
              }
            }
            candidateSource = 'indexer+semantic';
          }
        }
        // M15-04 review fix: the FTS index is updated asynchronously after a
        // canonical write. indexer.search alone can therefore return only the
        // old hits and silently miss a just-written record. getStatus() is
        // read-only (it never writes am_meta) and reports pending changes; if
        // anything is pending we union in the canonical scan so immediate
        // recall sees the un-indexed new record too.
        let pending = null;
        try {
          if (typeof opts.indexer?.getStatus === 'function') {
            const status = opts.indexer.getStatus();
            if (isPlainObject(status)) {
              const rawPending = status.pending ?? status.metrics?.pending;
              if (Number.isFinite(rawPending)) pending = rawPending;
            }
          }
        } catch {
          pending = null;
        }
        indexPending = pending;
        if (pending !== null && pending > 0) {
          const scanned = store.findRecords({});
          if (isPromiseLike(scanned)) throw new Error('store.findRecords returned a promise');
          if (deadline()) throw new Error('recall timeout');
          const known = new Set(candidateRecords.map((record) => record.id));
          for (const record of Array.isArray(scanned) ? scanned : []) {
            if (record && typeof record.id === 'string' && !known.has(record.id)) {
              known.add(record.id);
              candidateRecords.push(record);
            }
          }
          candidateSource = 'indexer+scan';
        }
      }
      if (candidateRecords === null) {
        const records = store.findRecords({});
        if (isPromiseLike(records)) throw new Error('store.findRecords returned a promise');
        if (deadline()) throw new Error('recall timeout');
        candidateRecords = Array.isArray(records) ? records : [];
      }
      candidateRecords = candidateRecords.map(hydrateEvidenceIds);
      for (const record of candidateRecords) {
        if (deadline()) throw new Error('recall timeout');
        if (telemetry !== null && typeof record?.id === 'string' && dnm.blocksRecord(record)) {
          emitTelemetry(telemetry, {
            metric: 'dnm_filtered',
            recordId: record.id,
            reason: 'dnm',
            ...(typeof request?.turnId === 'string' && request.turnId.length > 0
              ? { turnId: request.turnId }
              : {}),
          });
        }
        if (!passesHardFilters(record, { channelId, nowMs, dnm })) continue;
        if (hasTombstone(store, record.id)) continue;
        const haystack = recordHaystack(record);
        const matched = [];
        let matchedWeight = 0;
        let highWeight = false;
        for (const term of terms) {
          if (!haystack.includes(term.term)) continue;
          matched.push(term);
          matchedWeight += term.weight;
          if (term.weight >= 2.2) highWeight = true;
        }
        const semantic = semanticPlan.length > 0 ? matchSemanticCues(semanticPlan, haystack, dnm) : null;
        if (semantic?.denied) continue;
        if (matched.length === 0 && !semantic?.count) continue;

        const lexicalRelevance = Math.min(1, matchedWeight / totalWeight);
        // Aliases supply a lower, bounded relevance. Do not write a fact,
        // raise confidence, create an association, or touch on recall.
        const semanticRelevance = semantic?.count ? 0.72 * semantic.count / semanticPlan.length : 0;
        const relevance = Math.max(lexicalRelevance, semanticRelevance);
        const dormant = isDormant(record);
        // An alias alone is not a strong cue. Preserve the existing dormant
        // rule and explicit strongCue path.
        const strong = request.strongCue === true
          || highWeight
          || (matched.length >= 3 && lexicalRelevance >= 0.5);
        if (dormant && !strong) continue;

        const importance = unitNumber(record.importance, DEFAULT_IMPORTANCE);
        const retrievalStrength = unitNumber(record.retrievalStrength, DEFAULT_RETRIEVAL_STRENGTH);
        const inWindow = inTimeWindow(record, range);
        let score = (0.60 * relevance + 0.22 * importance + 0.18 * retrievalStrength)
          * modeAffinity(mode, record.domain);
        if (dormant) score *= 0.3;
        if (inWindow) score += 0.03;

        let matchedWhy = matched.length > 0
          ? `命中线索词 ${matched.slice(0, 6).map((term) => `「${term.term}」`).join('、')}`
          : '同义线索候选';
        if (semantic?.count) matchedWhy += `；本地同义/近义线索 ${semantic.matched.map(term => `「${term}」`).join('、')}`;
        if (inWindow) matchedWhy += '；在时间窗内';
        if (dormant) matchedWhy += '；dormant 强线索低优先';

        offerHit({
          record,
          matchedWhy,
          id: record.id,
          score,
          relevance,
          mode,
          matchedTerms: matched.map((term) => term.term),
          ...(semantic?.count ? { semanticMatch: true, semanticRelevance } : {}),
          dormant,
          inTimeWindow: inWindow,
          importance,
          retrievalStrength,
        });
      }
    }


    // OpenQuestion candidates (projection shows at most one per turn).
    const questionItems = [];
    if (typeof store.findQuestions === 'function') {
      const allQuestions = store.findQuestions({});
      if (isPromiseLike(allQuestions)) throw new Error('store.findQuestions returned a promise');
      for (const candidate of Array.isArray(allQuestions) ? allQuestions : []) {
        if (deadline()) throw new Error('recall timeout');
        if (!candidate || typeof candidate !== 'object' || typeof candidate.id !== 'string') continue;
        if (candidate.state !== 'open') continue;
        if (candidate.id === request.questionId) continue;
        if (dnm.blocksQuestion(candidate)) continue;
        if (terms.length > 0) {
          const haystack = questionHaystack(candidate);
          if (!terms.some((term) => haystack.includes(term.term))) continue;
        }
        questionItems.push({
          question: candidate,
          score: questionValue(candidate),
          matchedWhy: '来自未答问题候选（只排序，不投答案）',
        });
      }
      questionItems.sort((left, right) => {
        const leftScore = left.score === null ? Number.NEGATIVE_INFINITY : left.score;
        const rightScore = right.score === null ? Number.NEGATIVE_INFINITY : right.score;
        if (rightScore !== leftScore) return rightScore - leftScore;
        const leftCreated = left.question.createdAt ?? '';
        const rightCreated = right.question.createdAt ?? '';
        if (leftCreated !== rightCreated) return leftCreated < rightCreated ? -1 : 1;
        if (left.question.id === right.question.id) return 0;
        return left.question.id < right.question.id ? -1 : 1;
      });
    }

    const hits = ranked.slice(0, topK);
    const files = hits.map(fileForHit);

    return {
      ok: true,
      hits,
      files,
      errors: [],
      gaps,
      questions: questionItems,
      mode,
      topK,
      candidateCount,
      candidateSource,
      indexBackend,
      indexPending,
    };
  }

  /**
   * Read-only recall.
   * @returns {{ok:boolean, hits:Array, files:Array, errors:Array, gaps:string[],
   *            questions:Array, mode:string, topK:number, code?:string}}
   */
  function recall(request) {
    const req = isPlainObject(request) ? request : {};
    const decision = routeMode(req);
    const mode = decision.mode;
    const topK = normalizeTopK(req.topK);
    const withDecision = (result) => ({
      ...result,
      modeSource: decision.source,
      modeReason: decision.reason,
      modeSignals: decision.signals,
    });

    if (!isAuthorized(req)) return withDecision(emptyResult(RECALL_CODES.NOT_OWNER, mode, topK));
    try {
      const result = recallAuthorized(req, mode, topK, makeDeadline());
      emitRecallTelemetry(req, result, decision);
      return withDecision(result);
    } catch {
      return withDecision(emptyResult(RECALL_CODES.UNAVAILABLE, mode, topK, 'recall failed or timed out'));
    }
  }

  /**
   * Read one record by id (fish `read` shape plus the hydrated record).
   * Same hard filters as recall (state / paused / scope / expiry / DoNotMention);
   * dormant is allowed for an explicit by-id read. Never writes / never touches.
   * @returns {{ref:{id:string}, body:string, title:string, record:object,
   *            clue:object, source:object, uncertainty:string} | null}
   */
  function read(request) {
    const req = isPlainObject(request) ? request : {};
    if (!isAuthorized(req)) return null;
    try {
      const id = typeof req.id === 'string' && req.id.length > 0
        ? req.id
        : (typeof req.recordId === 'string' ? req.recordId : '');
      if (id.length === 0) return null;
      if (typeof store.getRecord !== 'function'
        && typeof store.getRecordWithEvidence !== 'function') return null;
      const record = readRecordForRecall(id);
      if (!record || typeof record !== 'object') return null;

      const nowMs = currentMs();
      if (nowMs === null) return null;
      const { sessionId, channelId } = contextOf(req);
      const dnm = loadDoNotMentionMatcher(store, { nowMs, sessionId, channelId });
      if (!passesHardFilters(record, { channelId, nowMs, dnm })) return null;
      if (hasTombstone(store, record.id)) return null;

      const clue = buildRecordClue(record, { sanitizeMemory });
      return {
        ref: { id: record.id },
        title: `记忆记录 ${record.id}`,
        body: clueBlock(clue),
        record,
        clue,
        source: {
          provider: 'associative-memory-provider',
          kind: 'MemoryRecord',
          recordId: record.id,
          ...(Array.isArray(clue.source?.evidenceIds)
            ? { evidenceIds: [...clue.source.evidenceIds] }
            : {}),
        },
        uncertainty: clue.uncertainty,
      };
    } catch {
      return null;
    }
  }

  return { recall, read };
}
