/**
 * Read-only locator/loader for the real fish memory contract module.
 *
 * The probe wants to test the module the running fish actually ships, not a
 * copy. It is loaded through a `file:` URL because this sandbox has no
 * dependency on the fish package and must not resolve/install it.
 *
 * This file reads `DSH_PROFILE_DIR`, `DSH_HOME`, `DSH_PROFILE` and
 * `os.homedir()` only to derive candidate paths. It only performs reads:
 * no file is written, no real fishMemory service is requested, and nothing
 * from fish's plugin entry points is imported.
 */

import { existsSync } from 'node:fs';
import { homedir as defaultHomedir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const ASSOCIATIVE_MEMORY_CONTRACT_SUBPATH = Object.freeze([
  'node_modules',
  '@ssamurias',
  'dsh-fish',
  'lib',
  'memory-contract.js',
]);

function addCandidate(list, seen, candidate) {
  const resolved = path.resolve(candidate);
  if (seen.has(resolved)) return;
  seen.add(resolved);
  list.push(resolved);
}

/**
 * Candidate paths, most specific first. Kept deterministic and deduplicated
 * so a skip message can show exactly where the probe looked.
 *
 * @param {{ env?: Record<string, string | undefined>, homedir?: string }} [options]
 * @returns {string[]}
 */
export function fishMemoryContractCandidates(options = {}) {
  const env = options.env ?? process.env;
  const home = options.homedir ?? defaultHomedir();
  const subpath = ASSOCIATIVE_MEMORY_CONTRACT_SUBPATH.join(path.sep);
  const candidates = [];
  const seen = new Set();

  if (env.DSH_PROFILE_DIR) {
    addCandidate(candidates, seen, path.join(env.DSH_PROFILE_DIR, subpath));
  }

  const profileNames = [];
  for (const name of [env.DSH_PROFILE, 'desktop', 'web']) {
    if (typeof name === 'string' && name && !profileNames.includes(name)) profileNames.push(name);
  }

  if (env.DSH_HOME) {
    for (const profile of profileNames) {
      addCandidate(candidates, seen, path.join(env.DSH_HOME, 'profiles', profile, subpath));
    }
  }

  if (home) {
    for (const profile of profileNames) {
      addCandidate(candidates, seen, path.join(home, '.dsh', 'profiles', profile, subpath));
    }
  }

  return candidates;
}

/**
 * @param {{ env?: Record<string, string | undefined>, homedir?: string }} [options]
 * @returns {string | null}
 */
export function findAssociativeMemoryContractPath(options = {}) {
  return fishMemoryContractCandidates(options).find((candidate) => existsSync(candidate)) ?? null;
}

/**
 * Load the real contract through a `file:` URL. Returns `null` when no
 * candidate exists so callers (tests/probe) can skip explicitly. A module
 * that exists but fails to import is a real error and is rethrown.
 *
 * @param {{ env?: Record<string, string | undefined>, homedir?: string }} [options]
 * @returns {Promise<{ path: string, url: string, module: Record<string, unknown> } | null>}
 */
export async function loadAssociativeMemoryContract(options = {}) {
  const contractPath = findAssociativeMemoryContractPath(options);
  if (!contractPath) return null;
  const url = pathToFileURL(contractPath).href;
  const module = await import(url);
  return { path: contractPath, url, module };
}
