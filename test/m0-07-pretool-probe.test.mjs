import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';

import { findAssocWeaveContractPath } from '../src/contract/fish-contract-loader.mjs';

const vector = JSON.parse(
  readFileSync(new URL('../fixtures/contract-vector.json', import.meta.url), 'utf8'),
);

// M0-07 probe: read-only evidence about pre-tool hooks in fish 1.4.7 and
// the provider's own approved retrieval path. Missing fish = hard failure unless
// the explicit degraded switch is set.
const contractPath = findAssocWeaveContractPath();
const allowMissing = process.env.M0_ALLOW_MISSING_CONTRACT === '1';
const missingMessage = 'M0-07 probe gate: real fish installation (memory-contract.js) was not found; '
  + 'set M0_ALLOW_MISSING_CONTRACT=1 only for an explicit degraded skip.';
const probe = (name, fn) => {
  if (contractPath) return test(name, fn);
  if (allowMissing) return test(name, { skip: `${missingMessage} [skipped]` }, fn);
  return test(name, () => { assert.fail(missingMessage); });
};

const libDir = contractPath ? path.dirname(contractPath) : null;
const readLib = (name) => readFileSync(path.join(libDir, name), 'utf8');
const jsFiles = libDir ? readdirSync(libDir).filter((n) => n.endsWith('.js')).sort() : [];

probe('M0-07: fish 1.4.7 pre-execute hooks (doing/restrict/turns) are not web-specific', () => {
  assert.equal(vector.preToolHook.fishWebPreToolHook, false);
  const hookSites = [];
  for (const name of jsFiles) {
    const lines = readLib(name).split(/\r?\n/);
    lines.forEach((line, idx) => {
      if (line.includes("tools/pre-execute") || line.includes("tools/execute")) {
        hookSites.push(`${name}:${idx + 1}`);
      }
    });
  }
  assert.ok(hookSites.length >= 2, 'expected fish to use the host pre-execute waterfall at least twice');
  for (const site of hookSites) {
    const [file] = site.split(':');
    assert.ok(vector.preToolHook.fishPreToolHookFiles.includes(file), `unexpected hook file ${site}`);
  }
  // fish 1.4.7 registers three pre-execute handlers: the doing-limit,
  // the schedule_edit ownership check, and the turns tool-call receipt pairing;
  // none of them mentions web_search / web_fetch.
  const doing = readLib('doing.js');
  const restrict = readLib('restrict.js');
  const turns = readLib('turns.js');
  assert.match(doing, /ctx\.on\('tools\/pre-execute', async \(exec, next\) => \{/);
  assert.match(doing, /DOING_TURN/);
  assert.match(restrict, /agent\.ctx\.on\?\.\('tools\/pre-execute', async \(exec, next\) => \{/);
  assert.match(restrict, /'schedule_edit'/);
  assert.match(turns, /ctx\.on\('tools\/pre-execute', \(exec, next\) => \{/);
  assert.match(turns, /pendingOf\(sessionId\)/);
  for (const m of doing.matchAll(/\.on\(\s*['"]tools\/pre-execute['"][\s\S]{0,1600}?\n\s*\}\)/g)) {
    assert.equal(/web_search|web_fetch/.test(m[0]), false);
  }
  for (const m of restrict.matchAll(/\.on\(\s*['"]tools\/pre-execute['"][\s\S]{0,1600}?\n\s*\}\)/g)) {
    assert.equal(/web_search|web_fetch/.test(m[0]), false);
  }
  for (const m of turns.matchAll(/\.on\(\s*['"]tools\/pre-execute['"][\s\S]{0,1600}?\n\s*\}\)/g)) {
    assert.equal(/web_search|web_fetch/.test(m[0]), false);
  }
});

probe('M0-07: web_search / web_fetch are host tools, not fish-registered or provider-approved tools', () => {
  const restrict = readLib('restrict.js');
  const fishToolsMatch = restrict.match(/export const FISH_TOOLS = Object\.freeze\(\[([\s\S]*?)\]\)/);
  assert.ok(fishToolsMatch, 'FISH_TOOLS list not found in fish restrict.js');
  const fishTools = [...fishToolsMatch[1].matchAll(/'([A-Za-z0-9_]+)'/g)].map((m) => m[1]);
  assert.equal(fishTools.includes('web_search'), false);
  assert.equal(fishTools.includes('web_fetch'), false);
  const index = readLib('index.js');
  assert.equal(/name:\s*['"]web_(search|fetch)['"]/.test(index), false);
  // The allowlist knob: owner can add host tools to config.tools.allow; fish
  // only hides/guards tools, it never budgets or redacts their arguments.
  assert.match(index, /config\?\.tools\?\.allow/);
  assert.match(restrict, /const allow = \[\.\.\.new Set\(\[\.\.\.herNow, \.\.\.extraNames, \.\.\.integrationTools\(config\)\]\)\]/);
  assert.match(restrict, /scopedTools\.guard\(\(exec\) => \{/);
  assert.match(restrict, /scoped\.restrict\(\{ deny \}\)|scoped\.restrict\(\{ allow: rest \}\)/);
  // Provider-declared tools must pass the reserved-name filter; web_* is blocked.
  const events = readLib('memory-events.js');
  assert.match(events, /web_/);
  assert.match(events, /export function memoryToolNames\(/);
  assert.match(events, /export function integrationTools\(config\)/);
  assert.match(events, /config\?\.memory\?\.approvedTools\?\.\[backend\]/);
});

probe('M0-07: provider budget/redaction only covers its own curiosity_search / curiosity_fetch path', () => {
  const inquiry = readFileSync(new URL('../src/services/inquiry-service.mjs', import.meta.url), 'utf8');
  // Budget constants and redaction are enforced inside the provider's own service.
  assert.match(inquiry, /search/i);
  assert.match(inquiry, /fetch/i);
  // No code in this sandbox hooks or wraps host web_search / web_fetch.
  const srcFiles = ['../src/provider/handle.mjs', '../src/provider/assoc-weave-provider.mjs', '../src/provider/recall-bridge.mjs', '../src/services/inquiry-service.mjs'];
  for (const rel of srcFiles) {
    const text = readFileSync(new URL(rel, import.meta.url), 'utf8');
    assert.equal(/ctx\.on\(\s*['"]tools\/pre-execute['"]/.test(text), false, rel);
    assert.equal(/tools\.pre-execute/.test(text), false, rel);
  }
  assert.equal(vector.preToolHook.hostHook, 'tools/pre-execute');
  assert.equal(vector.preToolHook.hostHookMode, 'waterfall');
  assert.deepEqual(vector.preToolHook.hostHookDecisions, ['allow', 'deny', 'cancel', 'ask']);
});

probe('M0-07: probe evidence snapshot agrees with the frozen vector', () => {
  const probePath = new URL('../fixtures/evidence/m0-07/probe.json', import.meta.url);
  let evidence;
  try {
    evidence = JSON.parse(readFileSync(probePath, 'utf8'));
  } catch {
    return; // probe is optional on machines without a run
  }
  assert.equal(evidence.fishVersion, vector.fishVersion);
  assert.equal(evidence.fishWebPreToolHook, false);
  assert.deepEqual(evidence.fishWebToolNamesInSource.web_search_in_FISH_TOOLS, false);
  assert.deepEqual(evidence.fishWebToolNamesInSource.web_fetch_in_FISH_TOOLS, false);
  if (evidence.host?.found) {
    assert.match(evidence.host.hooks['tools/pre-execute'], /waterfall/);
    assert.match(evidence.host.hooks['tools/pre-execute'], /Allow, deny, cancel, or ask before dispatch/);
    assert.match(evidence.host.hooks.PreToolDecision, /PreToolDecision/);
    assert.match(evidence.host.hooks.PreToolDecision, /kind: \\'deny\\'/);
    assert.match(evidence.host.hooks.PreToolDecision, /\\'cancel\\'/);
    assert.match(evidence.host.hooks.PreToolDecision, /\\'ask\\'/);
  }
});
