import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';

import { renderSettingsPage, SETTINGS_PAGE_TITLE } from '../src/ui/settings-page.mjs';
import { settingsViewParams } from '../src/ui/settings-view-params.mjs';
import { createSettingsUiServer } from '../src/ui/settings-server.mjs';
import { loadAssocWeaveContract } from '../src/contract/fish-contract-loader.mjs';

const loaded = await loadAssocWeaveContract();
const contractTest = loaded ? test : (name, fn) => test(name, { skip: 'real fish memory contract missing' }, fn);
const T0 = '2026-12-27T04:00:00.000Z';

function makeElement() {
  const attributes = new Map();
  return {
    innerHTML: '', textContent: '', value: '', checked: false, hidden: false, disabled: false, open: false,
    classList: { add() {}, remove() {}, contains() { return false; } },
    setAttribute(name, value) { attributes.set(name, String(value)); },
    getAttribute(name) { return attributes.has(name) ? attributes.get(name) : null; },
    removeAttribute(name) { attributes.delete(name); },
    addEventListener() {},
    showModal() { this.open = true; },
    close() { this.open = false; },
    querySelector() { return null; },
  };
}

/**
 * Minimal DOM shim for the inline page script. It intentionally implements
 * only what the script calls, so this stays dependency-free.
 */
function bootPage(html, pageFetch, { hash = '', modal = false } = {}) {
  const script = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(script, 'page must carry one inline script');
  const elements = new Map();
  const element = (id) => {
    if (!elements.has(id)) elements.set(id, makeElement());
    return elements.get(id);
  };
  let clickHandler = null;
  const windowListeners = new Map();
  const document = {
    body: { classList: { add() {}, remove() {}, contains() { return false; } } },
    getElementById: element,
    addEventListener(type, handler) { if (type === 'click') clickHandler = handler; },
  };
  if (modal) document.querySelector = () => ({});
  const window = {
    confirm: () => true,
    prompt: () => null,
    location: { search: '', hash },
    addEventListener(type, handler) {
      if (!windowListeners.has(type)) windowListeners.set(type, []);
      windowListeners.get(type).push(handler);
    },
    sessionStorage: { getItem() { return null; }, setItem() {}, removeItem() {} },
  };
  const sandbox = { document, window, URLSearchParams, fetch: pageFetch, setTimeout, clearTimeout, Blob, URL, Date };
  vm.createContext(sandbox);
  vm.runInContext(script[1], sandbox, { filename: 'assoc-weave-settings-page.js' });
  const click = (uiName, id = '') => {
    assert.equal(typeof clickHandler, 'function', 'click handler registered');
    clickHandler({
      preventDefault() {},
      target: {
        getAttribute(name) {
          if (name === 'data-ui') return uiName;
          if (name === 'data-id') return id;
          return null;
        },
        closest() { return this; },
      },
    });
  };
  const emitWindow = (type) => {
    for (const handler of windowListeners.get(type) || []) handler({ type });
  };
  return { elements, element, click, window, emitWindow };
}

async function waitFor(predicate, label, tries = 300) {
  for (let attempt = 0; attempt < tries; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`timed out waiting for ${label}`);
}

function jsonResponse(status, body) {
  return Promise.resolve({ ok: status >= 200 && status < 300, status, json: async () => body });
}

test('settings UI redesign: five hash-routed groups, semantic controls, responsive/a11y hooks', () => {
  const html = renderSettingsPage({ token: 'fixture-token' });
  assert.equal(SETTINGS_PAGE_TITLE, 'AssocWeave · 主人设置与审计');
  for (const group of ['sensitive', 'overview', 'memory', 'privacy', 'audit']) {
    assert.ok(html.includes('data-nav="' + group + '"'), 'nav ' + group);
    assert.ok(html.includes('id="panel-' + group + '"'), 'panel ' + group);
  }
  for (const marker of [
    'aria-label="控制台分区"', 'id="summary-records"', 'id="summary-pending"', 'id="conn-badge"',
    'id="load-error"', 'data-ui="retry-view"', 'id="loading-state"', 'aria-busy',
    'id="confirm-dialog"', 'aria-modal', 'role="alert"', 'id="why-dialog"',
    'class="data-table"', 'data-label="记忆"', 'data-label="动作"', '@media (max-width: 760px)',
    ':focus-visible', 'min-height:44px', 'prefers-reduced-motion', 'skip-link',
    'auditAction', 'auditOffset', 'auditQuery', 'id="audit-query"', 'sensitive-accept', 'safety-ack', 'why-close',
  ]) assert.ok(html.includes(marker), 'page must include ' + marker);
  for (const oldLabel of ['连接状态', '数据路径', 'shared 限制', '记忆清单', 'DoNotMention', '全局暂停',
    'anchor 复核队列', '安全告知', '审计记录', '导出', '断开连接', '为什么记得']) {
    assert.ok(html.includes(oldLabel), 'legacy label ' + oldLabel);
  }
  assert.equal(html.includes('src="http'), false, 'no external scripts');
  assert.equal(/\bbody\.locked\s+main\s*\{[^}]*display\s*:\s*none/.test(html), false, 'a load failure must not hide main');
});

test('settings UI redesign: sensitive card queue is the first nav tab, first panel, and default render', () => {
  const html = renderSettingsPage({ token: 'fixture-token' });
  const navOrder = ['sensitive', 'overview', 'memory', 'privacy', 'audit'];
  let previousNav = -1;
  let previousPanel = -1;
  for (const group of navOrder) {
    const nav = html.indexOf('data-nav="' + group + '"');
    const panel = html.indexOf('id="panel-' + group + '"');
    assert.ok(nav > previousNav, 'nav order: ' + group);
    assert.ok(panel > previousPanel, 'document panel order: ' + group);
    previousNav = nav;
    previousPanel = panel;
  }
  const sensitiveMarkup = html.indexOf('id="sensitive-cards"');
  assert.ok(sensitiveMarkup > html.indexOf('id="panel-sensitive"'));
  assert.ok(sensitiveMarkup < html.indexOf('id="panel-overview"'), 'sensitive card content precedes every other panel');
  assert.ok(html.indexOf('id="panel-sensitive"') < html.indexOf('id="panel-memory"'));

  const { elements } = bootPage(html, () => new Promise(() => {}));
  assert.equal(elements.get('panel-sensitive').hidden, false, 'sensitive queue renders on first open');
  for (const group of ['overview', 'memory', 'privacy', 'audit']) {
    assert.equal(elements.get('panel-' + group).hidden, true, group + ' starts hidden');
  }
  assert.equal(elements.get('nav-sensitive').getAttribute('aria-current'), 'page');
  assert.equal(elements.get('nav-overview').getAttribute('aria-current'), null);
});

test('settings UI redesign: #privacy deep link selects only the privacy panel', () => {
  const html = renderSettingsPage({ token: 'fixture-token' });
  const { elements } = bootPage(html, () => new Promise(() => {}), { hash: '#privacy' });
  assert.equal(elements.get('panel-privacy').hidden, false);
  assert.equal(elements.get('panel-sensitive').hidden, true);
  assert.equal(elements.get('panel-overview').hidden, true);
  assert.equal(elements.get('panel-memory').hidden, true);
  assert.equal(elements.get('panel-audit').hidden, true);
  assert.equal(elements.get('nav-privacy').getAttribute('aria-current'), 'page');
  assert.equal(elements.get('nav-overview').getAttribute('aria-current'), null);
});

test('settings UI redesign: skip-link #main and unknown hashes never switch the active tab', () => {
  const html = renderSettingsPage({ token: 'fixture-token' });
  const { elements, window, emitWindow } = bootPage(html, () => new Promise(() => {}), { hash: '#memory' });
  assert.equal(elements.get('panel-memory').hidden, false);
  window.location.hash = '#main';
  emitWindow('hashchange');
  assert.equal(elements.get('panel-memory').hidden, false, 'skip-link must keep the current panel');
  assert.equal(elements.get('panel-overview').hidden, true);
  assert.equal(elements.get('nav-memory').getAttribute('aria-current'), 'page');
  window.location.hash = '#not-a-tab';
  emitWindow('hashchange');
  assert.equal(elements.get('panel-memory').hidden, false, 'unknown hash must not fall back to overview');
  window.location.hash = '#audit';
  emitWindow('hashchange');
  assert.equal(elements.get('panel-audit').hidden, false, 'a real tab hash still switches');
  assert.equal(elements.get('panel-memory').hidden, true);
});

test('settings UI redesign: failed /api/view shows retryable banner and can recover without reload', async () => {
  const ui = await createSettingsUiServer({ databasePath: ':memory:', token: 'redesign-retry', seedDemo: true, now: () => T0 });
  try {
    const html = await (await fetch(ui.urlWithToken)).text();
    let fail = true;
    const pageFetch = (url, init) => fail
      ? jsonResponse(503, { ok: false, code: 'UNAVAILABLE', detail: 'fixture outage' })
      : globalThis.fetch(ui.baseUrl + url, init);
    const { elements, click } = bootPage(html, pageFetch, { modal: true });
    await waitFor(() => elements.get('load-error')?.hidden === false, 'initial load error banner');
    assert.match(elements.get('load-error-text').textContent, /UNAVAILABLE|暂时不可用/);
    assert.equal(elements.get('panel-sensitive').hidden, false, 'the first panel remains navigable');
    fail = false;
    click('retry-view');
    await waitFor(() => (elements.get('memory')?.innerHTML || '').includes('猫头鹰'), 'retry loads the seeded view');
    assert.equal(elements.get('load-error').hidden, true);
    assert.equal(elements.get('summary-records').textContent, '2');
  } finally {
    await ui.close();
  }
});

contractTest('settings UI redesign: destructive pause/delete dialogs include record context before any request', async (t) => {
  const ui = await createSettingsUiServer({ databasePath: ':memory:', token: 'redesign-confirm', seedDemo: true, now: () => T0 });
  t.after(() => ui.close());
  const html = await (await fetch(ui.urlWithToken)).text();
  const viewed = [];
  const pageFetch = (url, init) => {
    if (url.includes('/api/view')) viewed.push(url);
    return globalThis.fetch(ui.baseUrl + url, init);
  };
  const { elements, click } = bootPage(html, pageFetch, { modal: true });
  await waitFor(() => (elements.get('memory')?.innerHTML || '').includes('data-record='), 'seeded memory render');
  const recordId = /data-record="([^"]+)"/.exec(elements.get('memory').innerHTML)[1];
  const beforeViews = viewed.length;
  click('pause', recordId);
  assert.match(elements.get('confirm-title').textContent, /暂停/);
  assert.ok(elements.get('confirm-body').innerHTML.includes(recordId), 'pause dialog names the record');
  assert.match(elements.get('confirm-body').innerHTML, /不会删除|仍会保留|直到你点/);
  assert.equal(elements.get('confirm-dialog').open, true);
  click('confirm-cancel');
  assert.equal(elements.get('confirm-dialog').open, false);
  click('delete', recordId);
  assert.match(elements.get('confirm-title').textContent, /永久删除/);
  assert.ok(elements.get('confirm-body').innerHTML.includes(recordId));
  assert.match(elements.get('confirm-body').innerHTML, /tombstone|不可恢复/);
  click('confirm-cancel');
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(viewed.length, beforeViews, 'cancel must not call any API');
});

contractTest('settings UI redesign: audit filter reload keeps conditions and is not overwritten by the unfiltered view', async (t) => {
  const ui = await createSettingsUiServer({ databasePath: ':memory:', token: 'redesign-audit', seedDemo: true, now: () => T0 });
  t.after(() => ui.close());
  const html = await (await fetch(ui.urlWithToken)).text();
  const viewed = [];
  const pageFetch = (url, init) => {
    if (url.includes('/api/view')) viewed.push(url);
    return globalThis.fetch(ui.baseUrl + url, init);
  };
  const { elements, click } = bootPage(html, pageFetch, { modal: true });
  await waitFor(() => (elements.get('memory')?.innerHTML || '').includes('data-record='), 'seeded view render');
  const expected = await (await fetch(ui.baseUrl + '/api/view?auditAction=record_created', {
    headers: { 'x-settings-token': ui.token },
  })).json();
  elements.get('audit-action').value = 'record_created';
  click('audit-filter');
  await waitFor(() => viewed.at(-1)?.includes('auditAction=record_created')
    && !(elements.get('audit')?.innerHTML || '').includes('question_opened')
    && (elements.get('audit')?.innerHTML || '').includes('record_created'), 'filtered audit render');
  assert.ok(elements.get('audit-page').textContent.includes('共 ' + expected.audit.total + ' 条'));
  assert.equal(viewed.at(-1).includes('auditOffset=0'), true);
  click('refresh');
  await waitFor(() => viewed.at(-1)?.includes('auditAction=record_created')
    && viewed.length >= 3, 'filter survives refresh');
  assert.equal(viewed.at(-1).includes('auditOffset=0'), true);
  click('audit-clear');
  await waitFor(() => !viewed.at(-1).includes('auditAction='), 'clear removes audit filter');
  await waitFor(() => (elements.get('audit')?.innerHTML || '').includes('question_opened'), 'unfiltered audits return');
  elements.get('audit-query').value = 'record_created';
  click('audit-filter');
  await waitFor(() => viewed.at(-1)?.includes('auditQuery=record_created')
    && !(elements.get('audit')?.innerHTML || '').includes('question_opened'), 'independent audit query render');
  assert.equal(viewed.at(-1).includes('?query=record_created') || viewed.at(-1).includes('&query=record_created'), false);
});

contractTest('settings UI redesign: memory query never filters audits; auditQuery is independent', async (t) => {
  const ui = await createSettingsUiServer({ databasePath: ':memory:', token: 'redesign-query', seedDemo: true, now: () => T0 });
  t.after(() => ui.close());
  const get = async (query) => (await fetch(ui.baseUrl + '/api/view?' + query, {
    headers: { 'x-settings-token': ui.token },
  })).json();
  const all = await get('auditLimit=20&auditOffset=0');
  const memoryOnly = await get('query=' + encodeURIComponent('猫头鹰') + '&auditLimit=20&auditOffset=0');
  assert.ok(memoryOnly.memory.total >= 1, 'memory query still filters memories');
  assert.ok(memoryOnly.memory.total < all.memory.total, 'memory fixture query is selective');
  assert.equal(memoryOnly.audit.total, all.audit.total, 'memory search must not shrink audits');
  assert.equal(memoryOnly.audit.audits.length, all.audit.audits.length);
  const auditOnly = await get('auditQuery=record_created&auditLimit=20&auditOffset=0');
  assert.equal(auditOnly.memory.total, all.memory.total, 'audit query must not filter memories');
  assert.ok(auditOnly.audit.total >= 1);
  assert.ok(auditOnly.audit.audits.every((row) => row.action === 'record_created'));
  const both = await get('query=' + encodeURIComponent('猫头鹰') + '&auditQuery=record_created&auditLimit=20&auditOffset=0');
  assert.equal(both.memory.total, memoryOnly.memory.total);
  assert.equal(both.audit.total, auditOnly.audit.total);
});

contractTest('settings UI redesign: audit view filters/pagination are forwarded independently from memory paging', async (t) => {
  const ui = await createSettingsUiServer({ databasePath: ':memory:', token: 'redesign-view', seedDemo: true, now: () => T0 });
  t.after(() => ui.close());
  const get = async (query) => (await fetch(ui.baseUrl + '/api/view?' + query, {
    headers: { 'x-settings-token': ui.token },
  })).json();
  const mixed = await get('recordLimit=1&offset=1&auditLimit=2&auditOffset=0');
  assert.equal(mixed.memory.offset, 1);
  assert.equal(mixed.memory.count, 1);
  assert.equal(mixed.audit.offset, 0, 'memory offset must not move the audit page');
  assert.equal(mixed.audit.limit, 2);
  assert.equal(mixed.audit.count, 2);
  const filtered = await get('auditAction=record_created&auditLimit=20&auditOffset=0');
  assert.equal(filtered.ok, true);
  assert.ok(filtered.audit.total >= 1);
  assert.ok(filtered.audit.audits.every((row) => row.action === 'record_created'));
  const page2 = await get('auditLimit=1&auditOffset=1');
  assert.equal(page2.audit.offset, 1);
  assert.equal(page2.audit.count, 1);
  assert.ok(page2.audit.total >= 2);
});

test('settings UI redesign: audit view params are whitelisted and aliased without leaking scope fields', () => {
  const params = settingsViewParams(new URLSearchParams(
    'auditAction=record_paused&auditSince=2027-01-01T00:00:00Z&auditLimit=10&auditOffset=20&sessionId=spoof&channelId=group%3Ag1',
  ));
  assert.deepEqual(params, {
    action: 'record_paused',
    since: '2027-01-01T00:00:00Z',
    auditLimit: '10',
    auditOffset: '20',
  });
  assert.deepEqual(settingsViewParams(new URLSearchParams('query=memory-term&auditQuery=audit-term')), {
    query: 'memory-term',
    auditQuery: 'audit-term',
  });
});
