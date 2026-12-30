/**
 * M2-04 — standalone local owner settings / audit page.
 *
 * This is the fallback UI for the sandbox: a single self-contained HTML page
 * served by src/ui/settings-server.mjs on 127.0.0.1. It is NOT a DSH settings
 * slot plugin. The page only talks to the local settings-server routes
 * (/api/view, /api/action), which use the real createFishMemoryProvider /
 * handle.internal.settings with a Session-Gate owner:desk handle.
 *
 * The page never decides permissions: every button calls the server, and the
 * server checks the owner token plus gate.authorize on every request. The
 * token is embedded only in this licensed page (served after the token check).
 */

export const SETTINGS_PAGE_TITLE = '大肥鱼记忆 · 主人设置与审计';

function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function tokenLiteral(token) {
  return JSON.stringify(String(token ?? ''))
    .replaceAll('<', '\\u003c')
    .replaceAll('\u2028', '\\u2028')
    .replaceAll('\u2029', '\\u2029');
}

export function renderSettingsPage(options = {}) {
  const title = escapeHtml(options.title ?? SETTINGS_PAGE_TITLE);
  const token = tokenLiteral(options.token ?? '');
  const apiBase = typeof options.apiBase === 'string' ? options.apiBase.replace(/\/+$/, '') : '';
  const apiBaseLiteral = JSON.stringify(apiBase).replaceAll('<', '\\u003c');
  // The standalone server uses its fake-fish owner-confirm stand-in; the DSH
  // host bridge hides it because real fish owns that confirmation step.
  const localDisconnectConfirm = options.localDisconnectConfirm !== false;
  const disconnectHint = localDisconnectConfirm
    ? '按钮只向 fish 发出 pending 请求；「确认断开」是本地隔离 fake fish 的主人确认替代（真实 fish 由设置页主人确认）。'
    : '按钮只向 fish 发出 pending 请求；真实 fish 的主人确认在 fish 自己的设置页完成。';

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>${title}</title>
<style>
  :root { color-scheme: light dark; --bg:#f6f7f9; --card:#ffffff; --ink:#1b1f24; --muted:#5a6472; --line:#d6dbe3; --accent:#1463a5; --danger:#a3261a; --warn:#8a5a00; }
  @media (prefers-color-scheme: dark) { :root { --bg:#11161c; --card:#1a222b; --ink:#edf2f7; --muted:#aab7c4; --line:#3b4754; --accent:#7cb7ff; --danger:#ff9a8b; --warn:#f1c66a; } }
  * { box-sizing: border-box; }
  body { margin:0; background:var(--bg); color:var(--ink); font:15px/1.5 system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif; }
  header { padding:18px 24px 10px; }
  h1 { margin:0 0 4px; font-size:22px; }
  h2 { margin:0 0 10px; font-size:17px; }
  .sub, .hint { color:var(--muted); font-size:13px; margin:4px 0 10px; }
  main { max-width:1450px; padding:0 24px 40px; }
  section { background:var(--card); border:1px solid var(--line); border-radius:10px; padding:14px 16px; margin:12px 0; overflow:auto; }
  .badge { display:inline-block; margin-top:6px; padding:2px 9px; border-radius:999px; border:1px solid var(--line); font-size:13px; }
  .notice { margin:8px 24px; min-height:1.5em; color:var(--warn); }
  table { border-collapse:collapse; width:100%; font-size:13px; }
  th, td { border-bottom:1px solid var(--line); padding:6px 7px; text-align:left; vertical-align:top; }
  th { color:var(--muted); font-weight:600; }
  button { cursor:pointer; border:1px solid var(--line); border-radius:6px; padding:4px 8px; margin:2px 2px 2px 0; background:var(--bg); color:var(--ink); font:inherit; font-size:13px; }
  button:hover { outline:2px solid var(--accent); outline-offset:1px; }
  button[data-ui="delete"], button[data-ui="retract"] { color:var(--danger); }
  input, select { font:inherit; font-size:13px; padding:3px 5px; border:1px solid var(--line); border-radius:5px; background:var(--bg); color:var(--ink); }
  input[type="checkbox"] { width:auto; }
  code, pre { font-family:ui-monospace,SFMono-Regular,Consolas,monospace; font-size:12px; }
  pre { white-space:pre-wrap; word-break:break-word; max-height:340px; overflow:auto; border:1px solid var(--line); border-radius:6px; padding:8px; }
  .toolbar { display:flex; flex-wrap:wrap; gap:4px 8px; margin-bottom:8px; align-items:center; }
  .toolbar label { font-size:13px; }
  .grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(260px,1fr)); gap:4px 18px; margin:0; }
  .grid > div { border-bottom:1px dashed var(--line); padding:4px 0; }
  dt { color:var(--muted); font-size:12px; }
  dd { margin:0; }
  .muted { color:var(--muted); }
  .due { color:var(--danger); font-weight:600; }
  body.locked main { display:none; }
  [hidden] { display:none !important; }
</style>
</head>
<body>
<header>
  <h1>${title}</h1>
  <p class="sub">本地隔离 owner:desk 设置与审计（真实 settings-service / Session Gate；本机 token 授权）</p>
  <span id="conn-badge" class="badge">加载中…</span>
</header>
<p id="notice" class="notice" role="status" aria-live="polite"></p>
<main>
  <section aria-labelledby="h-connection">
    <h2 id="h-connection">连接状态 · 数据路径 · shared 限制</h2>
    <div id="connection"></div>
  </section>

  <section aria-labelledby="h-memory">
    <h2 id="h-memory">记忆清单</h2>
    <p class="hint">暂停不等于删除、不算 touch；删除会清正文并留 tombstone。why remembered 显示来源链。</p>
    <div class="toolbar"><button type="button" data-ui="refresh">刷新视图</button></div>
    <div class="toolbar" aria-label="记忆定位">
      <label>搜索 <input id="memory-query" type="search" maxlength="200" placeholder="id / gist / herWords / 来源引用"></label>
      <label>每页 <select id="memory-limit"><option value="20">20</option><option value="50" selected>50</option><option value="100">100</option></select></label>
      <button type="button" data-ui="memory-search">搜索</button>
      <button type="button" data-ui="memory-clear">清空条件</button>
      <button type="button" id="memory-prev" data-ui="memory-prev">上一页</button>
      <button type="button" id="memory-next" data-ui="memory-next">下一页</button>
      <span id="memory-page" class="hint" role="status"></span>
    </div>
    <div id="memory"></div>
  </section>

  <section aria-labelledby="h-dnm">
    <h2 id="h-dnm">DoNotMention</h2>
    <p class="hint">添加后 read／recall／export 全部隐藏，不删记录；撤销后恢复可见。</p>
    <form id="dnm-form" class="toolbar" aria-label="添加 DoNotMention">
      <label>scope <select id="dnm-scope"><option value="owner:desk">owner:desk</option><option value="session:desk-1">session:desk-1</option></select></label>
      <label>target kind <select id="dnm-kind"><option value="term">term</option><option value="record">record</option></select></label>
      <label>ref <input id="dnm-ref" type="text" required placeholder="禁词或 recordId"></label>
      <label>expiresAt <input id="dnm-expires" type="text" placeholder="ISO 时间，可空"></label>
      <button type="button" data-ui="dnm-add">添加 DoNotMention</button>
    </form>
    <div id="dnm"></div>
  </section>

  <section aria-labelledby="h-global">
    <h2 id="h-global">全局暂停</h2>
    <p id="global-state" class="hint"></p>
    <button type="button" data-ui="global-pause">全局暂停自动读写</button>
    <button type="button" data-ui="global-resume">恢复自动读写</button>
  </section>

  <section aria-labelledby="h-anchor">
    <h2 id="h-anchor">anchor 复核队列（reviewAt）</h2>
    <p class="hint">到期只进队列，不自动改状态、不自动删除；续期只改 reviewAt 并写 anchor_reviewed 审计。</p>
    <div id="anchors"></div>
  </section>

  <section aria-labelledby="h-safety">
    <h2 id="h-safety">安全告知（safety anchor）</h2>
    <p class="hint">safety anchor 写入后立即出现在这里；owner 可确认（ack）或撤销（revoke → forget）。</p>
    <div id="safety"></div>
  </section>

  <section aria-labelledby="h-sensitive-cards">
    <h2 id="h-sensitive-cards">敏感卡待确认</h2>
    <p class="hint">敏感内容写入前先出卡。接受＝写入；别提＝写入并 DoNotMention 硬过滤；别记＝不写入；删除＝不写入并丢弃草稿。过期卡草稿会被清掉。</p>
    <div id="sensitive-cards"></div>
  </section>

  <section aria-labelledby="h-audit">
    <h2 id="h-audit">审计记录</h2>
    <div class="toolbar" aria-label="审计筛选">
      <label>action <input id="audit-action" type="text" placeholder="如 record_paused"></label>
      <label>since <input id="audit-since" type="text" placeholder="ISO，可空"></label>
      <label>until <input id="audit-until" type="text" placeholder="ISO，可空"></label>
      <button type="button" data-ui="audit-filter">筛选审计</button>
      <button type="button" data-ui="audit-clear">清空筛选</button>
    </div>
    <div id="audit"></div>
  </section>

  <section aria-labelledby="h-export">
    <h2 id="h-export">导出</h2>
    <p class="hint">默认脱敏；任何模式都不含 DoNotMention 命中与 forgotten/tombstoned 记录。导出成功会写 settings_exported 审计。</p>
    <label><input id="export-redact" type="checkbox" checked> 脱敏（推荐）</label>
    <button type="button" data-ui="export">导出 JSON</button>
    <pre id="export-out" tabindex="0" aria-label="导出结果"></pre>
  </section>

  <section aria-labelledby="h-disconnect">
    <h2 id="h-disconnect">断开连接</h2>
    <p class="hint">${escapeHtml(disconnectHint)}</p>
    <button type="button" data-ui="disconnect-request">请求断开</button>
    <button type="button" id="disconnect-confirm" data-ui="disconnect-confirm" hidden>确认断开（local owner confirm）</button>
    <p id="disconnect-state" class="hint" role="status"></p>
  </section>

  <section aria-labelledby="h-result">
    <h2 id="h-result">最近一次结果</h2>
    <pre id="result" tabindex="0" aria-live="polite"></pre>
  </section>
</main>
<script>
(function () {
  'use strict';
  var TOKEN = ${token};
  var API_BASE = ${apiBaseLiteral};
  var LOCAL_CONFIRM = ${localDisconnectConfirm ? 'true' : 'false'};
  var noticeEl = document.getElementById('notice');
  var state = { view: null, pendingRequestId: null, query: '', offset: 0, limit: 50 };

  function esc(value) {
    return String(value === null || value === undefined ? '' : value)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  function setNotice(message) { noticeEl.textContent = message || ''; }
  function showResult(data) {
    try { document.getElementById('result').textContent = JSON.stringify(data, null, 2); }
    catch (error) { document.getElementById('result').textContent = String(data); }
  }
  function api(action, payload) {
    var body = {};
    if (payload) {
      for (var key in payload) if (Object.prototype.hasOwnProperty.call(payload, key)) body[key] = payload[key];
    }
    body.action = action;
    return fetch(API_BASE + '/api/action', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-settings-token': TOKEN },
      body: JSON.stringify(body),
      cache: 'no-store'
    }).then(function (response) {
      return response.json().catch(function () { return null; }).then(function (data) {
        showResult(data);
        if (!response.ok || !data || data.ok !== true) {
          setNotice((data && data.code ? data.code : 'ERROR') + ' — ' + (data && data.detail ? data.detail : ('HTTP ' + response.status)));
        } else {
          setNotice('已完成：' + action);
        }
        return { status: response.status, data: data };
      });
    }).catch(function (error) {
      setNotice('请求失败：' + error);
      return { status: 0, data: null };
    });
  }

  function renderConnection(view) {
    var c = view.connection, d = view.data, s = view.shared;
    document.getElementById('connection').innerHTML =
      '<dl class="grid">' +
      '<div><dt>connected</dt><dd>' + esc(c.connected) + '</dd></div>' +
      '<div><dt>enabled / paused</dt><dd>' + esc(c.enabled) + ' / ' + esc(c.paused) + '</dd></div>' +
      '<div><dt>globallyPaused</dt><dd>' + esc(c.globallyPaused) + '</dd></div>' +
      '<div><dt>automaticEnabled</dt><dd>' + esc(c.automaticEnabled) + '</dd></div>' +
      '<div><dt>ownerId</dt><dd>' + esc(c.ownerId) + '</dd></div>' +
      '<div><dt>channel / session</dt><dd>' + esc(c.channel) + ' / ' + esc(c.sessionId) + '</dd></div>' +
      '<div><dt>bound</dt><dd>' + esc(c.bound) + '</dd></div>' +
      '<div><dt>data.path</dt><dd><code>' + esc(d.path === null ? '(未提供，不猜路径)' : d.path) + '</code></dd></div>' +
      '<div><dt>data.storage / schema</dt><dd>' + esc(d.storage) + ' / ' + esc(d.schemaVersion) + '</dd></div>' +
      '<div><dt>shared.mode / hasReader</dt><dd>' + esc(s.mode) + ' / ' + esc(s.hasReader) + '</dd></div>' +
      '<div><dt>sharedKnown</dt><dd>' + esc(s.sharedKnown) + '</dd></div>' +
      '<div><dt>sharedAccessEnabled</dt><dd>' + esc(s.sharedAccessEnabled) + '</dd></div>' +
      '<div><dt>shared 限制</dt><dd>' + esc(s.limitation) + '</dd></div>' +
      '</dl>';
  }

  function renderMemory(view) {
    var records = view.memory.records || [];
    var offset = typeof view.memory.offset === 'number' ? view.memory.offset : 0;
    var limit = typeof view.memory.limit === 'number' ? view.memory.limit : 50;
    var total = typeof view.memory.total === 'number' ? view.memory.total : records.length;
    var count = records.length;
    var from = count > 0 ? offset + 1 : 0;
    var to = offset + count;
    var queryNote = view.memory.query ? '，查询“' + esc(view.memory.query) + '”' : '';
    var pageNote = '共 ' + esc(total) + ' 条' + queryNote + '；第 ' + esc(from) + '–' + esc(to) +
      ' 条（limit ' + esc(limit) + '，offset ' + esc(offset) + '；paused ' +
      esc(view.counts.paused) + '，anchor ' + esc(view.counts.anchors) + '）。';
    var queryInput = document.getElementById('memory-query');
    if (queryInput) queryInput.value = typeof view.memory.query === 'string' ? view.memory.query : '';
    var limitInput = document.getElementById('memory-limit');
    if (limitInput) limitInput.value = String(limit);
    var pageEl = document.getElementById('memory-page');
    if (pageEl) pageEl.textContent = pageNote;
    var prevButton = document.getElementById('memory-prev');
    if (prevButton) prevButton.disabled = !(offset > 0);
    var nextButton = document.getElementById('memory-next');
    if (nextButton) nextButton.disabled = !(offset + count < total);
    if (records.length === 0) {
      document.getElementById('memory').innerHTML = '<p class="muted">暂无记忆（可用 scripts/m2-04-settings-server.mjs --seed 打开时播种演示数据；或调整搜索/分页条件）。</p>';
      return;
    }
    var rows = records.map(function (r) {
      var toggle = r.paused
        ? '<button type="button" data-ui="resume" data-id="' + esc(r.id) + '">恢复</button>'
        : '<button type="button" data-ui="pause" data-id="' + esc(r.id) + '">暂停</button>';
      return '<tr data-record="' + esc(r.id) + '">' +
        '<td><code>' + esc(r.id) + '</code></td>' +
        '<td><strong>' + esc(r.gist) + '</strong><br><small class="muted">' + esc(r.herWords || '') + '</small></td>' +
        '<td>' + esc(r.state) + '<br>paused: ' + esc(r.paused) + '<br>' + esc(r.entry) + '</td>' +
        '<td>confidence ' + esc(r.confidence) + '<br>' + esc(r.curiosityState) + '</td>' +
        '<td>' + esc(r.sensitivity) + '</td>' +
        '<td>' + esc(r.lastTouchedAt) + '<br>touch ' + esc(r.touchCount) + '</td>' +
        '<td>' + toggle + ' ' +
        '<button type="button" data-ui="why" data-id="' + esc(r.id) + '">为什么记得</button> ' +
        '<button type="button" data-ui="retract" data-id="' + esc(r.id) + '">撤回</button> ' +
        '<button type="button" data-ui="delete" data-id="' + esc(r.id) + '">删除</button></td>' +
        '</tr>';
    }).join('');
    document.getElementById('memory').innerHTML =
      '<p class="hint">' + pageNote + '</p>' +
      '<table><thead><tr><th>id</th><th>gist / herWords</th><th>state</th><th>confidence</th><th>sensitivity</th><th>最近 touch</th><th>动作</th></tr></thead><tbody>' + rows + '</tbody></table>';
  }

  function renderSensitiveCards(view) {
    var section = view.sensitiveCards || { cards: [], total: 0, count: 0, available: false };
    var cards = section.cards || [];
    if (cards.length === 0) {
      document.getElementById('sensitive-cards').innerHTML = (section.available === false || section.errorCode)
        ? '<p class="muted">敏感卡队列不可用（' + esc(section.errorCode || '未接控制面') + '）。</p>'
        : '<p class="muted">暂无待确认敏感卡。</p>';
      return;
    }
    var rows = cards.map(function (card) {
      var preview = card.preview || {};
      var categories = (card.categories || preview.categories || []).join(', ');
      return '<tr data-card="' + esc(card.id) + '">' +
        '<td><code>' + esc(card.id) + '</code><br>' + esc(card.entry) + '</td>' +
        '<td><strong>' + esc(preview.gist || '') + '</strong><br><small class="muted">' + esc(preview.herWords || '') + '</small>' +
        (preview.anchorKind ? '<br><small class="muted">' + esc(preview.anchorKind) + '</small>' : '') + '</td>' +
        '<td>' + esc(card.status) + '<br>' + esc(categories) + '</td>' +
        '<td>expiresAt ' + esc(card.expiresAt) + '</td>' +
        '<td>' +
        '<button type="button" data-ui="sensitive-accept" data-id="' + esc(card.id) + '">接受并写入</button> ' +
        '<button type="button" data-ui="sensitive-dnm" data-id="' + esc(card.id) + '">别提</button> ' +
        '<button type="button" data-ui="sensitive-dnmr" data-id="' + esc(card.id) + '">别记</button> ' +
        '<button type="button" data-ui="sensitive-delete" data-id="' + esc(card.id) + '">删除</button>' +
        '</td></tr>';
    }).join('');
    document.getElementById('sensitive-cards').innerHTML =
      '<p class="hint">待确认 ' + esc(section.total) + ' 张；当前显示 ' + esc(cards.length) + ' 张。</p>' +
      '<table><thead><tr><th>cardId</th><th>preview / 原文</th><th>status / 类别</th><th>到期</th><th>处理</th></tr></thead><tbody>' + rows + '</tbody></table>';
  }

  function renderDnm(view) {
    var rows = (view.doNotMention.doNotMentions || []).map(function (d) {
      var target = d.target && typeof d.target === 'object' ? (d.target.kind + ': ' + d.target.ref) : '';
      var revoke = d.activeNow ? ' <button type="button" data-ui="dnm-revoke" data-id="' + esc(d.id) + '">撤销</button>' : '';
      return '<li><code>' + esc(d.id) + '</code> — scope ' + esc(d.scope) + '；target ' + esc(target) + '；source ' + esc(d.source) +
        '；state ' + esc(d.state) + '；expiresAt ' + esc(d.expiresAt) + '；activeNow ' + esc(d.activeNow) + revoke + '</li>';
    }).join('');
    document.getElementById('dnm').innerHTML = '<ul>' + (rows || '<li class="muted">暂无 DoNotMention</li>') + '</ul>';
    document.getElementById('global-state').textContent = 'globallyPaused = ' + String(view.connection.globallyPaused);
  }

  function renderAnchors(view) {
    var items = view.anchorReview.items || [];
    if (items.length === 0) {
      document.getElementById('anchors').innerHTML = '<p class="muted">暂无 anchor；到期 ' + esc(view.anchorReview.dueCount) + '，未到期 ' + esc(view.anchorReview.upcomingCount) + '。</p>';
      return;
    }
    var rows = items.map(function (item) {
      return '<tr>' +
        '<td><code>' + esc(item.recordId) + '</code></td>' +
        '<td>' + esc(item.gist) + '<br><small class="muted">' + esc(item.anchorKind) + ' / ' + esc(item.anchorSourceRef) + '</small></td>' +
        '<td class="' + (item.due ? 'due' : '') + '">' + (item.due ? '到期' : '未到期') + '<br>' + esc(item.reviewAt) + '</td>' +
        '<td>' + esc(item.state) + '<br>paused ' + esc(item.paused) + '</td>' +
        '<td><button type="button" data-ui="anchor-renew" data-id="' + esc(item.recordId) + '">续期</button> ' +
        '<button type="button" data-ui="anchor-retract" data-id="' + esc(item.recordId) + '">撤回</button></td>' +
        '</tr>';
    }).join('');
    document.getElementById('anchors').innerHTML =
      '<p class="hint">到期 ' + esc(view.anchorReview.dueCount) + '，未到期 ' + esc(view.anchorReview.upcomingCount) + '。</p>' +
      '<table><thead><tr><th>recordId</th><th>gist / 来源</th><th>reviewAt</th><th>state</th><th>动作</th></tr></thead><tbody>' + rows + '</tbody></table>';
  }

  function renderSafety(view) {
    var section = view.safetyNotices || { notices: [], total: 0, pendingCount: 0 };
    var items = section.notices || [];
    if (items.length === 0) {
      document.getElementById('safety').innerHTML = '<p class="muted">暂无安全告知。</p>';
      return;
    }
    var rows = items.map(function (item) {
      var actions = '';
      if (item.status === 'pending') {
        actions += '<button type="button" data-ui="safety-ack" data-id="' + esc(item.recordId) + '">确认</button> ';
      }
      if (item.canRevoke) {
        actions += '<button type="button" data-ui="safety-revoke" data-id="' + esc(item.recordId) + '">撤销并遗忘</button>';
      }
      return '<tr><td><code>' + esc(item.recordId) + '</code></td>' +
        '<td>' + esc(item.gist) + '<br><small class="muted">' + esc(item.anchorSourceRef) + '</small></td>' +
        '<td>' + esc(item.status) + '<br>' + esc(item.message) + '</td>' +
        '<td>' + actions + '</td></tr>';
    }).join('');
    document.getElementById('safety').innerHTML =
      '<p class="hint">共 ' + esc(section.total) + ' 条；pending ' + esc(section.pendingCount) + '。</p>' +
      '<table><thead><tr><th>recordId</th><th>gist / 来源</th><th>status / 告知内容</th><th>动作</th></tr></thead><tbody>' + rows + '</tbody></table>';
  }

  function auditTable(audits) {
    var rows = (audits || []).map(function (a) {
      return '<tr><td>' + esc(a.at) + '</td><td>' + esc(a.actor) + '</td><td>' + esc(a.action) + '</td>' +
        '<td>' + esc(a.objectType) + '<br><code>' + esc(a.objectId) + '</code></td><td>' + esc(a.note) + '</td></tr>';
    }).join('');
    return '<table><thead><tr><th>at</th><th>actor</th><th>action</th><th>object</th><th>note</th></tr></thead><tbody>' + rows + '</tbody></table>';
  }

  function renderAudit(view) {
    var audits = view.audit.audits || [];
    document.getElementById('audit').innerHTML =
      '<p class="hint">审计总数 ' + esc(view.audit.total) + '；当前显示 ' + esc(audits.length) + ' 条。</p>' + auditTable(audits);
  }

  function render(view) {
    document.body.classList.remove('locked');
    document.getElementById('conn-badge').textContent =
      view.connection.connected ? (view.connection.globallyPaused ? '已连接 · 全局暂停' : '已连接') : '未连接';
    renderConnection(view);
    renderMemory(view);
    renderDnm(view);
    renderAnchors(view);
    renderSafety(view);
    renderSensitiveCards(view);
    renderAudit(view);
  }

  function locked(data, status) {
    document.body.classList.add('locked');
    document.getElementById('conn-badge').textContent = '不可用';
    setNotice((data && data.code ? data.code : ('HTTP ' + status)) + ' — ' + (data && data.detail ? data.detail : '仅 owner:desk 可访问'));
  }

  function loadView() {
    var params = new URLSearchParams();
    if (state.query) params.set('query', state.query);
    params.set('recordLimit', String(state.limit));
    params.set('offset', String(state.offset));
    var viewUrl = API_BASE + '/api/view?' + params.toString();
    return fetch(viewUrl, { headers: { 'x-settings-token': TOKEN }, cache: 'no-store' })
      .then(function (response) {
        return response.json().catch(function () { return null; }).then(function (data) {
          if (!response.ok || !data || data.ok !== true) { locked(data, response.status); return; }
          var memory = data.memory || {};
          state.query = typeof memory.query === 'string' ? memory.query : state.query;
          state.offset = typeof memory.offset === 'number' ? memory.offset : state.offset;
          state.limit = typeof memory.limit === 'number' ? memory.limit : state.limit;
          var records = memory.records || [];
          var total = typeof memory.total === 'number' ? memory.total : 0;
          if (records.length === 0 && state.offset > 0 && total >= 0) {
            var pageSize = state.limit > 0 ? state.limit : 50;
            var lastOffset = total > 0 ? Math.floor((total - 1) / pageSize) * pageSize : 0;
            if (lastOffset !== state.offset) {
              state.offset = lastOffset;
              return loadView();
            }
          }
          state.view = data;
          render(data);
        });
      })
      .catch(function (error) { locked(null, 0); setNotice('加载失败：' + error); });
  }

  function finishAction(action, payload) {
    return api(action, payload).then(function (result) {
      if (!result.data || result.data.ok !== true) {
        if (action.indexOf('sensitive.') === 0) {
          return loadView().then(function () { return result; });
        }
        return result;
      }
      if (action === 'disconnect.request') {
        state.pendingRequestId = result.data.requestId || null;
        var confirmButton = document.getElementById('disconnect-confirm');
        if (confirmButton && LOCAL_CONFIRM) confirmButton.hidden = !state.pendingRequestId;
        document.getElementById('disconnect-state').textContent = state.pendingRequestId
          ? 'pending requestId=' + state.pendingRequestId + '（等待 owner 确认）'
          : '没有 pending requestId';
      }
      if (action === 'export') {
        document.getElementById('export-out').textContent = result.data.json || JSON.stringify(result.data, null, 2);
      }
      if (action === 'audit') {
        document.getElementById('audit').innerHTML = auditTable(result.data.audits || []);
      }
      return loadView().then(function () { return result; });
    });
  }

  document.addEventListener('click', function (event) {
    var target = event.target;
    var button = target && target.closest ? target.closest('[data-ui]') : null;
    if (!button) return;
    event.preventDefault();
    var ui = button.getAttribute('data-ui');
    var id = button.getAttribute('data-id') || '';
    if (ui === 'refresh') { loadView(); return; }
    if (ui === 'memory-search') {
      state.query = document.getElementById('memory-query').value.trim();
      state.limit = Number(document.getElementById('memory-limit').value) || 50;
      state.offset = 0;
      loadView();
      return;
    }
    if (ui === 'memory-clear') {
      state.query = '';
      state.offset = 0;
      document.getElementById('memory-query').value = '';
      loadView();
      return;
    }
    if (ui === 'memory-prev') {
      state.offset = Math.max(0, state.offset - state.limit);
      loadView();
      return;
    }
    if (ui === 'memory-next') {
      var memoryNow = state.view && state.view.memory ? state.view.memory : null;
      if (memoryNow && state.offset + (memoryNow.count || 0) < (memoryNow.total || 0)) {
        state.offset += state.limit;
        loadView();
      }
      return;
    }
    if (ui === 'pause') { finishAction('pause', { recordId: id }); return; }
    if (ui === 'resume') { finishAction('resume', { recordId: id }); return; }
    if (ui === 'why') { finishAction('why', { recordId: id }); return; }
    if (ui === 'retract') {
      if (window.confirm('撤回该记录？（保留证据链，但不再可召回）')) finishAction('retract', { recordId: id });
      return;
    }
    if (ui === 'delete') {
      if (window.confirm('确认删除？会清正文并留 tombstone。')) finishAction('delete', { recordId: id });
      return;
    }
    if (ui === 'dnm-add') {
      var ref = document.getElementById('dnm-ref').value.trim();
      if (!ref) { setNotice('请先填写 DoNotMention 的 ref'); return; }
      var payload = {
        scope: document.getElementById('dnm-scope').value,
        kind: document.getElementById('dnm-kind').value,
        ref: ref
      };
      var expires = document.getElementById('dnm-expires').value.trim();
      if (expires) payload.expiresAt = expires;
      finishAction('dnm.add', payload);
      return;
    }
    if (ui === 'dnm-revoke') { finishAction('dnm.revoke', { id: id }); return; }
    if (ui === 'global-pause') { finishAction('global.pause', {}); return; }
    if (ui === 'global-resume') { finishAction('global.resume', {}); return; }
    if (ui === 'anchor-renew') {
      var next = window.prompt('新的 reviewAt（ISO 时间，必须晚于现在）', new Date(Date.now() + 30 * 86400000).toISOString());
      if (!next) return;
      finishAction('anchor.review', { recordId: id, decision: 'renew', reviewAt: next });
      return;
    }
    if (ui === 'anchor-retract') {
      if (window.confirm('撤回该 anchor？')) finishAction('anchor.review', { recordId: id, decision: 'retract' });
      return;
    }
    if (ui === 'safety-ack') { finishAction('safety.ack', { noticeId: id }); return; }
    if (ui === 'safety-revoke') {
      if (window.confirm('撤销这条安全告知？会遗忘该 safety anchor 并清正文。')) {
        finishAction('safety.revoke', { noticeId: id });
      }
      return;
    }
    if (ui === 'sensitive-accept') {
      if (window.confirm('接受并写入这条敏感内容？')) finishAction('sensitive.accept', { cardId: id });
      return;
    }
    if (ui === 'sensitive-dnm') {
      if (window.confirm('写入这条记录，但用 DoNotMention 让它永不被主动提及？')) {
        finishAction('sensitive.doNotMention', { cardId: id });
      }
      return;
    }
    if (ui === 'sensitive-dnmr') {
      if (window.confirm('别记：不写入长期记忆，丢弃这张卡草稿？')) {
        finishAction('sensitive.doNotRemember', { cardId: id });
      }
      return;
    }
    if (ui === 'sensitive-delete') {
      if (window.confirm('删除这张敏感卡并丢弃草稿？不会写入记录。')) {
        finishAction('sensitive.delete', { cardId: id });
      }
      return;
    }
    if (ui === 'audit-filter') {
      var filter = {};
      var actionValue = document.getElementById('audit-action').value.trim();
      var sinceValue = document.getElementById('audit-since').value.trim();
      var untilValue = document.getElementById('audit-until').value.trim();
      if (actionValue) filter.action = actionValue;
      if (sinceValue) filter.since = sinceValue;
      if (untilValue) filter.until = untilValue;
      finishAction('audit', { filters: filter });
      return;
    }
    if (ui === 'audit-clear') {
      document.getElementById('audit-action').value = '';
      document.getElementById('audit-since').value = '';
      document.getElementById('audit-until').value = '';
      loadView();
      return;
    }
    if (ui === 'export') {
      finishAction('export', { redact: document.getElementById('export-redact').checked });
      return;
    }
    if (ui === 'disconnect-request') { finishAction('disconnect.request', {}); return; }
    if (ui === 'disconnect-confirm') {
      if (!state.pendingRequestId) { setNotice('还没有 disconnect pending 请求'); return; }
      finishAction('disconnect.confirm', { requestId: state.pendingRequestId });
      return;
    }
  });

  loadView();
})();
</script>
</body>
</html>`;
}
