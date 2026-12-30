import test from 'node:test';
import assert from 'node:assert/strict';

import {
  CONFIDENCE_LEVELS,
  CONFIDENCE_POLICY,
  CONFIDENCE_POLICY_VERSION,
  computeConfidence,
} from '../src/services/confidence.mjs';
import { MemoryRuleError } from '../src/core/errors.mjs';

const NOW = '2026-12-27T00:00:00.000Z';
const ACCESSED = '2026-12-26T12:00:00.000Z';
const REVIEW_AT = '2027-01-27T00:00:00.000Z';

/** One distinct, fully snapshot-verified external source (设计 v1.1 §3.1 Evidence). */
function snapshotEvidence(n = 1, overrides = {}) {
  return {
    id: `ev-snap-${n}`,
    kind: 'web',
    url: `https://example.org/source-${n}`,
    quote: `Snapshot quote number ${n}.`,
    accessedAt: ACCESSED,
    verification: 'snapshot_verified',
    snapshotHash: `sha256:snapshot-${n}`,
    snapshotRef: `snapshot:${n}`,
    state: 'active',
    ...overrides,
  };
}

/** A weak, attested-only external source (no provider snapshot). */
function attestedEvidence(n = 1, overrides = {}) {
  return {
    id: `ev-att-${n}`,
    kind: 'web',
    url: `https://example.org/attested-${n}`,
    quote: `Attested quote number ${n}.`,
    accessedAt: ACCESSED,
    verification: 'attested_by_her',
    state: 'active',
    ...overrides,
  };
}

function anchorContext(overrides = {}) {
  return {
    entry: 'anchor',
    anchorKind: 'preference',
    anchorSourceRef: 'owner-message:42',
    ownerConfirmed: true,
    reviewAt: REVIEW_AT,
    ...overrides,
  };
}

function deepFreeze(value) {
  if (value !== null && typeof value === 'object') {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

function expectInvalid(fn) {
  assert.throws(fn, (error) => error instanceof MemoryRuleError && error.code === 'INVALID');
}

// ---------------------------------------------------------------------------
// Baseline: 无证据 0.3 / 单条 0.5 / 多条一致 0.7 (设计 §8, M1-08)
// ---------------------------------------------------------------------------

test('M1-08 baseline: zero evidence is 0.3 and only provisional', () => {
  for (const input of [[], undefined, null]) {
    const result = computeConfidence(input, { now: NOW });
    assert.equal(result.confidence, CONFIDENCE_POLICY.noEvidence);
    assert.equal(result.confidence, 0.3);
    assert.equal(result.level, CONFIDENCE_LEVELS.NONE);
    assert.deepEqual(result.eligibleStates, ['provisional']);
    assert.equal(result.activeEligible, false);
    assert.equal(result.recommendedState, 'provisional');
    assert.equal(result.state, result.recommendedState);
    assert.equal(result.counts.counted, 0);
    assert.equal(result.counts.provided, 0);
    assert.ok(result.reasons.includes('no_evidence'));
    assert.equal(result.policyVersion, CONFIDENCE_POLICY_VERSION);
    assert.equal(result.activeThreshold, 0.7);
  }
});

test('M1-08 baseline: one attested evidence is 0.5, provisional, never active', () => {
  const result = computeConfidence([attestedEvidence(1)], { now: NOW });
  assert.equal(result.confidence, 0.5);
  assert.equal(result.level, CONFIDENCE_LEVELS.SINGLE);
  assert.deepEqual(result.eligibleStates, ['provisional']);
  assert.equal(result.activeEligible, false);
  assert.equal(result.recommendedState, 'provisional');
  assert.equal(result.counts.counted, 1);
  assert.equal(result.counts.attested, 1);
  assert.equal(result.counts.snapshotVerified, 0);
  assert.ok(result.reasons.includes('attested_by_her_only'));
  assert.ok(result.reasons.includes('active_requires_snapshot_verified'));

  // Even with the threshold lowered or active promotion enabled, an attested
  // item can never support active.
  const lower = computeConfidence([attestedEvidence(1)], {
    now: NOW,
    activeThreshold: 0,
    allowActive: true,
  });
  assert.equal(lower.activeEligible, false);
  assert.deepEqual(lower.eligibleStates, ['provisional']);
  assert.equal(lower.recommendedState, 'provisional');
});

test('M1-08 baseline: one snapshot-verified evidence is still 0.5; eligibility is type-gated', () => {
  const result = computeConfidence([snapshotEvidence(1)], { now: NOW });
  assert.equal(result.confidence, 0.5);
  assert.equal(result.level, CONFIDENCE_LEVELS.SINGLE);
  assert.equal(result.counts.snapshotVerified, 1);
  assert.ok(result.reasons.includes('snapshot_verified_external_evidence'));

  // Default activeThreshold is 0.7 (pending owner confirmation): one source
  // at 0.5 is below it. This is an eligibility flag, not an auto-promotion.
  assert.equal(result.activeEligible, false);
  assert.deepEqual(result.eligibleStates, ['provisional']);
  assert.equal(result.activeThreshold, 0.7);
  assert.ok(result.reasons.includes('below_active_threshold'));

  // Lowering the threshold explicitly makes that same item eligible.
  const eligible = computeConfidence([snapshotEvidence(1)], {
    now: NOW,
    activeThreshold: 0.5,
  });
  assert.equal(eligible.activeEligible, true);
  assert.deepEqual(eligible.eligibleStates, ['provisional', 'active']);
  // DEC-01: eligibility alone does not write active during M1.
  assert.equal(eligible.recommendedState, 'provisional');
  assert.ok(eligible.reasons.includes('active_not_auto_promoted'));
});

test('M1-08 baseline: two distinct consistent evidences are 0.7; more cannot add further', () => {
  const result = computeConfidence([snapshotEvidence(1), snapshotEvidence(2)], { now: NOW });
  assert.equal(result.confidence, 0.7);
  assert.equal(result.level, CONFIDENCE_LEVELS.MULTIPLE);
  assert.equal(result.counts.counted, 2);
  assert.equal(result.counts.snapshotVerified, 2);
  assert.equal(result.activeEligible, true);
  assert.deepEqual(result.eligibleStates, ['provisional', 'active']);
  assert.equal(result.recommendedState, 'provisional');
  assert.ok(result.reasons.includes('active_not_auto_promoted'));

  const eight = Array.from({ length: 8 }, (_, i) => snapshotEvidence(i + 1));
  const many = computeConfidence(eight, { now: NOW });
  assert.equal(many.confidence, 0.7, 'the documented scale caps at 0.7; no additive count');
  assert.equal(many.counts.counted, 8);

  const onlyAttested = computeConfidence([attestedEvidence(1), attestedEvidence(2)], { now: NOW });
  assert.equal(onlyAttested.confidence, 0.7);
  assert.equal(onlyAttested.activeEligible, false);
  assert.deepEqual(onlyAttested.eligibleStates, ['provisional']);
  assert.ok(onlyAttested.reasons.includes('attested_by_her_only'));
});

// ---------------------------------------------------------------------------
// Regression (bug hunter round 2): active eligibility is strong-evidence-only.
// Overall 0.3/0.5/0.7 is the design-mandated scale; weak evidence may
// corroborate it but must never help a record reach active.
// ---------------------------------------------------------------------------

test('M1-08 regression: 1 strong + 1 weak is 0.7 overall but never active-eligible', () => {
  const result = computeConfidence([snapshotEvidence(1), attestedEvidence(2)], { now: NOW });
  assert.equal(result.confidence, 0.7, 'design §8: multiple consistent evidence is 0.7');
  assert.equal(result.counts.counted, 2);
  assert.equal(result.counts.snapshotVerified, 1);
  assert.equal(result.counts.attested, 1);
  // Active is recomputed from the one strong source only: 0.5 < default 0.7.
  assert.equal(result.activeConfidence, 0.5);
  assert.equal(result.activeEligible, false);
  assert.deepEqual(result.eligibleStates, ['provisional']);
  assert.equal(result.recommendedState, 'provisional');
  assert.ok(result.reasons.includes('active_requires_more_snapshot_verified'));

  const optedIn = computeConfidence([snapshotEvidence(1), attestedEvidence(2)], {
    now: NOW,
    allowActive: true,
  });
  assert.equal(optedIn.activeEligible, false);
  assert.equal(optedIn.recommendedState, 'provisional');

  // More weak evidence still does not help: only a second strong source would.
  const withMoreWeak = computeConfidence(
    [snapshotEvidence(1), attestedEvidence(2), attestedEvidence(3), attestedEvidence(4)],
    { now: NOW },
  );
  assert.equal(withMoreWeak.confidence, 0.7);
  assert.equal(withMoreWeak.activeConfidence, 0.5);
  assert.equal(withMoreWeak.activeEligible, false);
});

test('M1-08 regression: only weak or self evidence never activates, even at the top confidence', () => {
  const weak = computeConfidence([attestedEvidence(1), attestedEvidence(2)], { now: NOW });
  assert.equal(weak.confidence, 0.7);
  assert.equal(weak.counts.snapshotVerified, 0);
  assert.equal(weak.activeConfidence, 0.3);
  assert.equal(weak.activeEligible, false);
  assert.deepEqual(weak.eligibleStates, ['provisional']);

  for (const context of [
    { now: NOW, allowActive: true },
    { now: NOW, activeThreshold: 0, allowActive: true },
  ]) {
    const result = computeConfidence([attestedEvidence(1), attestedEvidence(2)], context);
    assert.equal(result.activeEligible, false);
    assert.equal(result.recommendedState, 'provisional');
  }

  const selfOnly = computeConfidence(
    [{ ...snapshotEvidence(1), kind: 'memory' }],
    { now: NOW, activeThreshold: 0, allowActive: true },
  );
  assert.equal(selfOnly.counts.snapshotVerified, 0);
  assert.equal(selfOnly.activeEligible, false);
  assert.equal(selfOnly.recommendedState, 'provisional');
});

test('M1-08 regression: stale/retracted strong evidence cannot contribute to active', () => {
  const staleStrong = snapshotEvidence(1, { state: 'stale' });
  const liveStrong = snapshotEvidence(2);

  // One stale + one live = only one live strong source → activeConfidence 0.5.
  const onlyOneLive = computeConfidence([staleStrong, liveStrong], { now: NOW });
  assert.equal(onlyOneLive.confidence, 0.5);
  assert.equal(onlyOneLive.counts.snapshotVerified, 1);
  assert.equal(onlyOneLive.activeConfidence, 0.5);
  assert.equal(onlyOneLive.activeEligible, false);

  // Two live strong sources after dropping the stale one → 0.7, eligible.
  const twoLiveOneStale = computeConfidence(
    [staleStrong, liveStrong, snapshotEvidence(3)],
    { now: NOW },
  );
  assert.equal(twoLiveOneStale.counts.snapshotVerified, 2);
  assert.equal(twoLiveOneStale.activeConfidence, 0.7);
  assert.equal(twoLiveOneStale.activeEligible, true);

  // staleAt boundary counts the snapshot as stale, not as a strong source.
  const viaStaleAt = computeConfidence(
    [snapshotEvidence(4, { staleAt: NOW }), snapshotEvidence(5)],
    { now: NOW },
  );
  assert.equal(viaStaleAt.counts.snapshotVerified, 1);
  assert.equal(viaStaleAt.activeConfidence, 0.5);
  assert.equal(viaStaleAt.activeEligible, false);

  const viaRetracted = computeConfidence(
    [snapshotEvidence(6, { state: 'retracted' }), snapshotEvidence(7)],
    { now: NOW },
  );
  assert.equal(viaRetracted.counts.snapshotVerified, 1);
  assert.equal(viaRetracted.activeEligible, false);
});

test('M1-08 policy source: 0.3/0.5/0.7 are design-mandated values, not tentative defaults', () => {
  // 设计 v1.1 §8「confidence 初值」 / 任务 M1-08 原文给出的就是这三个数。
  assert.equal(CONFIDENCE_POLICY.noEvidence, 0.3);
  assert.equal(CONFIDENCE_POLICY.singleEvidence, 0.5);
  assert.equal(CONFIDENCE_POLICY.multipleConsistent, 0.7);
  // The active threshold is explicitly 待定 in the design (DEC-01).
  assert.equal(CONFIDENCE_POLICY.activeThreshold, 0.7);
});

// ---------------------------------------------------------------------------
// snapshot_verified vs attested_by_her / self citation
// ---------------------------------------------------------------------------

test('M1-08: snapshot_verified requires snapshotHash AND snapshotRef, otherwise demoted to attested', () => {
  for (const missing of [{ snapshotHash: undefined }, { snapshotRef: undefined }, { snapshotHash: '  ' }]) {
    const result = computeConfidence([snapshotEvidence(1, missing)], { now: NOW });
    assert.equal(result.confidence, 0.5, JSON.stringify(missing));
    assert.equal(result.activeEligible, false);
    assert.equal(result.counts.snapshotVerified, 0);
    assert.equal(result.counts.attested, 1);
    assert.ok(result.reasons.includes('snapshot_claim_unverified'));
  }
});

test('M1-08: said is only her attestation; a snapshot label cannot make it external', () => {
  const said = {
    id: 'ev-said-1',
    kind: 'said',
    quote: 'I remember reading that ravens recognize faces.',
    accessedAt: ACCESSED,
    verification: 'snapshot_verified',
    snapshotHash: 'sha256:said',
    snapshotRef: 'snapshot:said',
    state: 'active',
  };
  const result = computeConfidence([said], { now: NOW });
  assert.equal(result.confidence, 0.5);
  assert.equal(result.activeEligible, false);
  assert.equal(result.counts.attested, 1);
  assert.equal(result.counts.snapshotVerified, 0);
  assert.ok(result.reasons.includes('snapshot_claim_unverified'));
});

test('M1-08: memory (self citation) never counts toward confidence, even if labelled snapshot_verified', () => {
  const memory = {
    id: 'ev-memory-1',
    kind: 'memory',
    quote: 'I remember believing that ravens recognize faces.',
    accessedAt: ACCESSED,
    verification: 'snapshot_verified',
    snapshotHash: 'sha256:memory',
    snapshotRef: 'snapshot:memory',
    state: 'active',
  };
  const alone = computeConfidence([memory], { now: NOW });
  assert.equal(alone.confidence, 0.3);
  assert.equal(alone.level, 'none');
  assert.equal(alone.counts.counted, 0);
  assert.equal(alone.counts.selfCitations, 1);
  assert.equal(alone.activeEligible, false);
  assert.deepEqual(alone.eligibleStates, ['provisional']);
  assert.ok(alone.reasons.includes('self_citation_excluded'));

  const mixed = computeConfidence([memory, snapshotEvidence(1), snapshotEvidence(2)], { now: NOW });
  assert.equal(mixed.counts.counted, 2);
  assert.equal(mixed.confidence, 0.7);
  assert.equal(mixed.counts.selfCitations, 1);
});

test('M1-08: tool snapshot_verified is accepted as an external verified source', () => {
  const tool = {
    id: 'ev-tool-1',
    kind: 'tool',
    quote: 'Tool-observed output with a captured snapshot.',
    accessedAt: ACCESSED,
    verification: 'snapshot_verified',
    snapshotHash: 'sha256:tool',
    snapshotRef: 'snapshot:tool',
    state: 'active',
  };
  const result = computeConfidence([tool], { now: NOW });
  assert.equal(result.counts.counted, 1);
  assert.equal(result.counts.snapshotVerified, 1);
  assert.equal(result.activeEligible, false); // 0.5 < default 0.7
  const lowered = computeConfidence([tool], { now: NOW, activeThreshold: 0.5 });
  assert.equal(lowered.activeEligible, true);
});

test('M1-08: curiosity / credibility / importance context cannot raise confidence', () => {
  const plain = computeConfidence([attestedEvidence(1)], { now: NOW });
  const curious = computeConfidence([attestedEvidence(1)], {
    now: NOW,
    curious: true,
    herWords: 'I am very curious about this!',
    importance: 1,
    credibility: 1,
  });
  assert.deepEqual(curious, plain);

  const lowCred = computeConfidence([attestedEvidence(1, { credibility: 0 })], { now: NOW });
  const highCred = computeConfidence([attestedEvidence(1, { credibility: 1 })], { now: NOW });
  assert.deepEqual(lowCred, highCred, 'credibility is her subjective score, not evidence strength');
});

// ---------------------------------------------------------------------------
// Dedupe: 同一 url / quote / hash 去重，不能重复加总
// ---------------------------------------------------------------------------

test('M1-08 dedupe: the same Evidence repeated is counted once (0.5, not 0.7)', () => {
  const one = snapshotEvidence(1);
  const result = computeConfidence([one, { ...one }], { now: NOW });
  assert.equal(result.counts.provided, 2);
  assert.equal(result.counts.counted, 1);
  assert.equal(result.counts.duplicates, 1);
  assert.equal(result.confidence, 0.5);
  assert.equal(result.activeEligible, false);
  assert.ok(result.reasons.includes('duplicate_evidence_collapsed'));
});

test('M1-08 dedupe: same url, same quote, same snapshotHash or same snapshotRef each collapse', () => {
  const cases = [
    { a: snapshotEvidence(1), b: snapshotEvidence(2, { url: snapshotEvidence(1).url }) },
    { a: snapshotEvidence(1), b: snapshotEvidence(2, { quote: snapshotEvidence(1).quote }) },
    { a: snapshotEvidence(1), b: snapshotEvidence(2, { snapshotHash: snapshotEvidence(1).snapshotHash }) },
    { a: snapshotEvidence(1), b: snapshotEvidence(2, { snapshotRef: snapshotEvidence(1).snapshotRef }) },
  ];
  for (const { a, b } of cases) {
    const result = computeConfidence([a, b], { now: NOW });
    assert.equal(result.counts.counted, 1);
    assert.equal(result.counts.duplicates, 1);
    assert.equal(result.confidence, 0.5);
    assert.equal(result.activeEligible, false);
  }
});

test('M1-08 dedupe: URL normalization ignores trivial differences, but distinct sources still count', () => {
  const a = snapshotEvidence(1, { url: 'https://Example.org/Source-1/', quote: 'Quote alpha.' });
  const b = snapshotEvidence(2, { url: 'https://example.org/Source-1#extra', quote: 'Quote beta.' });
  const duplicate = computeConfidence([a, b], { now: NOW });
  assert.equal(duplicate.counts.counted, 1);
  assert.equal(duplicate.confidence, 0.5);

  // Same normalized quote with extra whitespace is also the same quote.
  const spacingA = snapshotEvidence(3, { quote: 'Ravens   recognize faces.' });
  const spacingB = snapshotEvidence(4, { quote: 'ravens recognize faces.' });
  assert.equal(computeConfidence([spacingA, spacingB], { now: NOW }).counts.counted, 1);
});

test('M1-08 dedupe: duplicates never inflate active eligibility; distinct pairs do', () => {
  const a = snapshotEvidence(1);
  const b = snapshotEvidence(2);
  const duplicated = computeConfidence([a, { ...a }, { ...b }, { ...b }], { now: NOW });
  assert.equal(duplicated.counts.counted, 2);
  assert.equal(duplicated.counts.duplicates, 2);
  assert.equal(duplicated.confidence, 0.7);
  assert.equal(duplicated.activeEligible, true);

  const singlePlusCopies = computeConfidence(
    [snapshotEvidence(1), snapshotEvidence(1), snapshotEvidence(1)],
    { now: NOW },
  );
  assert.equal(singlePlusCopies.counts.counted, 1);
  assert.equal(singlePlusCopies.activeEligible, false);
});

test('M1-08 dedupe: same sourceRef collapses two otherwise distinct items', () => {
  const a = snapshotEvidence(1, { sourceRef: 'tool-call:9' });
  const b = snapshotEvidence(2, { sourceRef: 'tool-call:9' });
  const result = computeConfidence([a, b], { now: NOW });
  assert.equal(result.counts.counted, 1);
});

// ---------------------------------------------------------------------------
// stale / retracted / invalid evidence
// ---------------------------------------------------------------------------

test('M1-08 invalid: stale and retracted Evidence are never counted', () => {
  for (const state of ['stale', 'retracted']) {
    const result = computeConfidence([snapshotEvidence(1, { state })], { now: NOW });
    assert.equal(result.confidence, 0.3, state);
    assert.equal(result.counts.counted, 0);
    assert.equal(result.counts.invalid, 1);
    assert.equal(result.activeEligible, false);
    assert.ok(result.reasons.includes('invalid_evidence_excluded'));

    const alongside = computeConfidence(
      [snapshotEvidence(1, { state }), attestedEvidence(2)],
      { now: NOW },
    );
    assert.equal(alongside.confidence, 0.5);
    assert.equal(alongside.counts.counted, 1);
  }
});

test('M1-08 invalid: staleAt boundary is inclusive and needs now', () => {
  const atBoundary = computeConfidence([snapshotEvidence(1, { staleAt: NOW })], { now: NOW });
  assert.equal(atBoundary.counts.counted, 0, 'now >= staleAt means stale');

  const beforeBoundary = computeConfidence(
    [snapshotEvidence(1, { staleAt: '2026-12-27T00:00:00.001Z' })],
    { now: NOW },
  );
  assert.equal(beforeBoundary.counts.counted, 1, 'one millisecond before staleAt is still active');

  const past = computeConfidence([snapshotEvidence(1, { staleAt: '2026-12-26T23:59:59.999Z' })], { now: NOW });
  assert.equal(past.counts.counted, 0);

  const unknownNow = computeConfidence([snapshotEvidence(1, { staleAt: '2030-01-01T00:00:00.000Z' })]);
  assert.equal(unknownNow.counts.counted, 0, 'without a clock a staleAt value is conservatively not counted');
});

test('M1-08 invalid: malformed evidence, missing or bad fields are excluded, not thrown', () => {
  const good = snapshotEvidence(1);
  const malformed = [
    null,
    'not evidence',
    [],
    { ...good, kind: 'rumour' },
    { ...good, quote: '   ' },
    { ...good, quote: undefined },
    { ...good, accessedAt: undefined },
    { ...good, accessedAt: 'not-a-date' },
    { ...good, verification: 'trust-me' },
    { ...good, url: '' },
    { ...good, state: null },
    { ...good, state: 'deleted' },
    { ...good, staleAt: 'not-a-date' },
  ];
  for (const bad of malformed) {
    const result = computeConfidence([bad], { now: NOW });
    assert.equal(result.counts.counted, 0, JSON.stringify(bad));
    assert.equal(result.counts.invalid, 1);
    assert.equal(result.confidence, 0.3);
  }

  // Missing state means the documented default `active`.
  const omittedState = snapshotEvidence(1);
  delete omittedState.state;
  assert.equal(computeConfidence([omittedState], { now: NOW }).counts.counted, 1);

  // A missing verification defaults to attested_by_her.
  const omittedVerification = attestedEvidence(1);
  delete omittedVerification.verification;
  const result = computeConfidence([omittedVerification], { now: NOW });
  assert.equal(result.counts.counted, 1);
  assert.equal(result.counts.attested, 1);
});

test('M1-08 invalid: an Evidence superseded by a countable row in the set is not current', () => {
  const old = snapshotEvidence(1);
  const replacement = snapshotEvidence(2, { supersedes: old.id });
  const result = computeConfidence([old, replacement], { now: NOW });
  assert.equal(result.counts.counted, 1);
  assert.equal(result.counts.superseded, 1);
  assert.equal(result.confidence, 0.5);
  assert.ok(result.reasons.includes('superseded_evidence_excluded'));

  const unmatched = snapshotEvidence(3, { supersedes: 'ev-not-in-this-set' });
  assert.equal(computeConfidence([unmatched], { now: NOW }).counts.counted, 1);
});

// ---------------------------------------------------------------------------
// disputed / conflict: 降 confidence，不能 active
// ---------------------------------------------------------------------------

test('M1-08 disputed: two snapshots that were active-eligible become 0.3 and cannot active', () => {
  const evidence = [snapshotEvidence(1), snapshotEvidence(2)];
  const clean = computeConfidence(evidence, { now: NOW });
  assert.equal(clean.confidence, 0.7);
  assert.equal(clean.activeEligible, true);

  for (const context of [
    { now: NOW, disputed: true },
    { now: NOW, state: 'disputed' },
    { now: NOW, recordState: 'disputed' },
    { now: NOW, record: { state: 'disputed' } },
    { now: NOW, conflict: true },
  ]) {
    const result = computeConfidence(evidence, context);
    assert.equal(result.confidence, 0.3);
    assert.equal(result.level, CONFIDENCE_LEVELS.DISPUTED);
    assert.deepEqual(result.eligibleStates, []);
    assert.equal(result.activeEligible, false);
    assert.equal(result.recommendedState, 'disputed');
    assert.equal(result.state, 'disputed');
    assert.ok(result.reasons.includes('disputed'));
    assert.ok(result.reasons.includes('cannot_active_disputed'));
  }
});

test('M1-08 disputed: conflict blocks active even when the threshold is lowered', () => {
  const result = computeConfidence([snapshotEvidence(1), snapshotEvidence(2)], {
    now: NOW,
    disputed: true,
    activeThreshold: 0,
    allowActive: true,
  });
  assert.equal(result.confidence, 0.3);
  assert.equal(result.activeEligible, false);
  assert.deepEqual(result.eligibleStates, []);
  assert.equal(result.recommendedState, 'disputed');
});

// ---------------------------------------------------------------------------
// AllowActive config / threshold boundaries
// ---------------------------------------------------------------------------

test('M1-08 allowActive: explicit opt-in is required for a recommended active', () => {
  const evidence = [snapshotEvidence(1), snapshotEvidence(2)];
  assert.equal(computeConfidence(evidence, { now: NOW }).recommendedState, 'provisional');
  assert.equal(computeConfidence(evidence, { now: NOW, allowActive: true }).recommendedState, 'active');
  assert.equal(computeConfidence(evidence, { now: NOW, allowActive: true }).state, 'active');

  // Non-boolean truthy values do not count as opt-in.
  assert.equal(computeConfidence(evidence, { now: NOW, allowActive: 'true' }).recommendedState, 'provisional');
  assert.equal(computeConfidence(evidence, { now: NOW, allowActive: 1 }).recommendedState, 'provisional');

  // allowActive never rescues a record that is not eligible.
  assert.equal(
    computeConfidence([attestedEvidence(1), attestedEvidence(2)], { now: NOW, allowActive: true }).recommendedState,
    'provisional',
  );
  assert.equal(
    computeConfidence([snapshotEvidence(1)], { now: NOW, allowActive: true }).recommendedState,
    'provisional',
  );
});

test('M1-08 threshold boundaries: confidence == activeThreshold is eligible; just above is not', () => {
  const single = computeConfidence([snapshotEvidence(1)], { now: NOW, activeThreshold: 0.5 });
  assert.equal(single.confidence, 0.5);
  assert.equal(single.activeEligible, true);
  const singleAbove = computeConfidence([snapshotEvidence(1)], { now: NOW, activeThreshold: 0.5001 });
  assert.equal(singleAbove.activeEligible, false);

  const multiple = computeConfidence([snapshotEvidence(1), snapshotEvidence(2)], { now: NOW, activeThreshold: 0.7 });
  assert.equal(multiple.confidence, 0.7);
  assert.equal(multiple.activeEligible, true);
  const multipleAbove = computeConfidence(
    [snapshotEvidence(1), snapshotEvidence(2)],
    { now: NOW, activeThreshold: 0.7001 },
  );
  assert.equal(multipleAbove.activeEligible, false);

  // Threshold 1.0 rejects the documented 0.7 top tier; threshold 0 accepts it.
  assert.equal(
    computeConfidence([snapshotEvidence(1), snapshotEvidence(2)], { now: NOW, activeThreshold: 1 }).activeEligible,
    false,
  );
  assert.equal(
    computeConfidence([snapshotEvidence(1), snapshotEvidence(2)], { now: NOW, activeThreshold: 0 }).activeEligible,
    true,
  );
  // A low threshold still cannot qualify evidence that has no snapshot.
  assert.equal(
    computeConfidence([attestedEvidence(1), attestedEvidence(2)], { now: NOW, activeThreshold: 0 }).activeEligible,
    false,
  );
});

test('M1-08 threshold: out-of-range or non-numeric activeThreshold is a programmer error', () => {
  for (const activeThreshold of [-0.01, 1.01, Number.NaN, Number.POSITIVE_INFINITY, '0.7', null, {}]) {
    expectInvalid(() => computeConfidence([], { now: NOW, activeThreshold }));
  }
});

// ---------------------------------------------------------------------------
// anchor: 独立的 owner-confirmed / source 规则
// ---------------------------------------------------------------------------

test('M1-08 anchor: a qualified owner anchor uses its own 0.7 rule and is active-eligible', () => {
  const result = computeConfidence([], anchorContext());
  assert.equal(result.confidence, 0.7);
  assert.equal(result.level, CONFIDENCE_LEVELS.ANCHOR);
  assert.equal(result.activeEligible, true);
  assert.deepEqual(result.eligibleStates, ['provisional', 'active']);
  // DEC-01 default: M1 does not auto-promote active.
  assert.equal(result.recommendedState, 'provisional');
  assert.equal(result.state, 'provisional');
  assert.ok(result.reasons.includes('anchor_owner_confirmed'));
  assert.ok(result.reasons.includes('anchor_source_present'));
  assert.ok(result.reasons.includes('active_not_auto_promoted'));

  const allowed = computeConfidence([], anchorContext({ allowActive: true }));
  assert.equal(allowed.recommendedState, 'active');
  assert.equal(allowed.state, 'active');
});

test('M1-08 anchor: every declared anchorKind qualifies and a nested context.anchor works', () => {
  for (const anchorKind of [
    'owner_directive',
    'owner_confirm',
    'commitment',
    'safety',
    'key_date',
    'preference',
  ]) {
    const result = computeConfidence([], anchorContext({ anchorKind }));
    assert.equal(result.activeEligible, true, anchorKind);
    assert.equal(result.confidence, 0.7, anchorKind);
  }

  const nested = computeConfidence([], {
    entry: 'anchor',
    anchor: {
      anchorKind: 'safety',
      anchorSourceRef: 'owner-message:7',
      ownerConfirmed: true,
      reviewAt: REVIEW_AT,
    },
  });
  assert.equal(nested.confidence, 0.7);
  assert.equal(nested.activeEligible, true);
  // No curiosity field was needed or read.
  assert.equal(nested.recommendedState, 'provisional');
});

test('M1-08 anchor: missing source, confirmation, kind or reviewAt never qualifies as active', () => {
  const brokenContexts = [
    [anchorContext({ anchorKind: 'not_a_kind' }), 'anchor_kind_invalid'],
    [anchorContext({ anchorKind: undefined }), 'anchor_kind_invalid'],
    [anchorContext({ anchorSourceRef: '   ' }), 'anchor_source_required'],
    [anchorContext({ anchorSourceRef: undefined }), 'anchor_source_required'],
    [anchorContext({ ownerConfirmed: false }), 'owner_confirmation_required'],
    [anchorContext({ ownerConfirmed: 'true' }), 'owner_confirmation_required'],
    [anchorContext({ reviewAt: undefined }), 'anchor_review_at_required'],
    [anchorContext({ reviewAt: 'nope' }), 'anchor_review_at_required'],
  ];
  for (const [context, expectedReason] of brokenContexts) {
    const result = computeConfidence([], context);
    assert.equal(result.confidence, 0.3);
    assert.equal(result.activeEligible, false);
    assert.deepEqual(result.eligibleStates, []);
    assert.equal(result.recommendedState, null);
    assert.equal(result.state, null);
    assert.ok(result.reasons.includes(expectedReason), expectedReason);

    const withOptIn = computeConfidence([], { ...context, allowActive: true, activeThreshold: 0 });
    assert.equal(withOptIn.recommendedState, null);
    assert.equal(withOptIn.activeEligible, false);
  }
});

test('M1-08 anchor: a disputed anchor is disqualified and lowered to 0.3', () => {
  for (const context of [
    anchorContext({ disputed: true }),
    anchorContext({ state: 'disputed' }),
  ]) {
    const result = computeConfidence([], context);
    assert.equal(result.confidence, 0.3);
    assert.equal(result.level, CONFIDENCE_LEVELS.DISPUTED);
    assert.equal(result.activeEligible, false);
    assert.deepEqual(result.eligibleStates, []);
    assert.equal(result.recommendedState, 'disputed');
  }
});

test('M1-08 anchor: evidence does not substitute for unmet anchor fields', () => {
  const result = computeConfidence([snapshotEvidence(1), snapshotEvidence(2)], {
    entry: 'anchor',
    anchorKind: 'preference',
    anchorSourceRef: 'owner-message:42',
    ownerConfirmed: false,
    reviewAt: REVIEW_AT,
  });
  assert.equal(result.confidence, 0.3);
  assert.equal(result.activeEligible, false);
  assert.deepEqual(result.eligibleStates, []);
  assert.ok(result.reasons.includes('evidence_not_used_for_anchor'));
});

// ---------------------------------------------------------------------------
// confidenceAfter is not an input; purity and argument validation
// ---------------------------------------------------------------------------

test('M1-08: a caller-supplied confidenceAfter (context or evidence) is ignored', () => {
  const evidence = [snapshotEvidence(1), snapshotEvidence(2)];
  const baseline = computeConfidence(evidence, { now: NOW });

  for (const confidenceAfter of [0, 0.3, 0.99, 1]) {
    assert.deepEqual(
      computeConfidence(evidence, { now: NOW, confidenceAfter }),
      baseline,
      `context.confidenceAfter=${confidenceAfter} must not change anything`,
    );
  }
  assert.deepEqual(
    computeConfidence(evidence, { now: NOW, confidenceAfter: 1, allowActive: true, activeThreshold: 0 }),
    computeConfidence(evidence, { now: NOW, allowActive: true, activeThreshold: 0 }),
  );

  const withOnEvidence = evidence.map((item) => ({ ...item, confidenceAfter: 1 }));
  assert.deepEqual(computeConfidence(withOnEvidence, { now: NOW }), baseline);

  // On no-evidence input, confidenceAfter cannot mint confidence.
  const zero = computeConfidence([], { now: NOW, confidenceAfter: 1 });
  assert.equal(zero.confidence, 0.3);
  assert.equal(zero.activeEligible, false);
});

test('M1-08 purity: frozen inputs are not mutated and repeated calls are deterministic', () => {
  const evidence = deepFreeze([snapshotEvidence(1), attestedEvidence(2)]);
  const context = deepFreeze({ now: NOW, activeThreshold: 0.5 });
  const before = JSON.stringify({ evidence, context });
  const first = computeConfidence(evidence, context);
  const second = computeConfidence(evidence, context);
  assert.deepEqual(first, second);
  assert.equal(JSON.stringify({ evidence, context }), before);
  assert.equal(first.counts.counted, 2);
});

test('M1-08 validation: non-array evidence, bad context, unknown entry or bad now throw INVALID', () => {
  expectInvalid(() => computeConfidence({}, {}));
  expectInvalid(() => computeConfidence('evidence', {}));
  expectInvalid(() => computeConfidence(42, {}));
  expectInvalid(() => computeConfidence([], []));
  expectInvalid(() => computeConfidence([], 'context'));
  expectInvalid(() => computeConfidence([], { entry: 'mystery' }));
  expectInvalid(() => computeConfidence([], { now: 'not-a-time' }));

  // null/undefined are the empty case for both arguments.
  assert.equal(computeConfidence(null, null).confidence, 0.3);
  assert.equal(computeConfidence(undefined, undefined).confidence, 0.3);
});
