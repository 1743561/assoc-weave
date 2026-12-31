// Independent bug-hunt round 1 repro (read-only against src; no existing file touched).
// Run from the sandbox root:  node design/bug-hunt-m1-round1-repro.mjs
// Prints evidence for design/bug-hunt-m1-round1.md. Never asserts a "fix":
// every line describes what the current code does.
import {
  applyCuriosityTouch,
  applyDecay,
  createEncounter,
  gateAnchor,
  gateCuriosity,
  newCuriosityRecord,
  stableStringify,
  toEpochMs,
} from '../src/index.mjs';
import { applyMigrations, openDb } from '../src/storage/sqlite.mjs';

const NOW = '2026-12-27T00:00:00.000Z';
const LAST = '2026-01-01T00:00:00.000Z';
const show = (label, value) => console.log(`${label}: ${value}`);

console.log('=== F1 noveltySignal: spec says all-zero object, code says null ===');
const enc = createEncounter({
  id: 'e1', now: NOW, sourceKind: 'world_look', sourceRef: 'world:1', observedCue: 'cue',
});
show('createEncounter default', JSON.stringify(enc.noveltySignal));
show('absurd novelty accepted', JSON.stringify(createEncounter({
  id: 'e2', now: NOW, sourceKind: 'world_look', sourceRef: 'world:1', observedCue: 'cue',
  noveltySignal: { unfamiliarity: 99, extra: 'x', cost: 'free' },
}).noveltySignal));

const db = openDb(':memory:');
applyMigrations(db);
const insertEncounter = (id, novelty) => db.prepare(
  `INSERT INTO aw_encounter (id, source_kind, source_ref, occurred_at, observed_cue, ttl_at, created_at, updated_at, novelty_signal)
   VALUES (?, 'world_look', 'world:1', ?, 'cue', ?, ?, ?, ?)`,
).run(id, NOW, NOW, NOW, NOW, novelty);
for (const [label, value] of [['NULL', null], ["'null' JSON text", 'null'], ['all-zero', '{"unfamiliarity":0,"surprise":0,"partialFamiliarity":0,"learnability":0,"cost":0}']]) {
  try { insertEncounter(`i-${label}`, value); show(`sqlite novelty_signal ${label}`, 'inserted'); }
  catch (error) { show(`sqlite novelty_signal ${label}`, `REJECTED: ${error.message}`); }
}

console.log('\n=== F2 applyCuriosityTouch: opKey required by design+schema, not by rule ===');
const base = newCuriosityRecord({ id: 'r1', now: LAST, gist: 'g', herWords: 'her words' });
const noKey = applyCuriosityTouch(base, { via: 'self_recall', success: true, sourceRef: 'turn-1' }, { now: NOW });
show('no opKey applied', noKey.applied);
show('returned touch has own opKey', Object.hasOwn(noKey.touch, 'opKey'));
const blankKey = applyCuriosityTouch(base, { via: 'self_recall', success: true, sourceRef: 'turn-1', opKey: '   ' }, { now: NOW });
show('blank opKey applied', blankKey.applied);
show('blank opKey copied', JSON.stringify(blankKey.touch.opKey));
show('aw_touch.op_key column', JSON.stringify(db.prepare("PRAGMA table_info('aw_touch')").all().find((c) => c.name === 'op_key')));

console.log('\n=== F3 newCuriosityRecord lacks validFrom (design default = write time; aw_record NOT NULL) ===');
show('Object.hasOwn(record, validFrom)', Object.hasOwn(base, 'validFrom'));
show('aw_record.valid_from column', JSON.stringify(db.prepare("PRAGMA table_info('aw_record')").all().find((c) => c.name === 'valid_from')));

console.log('\n=== F4 zero-width characters pass every "non-blank" check ===');
show('gateCuriosity herWords U+200B', JSON.stringify(gateCuriosity({ curious: true, herWords: '\u200b' })));
show('gateAnchor anchorSourceRef U+200B', JSON.stringify(gateAnchor({
  now: NOW, anchorKind: 'preference', anchorSourceRef: '\u200b', ownerConfirmed: true,
  reviewAt: '2027-01-01T00:00:00.000Z',
})));
show('applyCuriosityTouch sourceRef U+200B applied', applyCuriosityTouch(base,
  { via: 'self_recall', success: true, sourceRef: '\u200b' }, { now: NOW }).applied);
show('createEncounter observedCue U+200B', JSON.stringify(createEncounter({
  id: 'zw', now: NOW, sourceKind: 'world_look', sourceRef: 's', observedCue: '\u200b',
}).observedCue));

console.log('\n=== F5 shallow copies alias the caller\'s arrays/objects ===');
const decayed = applyDecay(base, { now: LAST });
show('applyDecay no-op evidenceIds === input.evidenceIds', decayed.evidenceIds === base.evidenceIds);
show('applyDecay no-op touchKinds === input.touchKinds', decayed.touchKinds === base.touchKinds);
const rejected = applyCuriosityTouch(base, { via: 'self_recall', success: false }, { now: NOW });
show('rejection copy evidenceIds === input.evidenceIds', rejected.record.evidenceIds === base.evidenceIds);
const signal = { unfamiliarity: { deep: 1 } };
const nested = createEncounter({ id: 'n1', now: NOW, sourceKind: 'world_look', sourceRef: 's', observedCue: 'c', noveltySignal: signal });
show('noveltySignal nested alias', nested.noveltySignal.unfamiliarity === signal.unfamiliarity);

console.log('\n=== F6 stableStringify: boxed primitives and top-level function/symbol collapse ===');
show('new Number(1)', stableStringify(new Number(1)));
show('new String("x")', stableStringify(new String('x')));
show('new Boolean(true)', stableStringify(new Boolean(true)));
show('function () {}', stableStringify(function () {}));
show('Symbol("x")', stableStringify(Symbol('x')));
show('undefined', stableStringify(undefined));
show('null', stableStringify(null));
show('collision function===null payload key', stableStringify(function () {}) === stableStringify(null));

console.log('\n=== F7 JSON array columns only check "array", not Id/string members ===');
try {
  db.prepare(`INSERT INTO aw_encounter (id, source_kind, source_ref, occurred_at, observed_cue, ttl_at, created_at, updated_at, entity_keys)
              VALUES ('bad-keys', 'world_look', 's', ?, 'cue', ?, ?, ?, '[1,2]')`).run(NOW, NOW, NOW, NOW);
  show('entity_keys [1,2]', 'inserted (accepted)');
} catch (error) { show('entity_keys [1,2]', `REJECTED: ${error.message}`); }
try {
  db.prepare(`INSERT INTO aw_contradiction (id, detected_at, record_ids, created_at, updated_at)
              VALUES ('bad-records', ?, '[1,2]', ?, ?)`).run(NOW, NOW, NOW);
  show('record_ids [1,2]', 'inserted (accepted)');
} catch (error) { show('record_ids [1,2]', `REJECTED: ${error.message}`); }
db.prepare(`INSERT INTO aw_interest (id, her_words, why_interesting, seen_at, created_at, updated_at)
            VALUES ('i1', 'w', 'why', ?, ?, ?)`).run(NOW, NOW, NOW);
try {
  db.prepare(`INSERT INTO aw_question (id, interest_id, text, her_words, gap, why_now, created_at, updated_at)
              VALUES ('bad-gap', 'i1', 't', 'w', '{"missing":123}', 'n', ?, ?)`).run(NOW, NOW);
  show('gap {"missing":123} (should be string)', 'inserted (accepted)');
} catch (error) { show('gap {"missing":123}', `REJECTED: ${error.message}`); }

console.log('\n=== extra probes (low) ===');
show('coolingFloorEnabled: 0 still floors?', applyDecay(
  newCuriosityRecord({ id: 'hi', now: LAST, gist: 'g', herWords: 'w', importance: 0.99 }),
  { now: '2026-03-15T08:30:00.000Z', coolingFloorEnabled: 0 },
).curiosityState);
try { show('ISO year 0050 toEpochMs', toEpochMs('0050-01-01')); }
catch (error) { show('ISO year 0050 toEpochMs', `REJECTED: ${error.code} ${error.detail ?? ''}`); }
db.close();
