/**
 * M2-04 — DSH native settings.section host bridge (2026-12-30).
 *
 * The Web Client section (package root client.js) renders the existing owner
 * settings/audit page in a same-origin iframe. This module registers the
 * matching same-origin API on DSH's WebServer and routes every call through
 * the real handle.internal.settings (the same Session Gate / settings-service
 * used by the standalone local HTTP UI). It never invents a session or a
 * channel: the request is built from a descriptor-owned owner:desk session
 * that is already bound, or bound through the public handle.bindSession gate.
 * The browser can only call actions; it cannot supply sessionId/context.
 *
 * Only webServer is needed; a headless profile simply never invokes the
 * injected callback. Routes use DSH's required (live Peer) admission.
 */

import { randomUUID } from 'node:crypto';
import { renderSettingsPage } from '../ui/settings-page.mjs';
import { settingsViewParams } from '../ui/settings-view-params.mjs';

export const SETTINGS_UI_PREFIX = '/associative-memory-ui';
const BODY_LIMIT = 256 * 1024;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function stringField(value) {
  return typeof value === 'string' ? value : undefined;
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
 * Find one real consumer whose Session Gate can authorize an owner:desk
 * settings call. The selection itself is authorization-free: success is only
 * reported after the gate's own settings.globalState({sessionId, context}) or
 * handle.bindSession(...) says it is bound for this owner:desk session.
 *
 * The fallback bind is exactly fish's public prepareStep path for a descriptor
 * session — never a direct write to the gate and never a fabricated session.
 */
export function resolveSettingsOwner(consumers) {
  if (!Array.isArray(consumers)) return null;
  for (const consumer of consumers) {
    const handle = consumer?.handle;
    const settings = handle?.internal?.settings;
    const descriptor = consumer?.descriptor;
    if (!settings || typeof settings.getViewModel !== 'function' || !descriptor) continue;

    let rows = [];
    try {
      rows = typeof descriptor.sessions === 'function' ? descriptor.sessions() : [];
    } catch {
      rows = [];
    }

    const candidates = [];
    for (const row of Array.isArray(rows) ? rows : []) {
      const sessionId = typeof row === 'string' ? row : row?.id;
      if (typeof sessionId !== 'string' || sessionId.length === 0) continue;
      let context = null;
      try {
        context = typeof descriptor.sessionContext === 'function'
          ? descriptor.sessionContext(sessionId)
          : null;
      } catch {
        context = null;
      }
      const rowChannel = row && typeof row === 'object'
        ? (typeof row.channelId === 'string' ? row.channelId : row.context?.channelId)
        : undefined;
      const channelId = context && typeof context === 'object' && typeof context.channelId === 'string'
        ? context.channelId
        : rowChannel;
      if (channelId !== 'owner:desk') continue;
      candidates.push(sessionId);
    }

    // Prefer a session fish already bound (prepareStep / attach). The
    // settings service's own Session Gate is the authorization oracle here.
    for (let i = candidates.length - 1; i >= 0; i -= 1) {
      const sessionId = candidates[i];
      try {
        const probe = settings.globalState({ sessionId, context: { channelId: 'owner:desk' } });
        if (probe && probe.ok === true) {
          return { handle, descriptor, settings, sessionId, context: { channelId: 'owner:desk' } };
        }
      } catch {
        // try the next candidate
      }
    }

    // If no session has been bound since the backend was enabled (fish only
    // binds lazily in beforeMemoryStep), bind one real descriptor session via
    // the same public gate boundary fish uses. A group session can never pass.
    for (let i = candidates.length - 1; i >= 0; i -= 1) {
      const sessionId = candidates[i];
      let bound = null;
      try {
        bound = handle.bindSession(sessionId, { channelId: 'owner:desk' });
      } catch {
        bound = null;
      }
      if (bound && bound.ok === true) {
        return { handle, descriptor, settings, sessionId, context: { channelId: 'owner:desk' } };
      }
    }
  }
  return null;
}

/**
 * Dispatch the same owner settings/audit actions the standalone local UI
 * exposes. Every method call below is the existing settings-service method and
 * re-checks the real Session Gate. `sessionId`, `context` and `channelId` from
 * the request body/query are never read.
 */
export function performSettingsAction(target, body) {
  const { settings, sessionId, context } = target;
  const ownerRequest = (extra = {}) => ({ ...extra, sessionId, context: { ...context } });
  const nextOpKey = (tag) => `m2-04-dsh-${tag}-${randomUUID()}`;
  const input = isPlainObject(body) ? body : {};
  const action = typeof input.action === 'string' ? input.action : '';

  switch (action) {
    case 'pause':
      return settings.pauseRecord(ownerRequest({ opKey: nextOpKey('pause'), recordId: input.recordId }));
    case 'resume':
      return settings.resumeRecord(ownerRequest({ opKey: nextOpKey('resume'), recordId: input.recordId }));
    case 'delete':
      return settings.deleteRecord(ownerRequest({
        opKey: nextOpKey('delete'),
        recordId: input.recordId,
        ...(stringField(input.reason) === undefined ? {} : { reason: input.reason }),
      }));
    case 'retract':
      return settings.retractRecord(ownerRequest({ opKey: nextOpKey('retract'), recordId: input.recordId }));
    case 'why':
      return settings.whyRemembered(ownerRequest({ recordId: input.recordId }));
    case 'dnm.add': {
      const targetValue = isPlainObject(input.target)
        ? input.target
        : { kind: input.kind, ref: input.ref };
      return settings.addDoNotMention(ownerRequest({
        opKey: nextOpKey('dnm-add'),
        scope: stringField(input.scope) !== undefined && input.scope.trim().length > 0
          ? input.scope
          : 'owner:desk',
        target: targetValue,
        ...(stringField(input.source) === undefined ? {} : { source: input.source }),
        ...(input.expiresAt === undefined || input.expiresAt === null || input.expiresAt === ''
          ? {}
          : { expiresAt: input.expiresAt }),
      }));
    }
    case 'dnm.revoke':
      return settings.revokeDoNotMention(ownerRequest({ opKey: nextOpKey('dnm-revoke'), id: input.id }));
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
    case 'disconnect.confirm':
      // Real fish owns the owner confirmation after requestConnection();
      // the standalone local UI's fake-fish stand-in must not be reused here.
      return {
        ok: false,
        code: 'UNAVAILABLE',
        detail: 'DSH 设置页只向 fish 发出断开请求；请到 fish 自己的设置页完成主人确认。',
      };
    default:
      return { ok: false, code: 'INVALID', detail: `unknown UI action: ${String(action)}` };
  }
}

/**
 * Build the plain Node request handler. Exported separately so tests can host
 * it in a tiny HTTP server; `installSettingsUiBridge` registers this same
 * handler on the DSH WebServer.
 */
export function createSettingsUiHandler({ listConsumers, logger = null } = {}) {
  const warn = (message) => {
    try { logger?.warn?.(`associative-memory settings UI: ${message}`); } catch { /* ignore */ }
  };

  return async function handleSettingsUiRequest(req, res) {
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const pathname = url.pathname;
      const sub = pathname.startsWith(SETTINGS_UI_PREFIX)
        ? pathname.slice(SETTINGS_UI_PREFIX.length) || '/'
        : pathname;
      const method = (req.method ?? 'GET').toUpperCase();

      if (sub === '/' || sub === '/index.html' || sub === '/frame') {
        if (method !== 'GET' && method !== 'HEAD') {
          sendJson(res, 405, { ok: false, code: 'INVALID', detail: 'method not allowed' });
          return;
        }
        const html = renderSettingsPage({
          token: '',
          apiBase: SETTINGS_UI_PREFIX,
          localDisconnectConfirm: false,
          title: 'Associative Memory · DSH 设置与审计',
        });
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
          'referrer-policy': 'no-referrer',
          'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'self'; base-uri 'none'; form-action 'none'",
          'x-frame-options': 'SAMEORIGIN',
        });
        res.end(method === 'HEAD' ? undefined : html);
        return;
      }

      if (sub === '/api/view' || sub === '/api/action') {
        const consumers = typeof listConsumers === 'function' ? listConsumers() : [];
        const target = resolveSettingsOwner(consumers);
        if (!target) {
          sendJson(res, 403, {
            ok: false,
            code: 'NOT_OWNER',
            detail: '当前没有可用的 owner:desk associative-memory 会话（需先启用 associative-memory 后端或开始一次会话）',
          });
          return;
        }

        if (sub === '/api/view') {
          if (method !== 'GET') {
            sendJson(res, 405, { ok: false, code: 'INVALID', detail: 'method not allowed' });
            return;
          }
          try {
            const result = target.settings.getViewModel({
              sessionId: target.sessionId,
              context: target.context,
              ...settingsViewParams(url.searchParams),
            });
            sendJson(res, statusForResult(result), result);
          } catch (error) {
            sendJson(res, 500, { ok: false, code: 'UNAVAILABLE', detail: String(error?.message ?? error) });
          }
          return;
        }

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
        try {
          const result = performSettingsAction(target, body);
          sendJson(res, statusForResult(result), result);
        } catch (error) {
          sendJson(res, 500, { ok: false, code: 'UNAVAILABLE', detail: String(error?.message ?? error) });
        }
        return;
      }

      sendJson(res, 404, { ok: false, code: 'INVALID', detail: 'not found' });
    } catch (error) {
      warn(String(error?.message ?? error));
      try {
        if (!res.headersSent) sendJson(res, 500, { ok: false, code: 'UNAVAILABLE', detail: 'internal settings UI error' });
        else res.end();
      } catch { /* ignore */ }
    }
  };
}

/**
 * Register the prefix route on a DSH WebServer. Uses only the optional
 * 'webServer' Cordis service, so loading this plugin in a headless profile
 * simply never invokes the callback. The route defaults to `auth: 'required'`
 * and is explicitly marked so; it never exposes anonymous access.
 */
export function installSettingsUiBridge(ctx, hostBridge, options = {}) {
  const handler = createSettingsUiHandler({
    listConsumers: () => (typeof hostBridge?.listConsumers === 'function' ? hostBridge.listConsumers() : []),
    logger: options.logger ?? ctx?.logger ?? null,
  });

  const register = (scope) => {
    const webServer = typeof scope?.get === 'function'
      ? scope.get('webServer')
      : (scope?.webServer ?? null);
    if (!webServer || typeof webServer.register !== 'function') return;
    try {
      const dispose = webServer.register({
        kind: 'prefix',
        path: SETTINGS_UI_PREFIX,
        auth: 'required',
        handler,
      });
      if (typeof scope?.effect === 'function') scope.effect(() => dispose);
    } catch (error) {
      try { ctx?.logger?.warn?.(`associative-memory settings UI route failed: ${String(error?.message ?? error)}`); } catch { /* ignore */ }
    }
  };

  try {
    if (typeof ctx?.inject === 'function') ctx.inject(['webServer'], register);
    else if (ctx?.webServer) register(ctx);
  } catch (error) {
    try { ctx?.logger?.warn?.(`associative-memory settings UI inject failed: ${String(error?.message ?? error)}`); } catch { /* ignore */ }
  }
  return handler;
}
