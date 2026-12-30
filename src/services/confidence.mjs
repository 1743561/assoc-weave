/**
 * M1-08 — server-side confidence for MemoryRecord / Appraisal snapshots.
 *
 * 依据 (只读原文，不新增设计决策):
 *  - 设计 v1.1 §2 I4: 好奇不等于真相；confidence 由服务端按证据算，appraisal
 *    不得传 confidenceAfter；只有 provider 真取到快照+哈希的 snapshot_verified
 *    才算核实外部证据，自引/口述仅 attested_by_her，不抬到 active。
 *  - 设计 v1.1 §8「confidence 初值」: 无证据 0.3；单条 0.5；多条一致 0.7；
 *    active 阈值待定；只有 snapshot_verified 可支撑 active。
 *  - 任务清单 M1-08 / DEC-01: M1 不自动升 active；阈值未拍板，工程默认须标注。
 *  - 设计 v1.1 §2 A1 / §4.7: anchor 是独立入口，要求 anchorKind、
 *    anchorSourceRef、ownerConfirmed=true、reviewAt；不受 snapshot 规则约束。
 *
 * 数值来源：0.3 / 0.5 / 0.7 是设计 v1.1 §8 与任务 M1-08 明确规定的「初值」
 * （设计规定，不是待确认）；本文中带 * 的才是文档未定义、待主人确认的工程默认。
 *
 * 纯函数：不读时钟、不读文件、不联网、不修改入参。调用方给的
 * `confidenceAfter`（无论在 context 还是 evidence 上）一律不读 —— 它不是权限，
 * 也不参与计算；同样的证据与 context 得到同样的结果。
 *
 * 文档没有定义的数值（均属「待主人确认」的工程默认，集中在此）:
 *  - activeThreshold = 0.7：DEC-01 尚未拍板；0.7 与「多条一致」同档，
 *    即默认要 ≥2 条独立 snapshot_verified 证据才够 active 资格。active 资格
 *    只按强证据（snapshot_verified）独立重算的 activeConfidence 比较阈值；
 *    弱证据（attested_by_her / said）不参与 active 资格。
 *  - disputedConfidence = 0.3：设计只说「可降 confidence / 不能 active」。
 *  - anchorConfirmed = 0.7：设计没给 anchor 的数值；ownerConfirmed + 可核来源
 *    的 anchor 用独立规则，不等同于外部事实证据。
 *  - allowActive 默认 false：DEC-01 前 M1 不自动升 active；函数只用
 *    eligibleStates / activeEligible 表达「够不够资格」，不写 active。
 */

import { ANCHOR_KINDS } from '../core/constants.mjs';
import { MemoryRuleError } from '../core/errors.mjs';
import { isValidTime, toEpochMs } from '../core/time.mjs';

export const CONFIDENCE_POLICY_VERSION = 'm1-08-confidence-v1';

/** Default policy. 星号项是文档未定、待主人确认的保守工程默认。 */
export const CONFIDENCE_POLICY = Object.freeze({
  noEvidence: 0.3, // 设计 §8 初值
  singleEvidence: 0.5, // 设计 §8 初值
  multipleConsistent: 0.7, // 设计 §8 初值
  anchorConfirmed: 0.7, // * 待主人确认（设计未给数值）
  disputedConfidence: 0.3, // * 待主人确认（设计未给数值）
  activeThreshold: 0.7, // * 待主人确认（DEC-01：数值阈值靠日志定）
  allowActive: false, // DEC-01：M1 不自动升 active
});

export const CONFIDENCE_LEVELS = Object.freeze({
  NONE: 'none',
  SINGLE: 'single',
  MULTIPLE: 'multiple',
  ANCHOR: 'anchor',
  DISPUTED: 'disputed',
});

const EVIDENCE_KINDS = Object.freeze(['memory', 'said', 'web', 'tool']);
const VERIFICATIONS = Object.freeze(['snapshot_verified', 'attested_by_her']);

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function nonBlank(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

/** 同一 url 的轻度归一化：去 fragment、去尾斜杠、小写；解析失败退回 trim。 */
function normalizeUrl(value) {
  const text = value.trim();
  try {
    const url = new URL(text);
    url.hash = '';
    let href = url.href;
    if (href.endsWith('/')) href = href.slice(0, -1);
    return href.toLowerCase();
  } catch {
    return text.toLowerCase();
  }
}

/** 引文去重只看逐字文本本身（忽略空白与大小写差异）。 */
function normalizeQuote(value) {
  return value.trim().replace(/\s+/g, ' ').toLowerCase();
}

function issue(code) {
  return { status: 'invalid', issue: code };
}

/**
 * Classify one Evidence-like object without ever reading `confidenceAfter`.
 *
 * `memory` is a self-citation: it is never counted as external evidence and
 * never lifts confidence. `said` proves only that she said it (weak tier).
 * A `snapshot_verified` claim on kind web/tool counts as the strong tier only
 * when snapshotHash AND snapshotRef are both non-blank; otherwise it is
 * demoted to attested (设计 §4 / §8: 必须真取到快照+哈希) and cannot active.
 */
function classifyEvidence(raw, nowMs) {
  if (!isRecord(raw)) return issue('not_an_object');
  if (!EVIDENCE_KINDS.includes(raw.kind)) return issue('invalid_kind');

  const state = raw.state === undefined ? 'active' : raw.state;
  if (state !== 'active') {
    return issue(state === 'stale' || state === 'retracted' ? state : 'invalid_state');
  }

  if (raw.staleAt !== undefined && raw.staleAt !== null && raw.staleAt !== '') {
    if (!isValidTime(raw.staleAt)) return issue('invalid_stale_at');
    // Conservative: 有 staleAt 却没有 now 时不能证明它仍未过期，不计。
    if (nowMs === null || toEpochMs(raw.staleAt) <= nowMs) return issue('stale');
  }

  if (!nonBlank(raw.quote)) return issue('quote_required');
  if (!nonBlank(raw.accessedAt) || !isValidTime(raw.accessedAt)) {
    return issue('accessed_at_required');
  }
  if (raw.kind === 'web' && !nonBlank(raw.url)) return issue('web_url_required');

  const verification = raw.verification === undefined ? 'attested_by_her' : raw.verification;
  if (!VERIFICATIONS.includes(verification)) return issue('invalid_verification');

  // 自引 / 自己的记忆不是外部证据（设计 I4）；无论标了什么 verification 都不计数。
  if (raw.kind === 'memory') return { status: 'self', issue: 'self_citation' };

  let strong = false;
  let demotion = null;
  if (verification === 'snapshot_verified') {
    const hasSnapshot = nonBlank(raw.snapshotHash) && nonBlank(raw.snapshotRef);
    const externalKind = raw.kind === 'web' || raw.kind === 'tool';
    if (hasSnapshot && externalKind) strong = true;
    else demotion = 'snapshot_claim_unverified';
  }
  // `said` is her own attestation: even if labelled snapshot_verified it is weak.

  return {
    status: 'countable',
    strong,
    demotion,
    id: nonBlank(raw.id) ? raw.id.trim() : null,
    supersedes: nonBlank(raw.supersedes) ? raw.supersedes.trim() : null,
    keys: evidenceKeys(raw),
  };
}

/**
 * Identity keys used to collapse duplicates. 设计 M1-08: 同一 url/quote/hash
 * 不重复加总；这里另加 snapshotRef / sourceRef / id —— 同一个工具调用或同一条
 * Evidence 记录也不是独立来源（保守去重，不会凭空增信）。
 */
function evidenceKeys(raw) {
  const keys = [];
  if (nonBlank(raw.id)) keys.push(`id:${raw.id.trim()}`);
  if (raw.kind === 'web' && nonBlank(raw.url)) keys.push(`url:${normalizeUrl(raw.url)}`);
  if (nonBlank(raw.quote)) keys.push(`quote:${normalizeQuote(raw.quote)}`);
  if (nonBlank(raw.snapshotHash)) keys.push(`hash:${raw.snapshotHash.trim().toLowerCase()}`);
  if (nonBlank(raw.snapshotRef)) keys.push(`ref:${raw.snapshotRef.trim()}`);
  if (nonBlank(raw.sourceRef)) keys.push(`source:${raw.sourceRef.trim()}`);
  return keys;
}

/** Collapse candidates that share any identity key (transitively). */
function distinctEvidenceGroups(candidates) {
  const parent = candidates.map((_, index) => index);
  const find = (start) => {
    let index = start;
    while (parent[index] !== index) {
      parent[index] = parent[parent[index]];
      index = parent[index];
    }
    return index;
  };
  const union = (a, b) => {
    const rootA = find(a);
    const rootB = find(b);
    if (rootA !== rootB) parent[rootB] = rootA;
  };

  const firstByKey = new Map();
  candidates.forEach((candidate, index) => {
    for (const key of candidate.keys) {
      if (firstByKey.has(key)) union(index, firstByKey.get(key));
      else firstByKey.set(key, index);
    }
  });

  const groups = new Map();
  candidates.forEach((candidate, index) => {
    const root = find(index);
    const group = groups.get(root) ?? { strong: false };
    if (candidate.strong) group.strong = true;
    groups.set(root, group);
  });

  return {
    groups: [...groups.values()],
    duplicates: candidates.length - groups.size,
  };
}

function isDisputed(context) {
  if (context.disputed === true || context.conflict === true || context.hasConflict === true) {
    return true;
  }
  if (context.state === 'disputed' || context.recordState === 'disputed') return true;
  return isRecord(context.record) && context.record.state === 'disputed';
}

function readActiveThreshold(context) {
  const value = context.activeThreshold === undefined
    ? CONFIDENCE_POLICY.activeThreshold
    : context.activeThreshold;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
    throw new MemoryRuleError('INVALID', 'activeThreshold must be a finite number in [0, 1]');
  }
  return value;
}

function emptyCounts(provided) {
  return {
    provided,
    counted: 0,
    snapshotVerified: 0,
    attested: 0,
    duplicates: 0,
    invalid: 0,
    superseded: 0,
    selfCitations: 0,
    demotedSnapshotClaims: 0,
  };
}

function anchorField(context, key) {
  if (isRecord(context.anchor) && context.anchor[key] !== undefined) return context.anchor[key];
  return context[key];
}

/**
 * Anchor is the separate owner-authorised entry (设计 A1), not evidence of an
 * external fact. It qualifies only through its Anchor Gate fields — no
 * curiosity and no snapshot rule. Without all four fields it earns only the
 * no-evidence baseline and cannot be active. Owner confirmation is the
 * source of trust here, so this branch ignores Evidence.
 */
function computeAnchorConfidence(evidence, context, activeThreshold, allowActive) {
  const provided = evidence.length;
  const disputed = isDisputed(context);
  const checks = [
    ['anchor_kind_invalid', ANCHOR_KINDS.includes(anchorField(context, 'anchorKind'))],
    ['anchor_source_required', nonBlank(anchorField(context, 'anchorSourceRef'))],
    ['owner_confirmation_required', anchorField(context, 'ownerConfirmed') === true],
    ['anchor_review_at_required', isValidTime(anchorField(context, 'reviewAt'))],
  ];
  const anchorQualified = checks.every(([, ok]) => ok);

  const counts = emptyCounts(provided);
  const reasons = [];
  if (disputed) reasons.push('disputed');
  if (!anchorQualified) {
    for (const [code, ok] of checks) if (!ok) reasons.push(code);
  }
  if (provided > 0) reasons.push('evidence_not_used_for_anchor');

  let confidence;
  let level;
  let eligibleStates;
  let activeEligible;
  let recommendedState;
  let activeConfidence = null;

  if (disputed) {
    confidence = CONFIDENCE_POLICY.disputedConfidence;
    level = CONFIDENCE_LEVELS.DISPUTED;
    eligibleStates = [];
    activeEligible = false;
    activeConfidence = anchorQualified ? CONFIDENCE_POLICY.anchorConfirmed : null;
    recommendedState = 'disputed';
    reasons.push('cannot_active_disputed');
  } else if (anchorQualified) {
    confidence = CONFIDENCE_POLICY.anchorConfirmed;
    level = CONFIDENCE_LEVELS.ANCHOR;
    eligibleStates = ['provisional', 'active'];
    activeConfidence = confidence;
    activeEligible = activeConfidence >= activeThreshold;
    recommendedState = allowActive && activeEligible ? 'active' : 'provisional';
    reasons.push('anchor_owner_confirmed', 'anchor_source_present');
    if (activeEligible) reasons.push('anchor_eligible_for_active');
    else reasons.push('below_active_threshold');
    if (activeEligible && !allowActive) reasons.push('active_not_auto_promoted');
  } else {
    confidence = CONFIDENCE_POLICY.noEvidence;
    level = CONFIDENCE_LEVELS.NONE;
    eligibleStates = [];
    activeEligible = false;
    recommendedState = null;
    reasons.push('anchor_not_qualified');
  }

  return {
    confidence,
    level,
    reasons,
    eligibleStates,
    activeEligible,
    activeConfidence,
    recommendedState,
    state: recommendedState,
    counts,
    activeThreshold,
    policyVersion: CONFIDENCE_POLICY_VERSION,
  };
}

/**
 * Compute the server-side confidence for a record from its Evidence rows.
 *
 * @param {Array<object> | null | undefined} evidence stored Evidence objects
 *   (camelCase: id, kind, url, quote, accessedAt, verification, snapshotHash,
 *   snapshotRef, sourceRef, staleAt, supersedes, state). `confidenceAfter` is
 *   deliberately never read.
 * @param {{
 *   entry?: 'curiosity' | 'anchor',
 *   now?: unknown,
 *   disputed?: boolean,
 *   conflict?: boolean,
 *   state?: string,
 *   recordState?: string,
 *   record?: { state?: string },
 *   allowActive?: boolean,
 *   activeThreshold?: number,
 *   anchor?: { anchorKind?: string, anchorSourceRef?: string,
 *              ownerConfirmed?: boolean, reviewAt?: unknown },
 *   anchorKind?: string,
 *   anchorSourceRef?: string,
 *   ownerConfirmed?: boolean,
 *   reviewAt?: unknown,
 *   confidenceAfter?: unknown,
 * }} [context]
 * @returns {{
 *   confidence: number,
 *   level: 'none' | 'single' | 'multiple' | 'anchor' | 'disputed',
 *   reasons: string[],
 *   eligibleStates: string[],
 *   activeEligible: boolean,
 *   activeConfidence: number | null,
 *   recommendedState: 'active' | 'provisional' | 'disputed' | null,
 *   state: 'active' | 'provisional' | 'disputed' | null,
 *   counts: object,
 *   activeThreshold: number,
 *   policyVersion: string,
 * }}
 */
export function computeConfidence(evidence, context = {}) {
  const suppliedEvidence = evidence === null || evidence === undefined ? [] : evidence;
  if (!Array.isArray(suppliedEvidence)) {
    throw new MemoryRuleError('INVALID', 'evidence must be an array of Evidence objects');
  }
  const ctx = context === null || context === undefined ? {} : context;
  if (!isRecord(ctx)) {
    throw new MemoryRuleError('INVALID', 'context must be an object');
  }

  const entry = ctx.entry === undefined ? 'curiosity' : ctx.entry;
  if (entry !== 'curiosity' && entry !== 'anchor') {
    throw new MemoryRuleError('INVALID', `unknown confidence entry: ${String(entry)}`);
  }

  let nowMs = null;
  if (ctx.now !== undefined && ctx.now !== null) nowMs = toEpochMs(ctx.now, 'now');

  const activeThreshold = readActiveThreshold(ctx);
  const allowActive = ctx.allowActive === true;

  if (entry === 'anchor') {
    return computeAnchorConfidence(suppliedEvidence, ctx, activeThreshold, allowActive);
  }

  const provided = suppliedEvidence.length;
  const disputed = isDisputed(ctx);

  const classified = suppliedEvidence.map((raw) => classifyEvidence(raw, nowMs));
  let invalid = 0;
  let selfCitations = 0;
  for (const item of classified) {
    if (item.status === 'invalid') invalid += 1;
    else if (item.status === 'self') selfCitations += 1;
  }

  // Evidence.supersedes only points to an older Evidence row. An older row
  // superseded by a countable row in this set is no longer current evidence.
  const supersededIds = new Set();
  for (const item of classified) {
    if (item.status === 'countable' && item.supersedes !== null) supersededIds.add(item.supersedes);
  }
  let superseded = 0;
  const usable = [];
  for (const item of classified) {
    if (item.status !== 'countable') continue;
    if (item.id !== null && supersededIds.has(item.id)) {
      superseded += 1;
      continue;
    }
    usable.push(item);
  }

  const { groups, duplicates } = distinctEvidenceGroups(usable);
  const counted = groups.length;
  let snapshotVerified = 0;
  for (const group of groups) if (group.strong) snapshotVerified += 1;
  const attested = counted - snapshotVerified;
  const demoted = usable.filter((item) => item.demotion !== null).length;

  let confidence;
  let level;
  if (disputed) {
    confidence = CONFIDENCE_POLICY.disputedConfidence;
    level = CONFIDENCE_LEVELS.DISPUTED;
  } else if (counted === 0) {
    confidence = CONFIDENCE_POLICY.noEvidence;
    level = CONFIDENCE_LEVELS.NONE;
  } else if (counted === 1) {
    confidence = CONFIDENCE_POLICY.singleEvidence;
    level = CONFIDENCE_LEVELS.SINGLE;
  } else {
    confidence = CONFIDENCE_POLICY.multipleConsistent;
    level = CONFIDENCE_LEVELS.MULTIPLE;
  }

  // Active eligibility is recomputed from strong evidence only: a real
  // snapshot_verified source (hash + ref). Weak/attested evidence may
  // corroborate the overall confidence number but must never lift active
  // (e.g. 1 strong + 1 weak is still only one strong source). Invalid,
  // stale, retracted, superseded, self and duplicate rows were already
  // removed above; dispute blocks active independently.
  let activeConfidence;
  if (snapshotVerified === 0) activeConfidence = CONFIDENCE_POLICY.noEvidence;
  else if (snapshotVerified === 1) activeConfidence = CONFIDENCE_POLICY.singleEvidence;
  else activeConfidence = CONFIDENCE_POLICY.multipleConsistent;
  const activeEligible = !disputed
    && snapshotVerified > 0
    && activeConfidence >= activeThreshold;
  const eligibleStates = disputed ? [] : (activeEligible ? ['provisional', 'active'] : ['provisional']);
  const recommendedState = disputed
    ? 'disputed'
    : (allowActive && activeEligible ? 'active' : 'provisional');

  const reasons = [];
  if (disputed) reasons.push('disputed');
  if (provided === 0) reasons.push('no_evidence');
  if (invalid > 0) reasons.push('invalid_evidence_excluded');
  if (selfCitations > 0) reasons.push('self_citation_excluded');
  if (superseded > 0) reasons.push('superseded_evidence_excluded');
  if (duplicates > 0) reasons.push('duplicate_evidence_collapsed');
  if (demoted > 0) reasons.push('snapshot_claim_unverified');
  if (counted === 0) {
    if (provided > 0) reasons.push('no_usable_evidence');
  } else if (counted === 1) {
    reasons.push('single_evidence');
  } else {
    reasons.push('multiple_independent_evidence');
  }
  if (snapshotVerified > 0) reasons.push('snapshot_verified_external_evidence');
  else if (counted > 0) reasons.push('attested_by_her_only');
  if (disputed) reasons.push('cannot_active_disputed');
  else if (activeEligible) reasons.push('active_eligible_by_snapshot_verified');
  else if (snapshotVerified > 0) reasons.push('below_active_threshold');
  else if (counted > 0) reasons.push('active_requires_snapshot_verified');
  if (!disputed && snapshotVerified > 0 && !activeEligible && confidence >= activeThreshold) {
    reasons.push('active_requires_more_snapshot_verified');
  }
  if (activeEligible && !allowActive) reasons.push('active_not_auto_promoted');

  return {
    confidence,
    level,
    reasons,
    eligibleStates,
    activeEligible,
    activeConfidence,
    recommendedState,
    state: recommendedState,
    counts: {
      provided,
      counted,
      snapshotVerified,
      attested,
      duplicates,
      invalid,
      superseded,
      selfCitations,
      demotedSnapshotClaims: demoted,
    },
    activeThreshold,
    policyVersion: CONFIDENCE_POLICY_VERSION,
  };
}
