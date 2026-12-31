/**
 * M2-03 review fix — provider → handle wiring for owner-gated cleanup /
 * export / backup / rotation, and forget invalidating association turn-state.
 *
 * All databases are private :memory: Repositories; backup directories are
 * fresh mkdtemp dirs under os.tmpdir() and are removed in t.after.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { CAPABILITIES_SNAPSHOT } from '../src/contract/contract-shape.mjs';
import { createAssociativeMemoryProvider } from '../src/provider/associative-memory-provider.mjs';
import { openDb } from '../src/storage/sqlite.mjs';
import { Repository } from '../src/storage/repository.mjs';

const NOW = '2026-12-27T04:00:00.000Z';
const OWNER_DESK = 'owner:desk';
const SESSION = 'desk-cleanup-wiring';
const GIST = '渡鸦能记住人脸，实验记录持续数年 【wiring-乌鸦甲】';
const WORDS = '原来能记好几年，不过实验只有 12 只鸟 【wiring-原话乙】';
const BEE_GIST = '蜜蜂能认路，还会跳八字舞 【wiring-蜜蜂丙】';
const BEE_WORDS = '蜜蜂怎么找到回家的路 【wiring-蜜蜂原话丁】';

function scope(extra = {}) {
  return { sessionId: SESSION, context: { channelId: OWNER_DESK }, ...extra };
}

function makeDescriptor() {
  return {
    protocol: 'dsh.memory-integration',
    versionRange: 1,
    id: 'dsh-fish:cleanup-wiring',
    label: 'cleanup wiring test',
    version: '1.3.5',
    ownerId: 'cleanup-wiring-owner',
    requires: [...CAPABILITIES_SNAPSHOT],
    isEnabled: () => true,
    isPaused: () => false,
    setEnabled: () => Promise.resolve(),
    ownsSession: (id) => id === SESSION,
    sessions: () => [{ id: SESSION, context: { channelId: OWNER_DESK } }],
    requestConnection: () => ({ ok: true }),
    transferStatus: () => null,
    sessionContext: () => ({ channelId: OWNER_DESK }),
    beforeMemoryStep: () => ({ channelId: OWNER_DESK }),
    contextForStep: (payload) => ({ channelId: OWNER_DESK, projection: payload?.projection ?? null }),
    sanitizeMemory: (text) => String(text ?? ''),
    acceptHuman: (message) => message?.role === 'user',
  };
}

function insertRecord(repo, id, overrides = {}) {
  return repo.insertRecord({
    id,
    kind: 'semantic',
    entry: 'curiosity',
    domain: 'world',
    gist: `普通记录 ${id}`,
    herWords: `普通原话 ${id}`,
    confidence: 0.5,
    importance: 0.5,
    storageStrength: 0.5,
    retrievalStrength: 1.0,
    state: 'active',
    validFrom: '2026-12-01T00:00:00.000Z',
    scope: OWNER_DESK,
    curiosityState: 'fresh',
    lastTouchedAt: NOW,
    touchCount: 0,
    touchKinds: [],
    policyVersion: 'v1.1',
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  });
}

function addEdge(repo, id, fromRecordId, toRecordId, why = '当时把两条联系在一起') {
  return repo.insertAssociationEdge({
    id,
    fromRecordId,
    toRecordId,
    relation: 'thematic',
    why,
    strength: 0.6,
    coActivationCount: 0,
    lastActivatedAt: null,
    createdAt: NOW,
    updatedAt: NOW,
  });
}

let seq = 0;
function makeWorld(t, options = {}) {
  const db = openDb(':memory:');
  const repo = new Repository(db, { now: () => NOW });
  const provider = createAssociativeMemoryProvider({
    repository: repo,
    now: () => NOW,
    newId: (prefix) => `${prefix}_cw${++seq}`,
    ...options,
  });
  t.after(() => {
    try {
      provider.close();
    } catch {
      // best effort
    }
    repo.close();
  });
  const handle = provider.registerConsumer(makeDescriptor());
  const bound = handle.bindSession(SESSION, { channelId: OWNER_DESK });
  assert.equal(bound.ok, true, JSON.stringify(bound));
  return { db, repo, provider, handle };
}

// ---------------------------------------------------------------------------
// 1. handle.internal.cleanup — owner gate, export, backup, rotation, path bound
// ---------------------------------------------------------------------------

test('M2-03 wiring: handle.internal.cleanup export/backup/rotate are Session-Gate owner-only, path-bounded, and work end to end', (t) => {
  const backupDir = mkdtempSync(path.join(os.tmpdir(), 'associative-memory-cleanup-backups-'));
  const escapeDir = mkdtempSync(path.join(os.tmpdir(), 'associative-memory-cleanup-escape-'));
  t.after(() => {
    rmSync(backupDir, { recursive: true, force: true });
    rmSync(escapeDir, { recursive: true, force: true });
  });
  const h = makeWorld(t, { backupDirectory: backupDir });
  insertRecord(h.repo, 'rec_wiring_export', {
    gist: '渡鸦联络 raven@example.com 电话 13800138000 【wiring-导出】',
    herWords: '原话里 token sk-abcdefghijklmnop 【wiring-导出原话】',
  });

  const cleanup = h.handle.internal.cleanup;
  assert.equal(typeof cleanup.exportData, 'function');
  assert.equal(typeof cleanup.createBackup, 'function');
  assert.equal(typeof cleanup.rotateBackups, 'function');
  assert.equal(typeof cleanup.deletionResidual, 'function');

  // Session Gate: wrong channel, wrong session, missing session → NOT_OWNER.
  const deniedScopes = [
    { sessionId: SESSION, context: { channelId: 'group:g1' } },
    { sessionId: 'someone-else', context: { channelId: OWNER_DESK } },
    {},
  ];
  for (const deniedScope of deniedScopes) {
    for (const method of ['exportData', 'createBackup', 'rotateBackups', 'listBackups', 'deletionResidual']) {
      const out = cleanup[method]({ ...deniedScope, recordId: 'rec_wiring_export' });
      assert.equal(out.ok, false, `${method} must be gated`);
      assert.equal(out.code, 'NOT_OWNER', `${method} must be gated`);
    }
  }
  assert.deepEqual(cleanup.exportData({ ...deniedScopes[0] }).records, []);

  // Export: owner gets redacted records through the handle.
  const exported = cleanup.exportData(scope());
  assert.equal(exported.ok, true, JSON.stringify(exported));
  const exportedRecord = exported.records.find((record) => record.id === 'rec_wiring_export');
  assert.ok(exportedRecord);
  assert.equal(JSON.stringify(exported).includes('raven@example.com'), false);
  assert.equal(JSON.stringify(exported).includes('13800138000'), false);
  assert.equal(JSON.stringify(exported).includes('sk-abcdefghijklmnop'), false);
  assert.equal(JSON.stringify(exported).includes('[redacted:email]'), true);

  // A forged top-level channelId cannot weaken the DNM/scope channel: the
  // handle normalizes it from the gate-validated context (owner:desk).
  const spoofed = cleanup.exportData(scope({ channelId: 'channel:group:g1' }));
  assert.equal(spoofed.ok, true);
  assert.equal(spoofed.records.some((record) => record.id === 'rec_wiring_export'), true);

  // Backup: first one is a real SQLite copy inside the provider-configured dir.
  const first = cleanup.createBackup(scope());
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(existsSync(first.file), true);
  assert.equal(path.dirname(first.file), backupDir);
  assert.match(first.sha256, /^[0-9a-f]{64}$/);
  const second = cleanup.createBackup(scope());
  assert.equal(second.ok, true);
  assert.equal(existsSync(second.file), true);

  const listed = cleanup.listBackups(scope());
  assert.equal(listed.ok, true);
  assert.equal(listed.backups.length, 2);
  assert.equal(listed.backups.some((backup) => backup.name === path.basename(first.file)), true);

  // Path boundary: request-supplied directory/prefix are discarded. A rotate
  // aimed at another dir (with its own files) only touches the configured root.
  const sentinel = path.join(escapeDir, 'sentinel.txt');
  writeFileSync(sentinel, 'do not touch', 'utf8');
  const escaped = cleanup.rotateBackups(scope({
    directory: escapeDir,
    prefix: '',
    keep: 5,
  }));
  assert.equal(escaped.ok, true);
  assert.equal(escaped.directory, backupDir);
  assert.equal(existsSync(sentinel), true);
  assert.equal(readdirSync(escapeDir).length, 1, 'escape dir must be untouched');
  assert.equal(cleanup.listBackups(scope()).backups.length, 2, 'directory override was ignored');

  const rotated = cleanup.rotateBackups(scope({ keep: 1, maxAgeDays: 30 }));
  assert.equal(rotated.ok, true);
  assert.equal(rotated.directory, backupDir);
  assert.equal(cleanup.listBackups(scope()).backups.length, 1);

  const boundaryBackup = cleanup.createBackup(scope({ directory: escapeDir, prefix: 'evil-' }));
  assert.equal(boundaryBackup.ok, true);
  assert.equal(path.dirname(boundaryBackup.file), backupDir);
  assert.equal(readdirSync(escapeDir).length, 1, 'createBackup cannot write outside the root');

  // Global pause is a control-plane-safe state: governance actions stay usable
  // (same as handle.internal.control list/pause/delete), while recall fails.
  const paused = h.handle.internal.control.pauseGlobal(scope({ opKey: 'wiring-global-pause' }));
  assert.equal(paused.ok, true, JSON.stringify(paused));
  const duringPause = cleanup.exportData(scope());
  assert.equal(duringPause.ok, true, 'owner governance export stays usable during global pause');
  assert.equal(cleanup.listBackups(scope()).ok, true);
  const resumed = h.handle.internal.control.resumeGlobal(scope({ opKey: 'wiring-global-resume' }));
  assert.equal(resumed.ok, true, JSON.stringify(resumed));

  // A second session cannot use this handle's cleanup service.
  const crossSession = cleanup.exportData({ sessionId: 'not-bound', context: { channelId: OWNER_DESK } });
  assert.equal(crossSession.ok, false);
  assert.equal(crossSession.code, 'NOT_OWNER');
});

// ---------------------------------------------------------------------------
// 2. forget clears association turn-state (canonical guard) + residual probe
// ---------------------------------------------------------------------------

test('M2-03 wiring: forget hides the same-turn association candidate/note through the canonical guard; record_understanding/markCandidate are blocked and the residual probe accounts for it', async (t) => {
  const h = makeWorld(t);
  insertRecord(h.repo, 'rec_wire_raven', { gist: GIST, herWords: WORDS });
  insertRecord(h.repo, 'rec_wire_bee', { gist: BEE_GIST, herWords: BEE_WORDS });
  addEdge(h.repo, 'edge_wire_1', 'rec_wire_raven', 'rec_wire_bee', `她当时记得：${BEE_GIST}`);
  const indexed = h.handle.internal.maintenance.runIndex(scope());
  assert.equal(indexed.ok, true, JSON.stringify(indexed));
  assert.equal(h.handle.internal.index.search(scope({ cue: '蜜蜂' })).hits
    .some((hit) => hit.recordId === 'rec_wire_bee'), true);

  const assoc = h.handle.internal.associate(scope({ opKey: 'wire-assoc-1', cue: '渡鸦 人脸' }));
  assert.equal(assoc.ok, true, JSON.stringify(assoc));
  assert.ok(assoc.candidates.length >= 1, 'associate should draft a candidate from the edge');
  const candidate = assoc.candidates[0];
  assert.equal(candidate.targetMemoryId, 'rec_wire_bee');
  assert.ok(candidate.why.includes(BEE_GIST), 'fixture: candidate why carries the target body');

  const understood = h.handle.internal.recordUnderstanding(scope({
    opKey: 'wire-ru-1',
    candidateId: candidate.id,
    herWords: '这条让我想到蜜蜂。',
    uncertainty: '只是联想。',
    sourceIds: ['rec_wire_raven'],
    claims: [],
  }));
  assert.equal(understood.ok, true, JSON.stringify(understood));
  assert.equal(h.handle.internal.associationState(scope()).notes.length, 1);

  const victim = h.repo.getRecord('rec_wire_bee');
  const bodyTexts = [victim.gist, victim.herWords];
  const before = h.handle.internal.cleanup.deletionResidual(scope({
    recordId: 'rec_wire_bee',
    bodyTexts,
  }));
  assert.equal(before.ok, true, JSON.stringify(before));
  assert.equal(before.checks.visibility, 1,
    'pre-forget: the association turn-state still exposes the target record');
  assert.ok(before.residual > 0);

  const deleted = h.handle.internal.control.deleteRecord(scope({
    opKey: 'wire-forget-bee',
    recordId: 'rec_wire_bee',
  }));
  assert.equal(deleted.ok, true, JSON.stringify(deleted));
  assert.equal(deleted.state, 'forgotten');
  assert.equal(deleted.deletion_residual, 0);

  // Same-turn in-memory association state must no longer expose the candidate
  // or the note that was tied to the forgotten endpoint.
  const stateAfter = h.handle.internal.associationState(scope());
  assert.deepEqual(stateAfter.candidateIds, []);
  assert.deepEqual(stateAfter.candidates, []);
  assert.deepEqual(stateAfter.notes, []);
  assert.deepEqual(stateAfter.usedAssociationIds, []);

  const ruAfter = h.handle.internal.recordUnderstanding(scope({
    opKey: 'wire-ru-after',
    candidateId: candidate.id,
    herWords: '还想接着说。',
    uncertainty: '只是联想。',
    sourceIds: ['rec_wire_raven'],
    claims: [],
  }));
  assert.equal(ruAfter.ok, false, 'a forgotten candidate must not record understanding');
  const markedAfter = h.handle.internal.association.markCandidate(scope({
    candidateId: candidate.id,
    status: 'followed',
  }));
  assert.equal(markedAfter.ok, false, 'a forgotten candidate cannot be marked');

  // The handle's cleanup service automatically includes the association
  // visibility probe: with the guard in place it must now report 0.
  const after = h.handle.internal.cleanup.deletionResidual(scope({
    recordId: 'rec_wire_bee',
    bodyTexts,
  }));
  assert.equal(after.ok, true, JSON.stringify(after));
  assert.equal(after.checks.visibility, 0);
  assert.equal(after.residual, 0);
  assert.equal(after.deletion_residual, 0);
  assert.equal(after.tombstoned, true);
  assert.equal(after.state, 'forgotten');

  // The forgotten record also disappears from recall, read, export and search.
  const recalled = await h.handle.recall(scope({ query: '蜜蜂', topK: 10 }));
  assert.equal(JSON.stringify(recalled).includes(BEE_GIST), false);
  assert.equal(JSON.stringify(recalled).includes(BEE_WORDS), false);
  assert.equal(h.handle.read(scope({ id: 'rec_wire_bee' })), null);
  assert.equal(h.handle.internal.index.search(scope({ cue: '蜜蜂' })).hits
    .some((hit) => hit.recordId === 'rec_wire_bee'), false);
  const afterExport = h.handle.internal.cleanup.exportData(scope());
  assert.equal(afterExport.records.some((record) => record.id === 'rec_wire_bee'), false);
  assert.equal(JSON.stringify(afterExport).includes(BEE_GIST), false);

  // A fresh projection after forget cannot re-inject the forgotten clue.
  const projected = await h.handle.internal.projectForStep(scope({
    query: '蜜蜂',
    projection: { turnId: 'turn-after-forget', sections: [], context: [] },
  }));
  assert.equal(JSON.stringify(projected).includes(BEE_GIST), false);
  assert.equal(JSON.stringify(projected).includes(BEE_WORDS), false);
});
