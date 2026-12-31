import test from 'node:test';
import assert from 'node:assert/strict';

import { createFakeAssociativeMemoryService } from '../src/contract/fake-associative-memory-service.mjs';
import { loadAssociativeMemoryContract } from '../src/contract/fish-contract-loader.mjs';
import {
  createAssociativeMemoryProvider,
  PROVIDER_ID,
} from '../src/provider/associative-memory-provider.mjs';
import { openDb } from '../src/storage/sqlite.mjs';
import { Repository } from '../src/storage/repository.mjs';

const loaded = await loadAssociativeMemoryContract();
const allowMissingContract = process.env.M0_ALLOW_MISSING_CONTRACT === '1';
const contractTest = (name, fn) => {
  if (loaded) return test(name, fn);
  if (allowMissingContract) return test(name, { skip: 'real fish contract missing (M0_ALLOW_MISSING_CONTRACT=1)' }, fn);
  return test(name, () => {
    assert.fail('M0 contract gate: real fish memory contract module is missing');
  });
};

const NOW = '2026-12-27T04:00:00.000Z';
const OWNER_DESK = 'owner:desk';
const SESSIONS = [
  { id: 'desk-1', channelId: OWNER_DESK },
  { id: 'group-1', channelId: 'group:g1' },
  { id: 'private-1', channelId: 'private:p1' },
  { id: 'session-1', channelId: 'session:s1' },
];
const SAMPLE_PROJECTION = {
  projectionVersion: 1,
  sessionId: 'desk-1',
  turnId: 'turn-1',
  generatedAt: NOW,
  sections: [],
  context: [],
};

async function createWiredHarness(t) {
  const db = openDb(':memory:');
  const repo = new Repository(db, { now: () => NOW });
  t.after(() => repo.close());
  let seq = 0;
  const provider = createAssociativeMemoryProvider({
    repository: repo,
    now: () => NOW,
    newId: (prefix) => `${prefix}_w${++seq}`,
    // No recallPort: the M1-05 recall-service.mjs is discovered lazily.
  });
  const service = await createFakeAssociativeMemoryService({ loaded, ownerId: 'wiring-owner', sessions: SESSIONS });
  const unregister = service.registerProvider(provider);
  t.after(() => unregister());
  const handle = service.connect(PROVIDER_ID);
  const descriptor = service.descriptorFor(PROVIDER_ID);
  const request = descriptor.requestConnection({ enabled: true });
  assert.equal(service.confirmConnectionByOwner(request.requestId).ok, true);
  assert.equal(descriptor.isEnabled(), true);
  assert.equal(handle.bindSession('desk-1', { channelId: OWNER_DESK, projection: SAMPLE_PROJECTION }).ok, true);
  return { db, repo, provider, service, handle, descriptor };
}

function seedRecord(handle) {
  const scope = { sessionId: 'desk-1', context: { channelId: OWNER_DESK } };
  const opened = handle.write({
    ...scope,
    action: 'open_question',
    request: {
      opKey: 'wire-open-1',
      herWords: '渡鸦真的记得住人脸吗？',
      whyInteresting: '我想知道渡鸦能记多久',
      gap: { known: ['渡鸦会认人'], missing: '能记多久' },
      whyNow: '这一轮她自己问起',
    },
  });
  assert.equal(opened.ok, true);
  const appraised = handle.write({
    ...scope,
    action: 'appraise_and_commit',
    request: {
      opKey: 'wire-app-1',
      questionId: opened.questionId,
      herWords: '原来能记好几年，不过实验只有 12 只鸟',
      curious: true,
      decision: 'commit',
      candidate: { kind: 'semantic', gist: '渡鸦能记住人脸，实验记录持续数年' },
    },
  });
  assert.equal(appraised.ok, true);
  return appraised.recordId;
}

contractTest('provider wiring: lazy-discovers the M1-05 recall-service and returns hits / files / read', async (t) => {
  const { repo, handle } = await createWiredHarness(t);
  const recordId = seedRecord(handle);
  const scope = { sessionId: 'desk-1', context: { channelId: OWNER_DESK } };

  const pending = handle.recall({ ...scope, query: '渡鸦', topK: 5 });
  assert.equal(typeof pending.then, 'function', 'the first call loads the recall service asynchronously');
  const result = await pending;
  assert.equal(result.ok, true);
  assert.deepEqual(result.errors, []);
  assert.ok(result.hits.length >= 1);
  assert.ok(result.hits.some((hit) => hit.record.id === recordId));
  const hit = result.hits.find((entry) => entry.record.id === recordId);
  assert.equal(typeof hit.matchedWhy, 'string');
  assert.ok(result.files.some((file) => file.id === recordId));
  const file = result.files.find((entry) => entry.id === recordId);
  assert.equal(file.provider, 'associative-memory-provider');
  assert.equal(typeof file.content, 'string');
  assert.ok(file.content.length > 0);
  assert.equal(result.mode, 'mixed');
  assert.equal(result.topK, 5);
  assert.ok(Array.isArray(result.gaps));

  const read = handle.read({ ...scope, id: recordId });
  assert.equal(read.ref.id, recordId);
  assert.equal(typeof read.body, 'string');
  assert.ok(read.body.length > 0);
  assert.equal(handle.read({ ...scope, id: 'not-a-record' }), null);

  // After the lazy load resolved the same port answers synchronously.
  const again = handle.recall({ ...scope, query: '渡鸦', topK: 8 });
  assert.equal(again.ok, true);
  assert.equal(again.topK, 8);

  // 50 real recall calls stay read-only (no touch, no record mutation).
  const before = repo.getRecord(recordId);
  const auditCount = repo.findAudits({}).length;
  for (let i = 0; i < 50; i += 1) {
    const res = await handle.recall({ ...scope, query: '渡鸦', topK: 5 });
    assert.equal(res.ok, true);
  }
  assert.deepEqual(repo.getRecord(recordId), before);
  assert.equal(repo.findTouches({}).length, 0);
  assert.equal(repo.findAudits({}).length, auditCount);
});

contractTest('provider wiring: the recall service is still behind the Session Gate (release => empty, no error throw)', async (t) => {
  const { handle } = await createWiredHarness(t);
  seedRecord(handle);
  const scope = { sessionId: 'desk-1', context: { channelId: OWNER_DESK } };
  await handle.recall({ ...scope, query: '渡鸦', topK: 5 });

  handle.releaseSession('desk-1');
  const denied = await handle.recall({ ...scope, query: '渡鸦', topK: 5 });
  assert.equal(denied.ok, false);
  assert.deepEqual(denied.hits, []);
  assert.deepEqual(denied.files, []);
  assert.deepEqual(denied.errors, ['NOT_OWNER']);
  assert.equal(handle.read({ ...scope, id: 'x' }), null);
});
