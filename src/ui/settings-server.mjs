/**
 * M2-04 — standalone local owner settings / audit HTTP UI.
 *
 * Why this exists: the running DSH Web GUI has a live `settings.section`
 * Client slot, but contributing to it requires installing a DSH bundle via
 * `plugin_manager` (this session's plugin-management escalation was denied)
 * and, more importantly, the real fish memory provider is not registered in
 * the DSH host in this sandbox (default stays native). The settings-service
 * lives per `createAssociativeMemoryProvider()` handle. This server is therefore the
 * explicitly allowed fallback: a real, accessible local page backed by a real
 * Repository + createAssociativeMemoryProvider handle + handle.internal.settings.
 *
 *   node scripts/m2-04-settings-server.mjs --db <sqlite path> --port 64300
 *   → prints a 127.0.0.1 URL with the per-process owner token
 *
 * Security model (sandbox):
 *   - binds 127.0.0.1 only; every page/API request needs the random token
 *     (X-Settings-Token header or ?token= for the page URL);
 *   - the UI always uses the fixed owner:desk ledger session bound through
 *     the real provider; it never accepts sessionId / context / channelId
 *     from request bodies or query strings;
 *   - every action goes through handle.internal.settings, whose authorize is
 *     the real Session Gate closure. After releaseSession / descriptor paused
 *     / owner-confirmed disconnect, the settings methods return NOT_OWNER and
 *     the server answers 403 — there is no UI-side permission shortcut.
 *   - The fish ledger here is the contract's fake fish service (same seam as
 *     the isolated provider tests): this is a local owner UI, not a claim of
 *     real fish registration. "disconnect.confirm" is explicitly labelled as
 *     the local fake-fish owner-confirm stand-in.
 */

import { createServer } from 'node:http';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { Repository } from '../storage/repository.mjs';
import { createAssociativeMemoryProvider, PROVIDER_ID } from '../provider/associative-memory-provider.mjs';
import { createFakeAssociativeMemoryService } from '../contract/fake-associative-memory-service.mjs';
import { loadAssociativeMemoryContract } from '../contract/fish-contract-loader.mjs';
import { toIsoTime } from '../core/time.mjs';
import { renderSettingsPage } from './settings-page.mjs';
import { settingsViewParams } from './settings-view-params.mjs';

export const SETTINGS_UI_SESSION_ID = 'settings-ui-desk-1';
export const SETTINGS_UI_OWNER_DESK = 'owner:desk';
const BODY_LIMIT = 256 * 1024;
const LOOPBACK_HOST = '127.0.0.1';
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

/** True only for the canonical local loopback names this sandbox UI accepts. */
export function isLoopbackHost(host) {
  return typeof host === 'string' && LOOPBACK_HOSTS.has(host);
}

/**
 * 127.0.0.1 is the default. Any non-loopback host (including 0.0.0.0 / ::)
 * requires the caller to pass `allowNonLoopback: true` explicitly; there is
 * no silent widening.
 */
export function assertHostBindAllowed(host, allowNonLoopback = false) {
  if (typeof host !== 'string' || host.trim().length === 0) {
    throw new Error('M2-04 UI: host must be a non-empty string');
  }
  if (isLoopbackHost(host) || allowNonLoopback === true) return true;
  throw new Error(
    `M2-04 UI: refusing non-loopback host ${JSON.stringify(host)} without explicit allowNonLoopback:true opt-in`,
  );
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
  });
  res.end(body);
}

function sendText(res, status, text) {
  res.writeHead(status, {
    'content-type': 'text/plain; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(text);
}

function sendHtml(res, html) {
  res.writeHead(200, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  });
  res.end(html);
}

function statusForResult(result) {
  if (result && result.ok === true) return 200;
  const code = result && typeof result.code === 'string' ? result.code : '';
  if (code === 'NOT_OWNER') return 403;
  if (code === 'STALE') return 409;
  if (code === 'UNAVAILABLE') return 503;
  if (code === 'BUDGET') return 429;
  return 400;
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    const fail = (status, message) => {
      if (settled) return;
      settled = true;
      const error = new Error(message);
      error.httpStatus = status;
      reject(error);
    };
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > BODY_LIMIT) {
        fail(413, 'request body too large');
        req.destroy();
        return;
      }
      chunks.push(Buffer.from(chunk));
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (text.length === 0) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(text);
        resolve(parsed);
      } catch {
        const error = new Error('invalid JSON body');
        error.httpStatus = 400;
        reject(error);
      }
    });
    req.on('error', (error) => {
      if (!settled) {
        settled = true;
        reject(error);
      }
    });
  });
}

/**
 * @param {{
 *   repository?: object,
 *   databasePath?: string,
 *   now?: unknown,
 *   newId?: Function,
 *   token?: string,
 *   host?: string,
 *   allowNonLoopback?: boolean,   // required explicitly for any non-loopback host
 *   port?: number,
 *   ownerId?: string,
 *   sessionId?: string,
 *   dataPath?: string | null,
 *   seedDemo?: boolean,
 *   enabled?: boolean,
 * }} [options]
 */
export async function createSettingsUiServer(options = {}) {
  const opts = options ?? {};
  const token = typeof opts.token === 'string' && opts.token.length > 0 ? opts.token : randomUUID();
  const host = opts.host === undefined ? LOOPBACK_HOST : opts.host;
  // Fail before opening a Repository / provider handle if a caller asks for a
  // non-loopback bind without the explicit opt-in flag.
  assertHostBindAllowed(host, opts.allowNonLoopback === true);
  const port = Number.isInteger(opts.port) && opts.port >= 0 ? opts.port : 0;
  const sessionId = typeof opts.sessionId === 'string' && opts.sessionId.length > 0
    ? opts.sessionId
    : SETTINGS_UI_SESSION_ID;
  const ownerId = typeof opts.ownerId === 'string' && opts.ownerId.length > 0
    ? opts.ownerId
    : 'm2-04-settings-owner';
  const databasePath = typeof opts.databasePath === 'string' && opts.databasePath.length > 0
    ? opts.databasePath
    : ':memory:';
  const nowOption = opts.now === undefined
    ? () => new Date().toISOString()
    : (typeof opts.now === 'function' ? opts.now : () => opts.now);
  const nowIso = () => toIsoTime(nowOption(), 'now');

  let repository = opts.repository ?? null;
  let ownsRepository = false;
  if (!repository) {
    const repositoryOptions = opts.now === undefined ? undefined : { now: nowOption };
    repository = new Repository(databasePath, repositoryOptions);
    ownsRepository = true;
  }

  const providerOptions = {
    repository,
    now: nowOption,
    ...(opts.newId === undefined ? {} : { newId: opts.newId }),
    dataPath: opts.dataPath === undefined
      ? (databasePath !== ':memory:' ? databasePath : null)
      : opts.dataPath,
  };
  const provider = createAssociativeMemoryProvider(providerOptions);

  let loaded = null;
  let fakeService = null;
  let unregister = null;
  let handle = null;
  let descriptor = null;

  try {
    loaded = await loadAssociativeMemoryContract();
    if (!loaded) {
      throw new Error('M2-04 settings UI needs the real fish memory contract module (M0 contract gate)');
    }
    fakeService = await createFakeAssociativeMemoryService({
      loaded,
      ownerId,
      sessions: [
        { id: sessionId, channelId: SETTINGS_UI_OWNER_DESK },
        { id: 'group-1', channelId: 'group:g1' },
      ],
    });
    unregister = fakeService.registerProvider(provider);
    handle = fakeService.connect(PROVIDER_ID);
    descriptor = fakeService.descriptorFor(PROVIDER_ID);

    if (opts.enabled !== false) {
      const requested = descriptor.requestConnection({ enabled: true });
      if (requested && requested.ok === true) {
        if (requested.pending === true) fakeService.confirmConnectionByOwner(requested.requestId);
      }
    }
    const bound = handle.bindSession(sessionId, { channelId: SETTINGS_UI_OWNER_DESK });
    if (!bound || bound.ok !== true) {
      throw new Error('M2-04 settings UI: owner:desk bindSession failed');
    }
  } catch (error) {
    try { if (unregister) unregister(); } catch { /* best effort */ }
    try { provider.close(); } catch { /* best effort */ }
    if (ownsRepository) {
      try { repository.close(); } catch { /* best effort */ }
    }
    throw error;
  }

  const settings = handle.internal.settings;
  if (!settings) {
    try { unregister(); } catch { /* best effort */ }
    try { provider.close(); } catch { /* best effort */ }
    if (ownsRepository) repository.close();
    throw new Error('M2-04 settings UI: handle.internal.settings is not available');
  }

  function ownerRequest(extra = {}) {
    return { sessionId, context: { channelId: SETTINGS_UI_OWNER_DESK }, ...extra };
  }
  function nextOpKey(tag) {
    return `m2-04-ui-${tag}-${randomUUID()}`;
  }
  function stringField(value) {
    return typeof value === 'string' ? value : undefined;
  }

  function seedDemoData() {
    const existing = settings.list(ownerRequest());
    if (!existing || existing.ok !== true || existing.total > 0) return false;
    const opened = handle.write({
      ...ownerRequest(),
      action: 'open_question',
      request: {
        opKey: 'm2-04-ui-seed-open-1',
        herWords: '猫头鹰真的能记住人的脸吗？',
        whyInteresting: '想知道猫头鹰的记忆',
        gap: { known: ['猫头鹰会认人'], missing: '能记多久' },
        whyNow: '本地设置 UI 的演示数据',
      },
    });
    if (!opened || opened.ok !== true) return false;
    const appraised = handle.write({
      ...ownerRequest(),
      action: 'appraise_and_commit',
      request: {
        opKey: 'm2-04-ui-seed-appraise-1',
        questionId: opened.questionId,
        herWords: '猫头鹰好像能记好几年',
        curious: true,
        decision: 'commit',
        candidate: { kind: 'semantic', gist: '猫头鹰能记住饲养员的脸' },
      },
    });
    if (!appraised || appraised.ok !== true) return false;
    const now = nowIso();
    const reviewAt = toIsoTime(new Date(Date.parse(now) + 30 * 86_400_000).toISOString(), 'reviewAt');
    const anchor = handle.write({
      ...ownerRequest(),
      action: 'record_anchor',
      request: {
        opKey: 'm2-04-ui-seed-anchor-1',
        anchorKind: 'preference',
        gist: '别用太多术语',
        anchorSourceRef: 'm2-04-ui-seed-owner-msg',
        ownerConfirmed: true,
        reviewAt,
      },
    });
    if (anchor && anchor.ok === true) {
      // Demo-only: put one anchor into the review queue (a real anchor write
      // requires a future reviewAt; the queue only shows overdue anchors).
      repository.updateRecord(anchor.recordId, {
        reviewAt: '2000-01-01T00:00:00.000Z',
        updatedAt: now,
      });
    }
    return true;
  }

  if (opts.seedDemo === true) seedDemoData();

  function handleAction(action, body) {
    const input = isPlainObject(body) ? body : {};
    switch (action) {
      case 'pause':
        return settings.pauseRecord(ownerRequest({
          opKey: nextOpKey('pause'), recordId: input.recordId,
        }));
      case 'resume':
        return settings.resumeRecord(ownerRequest({
          opKey: nextOpKey('resume'), recordId: input.recordId,
        }));
      case 'delete': {
        const req = ownerRequest({
          opKey: nextOpKey('delete'),
          recordId: input.recordId,
          ...(stringField(input.reason) === undefined ? {} : { reason: input.reason }),
        });
        return settings.deleteRecord(req);
      }
      case 'retract':
        return settings.retractRecord(ownerRequest({
          opKey: nextOpKey('retract'), recordId: input.recordId,
        }));
      case 'why':
        return settings.whyRemembered(ownerRequest({ recordId: input.recordId }));
      case 'dnm.add': {
        const target = isPlainObject(input.target)
          ? input.target
          : { kind: input.kind, ref: input.ref };
        const req = ownerRequest({
          opKey: nextOpKey('dnm-add'),
          scope: stringField(input.scope) !== undefined && input.scope.trim().length > 0
            ? input.scope
            : SETTINGS_UI_OWNER_DESK,
          target,
          ...(stringField(input.source) === undefined ? {} : { source: input.source }),
          ...(input.expiresAt === undefined || input.expiresAt === null || input.expiresAt === ''
            ? {}
            : { expiresAt: input.expiresAt }),
        });
        return settings.addDoNotMention(req);
      }
      case 'dnm.revoke':
        return settings.revokeDoNotMention(ownerRequest({
          opKey: nextOpKey('dnm-revoke'), id: input.id,
        }));
      case 'global.pause':
        return settings.pauseGlobal(ownerRequest({ opKey: nextOpKey('global-pause') }));
      case 'global.resume':
        return settings.resumeGlobal(ownerRequest({ opKey: nextOpKey('global-resume') }));
      case 'anchor.review': {
        const req = ownerRequest({
          opKey: nextOpKey('anchor-review'),
          recordId: input.recordId,
          decision: input.decision,
        });
        if (stringField(input.reviewAt) !== undefined) req.reviewAt = input.reviewAt;
        return settings.reviewAnchor(req);
      }
      case 'anchor.queue': {
        const req = ownerRequest();
        if (typeof input.includeUpcoming === 'boolean') req.includeUpcoming = input.includeUpcoming;
        if (typeof input.dueOnly === 'boolean') req.dueOnly = input.dueOnly;
        return settings.anchorReviewQueue(req);
      }
      case 'safety.list': {
        const req = ownerRequest();
        if (stringField(input.status) !== undefined) req.status = input.status;
        return settings.listSafetyNotices(req);
      }
      case 'safety.ack':
        return settings.acknowledgeSafetyNotice(ownerRequest({
          opKey: nextOpKey('safety-ack'),
          noticeId: stringField(input.noticeId) ?? stringField(input.recordId),
        }));
      case 'safety.revoke':
        return settings.revokeSafetyNotice(ownerRequest({
          opKey: nextOpKey('safety-revoke'),
          noticeId: stringField(input.noticeId) ?? stringField(input.recordId),
          ...(stringField(input.reason) === undefined ? {} : { reason: input.reason }),
        }));
      case 'sensitive.accept':
      case 'sensitive.doNotMention':
      case 'sensitive.doNotRemember':
      case 'sensitive.delete': {
        const cardAction = {
          'sensitive.accept': 'accept',
          'sensitive.doNotMention': 'doNotMention',
          'sensitive.doNotRemember': 'doNotRemember',
          'sensitive.delete': 'delete',
        }[action];
        const clientOpKey = stringField(input.opKey);
        return settings.resolveSensitiveCard(ownerRequest({
          opKey: clientOpKey !== undefined && clientOpKey.trim().length > 0
            ? clientOpKey
            : nextOpKey(`sensitive-${cardAction}`),
          cardId: stringField(input.cardId) ?? stringField(input.id),
          action: cardAction,
        }));
      }
      case 'audit': {
        const allowed = [
          'action', 'actions', 'actor', 'actors', 'objectType', 'objectTypes',
          'objectId', 'objectIds', 'policyVersion', 'policyVersions',
          'since', 'until', 'query', 'limit', 'offset', 'order', 'descending',
        ];
        // Filter keys live under `filters` so they cannot collide with the
        // command's own top-level `action: 'audit'` field.
        const filters = isPlainObject(input.filters) ? input.filters : {};
        const req = ownerRequest();
        for (const key of allowed) {
          if (Object.prototype.hasOwnProperty.call(filters, key)) req[key] = filters[key];
        }
        return settings.listAudit(req);
      }
      case 'export': {
        const req = ownerRequest();
        if (typeof input.redact === 'boolean') req.redact = input.redact;
        if (Array.isArray(input.recordIds)) req.recordIds = input.recordIds.filter((x) => typeof x === 'string');
        return settings.exportData(req);
      }
      case 'disconnect.request': {
        const req = ownerRequest({ opKey: nextOpKey('disconnect-request') });
        if (stringField(input.reason) !== undefined) req.reason = input.reason;
        return settings.requestDisconnect(req);
      }
      case 'disconnect.confirm': {
        if (typeof input.requestId !== 'string' || input.requestId.length === 0) {
          return { ok: false, code: 'INVALID', detail: 'requestId must be a non-empty string' };
        }
        // This owner-confirm stand-in must obey the same Session Gate as every
        // other action (released / paused / disabled → NOT_OWNER, no confirm).
        const gateCheck = settings.globalState(ownerRequest());
        if (!gateCheck || gateCheck.ok !== true) return gateCheck;
        return fakeService.confirmConnectionByOwner(input.requestId);
      }
      default:
        return { ok: false, code: 'INVALID', detail: `unknown UI action: ${String(action)}` };
    }
  }

  function tokenValid(candidate) {
    if (typeof candidate !== 'string' || candidate.length === 0) return false;
    const a = Buffer.from(candidate);
    const b = Buffer.from(token);
    if (a.length !== b.length) return false;
    return timingSafeEqual(a, b);
  }
  function requestToken(req, url) {
    const header = req.headers['x-settings-token'];
    if (typeof header === 'string') return header;
    const query = url.searchParams.get('token');
    return typeof query === 'string' ? query : null;
  }

  async function handleRequest(req, res) {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const pathname = url.pathname;
    const method = (req.method ?? 'GET').toUpperCase();

    if (pathname === '/' || pathname === '/index.html') {
      if (method !== 'GET' && method !== 'HEAD') {
        sendJson(res, 405, { ok: false, code: 'INVALID', detail: 'method not allowed' });
        return;
      }
      if (!tokenValid(requestToken(req, url))) {
        sendText(res, 403, 'owner token required (open the URL printed by the settings server)');
        return;
      }
      sendHtml(res, renderSettingsPage({ token }));
      return;
    }

    if (pathname === '/api/view' || pathname === '/api/action') {
      if (!tokenValid(requestToken(req, url))) {
        sendJson(res, 403, { ok: false, code: 'NOT_OWNER', detail: 'owner token required' });
        return;
      }
    }

    if (pathname === '/api/view') {
      if (method !== 'GET') {
        sendJson(res, 405, { ok: false, code: 'INVALID', detail: 'method not allowed' });
        return;
      }
      let result;
      try {
        result = settings.getViewModel(ownerRequest(settingsViewParams(url.searchParams)));
      } catch (error) {
        sendJson(res, 500, { ok: false, code: 'UNAVAILABLE', detail: String(error?.message ?? error) });
        return;
      }
      sendJson(res, statusForResult(result), result);
      return;
    }

    if (pathname === '/api/action') {
      if (method !== 'POST') {
        sendJson(res, 405, { ok: false, code: 'INVALID', detail: 'method not allowed' });
        return;
      }
      let body;
      try {
        body = await readJsonBody(req);
      } catch (error) {
        sendJson(res, error.httpStatus ?? 400, { ok: false, code: 'INVALID', detail: error.message });
        return;
      }
      if (!isPlainObject(body)) {
        sendJson(res, 400, { ok: false, code: 'INVALID', detail: 'JSON body must be an object' });
        return;
      }
      const action = typeof body.action === 'string' ? body.action : '';
      let result;
      try {
        result = handleAction(action, body);
      } catch (error) {
        sendJson(res, 500, { ok: false, code: 'UNAVAILABLE', detail: String(error?.message ?? error) });
        return;
      }
      sendJson(res, statusForResult(result), result);
      return;
    }

    sendJson(res, 404, { ok: false, code: 'INVALID', detail: 'not found' });
  }

  let server;
  try {
    server = createServer((req, res) => {
      handleRequest(req, res).catch((error) => {
        try {
          if (!res.headersSent) {
            sendJson(res, 500, { ok: false, code: 'UNAVAILABLE', detail: 'internal UI error' });
          } else {
            res.end();
          }
        } catch {
          try { res.destroy(); } catch { /* ignore */ }
        }
        // Do not print tokens/body; a short line is enough for a local demo.
        process.stderr.write(`[m2-04-ui] request error: ${String(error?.message ?? error)}\n`);
      });
    });
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => {
        server.removeListener('error', reject);
        resolve();
      });
    });
  } catch (error) {
    try { unregister(); } catch { /* best effort */ }
    try { provider.close(); } catch { /* best effort */ }
    if (ownsRepository) {
      try { repository.close(); } catch { /* best effort */ }
    }
    throw error;
  }

  const address = server.address();
  const actualPort = address && typeof address === 'object' ? address.port : null;
  const urlHost = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  const baseUrl = `http://${urlHost}:${actualPort}`;
  const urlWithToken = `${baseUrl}/?token=${encodeURIComponent(token)}`;
  let closed = false;

  async function close() {
    if (closed) return;
    closed = true;
    await new Promise((resolve) => {
      server.close(() => resolve());
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    });
    try { unregister(); } catch { /* best effort */ }
    try { provider.close(); } catch { /* best effort */ }
    if (ownsRepository) {
      try { repository.close(); } catch { /* best effort */ }
    }
  }

  return {
    baseUrl,
    urlWithToken,
    token,
    port: actualPort,
    host,
    server,
    repository,
    provider,
    service: fakeService,
    descriptor,
    handle,
    settings,
    sessionId,
    context: { channelId: SETTINGS_UI_OWNER_DESK },
    owner: ownerRequest(),
    close,
  };
}
