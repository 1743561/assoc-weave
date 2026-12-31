#!/usr/bin/env node
/**
 * M2-04 — start the standalone local owner settings / audit UI.
 *
 * Usage:
 *   $env:M2_04_SETTINGS_TOKEN = '<your owner token>'
 *   node scripts/m2-04-settings-server.mjs [--port 64321] [--db <path>]
 *                                          [--host <loopback>] [--allow-non-loopback]
 *                                          [--no-seed] [--memory]
 *
 * The owner token must be supplied by the caller via M2_04_SETTINGS_TOKEN or
 * `--token`. This CLI never generates, prints or writes the token: it is the
 * local owner capability, so keep it out of files and logs. Open
 * `<printed base url>/?token=<your token>` in a browser.
 *
 * Default host: 127.0.0.1. A non-loopback `--host` (including 0.0.0.0) is
 * refused unless `--allow-non-loopback` is also passed explicitly.
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdirSync } from 'node:fs';
import { createSettingsUiServer, isLoopbackHost } from '../src/ui/settings-server.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);

function valueOf(flag) {
  const index = args.indexOf(flag);
  if (index === -1) return undefined;
  const value = args[index + 1];
  if (value === undefined || value.startsWith('--')) return undefined;
  return value;
}

if (args.includes('--help') || args.includes('-h')) {
  process.stdout.write(
    'M2-04 local owner settings/audit UI\n'
    + '  set M2_04_SETTINGS_TOKEN or pass --token <owner token>\n'
    + '  node scripts/m2-04-settings-server.mjs [--port 64321] [--db <sqlite path>]\n'
    + '                                      [--host <host>] [--allow-non-loopback]\n'
    + '                                      [--no-seed] [--memory]\n'
    + 'Default host 127.0.0.1. A non-loopback host requires --allow-non-loopback.\n'
    + 'The token is never printed or stored by this CLI.\n',
  );
  process.exit(0);
}

const tokenArg = valueOf('--token');
const envToken = typeof process.env.M2_04_SETTINGS_TOKEN === 'string'
  ? process.env.M2_04_SETTINGS_TOKEN
  : '';
const token = tokenArg ?? (envToken.trim().length > 0 ? envToken : undefined);
if (token === undefined) {
  process.stderr.write(
    'M2-04 UI: set M2_04_SETTINGS_TOKEN or pass --token <owner token>; '
    + 'this CLI never generates, prints or stores the token.\n',
  );
  process.exit(2);
}
if (token.trim().length === 0) {
  process.stderr.write('M2-04 UI: the owner token must be a non-empty string\n');
  process.exit(2);
}

const hostArg = valueOf('--host');
if (hostArg !== undefined && hostArg.trim().length === 0) {
  process.stderr.write('M2-04 UI: --host must be a non-empty string when given\n');
  process.exit(2);
}
const allowNonLoopback = args.includes('--allow-non-loopback');

const portRaw = valueOf('--port');
const port = portRaw === undefined ? 0 : Number(portRaw);
if (!Number.isInteger(port) || port < 0 || port > 65535) {
  process.stderr.write('M2-04 UI: --port must be an integer 0..65535\n');
  process.exit(2);
}

const memory = args.includes('--memory');
const defaultDb = path.join(root, '.settings-ui', 'associative-memory-settings-ui.sqlite');
const databasePath = memory ? ':memory:' : (valueOf('--db') ?? defaultDb);
if (!memory && databasePath !== ':memory:') {
  mkdirSync(path.dirname(path.resolve(databasePath)), { recursive: true });
}

let ui;
try {
  ui = await createSettingsUiServer({
    databasePath,
    port,
    token,
    ...(hostArg === undefined ? {} : { host: hostArg }),
    allowNonLoopback,
    seedDemo: !args.includes('--no-seed'),
  });
} catch (error) {
  process.stderr.write(`[m2-04-ui] ${error?.message ?? error}\n`);
  process.exit(2);
}

process.stdout.write(
  `[m2-04-ui] settings/audit UI base: ${ui.baseUrl}/\n`
  + `[m2-04-ui] storage: ${memory ? ':memory:' : databasePath}\n`
  + '[m2-04-ui] owner token: supplied by the caller (never printed or stored).\n'
  + '[m2-04-ui] open <base>/?token=<your token> in a browser.\n',
);
if (!isLoopbackHost(ui.host)) {
  process.stderr.write(
    `[m2-04-ui] WARNING: listening on non-loopback host ${ui.host} (explicit opt-in).\n`,
  );
}

let stopping = false;
async function shutdown() {
  if (stopping) return;
  stopping = true;
  try { await ui.close(); } catch { /* best effort */ }
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
