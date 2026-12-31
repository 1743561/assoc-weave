/**
 * FM-06 / FM-07 / FM-08 regression coverage (2026-12-30 internal review).
 *
 * FM-06: owner memory list pagination/query through the standalone UI and the
 *        DSH settings bridge, including a real inline-page script flow that
 *        finds a record outside the newest 50 and pauses/resumes/why/deletes.
 * FM-07: pending sensitive-card queue + all four owner actions through both
 *        routes, plus auth / descriptor-paused / expiry / duplicate checks.
 * FM-08: first forget, same-opKey replay, new-opKey recheck and process reopen;
 *        an unscanned retry must never be reported as a verified zero.
 *
 * Synthetic records and temporary SQLite files only; no real profile/data.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import vm from 'node:vm';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { openDb } from '../src/storage/sqlite.mjs';
import { Repository } from '../src/storage/repository.mjs';
import { createWriteService } from '../src/services/write-service.mjs';
import { createControlService, CONTROL_AUDIT } from '../src/services/control-service.mjs';
import { createIndexer } from '../src/indexer/indexer.mjs';
import {
  createCleanupService,
  deletionResidualStateKey,
  measureDeletionResidual,
  DELETION_RESIDUAL_STATUS,
} from '../src/services/cleanup-service.mjs';
import { createSettingsUiServer } from '../src/ui/settings-server.mjs';
import { loadAssociativeMemoryContract } from '../src/contract/fish-contract-loader.mjs';
import {
  SETTINGS_UI_PREFIX,
  createSettingsUiHandler,
} from '../src/plugin/settings-ui-bridge.mjs';

const loaded = await loadAssociativeMemoryContract();
const contractTest = (name, fn) => {
  if (loaded) return test(name, fn);
  return test(name, () => assert.fail('M0 contract gate: real fish memory contract module is missing'));
};

const T0 = '2026-12-27T04:00:00.000Z';
const T3 = '2027-01-05T04:00:00.000Z';
const OWNER_DESK = 'owner:desk';

let seq = 0;
function nextId(prefix) {
  seq += 1;
  return `${prefix}_fm678_${seq}`;
}

function ownerReq(extra = {}) {
  return { sessionId: 'desk-1', context: { channelId: OWNER_DESK }, ...extra };
}

function insertManyRecords(ui, count, prefix = 'fm06') {
  const base = Date.parse('2026-01-01T00:00:00.000Z');
  const ids = [];
  for (let index = 0; index < count; index += 1) {
    const id = `${prefix}_rec_${String(index).padStart(3, '0')}`;
    const at = new Date(base + index * 1000).toISOString();
    ui.repository.insertRecord({
      id,
      kind: 'episodic',
      entry: 'curiosity',
      domain: 'self',
      gist: index === 0 ? '旧记录 old-needle 只有一条' : `分页记录 ${index}`,
      herWords: index === 0 ? '旧记录原话 old-needle' : `分页原话 ${index}`,
      confidence: 0.5,
      importance: 0.5,
      storageStrength: 0.5,
      retrievalStrength: 1.0,
      state: 'active',
      validFrom: at,
      lastTouchedAt: at,
      touchCount: 0,
      touchKinds: [],
      sensitivity: 'none',
      scope: OWNER_DESK,
      policyVersion: 'v1.1',
      createdAt: at,
      updatedAt: at,
    });
    ids.push(id);
  }
  return ids;
}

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
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: response.status, json, text };
}

function view(ui, query = '') {
  return request(ui, '/api/view' + (query ? `?${query}` : ''));
}

function action(ui, name, payload = {}) {
  return request(ui, '/api/action', { method: 'POST', body: { ...payload, action: name } });
}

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
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(options.headers ?? {}),
    },
    body,
  });
  const text = await response.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: response.status, json, text };
}

async function waitFor(predicate, label, tries = 600) {
  for (let attempt = 0; attempt < tries; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`timed out waiting for ${label}`);
}

// ---------------------------------------------------------------------------
// FM-06 — pagination + query, standalone route and the actual inline UI script
// ---------------------------------------------------------------------------

contractTest('FM-06 standalone UI: owner can page/search 55 records and the inline page script locates + pauses/resumes/whys/deletes the oldest', async (t) => {
  const ui = await createSettingsUiServer({ token: 'fm06-standalone-token', now: () => T0 });
  t.after(() => ui.close());
  const ids = insertManyRecords(ui, 55, 'fm06s');
  const oldest = ids[0];
  const newest = ids[ids.length - 1];

  let page = await view(ui);
  assert.equal(page.status, 200);
  assert.equal(page.json.ok, true, JSON.stringify(page.json));
  assert.equal(page.json.memory.total, 55);
  assert.equal(page.json.memory.count, 50);
  assert.equal(page.json.memory.limit, 50);
  assert.equal(page.json.memory.offset, 0);
  assert.equal(page.json.memory.query, '');
  assert.equal(page.json.memory.hasMore, true);
  assert.equal(page.json.memory.hasPrevious, false);
  assert.equal(page.json.memory.records.some((row) => row.id === oldest), false);
  assert.equal(page.json.memory.records[0].id, newest);

  const second = await view(ui, 'offset=50&recordLimit=10');
  assert.equal(second.status, 200);
  assert.equal(second.json.memory.total, 55);
  assert.equal(second.json.memory.count, 5);
  assert.equal(second.json.memory.limit, 10);
  assert.equal(second.json.memory.offset, 50);
  assert.equal(second.json.memory.hasMore, false);
  assert.equal(second.json.memory.hasPrevious, true);
  assert.deepEqual(second.json.memory.records.map((row) => row.id), ids.slice(0, 5).reverse());
  assert.equal(second.json.memory.records.at(-1).id, oldest);
  // Repeated pages are byte-for-byte stable (createdAt desc, id asc tie-break).
  const secondAgain = await view(ui, 'offset=50&recordLimit=10');
  assert.deepEqual(secondAgain.json.memory.records.map((row) => row.id), second.json.memory.records.map((row) => row.id));
  const firstHalf = await view(ui, 'offset=0&recordLimit=25');
  const nextHalf = await view(ui, 'offset=25&recordLimit=25');
  assert.equal(new Set([...firstHalf.json.memory.records, ...nextHalf.json.memory.records].map((row) => row.id)).size, 50);

  const searched = await view(ui, 'query=old-needle&offset=0&recordLimit=50');
  assert.equal(searched.status, 200);
  assert.equal(searched.json.memory.total, 1);
  assert.equal(searched.json.memory.count, 1);
  assert.equal(searched.json.memory.query, 'old-needle');
  assert.equal(searched.json.memory.records[0].id, oldest);

  // Limits stay bounded even if the URL asks for everything; `limit` is an alias.
  const capped = await view(ui, 'recordLimit=100000');
  assert.equal(capped.json.memory.limit, 500);
  assert.equal(capped.json.memory.count, 55);
  const alias = await view(ui, 'limit=10');
  assert.equal(alias.json.memory.limit, 10);
  assert.equal(alias.json.memory.count, 10);

  const pageHtml = await (await fetch(ui.urlWithToken)).text();
  for (const marker of [
    'id="memory-query"', 'id="memory-limit"', 'data-ui="memory-search"',
    'data-ui="memory-prev"', 'data-ui="memory-next"', 'id="memory-page"',
  ]) assert.ok(pageHtml.includes(marker), `page must include ${marker}`);

  // Run the real inline script against the real HTTP server with a tiny DOM
  // shim: click search, pause, resume, why and delete for the oldest record.
  const script = pageHtml.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(script, 'inline page script');
  const elements = new Map();
  const makeElement = () => ({
    innerHTML: '', textContent: '', value: '', checked: false, hidden: false, disabled: false,
    classList: { add() {}, remove() {}, contains() { return false; } },
  });
  const document = {
    body: { classList: { add() {}, remove() {} } },
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, makeElement());
      return elements.get(id);
    },
    addEventListener(type, handler) {
      if (type === 'click') clickHandler = handler;
    },
  };
  let clickHandler = null;
  const viewed = [];
  const fetched = [];
  const pageFetch = async (url, init) => {
    fetched.push(url);
    if (url.includes('/api/view')) viewed.push(url);
    return globalThis.fetch(ui.baseUrl + url, init);
  };
  const sandbox = {
    document,
    window: { confirm: () => true, prompt: () => null, location: { search: '' } },
    URLSearchParams,
    fetch: pageFetch,
    setTimeout,
    clearTimeout,
  };
  vm.createContext(sandbox);
  vm.runInContext(script[1], sandbox, { filename: 'associative-memory-settings-page.js' });
  await waitFor(() => (elements.get('memory')?.innerHTML || '').includes(newest), 'initial page render');

  const click = (uiName, id = '') => {
    assert.ok(clickHandler, 'click handler registered');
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

  elements.get('memory-query').value = 'old-needle';
  elements.get('memory-limit').value = '50';
  click('memory-search');
  await waitFor(() => viewed.some((url) => url.includes('query=old-needle'))
    && elements.get('memory').innerHTML.includes(oldest), 'search result render');
  assert.match(viewed.at(-1), /recordLimit=50/);
  assert.match(viewed.at(-1), /offset=0/);

  let before = viewed.length;
  click('pause', oldest);
  await waitFor(() => viewed.length > before
    && elements.get('memory').innerHTML.includes(`data-ui="resume" data-id="${oldest}"`), 'pause via UI');

  before = viewed.length;
  click('resume', oldest);
  await waitFor(() => viewed.length > before
    && elements.get('memory').innerHTML.includes(`data-ui="pause" data-id="${oldest}"`), 'resume via UI');

  before = viewed.length;
  click('why', oldest);
  await waitFor(() => viewed.length > before
    && elements.get('result').textContent.includes(oldest), 'why remembered via UI');

  before = viewed.length;
  click('delete', oldest);
  await waitFor(() => viewed.length > before
    && !elements.get('memory').innerHTML.includes(oldest), 'delete via UI');

  const afterDelete = await view(ui, 'query=old-needle');
  assert.equal(afterDelete.json.memory.total, 0);
  const afterAll = await view(ui, 'offset=0&recordLimit=10');
  assert.equal(afterAll.json.memory.total, 54);
});

contractTest('FM-06 DSH bridge: /api/view forwards only query/offset/recordLimit and old records remain operable', async (t) => {
  const ui = await createSettingsUiServer({ token: 'fm06-bridge-token', now: () => T0 });
  t.after(() => ui.close());
  const ids = insertManyRecords(ui, 55, 'fm06b');
  const oldest = ids[0];
  const { base } = await listen(createSettingsUiHandler({
    listConsumers: () => [{ descriptor: ui.descriptor, handle: ui.handle }],
  }), t);

  let out = await call(base, SETTINGS_UI_PREFIX + '/api/view');
  assert.equal(out.status, 200);
  assert.equal(out.json.memory.total, 55);
  assert.equal(out.json.memory.count, 50);
  assert.equal(out.json.memory.records.some((row) => row.id === oldest), false);

  out = await call(base, SETTINGS_UI_PREFIX + '/api/view?offset=50&recordLimit=10');
  assert.equal(out.status, 200);
  assert.equal(out.json.memory.total, 55);
  assert.equal(out.json.memory.count, 5);
  assert.equal(out.json.memory.offset, 50);
  assert.equal(out.json.memory.limit, 10);
  assert.equal(out.json.memory.records.at(-1).id, oldest);
  out = await call(base, SETTINGS_UI_PREFIX + '/api/view?query=old-needle&offset=0&recordLimit=10');
  assert.equal(out.status, 200);
  assert.equal(out.json.memory.total, 1);
  assert.equal(out.json.memory.count, 1);
  assert.equal(out.json.memory.records[0].id, oldest);

  await call(base, SETTINGS_UI_PREFIX + '/api/action', {
    method: 'POST',
    body: { action: 'pause', recordId: oldest },
  });
  out = await call(base, SETTINGS_UI_PREFIX + '/api/view?query=old-needle&offset=0&recordLimit=50');
  assert.equal(out.json.memory.records[0].paused, true);

  // Spoofed scope fields in the query are still ignored.
  const spoof = await call(base, SETTINGS_UI_PREFIX + '/api/view?sessionId=group-1&channelId=group%3Ag1&query=old-needle');
  assert.equal(spoof.status, 200);
  assert.equal(spoof.json.connection.sessionId, ui.sessionId);
  assert.equal(spoof.json.connection.channel, OWNER_DESK);
  assert.equal(spoof.json.memory.records[0].id, oldest);

  const frame = await call(base, SETTINGS_UI_PREFIX + '/frame');
  assert.ok(frame.text.includes('data-ui="memory-search"'));
  assert.ok(frame.text.includes('data-ui="sensitive-accept"'));
});

// ---------------------------------------------------------------------------
// FM-07 — sensitive-card queue + four actions through both owner routes
// ---------------------------------------------------------------------------

contractTest('FM-07: sensitive-card queue + accept/doNotMention/doNotRemember/delete work through owner routes; auth/paused/expired/duplicate fail closed', async (t) => {
  const clock = { now: T0 };
  const ui = await createSettingsUiServer({ token: 'fm07-token', now: () => clock.now });
  t.after(() => ui.close());
  const { base } = await listen(createSettingsUiHandler({
    listConsumers: () => [{ descriptor: ui.descriptor, handle: ui.handle }],
  }), t);

  const stage = (key, gist) => {
    const staged = ui.handle.write({
      sessionId: ui.sessionId,
      context: ui.context,
      action: 'record_anchor',
      request: {
        opKey: `fm07-${key}`,
        anchorKind: 'safety',
        gist,
        anchorSourceRef: `fm07-src-${key}`,
        ownerConfirmed: true,
        reviewAt: T3,
      },
    });
    assert.equal(staged.ok, true, JSON.stringify(staged));
    assert.equal(staged.pending, true, JSON.stringify(staged));
    assert.equal(typeof staged.cardId, 'string');
    return staged.cardId;
  };

  const cardAccept = stage('accept', '主人对青霉素过敏，需要随身带药 【FM07-接受】');
  const cardReplay = stage('replay', '主人对海鲜过敏，需要随身带药 【FM07-重放】');
  const cardDnm = stage('dnm', '主人对花粉过敏，需要随身带药 【FM07-别提】');
  const cardDnmr = stage('dnmr', '主人最近总是焦虑失眠，需要关注情绪 【FM07-别记】');
  const cardDelete = stage('delete', '主人对乳糖过敏，需要随身带药 【FM07-删除】');

  const pageHtml = await (await fetch(ui.urlWithToken)).text();
  for (const marker of [
    '敏感卡待确认', 'id="sensitive-cards"', 'data-ui="sensitive-accept"',
    'data-ui="sensitive-dnm"', 'data-ui="sensitive-dnmr"', 'data-ui="sensitive-delete"',
  ]) assert.ok(pageHtml.includes(marker), `page must include ${marker}`);

  let v = await view(ui);
  assert.equal(v.status, 200);
  assert.equal(v.json.counts.pendingSensitiveCards, 5);
  assert.equal(v.json.sensitiveCards.available, true);
  assert.equal(v.json.sensitiveCards.total, 5);
  assert.equal(v.json.sensitiveCards.cards.length, 5);
  assert.deepEqual(
    v.json.sensitiveCards.cards.map((card) => card.id).sort(),
    [cardAccept, cardReplay, cardDnm, cardDnmr, cardDelete].sort(),
  );
  assert.ok(v.json.sensitiveCards.cards.every((card) => card.status === 'pending'));
  assert.ok(v.json.sensitiveCards.cards.every((card) => !('writeRequest' in card)));

  // 1) accept via the standalone owner route.
  let result = await action(ui, 'sensitive.accept', { cardId: cardAccept });
  assert.equal(result.status, 200, result.text);
  assert.equal(result.json.ok, true);
  assert.equal(result.json.status, 'accepted');
  assert.equal(typeof result.json.recordId, 'string');
  const acceptedRecordId = result.json.recordId;

  // Duplicate confirmation (new UI click -> new opKey) is closed, no second record.
  const duplicate = await action(ui, 'sensitive.accept', { cardId: cardAccept });
  assert.equal(duplicate.status, 400);
  assert.equal(duplicate.json.ok, false);
  assert.equal(duplicate.json.code, 'CARD_SETTLED');
  assert.equal(duplicate.json.status, 'accepted');

  // 2) explicit same-opKey replay is idempotent: one write, second result says replayed.
  const replayBody = { action: 'sensitive.accept', cardId: cardReplay, opKey: 'fm07-http-accept-replay' };
  const replay1 = await call(base, SETTINGS_UI_PREFIX + '/api/action', { method: 'POST', body: replayBody });
  assert.equal(replay1.status, 200, replay1.text);
  assert.equal(replay1.json.ok, true);
  assert.equal(replay1.json.replayed, false);
  const replay2 = await call(base, SETTINGS_UI_PREFIX + '/api/action', { method: 'POST', body: replayBody });
  assert.equal(replay2.status, 200, replay2.text);
  assert.equal(replay2.json.ok, true);
  assert.equal(replay2.json.replayed, true);
  assert.equal(replay2.json.recordId, replay1.json.recordId);

  // 3) doNotMention via DSH bridge: record exists but is hard-filtered.
  result = await call(base, SETTINGS_UI_PREFIX + '/api/action', {
    method: 'POST', body: { action: 'sensitive.doNotMention', cardId: cardDnm },
  });
  assert.equal(result.status, 200, result.text);
  assert.equal(result.json.ok, true);
  assert.equal(result.json.status, 'do_not_mention');
  assert.equal(typeof result.json.recordId, 'string');
  assert.equal(typeof result.json.doNotMentionId, 'string');
  const dnmRecordId = result.json.recordId;
  assert.equal(await ui.handle.read({ sessionId: ui.sessionId, context: ui.context, id: dnmRecordId }), null);
  assert.ok(ui.settings.listDoNotMentions(ui.owner).doNotMentions
    .some((row) => row.id === result.json.doNotMentionId && row.target.ref === dnmRecordId && row.activeNow));

  // 4) doNotRemember via the standalone route: no record written.
  result = await action(ui, 'sensitive.doNotRemember', { cardId: cardDnmr });
  assert.equal(result.status, 200, result.text);
  assert.equal(result.json.ok, true);
  assert.equal(result.json.status, 'do_not_remember');
  assert.equal(result.json.recordId, null);

  // 5) delete via DSH bridge: no record written, draft discarded.
  result = await call(base, SETTINGS_UI_PREFIX + '/api/action', {
    method: 'POST', body: { action: 'sensitive.delete', cardId: cardDelete },
  });
  assert.equal(result.status, 200, result.text);
  assert.equal(result.json.ok, true);
  assert.equal(result.json.status, 'deleted');
  assert.equal(result.json.recordId, null);

  v = await view(ui);
  assert.equal(v.json.counts.pendingSensitiveCards, 0);
  assert.equal(v.json.sensitiveCards.total, 0);
  assert.equal(v.json.sensitiveCards.cards.length, 0);
  assert.equal(ui.settings.list(ui.owner).total, 3, 'accept, accept-replay and doNotMention wrote one record each');
  assert.equal(ui.settings.listSensitiveCards({ ...ui.owner, status: 'do_not_remember' }).count, 1);
  assert.equal(ui.settings.listSensitiveCards({ ...ui.owner, status: 'deleted' }).count, 1);
  assert.equal(ui.settings.listSensitiveCards({ ...ui.owner, status: 'do_not_mention' }).count, 1);
  assert.equal(ui.settings.listSensitiveCards({ ...ui.owner, status: 'accepted' }).count, 2);

  // 6) expiry: queue stops showing it; accept refuses CARD_EXPIRED and scrubs draft.
  const cardExpired = stage('expired', '主人对芒果过敏，需要随身带药 【FM07-过期】');
  v = await view(ui);
  assert.equal(v.json.sensitiveCards.total, 1);
  assert.equal(v.json.sensitiveCards.cards[0].id, cardExpired);
  clock.now = new Date(Date.parse(T0) + 25 * 60 * 60 * 1000).toISOString();
  // Resolve before another list could lazily expire it: the owner action itself
  // must return CARD_EXPIRED, not write the stale draft.
  result = await action(ui, 'sensitive.accept', { cardId: cardExpired });
  assert.equal(result.status, 400, result.text);
  assert.equal(result.json.ok, false);
  // The owner-scoped control preflight lists cards (lazy TTL) before resolve,
  // so an already-expired card comes back as CARD_SETTLED with status expired
  // (the card service itself returns CARD_EXPIRED for a direct pending lookup).
  assert.ok(['CARD_SETTLED', 'CARD_EXPIRED'].includes(result.json.code), result.text);
  assert.equal(result.json.status, 'expired');
  v = await view(ui);
  assert.equal(v.status, 200);
  assert.equal(v.json.counts.pendingSensitiveCards, 0);
  assert.equal(v.json.sensitiveCards.total, 0);
  assert.equal(ui.settings.listSensitiveCards({ ...ui.owner, status: 'expired' }).count, 1);
  assert.equal(JSON.stringify(ui.repository.listMeta()).includes('FM07-过期'), false);

  // 7) auth: released owner session and descriptor paused both close all routes.
  assert.equal(ui.handle.releaseSession(ui.sessionId).released, true);
  assert.equal((await view(ui)).status, 403);
  const deniedAction = await action(ui, 'sensitive.accept', { cardId: cardExpired });
  assert.equal(deniedAction.status, 403);
  assert.equal(deniedAction.json.code, 'NOT_OWNER');
  assert.equal(ui.handle.bindSession(ui.sessionId, { channelId: OWNER_DESK }).ok, true);
  assert.equal((await view(ui)).status, 200);

  ui.service.setPaused(true);
  assert.equal((await view(ui)).status, 403);
  const pausedAction = await action(ui, 'sensitive.doNotRemember', { cardId: cardExpired });
  assert.equal(pausedAction.status, 403);
  assert.equal(pausedAction.json.code, 'NOT_OWNER');
  ui.service.setPaused(false);
  assert.equal((await view(ui)).status, 200);
  assert.equal(acceptedRecordId.length > 0, true);
});

// ---------------------------------------------------------------------------
// FM-08 — an unscanned retry is never a verified zero
// ---------------------------------------------------------------------------

const FM08_NOW = '2026-12-27T04:00:00.000Z';
const FM08_GIST = '渡鸦能记住人脸，实验记录持续数年 【FM08-正文甲】';
const FM08_WORDS = '原来能记好几年，不过实验只有 12 只鸟 【FM08-原话乙】';

function createFm08Harness(t, file = false) {
  let dir = null;
  let dbPath = null;
  if (file) {
    dir = mkdtempSync(path.join(os.tmpdir(), 'associative-memory-fm08-'));
    dbPath = path.join(dir, 'memory.sqlite');
  }
  let db = openDb(dbPath ?? ':memory:');
  let repo = new Repository(db, { now: () => FM08_NOW });
  const buildServices = () => {
    const write = createWriteService({ store: repo, now: () => FM08_NOW, newId: nextId });
    const indexer = createIndexer({ repository: repo, db, now: () => FM08_NOW });
    const control = createControlService({
      store: repo,
      now: () => FM08_NOW,
      newId: nextId,
      sensitiveCards: write.sensitiveCards,
    });
    const cleanup = createCleanupService({
      store: repo, indexer, now: () => FM08_NOW, newId: nextId,
    });
    return { write, indexer, control, cleanup };
  };
  let svc = buildServices();
  const h = {
    get db() { return db; },
    get repo() { return repo; },
    get control() { return svc.control; },
    get cleanup() { return svc.cleanup; },
    reopen() {
      repo.close();
      db = openDb(dbPath);
      repo = new Repository(db, { now: () => FM08_NOW });
      svc = buildServices();
      return h;
    },
  };
  t.after(() => {
    try { repo.close(); } catch { /* already closed */ }
    if (dir !== null) rmSync(dir, { recursive: true, force: true });
  });
  return h;
}

function insertFm08Record(repo, id) {
  repo.insertRecord({
    id,
    kind: 'episodic',
    entry: 'curiosity',
    domain: 'self',
    gist: FM08_GIST,
    herWords: FM08_WORDS,
    confidence: 0.5,
    importance: 0.5,
    storageStrength: 0.5,
    retrievalStrength: 1.0,
    state: 'active',
    validFrom: FM08_NOW,
    lastTouchedAt: FM08_NOW,
    touchCount: 0,
    touchKinds: [],
    sensitivity: 'none',
    scope: OWNER_DESK,
    policyVersion: 'v1.1',
    createdAt: FM08_NOW,
    updatedAt: FM08_NOW,
  });
}

contractTest('FM-08: first delete, same-key replay, new-key recheck and process reopen report residual honestly (never a false 0)', (t) => {
  const h = createFm08Harness(t, true);
  const recordId = 'fm08_record_1';
  insertFm08Record(h.repo, recordId);
  // A synthetic leftover copy in am_meta (same shape as an old sensitive draft).
  h.repo.setMeta('fm08.leak', JSON.stringify({ note: FM08_GIST }));

  const first = h.control.deleteRecord(ownerReq({ opKey: 'fm08-forget-1', recordId }));
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(first.changed, true);
  assert.equal(first.completeScan, true);
  assert.equal(first.deletion_residual, 1, 'the full scan sees the am_meta copy');
  assert.equal(first.deletion_residual_status, DELETION_RESIDUAL_STATUS.COMPLETE_SCAN_RESIDUAL);

  // Same opKey is still an idempotent replay of the first receipt.
  const sameKey = h.control.deleteRecord(ownerReq({ opKey: 'fm08-forget-1', recordId }));
  assert.equal(sameKey.ok, true);
  assert.equal(sameKey.replayed, true);
  assert.equal(sameKey.deletion_residual, 1);
  assert.equal(sameKey.deletion_residual_status, DELETION_RESIDUAL_STATUS.COMPLETE_SCAN_RESIDUAL);

  // New opKey, body already scrubbed: no text basis, so it must NOT claim 0.
  const newKey = h.control.deleteRecord(ownerReq({ opKey: 'fm08-forget-2', recordId }));
  assert.equal(newKey.ok, true, JSON.stringify(newKey));
  assert.equal(newKey.changed, false);
  assert.equal(newKey.completeScan, false);
  assert.equal(newKey.deletion_residual, 1, 'the unresolved residual is still reported');
  assert.equal(newKey.deletion_residual_status, DELETION_RESIDUAL_STATUS.PREVIOUS_SCAN_RESIDUAL);

  // Structural-only/body-free diagnostics also refuse to look clean.
  const stateRaw = h.repo.getMeta(deletionResidualStateKey(recordId));
  assert.equal(typeof stateRaw, 'string');
  assert.equal(stateRaw.includes(FM08_GIST), false, 'disposition state must not re-store the body');
  assert.equal(stateRaw.includes(FM08_WORDS), false);
  const noBody = h.cleanup.deletionResidual(recordId);
  assert.equal(noBody.bodyScanned, false);
  assert.equal(noBody.completeScan, false);
  assert.equal(noBody.residual, 1);
  assert.equal(noBody.deletion_residual_status, DELETION_RESIDUAL_STATUS.PREVIOUS_SCAN_RESIDUAL);
  const measureNoBody = measureDeletionResidual(h.repo, recordId, {});
  assert.equal(measureNoBody.bodyScanned, false);
  assert.notEqual(measureNoBody.residual, 0);

  // Explicit body text still finds the actual leftover.
  const withBody = h.cleanup.deletionResidual(recordId, { bodyTexts: [FM08_GIST, FM08_WORDS] });
  assert.equal(withBody.bodyScanned, true);
  assert.equal(withBody.residual, 1);
  assert.equal(withBody.checks.meta, 1);
  assert.equal(h.repo.findAudits({ action: CONTROL_AUDIT.RECORD_FORGOTTEN }).length, 1);
  assert.equal(h.repo.findRecords({}).length, 1);

  // Process restart: both the same-key receipt and the unresolved disposition
  // state survive; a fresh new-opKey retry still reports the residual.
  h.reopen();
  const afterRestartSame = h.control.deleteRecord(ownerReq({ opKey: 'fm08-forget-1', recordId }));
  assert.equal(afterRestartSame.ok, true);
  assert.equal(afterRestartSame.replayed, true);
  assert.equal(afterRestartSame.deletion_residual, 1);
  const afterRestartNew = h.control.deleteRecord(ownerReq({ opKey: 'fm08-forget-3', recordId }));
  assert.equal(afterRestartNew.ok, true, JSON.stringify(afterRestartNew));
  assert.equal(afterRestartNew.changed, false);
  assert.equal(afterRestartNew.completeScan, false);
  assert.equal(afterRestartNew.deletion_residual, 1);
  assert.equal(afterRestartNew.deletion_residual_status, DELETION_RESIDUAL_STATUS.PREVIOUS_SCAN_RESIDUAL);
  assert.equal(h.cleanup.deletionResidual(recordId, { bodyTexts: [FM08_GIST, FM08_WORDS] }).residual, 1);
  assert.equal(h.repo.findAudits({ action: CONTROL_AUDIT.RECORD_FORGOTTEN }).length, 1);
});

contractTest('FM-08: a clean first delete is a complete scan zero; new-key recheck without the body is unverified (null), not 0', (t) => {
  const h = createFm08Harness(t, false);
  const recordId = 'fm08_record_clean';
  insertFm08Record(h.repo, recordId);

  const first = h.control.deleteRecord(ownerReq({ opKey: 'fm08-clean-1', recordId }));
  assert.equal(first.ok, true);
  assert.equal(first.completeScan, true);
  assert.equal(first.deletion_residual, 0);
  assert.equal(first.deletion_residual_status, DELETION_RESIDUAL_STATUS.COMPLETE_SCAN_ZERO);

  const retry = h.control.deleteRecord(ownerReq({ opKey: 'fm08-clean-2', recordId }));
  assert.equal(retry.ok, true);
  assert.equal(retry.changed, false);
  assert.equal(retry.completeScan, false);
  assert.equal(retry.deletion_residual, null);
  assert.equal(retry.deletion_residual_status, DELETION_RESIDUAL_STATUS.UNVERIFIED_NO_BODY);

  const diagnostic = h.cleanup.deletionResidual(recordId);
  assert.equal(diagnostic.bodyScanned, false);
  assert.equal(diagnostic.completeScan, false);
  assert.equal(diagnostic.residual, null);
  assert.equal(diagnostic.deletion_residual_status, DELETION_RESIDUAL_STATUS.UNVERIFIED_NO_BODY);
});
