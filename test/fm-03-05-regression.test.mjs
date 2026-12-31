/**
 * FM-03 / FM-05 regression tests.
 *
 * FM-03: fish calls `handle.project()` and then writes its memory-sync.json
 * cursor without inspecting a return value. A new event must be committed
 * (event-ID keyed, idempotent) before the call resolves; a write failure must
 * throw so the upstream cursor write never runs; a restart + replay of the
 * same event must not duplicate or rewrite, and the event must be recallable.
 *
 * FM-05: a sensitive-card draft whose 24h TTL elapsed must be scrubbed by the
 * provider's own startup sweep after a restart (and by the low-frequency
 * maintenance round) even when no settings page or card read is opened. TTL
 * boundary semantics stay unchanged.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { Repository } from '../src/storage/repository.mjs';
import { createAssociativeMemoryProvider, PROVIDER_ID } from '../src/provider/associative-memory-provider.mjs';
import { createFakeAssociativeMemoryService } from '../src/contract/fake-associative-memory-service.mjs';
import { loadAssociativeMemoryContract } from '../src/contract/fish-contract-loader.mjs';
import { createWriteService } from '../src/services/write-service.mjs';
import { EVENT_LEDGER_META_PREFIX } from '../src/services/event-ledger.mjs';
import {
  SENSITIVE_CARD_AUDIT,
  SENSITIVE_CARD_META_PREFIX,
} from '../src/services/sensitive-card.mjs';

const loaded = await loadAssociativeMemoryContract();
const contractTest = loaded
  ? test
  : (name, fn) => test(name, { skip: 'real fish contract missing' }, fn);

const OWNER = 'fm345-owner';
const SESSION = 'fm345-desk';
const OWNER_DESK = 'owner:desk';
const SCOPE = { sessionId: SESSION, context: { channelId: OWNER_DESK } };

const T0 = '2028-02-01T09:00:00.000Z';
const TTL_MS = 24 * 60 * 60 * 1000;
const TTL_EXPIRES = '2028-02-02T09:00:00.000Z';
const TTL_MINUS_ONE_MS = '2028-02-02T08:59:59.999Z';
const TTL_PLUS_ONE_HOUR = '2028-02-02T10:00:00.000Z';

const EVENT_TEXT = 'FM03 新事件：渡鸦在周三的雪地里认出了我。';
const EVENT_QUERY = '渡鸦 雪地 认出';
const SENSITIVE_TEXT = '最近总是焦虑失眠，情绪很低落。';
const SENSITIVE_GIST = '她最近焦虑失眠，情绪低落';

function ensureCleanup(t) {
  if (t.__fm345) return t.__fm345;
  const state = { worlds: [], dirs: [] };
  t.__fm345 = state;
  t.after(() => {
    // Runs once per test: close every provider/repository, then delete dirs.
    // (t.after hooks are FIFO, so the temp dirs must not be deleted earlier.)
    for (const world of state.worlds) closeWorld(world);
    for (const dir of state.dirs) {
      try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
    }
  });
  return state;
}

function makeTempDir(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'fm-03-05-'));
  ensureCleanup(t).dirs.push(dir);
  return dir;
}

function closeWorld(w) {
  try { w.provider.close(); } catch { /* best effort */ }
  try { w.unregister?.(); } catch { /* best effort */ }
  try { w.repo.close(); } catch { /* best effort */ }
}

/**
 * Open one provider "process" on a file database with the real fake fish
 * contract service (so the Session Gate can bind an owner:desk session).
 */
async function openWorld(t, dbPath, clock, seq) {
  const repo = new Repository(dbPath, { now: () => clock.now });
  const newId = (prefix) => `${prefix}_fm345_${++seq.n}`;
  const write = createWriteService({ store: repo, now: () => clock.now, newId });
  const provider = createAssociativeMemoryProvider({
    repository: repo,
    writeService: write,
    now: () => clock.now,
    newId,
  });
  const service = await createFakeAssociativeMemoryService({
    loaded,
    ownerId: OWNER,
    sessions: [{ id: SESSION, channelId: OWNER_DESK }],
  });
  const unregister = service.registerProvider(provider);
  const handle = service.connect(PROVIDER_ID);
  const descriptor = service.descriptorFor(PROVIDER_ID);
  const request = descriptor.requestConnection({ enabled: true });
  if (request.pending) {
    const confirmed = service.confirmConnectionByOwner(request.requestId);
    assert.equal(confirmed.ok, true, 'contract owner confirmation must succeed');
  }
  const bound = handle.bindSession(SESSION, { channelId: OWNER_DESK });
  assert.equal(bound.ok, true, JSON.stringify(bound));
  const world = { repo, provider, handle, service, descriptor, unregister, write };
  ensureCleanup(t).worlds.push(world);
  return world;
}

function ledgerMeta(repo, eventId) {
  const raw = repo.getMeta(EVENT_LEDGER_META_PREFIX + eventId);
  return raw === null || raw === undefined ? null : JSON.parse(raw);
}

function ledgerKeys(repo) {
  return Object.keys(repo.listMeta()).filter((key) => key.startsWith(EVENT_LEDGER_META_PREFIX));
}

function cardMeta(repo, cardId) {
  const raw = repo.getMeta(SENSITIVE_CARD_META_PREFIX + cardId);
  return raw === null || raw === undefined ? null : JSON.parse(raw);
}

function stageSensitiveCard(write, suffix) {
  const opened = write.openQuestion({
    opKey: `fm05-open-${suffix}`,
    channelId: OWNER_DESK,
    herWords: '渡鸦真的记得住人脸吗？我想知道能记多久。',
    whyInteresting: '想知道渡鸦记忆',
    gap: { known: ['会认人'], missing: '能记多久', guesses: [] },
    whyNow: 'FM-05 staging',
  });
  assert.equal(opened.ok, true, JSON.stringify(opened));
  const staged = write.appraiseAndCommit({
    opKey: `fm05-appraise-${suffix}`,
    questionId: opened.questionId,
    herWords: SENSITIVE_TEXT,
    curious: true,
    decision: 'commit',
    candidate: { kind: 'semantic', gist: SENSITIVE_GIST },
  });
  assert.equal(staged.ok, true, JSON.stringify(staged));
  assert.equal(staged.pending, true, 'sensitive words must become a pending card');
  assert.ok(typeof staged.cardId === 'string' && staged.cardId.length > 0);
  return staged.cardId;
}

// ---------------------------------------------------------------------------
// FM-03
// ---------------------------------------------------------------------------

contractTest('FM-03: new event commits before the cursor, a mid-write failure does not advance it, restart replays without rewrite and stays recallable', async (t) => {
  const dir = makeTempDir(t);
  const dbPath = path.join(dir, 'memory.sqlite');
  const clock = { now: T0 };
  const seq = { n: 0 };
  let world = await openWorld(t, dbPath, clock, seq);

  const eventId = 'evt_fm03_new_0001';
  const event = {
    ...SCOPE,
    eventId,
    kind: 'told',
    occurredAt: clock.now,
    text: EVENT_TEXT,
    title: 'FM03 合成事件',
    source: 'told',
    speakerId: null,
    refs: ['evt_fm03_ref'],
  };

  // A persistence failure inside the transaction must throw; the fake
  // upstream (same contract as fish's replay loop) writes its cursor ONLY
  // after `await handle.project(event)` resolves, so it stays put.
  const originalInsertRecord = world.repo.insertRecord;
  world.repo.insertRecord = function failOnce() {
    throw new Error('simulated disk-full mid-transaction');
  };
  let cursor = null;
  const upstreamProject = async (ev) => {
    await world.handle.project(ev);
    cursor = ev.eventId;
  };
  await assert.rejects(() => upstreamProject(event), /simulated disk-full/);
  world.repo.insertRecord = originalInsertRecord;
  assert.equal(cursor, null, 'upstream cursor must not advance when project throws');
  assert.equal(ledgerMeta(world.repo, eventId), null, 'failed transaction leaves no ledger row');
  assert.equal(world.repo.findRecords({}).length, 0, 'failed transaction leaves no record');

  // Restart after the failed attempt: the same event ID now succeeds once.
  closeWorld(world);
  world = await openWorld(t, dbPath, clock, seq);
  await upstreamProject(event);
  assert.equal(cursor, eventId, 'cursor advances only after the event committed');
  assert.equal(world.repo.findRecords({}).length, 1);
  const record = world.repo.findRecords({}).find((row) => row.gist === EVENT_TEXT);
  assert.ok(record, 'event text is persisted as a recallable record');
  const committed = ledgerMeta(world.repo, eventId);
  assert.equal(committed.recordId, record.id);
  assert.equal(committed.text, EVENT_TEXT);
  assert.deepEqual(ledgerKeys(world.repo), [EVENT_LEDGER_META_PREFIX + eventId]);
  assert.equal(
    world.repo.findAudits({ action: 'event_projected' }).length, 1,
    'the committed event writes exactly one audit row',
  );
  const auditCount = world.repo.findAudits({}).length;
  const updatedAt = record.updatedAt;
  await world.handle.internal.index.whenIdle();

  // "Crash after commit, before the cursor write" → restart and replay the
  // same event: the ledger hits and NOTHING is rewritten or duplicated.
  closeWorld(world);
  world = await openWorld(t, dbPath, clock, seq);
  const replay = world.handle.project(event);
  assert.equal(replay.ok, true, JSON.stringify(replay));
  assert.equal(replay.status, 'replayed');
  assert.equal(replay.replayed, true);
  assert.equal(replay.recordId, record.id);
  assert.equal(world.repo.findRecords({}).length, 1);
  assert.equal(world.repo.getRecord(record.id).gist, EVENT_TEXT, 'event text is not rewritten');
  assert.equal(world.repo.getRecord(record.id).herWords, EVENT_TEXT);
  assert.equal(world.repo.getRecord(record.id).updatedAt, updatedAt);
  assert.equal(world.repo.findAudits({}).length, auditCount, 'replay writes no new audit');

  // Same event ID with a different payload is a conflict, never an overwrite.
  assert.throws(
    () => world.handle.project({ ...event, text: '篡改后的正文' }),
    /already persisted|different payload/i,
  );
  assert.equal(world.repo.getRecord(record.id).gist, EVENT_TEXT);

  // Recallable from the provider's own database, after the restart.
  await world.handle.internal.index.whenIdle();
  const recalled = await world.handle.recall({
    ...SCOPE,
    query: EVENT_QUERY,
    topK: 5,
  });
  assert.equal(recalled.ok, true, JSON.stringify(recalled));
  assert.ok(
    recalled.hits.some((hit) => hit.record && hit.record.id === record.id),
    'recall must find the projected event record',
  );

  // The derived index is rebuildable from the provider's own canonical rows.
  const rebuilt = world.handle.internal.maintenance.rebuildIndex(SCOPE);
  assert.equal(rebuilt.ok, true, JSON.stringify(rebuilt));
  await world.handle.internal.index.whenIdle();
  const afterRebuild = await world.handle.recall({ ...SCOPE, query: EVENT_QUERY, topK: 5 });
  assert.equal(afterRebuild.ok, true);
  assert.ok(afterRebuild.hits.some((hit) => hit.record && hit.record.id === record.id));
});

contractTest('FM-03: ingest message IDs are idempotent events; skipped messages are explicit; replay never duplicates', async (t) => {
  const dir = makeTempDir(t);
  const dbPath = path.join(dir, 'memory.sqlite');
  const clock = { now: T0 };
  const seq = { n: 0 };
  const world = await openWorld(t, dbPath, clock, seq);
  const messageId = 'msg_fm03_0001';
  const ingestArgs = {
    ...SCOPE,
    batchId: messageId,
    messages: [{
      id: messageId,
      role: 'user',
      content: [{ type: 'text', text: 'FM03 ingest：主人原话里提到蓝色的灯塔。' }],
    }],
  };

  const first = world.handle.ingest(ingestArgs);
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(first.accepted, 1);
  assert.equal(first.stored, true);
  assert.equal(first.persistedCount, 1);
  assert.equal(first.status, 'persisted');
  assert.equal(world.repo.findRecords({}).length, 1);
  assert.equal(ledgerMeta(world.repo, messageId).method, 'ingest');

  const again = world.handle.ingest(ingestArgs);
  assert.equal(again.ok, true, JSON.stringify(again));
  assert.equal(again.replayedCount, 1);
  assert.equal(again.persistedCount, 0);
  assert.equal(again.status, 'replayed');
  assert.equal(world.repo.findRecords({}).length, 1, 'ingest replay must not duplicate the record');
  assert.equal(world.repo.findAudits({ action: 'event_ingested' }).length, 1);

  // Missing message ID / empty text are explicit deterministic skips (no throw,
  // no record, stored:false), not fake persistence.
  const skipped = world.handle.ingest({
    ...SCOPE,
    batchId: 'batch-skip',
    messages: [
      { role: 'user', content: [{ type: 'text', text: '没有 id 的消息' }] },
      { id: 'msg-empty', role: 'user', content: [{ type: 'text', text: '   ' }] },
    ],
  });
  assert.equal(skipped.ok, true, JSON.stringify(skipped));
  assert.equal(skipped.accepted, 2);
  assert.equal(skipped.stored, false);
  assert.equal(skipped.skippedCount, 2);
  assert.equal(skipped.events.every((entry) => entry.status === 'skipped'), true);
  assert.equal(world.repo.findRecords({}).length, 1);

  await world.handle.internal.index.whenIdle();
  const recalled = await world.handle.recall({ ...SCOPE, query: '灯塔 蓝色', topK: 5 });
  assert.equal(recalled.ok, true);
  assert.equal(recalled.hits.length >= 1, true);
});

contractTest('FM-03 hardening: gate denial + global pause throw (no write); a sensitive event becomes a pending card and only owner accept materializes its record; forget scrubs the ledger', async (t) => {
  const dir = makeTempDir(t);
  const dbPath = path.join(dir, 'memory.sqlite');
  const clock = { now: T0 };
  const seq = { n: 0 };
  const world = await openWorld(t, dbPath, clock, seq);

  const event = {
    ...SCOPE,
    eventId: 'evt_fm03_sensitive_0001',
    kind: 'told',
    occurredAt: T0,
    text: SENSITIVE_TEXT,
  };

  // BH1: a released binding is a gate denial. It must THROW (retryable), not
  // return ok:false, because fish's replay would still advance its cursor.
  world.handle.releaseSession(SESSION);
  assert.throws(
    () => world.handle.project(event),
    (error) => error?.code === 'NOT_OWNER' && error?.retry === true,
  );
  assert.equal(ledgerMeta(world.repo, event.eventId), null);
  assert.equal(world.repo.findRecords({}).length, 0);
  assert.equal(world.handle.bindSession(SESSION, { channelId: OWNER_DESK }).ok, true);

  // BH5: the persisted owner global pause blocks project/ingest before any
  // ledger/card/record write.
  const paused = world.handle.internal.control.pauseGlobal({
    ...SCOPE,
    opKey: 'fm03-hardening-pause-global',
  });
  assert.equal(paused.ok, true, JSON.stringify(paused));
  assert.throws(
    () => world.handle.project(event),
    (error) => error?.code === 'NOT_OWNER' && /global-paused/.test(error.message),
  );
  assert.equal(ledgerMeta(world.repo, event.eventId), null);
  assert.equal(world.repo.findRecords({}).length, 0);
  assert.equal(
    world.handle.internal.control.resumeGlobal({ ...SCOPE, opKey: 'fm03-hardening-resume-global' }).ok,
    true,
  );

  // BH2: sensitive event text does NOT become a recallable record. It is
  // held in the normal sensitive-card pending queue (owner-only, 24h TTL)
  // and the ledger row keeps no second raw-text copy.
  const staged = world.handle.project(event);
  assert.equal(staged.ok, true, JSON.stringify(staged));
  assert.equal(staged.status, 'pending_sensitive');
  assert.equal(staged.pending, true);
  assert.equal(staged.recordId, null);
  assert.ok(typeof staged.cardId === 'string' && staged.cardId.length > 0);
  assert.equal(world.repo.findRecords({}).length, 0, 'no immediate MemoryRecord for sensitive text');
  const sensitiveLedger = ledgerMeta(world.repo, event.eventId);
  assert.equal(sensitiveLedger.text, null, 'ledger must not keep a second raw-text copy');
  assert.equal(typeof sensitiveLedger.textHash, 'string');
  assert.equal(sensitiveLedger.status, 'pending_sensitive');
  const hidden = await world.handle.recall({ ...SCOPE, query: '焦虑 失眠', topK: 5 });
  assert.equal(hidden.hits.some((hit) => hit.record?.gist === SENSITIVE_TEXT), false);

  // Owner accept materializes the record through writeService.commitStagedWrite
  // (sensitivity preserved), then normal recall finds it.
  const accepted = world.write.sensitiveCards.resolve({
    cardId: staged.cardId,
    action: 'accept',
    channelId: OWNER_DESK,
    by: 'owner',
  });
  assert.equal(accepted.ok, true, JSON.stringify(accepted));
  assert.equal(accepted.status, 'accepted');
  assert.ok(typeof accepted.recordId === 'string' && accepted.recordId.length > 0);
  const record = world.repo.getRecord(accepted.recordId);
  assert.equal(record.gist, SENSITIVE_TEXT);
  assert.notEqual(record.sensitivity, 'none', 'accepted event keeps its sensitivity');
  const acceptedLedger = ledgerMeta(world.repo, event.eventId);
  assert.equal(acceptedLedger.recordId, accepted.recordId);
  assert.equal(acceptedLedger.text, null);
  const synced = world.handle.internal.maintenance.runIndex(SCOPE);
  assert.equal(synced.ok, true, JSON.stringify(synced));
  const recalled = await world.handle.recall({ ...SCOPE, query: '焦虑 失眠', topK: 5 });
  assert.ok(recalled.hits.some((hit) => hit.record?.id === accepted.recordId));

  // BH3: forget scrubs the event ledger copy in the same operation; the
  // residual scan must report a complete-scan zero (not 1).
  const forgot = world.handle.internal.control.deleteRecord({
    ...SCOPE,
    recordId: accepted.recordId,
    opKey: 'fm03-hardening-forget',
  });
  assert.equal(forgot.ok, true, JSON.stringify(forgot));
  assert.equal(forgot.deletion_residual, 0, JSON.stringify(forgot));
  const leaked = Object.entries(world.repo.listMeta())
    .filter(([, value]) => typeof value === 'string' && value.includes(SENSITIVE_TEXT))
    .map(([key]) => key);
  assert.deepEqual(leaked, []);
  const scrubbed = ledgerMeta(world.repo, event.eventId);
  assert.equal(scrubbed.text, null);
  assert.equal(scrubbed.title, null);
  assert.equal(typeof scrubbed.textHash, 'string');
});

// ---------------------------------------------------------------------------
// FM-05
// ---------------------------------------------------------------------------

contractTest('FM-05: restart sweeps an expired sensitive-card draft with no settings/card read; TTL boundary is unchanged', async (t) => {
  const dir = makeTempDir(t);
  const dbPath = path.join(dir, 'memory.sqlite');
  const clock = { now: T0 };
  const seq = { n: 0 };
  let world = await openWorld(t, dbPath, clock, seq);
  const cardId = stageSensitiveCard(world.write, 'restart');
  const pending = cardMeta(world.repo, cardId);
  assert.equal(pending.status, 'pending');
  assert.equal(pending.expiresAt, TTL_EXPIRES, 'default TTL remains 24h from staging');
  assert.ok(pending.writeRequest, 'the pending draft is in am_meta');
  assert.ok(JSON.stringify(world.repo.listMeta()).includes(SENSITIVE_TEXT));
  closeWorld(world);

  // 1ms before the TTL boundary: reopening the provider must NOT expire it.
  clock.now = TTL_MINUS_ONE_MS;
  world = await openWorld(t, dbPath, clock, seq);
  const stillPending = cardMeta(world.repo, cardId);
  assert.equal(stillPending.status, 'pending', 'TTL boundary uses expiresAt <= now');
  assert.ok(stillPending.writeRequest);
  assert.equal(world.repo.findAudits({ action: SENSITIVE_CARD_AUDIT.EXPIRED }).length, 0);
  closeWorld(world);

  // At the boundary, the provider-construction startup sweep transitions the
  // card and scrubs the full writeRequest/preview without any settings page
  // or control.listSensitiveCards/getCard read.
  clock.now = TTL_EXPIRES;
  world = await openWorld(t, dbPath, clock, seq);
  const expired = cardMeta(world.repo, cardId);
  assert.equal(expired.status, 'expired');
  assert.equal(expired.writeRequest, null);
  assert.equal(expired.preview, null);
  assert.equal(expired.reason, null);
  assert.deepEqual(expired.categories, []);
  assert.equal(
    world.repo.findAudits({ action: SENSITIVE_CARD_AUDIT.EXPIRED }).length, 1,
    'the expiry is audited (observable maintenance)',
  );
  const startupSweep = world.provider.__debug().startupSensitiveCardSweep;
  assert.equal(startupSweep.ok, true, JSON.stringify(startupSweep));
  assert.ok(startupSweep.expired.includes(cardId));
  assert.equal(JSON.stringify(world.repo.listMeta()).includes(SENSITIVE_TEXT), false,
    'the scrubbed draft text must not remain in am_meta');
});

contractTest('FM-05: the gated low-frequency maintenance round also sweeps expired drafts and reports it', async (t) => {
  const dir = makeTempDir(t);
  const dbPath = path.join(dir, 'memory.sqlite');
  const clock = { now: T0 };
  const seq = { n: 0 };
  const world = await openWorld(t, dbPath, clock, seq);
  const cardId = stageSensitiveCard(world.write, 'round');
  assert.equal(cardMeta(world.repo, cardId).status, 'pending');

  clock.now = TTL_PLUS_ONE_HOUR;
  // A normal owner:desk recall is the existing lazy maintenance opportunity;
  // no settings view or explicit card read is involved.
  const recalled = await world.handle.recall({ ...SCOPE, query: '渡鸦', topK: 5 });
  assert.equal(recalled.ok, true, JSON.stringify(recalled));
  const auto = world.handle.__debug().maintenance.lastAuto;
  assert.equal(auto.ok, true, JSON.stringify(auto));
  assert.equal(auto.ran, true);
  assert.equal(auto.sensitiveCards.ok, true, JSON.stringify(auto.sensitiveCards));
  assert.ok(auto.sensitiveCards.expired.includes(cardId));
  const card = cardMeta(world.repo, cardId);
  assert.equal(card.status, 'expired');
  assert.equal(card.writeRequest, null);

  // The provider-level entry exposes the same sweep result for observation.
  const observed = world.provider.runSensitiveCardMaintenance(SCOPE);
  assert.equal(observed.ok, true, JSON.stringify(observed));
  assert.deepEqual(observed.expired, []);
  assert.equal(observed.scanned, 1);
  assert.equal(world.repo.findAudits({ action: SENSITIVE_CARD_AUDIT.EXPIRED }).length, 1);
});

contractTest('FM-05 explicit sweep entry: host-callable without a bound session; no timer is registered', async (t) => {
  const dir = makeTempDir(t);
  const dbPath = path.join(dir, 'memory.sqlite');
  const clock = { now: T0 };
  const seq = { n: 0 };
  const world = await openWorld(t, dbPath, clock, seq);
  const cardId = stageSensitiveCard(world.write, 'idle');
  world.handle.releaseSession(SESSION); // no live binding: the gated round would be NOT_OWNER
  clock.now = TTL_EXPIRES;

  const swept = world.provider.sweepExpiredSensitiveCards();
  assert.equal(swept.ok, true, JSON.stringify(swept));
  assert.ok(swept.expired.includes(cardId));
  assert.equal(cardMeta(world.repo, cardId).status, 'expired');
  assert.equal(cardMeta(world.repo, cardId).writeRequest, null);
  assert.equal(world.provider.__debug().lastSensitiveCardSweep.ok, true);
  assert.ok(world.provider.__debug().lastSensitiveCardSweep.expired.includes(cardId));
});

contractTest('FM-05 transfer freeze: a non-terminal transfer journal skips the startup sweep (hash-safe), and a terminal journal allows the sweep', async (t) => {
  const dir = makeTempDir(t);
  const dbPath = path.join(dir, 'memory.sqlite');
  const clock = { now: T0 };
  const seq = { n: 0 };
  let world = await openWorld(t, dbPath, clock, seq);
  const cardId = stageSensitiveCard(world.write, 'freeze');
  const cardKey = SENSITIVE_CARD_META_PREFIX + cardId;
  const cardBefore = world.repo.getMeta(cardKey);
  const frozenJournal = JSON.stringify({
    transactionId: 'tx_fm05_frozen',
    phase: 'staged',
    role: 'source',
  });
  world.repo.setMeta('transfer.current', frozenJournal);
  world.repo.setMeta('transfer.current.owner-fm345', frozenJournal);
  closeWorld(world);
  clock.now = TTL_EXPIRES;

  const repo2 = new Repository(dbPath, { now: () => clock.now });
  const provider2 = createAssociativeMemoryProvider({ repository: repo2, now: () => clock.now });
  ensureCleanup(t).worlds.push({ repo: repo2, provider: provider2 });
  const skipped = provider2.__debug().startupSensitiveCardSweep;
  assert.equal(skipped.ok, true, JSON.stringify(skipped));
  assert.equal(skipped.skipped, true);
  assert.equal(skipped.reason, 'transfer-frozen');
  assert.equal(repo2.getMeta(cardKey), cardBefore, 'frozen startup must not mutate card metadata');
  assert.equal(cardMeta(repo2, cardId).status, 'pending');
  assert.ok(cardMeta(repo2, cardId).writeRequest);

  // Once the migration journal is terminal the same provider entry may sweep.
  const doneJournal = JSON.stringify({
    transactionId: 'tx_fm05_frozen',
    phase: 'complete',
    role: 'source',
  });
  repo2.setMeta('transfer.current', doneJournal);
  repo2.setMeta('transfer.current.owner-fm345', doneJournal);
  const swept = provider2.sweepExpiredSensitiveCards();
  assert.equal(swept.ok, true, JSON.stringify(swept));
  assert.equal(swept.skipped, undefined);
  assert.ok(swept.expired.includes(cardId));
  assert.equal(cardMeta(repo2, cardId).status, 'expired');
});
