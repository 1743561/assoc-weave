/**
 * Independent bug-hunt repros for the FM-01..FM-11 fixes (2026-12-31).
 *
 * These tests state the behaviour the fixes claim to provide. They currently
 * FAIL against the code in this workspace and are intentionally kept as
 * executable evidence for design/bug-hunt-fm-fixes.md (source was not edited).
 *
 * BH1 FM-03: a gate-denied project() still returns {ok:false} instead of
 *            throwing; fish's replay writes the cursor after await() without
 *            inspecting the result, so the event is lost.
 * BH2 FM-03: project() inserts a normal am_record directly (sensitivity none)
 *            instead of passing the sensitive-card gate; sensitive text is
 *            immediately recallable.
 * BH3 FM-03: forget() leaves the full event text in am_meta's event ledger.
 * BH4 FM-11: a control-plane forget leaves record_index_dirty non-empty and
 *            no catch-up is scheduled; getStatus().pending stays > 0, so any
 *            later indexed recall also takes the full canonical-scan union.
 * BH5 FM-03: project() ignores the persisted owner global pause (control
 *            plane sets it; write() checks it, project() still writes a record
 *            and an event ledger row).
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { openDb } from '../src/storage/sqlite.mjs';
import { Repository } from '../src/storage/repository.mjs';
import { createAssociativeMemoryProvider, PROVIDER_ID } from '../src/provider/associative-memory-provider.mjs';
import { createFakeAssociativeMemoryService } from '../src/contract/fake-associative-memory-service.mjs';
import { loadAssociativeMemoryContract } from '../src/contract/fish-contract-loader.mjs';
import { newCuriosityRecord } from '../src/core/lifecycle.mjs';
import { EVENT_LEDGER_META_PREFIX } from '../src/services/event-ledger.mjs';
import { classifySensitivity } from '../src/services/sensitive-card.mjs';

const loaded = await loadAssociativeMemoryContract();
const contractTest = loaded
  ? test
  : (name, fn) => test(name, { skip: 'real fish contract missing' }, fn);

const OWNER = 'bh-fm-owner';
const SESSION = 'bh-fm-desk';
const OWNER_DESK = 'owner:desk';
const SCOPE = { sessionId: SESSION, context: { channelId: OWNER_DESK } };
const T0 = '2028-03-01T09:00:00.000Z';

async function openWorld(t) {
  const db = openDb(':memory:');
  const repo = new Repository(db, { now: () => T0 });
  const seq = { n: 0 };
  const newId = (prefix) => `${prefix}_bhf_${++seq.n}`;
  const provider = createAssociativeMemoryProvider({
    repository: repo,
    now: () => T0,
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
  t.after(() => {
    try { provider.close(); } catch { /* best effort */ }
    try { unregister(); } catch { /* best effort */ }
    try { repo.close(); } catch { /* best effort */ }
  });
  return { db, repo, provider, service, handle };
}

contractTest('BH1 FM-03: a gate-denied project() must throw so fish replay cannot advance its cursor', async (t) => {
  const world = await openWorld(t);
  const event = {
    ...SCOPE,
    eventId: 'evt_bh_unbound_0001',
    kind: 'told',
    occurredAt: T0,
    text: '未绑定会话前 replay 应该重试的事件正文',
  };

  // No bindSession on purpose: after a reconnect/release fish can still see a
  // her-session event and call project() before this handle has a live binding.
  const before = world.repo.getMeta(EVENT_LEDGER_META_PREFIX + event.eventId);
  assert.ok(before === null || before === undefined);

  let cursorAfter = null;
  // Exact shape of fish 1.3.5 memory-provider.js replay(): await project(event)
  // is not inspected before cursor.after is advanced.
  const upstreamReplayStep = async () => {
    await world.handle.project(event);
    cursorAfter = event.eventId;
  };

  assert.throws(
    () => world.handle.project(event),
    (error) => error && (error.code === 'NOT_OWNER' || /not-bound|not bound|unauthor/i.test(error.message)),
    'gate denial must reject (retryable) instead of returning {ok:false}; otherwise fish writes memory-sync.json past the lost event',
  );
  // Guard the consequence: if the call above returned, this is the state fish
  // would persist. (These assertions are observational only.)
  await upstreamReplayStep().catch(() => {});
  if (cursorAfter === event.eventId) {
    assert.equal(
      world.repo.getMeta(EVENT_LEDGER_META_PREFIX + event.eventId),
      null,
      'cursor advanced past an event with no ledger row / no am_record',
    );
  }
});

contractTest('BH2 FM-03: project() must not put sensitive text into a normal recallable record', async (t) => {
  const world = await openWorld(t);
  const sensitive = '最近总是焦虑失眠，情绪很低落。';
  const classification = classifySensitivity({ herWords: sensitive });
  assert.equal(classification.sensitive, true, 'fixture text must be classified sensitive');

  assert.equal(world.handle.bindSession(SESSION, { channelId: OWNER_DESK }).ok, true);
  const out = world.handle.project({
    ...SCOPE,
    eventId: 'evt_bh_sensitive_0001',
    kind: 'told',
    occurredAt: T0,
    text: sensitive,
  });
  assert.equal(out.ok, true);

  const normal = world.repo.findRecords({})
    .filter((record) => record.gist === sensitive && record.sensitivity === 'none');
  await world.handle.internal.index.whenIdle();
  const recalled = await world.handle.recall({ ...SCOPE, query: '焦虑 失眠', topK: 5 });
  const hit = (recalled.hits ?? []).some((entry) => entry.record?.gist === sensitive);

  assert.equal(
    normal.length,
    0,
    'sensitive event was inserted directly as sensitivity=none/provisional instead of going through the sensitive-card write gate',
  );
  assert.equal(hit, false, 'sensitive event text is recallable without an owner accept decision');
});

contractTest('BH5 FM-03: project()/ingest() must honour the owner global pause', async (t) => {
  const world = await openWorld(t);
  assert.equal(world.handle.bindSession(SESSION, { channelId: OWNER_DESK }).ok, true);
  const paused = world.handle.internal.control.pauseGlobal({
    ...SCOPE,
    opKey: 'bh-fm-global-pause',
  });
  assert.equal(paused.ok, true, JSON.stringify(paused));

  const text = 'BH5 全局暂停期间不应写入的事件正文';
  let threw = false;
  try {
    world.handle.project({
      ...SCOPE,
      eventId: 'evt_bh_paused_0001',
      kind: 'told',
      occurredAt: T0,
      text,
    });
  } catch {
    threw = true;
  }
  const records = world.repo.findRecords({}).filter((record) => record.gist === text);
  const ledger = world.repo.getMeta(EVENT_LEDGER_META_PREFIX + 'evt_bh_paused_0001');
  assert.equal(records.length, 0, 'global pause must stop automatic writes (as write() already does)');
  assert.equal(threw, true, 'project must reject while the owner global pause is set');
  assert.ok(ledger === null || ledger === undefined, 'no event ledger row while globally paused');
});

contractTest('BH3 FM-03: forget() must scrub the event ledger raw text copy', async (t) => {
  const world = await openWorld(t);
  const sensitive = 'BH3 遗忘后不应留存的合成原文，含独特词：蓝鲸琥珀门。';
  assert.equal(world.handle.bindSession(SESSION, { channelId: OWNER_DESK }).ok, true);
  const out = world.handle.project({
    ...SCOPE,
    eventId: 'evt_bh_forget_0001',
    kind: 'told',
    occurredAt: T0,
    text: sensitive,
  });
  assert.equal(out.ok, true);
  const record = world.repo.findRecords({}).find((row) => row.gist === sensitive);
  assert.ok(record, 'projected record exists');

  const forgot = world.handle.internal.control.deleteRecord({
    ...SCOPE,
    recordId: record.id,
    opKey: 'bh-fm-forget-ledger',
  });
  assert.equal(forgot.ok, true, JSON.stringify(forgot));

  const leaked = Object.entries(world.repo.listMeta())
    .filter(([, value]) => typeof value === 'string' && value.includes(sensitive))
    .map(([key]) => key);
  assert.deepEqual(leaked, [], 'forget left raw event text in am_meta (event ledger)');
});

contractTest('BH4 FM-11: a control-plane forget must not leave the index dirty / pending > 0', async (t) => {
  const world = await openWorld(t);
  assert.equal(world.handle.bindSession(SESSION, { channelId: OWNER_DESK }).ok, true);

  const record = newCuriosityRecord({
    id: 'rec_bh_index_dirty_0001',
    now: T0,
    gist: 'BH4 索引脏队列检查 渡鸦 雪地',
    herWords: 'BH4 索引脏队列检查 渡鸦 雪地',
    domain: 'world',
  });
  delete record.evidenceIds;
  world.repo.insertRecord(record);

  const synced = world.handle.internal.maintenance.runIndex(SCOPE);
  assert.equal(synced.ok, true, JSON.stringify(synced));
  assert.equal(world.handle.internal.index.status(SCOPE).pending, 0, 'precondition: index is synced');

  const forgot = world.handle.internal.control.deleteRecord({
    ...SCOPE,
    recordId: record.id,
    opKey: 'bh-fm-index-forget',
  });
  assert.equal(forgot.ok, true, JSON.stringify(forgot));

  const status = world.handle.internal.index.status(SCOPE);
  assert.equal(
    status.pending,
    0,
    'record_index_dirty was not reconciled after control-plane forget; every indexed recall now unions a full am_record scan',
  );
});
