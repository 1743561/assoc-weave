/**
 * Test support for test/m1-exit.e2e.test.mjs (M1-09-C1).
 *
 * The isolation test forbids mkdtemp/rm calls inside any *.test.mjs except its
 * three named legacy exceptions, so the temp-dir lifecycle and the local fake
 * descriptor live here. Nothing here touches a real DSH/fish profile: the DB
 * is a mkdtemp directory under os.tmpdir(), and the descriptor is the same
 * plain contract-shaped fake the existing provider tests use.
 */

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  CAPABILITIES_SNAPSHOT,
  MEMORY_PROTOCOL_SNAPSHOT,
  MEMORY_VERSION_SNAPSHOT,
} from '../src/contract/contract-shape.mjs';
import { createAssociativeMemoryProvider } from '../src/provider/associative-memory-provider.mjs';
import { Repository } from '../src/storage/repository.mjs';

export const M1_EXIT_NOW = '2026-12-27T04:00:00.000Z';
export const M1_EXIT_SESSION = 'desk-1';
export const M1_EXIT_OWNER = 'owner:desk';

let sequence = 0;
const newId = (prefix) => `${prefix}_m1exit_${++sequence}`;

/** Local fish 1.3.5-shaped fake descriptor; all five ledger rows are visible. */
export function makeExitDescriptor() {
  const ledger = [
    { id: M1_EXIT_SESSION, channelId: M1_EXIT_OWNER, context: { channelId: M1_EXIT_OWNER } },
    { id: 'group-1', channelId: 'group:g1', context: { channelId: 'group:g1' } },
    { id: 'private-1', channelId: 'private:p1', context: { channelId: 'private:p1' } },
    { id: 'session-1', channelId: 'session:s1', context: { channelId: 'session:s1' } },
    { id: 'owner-other-1', channelId: 'owner:other', context: { channelId: 'owner:other' } },
  ];
  return {
    protocol: MEMORY_PROTOCOL_SNAPSHOT,
    versionRange: MEMORY_VERSION_SNAPSHOT,
    id: 'dsh-fish:m1-exit-e2e',
    label: 'dsh-fish',
    version: '1.3.5',
    ownerId: 'm1-exit-e2e-owner',
    requires: [...CAPABILITIES_SNAPSHOT],
    isEnabled: () => true,
    isPaused: () => false,
    setEnabled: () => Promise.resolve(),
    ownsSession: (id) => ledger.some((row) => row.id === id),
    sessions: () => ledger.map((row) => ({ ...row })),
    requestConnection: () => ({ ok: true, pending: true, requestId: 'm1-exit-request' }),
    transferStatus: () => null,
    sessionContext: () => ({ channelId: M1_EXIT_OWNER }),
    beforeMemoryStep: () => ({ channelId: M1_EXIT_OWNER }),
    contextForStep: (payload) => ({
      channelId: M1_EXIT_OWNER,
      projection: payload?.projection ?? null,
    }),
    sanitizeMemory: (text) => String(text ?? ''),
    acceptHuman: (message) => message?.role === 'user',
  };
}

/** Open one Repository + provider over the same file. The caller owns repo. */
export function openExitHarness(databasePath) {
  const repo = new Repository(databasePath, { now: () => M1_EXIT_NOW });
  const provider = createAssociativeMemoryProvider({
    repository: repo,
    now: () => M1_EXIT_NOW,
    newId,
  });
  const handle = provider.registerConsumer(makeExitDescriptor());
  const bound = handle.bindSession(M1_EXIT_SESSION, { channelId: M1_EXIT_OWNER });
  assert.equal(bound.ok, true);
  return { repo, provider, handle };
}

/** Fresh temp directory + SQLite file path for one exit e2e run. */
export function makeExitTempDir() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'associative-memory-m1-exit-'));
  return { dir, databasePath: path.join(dir, 'm1-exit.sqlite') };
}

/** Remove the e2e temp directory (best effort, after all handles are closed). */
export function removeExitTempDir(dir) {
  rmSync(dir, { recursive: true, force: true });
}
