/**
 * Independent reviewer probe: afterInquirySuccess() runs on a replayed write
 * and adds the OLD inquiry id to the CURRENT (new) turn's context, so an
 * explore touch with that old id applies. It also prints the provider
 * runMaintenance({force:true}) result (not-due, contrary to its doc comment).
 */
import assert from 'node:assert/strict';
import { CAPABILITIES_SNAPSHOT } from '../src/contract/contract-shape.mjs';
import { newCuriosityRecord } from '../src/core/lifecycle.mjs';
import { createAssociativeMemoryProvider } from '../src/provider/associative-memory-provider.mjs';
import { openDb } from '../src/storage/sqlite.mjs';
import { Repository } from '../src/storage/repository.mjs';

const T0 = '2027-06-01T12:00:00.000Z';
const OWNER = 'owner:desk';
const SESSION = 'desk-review-replay';
const scope = { sessionId: SESSION, context: { channelId: OWNER } };
let seq = 0;
const newId = (p) => `${p}_reviewrep_${++seq}`;

const descriptor = {
  protocol: 'dsh.memory-integration', versionRange: 1, id: 'dsh-fish:review-replay', label: 'dsh-fish',
  version: '1.3.5', ownerId: 'review-replay-owner', requires: [...CAPABILITIES_SNAPSHOT],
  isEnabled: () => true, isPaused: () => false, setEnabled: () => Promise.resolve(),
  ownsSession: (id) => id === SESSION,
  sessions: () => [{ id: SESSION, channelId: OWNER, context: { channelId: OWNER } }],
  requestConnection: () => ({ ok: true, pending: true, requestId: 'r' }),
  transferStatus: () => null,
  sessionContext: () => ({ channelId: OWNER }),
  beforeMemoryStep: () => ({ channelId: OWNER }),
  contextForStep: (payload) => ({ channelId: OWNER, projection: payload?.projection ?? null }),
  sanitizeMemory: (t) => String(t ?? ''), acceptHuman: (m) => m?.role === 'user',
};

const db = openDb(':memory:');
const repo = new Repository(db, { now: () => T0 });
const provider = createAssociativeMemoryProvider({ repository: repo, now: () => T0, newId });
const handle = provider.registerConsumer(descriptor);
assert.equal(handle.bindSession(SESSION, { channelId: OWNER }).ok, true);

const rec = newCuriosityRecord({ id: 'rec_probe_x', now: T0, gist: '渡鸦能记住人脸', herWords: '渡鸦原话' });
delete rec.evidenceIds;
repo.insertRecord(rec);
repo.insertInterest({ id: 'interest_p1', herWords: '渡鸦问题', whyInteresting: '好奇', fromEventIds: [], state: 'open', seenAt: T0, reopenedFrom: null, createdAt: T0, updatedAt: T0 });
repo.insertQuestion({
  id: 'question_p1', interestId: 'interest_p1', text: '渡鸦能记多久？', herWords: '渡鸦问题',
  gap: { known: [], missing: '时长', guesses: [] }, expectedInfoGain: null, learnability: null, cost: null,
  whyNow: '此刻想问', origin: 'conversation', originRef: null, state: 'open', askCount: 0,
  lastShownTurnId: null, nextReviewAt: null, createdAt: T0, updatedAt: T0,
});

let out = await handle.internal.projectForStep({ ...scope, query: '渡鸦', mode: 'mixed', projection: { turnId: 'turn-A', sections: [], context: [] } });
assert.equal(out.ok, true);
const begun = handle.internal.begin_inquiry({ ...scope, opKey: 'review-replay-begin', questionId: 'question_p1', trigger: 'manual' });
console.log('begin', begun.ok, begun.replayed, begun.inquiryId, begun.trigger);

out = await handle.internal.projectForStep({ ...scope, query: '渡鸦', mode: 'mixed', projection: { turnId: 'turn-B', sections: [], context: [] } });
assert.equal(out.ok, true);
console.log('ctxB before replay', JSON.stringify(handle.internal.getTurnContext({ ...scope })));

const replay = handle.internal.begin_inquiry({ ...scope, opKey: 'review-replay-begin', questionId: 'question_p1', trigger: 'manual' });
console.log('replay', replay.ok, replay.replayed, replay.inquiryId === begun.inquiryId);
console.log('ctxB after replay', JSON.stringify(handle.internal.getTurnContext({ ...scope })));

const touch = handle.internal.curiosity_touch({ ...scope, recordId: 'rec_probe_x', via: 'explore', success: true, sourceRef: 'inquiry:old', inquiryId: begun.inquiryId, attemptId: 'review-replay-att-1' });
console.log('explore touch', JSON.stringify({ ok: touch.ok, applied: touch.applied, attestation: touch.attestation, code: touch.code }));
console.log('repo touchCount', repo.getRecord('rec_probe_x').touchCount);

const forceOut = provider.runMaintenance({ now: '2027-06-01T12:30:00.000Z', force: true });
console.log('provider.runMaintenance({force:true})', JSON.stringify({ ok: forceOut.ok, ran: forceOut.ran, reason: forceOut.reason, due: forceOut.due }));
const forceAll = handle.internal.maintenance.runAllMaintenance({ now: '2027-06-01T12:30:00.000Z' });
console.log('handle.internal.maintenance.runAllMaintenance', JSON.stringify({ ok: forceAll.ok, ran: forceAll.ran, reason: forceAll.reason }));

provider.close();
repo.close();
