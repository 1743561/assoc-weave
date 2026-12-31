import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';

import {
  assertHostBindAllowed,
  createSettingsUiServer,
} from '../src/ui/settings-server.mjs';
import { loadAssociativeMemoryContract } from '../src/contract/fish-contract-loader.mjs';

const loaded = await loadAssociativeMemoryContract();
const allowMissingContract = process.env.M0_ALLOW_MISSING_CONTRACT === '1';
const contractTest = (name, fn) => {
  if (loaded) return test(name, fn);
  if (allowMissingContract) {
    return test(name, { skip: 'real fish memory contract missing (M0_ALLOW_MISSING_CONTRACT=1)' }, fn);
  }
  return test(name, () => {
    assert.fail('M0 contract gate: real fish memory contract module is missing');
  });
};

const T0 = '2026-12-27T04:00:00.000Z';
const T3 = '2027-01-05T04:00:00.000Z';

async function request(ui, pathname, options = {}) {
  const headers = { ...(options.headers ?? {}) };
  const token = Object.hasOwn(options, 'token') ? options.token : ui.token;
  if (token !== null) headers['x-settings-token'] = token;
  if (options.body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(ui.baseUrl + pathname, {
    method: options.method ?? 'GET',
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  const text = await response.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: response.status, json, text };
}

function view(ui) {
  return request(ui, '/api/view');
}

function action(ui, name, payload = {}) {
  return request(ui, '/api/action', { method: 'POST', body: { ...payload, action: name } });
}

// ---------------------------------------------------------------------------

contractTest('M2-04 UI: local page/API require the owner token and expose the settings/audit surface', async (t) => {
  const ui = await createSettingsUiServer({ token: 'ui-token-one', now: () => T0 });
  t.after(() => ui.close());

  assert.match(ui.urlWithToken, /^http:\/\/127\.0\.0\.1:\d+\/\?token=ui-token-one$/);
  assert.equal(ui.host, '127.0.0.1');
  assert.equal(ui.sessionId, 'settings-ui-desk-1');

  // No token / wrong token: neither the page nor the API answers with data.
  const pageNo = await fetch(ui.baseUrl + '/');
  assert.equal(pageNo.status, 403);
  const pageWrong = await fetch(ui.baseUrl + '/?token=wrong');
  assert.equal(pageWrong.status, 403);
  const apiNo = await request(ui, '/api/view', { token: null });
  assert.equal(apiNo.status, 403);
  assert.equal(apiNo.json.code, 'NOT_OWNER');
  assert.equal(apiNo.json.connection, undefined);
  const apiWrong = await request(ui, '/api/view', { token: 'wrong-token' });
  assert.equal(apiWrong.status, 403);

  // The token URL serves the real page (self-contained HTML, no external JS).
  const page = await fetch(ui.urlWithToken);
  assert.equal(page.status, 200);
  const html = await page.text();
  for (const label of [
    '连接状态', '数据路径', 'shared 限制', '记忆清单', 'DoNotMention', '全局暂停',
    'anchor 复核队列', '安全告知', '审计记录', '导出', '断开连接', '为什么记得',
  ]) {
    assert.ok(html.includes(label), `page must include ${label}`);
  }
  assert.ok(html.includes('data-ui="global-pause"'));
  assert.ok(html.includes('data-ui="dnm-add"'));
  assert.ok(html.includes('data-ui="export"'));
  assert.ok(html.includes('ui-token-one'));
  assert.equal(html.includes('src="http'), false, 'page must not load external scripts');
  const script = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(script, 'page must include one inline script');
  assert.doesNotThrow(() => new vm.Script(script[1]), 'page script must parse');

  // Header token and query token both work; the view is the owner view-model.
  const viaHeader = await view(ui);
  assert.equal(viaHeader.status, 200);
  assert.equal(viaHeader.json.ok, true);
  assert.equal(viaHeader.json.schema, 'associative-memory-settings-view.v1');
  assert.equal(viaHeader.json.connection.connected, true);
  assert.equal(viaHeader.json.connection.channel, 'owner:desk');
  assert.equal(viaHeader.json.connection.sessionId, 'settings-ui-desk-1');
  assert.equal(viaHeader.json.connection.ownerId, 'm2-04-settings-owner');
  assert.equal(viaHeader.json.memory.total, 0);
  assert.equal(viaHeader.json.shared.sharedAccessEnabled, false);
  const viaQuery = await request(ui, '/api/view?token=ui-token-one', { token: null });
  assert.equal(viaQuery.status, 200);
  assert.equal(viaQuery.json.ok, true);

  // Unknown actions / wrong methods fail with structured errors, not data leaks.
  const unknown = await action(ui, 'not-an-action');
  assert.equal(unknown.status, 400);
  assert.equal(unknown.json.code, 'INVALID');
  const wrongMethod = await request(ui, '/api/view', { method: 'POST', body: {} });
  assert.equal(wrongMethod.status, 405);
  const notFound = await request(ui, '/api/nope');
  assert.equal(notFound.status, 404);
});

contractTest('M2-04 UI: owner can drive pause/resume/why/DNM/global pause/anchor review/audit/export/disconnect over HTTP', async (t) => {
  const ui = await createSettingsUiServer({ token: 'ui-token-flow', now: () => T0, seedDemo: true });
  t.after(() => ui.close());

  let current = await view(ui);
  assert.equal(current.status, 200);
  assert.equal(current.json.ok, true);
  assert.equal(current.json.counts.records, 2);
  assert.equal(current.json.anchorReview.dueCount, 1);
  const record = current.json.memory.records.find((row) => row.entry === 'curiosity');
  const anchor = current.json.memory.records.find((row) => row.entry === 'anchor');
  assert.ok(record, 'seeded curiosity record');
  assert.ok(anchor, 'seeded anchor record');

  // pause → view shows paused; resume → back.
  let result = await action(ui, 'pause', { recordId: record.id });
  assert.equal(result.status, 200);
  assert.equal(result.json.ok, true);
  assert.equal(result.json.record.paused, true);
  current = await view(ui);
  assert.equal(current.json.counts.paused, 1);
  assert.equal(current.json.memory.records.find((row) => row.id === record.id).paused, true);
  result = await action(ui, 'resume', { recordId: record.id });
  assert.equal(result.status, 200);
  assert.equal(result.json.ok, true);
  assert.equal(result.json.record.paused, false);

  // why remembered returns the provenance chain.
  result = await action(ui, 'why', { recordId: record.id });
  assert.equal(result.status, 200);
  assert.equal(result.json.ok, true);
  assert.ok(result.json.question && result.json.question.id);
  assert.ok(result.json.appraisal && result.json.appraisal.recordId === record.id);

  // DoNotMention add → view lists it and recall/export hide the record; revoke restores.
  result = await action(ui, 'dnm.add', { scope: 'owner:desk', kind: 'term', ref: '猫头鹰' });
  assert.equal(result.status, 200);
  assert.equal(result.json.ok, true);
  const dnmId = result.json.doNotMention.id;
  current = await view(ui);
  assert.ok(current.json.doNotMention.doNotMentions.some((row) => row.id === dnmId && row.activeNow));
  let recalled = await ui.handle.recall({
    sessionId: ui.sessionId, context: ui.context, query: '猫头鹰', topK: 5,
  });
  assert.equal(recalled.ok, true);
  assert.equal(recalled.hits.length, 0);

  result = await action(ui, 'export', { redact: true });
  assert.equal(result.status, 200);
  assert.equal(result.json.ok, true);
  assert.equal(result.json.records.some((row) => row.id === record.id), false);
  assert.ok(result.json.counts.omittedDoNotMention >= 1);
  assert.equal(JSON.stringify(result.json).includes('猫头鹰'), false);

  result = await action(ui, 'dnm.revoke', { id: dnmId });
  assert.equal(result.status, 200);
  assert.equal(result.json.ok, true);
  recalled = await ui.handle.recall({
    sessionId: ui.sessionId, context: ui.context, query: '猫头鹰', topK: 5,
  });
  assert.ok(recalled.hits.some((hit) => hit.record.id === record.id));

  // Global pause via HTTP → view still works, automatic recall is blocked; resume restores.
  result = await action(ui, 'global.pause');
  assert.equal(result.status, 200);
  assert.equal(result.json.ok, true);
  current = await view(ui);
  assert.equal(current.json.connection.globallyPaused, true);
  recalled = await ui.handle.recall({
    sessionId: ui.sessionId, context: ui.context, query: '猫头鹰', topK: 5,
  });
  assert.equal(recalled.ok, false);
  assert.deepEqual(recalled.hits, []);
  result = await action(ui, 'global.resume');
  assert.equal(result.status, 200);
  assert.equal(result.json.ok, true);
  assert.equal((await view(ui)).json.connection.globallyPaused, false);

  // Anchor review: the seeded overdue anchor leaves the due queue after renew.
  result = await action(ui, 'anchor.review', {
    recordId: anchor.id, decision: 'renew', reviewAt: T3,
  });
  assert.equal(result.status, 200);
  assert.equal(result.json.ok, true);
  assert.equal(result.json.decision, 'renew');
  current = await view(ui);
  assert.equal(current.json.anchorReview.dueCount, 0);
  assert.equal(current.json.anchorReview.items.find((row) => row.recordId === anchor.id).reviewAt, T3);
  assert.equal(
    current.json.memory.records.find((row) => row.id === anchor.id).source.anchor.reviewAt,
    T3,
  );

  // Audit filter through the HTTP action (filters are nested to avoid colliding
  // with the command's own top-level `action` field).
  result = await action(ui, 'audit', { filters: { action: 'anchor_reviewed' } });
  assert.equal(result.status, 200);
  assert.equal(result.json.ok, true);
  assert.equal(result.json.total, 1);
  assert.equal(result.json.audits[0].objectId, anchor.id);
  result = await action(ui, 'audit', { filters: { action: 'record_paused' } });
  assert.equal(result.status, 200);
  assert.ok(result.json.total >= 1);
  const badFilter = await action(ui, 'audit', { filters: { since: 'not-a-time' } });
  assert.equal(badFilter.status, 400);
  assert.equal(badFilter.json.code, 'INVALID');

  // Export after all changes returns non-forgotten records and writes its audit.
  result = await action(ui, 'export', { redact: false });
  assert.equal(result.status, 200);
  assert.equal(result.json.ok, true);
  assert.ok(result.json.records.length >= 2);
  result = await action(ui, 'audit', { filters: { action: 'settings_exported' } });
  assert.equal(result.status, 200);
  assert.ok(result.json.total >= 1);

  // Disconnect request (pending) → local owner confirm → the whole UI fails closed.
  result = await action(ui, 'disconnect.request');
  assert.equal(result.status, 200);
  assert.equal(result.json.ok, true);
  assert.equal(result.json.pending, true);
  assert.equal(typeof result.json.requestId, 'string');
  assert.equal((await view(ui)).status, 200, 'pending request does not disable by itself');
  result = await action(ui, 'disconnect.confirm', { requestId: result.json.requestId });
  assert.equal(result.status, 200);
  assert.equal(result.json.ok, true);
  assert.equal(result.json.enabled, false);

  const lockedView = await view(ui);
  assert.equal(lockedView.status, 403);
  assert.equal(lockedView.json.code, 'NOT_OWNER');
  assert.equal(lockedView.json.connection, undefined);
  const lockedAction = await action(ui, 'global.pause');
  assert.equal(lockedAction.status, 403);
  assert.equal(lockedAction.json.code, 'NOT_OWNER');
});

contractTest('M2-04 UI: view/action auth ignores spoofed scope fields and fails closed after release/paused gate', async (t) => {
  const ui = await createSettingsUiServer({ token: 'ui-token-perm', now: () => T0, seedDemo: true });
  t.after(() => ui.close());

  // A body-supplied sessionId/context/channelId cannot switch the owner scope:
  // the server hard-codes the gate-bound owner session.
  let result = await action(ui, 'global.pause', {
    sessionId: 'group-1',
    context: { channelId: 'group:g1' },
    channelId: 'group:g1',
  });
  assert.equal(result.status, 200);
  assert.equal(result.json.ok, true);
  let current = await view(ui);
  assert.equal(current.json.ok, true);
  assert.equal(current.json.connection.sessionId, ui.sessionId);
  assert.equal(current.json.connection.channel, 'owner:desk');
  assert.equal(current.json.connection.globallyPaused, true);
  assert.equal((await action(ui, 'global.resume', { sessionId: 'group-1' })).json.ok, true);

  // Query-string spoofing is ignored the same way.
  const spoofedView = await request(
    ui,
    '/api/view?sessionId=group-1&channelId=group%3Ag1&context=%7B%22channelId%22%3A%22group%3Ag1%22%7D',
  );
  assert.equal(spoofedView.status, 200);
  assert.equal(spoofedView.json.connection.sessionId, ui.sessionId);
  assert.equal(spoofedView.json.connection.channel, 'owner:desk');

  // Release the owner binding: the real Session Gate denies view and actions.
  assert.equal(ui.handle.releaseSession(ui.sessionId).released, true);
  const deniedView = await view(ui);
  assert.equal(deniedView.status, 403);
  assert.equal(deniedView.json.code, 'NOT_OWNER');
  assert.equal(deniedView.json.connection, undefined);
  const deniedAction = await action(ui, 'pause', { recordId: 'any' });
  assert.equal(deniedAction.status, 403);
  assert.equal(deniedAction.json.code, 'NOT_OWNER');
  assert.equal((await action(ui, 'disconnect.confirm', { requestId: 'x' })).status, 403);

  // Rebind via the real gate → view works again. Then descriptor paused → 403.
  assert.equal(ui.handle.bindSession(ui.sessionId, { channelId: 'owner:desk' }).ok, true);
  assert.equal((await view(ui)).status, 200);
  ui.service.setPaused(true);
  assert.equal((await view(ui)).status, 403);
  assert.equal((await action(ui, 'global.pause')).status, 403);
  ui.service.setPaused(false);
  assert.equal((await view(ui)).status, 200);
});

contractTest('M2-04 UI: non-loopback bind requires explicit opt-in, close leaves no listener and no persisted token literal', async (t) => {
  assert.equal(assertHostBindAllowed('127.0.0.1'), true);
  assert.equal(assertHostBindAllowed('localhost'), true);
  assert.equal(assertHostBindAllowed('::1'), true);
  assert.equal(assertHostBindAllowed('0.0.0.0', true), true);
  assert.throws(() => assertHostBindAllowed('0.0.0.0'), /allowNonLoopback/);
  assert.throws(() => assertHostBindAllowed('192.168.1.10'), /allowNonLoopback/);
  await assert.rejects(
    () => createSettingsUiServer({ token: 'host-guard-token', host: '0.0.0.0' }),
    /allowNonLoopback/,
  );
  await assert.rejects(
    () => createSettingsUiServer({ token: 'host-guard-token', host: '192.168.1.10' }),
    /allowNonLoopback/,
  );

  // The default is loopback; after close(), the server really stops listening
  // and requests fail at the transport (no test-port leak).
  const ui = await createSettingsUiServer({ token: 'close-test-token', now: () => T0 });
  assert.equal(ui.host, '127.0.0.1');
  assert.equal((await request(ui, '/api/view')).status, 200);
  await ui.close();
  assert.equal(ui.server.listening, false);
  await assert.rejects(
    () => fetch(ui.baseUrl + '/api/view', { headers: { 'x-settings-token': 'close-test-token' } }),
  );

  // No fixed owner token is persisted in the UI deliverables, and the CLI
  // neither references a tokenised URL nor generates/prints the token.
  const root = new URL('../', import.meta.url);
  const files = [
    'design/m2-04-settings-report.md',
    'README.md',
    'scripts/m2-04-settings-server.mjs',
    'src/ui/settings-server.mjs',
    'src/ui/settings-page.mjs',
  ];
  for (const file of files) {
    const text = readFileSync(new URL(file, root), 'utf8');
    assert.equal(
      /\?token=[A-Za-z0-9_-]{16,}/.test(text),
      false,
      `${file} must not persist a real token literal`,
    );
  }
  const cli = readFileSync(new URL('scripts/m2-04-settings-server.mjs', root), 'utf8');
  assert.equal(cli.includes('urlWithToken'), false, 'CLI must not print the tokenised URL');
  assert.ok(cli.includes('M2_04_SETTINGS_TOKEN'), 'CLI takes the token from the environment');
  assert.ok(cli.includes('--token'), 'CLI also accepts an explicitly supplied token');
});

contractTest('M2-04 UI: safety notices are owner-visible in /api/view and ack/revoke work over HTTP', async (t) => {
  const ui = await createSettingsUiServer({ token: 'ui-safety-token', now: () => T0 });
  t.after(() => ui.close());

  const gist = '楼梯第三级踏板松了，上楼别踩空';
  const created = ui.handle.write({
    sessionId: ui.sessionId,
    context: ui.context,
    action: 'record_anchor',
    request: {
      opKey: 'ui-safety-anchor-1',
      anchorKind: 'safety',
      gist,
      anchorSourceRef: 'owner-msg:ui-safety-1',
      ownerConfirmed: true,
      reviewAt: T3,
    },
  });
  assert.equal(created.ok, true, JSON.stringify(created));
  const recordId = created.recordId;

  const page = await fetch(ui.urlWithToken);
  const html = await page.text();
  assert.ok(html.includes('安全告知'));
  assert.ok(html.includes('data-ui="safety-ack"'));
  assert.ok(html.includes('data-ui="safety-revoke"'));

  let current = await view(ui);
  assert.equal(current.status, 200);
  assert.equal(current.json.ok, true);
  assert.equal(current.json.safetyNotices.total, 1);
  assert.equal(current.json.safetyNotices.pendingCount, 1);
  assert.equal(current.json.counts.pendingSafetyNotices, 1);
  assert.equal(current.json.safetyNotices.notices[0].recordId, recordId);
  assert.equal(current.json.safetyNotices.notices[0].gist, gist);

  let result = await action(ui, 'safety.ack', { noticeId: recordId });
  assert.equal(result.status, 200);
  assert.equal(result.json.ok, true, JSON.stringify(result.json));
  current = await view(ui);
  assert.equal(current.json.safetyNotices.pendingCount, 0);
  assert.equal(current.json.safetyNotices.notices[0].status, 'acknowledged');

  result = await action(ui, 'safety.revoke', { noticeId: recordId });
  assert.equal(result.status, 200);
  assert.equal(result.json.ok, true, JSON.stringify(result.json));
  current = await view(ui);
  assert.equal(current.json.safetyNotices.notices[0].status, 'revoked');
  assert.equal(current.json.safetyNotices.notices[0].canRevoke, false);
  assert.equal(current.json.counts.pendingSafetyNotices, 0);
  assert.equal(current.json.memory.records.some((row) => row.id === recordId), false);

  const bad = await action(ui, 'safety.ack', { noticeId: 'no-such-notice' });
  assert.equal(bad.status, 400);
  assert.equal(bad.json.ok, false);
});
