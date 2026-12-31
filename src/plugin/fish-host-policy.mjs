/**
 * FM-04 — real fish host readings for the DSH automatic-projection gate.
 *
 * The provider's Session Gate only proves the ledger channel is owner:desk;
 * it does not prove the current turn's audience. fish's own native recall
 * decides with:
 *
 *   - `config.memory.prefetch` (only `=== false` turns prefetch off), and
 *   - `audienceVerdict(ctx, payload, 'her_recall', {config, events, root})`.
 *
 * This adapter reads fish's own config/events (read-only) and calls fish's
 * own `audienceVerdict` from the installed `@ssamurias/dsh-fish` shared.js.
 * It is NOT a reimplementation of the shared-session policy. If fish's files
 * or shared.js cannot be read, both readings fail closed (prefetch false /
 * ownerOnly false), which makes the host bridge skip the automatic injection.
 *
 * `root` resolution mirrors fish: DSH_FISH_HOME / explicit option, else
 * ~/.dsh-fish. An explicit `fishRoot` plugin setting can override it when a
 * deployment keeps fish elsewhere.
 */

import { existsSync, readFileSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { findAssociativeMemoryContractPath } from '../contract/fish-contract-loader.mjs';

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * @param {{
 *   root?: string,
 *   ctx?: object,
 *   env?: Record<string, string | undefined>,
 *   homedir?: string,
 *   sharedModule?: object,
 *   readConfig?: () => object | null,
 *   readEvents?: () => object[],
 * }} [options]
 */
export function createFishHostPolicy(options = {}) {
  const opts = isPlainObject(options) ? options : {};
  const env = opts.env ?? process.env;
  const home = typeof opts.homedir === 'string' && opts.homedir.length > 0
    ? opts.homedir
    : os.homedir();
  const root = typeof opts.root === 'string' && opts.root.length > 0
    ? opts.root
    : (typeof env.DSH_FISH_HOME === 'string' && env.DSH_FISH_HOME.length > 0
      ? env.DSH_FISH_HOME
      : path.join(home, '.dsh-fish'));
  const configPath = path.join(root, 'config.json');
  const eventsPath = path.join(root, 'events.jsonl');
  const ctx = opts.ctx ?? null;

  function readConfig() {
    if (typeof opts.readConfig === 'function') {
      try {
        const value = opts.readConfig();
        return isPlainObject(value) ? value : null;
      } catch {
        return null;
      }
    }
    try {
      const raw = readFileSync(configPath, 'utf8').replace(/^\uFEFF/, '');
      const value = JSON.parse(raw);
      return isPlainObject(value) ? value : null;
    } catch {
      return null;
    }
  }

  let eventsCache = null;
  function readEvents() {
    if (typeof opts.readEvents === 'function') {
      try {
        const value = opts.readEvents();
        return Array.isArray(value) && value.every(isPlainObject) ? value : null;
      } catch {
        return null;
      }
    }
    try {
      const stat = statSync(eventsPath);
      const key = `${stat.mtimeMs}:${stat.size}`;
      if (eventsCache !== null && eventsCache.key === key) return eventsCache.events;
      const raw = readFileSync(eventsPath, 'utf8');
      const events = [];
      for (const line of raw.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (trimmed.length === 0) continue;
        try {
          const parsed = JSON.parse(trimmed);
          if (!isPlainObject(parsed)) return null;
          events.push(parsed);
        } catch {
          // A truncated or unreadable event could be the shared-session latch.
          // An unknown privacy state is NOT the same as an empty ledger.
          return null;
        }
      }
      eventsCache = { key, events };
      return events;
    } catch {
      return null;
    }
  }

  let sharedPromise = null;
  async function loadShared() {
    if (isPlainObject(opts.sharedModule)) return opts.sharedModule;
    if (sharedPromise !== null) return sharedPromise;
    sharedPromise = (async () => {
      try {
        const contractPath = findAssociativeMemoryContractPath({ env, homedir: home });
        if (typeof contractPath !== 'string') return null;
        const sharedPath = path.join(path.dirname(contractPath), 'shared.js');
        if (!existsSync(sharedPath)) return null;
        const module = await import(pathToFileURL(sharedPath).href);
        return module && typeof module.audienceVerdict === 'function' ? module : null;
      } catch {
        return null;
      }
    })();
    return sharedPromise;
  }

  return {
    /**
     * Effective fish prefetch switch for this turn. Unknown/missing config is
     * fail-closed (false), not "default on".
     */
    prefetchEnabled() {
      const config = readConfig();
      if (config === null) return false;
      return config.memory?.prefetch !== false;
    },

    /**
     * Reuse fish's own per-turn audience verdict. Any missing module/config
     * or throw returns ownerOnly:false; the host bridge then skips injection.
     */
    async audienceVerdict(payload, info = {}) {
      const shared = await loadShared();
      const config = readConfig();
      if (shared === null || config === null) return { ownerOnly: false, room: '' };
      try {
        const events = readEvents();
        if (events === null) return { ownerOnly: false, room: '' };
        // A default adapter may only read the Fish root it actually belongs
        // to. Never apply A's private audience verdict to a different Fish.
        if (info.consumer) {
          const seed = events.find((event) => event.type === 'seed');
          const { id, ownerId } = info.consumer;
          const expectedId = opts.consumerId ?? (seed?.id ? `dsh-fish:${seed.id}` : null);
          if (!seed?.id || seed.id !== ownerId || expectedId !== id) {
            return { ownerOnly: false, room: '' };
          }
          if (opts.ownerId !== undefined && opts.ownerId !== ownerId) {
            return { ownerOnly: false, room: '' };
          }
        }
        const verdict = shared.audienceVerdict(ctx, payload, 'her_recall', {
          config,
          events,
          root,
        });
        if (!verdict || typeof verdict !== 'object') return { ownerOnly: false, room: '' };
        return {
          ownerOnly: verdict.ownerOnly === true,
          room: typeof verdict.room === 'string' ? verdict.room : '',
        };
      } catch {
        return { ownerOnly: false, room: '' };
      }
    },

    __debug() {
      return { root, hasCtx: ctx !== null };
    },
  };
}
