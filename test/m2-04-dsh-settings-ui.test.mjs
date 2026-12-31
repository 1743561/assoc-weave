import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import { createSettingsUiServer } from '../src/ui/settings-server.mjs';
import { loadAssociativeMemoryContract } from '../src/contract/fish-contract-loader.mjs';
import {
  SETTINGS_UI_PREFIX,
  createSettingsUiHandler,
  installSettingsUiBridge,
} from '../src/plugin/settings-ui-bridge.mjs';

const loaded = await loadAssociativeMemoryContract();
const contractTest = (name, fn) => {
  if (loaded) return test(name, fn);
  return test(name, () => assert.fail('M0 contract gate: real fish memory contract module is missing'));
};

const T0 = '2026-12-27T04:00:00.000Z';
const T3 = '2027-01-05T04:00:00.000Z';
const OWNER_DESK = 'owner:desk';

const PLUGIN_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..', 'fixtures', 'evidence', 'dsh-plugin-settings-client',
);

function listen(handler, t) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      t.after(() => new Promise((done) => {
        server.closeAllConnections?.();
        server.close(() => done());
      }));
      const address = server.address();
      resolve({ server, base: `http://127.0.0.1:${address.port}` });
    });
  });
}

async function call(base, pathname, options = {}) {
  const body = options.body === undefined ? undefined : JSON.stringify(options.body);
  const response = await fetch(base + pathname, {
    method: options.method ?? 'GET',
    headers: {
      accept: 'application/json',
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(options.headers ?? {}),
    },
    body,
  });
  const text = await response.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* non-JSON */ }
  return { status: response.status, json, text };
}

function createInstallHarness(consumers) {
  const harness = { route: null, injected: null, effects: [], disposed: 0 };
  const webServer = {
    register(route) {
      harness.route = route;
      return () => { harness.disposed += 1; };
    },
  };
  const scope = {
    get(key) { return key === 'webServer' ? webServer : undefined; },
    effect(fn) { harness.effects.push(fn); },
  };
  const ctx = {
    logger: { info() {}, warn() {} },
    inject(deps, callback) { harness.injected = deps; callback(scope); },
  };
  harness.handler = installSettingsUiBridge(ctx, { listConsumers: () => consumers });
  harness.ctx = ctx;
  harness.webServer = webServer;
  return harness;
}

contractTest('M2-04 DSH settings UI: required-auth route serves real handle data and owner actions over HTTP', async (t) => {
  const ui = await createSettingsUiServer({ token: 'dsh-ui-test-token', now: () => T0, seedDemo: true });
  t.after(() => ui.close());
  const consumers = [{ descriptor: ui.descriptor, handle: ui.handle }];

  const harness = createInstallHarness(consumers);
  assert.deepEqual(harness.injected, ['webServer']);
  assert.ok(harness.route);
  assert.equal(harness.route.kind, 'prefix');
  assert.equal(harness.route.path, SETTINGS_UI_PREFIX);
  assert.equal(harness.route.auth, 'required', 'DSH WebServer must require an admitted browser peer');
  assert.equal(harness.route.handler, harness.handler);

  const { base } = await listen(harness.route.handler, t);

  // Frame HTML is the same owner settings page; API base is the DSH prefix and
  // the fake-fish owner-confirm button is not enabled in the DSH context.
  const frame = await call(base, SETTINGS_UI_PREFIX + '/frame');
  assert.equal(frame.status, 200);
  assert.match(frame.text, /Associative Memory/);
  for (const marker of [
    'data-ui="pause"', 'data-ui="why"', 'data-ui="dnm-add"', 'data-ui="global-pause"',
    'data-ui="anchor-renew"', 'data-ui="audit-filter"', 'data-ui="export"', 'data-ui="disconnect-request"',
  ]) assert.ok(frame.text.includes(marker), `frame includes ${marker}`);
  assert.ok(frame.text.includes('API_BASE = "/associative-memory-ui"'));
  assert.ok(frame.text.includes('LOCAL_CONFIRM = false'));

  let v = await call(base, SETTINGS_UI_PREFIX + '/api/view');
  assert.equal(v.status, 200);
  assert.equal(v.json.ok, true);
  assert.equal(v.json.connection.connected, true);
  assert.equal(v.json.connection.bound, true);
  assert.equal(v.json.connection.channel, OWNER_DESK);
  assert.equal(v.json.data.providerId, 'associative-memory-m1');
  assert.equal(v.json.memory.total, 2, 'real seeded provider records are visible');
  assert.equal(v.json.anchorReview.dueCount, 1);

  const anchor = v.json.memory.records.find((r) => r.entry === 'anchor');
  const other = v.json.memory.records.find((r) => r.entry !== 'anchor');
  assert.ok(anchor?.id && other?.id);

  // Release the gate binding, then GET must rematerialize it through the real
  // public handle.bindSession path (anonymous direct gate writes are not used).
  ui.handle.releaseSession(ui.sessionId);
  v = await call(base, SETTINGS_UI_PREFIX + '/api/view');
  assert.equal(v.status, 200);
  assert.equal(v.json.connection.bound, true);

  async function action(name, payload = {}) {
    const out = await call(base, SETTINGS_UI_PREFIX + '/api/action', {
      method: 'POST', body: { ...payload, action: name },
    });
    assert.equal(out.status, 200, `${name}: ${out.text}`);
    assert.equal(out.json.ok, true, `${name}: ${out.text}`);
    return out.json;
  }

  await action('pause', { recordId: other.id });
  v = await call(base, SETTINGS_UI_PREFIX + '/api/view');
  assert.equal(v.json.memory.records.find((r) => r.id === other.id).paused, true);
  await action('resume', { recordId: other.id });
  v = await call(base, SETTINGS_UI_PREFIX + '/api/view');
  assert.equal(v.json.memory.records.find((r) => r.id === other.id).paused, false);

  const why = await action('why', { recordId: other.id });
  assert.equal(why.recordId, other.id);

  await action('dnm.add', {
    scope: OWNER_DESK, target: { kind: 'term', ref: 'm2-04-dsh-ui-test-term' }, source: 'owner',
  });
  v = await call(base, SETTINGS_UI_PREFIX + '/api/view');
  const dnm = (v.json.doNotMention.doNotMentions || [])
    .find((x) => x.ref === 'm2-04-dsh-ui-test-term' || x.target?.ref === 'm2-04-dsh-ui-test-term');
  assert.ok(dnm);
  await action('dnm.revoke', { id: dnm.id || dnm.doNotMentionId || dnm.dnmId });

  await action('global.pause');
  v = await call(base, SETTINGS_UI_PREFIX + '/api/view');
  assert.equal(v.json.connection.globallyPaused, true);
  await action('global.resume');
  v = await call(base, SETTINGS_UI_PREFIX + '/api/view');
  assert.equal(v.json.connection.globallyPaused, false);

  await action('anchor.review', { recordId: anchor.id, decision: 'renew', reviewAt: T3 });
  v = await call(base, SETTINGS_UI_PREFIX + '/api/view');
  assert.equal(v.json.anchorReview.dueCount, 0);

  const audit = await action('audit', { filters: { limit: 5 } });
  assert.ok(Array.isArray(audit.audits));
  assert.ok(audit.total >= 4);
  assert.ok(audit.audits.length <= 5);

  const exported = await action('export', { redact: true });
  assert.equal(exported.ok, true);
  assert.equal(exported.redacted, true);

  await action('retract', { recordId: anchor.id });
  v = await call(base, SETTINGS_UI_PREFIX + '/api/view');
  assert.equal(v.json.memory.records.find((r) => r.id === anchor.id)?.state, 'retracted');

  await action('delete', { recordId: other.id, reason: 'm2-04 dsh test' });
  v = await call(base, SETTINGS_UI_PREFIX + '/api/view');
  assert.equal(v.json.memory.records.find((r) => r.id === other.id), undefined);

  const disconnected = await action('disconnect.request', { reason: 'm2-04 dsh test' });
  assert.equal(disconnected.pending, true);
  assert.ok(typeof disconnected.requestId === 'string' && disconnected.requestId.length > 0);
  v = await call(base, SETTINGS_UI_PREFIX + '/api/view');
  assert.equal(v.json.connection.connected, true, 'request only: fish owns the confirm step');

  const noOwner = await call(base, SETTINGS_UI_PREFIX + '/api/action', {
    method: 'POST', body: { action: 'anchor.queue', sessionId: 'group-1', context: { channelId: 'group:g1' } },
  });
  assert.equal(noOwner.status, 200);
  assert.equal(noOwner.json.ok, true);

  // The route disposer registered via scope.effect removes the DSH route.
  const off = harness.effects[0]();
  assert.equal(typeof off, 'function');
  off();
  assert.equal(harness.disposed, 1);
});

contractTest('M2-04 DSH settings UI: packaged client module registers a settings.section iframe on the DSH slot', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.name, 'dsh-plugin-associative-memory');
  assert.equal(pkg.dsh.client.platform, 'web');
  assert.equal(pkg.dsh.client.immediately, true);
  assert.ok(pkg.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-settings'));
  assert.ok(pkg.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-settings-general'));
  assert.equal(pkg.exports['./client'], './client.js');

  let loadedModule = null;
  const sandbox = {
    window: { __ModuleLoader__: { load(spec) { loadedModule = spec; } } },
    document: { baseURI: 'http://127.0.0.1:63113/subdir/' },
    URL,
  };
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(PLUGIN_ROOT, 'client.js'), 'utf8'), sandbox, {
    filename: 'dsh-plugin-associative-memory/client.js',
  });
  assert.ok(loadedModule);
  assert.equal(loadedModule.id, 'dsh-plugin-associative-memory');

  const React = {
    createElement(type, props, ...children) { return { type, props: props || {}, children }; },
  };
  const plugin = loadedModule.factory((name) => {
    if (name === 'react') return React;
    throw new Error(`unexpected require ${name}`);
  });
  assert.ok(plugin.inject.includes('slots'));

  let injectionKey = null;
  let registration = null;
  plugin.apply({
    slots: {
      inject(key, callback) { injectionKey = key; return callback(); },
      register(options, component) { registration = { ...options, component }; return () => {}; },
    },
  });
  assert.equal(injectionKey, 'settings.section');
  assert.equal(registration.name, 'settings.section');
  assert.equal(registration.id, 'associative-memory-m2-04');
  assert.equal(registration.label, 'Associative Memory 设置与审计');

  const tree = registration.component({ close() {} });
  assert.equal(tree.props['data-m2-04-settings'], 'mounted');
  assert.equal(tree.children[0].type, 'iframe');
  assert.equal(tree.children[0].props.src, '/subdir/associative-memory-ui/frame');
  assert.equal(tree.children[0].props.title, 'Associative Memory · 设置与审计');
});

contractTest('M2-04 DSH settings UI: no-consumer state fails closed', async (t) => {
  const handler = createSettingsUiHandler({ listConsumers: () => [] });
  const { base } = await listen(handler, t);
  const view = await call(base, SETTINGS_UI_PREFIX + '/api/view');
  assert.equal(view.status, 403);
  assert.equal(view.json.code, 'NOT_OWNER');
});
