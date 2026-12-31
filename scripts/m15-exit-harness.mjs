/**
 * Test support for test/m15-exit.e2e.test.mjs (M15-11 G5 committed e2e).
 *
 * isolation.test.mjs only allows named legacy test files to call mkdtemp/rm
 * directly, so the os.tmpdir() lifecycle lives in this support module (the
 * same arrangement as scripts/m1-exit-harness.mjs). Nothing here touches a
 * real DSH/fish profile: the caller passes a fresh private temp database
 * path and removes it after every handle/repository is closed.
 */

import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Fresh temp directory + SQLite path for one M15 exit e2e chain. */
export function makeM15ExitTempDir() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'associative-memory-m15-exit-'));
  return { dir, databasePath: path.join(dir, 'm15-exit.sqlite') };
}

/** Remove the e2e temp directory after all handles/repositories are closed. */
export function removeM15ExitTempDir(dir) {
  rmSync(dir, { recursive: true, force: true });
}
