/**
 * M15-09 — web evidence budget / evidence validation (owner:desk local layer).
 *
 * 依据 (design v1.1 §2 I4/I5, §4.1, §6, §8 / architecture §2, §4.C, §5.4):
 *   - `begin_inquiry` 只从 OpenQuestion `open` / `parked` 开一个新 Inquiry；
 *     同一次 inquiry 的硬预算默认 search(＝query) 2 / fetch 3。
 *   - `begin_inquiry` 成功后问题转 `in_check`、Interest 转 `probing`。
 *     每天最多 1 次「自动」inquiry（trigger != manual），按 UTC 日计；
 *     manual 不占自动日限，但仍受单次 inquiry 预算。
 *   - 预算调用在同一个事务里先预留 `used+1` + 占位 step，再调 transport；
 *     transport 抛错 / 返回 `{ok:false}` 也保留已用次数并写 `step.ok=false`。
 *     完成时只按 seq 合并当前 row 的该步，不用旧快照覆盖 → 同步重入不超发。
 *   - 预算耗尽 / 自动日限已用完 → `BUDGET`；问题状态不允许 / 版本不对 /
 *     id 不匹配 → `STALE`；字段不合法 → `INVALID`。
 *   - `record_evidence` 校验 web 的 url（只允许 http/https）、非空 quote、
 *     合法 accessedAt。`snapshot_verified` 只由服务端决定：必须同一 inquiry
 *     的成功 web_fetch step 记录了 fetchTransport 返回的 snapshot hash+ref
 *     （step 上有 snapshotProof），或匹配该 step 的 proof / 同 URL 的 hash+ref；
 *     调用方自报的 verification/hash/ref 一律只落 `attested_by_her`（未证实
 *     snapshot 字段清 null）。服务不写 confidence/record；attested 证据不会
 *     让后续 appraise 到 active。
 *   - query 先过 `sanitizeInquiryQuery`（基本脱敏规则，fail-closed）：包含
 *     herWords/问题全文、会话/owner/inquiry id、URL、文件路径、邮箱、电话、
 *     凭据关键词、第一人称等的 query 不会发给 transport，并在 steps 里留下
 *     `{ok:false, error:'query_blocked:<reason>'}`（未发送，不扣预算）。
 *   - 未接任何真实网络：只有调用方注入的 `searchTransport` / `fetchTransport`
 *     会被调用。M0-07 / DEC-09 未定，本轮不声明 fish 原生 web 工具受控。
 *
 * Store port (Repository-compatible, 同步):
 *   executeOperation, getQuestion, updateQuestion, getInterest, updateInterest,
 *   insertInquiry, getInquiry, updateInquiry, insertEvidence, getEvidence,
 *   insertAudit, listEvidenceForQuestion?, findInquiries?（无 findInquiries 的
 *   小 fake 可用 store.inquiries Map）。
 *
 * API:
 *   createInquiryService({ store|repository, now?, newId?, policyVersion?,
 *     searchTransport?, fetchTransport?, budget?, dailyAutoLimit? })
 *     -> { beginInquiry, begin_inquiry, recordEvidence, record_evidence,
 *          search, fetch, curiositySearch, curiosityFetch,
 *          curiosity_search, curiosity_fetch }
 *   begin_inquiry({opKey, questionId, trigger, policyVersion?})
 *   record_evidence({opKey, inquiryId, questionId, kind, url?, title?, quote,
 *     accessedAt, credibility?, verification?, snapshotHash?, snapshotRef?,
 *     snapshotProof?, sourceRef?, supersedes?})
 *   search({opKey, inquiryId, query}) / fetch({opKey, inquiryId, url})
 *
 * transport:
 *   searchTransport 可为函数，或 {search?, fetch?} 对象；fetchTransport
 *   可单独覆盖 fetch。函数形式收到 `{kind:'web_search', query}` 或
 *   `{kind:'web_fetch', url}`（只含脱敏后的 query / 已验证 URL，绝不含
 *   herWords、sessionId、路径等上下文）。transport 必须同步返回；返回
 *   Promise 会按失败 step 记（async_transport_unsupported）并返回 UNAVAILABLE。
 *   没注入 transport 时该 step 返回 UNAVAILABLE 且不扣预算（没有发出去）。
 *
 * 幂等:
 *   四个写入口都走 store.executeOperation：method 分别为 begin_inquiry,
 *   record_evidence, curiosity_search, curiosity_fetch；同 opKey 同 payload
 *   只执行一次（不重复扣预算/插 Evidence），同 opKey 改 payload → STALE。
 *   搜索结果（snippet）不进 canonical / 幂等回执；同 opKey 回放仍返回规范
 *   inquiry/预算，但不重发 transport 结果（要重查必须新 opKey，消耗新额度）。
 *   隐私拦截 / 参数非法 / 预算不足也通过 executeOperation 返回（回执只含
 *   ids/flags/numbers，不含 query 原文）。
 */

import { randomUUID } from 'node:crypto';
import { POLICY_VERSION } from '../core/constants.mjs';
import { MemoryRuleError } from '../core/errors.mjs';
import { toIsoTime } from '../core/time.mjs';
import { isGlobalAutoPaused } from './control-flags.mjs';
import { utcDayWindow, withinUtcDayWindow } from './encounter-limit.mjs';

export const INQUIRY_BUDGET = Object.freeze({ search: 2, fetch: 3 });
export const AUTO_INQUIRY_DAILY_LIMIT = 1;
export const INQUIRY_TRIGGERS = Object.freeze(['interest-gate', 'manual', 'revisit']);
export const INQUIRY_EVIDENCE_KINDS = Object.freeze(['memory', 'said', 'web', 'tool']);
export const INQUIRY_VERIFICATIONS = Object.freeze(['snapshot_verified', 'attested_by_her']);
export const INQUIRY_TERMINAL_STATES = Object.freeze(['done', 'failed']);
export const INQUIRY_STEP_KIND = Object.freeze({
  search: 'web_search',
  fetch: 'web_fetch',
});
export const INQUIRY_QUERY_MAX_LENGTH = 240;

/** Audit actions written by this service (ids/enums only, never query text). */
export const INQUIRY_SERVICE_AUDIT = Object.freeze({
  STARTED: 'inquiry_started',
  STEP_RECORDED: 'inquiry_step_recorded',
  EVIDENCE_RECORDED: 'evidence_recorded',
  QUESTION_STATE_CHANGED: 'question_state_changed',
  INTEREST_STATE_CHANGED: 'interest_state_changed',
});

const PASSTHROUGH_ERROR_CODES = new Set([
  'NOT_OWNER',
  'NO_HER_WORDS',
  'INVALID',
  'BUDGET',
  'STALE',
  'UNAVAILABLE',
  'OPKEY_CONFLICT',
]);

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

function payloadOf(request) {
  const { opKey: _opKey, ...payload } = request;
  return payload;
}

/**
 * Basic, fail-closed public-query sanitizer. This is deliberately a small
 * rule set (not a classifier): anything that looks like her own words,
 * session identifiers, URLs/paths, contact data or credentials is blocked
 * before a transport is ever called. A clean query is whitespace-normalised.
 *
 * @param {unknown} raw
 * @param {{ herWords?: string, text?: string, questionText?: string,
 *           sessionId?: string, ownerId?: string, channelId?: string,
 *           turnId?: string, inquiryId?: string,
 *           forbidden?: string[], privateTerms?: string[] }} [context]
 * @returns {{ ok: true, query: string } | { ok: false, reason: string }}
 */
export function sanitizeInquiryQuery(raw, context = {}) {
  if (typeof raw !== 'string') return { ok: false, reason: 'query_not_string' };
  if (/[\u0000-\u001f\u007f]/.test(raw)) {
    return { ok: false, reason: 'control_characters' };
  }
  const query = raw.replace(/\s+/g, ' ').trim();
  if (query.length === 0) return { ok: false, reason: 'query_empty' };
  if (query.length > INQUIRY_QUERY_MAX_LENGTH) return { ok: false, reason: 'query_too_long' };
  const lower = query.toLowerCase();
  const ctx = isPlainObject(context) ? context : {};

  for (const field of ['herWords', 'text', 'questionText']) {
    const value = ctx[field];
    if (typeof value === 'string') {
      const normalized = value.replace(/\s+/g, ' ').trim().toLowerCase();
      if (normalized.length >= 4 && lower.includes(normalized)) {
        return { ok: false, reason: 'includes_her_words' };
      }
    }
  }
  for (const field of ['sessionId', 'ownerId', 'channelId', 'turnId', 'inquiryId']) {
    const value = ctx[field];
    if (isNonEmptyString(value) && lower.includes(value.toLowerCase())) {
      return { ok: false, reason: 'includes_context_identifier' };
    }
  }
  for (const listName of ['forbidden', 'privateTerms']) {
    const list = Array.isArray(ctx[listName]) ? ctx[listName] : [];
    for (const term of list) {
      if (typeof term === 'string' && term.trim().length >= 2 && lower.includes(term.trim().toLowerCase())) {
        return { ok: false, reason: 'includes_private_term' };
      }
    }
  }

  if (/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i.test(query)) {
    return { ok: false, reason: 'includes_email' };
  }
  // URLs / hosts: a public topic query does not need to carry a link.
  if (/https?:\/\/|www\./i.test(query)) return { ok: false, reason: 'includes_url' };
  if (/\b[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.(?:com|cn|net|org|io|dev|app|xyz|info|me)\b/i.test(query)) {
    return { ok: false, reason: 'includes_url' };
  }
  // Filesystem paths, UNC paths, drive letters and obvious file names.
  if (
    query.includes('\\')
    || /(?:^|[\s"'(])(?:~[\\/]|[A-Za-z]:[\\/]|\/(?:home|users|var|etc|tmp|mnt|opt|private|root)\/)/i.test(query)
    || /\b[\w.-]+\.(?:jsonl?|md|txt|log|db|sqlite|mjs|cjs|js|ts|tsx|py|exe|dll)\b/i.test(query)
  ) {
    return { ok: false, reason: 'includes_path' };
  }
  const digitCount = (query.match(/\d/g) ?? []).length;
  if (digitCount >= 7 && /(?:\+?\d[\d\s().-]{5,}\d)/.test(query)) {
    return { ok: false, reason: 'includes_phone_number' };
  }
  if (/\d+\s*(?:号|街|路|巷|弄|栋|单元|室|楼)/.test(query)) {
    return { ok: false, reason: 'includes_address' };
  }
  if (
    /\b(?:password|passwd|passcode|api[\s_-]*key|access[\s_-]*token|auth[\s_-]*token|secret|credit[\s_-]*card|social[\s_-]*security|ssn)\b/i.test(query)
    || /密码|口令|密钥|验证码|身份证|银行卡|信用卡|护照号/.test(query)
  ) {
    return { ok: false, reason: 'includes_credential' };
  }
  if (
    /\b(?:i|i'm|im|i've|i'd|i'll|me|my|mine|myself|we|we're|we've|we'd|we'll|our|ours|us)\b/i.test(query)
    || /我|本人|咱们|俺/.test(query)
  ) {
    return { ok: false, reason: 'includes_first_person' };
  }
  return { ok: true, query };
}

/**
 * Validate an evidence URL. Only absolute http/https URLs with a host are
 * accepted; URLs with embedded credentials are rejected so a private link
 * cannot be persisted as a "source".
 *
 * @param {unknown} raw
 * @returns {string | null}
 */
export function validEvidenceUrl(raw) {
  if (typeof raw !== 'string') return null;
  const text = raw.trim();
  if (text.length === 0 || text.length > 2048 || /\s/.test(text)) return null;
  try {
    const url = new URL(text);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    if (url.hostname.length === 0) return null;
    if (url.username !== '' || url.password !== '') return null;
    return text;
  } catch {
    return null;
  }
}

function normalizeBudget(raw) {
  const out = {};
  for (const key of ['search', 'fetch']) {
    const value = raw && raw[key] !== undefined ? raw[key] : INQUIRY_BUDGET[key];
    if (!Number.isInteger(value) || value < 0) {
      throw new MemoryRuleError('INVALID', `inquiry budget.${key} must be a non-negative integer`);
    }
    out[key] = value;
  }
  return out;
}

function budgetFromInquiry(inquiry) {
  const budget = isPlainObject(inquiry?.budget) ? inquiry.budget : {};
  const used = isPlainObject(inquiry?.used) ? inquiry.used : {};
  const allocated = {
    search: Number.isFinite(budget.search) ? budget.search : INQUIRY_BUDGET.search,
    fetch: Number.isFinite(budget.fetch) ? budget.fetch : INQUIRY_BUDGET.fetch,
  };
  const consumed = {
    search: Number.isFinite(used.search) ? used.search : 0,
    fetch: Number.isFinite(used.fetch) ? used.fetch : 0,
  };
  return {
    allocated,
    used: consumed,
    remaining: {
      search: Math.max(0, allocated.search - consumed.search),
      fetch: Math.max(0, allocated.fetch - consumed.fetch),
    },
  };
}

function autoInquiryUsedToday(tx, nowIso) {
  const window = utcDayWindow(nowIso);
  let rows = [];
  if (typeof tx.findInquiries === 'function') {
    rows = tx.findInquiries({});
  } else if (tx.inquiries && typeof tx.inquiries.values === 'function') {
    rows = [...tx.inquiries.values()];
  }
  if (!Array.isArray(rows)) return false;
  return rows.some(
    (row) => row && row.trigger !== 'manual' && withinUtcDayWindow(row.startedAt, window),
  );
}

/**
 * Read a server-side snapshot receipt from a successful fetchTransport result.
 * Accepted shapes: `{snapshot:{hash, ref}}` or top-level
 * `{snapshotHash, snapshotRef}`. Both non-blank strings are required; an
 * incomplete/fake receipt yields no proof (the Evidence then falls back to
 * attested_by_her).
 */
function snapshotReceiptOfTransport(result) {
  if (!isPlainObject(result) || result.ok === false) return null;
  const nested = isPlainObject(result.snapshot) ? result.snapshot : null;
  const hash = nested
    ? (nested.hash ?? nested.snapshotHash)
    : result.snapshotHash;
  const ref = nested
    ? (nested.ref ?? nested.snapshotRef)
    : result.snapshotRef;
  if (!isNonEmptyString(hash) || !isNonEmptyString(ref)) return null;
  return { snapshotHash: hash, snapshotRef: ref };
}

/**
 * M15-09 review fix: snapshot_verified is decided from a successful
 * web_fetch step that this service itself recorded (hash/ref from the
 * fetchTransport result), never from a caller's self-reported verification.
 * Match by the server-issued snapshotProof, by the recorded hash+ref, or —
 * when the caller asks for snapshot_verified and a verified fetch for that
 * URL exists in this inquiry — by URL alone.
 */
function findServerSnapshotReceipt(inquiry, {
  url = null,
  snapshotProof = null,
  snapshotHash = null,
  snapshotRef = null,
  allowByUrl = false,
} = {}) {
  const steps = Array.isArray(inquiry?.steps) ? inquiry.steps : [];
  const candidates = steps.filter((step) => (
    step
    && step.kind === 'web_fetch'
    && step.ok === true
    && isNonEmptyString(step.snapshotHash)
    && isNonEmptyString(step.snapshotRef)
  ));
  const matchesUrl = (step) => url === null || step.query === url;
  const pick = (step) => (step
    ? {
      snapshotHash: step.snapshotHash,
      snapshotRef: step.snapshotRef,
      stepSeq: step.seq,
    }
    : null);
  if (isNonEmptyString(snapshotProof)) {
    const byProof = candidates.find((step) => step.snapshotProof === snapshotProof && matchesUrl(step));
    if (byProof) return pick(byProof);
  }
  if (isNonEmptyString(snapshotHash) && isNonEmptyString(snapshotRef)) {
    const byHash = candidates.find((step) => (
      step.snapshotHash === snapshotHash
      && step.snapshotRef === snapshotRef
      && matchesUrl(step)
    ));
    if (byHash) return pick(byHash);
  }
  if (allowByUrl && url !== null) {
    const byUrl = candidates.filter(matchesUrl);
    if (byUrl.length > 0) return pick(byUrl[byUrl.length - 1]);
  }
  return null;
}

/**
 * Whitelist of the safe receipt fields persisted by executeOperation.
 * Never includes steps / query / quote / url / herWords / other bodies.
 */
const RECEIPT_PLAIN_KEYS = Object.freeze([
  'ok', 'code', 'reason', 'kind', 'inquiryId', 'questionId',
  'evidenceId', 'stepSeq', 'trigger', 'accepted', 'policyVersion', 'state',
]);

function summarizeReceipt(result) {
  if (!isPlainObject(result)) return null;
  const out = {};
  for (const key of RECEIPT_PLAIN_KEYS) {
    const value = result[key];
    if (typeof value === 'string' || typeof value === 'boolean') out[key] = value;
    else if (typeof value === 'number' && Number.isFinite(value)) out[key] = value;
  }
  for (const key of ['used', 'budget', 'allocated']) {
    if (!isPlainObject(result[key])) continue;
    const numbers = {};
    for (const name of ['search', 'fetch']) {
      if (Number.isFinite(result[key][name])) numbers[name] = result[key][name];
    }
    if (Object.keys(numbers).length > 0) out[key] = numbers;
  }
  return out;
}

/**
 * @param {{ store?: object, repository?: object, now?: Function|unknown,
 *           newId?: Function, policyVersion?: string,
 *           searchTransport?: Function | {search?: Function, fetch?: Function},
 *           fetchTransport?: Function, budget?: {search?: number, fetch?: number},
 *           dailyAutoLimit?: number }} [options]
 */
export function createInquiryService(options = {}) {
  const opts = options ?? {};
  const store = opts.store ?? opts.repository;
  if (
    store === null
    || typeof store !== 'object'
    || typeof store.executeOperation !== 'function'
  ) {
    throw new MemoryRuleError(
      'INVALID',
      'createInquiryService: store port with executeOperation is required',
    );
  }
  if (opts.newId !== undefined && typeof opts.newId !== 'function') {
    throw new MemoryRuleError('INVALID', 'createInquiryService: newId must be a function');
  }
  if (opts.policyVersion !== undefined && !isNonEmptyString(opts.policyVersion)) {
    throw new MemoryRuleError('INVALID', 'createInquiryService: policyVersion must be a non-empty string');
  }

  const policyVersion = opts.policyVersion ?? POLICY_VERSION;
  const idFactory = opts.newId ?? ((prefix) => `${prefix}_${randomUUID()}`);
  const nowOption = opts.now;
  const budget = normalizeBudget(opts.budget);
  const dailyAutoLimit = opts.dailyAutoLimit === undefined
    ? AUTO_INQUIRY_DAILY_LIMIT
    : opts.dailyAutoLimit;
  if (!Number.isInteger(dailyAutoLimit) || dailyAutoLimit < 0) {
    throw new MemoryRuleError('INVALID', 'createInquiryService: dailyAutoLimit must be a non-negative integer');
  }

  const rawSearchTransport = opts.searchTransport ?? null;
  let searchTransport = null;
  let fetchTransport = typeof opts.fetchTransport === 'function' ? opts.fetchTransport : null;
  if (typeof rawSearchTransport === 'function') {
    searchTransport = rawSearchTransport;
    if (fetchTransport === null) fetchTransport = rawSearchTransport;
  } else if (rawSearchTransport !== null) {
    if (typeof rawSearchTransport !== 'object' || Array.isArray(rawSearchTransport)) {
      throw new MemoryRuleError('INVALID', 'createInquiryService: searchTransport must be a function or {search, fetch}');
    }
    if (rawSearchTransport.search !== undefined && typeof rawSearchTransport.search !== 'function') {
      throw new MemoryRuleError('INVALID', 'createInquiryService: searchTransport.search must be a function');
    }
    if (rawSearchTransport.fetch !== undefined && typeof rawSearchTransport.fetch !== 'function') {
      throw new MemoryRuleError('INVALID', 'createInquiryService: searchTransport.fetch must be a function');
    }
    searchTransport = typeof rawSearchTransport.search === 'function' ? rawSearchTransport.search : null;
    if (fetchTransport === null && typeof rawSearchTransport.fetch === 'function') {
      fetchTransport = rawSearchTransport.fetch;
    }
  }
  if (opts.fetchTransport !== undefined && typeof opts.fetchTransport !== 'function') {
    throw new MemoryRuleError('INVALID', 'createInquiryService: fetchTransport must be a function');
  }

  function nowIso() {
    const raw = typeof nowOption === 'function' ? nowOption() : (nowOption ?? new Date());
    return toIsoTime(raw, 'now');
  }

  function nextId(prefix) {
    const id = idFactory(prefix);
    if (!isNonEmptyString(id)) {
      throw new MemoryRuleError('INVALID', `newId(${JSON.stringify(prefix)}) returned an empty id`);
    }
    return id;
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

  function insertAudit(tx, fields) {
    if (typeof tx.insertAudit !== 'function') return null;
    return tx.insertAudit(auditRow(fields));
  }

  /**
   * Run one write through the store's opKey envelope. Mirrors the
   * write-service mapping: OPKEY_CONFLICT -> STALE, unknown errors ->
   * UNAVAILABLE. Synchronous only.
   */
  function runOperation(request, method, fn, hydrate) {
    if (!isPlainObject(request)) return fail('INVALID', 'request must be a plain object');
    if (isGlobalAutoPaused(store)) return fail('NOT_OWNER', 'global pause is active');
    if (!isNonEmptyString(request.opKey)) {
      return fail('INVALID', 'opKey must be a non-empty string');
    }
    try {
      const outcome = store.executeOperation(
        {
          opKey: request.opKey,
          method,
          payload: payloadOf(request),
          summarizeResult: summarizeReceipt,
        },
        fn,
      );
      if (isThenable(outcome)) {
        throw new MemoryRuleError('INVALID', 'store.executeOperation must be synchronous');
      }
      if (!isPlainObject(outcome) || !hasOwn(outcome, 'result')) {
        throw new MemoryRuleError('UNAVAILABLE', 'store.executeOperation must return {replayed, result}');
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
      let rawCode = typeof error?.code === 'string' && error.code.length > 0 ? error.code : null;
      if (rawCode === 'OPKEY_CONFLICT') rawCode = 'STALE';
      const code = rawCode !== null && PASSTHROUGH_ERROR_CODES.has(rawCode)
        ? rawCode
        : 'UNAVAILABLE';
      return {
        ok: false,
        code,
        detail: error?.message ?? String(error),
        replayed: false,
      };
    }
  }

  function hydrateBegin(receipt) {
    if (receipt.ok !== true) return receipt;
    const inquiry = store.getInquiry(receipt.inquiryId);
    if (!inquiry) throw new MemoryRuleError('UNAVAILABLE', 'inquiry missing after begin_inquiry');
    const question = typeof store.getQuestion === 'function'
      ? store.getQuestion(receipt.questionId)
      : null;
    const interest = question && typeof store.getInterest === 'function'
      ? store.getInterest(question.interestId)
      : null;
    const { remaining } = budgetFromInquiry(inquiry);
    return {
      ...receipt,
      inquiry,
      question,
      interest,
      state: inquiry.state,
      trigger: inquiry.trigger,
      policyVersion: inquiry.policyVersion,
      budget: remaining,
      allocated: inquiry.budget,
      used: inquiry.used,
    };
  }

  function hydrateEvidence(receipt) {
    if (receipt.ok !== true) return receipt;
    const evidence = typeof store.getEvidence === 'function'
      ? store.getEvidence(receipt.evidenceId)
      : null;
    if (!evidence) throw new MemoryRuleError('UNAVAILABLE', 'evidence missing after record_evidence');
    return { ...receipt, accepted: true, evidence };
  }

  function hydrateStep(receipt, box) {
    const out = { ...receipt };
    if (isNonEmptyString(receipt.inquiryId) && typeof store.getInquiry === 'function') {
      const inquiry = store.getInquiry(receipt.inquiryId);
      if (inquiry) {
        const { remaining } = budgetFromInquiry(inquiry);
        out.inquiry = inquiry;
        out.used = inquiry.used;
        out.budget = remaining;
        if (Number.isInteger(receipt.stepSeq)) {
          out.step = Array.isArray(inquiry.steps) ? inquiry.steps[receipt.stepSeq - 1] ?? null : null;
        }
      }
    }
    if (receipt.ok === true && box && box.hasResult) out.result = box.result;
    return out;
  }

  // ---------------------------------------------------------------------
  // begin_inquiry
  // ---------------------------------------------------------------------

  /**
   * Open a new Inquiry for an open/parked OpenQuestion. The question state
   * moves to in_check and its Interest to probing in the same transaction.
   * A non-manual trigger consumes the per-UTC-day automatic-inquiry quota
   * (default 1); `manual` never does.
   *
   * @param {Record<string, unknown>} request
   * @returns {Record<string, unknown>}
   */
  function beginInquiry(request) {
    return runOperation(request, 'begin_inquiry', (tx) => {
      const now = nowIso();
      if (request.channelId !== undefined && request.channelId !== null
        && request.channelId !== 'owner:desk') {
        return fail('NOT_OWNER', 'begin_inquiry only accepts owner:desk');
      }
      if (!isNonEmptyString(request.questionId)) {
        return fail('INVALID', 'questionId must be a non-blank string');
      }
      if (!INQUIRY_TRIGGERS.includes(request.trigger)) {
        return fail('INVALID', `trigger must be one of ${INQUIRY_TRIGGERS.join(', ')}`);
      }
      if (request.policyVersion !== undefined && request.policyVersion !== null) {
        if (!isNonEmptyString(request.policyVersion)) {
          return fail('INVALID', 'policyVersion must be a non-blank string');
        }
        if (request.policyVersion !== policyVersion) {
          return fail('STALE', 'policyVersion does not match the active policy');
        }
      }
      const question = typeof tx.getQuestion === 'function' ? tx.getQuestion(request.questionId) : null;
      if (!question) return fail('STALE', 'question does not exist');
      if (question.state !== 'open' && question.state !== 'parked') {
        return fail(
          'STALE',
          `question state ${String(question.state)} does not allow a new inquiry (only open/parked)`,
        );
      }
      const isAuto = request.trigger !== 'manual';
      if (isAuto && autoInquiryUsedToday(tx, now)) {
        return fail('BUDGET', 'daily automatic inquiry limit reached (1 per UTC day)');
      }

      const inquiryId = nextId('inquiry');
      const inquiry = {
        id: inquiryId,
        questionId: question.id,
        trigger: request.trigger,
        state: 'created',
        budget: { search: budget.search, fetch: budget.fetch },
        used: { search: 0, fetch: 0 },
        steps: [],
        policyVersion,
        startedAt: now,
        endedAt: null,
        stopReason: null,
        createdAt: now,
        updatedAt: now,
      };
      tx.insertInquiry(inquiry);

      tx.updateQuestion(question.id, { state: 'in_check', updatedAt: now });
      insertAudit(tx, {
        at: now,
        actor: 'her',
        action: INQUIRY_SERVICE_AUDIT.QUESTION_STATE_CHANGED,
        objectType: 'aw_question',
        objectId: question.id,
        note: `from=${String(question.state)};to=in_check;inquiryId=${inquiryId}`,
      });

      const interest = typeof tx.getInterest === 'function' ? tx.getInterest(question.interestId) : null;
      if (interest && interest.state !== 'probing') {
        tx.updateInterest(interest.id, { state: 'probing', updatedAt: now });
        insertAudit(tx, {
          at: now,
          actor: 'her',
          action: INQUIRY_SERVICE_AUDIT.INTEREST_STATE_CHANGED,
          objectType: 'aw_interest',
          objectId: interest.id,
          note: `from=${String(interest.state)};to=probing;inquiryId=${inquiryId}`,
        });
      }
      insertAudit(tx, {
        at: now,
        actor: 'her',
        action: INQUIRY_SERVICE_AUDIT.STARTED,
        objectType: 'aw_inquiry',
        objectId: inquiryId,
        note: `trigger=${request.trigger};questionId=${question.id};auto=${isAuto ? 'true' : 'false'}`,
      });
      return { ok: true, inquiryId, questionId: question.id };
    }, hydrateBegin);
  }

  // ---------------------------------------------------------------------
  // record_evidence
  // ---------------------------------------------------------------------

  /**
   * Validate and persist one Evidence row. `web` requires an http(s) URL.
   *
   * The caller's `verification`/snapshotHash/snapshotRef are only a claim:
   * this service decides `snapshot_verified` solely from a successful
   * web_fetch step's server-recorded snapshot receipt (or the server-issued
   * snapshotProof from that step, matched to this inquiry and URL). Without
   * such proof the row is always `attested_by_her` and untrusted snapshot
   * fields are dropped, so it cannot make confidence active-eligible.
   *
   * @param {Record<string, unknown>} request
   * @returns {Record<string, unknown>}
   */
  function recordEvidence(request) {
    return runOperation(request, 'record_evidence', (tx) => {
      const now = nowIso();
      if (request.channelId !== undefined && request.channelId !== null
        && request.channelId !== 'owner:desk') {
        return fail('NOT_OWNER', 'record_evidence only accepts owner:desk');
      }
      if (!isNonEmptyString(request.inquiryId)) {
        return fail('INVALID', 'inquiryId must be a non-blank string');
      }
      if (!isNonEmptyString(request.questionId)) {
        return fail('INVALID', 'questionId must be a non-blank string');
      }
      const inquiry = typeof tx.getInquiry === 'function' ? tx.getInquiry(request.inquiryId) : null;
      if (!inquiry) return fail('STALE', 'inquiry does not exist');
      if (inquiry.questionId !== request.questionId) {
        return fail('STALE', 'inquiryId does not match questionId');
      }
      if (INQUIRY_TERMINAL_STATES.includes(inquiry.state)) {
        return fail('STALE', `inquiry state ${String(inquiry.state)} is terminal`);
      }
      const question = typeof tx.getQuestion === 'function' ? tx.getQuestion(request.questionId) : null;
      if (!question) return fail('STALE', 'question does not exist');
      if (question.state !== 'in_check') {
        return fail('STALE', `question state ${String(question.state)} is not in_check`);
      }

      if (!INQUIRY_EVIDENCE_KINDS.includes(request.kind)) {
        return fail('INVALID', `kind must be one of ${INQUIRY_EVIDENCE_KINDS.join(', ')}`);
      }
      if (!isNonEmptyString(request.quote)) {
        return fail('INVALID', 'quote must be a non-blank verbatim string');
      }
      let accessedAt;
      try {
        accessedAt = toIsoTime(request.accessedAt, 'accessedAt');
      } catch {
        return fail('INVALID', 'accessedAt must be a valid ISO-8601 time');
      }
      let url = null;
      if (request.url !== undefined && request.url !== null) {
        url = validEvidenceUrl(request.url);
        if (url === null) return fail('INVALID', 'url must be an absolute http/https URL');
      }
      if (request.kind === 'web' && url === null) {
        return fail('INVALID', 'kind=web requires an absolute http/https url');
      }

      if (request.title !== undefined && request.title !== null && typeof request.title !== 'string') {
        return fail('INVALID', 'title must be a string or null');
      }
      if (request.sourceRef !== undefined && request.sourceRef !== null
        && typeof request.sourceRef !== 'string') {
        return fail('INVALID', 'sourceRef must be a string or null');
      }
      const credibility = request.credibility === undefined ? 0.5 : request.credibility;
      if (typeof credibility !== 'number' || !Number.isFinite(credibility)
        || credibility < 0 || credibility > 1) {
        return fail('INVALID', 'credibility must be a finite number in [0, 1]');
      }

      const requestedVerification = request.verification === undefined
        ? null
        : request.verification;
      if (requestedVerification !== null && !INQUIRY_VERIFICATIONS.includes(requestedVerification)) {
        return fail('INVALID', `verification must be one of ${INQUIRY_VERIFICATIONS.join(', ')}`);
      }
      const claimedHash = request.snapshotHash === undefined ? null : request.snapshotHash;
      const claimedRef = request.snapshotRef === undefined ? null : request.snapshotRef;
      const claimedProof = request.snapshotProof === undefined ? null : request.snapshotProof;
      for (const [name, value] of [
        ['snapshotHash', claimedHash],
        ['snapshotRef', claimedRef],
        ['snapshotProof', claimedProof],
      ]) {
        if (value !== null && typeof value !== 'string') {
          return fail('INVALID', `${name} must be a string or null`);
        }
      }
      // The caller's claimed verification/hash/ref never promote the row. Only
      // a successful fetch step that this inquiry recorded (with a receipt
      // from the configured fetchTransport) can make it snapshot_verified.
      const serverSnapshot = (request.kind === 'web' || request.kind === 'tool')
        ? findServerSnapshotReceipt(inquiry, {
          url,
          snapshotProof: claimedProof,
          snapshotHash: claimedHash,
          snapshotRef: claimedRef,
          allowByUrl: requestedVerification === 'snapshot_verified',
        })
        : null;
      const verification = serverSnapshot !== null
        && requestedVerification !== 'attested_by_her'
        ? 'snapshot_verified'
        : 'attested_by_her';
      // Unproven snapshot claims are not retained: a claimed hash/ref must not
      // later look like a verified source just because verification says weak.
      const snapshotHash = verification === 'snapshot_verified'
        ? serverSnapshot.snapshotHash
        : null;
      const snapshotRef = verification === 'snapshot_verified'
        ? serverSnapshot.snapshotRef
        : null;
      let supersedes = null;
      if (request.supersedes !== undefined && request.supersedes !== null) {
        if (!isNonEmptyString(request.supersedes)) {
          return fail('INVALID', 'supersedes must be a non-blank Evidence id');
        }
        const old = typeof tx.getEvidence === 'function' ? tx.getEvidence(request.supersedes) : null;
        if (!old) return fail('INVALID', 'supersedes must reference an existing Evidence id');
        if (old.questionId !== request.questionId) {
          return fail('INVALID', 'supersedes must reference Evidence of the same question');
        }
        supersedes = request.supersedes;
      }

      const evidenceId = nextId('evidence');
      const evidence = {
        id: evidenceId,
        questionId: request.questionId,
        inquiryId: request.inquiryId,
        kind: request.kind,
        url,
        title: request.title ?? null,
        quote: request.quote,
        accessedAt,
        verification,
        snapshotHash,
        snapshotRef,
        sourceRef: request.sourceRef ?? null,
        credibility,
        staleAt: null,
        supersedes,
        state: 'active',
        createdAt: now,
        updatedAt: now,
      };
      tx.insertEvidence(evidence);
      insertAudit(tx, {
        at: now,
        actor: 'her',
        action: INQUIRY_SERVICE_AUDIT.EVIDENCE_RECORDED,
        objectType: 'aw_evidence',
        objectId: evidenceId,
        note: `kind=${request.kind};verification=${verification};questionId=${request.questionId}`,
      });
      return { ok: true, evidenceId, questionId: request.questionId, inquiryId: request.inquiryId };
    }, hydrateEvidence);
  }

  // ---------------------------------------------------------------------
  // budgeted search / fetch steps
  // ---------------------------------------------------------------------

  function stepKindOf(kind) {
    return INQUIRY_STEP_KIND[kind];
  }

  function doStep(tx, kind, request, box) {
    const now = nowIso();
    if (request.channelId !== undefined && request.channelId !== null
      && request.channelId !== 'owner:desk') {
      return fail('NOT_OWNER', 'only owner:desk may call the inquiry transport');
    }
    if (!isNonEmptyString(request.inquiryId)) {
      return fail('INVALID', 'inquiryId must be a non-blank string');
    }
    const inquiry = typeof tx.getInquiry === 'function' ? tx.getInquiry(request.inquiryId) : null;
    if (!inquiry) return fail('STALE', 'inquiry does not exist');
    if (INQUIRY_TERMINAL_STATES.includes(inquiry.state)) {
      return fail('STALE', `inquiry state ${String(inquiry.state)} is terminal`);
    }
    const question = typeof tx.getQuestion === 'function' ? tx.getQuestion(inquiry.questionId) : null;
    if (!question) return fail('STALE', 'question does not exist');
    if (question.state !== 'in_check') {
      return fail('STALE', `question state ${String(question.state)} is not in_check`);
    }
    const { allocated, used, remaining } = budgetFromInquiry(inquiry);
    const steps = Array.isArray(inquiry.steps) ? [...inquiry.steps] : [];

    // Validate input before any budget is spent (a malformed call never left
    // the provider). Privacy-blocked queries get a step trail but no charge
    // because nothing was sent; transport failures DO charge below.
    let queryOrUrl;
    if (kind === 'search') {
      const sanitized = sanitizeInquiryQuery(request.query, {
        herWords: question.herWords,
        text: question.text,
        sessionId: request.sessionId,
        ownerId: request.ownerId,
        channelId: request.channelId,
        inquiryId: inquiry.id,
      });
      if (!sanitized.ok) {
        const seq = steps.length + 1;
        steps.push({
          seq,
          kind: stepKindOf(kind),
          query: null,
          at: now,
          ok: false,
          error: `query_blocked:${sanitized.reason}`,
        });
        tx.updateInquiry(inquiry.id, { steps, updatedAt: now });
        insertAudit(tx, {
          at: now,
          actor: 'provider',
          action: INQUIRY_SERVICE_AUDIT.STEP_RECORDED,
          objectType: 'aw_inquiry',
          objectId: inquiry.id,
          note: `kind=${stepKindOf(kind)};seq=${seq};ok=false;blocked=true`,
        });
        return {
          ok: false,
          code: 'INVALID',
          reason: sanitized.reason,
          detail: `query blocked by privacy helper: ${sanitized.reason}`,
          kind,
          inquiryId: inquiry.id,
          stepSeq: seq,
          used,
          budget: remaining,
        };
      }
      queryOrUrl = sanitized.query;
    } else {
      queryOrUrl = validEvidenceUrl(request.url);
      if (queryOrUrl === null) {
        return fail('INVALID', 'url must be an absolute http/https URL');
      }
    }

    if (used[kind] >= allocated[kind]) {
      return {
        ok: false,
        code: 'BUDGET',
        detail: `inquiry ${kind} budget exhausted`,
        kind,
        inquiryId: inquiry.id,
        used,
        budget: remaining,
      };
    }

    const transport = kind === 'search' ? searchTransport : fetchTransport;
    if (typeof transport !== 'function') {
      return {
        ok: false,
        code: 'UNAVAILABLE',
        detail: `no injected ${kind} transport (M0-07 provider-owned path not configured)`,
        kind,
        inquiryId: inquiry.id,
        used,
        budget: remaining,
      };
    }

    const nextUsed = { ...used, [kind]: used[kind] + 1 };
    const seq = steps.length + 1;
    const step = {
      seq,
      kind: stepKindOf(kind),
      query: queryOrUrl,
      at: now,
      ok: false,
    };

    // M15-09 review fix: reserve the paid call atomically BEFORE calling the
    // transport. The charge + placeholder step are written in this same
    // transaction, so a synchronous re-entrant call reads the updated row
    // (next seq / reduced remaining budget) instead of the stale pre-call
    // snapshot. We must never write the old `used` or the old `steps` array
    // back after the transport returns.
    tx.updateInquiry(inquiry.id, {
      used: nextUsed,
      steps: [...steps, { ...step }],
      state: 'looking',
      updatedAt: now,
    });

    let transportResult;
    let failure = null;
    try {
      transportResult = kind === 'search'
        ? transport({ kind: 'web_search', query: queryOrUrl })
        : transport({ kind: 'web_fetch', url: queryOrUrl });
      if (isThenable(transportResult)) {
        Promise.resolve(transportResult).catch(() => {});
        failure = { code: 'UNAVAILABLE', stepError: 'async_transport_unsupported', detail: 'transport must be synchronous' };
      } else if (isPlainObject(transportResult) && transportResult.ok === false) {
        const code = typeof transportResult.code === 'string' && transportResult.code.length > 0
          ? transportResult.code
          : 'transport_failed';
        failure = { code: 'UNAVAILABLE', stepError: code, detail: `transport returned ok=false (${code})` };
      }
    } catch (error) {
      const stepError = typeof error?.code === 'string' && error.code.length > 0
        ? error.code
        : 'transport_failed';
      failure = {
        code: 'UNAVAILABLE',
        stepError,
        detail: error?.message ?? String(error),
      };
    }

    if (failure === null) {
      step.ok = true;
      box.hasResult = true;
      box.result = transportResult;
      if (kind === 'fetch') {
        const snapshot = snapshotReceiptOfTransport(transportResult);
        if (snapshot !== null) {
          // Server-side snapshot receipt. Only these recorded values (or the
          // server-issued snapshotProof) can later verify Evidence.
          step.snapshotHash = snapshot.snapshotHash;
          step.snapshotRef = snapshot.snapshotRef;
          step.snapshotProof = nextId('snapshotproof');
        }
      }
    } else {
      step.error = failure.stepError;
    }

    // Finalize only OUR step in the CURRENT row. A re-entrant call may have
    // appended later steps and consumed more budget after our reservation;
    // those changes must survive.
    const current = typeof tx.getInquiry === 'function' ? tx.getInquiry(inquiry.id) : null;
    const currentSteps = Array.isArray(current?.steps) ? [...current.steps] : [...steps, { ...step }];
    let replaced = false;
    for (let i = 0; i < currentSteps.length; i += 1) {
      if (currentSteps[i] && currentSteps[i].seq === seq) {
        currentSteps[i] = step;
        replaced = true;
        break;
      }
    }
    if (!replaced) currentSteps.push(step);
    tx.updateInquiry(inquiry.id, { steps: currentSteps, updatedAt: now });
    insertAudit(tx, {
      at: now,
      actor: 'provider',
      action: INQUIRY_SERVICE_AUDIT.STEP_RECORDED,
      objectType: 'aw_inquiry',
      objectId: inquiry.id,
      note: `kind=${stepKindOf(kind)};seq=${seq};ok=${failure === null ? 'true' : 'false'}`,
    });

    const afterInquiry = typeof tx.getInquiry === 'function' ? tx.getInquiry(inquiry.id) : null;
    const after = budgetFromInquiry(afterInquiry ?? { budget: allocated, used: nextUsed });
    if (failure !== null) {
      return {
        ok: false,
        code: failure.code,
        detail: failure.detail,
        kind,
        inquiryId: inquiry.id,
        stepSeq: seq,
        used: after.used,
        budget: after.remaining,
      };
    }
    return {
      ok: true,
      kind,
      inquiryId: inquiry.id,
      stepSeq: seq,
      used: after.used,
      budget: after.remaining,
    };
  }

  function stepCall(kind, request) {
    const box = { hasResult: false, result: undefined };
    const method = kind === 'search' ? 'curiosity_search' : 'curiosity_fetch';
    return runOperation(
      request,
      method,
      (tx) => doStep(tx, kind, request, box),
      (receipt) => hydrateStep(receipt, box),
    );
  }

  /** @param {Record<string, unknown>} request */
  function search(request) {
    return stepCall('search', request);
  }

  /** @param {Record<string, unknown>} request */
  function fetch(request) {
    return stepCall('fetch', request);
  }

  const service = {
    beginInquiry,
    recordEvidence,
    search,
    fetch,
    curiositySearch: search,
    curiosityFetch: fetch,
    policy: Object.freeze({ ...budget }),
    dailyAutoLimit,
  };
  service.begin_inquiry = beginInquiry;
  service.record_evidence = recordEvidence;
  service.curiosity_search = search;
  service.curiosity_fetch = fetch;
  return service;
}
