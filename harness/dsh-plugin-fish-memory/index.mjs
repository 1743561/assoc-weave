/**
 * dsh-plugin-fish-memory — registers the fish-memory provider (provider id
 * `fish-memory-m1`, owner:desk local implementation) into the fish plugin's
 * public `fishMemory` Cordis service so it can be tested in a DSH profile and
 * used to collect real fm_* data.
 *
 * Data lives in its own SQLite file (default ~/.dsh-fish-memory/fish-memory.sqlite;
 * override with config.dataDir/databasePath or env DSH_FISH_MEMORY_DIR). It
 * never writes fish's real data or switches fish's memory.backend by itself:
 * backend selection still needs the owner's confirmation in fish settings.
 *
 * 2026-12-30: host bridge (agent/pre-step projection injection + fishcurio_touch
 * DSH tool) and default per-owner telemetry live in ./src/plugin/host-bridge.mjs;
 * the provider is still only registered into fish's public service.
 */
import os from 'node:os';
import path from 'node:path';
import { mkdirSync } from 'node:fs';
import { createFishMemoryProvider, PROVIDER_ID, BACKEND_ID } from './src/provider/fish-memory-provider.mjs';
import { Repository } from './src/storage/repository.mjs';
import { installHostBridge } from './src/plugin/host-bridge.mjs';

export const name = 'fish-memory-provider';

export function apply(ctx, config = {}) {
  const cfg = config && typeof config === 'object' ? config : {};
  const dataDir = path.resolve(
    cfg.dataDir || process.env.DSH_FISH_MEMORY_DIR || path.join(os.homedir(), '.dsh-fish-memory'),
  );
  mkdirSync(dataDir, { recursive: true });
  const databasePath = cfg.databasePath
    ? path.resolve(cfg.databasePath)
    : path.join(dataDir, 'fish-memory.sqlite');
  const repository = new Repository(databasePath, {
    ...(typeof cfg.migrationsDir === 'string' && cfg.migrationsDir.length > 0
      ? { migrationsDir: path.resolve(cfg.migrationsDir) }
      : {}),
    ...(typeof cfg.now === 'function' ? { now: cfg.now } : {}),
  });
  const provider = createFishMemoryProvider({
    repository,
    ...(cfg.telemetry === false ? { telemetry: null } : {}),
  });
  const bridge = installHostBridge(ctx, provider);
  let closed = false;
  const closeProvider = () => {
    if (closed) return;
    closed = true;
    try { bridge.close(); } catch { /* best effort */ }
    try { provider.close(); } catch { /* best effort */ }
  };
  try {
    if (typeof ctx.effect === 'function') ctx.effect(() => () => closeProvider());
  } catch { /* effect is best-effort; process exit still closes the process */ }
  let registered = false;
  try {
    ctx.inject(['fishMemory'], (scope) => {
      const directory = scope.get('fishMemory');
      if (!directory || directory.manifest?.protocol !== 'dsh.memory-integration') return;
      if (typeof directory.registerProvider !== 'function') return;
      const off = directory.registerProvider(provider);
      registered = true;
      try {
        if (typeof scope.effect === 'function') scope.effect(() => () => { try { off?.(); } catch { /* ignore */ } });
      } catch { /* ignore */ }
    });
  } catch (error) {
    try { ctx.logger?.warn?.(`fish-memory provider registration failed: ${String(error?.message || error)}`); } catch { /* ignore */ }
  }
  try {
    ctx.logger?.info?.(`fish-memory provider ready (${PROVIDER_ID}); dataDir=${dataDir}; database=${databasePath}; registered=${registered}`);
  } catch { /* ignore */ }
  return undefined;
}

export { PROVIDER_ID, BACKEND_ID };
