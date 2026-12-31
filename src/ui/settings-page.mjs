/**
 * M2-04 — standalone local owner settings / audit page.
 *
 * This is the fallback UI for the sandbox: a single self-contained HTML page
 * served by src/ui/settings-server.mjs on 127.0.0.1. It is NOT a DSH settings
 * slot plugin. The page only talks to the local settings-server routes
 * (/api/view, /api/action), which use the real createAssocWeaveProvider /
 * handle.internal.settings with a Session-Gate owner:desk handle.
 *
 * The page never decides permissions: every button calls the server, and the
 * server checks the owner token plus gate.authorize on every request. The
 * token is embedded only in this licensed page (served after the token check).
 *
 * 2026-12-31 UI redesign: four hash-routed groups (overview / memory /
 * privacy-export / audit-disconnect), readable status language, per-view
 * loading and retryable errors, contextual confirmation dialogs, structured
 * why/export results, and responsive table-to-card layouts. No external
 * assets or dependencies; CSP stays default-src 'none'.
 */

export const SETTINGS_PAGE_TITLE = 'AssocWeave · 主人设置与审计';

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
    ? '「请求断开」只向 fish 发出 pending 请求，不会立即断开；下面的「确认断开」是独立演示页的本地 fake-fish 替身。'
    : '「请求断开」只向 fish 发出 pending 请求；真实 fish 的主人确认在 fish 自己的设置页完成。';

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>${title}</title>
<style>
  :root {
    color-scheme: light dark;
    --bg:#f3f5f8; --surface:#ffffff; --surface-2:#f8fafc; --ink:#18212b; --muted:#526170;
    --line:#d7dee6; --line-strong:#b9c4d0; --accent:#0b65c2; --accent-ink:#ffffff; --accent-soft:#e9f2fb;
    --danger:#b42318; --danger-soft:#fdecea; --warn:#8a5300; --warn-soft:#fff4d6;
    --ok:#16794b; --ok-soft:#e6f6ee; --focus:#0b65c2;
    --shadow:0 1px 2px rgba(15,23,42,.04), 0 6px 20px rgba(15,23,42,.045);
    --radius:16px; --font-sans:system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif;
    --font-mono:ui-monospace,SFMono-Regular,Consolas,monospace;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bg:#0f141b; --surface:#18212b; --surface-2:#111923; --ink:#eaf0f6; --muted:#aab7c4;
      --line:#334150; --line-strong:#4a5a6b; --accent:#8dc5ff; --accent-ink:#08213a; --accent-soft:#16314a;
      --danger:#ff9b8d; --danger-soft:#3c1e1b; --warn:#f5c56a; --warn-soft:#3a2c12;
      --ok:#8edbb2; --ok-soft:#143226; --focus:#8dc5ff; --shadow:none;
    }
  }
  * { box-sizing:border-box; }
  html { scroll-behavior:smooth; }
  body { margin:0; background:var(--bg); color:var(--ink); font:15px/1.55 var(--font-sans); }
  a { color:var(--accent); }
  code, pre { font-family:var(--font-mono); font-size:12px; }
  code { overflow-wrap:anywhere; }
  pre { white-space:pre-wrap; word-break:break-word; max-height:360px; overflow:auto; border:1px solid var(--line); border-radius:10px; padding:12px; background:var(--surface-2); }
  h1 { margin:0; font-size:clamp(24px,2.5vw,32px); line-height:1.2; letter-spacing:-.015em; }
  h2 { margin:0; font-size:19px; line-height:1.3; }
  h3 { margin:18px 0 8px; font-size:15px; }
  p { margin:0 0 10px; }
  ul, ol { margin:0; padding-left:1.35em; }
  [hidden] { display:none !important; }
  .skip-link { position:fixed; left:12px; top:-80px; z-index:20; padding:10px 14px; background:var(--surface); border:2px solid var(--focus); border-radius:9px; }
  .skip-link:focus { top:12px; }
  .topbar { border-bottom:1px solid var(--line); background:var(--surface); }
  .topbar-inner { max-width:1180px; margin:0 auto; padding:22px 24px 0; }
  .eyebrow { margin:0 0 4px; color:var(--accent); font-size:12px; font-weight:700; letter-spacing:.08em; text-transform:uppercase; }
  .title-row { display:flex; align-items:flex-start; justify-content:space-between; gap:18px; flex-wrap:wrap; }
  .sub { margin:7px 0 0; color:var(--muted); font-size:13px; }
  .live-status { display:flex; align-items:center; gap:8px; padding-top:4px; }
  .status-label { color:var(--muted); font-size:12px; }
  .summary-strip { display:grid; grid-template-columns:repeat(4,minmax(0,1fr)); gap:10px; margin:20px 0 0; }
  .stat { margin:0; padding:11px 13px; border:1px solid var(--line); border-radius:12px; background:var(--surface-2); min-width:0; }
  .stat dt { color:var(--muted); font-size:12px; }
  .stat dd { margin:2px 0 0; display:flex; align-items:baseline; gap:8px; flex-wrap:wrap; }
  .stat-number { font-size:26px; line-height:1.15; font-weight:700; font-variant-numeric:tabular-nums; }
  .stat-note { color:var(--muted); font-size:12px; }
  .tabs { display:flex; gap:4px; margin-top:18px; overflow-x:auto; scrollbar-width:thin; }
  .tab { display:inline-flex; align-items:center; gap:6px; flex:0 0 auto; min-height:46px; padding:0 15px; color:var(--muted); text-decoration:none; font-weight:600; font-size:14px; border-bottom:3px solid transparent; border-radius:8px 8px 0 0; }
  .tab:hover { color:var(--ink); background:var(--surface-2); }
  .tab.is-active { color:var(--accent); border-bottom-color:var(--accent); }
  .nav-count { display:inline-flex; align-items:center; justify-content:center; min-width:21px; height:21px; padding:0 6px; border-radius:999px; background:var(--warn-soft); color:var(--warn); font-size:12px; font-weight:700; }
  .page { max-width:1180px; margin:0 auto; padding:4px 24px 48px; }
  .notice { max-width:1132px; margin:14px auto 0; padding:10px 14px; border:1px solid var(--line); border-radius:10px; background:var(--surface); color:var(--muted); font-size:13px; overflow-wrap:anywhere; }
  .notice:empty { display:none; }
  .notice[data-tone="error"] { border-color:var(--danger); background:var(--danger-soft); color:var(--danger); }
  .notice[data-tone="success"] { border-color:var(--line); background:var(--ok-soft); color:var(--ok); }
  .notice[data-tone="warn"] { border-color:var(--warn); background:var(--warn-soft); color:var(--warn); }
  .load-error { max-width:1132px; margin:14px auto 0; display:flex; align-items:center; gap:12px; flex-wrap:wrap; padding:12px 14px; border:1px solid var(--danger); border-radius:10px; background:var(--danger-soft); color:var(--danger); }
  .load-error p { margin:0; flex:1 1 260px; overflow-wrap:anywhere; }
  .loading-state { display:flex; align-items:center; justify-content:center; gap:10px; min-height:54px; color:var(--muted); font-size:13px; }
  .spinner { width:15px; height:15px; border:2px solid var(--line); border-top-color:var(--accent); border-radius:50%; animation:spin .8s linear infinite; }
  @keyframes spin { to { transform:rotate(360deg); } }
  .panel { display:block; }
  .card { background:var(--surface); border:1px solid var(--line); border-radius:var(--radius); box-shadow:var(--shadow); padding:20px 22px; margin:16px 0; min-width:0; }
  .section-head { display:flex; align-items:flex-start; justify-content:space-between; gap:12px; flex-wrap:wrap; margin-bottom:6px; }
  .section-head .eyebrow { color:var(--muted); font-size:11px; font-weight:600; letter-spacing:.04em; text-transform:none; }
  .hint { color:var(--muted); font-size:13px; margin:4px 0 12px; overflow-wrap:anywhere; }
  .chips { display:flex; flex-wrap:wrap; gap:6px; }
  .chip { display:inline-flex; align-items:center; gap:5px; min-height:24px; padding:2px 9px; border:1px solid var(--line); border-radius:999px; background:var(--surface-2); color:var(--muted); font-size:12px; line-height:1.4; white-space:normal; }
  .chip::before { content:""; width:6px; height:6px; border-radius:50%; background:currentColor; opacity:.8; flex:0 0 auto; }
  .chip-good { border-color:var(--ok); background:var(--ok-soft); color:var(--ok); }
  .chip-warn { border-color:var(--warn); background:var(--warn-soft); color:var(--warn); }
  .chip-bad { border-color:var(--danger); background:var(--danger-soft); color:var(--danger); }
  .chip-neutral { color:var(--muted); }
  .status-grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(195px,1fr)); gap:10px; margin:10px 0 0; }
  .status-tile { margin:0; padding:11px 12px; border:1px solid var(--line); border-radius:11px; background:var(--surface-2); min-width:0; }
  .status-tile dt { margin-bottom:4px; color:var(--muted); font-size:12px; }
  .status-tile dd { margin:0; min-width:0; overflow-wrap:anywhere; }
  .kv { display:grid; grid-template-columns:repeat(auto-fit,minmax(230px,1fr)); gap:8px 20px; margin:0; }
  .kv > div { border-bottom:1px dashed var(--line); padding:5px 0; min-width:0; }
  .kv dt { color:var(--muted); font-size:12px; }
  .kv dd { margin:0; overflow-wrap:anywhere; }
  .disclosure { margin-top:14px; border-top:1px solid var(--line); padding-top:8px; }
  .disclosure > summary { display:flex; align-items:center; min-height:44px; cursor:pointer; color:var(--accent); font-weight:600; font-size:13px; }
  .capability-list { display:flex; flex-wrap:wrap; gap:6px; list-style:none; padding:0; margin:6px 0 0; }
  .capability-list li { padding:3px 8px; border:1px solid var(--line); border-radius:6px; color:var(--muted); font-size:12px; }
  .toolbar { display:flex; flex-wrap:wrap; align-items:flex-end; gap:9px 10px; margin:4px 0 12px; }
  .toolbar label, .field { display:flex; flex-direction:column; gap:4px; min-width:0; color:var(--muted); font-size:12px; }
  .field-inline { flex-direction:row !important; align-items:center; gap:6px !important; min-height:44px; }
  .field-inline input { min-width:0; }
  input, select { min-height:44px; padding:8px 10px; border:1px solid var(--line-strong); border-radius:9px; background:var(--surface); color:var(--ink); font:inherit; font-size:13px; min-width:0; }
  input[type="search"] { min-width:230px; }
  input[type="checkbox"] { width:19px; height:19px; min-height:19px; padding:0; accent-color:var(--accent); }
  label.check { flex-direction:row; align-items:center; gap:8px; min-height:44px; color:var(--ink); font-size:13px; }
  button, .btn { display:inline-flex; align-items:center; justify-content:center; gap:5px; min-height:44px; padding:0 13px; border:1px solid var(--line-strong); border-radius:9px; background:var(--surface); color:var(--ink); font:inherit; font-size:13px; line-height:1.2; text-decoration:none; cursor:pointer; }
  button:hover, .btn:hover { border-color:var(--accent); background:var(--accent-soft); }
  button:disabled { cursor:not-allowed; opacity:.5; }
  button:disabled:hover { border-color:var(--line-strong); background:var(--surface); }
  .btn-primary { background:var(--accent); border-color:var(--accent); color:var(--accent-ink); font-weight:700; }
  .btn-primary:hover { background:var(--accent); border-color:var(--focus); filter:saturate(1.08); }
  .btn-danger { background:var(--danger); border-color:var(--danger); color:var(--surface); font-weight:700; }
  .btn-danger:hover { background:var(--danger); border-color:var(--danger); filter:saturate(1.08); }
  .btn-danger-ghost { color:var(--danger); border-color:var(--danger); }
  .btn-danger-ghost:hover { background:var(--danger-soft); border-color:var(--danger); }
  .btn-quiet { color:var(--accent); border-color:transparent; background:transparent; }
  .btn-small { min-height:44px; padding:0 10px; font-size:12.5px; }
  :focus-visible, button:focus-visible, a:focus-visible, summary:focus-visible, input:focus-visible, select:focus-visible { outline:3px solid var(--focus); outline-offset:2px; }
  button[aria-busy="true"] { cursor:progress; pointer-events:none; opacity:.65; }
  .table-scroll { width:100%; overflow-x:auto; border:1px solid var(--line); border-radius:11px; }
  table { border-collapse:collapse; width:100%; font-size:13px; }
  th, td { border-bottom:1px solid var(--line); padding:10px 9px; text-align:left; vertical-align:top; }
  th { color:var(--muted); font-size:12px; font-weight:600; background:var(--surface-2); white-space:nowrap; }
  tbody tr:last-child td { border-bottom:0; }
  .gist { font-weight:650; overflow-wrap:anywhere; }
  .quote { margin-top:3px; color:var(--muted); font-size:12.5px; overflow-wrap:anywhere; }
  .record-meta { margin-top:5px; color:var(--muted); font-size:11.5px; overflow-wrap:anywhere; }
  .record-meta code { font-size:11px; }
  .row-actions { display:flex; flex-wrap:wrap; gap:5px; min-width:207px; }
  .row-actions button { padding:0 10px; }
  .due { color:var(--danger); font-weight:700; }
  .empty { border:1px dashed var(--line-strong); border-radius:11px; padding:22px 18px; background:var(--surface-2); color:var(--muted); text-align:center; }
  .empty strong { display:block; color:var(--ink); margin-bottom:4px; }
  .empty p { margin:0; font-size:13px; }
  .pagination { display:flex; align-items:center; flex-wrap:wrap; gap:8px; margin:10px 0 0; }
  .pagination .hint { margin:0; }
  .state-line { margin:0 0 10px; }
  .dnm-list { list-style:none; padding:0; margin:8px 0 0; display:grid; gap:8px; }
  .dnm-list li { padding:10px 12px; border:1px solid var(--line); border-radius:10px; background:var(--surface-2); }
  .dnm-item-head { display:flex; align-items:center; justify-content:space-between; gap:8px; flex-wrap:wrap; }
  .dnm-target { font-weight:650; overflow-wrap:anywhere; }
  .dnm-meta { margin-top:4px; color:var(--muted); font-size:12px; overflow-wrap:anywhere; }
  .timeline { margin:6px 0 12px; padding-left:1.25em; }
  .timeline li { margin:0 0 10px; padding-left:2px; }
  .timeline .kind { color:var(--muted); font-size:11.5px; }
  .timeline .when { color:var(--muted); font-size:11.5px; }
  .context-box { margin:12px 0; padding:11px 13px; border:1px solid var(--line); border-left:3px solid var(--accent); border-radius:9px; background:var(--surface-2); overflow-wrap:anywhere; }
  .context-title { font-weight:650; }
  .context-meta { margin-top:3px; color:var(--muted); font-size:12px; }
  .dialog { width:min(560px,calc(100vw - 28px)); max-height:calc(100vh - 40px); padding:0; border:0; border-radius:16px; background:var(--surface); color:var(--ink); box-shadow:0 20px 70px rgba(0,0,0,.28); }
  .dialog-wide { width:min(760px,calc(100vw - 28px)); }
  .dialog::backdrop { background:rgba(10,15,20,.58); }
  .dialog-card { padding:21px 22px 18px; }
  .dialog h2 { padding-right:26px; }
  .dialog-body { margin-top:10px; font-size:14px; }
  .dialog-error { margin:8px 0 0; color:var(--danger); font-size:13px; }
  .dialog-actions { display:flex; justify-content:flex-end; flex-wrap:wrap; gap:8px; margin-top:16px; }
  dialog .dialog-close { position:absolute; right:10px; top:10px; width:44px; min-height:44px; padding:0; border-color:transparent; background:transparent; font-size:18px; }
  dialog { position:fixed; overflow:auto; }
  .export-summary { margin-top:10px; }
  .export-result { padding:12px 14px; border:1px solid var(--line); border-radius:11px; background:var(--surface-2); }
  .export-result .chips { margin-top:8px; }
  .raw-drawer { margin-top:18px; border:1px dashed var(--line-strong); border-radius:12px; padding:4px 14px 10px; }
  .raw-drawer > summary { display:flex; align-items:center; min-height:44px; cursor:pointer; color:var(--muted); font-size:13px; }
  .raw-drawer pre { margin:0; }
  footer.page-foot { margin-top:18px; color:var(--muted); font-size:12px; text-align:center; overflow-wrap:anywhere; }
  body.locked .page { opacity:.7; }
  @media (max-width: 760px) {
    .topbar-inner { padding:18px 16px 0; }
    .page { padding:2px 14px 36px; }
    .notice, .load-error { margin-left:14px; margin-right:14px; }
    .summary-strip { grid-template-columns:repeat(2,minmax(0,1fr)); }
    .card { padding:16px 14px; border-radius:13px; }
    .toolbar { align-items:stretch; }
    .toolbar > .field, .toolbar > .field-inline, .toolbar > input { flex:1 1 180px; }
    .toolbar > .field-inline { flex-direction:column !important; align-items:stretch; gap:4px !important; }
    .field-inline input[type="search"], .field-inline select { width:100%; min-width:0; }
    .toolbar button { flex:0 1 auto; }
    .table-scroll { overflow:visible; border:0; border-radius:0; }
    table.data-table, table.data-table tbody, table.data-table tr, table.data-table td { display:block; width:100%; }
    table.data-table thead { position:absolute; width:1px; height:1px; overflow:hidden; clip:rect(0 0 0 0); white-space:nowrap; }
    table.data-table tr { margin:9px 0; padding:9px 11px; border:1px solid var(--line); border-radius:11px; background:var(--surface-2); }
    table.data-table td { display:grid; grid-template-columns:82px minmax(0,1fr); gap:7px; padding:5px 0; border:0; }
    table.data-table td::before { content:attr(data-label); color:var(--muted); font-size:12px; padding-top:2px; }
    table.data-table td > * { min-width:0; }
    table.data-table td.cell-actions { display:block; padding-top:9px; margin-top:5px; border-top:1px dashed var(--line); }
    table.data-table td.cell-actions::before { display:block; margin-bottom:5px; }
    .row-actions { min-width:0; }
    .row-actions button { flex:1 1 auto; }
    .record-id { word-break:break-all; }
    .dialog-card { padding:18px 16px 14px; }
    .dialog { width:calc(100vw - 20px); }
  }
  @media (prefers-reduced-motion: reduce) {
    html { scroll-behavior:auto; }
    *, *::before, *::after { animation:none !important; transition:none !important; }
  }
</style>
</head>
<body>
<a class="skip-link" href="#main">跳到主要内容</a>
<header class="topbar">
  <div class="topbar-inner">
    <div class="title-row">
      <div>
        <p class="eyebrow">AssocWeave · Owner Console</p>
        <h1>${title}</h1>
        <p class="sub">本地主人控制台 · 仅本机回环地址 · owner:desk 权限 · 不需要安装 DSH 即可打开</p>
      </div>
      <div class="live-status" role="group" aria-label="连接状态">
        <span class="status-label">连接</span>
        <span id="conn-badge" class="chip chip-neutral" aria-live="polite">加载中…</span>
      </div>
    </div>
    <dl class="summary-strip" aria-label="控制台摘要">
      <div class="stat"><dt>记忆总数</dt><dd><span id="summary-records" class="stat-number">—</span><span id="summary-records-note" class="stat-note"></span></dd></div>
      <div class="stat"><dt>待处理</dt><dd><span id="summary-pending" class="stat-number">—</span><span id="summary-pending-note" class="stat-note">敏感卡 / 安全告知 / 到期 anchor</span></dd></div>
      <div class="stat"><dt>DoNotMention 生效</dt><dd><span id="summary-dnm" class="stat-number">—</span><span id="summary-dnm-note" class="stat-note"></span></dd></div>
      <div class="stat"><dt>审计记录</dt><dd><span id="summary-audits" class="stat-number">—</span><span class="stat-note">累计</span></dd></div>
    </dl>
    <nav class="tabs" aria-label="控制台分区">
      <a class="tab is-active" id="nav-sensitive" href="#sensitive" data-nav="sensitive" aria-current="page">敏感卡 <span id="nav-count-sensitive" class="nav-count" hidden></span></a>
      <a class="tab" id="nav-overview" href="#overview" data-nav="overview">概览</a>
      <a class="tab" id="nav-memory" href="#memory" data-nav="memory">记忆 <span id="nav-count-memory" class="nav-count" hidden></span></a>
      <a class="tab" id="nav-privacy" href="#privacy" data-nav="privacy">隐私与导出</a>
      <a class="tab" id="nav-audit" href="#audit" data-nav="audit">审计 / 断开</a>
    </nav>
  </div>
</header>
<p id="notice" class="notice" role="status" aria-live="polite"></p>
<div id="load-error" class="load-error" role="alert" hidden>
  <p id="load-error-text"></p>
  <button type="button" class="btn-danger-ghost" data-ui="retry-view">重试读取</button>
</div>
<div id="loading-state" class="loading-state" role="status" aria-live="polite"><span class="spinner" aria-hidden="true"></span>正在读取本地控制台…</div>
<main id="main" class="page" tabindex="-1" aria-label="主人设置与审计">
  <div class="panel" id="panel-sensitive" data-panel="sensitive">
    <section class="card" aria-labelledby="h-sensitive-cards">
      <div class="section-head">
        <div><p class="eyebrow">等待你决定</p><h2 id="h-sensitive-cards">敏感卡待确认</h2></div>
        <span id="sensitive-count-chip" class="chip chip-neutral">加载中</span>
      </div>
      <p class="hint">敏感内容写入前先出卡。接受＝写入；别提＝写入并加入 DoNotMention 硬过滤；别记＝不写入；删除＝不写入并丢弃草稿。过期草稿会被清掉。</p>
      <div id="sensitive-cards"></div>
    </section>
  </div>

  <div class="panel" id="panel-overview" data-panel="overview" hidden>
    <section class="card" aria-labelledby="h-connection">
      <div class="section-head">
        <div><p class="eyebrow">状态</p><h2 id="h-connection">连接状态</h2></div>
        <div id="connection-chips" class="chips"></div>
      </div>
      <p class="hint">先看这里：连接是否可用、自动读写是否正常，以及当前控制面的边界。</p>
      <div id="connection"></div>
      <details class="disclosure">
        <summary>本页的权限范围与限制</summary>
        <div id="capabilities"></div>
      </details>
    </section>
    <section class="card" aria-labelledby="h-global">
      <p class="eyebrow">总开关</p>
      <h2 id="h-global">全局暂停</h2>
      <p class="hint">全局暂停后，自动读写与投影停止；本页的查看、审计和手动治理仍然可用。</p>
      <p id="global-state" class="state-line" role="status"></p>
      <div class="toolbar">
        <button type="button" id="global-pause" class="btn-danger-ghost" data-ui="global-pause">全局暂停自动读写</button>
        <button type="button" id="global-resume" class="btn" data-ui="global-resume">恢复自动读写</button>
      </div>
    </section>
  </div>

  <div class="panel" id="panel-memory" data-panel="memory" hidden>
    <section class="card" aria-labelledby="h-memory">
      <div class="section-head">
        <div><p class="eyebrow">记忆库</p><h2 id="h-memory">记忆清单</h2></div>
        <span id="memory-total-chip" class="chip chip-neutral">加载中</span>
      </div>
      <p class="hint">暂停只影响自动召回，不会删除；删除会清空正文并留下 tombstone。点「为什么记得」查看来源链。</p>
      <div class="toolbar" aria-label="记忆工具">
        <button type="button" data-ui="refresh" class="btn">刷新视图</button>
      </div>
      <div class="toolbar" aria-label="记忆定位">
        <label class="field-inline">搜索 <input id="memory-query" type="search" maxlength="200" placeholder="id / gist / herWords / 来源引用"></label>
        <label class="field-inline">每页 <select id="memory-limit"><option value="20">20</option><option value="50" selected>50</option><option value="100">100</option></select></label>
        <button type="button" class="btn-primary" data-ui="memory-search">搜索</button>
        <button type="button" data-ui="memory-clear">清空条件</button>
        <button type="button" id="memory-prev" data-ui="memory-prev">上一页</button>
        <button type="button" id="memory-next" data-ui="memory-next">下一页</button>
      </div>
      <p id="memory-page" class="hint" role="status"></p>
      <div id="memory"></div>
    </section>
    <section class="card" aria-labelledby="h-safety">
      <div class="section-head">
        <div><p class="eyebrow">安全边界</p><h2 id="h-safety">安全告知（safety anchor）</h2></div>
        <span id="safety-count-chip" class="chip chip-neutral">加载中</span>
      </div>
      <p class="hint">safety anchor 写入后立即出现在这里；你可以确认（ack）或撤销（revoke → forget）。</p>
      <div id="safety"></div>
    </section>
    <section class="card" aria-labelledby="h-anchor">
      <div class="section-head">
        <div><p class="eyebrow">到期复核</p><h2 id="h-anchor">anchor 复核队列（reviewAt）</h2></div>
        <span id="anchor-count-chip" class="chip chip-neutral">加载中</span>
      </div>
      <p class="hint">到期只进入队列，不会自动改状态或删除；续期只改 reviewAt 并写 anchor_reviewed 审计。</p>
      <div id="anchors"></div>
    </section>
  </div>

  <div class="panel" id="panel-privacy" data-panel="privacy" hidden>
    <section class="card" aria-labelledby="h-dnm">
      <div class="section-head">
        <div><p class="eyebrow">硬过滤</p><h2 id="h-dnm">DoNotMention 免提清单</h2></div>
        <span id="dnm-count-chip" class="chip chip-neutral">加载中</span>
      </div>
      <p class="hint">添加后 read／recall／export 全部隐藏相关内容，不删除原记录；撤销后恢复可见。</p>
      <form id="dnm-form" class="toolbar" aria-label="添加 DoNotMention">
        <label class="field">适用范围 <select id="dnm-scope"><option value="owner:desk">owner:desk（主人）</option><option value="session:desk-1">session:desk-1（示范会话）</option></select></label>
        <label class="field">屏蔽对象 <select id="dnm-kind"><option value="term">term（禁词）</option><option value="record">record（记录）</option></select></label>
        <label class="field">禁词或记录 ID <input id="dnm-ref" type="text" required placeholder="要隐藏的词，或 recordId"></label>
        <label class="field">到期时间（可空） <input id="dnm-expires" type="text" placeholder="ISO 时间，如 2027-01-31T12:00:00Z"></label>
        <button type="button" class="btn-primary" data-ui="dnm-add">添加 DoNotMention</button>
      </form>
      <div id="dnm"></div>
    </section>
    <section class="card" aria-labelledby="h-export">
      <p class="eyebrow">带走一份</p>
      <h2 id="h-export">导出</h2>
      <p id="export-hint" class="hint">默认脱敏；任何模式都不含 DoNotMention 命中与 forgotten/tombstoned 记录。导出成功会写 settings_exported 审计。</p>
      <div class="toolbar">
        <label class="check"><input id="export-redact" type="checkbox" checked> 脱敏（推荐）</label>
        <button type="button" class="btn-primary" id="export-btn" data-ui="export">导出 JSON 文件</button>
        <button type="button" id="export-download" data-ui="export-download" hidden>再次下载</button>
      </div>
      <div id="export-summary" class="export-summary" aria-live="polite"></div>
      <details id="export-raw" class="disclosure" hidden>
        <summary>查看 JSON 原文（诊断用）</summary>
        <pre id="export-out" tabindex="0" aria-label="导出结果 JSON 原文"></pre>
      </details>
    </section>
  </div>

  <div class="panel" id="panel-audit" data-panel="audit" hidden>
    <section class="card" aria-labelledby="h-audit">
      <p class="eyebrow">留痕</p>
      <h2 id="h-audit">审计记录</h2>
      <p class="hint">筛选在服务端执行；翻页或筛选后刷新视图，条件会保留。动作名可用英文事件名，例如 record_paused。</p>
      <div class="toolbar" aria-label="审计筛选">
        <label class="field">动作 <input id="audit-action" type="text" placeholder="如 record_paused"></label>
        <label class="field">关键词 <input id="audit-query" type="search" placeholder="备注 / 对象 ID / 动作" maxlength="200"></label>
        <label class="field">起始时间 <input id="audit-since" type="text" placeholder="ISO，如 2027-01-01T00:00:00Z"></label>
        <label class="field">结束时间 <input id="audit-until" type="text" placeholder="ISO，可空"></label>
        <button type="button" class="btn-primary" data-ui="audit-filter">筛选审计</button>
        <button type="button" data-ui="audit-clear">清空筛选</button>
      </div>
      <div class="toolbar">
        <button type="button" id="audit-prev" data-ui="audit-prev">上一页</button>
        <button type="button" id="audit-next" data-ui="audit-next">下一页</button>
        <span id="audit-page" class="hint" role="status"></span>
      </div>
      <div id="audit"></div>
    </section>
    <section class="card" aria-labelledby="h-disconnect">
      <p class="eyebrow">连接治理</p>
      <h2 id="h-disconnect">断开连接</h2>
      <p class="hint">${escapeHtml(disconnectHint)}</p>
      <div class="toolbar">
        <button type="button" id="disconnect-request" class="btn-danger-ghost" data-ui="disconnect-request">请求断开</button>
        <button type="button" id="disconnect-confirm" class="btn-danger" data-ui="disconnect-confirm" hidden>确认断开（本地演示替身）</button>
      </div>
      <p id="disconnect-state" class="hint" role="status"></p>
    </section>
  </div>

  <details class="raw-drawer" id="raw-result">
    <summary>调试 · 最近一次原始响应</summary>
    <pre id="result" tabindex="0" aria-live="polite" aria-label="最近一次操作的原始响应"></pre>
  </details>
  <footer class="page-foot"><span id="generated-at"></span> · 仅本机回环地址 · 数据不会发往第三方</footer>
</main>

<dialog id="confirm-dialog" class="dialog" aria-modal="true" aria-labelledby="confirm-title" aria-describedby="confirm-body">
  <div class="dialog-card">
    <button type="button" class="dialog-close" data-ui="confirm-cancel" aria-label="关闭确认对话框">×</button>
    <h2 id="confirm-title">确认操作</h2>
    <div id="confirm-body" class="dialog-body"></div>
    <p id="confirm-error" class="dialog-error" role="alert" hidden></p>
    <div class="dialog-actions">
      <button type="button" data-ui="confirm-cancel">取消</button>
      <button type="button" id="confirm-accept" class="btn btn-primary" data-ui="confirm-accept">确认</button>
    </div>
  </div>
</dialog>
<dialog id="why-dialog" class="dialog dialog-wide" aria-modal="true" aria-labelledby="why-title">
  <div class="dialog-card">
    <button type="button" class="dialog-close" data-ui="why-close" aria-label="关闭来源链详情">×</button>
    <h2 id="why-title">为什么记得</h2>
    <div id="why-body" class="dialog-body"></div>
    <div class="dialog-actions"><button type="button" data-ui="why-close">关闭</button></div>
  </div>
</dialog>
<script>
(function () {
  'use strict';
  var TOKEN = ${token};
  var API_BASE = ${apiBaseLiteral};
  var LOCAL_CONFIRM = ${localDisconnectConfirm ? 'true' : 'false'};
  var noticeEl = document.getElementById('notice');
  var TABS = ['sensitive', 'overview', 'memory', 'privacy', 'audit'];
  var state = {
    view: null, pendingRequestId: null, query: '', offset: 0, limit: 50,
    audit: { action: '', query: '', since: '', until: '', offset: 0, limit: 20 },
    loading: false, actionBusy: false, confirm: null,
    exportData: null, tab: 'overview'
  };

  function esc(value) {
    return String(value === null || value === undefined ? '' : value)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function byId(id) { return document.getElementById(id); }
  function setText(id, value) { var el = byId(id); if (el) el.textContent = value; }
  function toggleClass(el, name, on) {
    if (!el || !el.classList) return;
    if (on) el.classList.add(name); else el.classList.remove(name);
  }
  function setAttr(el, name, value) {
    if (!el || typeof el.setAttribute !== 'function') return;
    if (value === null || value === undefined || value === false) {
      if (typeof el.removeAttribute === 'function') el.removeAttribute(name);
    } else {
      el.setAttribute(name, String(value));
    }
  }
  function setDisabled(id, disabled) {
    var el = byId(id);
    if (el && ('disabled' in el)) el.disabled = !!disabled;
    if (el) setAttr(el, 'aria-disabled', disabled ? 'true' : null);
  }
  function setBusy(trigger, busy) {
    if (!trigger) return;
    if ('disabled' in trigger) trigger.disabled = !!busy;
    setAttr(trigger, 'aria-busy', busy ? 'true' : null);
    toggleClass(trigger, 'is-busy', !!busy);
  }
  function setNotice(message, tone) {
    if (!noticeEl) return;
    noticeEl.textContent = message || '';
    noticeEl.hidden = !message;
    noticeEl.className = 'notice' + (tone ? ' notice-' + tone : '');
    setAttr(noticeEl, 'data-tone', tone || 'info');
  }
  function showResult(data) {
    var el = byId('result');
    if (!el) return;
    try { el.textContent = JSON.stringify(data, null, 2); }
    catch (error) { el.textContent = String(data); }
  }
  function errorMessage(data, status) {
    var code = data && data.code ? String(data.code) : '';
    var detail = data && data.detail ? String(data.detail) : '';
    var label = {
      NOT_OWNER: '没有主人访问权限，或 owner 会话已暂停/释放',
      INVALID: '请求没有通过校验',
      STALE: '视图已过期，请刷新后重试',
      UNAVAILABLE: '控制面暂时不可用'
    }[code] || ('请求失败（HTTP ' + status + '）');
    return (code ? '[' + code + '] ' : '') + label + (detail ? '：' + detail : '');
  }
  function successMessage(action) {
    return {
      pause: '已暂停这条记忆；自动召回会跳过它，直到你恢复。',
      resume: '已恢复这条记忆的自动召回。',
      retract: '已撤回这条记忆，不再自动召回。',
      delete: '已删除这条记忆并留下 tombstone。',
      'dnm.add': '已添加 DoNotMention 免提规则。',
      'dnm.revoke': '已撤销这条免提规则。',
      'global.pause': '已全局暂停自动读写。',
      'global.resume': '已恢复自动读写。',
      'anchor.review': '已更新 anchor 复核状态。',
      'safety.ack': '已确认这条安全告知。',
      'safety.revoke': '已撤销安全告知并遗忘对应 anchor。',
      'sensitive.accept': '已接受并写入这条敏感内容。',
      'sensitive.doNotMention': '已写入，并加入 DoNotMention 过滤。',
      'sensitive.doNotRemember': '已选择别记，草稿已丢弃。',
      'sensitive.delete': '已删除敏感卡并丢弃草稿。',
      'auth.check': '读取成功。'
    }[action] || ('已完成：' + action);
  }
  function loadingUi() {
    var el = byId('loading-state');
    if (el) el.hidden = !state.loading;
    toggleClass(document.body, 'is-loading', state.loading);
    setAttr(byId('main'), 'aria-busy', state.loading ? 'true' : null);
  }
  function clearLoadError() {
    var el = byId('load-error');
    if (el) el.hidden = true;
  }
  function showLoadError(message) {
    setText('load-error-text', message);
    var el = byId('load-error');
    if (el) el.hidden = false;
    loadingUi();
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
          setNotice(errorMessage(data, response.status), 'error');
        }
        return { status: response.status, data: data };
      });
    }).catch(function (error) {
      setNotice('网络请求失败：' + error + '。请确认本地控制台服务仍在运行，然后重试。', 'error');
      return { status: 0, data: null };
    });
  }

  function numberOrZero(value) { return typeof value === 'number' ? value : 0; }
  function chip(text, tone) {
    return '<span class="chip chip-' + (tone || 'neutral') + '">' + esc(text) + '</span>';
  }
  function yesNo(value) { return value ? '是' : '否'; }
  function human(map, value) {
    if (value === null || value === undefined || value === '') return '—';
    var key = String(value);
    return Object.prototype.hasOwnProperty.call(map, key) ? map[key] : key;
  }
  function percent(value) {
    if (typeof value !== 'number' || !isFinite(value)) return '—';
    return Math.round(value * 100) + '%';
  }
  function fmtTime(value) {
    if (!value) return '—';
    var date = new Date(value);
    if (isNaN(date.getTime())) return '<span class="mono">' + esc(value) + '</span>';
    var shown;
    try { shown = date.toLocaleString('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }); }
    catch (error) { shown = String(value); }
    return '<time datetime="' + esc(value) + '" title="' + esc(value) + '">' + esc(shown) + '</time>';
  }
  var STATE_LABELS = { active: '生效', provisional: '暂定', confirmed: '已确认', withdrawn: '已撤回', revoked: '已撤销', forgotten: '已遗忘', retracted: '已撤回', superseded: '已被替代', disputed: '有争议', archived: '已归档' };
  var ENTRY_LABELS = { curiosity: '好奇记录', anchor: '主人锚点', semantic: '语义记忆', event: '事件', diary: '日记' };
  var KIND_LABELS = { episodic: '情节记忆', semantic: '语义记忆', procedural: '程序记忆', prospective: '未来记忆' };
  var SENSITIVITY_LABELS = { none: '不敏感', low: '低敏感', medium: '中敏感', high: '高敏感', safety: '安全相关' };
  var ANCHOR_KIND_LABELS = { preference: '偏好约定', safety: '安全边界' };
  var ACTOR_LABELS = { owner: '主人', her: '她', provider: '系统' };
  var AUDIT_ACTION_LABELS = {
    anchor_recorded: '记录 anchor', anchor_reviewed: '复核 anchor', appraisal_recorded: '自评已记录',
    question_opened: '提出问题', record_created: '创建记忆', record_paused: '暂停记忆', record_resumed: '恢复记忆',
    record_retracted: '撤回记忆', record_deleted: '删除记忆', do_not_mention_added: '添加免提规则',
    do_not_mention_revoked: '撤销免提规则', global_paused: '全局暂停', global_resumed: '恢复自动读写',
    settings_exported: '导出设置数据', disconnect_requested: '请求断开连接', connection_confirmed: '确认断开连接',
    safety_acknowledged: '确认安全告知', safety_revoked: '撤销安全告知', sensitive_card_accepted: '接受敏感卡',
    sensitive_card_resolved: '处理敏感卡', why_remembered: '查看记忆来源'
  };
  var ERROR_LABELS = { sensitiveCardsUnavailable: '敏感卡队列暂不可用' };

  function showTab(name) {
    if (TABS.indexOf(name) < 0) name = 'sensitive';
    state.tab = name;
    for (var i = 0; i < TABS.length; i += 1) {
      var id = TABS[i];
      var panel = byId('panel-' + id);
      if (panel) panel.hidden = id !== name;
      var link = byId('nav-' + id);
      if (link) {
        toggleClass(link, 'is-active', id === name);
        setAttr(link, 'aria-current', id === name ? 'page' : null);
      }
    }
  }
  function currentHashTab() {
    var hash = '';
    try { hash = (window.location && window.location.hash) || ''; } catch (error) { hash = ''; }
    hash = hash.replace(/^#/, '');
    return TABS.indexOf(hash) >= 0 ? hash : null;
  }

  function renderSummary(view) {
    var c = view.counts || {};
    var pending = numberOrZero(c.pendingSensitiveCards) + numberOrZero(c.pendingSafetyNotices) + numberOrZero(c.anchorReviewDue);
    setText('summary-records', String(numberOrZero(c.records)));
    setText('summary-records-note', '已暂停 ' + numberOrZero(c.paused) + ' · anchor ' + numberOrZero(c.anchors));
    setText('summary-pending', String(pending));
    setText('summary-dnm', String(numberOrZero(c.doNotMentionActive)));
    setText('summary-dnm-note', '共 ' + numberOrZero(c.doNotMentionTotal) + ' 条规则');
    setText('summary-audits', String(numberOrZero(c.audits)));
    var sensitiveBadge = byId('nav-count-sensitive');
    if (sensitiveBadge) {
      var pendingSensitive = numberOrZero(c.pendingSensitiveCards);
      sensitiveBadge.textContent = pendingSensitive > 0 ? String(pendingSensitive) : '';
      sensitiveBadge.hidden = !(pendingSensitive > 0);
    }
    var badge = byId('nav-count-memory');
    if (badge) {
      var pendingMemory = numberOrZero(c.pendingSafetyNotices) + numberOrZero(c.anchorReviewDue);
      badge.textContent = pendingMemory > 0 ? String(pendingMemory) : '';
      badge.hidden = !(pendingMemory > 0);
    }
  }

  function renderConnection(view) {
    var c = view.connection || {};
    var d = view.data || {};
    var s = view.shared || {};
    var connectedChip = c.connected
      ? (c.globallyPaused ? chip('已连接 · 全局暂停', 'warn') : chip('已连接', 'good'))
      : chip('未连接', 'bad');
    var chips = byId('connection-chips');
    if (chips) chips.innerHTML = connectedChip + (c.enabled ? chip('已启用', 'good') : chip('未启用', 'bad')) + (c.paused ? chip('会话暂停', 'warn') : chip('会话运行中', 'good'));
    var html = '<dl class="status-grid">' +
      '<div class="status-tile"><dt>当前连接</dt><dd>' + connectedChip + '</dd></div>' +
      '<div class="status-tile"><dt>自动读写</dt><dd>' + (c.automaticEnabled ? chip('正常', 'good') : chip('已暂停', 'warn')) + '</dd></div>' +
      '<div class="status-tile"><dt>会话绑定</dt><dd>' + (c.bound ? chip('已绑定 owner:desk', 'good') : chip('未绑定', 'bad')) + '</dd></div>' +
      '<div class="status-tile"><dt>共享访问</dt><dd>' + (s.sharedAccessEnabled ? chip('已启用', 'warn') : chip('未启用', 'neutral')) + '</dd></div>' +
      '</dl>';
    html += '<h3>数据与边界</h3><dl class="kv">' +
      '<div><dt>数据路径</dt><dd><code>' + esc(d.path === null || d.path === undefined ? '未提供（不猜路径）' : d.path) + '</code></dd></div>' +
      '<div><dt>存储 / schema</dt><dd>' + esc(d.storage || '—') + ' / ' + esc(d.schemaVersion || '—') + '</dd></div>' +
      '<div><dt>owner / channel</dt><dd><code>' + esc(c.ownerId || '—') + '</code> · ' + esc(c.channel || '—') + '</dd></div>' +
      '<div><dt>session</dt><dd><code>' + esc(c.sessionId || '—') + '</code></dd></div>' +
      '<div><dt>shared 模式</dt><dd>' + esc(s.mode || '—') + ' · 已知 ' + yesNo(s.sharedKnown) + '</dd></div>' +
      '<div><dt>shared 限制</dt><dd>' + esc(s.limitation || '—') + '</dd></div>' +
      '<div><dt>provider / policy</dt><dd>' + esc(d.providerId || '—') + ' · ' + esc(d.policyVersion || '—') + '</dd></div>' +
      '<div><dt>本视图生成于</dt><dd>' + fmtTime(view.generatedAt || view.now) + '</dd></div>' +
      '</dl>';
    var el = byId('connection');
    if (el) el.innerHTML = html;
  }

  function renderCapabilities(view) {
    var list = Array.isArray(view.capabilities) ? view.capabilities : [];
    var labels = {
      'connection.read':'读取连接状态', 'shared.read':'读取共享状态', 'memory.list':'列出记忆', 'memory.search':'搜索记忆',
      'memory.get':'查看单条记忆', 'memory.pause':'暂停记忆', 'memory.resume':'恢复记忆', 'memory.delete':'删除记忆',
      'memory.retract':'撤回记忆', 'memory.why':'查看记忆来源', 'doNotMention.list':'查看免提清单',
      'doNotMention.add':'添加免提规则', 'doNotMention.revoke':'撤销免提规则', 'globalPause.read':'读取全局暂停状态',
      'globalPause.pause':'全局暂停', 'globalPause.resume':'恢复全局自动读写', 'anchorReview.list':'查看复核队列',
      'anchorReview.review':'复核 anchor', 'sensitiveCards.list':'查看敏感卡', 'sensitiveCards.resolve':'处理敏感卡',
      'safetyNotices.list':'查看安全告知', 'safetyNotices.acknowledge':'确认安全告知', 'safetyNotices.revoke':'撤销安全告知',
      'audit.list':'查看审计记录', 'export':'导出数据', 'disconnect':'断开连接'
    };
    var html = '<p class="hint">以下能力由本地 owner:desk 会话提供；是否执行仍由服务端 Session Gate 与 owner token 决定。</p>';
    if (list.length === 0) html += '<p class="muted">当前视图没有报告可用能力。</p>';
    else html += '<ul class="capability-list">' + list.map(function (name) { return '<li>' + esc(labels[name] || name) + '</li>'; }).join('') + '</ul>';
    var limitations = Array.isArray(view.limitations) ? view.limitations : [];
    if (limitations.length) html += '<ul class="hint">' + limitations.map(function (line) { return '<li>' + esc(line) + '</li>'; }).join('') + '</ul>';
    var el = byId('capabilities');
    if (el) el.innerHTML = html;
  }

  function renderGlobal(view) {
    var c = view.connection || {};
    var paused = !!c.globallyPaused;
    var el = byId('global-state');
    if (el) el.innerHTML = paused ? chip('已全局暂停', 'warn') + ' <span class="muted">自动读写不会运行，直到你恢复。</span>' : chip('自动读写正常', 'good') + ' <span class="muted">没有全局暂停。</span>';
    setDisabled('global-pause', paused);
    setDisabled('global-resume', !paused);
  }

  function renderMemory(view) {
    var memory = view.memory || {};
    var records = memory.records || [];
    var offset = typeof memory.offset === 'number' ? memory.offset : 0;
    var limit = typeof memory.limit === 'number' ? memory.limit : 50;
    var total = typeof memory.total === 'number' ? memory.total : records.length;
    var count = records.length;
    var from = count > 0 ? offset + 1 : 0;
    var to = offset + count;
    var queryNote = memory.query ? '，查询“' + memory.query + '”' : '';
    var pageNote = '共 ' + total + ' 条' + queryNote + '；第 ' + from + '–' + to + ' 条（每页 ' + limit + '，offset ' + offset + '；已暂停 ' + numberOrZero(view.counts && view.counts.paused) + '，anchor ' + numberOrZero(view.counts && view.counts.anchors) + '）。';
    var queryInput = byId('memory-query');
    if (queryInput) queryInput.value = typeof memory.query === 'string' ? memory.query : '';
    var limitInput = byId('memory-limit');
    if (limitInput) limitInput.value = String(limit);
    var pageEl = byId('memory-page');
    if (pageEl) pageEl.textContent = pageNote;
    setDisabled('memory-prev', !(offset > 0));
    setDisabled('memory-next', !(offset + count < total));
    var totalChip = byId('memory-total-chip');
    if (totalChip) totalChip.textContent = '共 ' + total + ' 条';
    if (records.length === 0) {
      var empty = memory.query
        ? '<div class="empty"><strong>没有匹配的记忆</strong><p>没有找到与“' + esc(memory.query) + '”匹配的记录。可以清空搜索或换一个关键词。</p></div>'
        : '<div class="empty"><strong>还没有记忆</strong><p>等一次对话或觉察写入后，这里会出现记录；也可以先用 --seed 的演示库体验。</p></div>';
      byId('memory').innerHTML = empty;
      return;
    }
    var rows = records.map(function (r) {
      var stateText = r.paused ? '已暂停' : human(STATE_LABELS, r.state);
      var stateTone = r.paused ? 'warn' : (r.state === 'active' ? 'good' : 'neutral');
      var toggle = r.paused
        ? '<button type="button" class="btn" data-ui="resume" data-id="' + esc(r.id) + '">恢复</button>'
        : '<button type="button" class="btn" data-ui="pause" data-id="' + esc(r.id) + '">暂停</button>';
      var entry = human(ENTRY_LABELS, r.entry || r.kind);
      var kind = r.kind ? ' · ' + human(KIND_LABELS, r.kind) : '';
      var sensitivity = human(SENSITIVITY_LABELS, r.sensitivity);
      var sensitivityTone = (r.sensitivity && r.sensitivity !== 'none') ? 'warn' : 'neutral';
      return '<tr data-record="' + esc(r.id) + '">' +
        '<td data-label="记忆"><div class="gist">' + esc(r.gist || '（无摘要）') + '</div>' +
        (r.herWords ? '<div class="quote">“' + esc(r.herWords) + '”</div>' : '') +
        '<div class="record-meta"><code>' + esc(r.id) + '</code><br>' + esc(entry) + kind + '</div></td>' +
        '<td data-label="状态">' + chip(stateText, stateTone) + '<div class="record-meta">' + esc(human(ENTRY_LABELS, r.entry)) + ' · 敏感度 ' + esc(sensitivity) + '</div></td>' +
        '<td data-label="信号">' + chip('置信度 ' + percent(r.confidence), 'neutral') + '<div class="record-meta">' + esc(sensitivity) + ' · 好奇 ' + esc(human({ fresh: '新鲜', curious: '好奇', resolved: '已解决', paused: '已暂停' }, r.curiosityState)) + '</div></td>' +
        '<td data-label="最近触碰">' + fmtTime(r.lastTouchedAt) + '<div class="record-meta">已触碰 ' + esc(r.touchCount) + ' 次</div></td>' +
        '<td data-label="操作" class="cell-actions"><div class="row-actions">' + toggle +
        ' <button type="button" class="btn" data-ui="why" data-id="' + esc(r.id) + '">为什么记得</button>' +
        ' <button type="button" class="btn" data-ui="retract" data-id="' + esc(r.id) + '">撤回</button>' +
        ' <button type="button" class="btn btn-danger-ghost" data-ui="delete" data-id="' + esc(r.id) + '">删除</button></div></td>' +
        '</tr>';
    }).join('');
    byId('memory').innerHTML = '<div class="table-scroll" tabindex="0" role="region" aria-label="记忆清单表格，可横向滚动"><table class="data-table"><thead><tr><th>记忆</th><th>状态</th><th>信号</th><th>最近触碰</th><th>操作</th></tr></thead><tbody>' + rows + '</tbody></table></div>';
  }

  function renderSensitiveCards(view) {
    var section = view.sensitiveCards || { cards: [], total: 0, count: 0, available: false };
    var cards = section.cards || [];
    var chipEl = byId('sensitive-count-chip');
    if (chipEl) chipEl.textContent = '待确认 ' + numberOrZero(section.total) + ' 张';
    if (cards.length === 0) {
      var empty = (section.available === false || section.errorCode)
        ? '<div class="empty"><strong>敏感卡队列暂时不可用</strong><p>' + esc(section.errorCode || '未接控制面') + ' 未返回数据。可以刷新视图重试。</p><button type="button" data-ui="refresh">重试读取</button></div>'
        : '<div class="empty"><strong>没有待确认的敏感卡</strong><p>被判定为敏感的新内容出现时，会在这里先等你决定。</p></div>';
      byId('sensitive-cards').innerHTML = empty;
      return;
    }
    var rows = cards.map(function (card) {
      var preview = card.preview || {};
      var categories = (card.categories || preview.categories || []).join('、');
      return '<tr data-card="' + esc(card.id) + '">' +
        '<td data-label="预览"><div class="gist">' + esc(preview.gist || '（无摘要）') + '</div>' +
        (preview.herWords ? '<div class="quote">“' + esc(preview.herWords) + '”</div>' : '') +
        '<div class="record-meta"><code>' + esc(card.id) + '</code> · ' + esc(card.entry || '') + (preview.anchorKind ? ' · ' + esc(human(ANCHOR_KIND_LABELS, preview.anchorKind)) : '') + '</div></td>' +
        '<td data-label="状态">' + chip('待确认', 'warn') + '<div class="record-meta">' + esc(categories || '未分类') + '</div></td>' +
        '<td data-label="到期">' + fmtTime(card.expiresAt) + '</td>' +
        '<td data-label="操作" class="cell-actions"><div class="row-actions">' +
        '<button type="button" class="btn-primary" data-ui="sensitive-accept" data-id="' + esc(card.id) + '">接受并写入</button>' +
        ' <button type="button" class="btn" data-ui="sensitive-dnm" data-id="' + esc(card.id) + '">别提</button>' +
        ' <button type="button" class="btn" data-ui="sensitive-dnmr" data-id="' + esc(card.id) + '">别记</button>' +
        ' <button type="button" class="btn btn-danger-ghost" data-ui="sensitive-delete" data-id="' + esc(card.id) + '">删除</button></div></td></tr>';
    }).join('');
    byId('sensitive-cards').innerHTML = '<p class="hint">待确认 ' + numberOrZero(section.total) + ' 张；当前显示 ' + cards.length + ' 张。</p>' +
      '<div class="table-scroll" tabindex="0" role="region" aria-label="敏感卡待确认表格"><table class="data-table"><thead><tr><th>预览</th><th>状态</th><th>到期</th><th>操作</th></tr></thead><tbody>' + rows + '</tbody></table></div>';
  }

  function renderDnm(view) {
    var items = ((view.doNotMention && view.doNotMention.doNotMentions) || []);
    var chipEl = byId('dnm-count-chip');
    if (chipEl) chipEl.textContent = '当前 ' + numberOrZero(view.counts && view.counts.doNotMentionActive) + ' 条生效';
    var rows = items.map(function (d) {
      var target = d.target && typeof d.target === 'object' ? d.target : {};
      var kind = target.kind === 'term' ? '禁词' : (target.kind === 'record' ? '记录' : (target.kind || '对象'));
      var revoke = d.activeNow ? ' <button type="button" class="btn btn-danger-ghost" data-ui="dnm-revoke" data-id="' + esc(d.id) + '">撤销</button>' : '';
      return '<li><div class="dnm-item-head"><span class="dnm-target">' + esc(kind) + '：' + esc(target.ref || '—') + '</span>' +
        chip(d.activeNow ? '生效中' : (d.expired ? '已过期' : human(STATE_LABELS, d.state)), d.activeNow ? 'good' : 'neutral') + '</div>' +
        '<div class="dnm-meta">范围 ' + esc(d.scope || '—') + ' · 来源 ' + esc(d.source || '—') + ' · 状态 ' + esc(human(STATE_LABELS, d.state)) + ' · 到期 ' + (d.expiresAt ? fmtTime(d.expiresAt) : '永不过期') + '</div>' +
        '<div class="dnm-meta"><code>' + esc(d.id) + '</code>' + revoke + '</div></li>';
    }).join('');
    byId('dnm').innerHTML = rows ? '<ul class="dnm-list">' + rows + '</ul>' : '<div class="empty"><strong>还没有免提规则</strong><p>在上方填一个禁词或记录 ID，就能让它在 read / recall / export 中隐藏。</p></div>';
  }

  function renderAnchors(view) {
    var section = view.anchorReview || { items: [], dueCount: 0, upcomingCount: 0 };
    var items = section.items || [];
    var chipEl = byId('anchor-count-chip');
    if (chipEl) chipEl.textContent = '到期 ' + numberOrZero(section.dueCount) + ' · 未到期 ' + numberOrZero(section.upcomingCount);
    if (items.length === 0) {
      byId('anchors').innerHTML = '<div class="empty"><strong>没有 anchor 复核项</strong><p>当前队列为空。到期 ' + numberOrZero(section.dueCount) + '，未到期 ' + numberOrZero(section.upcomingCount) + '。</p></div>';
      return;
    }
    var rows = items.map(function (item) {
      return '<tr>' +
        '<td data-label="记录"><div class="gist">' + esc(item.gist || '（无摘要）') + '</div><div class="record-meta"><code>' + esc(item.recordId) + '</code></div></td>' +
        '<td data-label="类型与来源">' + esc(human(ANCHOR_KIND_LABELS, item.anchorKind)) + '<div class="record-meta">' + esc(item.anchorSourceRef || '—') + '</div></td>' +
        '<td data-label="复核时间" class="' + (item.due ? 'due' : '') + '">' + (item.due ? '已到期' : '未到期') + '<div class="record-meta">' + fmtTime(item.reviewAt) + '</div></td>' +
        '<td data-label="状态">' + chip(item.paused ? '已暂停' : human(STATE_LABELS, item.state), item.paused ? 'warn' : 'neutral') + '</td>' +
        '<td data-label="操作" class="cell-actions"><div class="row-actions">' +
        '<button type="button" class="btn" data-ui="anchor-renew" data-id="' + esc(item.recordId) + '">续期</button>' +
        ' <button type="button" class="btn btn-danger-ghost" data-ui="anchor-retract" data-id="' + esc(item.recordId) + '">撤回</button></div></td>' +
        '</tr>';
    }).join('');
    byId('anchors').innerHTML = '<p class="hint">到期 ' + numberOrZero(section.dueCount) + '，未到期 ' + numberOrZero(section.upcomingCount) + '。</p>' +
      '<div class="table-scroll" tabindex="0" role="region" aria-label="anchor 复核队列表格"><table class="data-table"><thead><tr><th>记录</th><th>类型与来源</th><th>复核时间</th><th>状态</th><th>操作</th></tr></thead><tbody>' + rows + '</tbody></table></div>';
  }

  function renderSafety(view) {
    var section = view.safetyNotices || { notices: [], total: 0, pendingCount: 0 };
    var items = section.notices || [];
    var chipEl = byId('safety-count-chip');
    if (chipEl) chipEl.textContent = '共 ' + numberOrZero(section.total) + ' · 待确认 ' + numberOrZero(section.pendingCount);
    if (items.length === 0) {
      byId('safety').innerHTML = '<div class="empty"><strong>暂无安全告知</strong><p>写下 safety anchor 后，告知会出现在这里。</p></div>';
      return;
    }
    var STATUS = { pending: '待确认', acknowledged: '已确认', revoked: '已撤销' };
    var rows = items.map(function (item) {
      var actions = '';
      if (item.status === 'pending') actions += '<button type="button" class="btn-primary" data-ui="safety-ack" data-id="' + esc(item.recordId) + '">确认</button> ';
      if (item.canRevoke) actions += '<button type="button" class="btn btn-danger-ghost" data-ui="safety-revoke" data-id="' + esc(item.recordId) + '">撤销并遗忘</button>';
      return '<tr><td data-label="告知"><div class="gist">' + esc(item.gist || '（无摘要）') + '</div><div class="record-meta"><code>' + esc(item.recordId) + '</code></div></td>' +
        '<td data-label="来源">' + esc(item.anchorSourceRef || '—') + '</td>' +
        '<td data-label="状态与内容">' + chip(human(STATUS, item.status), item.status === 'pending' ? 'warn' : 'neutral') + '<div class="record-meta">' + esc(item.message || '') + '</div></td>' +
        '<td data-label="操作" class="cell-actions"><div class="row-actions">' + (actions || '<span class="muted">无需操作</span>') + '</div></td></tr>';
    }).join('');
    byId('safety').innerHTML = '<p class="hint">共 ' + numberOrZero(section.total) + ' 条；待确认 ' + numberOrZero(section.pendingCount) + '。</p>' +
      '<div class="table-scroll" tabindex="0" role="region" aria-label="安全告知表格"><table class="data-table"><thead><tr><th>告知</th><th>来源</th><th>状态与内容</th><th>操作</th></tr></thead><tbody>' + rows + '</tbody></table></div>';
  }

  function auditAction(raw) { return human(AUDIT_ACTION_LABELS, raw); }
  function auditTable(audits) {
    var list = audits || [];
    if (list.length === 0) return '<div class="empty"><strong>没有匹配的审计记录</strong><p>当前筛选条件下没有结果。可以清空筛选后再看。</p></div>';
    var rows = list.map(function (a) {
      var actionLabel = auditAction(a.action);
      var actionHtml = actionLabel === a.action ? '<code>' + esc(a.action) + '</code>' : '<span>' + esc(actionLabel) + '</span><div class="record-meta"><code>' + esc(a.action) + '</code></div>';
      return '<tr><td data-label="时间">' + fmtTime(a.at) + '</td><td data-label="操作者">' + esc(human(ACTOR_LABELS, a.actor)) + '</td>' +
        '<td data-label="动作">' + actionHtml + '</td><td data-label="对象"><span>' + esc(a.objectType || '—') + '</span><div class="record-meta"><code>' + esc(a.objectId || '—') + '</code></div></td>' +
        '<td data-label="备注">' + esc(a.note || '—') + '</td></tr>';
    }).join('');
    return '<div class="table-scroll" tabindex="0" role="region" aria-label="审计记录表格"><table class="data-table"><thead><tr><th>时间</th><th>操作者</th><th>动作</th><th>对象</th><th>备注</th></tr></thead><tbody>' + rows + '</tbody></table></div>';
  }
  function syncAuditInputs() {
    var action = byId('audit-action'); if (action) action.value = state.audit.action || '';
    var query = byId('audit-query'); if (query) query.value = state.audit.query || '';
    var since = byId('audit-since'); if (since) since.value = state.audit.since || '';
    var until = byId('audit-until'); if (until) until.value = state.audit.until || '';
  }
  function renderAudit(view) {
    var audit = view.audit || { audits: [], total: 0, count: 0, limit: 20, offset: 0 };
    var audits = audit.audits || [];
    if (typeof audit.limit === 'number') state.audit.limit = audit.limit;
    if (typeof audit.offset === 'number') state.audit.offset = audit.offset;
    syncAuditInputs();
    var from = audits.length > 0 ? state.audit.offset + 1 : 0;
    var to = state.audit.offset + audits.length;
    setText('audit-page', '共 ' + numberOrZero(audit.total) + ' 条；当前第 ' + from + '–' + to + ' 条（每页 ' + state.audit.limit + '）。');
    setDisabled('audit-prev', !(state.audit.offset > 0));
    setDisabled('audit-next', !(state.audit.offset + audits.length < numberOrZero(audit.total)));
    byId('audit').innerHTML = auditTable(audits);
  }

  function renderExport(view) {
    var ex = view.export || {};
    var el = byId('export-hint');
    if (el) {
      el.textContent = ex.available === false
        ? '当前控制面未提供导出能力；可以先查看审计记录。'
        : '默认脱敏；任何模式都不含 DoNotMention 命中与 forgotten/tombstoned 记录。导出成功会写 settings_exported 审计。格式：' + (ex.format || view.data && view.data.exportFormat || '—') + '。';
    }
    setDisabled('export-btn', ex.available === false);
  }

  function renderDisconnect(view) {
    var d = view.disconnect || {};
    var button = byId('disconnect-request');
    if (button && ('disabled' in button)) button.disabled = d.supported === false;
    var confirmButton = byId('disconnect-confirm');
    if (confirmButton && LOCAL_CONFIRM) confirmButton.hidden = !state.pendingRequestId;
    var el = byId('disconnect-state');
    if (el) {
      if (state.pendingRequestId) el.textContent = 'pending 请求：' + state.pendingRequestId + '（等待 owner 确认）';
      else if (d.supported === false) el.textContent = '当前连接不支持断开请求。';
      else if (LOCAL_CONFIRM) el.textContent = '尚未发出断开请求。';
      else el.textContent = '尚未发出断开请求；真实 fish 的确认在 fish 自己的设置页完成。';
    }
  }

  function render(view) {
    document.body.classList.remove('locked');
    var c = view.connection || {};
    var badge = byId('conn-badge');
    if (badge) {
      badge.textContent = c.connected ? (c.globallyPaused ? '已连接 · 全局暂停' : '已连接') : '未连接';
      badge.className = 'chip ' + (c.connected ? (c.globallyPaused ? 'chip-warn' : 'chip-good') : 'chip-bad');
    }
    renderSummary(view);
    renderConnection(view);
    renderCapabilities(view);
    renderGlobal(view);
    renderMemory(view);
    renderDnm(view);
    renderAnchors(view);
    renderSafety(view);
    renderSensitiveCards(view);
    renderAudit(view);
    renderExport(view);
    renderDisconnect(view);
    var generatedEl = byId('generated-at');
    if (generatedEl) generatedEl.innerHTML = '视图生成于 ' + fmtTime(view.generatedAt || view.now);
    state.loading = false;
    loadingUi();
    clearLoadError();
  }

  function appendViewParams(params) {
    if (state.query) params.set('query', state.query);
    params.set('recordLimit', String(state.limit));
    params.set('offset', String(state.offset));
    if (state.audit.action) params.set('auditAction', state.audit.action);
    if (state.audit.query) params.set('auditQuery', state.audit.query);
    if (state.audit.since) params.set('auditSince', state.audit.since);
    if (state.audit.until) params.set('auditUntil', state.audit.until);
    params.set('auditLimit', String(state.audit.limit));
    params.set('auditOffset', String(state.audit.offset));
  }

  function loadView() {
    state.loading = true;
    loadingUi();
    var params = new URLSearchParams();
    appendViewParams(params);
    return fetch(API_BASE + '/api/view?' + params.toString(), {
      headers: { 'x-settings-token': TOKEN }, cache: 'no-store'
    }).then(function (response) {
      return response.json().catch(function () { return null; }).then(function (data) {
        if (!response.ok || !data || data.ok !== true) {
          state.loading = false;
          var message = errorMessage(data, response.status);
          showLoadError(message + '。可以点「重试读取」；如果凭证失效，请重新打开服务器打印的本地地址。');
          if (response.status === 403) {
            var badge = byId('conn-badge');
            if (badge) { badge.textContent = '不可用'; badge.className = 'chip chip-bad'; }
          }
          setNotice(message, 'error');
          return { status: response.status, data: data };
        }
        var memory = data.memory || {};
        if (typeof memory.query === 'string') state.query = memory.query;
        if (typeof memory.offset === 'number') state.offset = memory.offset;
        if (typeof memory.limit === 'number') state.limit = memory.limit;
        var records = memory.records || [];
        var total = typeof memory.total === 'number' ? memory.total : 0;
        if (records.length === 0 && state.offset > 0 && total >= 0) {
          var pageSize = state.limit > 0 ? state.limit : 50;
          var lastOffset = total > 0 ? Math.floor((total - 1) / pageSize) * pageSize : 0;
          if (lastOffset !== state.offset) { state.offset = lastOffset; return loadView(); }
        }
        state.view = data;
        render(data);
        return { status: response.status, data: data };
      });
    }).catch(function (error) {
      state.loading = false;
      loadingUi();
      var message = '无法连接本地控制台服务：' + error + '。请确认终端里的服务仍在运行，然后重试。';
      showLoadError(message);
      setNotice(message, 'error');
      return { status: 0, data: null };
    });
  }

  function finishAction(action, payload, trigger) {
    if (state.actionBusy) {
      setNotice('上一项操作还在处理中，请稍候。', 'info');
      return Promise.resolve({ status: 0, data: null });
    }
    state.actionBusy = true;
    setBusy(trigger, true);
    function done() { state.actionBusy = false; setBusy(trigger, false); }
    return api(action, payload).then(function (result) {
      var data = result.data;
      var ok = result.status >= 200 && result.status < 300 && data && data.ok === true;
      if (!ok) {
        if (action.indexOf('sensitive.') === 0) return loadView().then(function () { done(); return result; });
        done();
        return result;
      }
      if (action === 'why') { renderWhy(data); setNotice('已加载这条记忆的来源链。', 'success'); }
      else if (action === 'export') { showExport(data); }
      else if (action === 'disconnect.request') {
        state.pendingRequestId = data.requestId || null;
        storePendingRequestId(state.pendingRequestId);
        setNotice(state.pendingRequestId ? '已发出断开请求，等待 owner 确认（请求 ' + state.pendingRequestId + '）。' : '没有返回 pending requestId。', state.pendingRequestId ? 'success' : 'warn');
      } else if (action === 'disconnect.confirm') {
        state.pendingRequestId = null; storePendingRequestId(null);
        setNotice('已在本地演示替身中确认断开。', 'success');
      } else setNotice(successMessage(action), 'success');
      // The mutation is complete once the action response arrived. Release
      // the busy guard before the follow-up view refresh so a user (or the
      // legacy DOM test) can act on the next result without racing a reload.
      done();
      return loadView().then(function () { return result; }, function () { return result; });
    }).catch(function (error) {
      done();
      setNotice('操作失败：' + error + '。没有确认成功，请检查状态后重试。', 'error');
      return { status: 0, data: null };
    });
  }

  function storePendingRequestId(id) {
    try { if (id) window.sessionStorage.setItem('assoc-weave.settings.pendingDisconnect', id); else window.sessionStorage.removeItem('assoc-weave.settings.pendingDisconnect'); } catch (error) { /* storage may be unavailable */ }
  }
  function readPendingRequestId() {
    try { return window.sessionStorage.getItem('assoc-weave.settings.pendingDisconnect') || null; } catch (error) { return null; }
  }

  function findMemoryRecord(id) {
    var records = (state.view && state.view.memory && state.view.memory.records) || [];
    for (var i = 0; i < records.length; i += 1) if (records[i].id === id) return records[i];
    return null;
  }
  function findAnchorRecord(id) {
    var items = (state.view && state.view.anchorReview && state.view.anchorReview.items) || [];
    for (var i = 0; i < items.length; i += 1) if (items[i].recordId === id) return items[i];
    return null;
  }
  function recordContext(id) {
    var r = findMemoryRecord(id) || findAnchorRecord(id);
    return { gist: r && r.gist ? r.gist : '未在当前页找到摘要', id: id };
  }
  function contextBox(title, meta) {
    return '<div class="context-box"><div class="context-title">' + esc(title) + '</div>' + (meta ? '<div class="context-meta">' + esc(meta) + '</div>' : '') + '</div>';
  }
  function confirmDialog() { return byId('confirm-dialog'); }
  function canShowDialogs() { return typeof document.querySelector === 'function' && confirmDialog() && typeof confirmDialog().showModal === 'function'; }
  function openNativeDialog(dialog) {
    if (!dialog) return;
    if (typeof dialog.showModal === 'function') {
      if (!dialog.open) dialog.showModal();
    } else {
      dialog.hidden = false;
    }
  }
  function closeNativeDialog(dialog) {
    if (!dialog) return;
    if (typeof dialog.close === 'function' && dialog.open) dialog.close();
    else dialog.hidden = true;
  }
  function closeConfirmDialog() {
    closeNativeDialog(confirmDialog());
    state.confirm = null;
  }
  function setConfirmError(message) {
    var el = byId('confirm-error');
    if (!el) return;
    el.textContent = message || '';
    el.hidden = !message;
  }
  function askConfirm(trigger, config) {
    var dialog = confirmDialog();
    if (!canShowDialogs() || !dialog) {
      var text = config.plain || ('确认执行：' + (config.title || '此操作'));
      var allowed = false;
      try { allowed = window.confirm(text); } catch (error) { allowed = false; }
      if (allowed) finishAction(config.action, config.payload || {}, trigger);
      return;
    }
    state.confirm = config;
    state.confirmTrigger = trigger;
    setText('confirm-title', config.title || '确认操作');
    byId('confirm-body').innerHTML = config.body || '<p>' + esc(config.plain || '确认执行此操作？') + '</p>';
    setConfirmError('');
    var accept = byId('confirm-accept');
    if (accept) {
      accept.textContent = config.accept || '确认';
      accept.className = 'btn ' + (config.tone === 'danger' ? 'btn-danger' : 'btn-primary');
    }
    openNativeDialog(dialog);
  }
  function acceptConfirm() {
    var config = state.confirm;
    if (!config) return;
    var payload = config.payload || {};
    if (typeof config.collect === 'function') {
      var collected = config.collect();
      if (collected === null || collected === undefined || collected === false) return;
      payload = collected;
    }
    var trigger = state.confirmTrigger;
    closeConfirmDialog();
    finishAction(config.action, payload, trigger);
  }
  function askPause(trigger, id) {
    var r = recordContext(id);
    askConfirm(trigger, {
      title: '暂停这条记忆？', action: 'pause', payload: { recordId: id }, accept: '暂停记忆', tone: 'primary',
      plain: '暂停这条记忆？\\n记录：' + r.gist + '（' + id + '）\\n暂停后自动召回会跳过它，不会删除，可随时恢复。',
      body: contextBox(r.gist, '记录 ID：' + id) + '<p>暂停后，自动召回会跳过这条记忆，直到你点「恢复」。正文和审计都会保留。</p>'
    });
  }
  function askRetract(trigger, id) {
    var r = recordContext(id);
    askConfirm(trigger, {
      title: '撤回这条记忆？', action: 'retract', payload: { recordId: id }, accept: '撤回记忆', tone: 'danger',
      plain: '撤回这条记忆？\\n记录：' + r.gist + '（' + id + '）\\n撤回后不再可召回，证据链与审计仍保留。',
      body: contextBox(r.gist, '记录 ID：' + id) + '<p>撤回后这条记忆不再可召回，但证据链与审计仍保留。此操作会留痕。</p>'
    });
  }
  function askDelete(trigger, id) {
    var r = recordContext(id);
    askConfirm(trigger, {
      title: '永久删除这条记忆？', action: 'delete', payload: { recordId: id }, accept: '删除并留墓碑', tone: 'danger',
      plain: '永久删除这条记忆？\\n记录：' + r.gist + '（' + id + '）\\n会清空正文并留下 tombstone；不会出现在召回和导出，审计仍保留。',
      body: contextBox(r.gist, '记录 ID：' + id) + '<p>会清空正文并留下 tombstone。删除后不会出现在召回与导出；审计仍保留。此操作不可恢复。</p>'
    });
  }
  function askGlobalPause(trigger) {
    askConfirm(trigger, {
      title: '全局暂停自动读写？', action: 'global.pause', payload: {}, accept: '全局暂停', tone: 'danger',
      plain: '全局暂停自动读写？自动读写与投影将停止，直到你回来点「恢复自动读写」。',
      body: '<p>自动读写与投影会停止，直到你点「恢复自动读写」。本页的查看、审计和手动治理仍然可用。</p>'
    });
  }
  function askDnmAdd(trigger, payload) {
    var kind = payload.kind === 'term' ? '禁词' : '记录';
    var expiry = payload.expiresAt || '永不过期';
    askConfirm(trigger, {
      title: '添加这条免提规则？', action: 'dnm.add', payload: payload, accept: '添加免提规则', tone: 'primary',
      plain: '添加 DoNotMention 免提规则？\\n对象：' + kind + ' ' + payload.ref + '\\n范围：' + payload.scope + '，到期：' + expiry + '\\n添加后 read / recall / export 会隐藏相关内容；原记录不删除，撤销后恢复可见。',
      body: contextBox(kind + '：' + payload.ref, '范围：' + payload.scope + ' · 到期：' + expiry) + '<p>添加后 read / recall / export 都会隐藏相关内容；不会删除原记录，撤销后恢复可见。</p>'
    });
  }
  function askDnmRevoke(trigger, id) {
    var items = (state.view && state.view.doNotMention && state.view.doNotMention.doNotMentions) || [];
    var item = null;
    for (var i = 0; i < items.length; i += 1) if (items[i].id === id) { item = items[i]; break; }
    var target = item && item.target ? (item.target.kind === 'term' ? '禁词：' : '记录：') + item.target.ref : '规则 ' + id;
    askConfirm(trigger, {
      title: '撤销这条免提规则？', action: 'dnm.revoke', payload: { id: id }, accept: '撤销免提规则', tone: 'danger',
      plain: '撤销这条 DoNotMention 规则？\\n' + target + '\\n撤销后相关内容会恢复可见。',
      body: contextBox(target, '规则 ID：' + id) + '<p>撤销后，相关内容会恢复可见。原记录和审计会保留。</p>'
    });
  }
  function askAnchorRetract(trigger, id) {
    var r = recordContext(id);
    askConfirm(trigger, {
      title: '撤回这个 anchor？', action: 'anchor.review', payload: { recordId: id, decision: 'retract' }, accept: '撤回 anchor', tone: 'danger',
      plain: '撤回这个 anchor？\\n记录：' + r.gist + '（' + id + '）\\n不再要求复核，对应记录会被撤回；审计留痕。',
      body: contextBox(r.gist, '记录 ID：' + id) + '<p>不再作为 anchor 要求复核；对应记录会被撤回，不再自动召回。审计留痕。</p>'
    });
  }
  function askAnchorRenew(trigger, id) {
    var r = recordContext(id);
    if (!canShowDialogs()) {
      var next = window.prompt('新的 reviewAt（ISO 时间，必须晚于现在）', new Date(Date.now() + 30 * 86400000).toISOString());
      if (!next) return;
      finishAction('anchor.review', { recordId: id, decision: 'renew', reviewAt: next }, trigger);
      return;
    }
    var initial = new Date(Date.now() + 30 * 86400000).toISOString();
    askConfirm(trigger, {
      title: '续期这个 anchor？', action: 'anchor.review', accept: '保存新复核时间', tone: 'primary',
      plain: '续期 anchor。', payload: {},
      body: contextBox(r.gist, '记录 ID：' + id) + '<p>只更新 reviewAt 并写 anchor_reviewed 审计，不改记忆正文。</p>' +
        '<label class="field">新的复核时间（ISO 时间）<input id="anchor-renew-at" type="text" value="' + esc(initial) + '" placeholder="2027-02-01T00:00:00Z" autocomplete="off"></label>',
      collect: function () {
        var input = byId('anchor-renew-at');
        var raw = input ? String(input.value || '').trim() : '';
        if (!raw) { setConfirmError('请填写新的复核时间。'); return null; }
        var date = new Date(raw);
        if (isNaN(date.getTime())) { setConfirmError('时间格式无效，请填 ISO 时间，例如 2027-02-01T00:00:00Z。'); return null; }
        if (date.getTime() <= Date.now()) { setConfirmError('新的复核时间必须晚于现在。'); return null; }
        return { recordId: id, decision: 'renew', reviewAt: date.toISOString() };
      }
    });
  }
  function askSafetyRevoke(trigger, id) {
    var items = (state.view && state.view.safetyNotices && state.view.safetyNotices.notices) || [];
    var item = null;
    for (var i = 0; i < items.length; i += 1) if (items[i].recordId === id) { item = items[i]; break; }
    var gist = item && item.gist ? item.gist : '安全告知';
    askConfirm(trigger, {
      title: '撤销这条安全告知？', action: 'safety.revoke', payload: { noticeId: id }, accept: '撤销并遗忘', tone: 'danger',
      plain: '撤销这条安全告知？\\n' + gist + '（' + id + '）\\n会遗忘该 safety anchor 并清正文，审计留痕。',
      body: contextBox(gist, '记录 ID：' + id) + '<p>会遗忘该 safety anchor 并清空正文，不再作为安全边界；审计留痕。</p>'
    });
  }
  function findCard(id) {
    var cards = (state.view && state.view.sensitiveCards && state.view.sensitiveCards.cards) || [];
    for (var i = 0; i < cards.length; i += 1) if (cards[i].id === id) return cards[i];
    return null;
  }
  function cardContext(card, id) {
    var p = (card && card.preview) || {};
    var line = p.gist || '（无摘要）';
    if (p.herWords) line += ' · “' + p.herWords + '”';
    return contextBox(line, '卡片 ID：' + id + (card && card.entry ? ' · ' + card.entry : ''));
  }
  function askSensitive(trigger, id, kind) {
    var card = findCard(id);
    var defs = {
      accept: { title: '接受并写入这条敏感内容？', accept: '接受并写入', action: 'sensitive.accept', tone: 'primary', text: '接受后会自动写入一条长期记忆，并立即出现在清单中；之后仍可撤回或删除。请确认内容适合长期保存。' },
      dnm: { title: '写入，但永不主动提及？', accept: '写入并免提', action: 'sensitive.doNotMention', tone: 'primary', text: '会写入记录并加入 DoNotMention 硬过滤；它不会出现在 read / recall / export 中。撤销规则后恢复可见。' },
      dnmr: { title: '别记：不写入这条内容？', accept: '别记并丢弃草稿', action: 'sensitive.doNotRemember', tone: 'danger', text: '不写入长期记忆，并丢弃这张卡草稿；之后无法从本卡恢复。' },
      delete: { title: '删除这张敏感卡？', accept: '删除并丢弃草稿', action: 'sensitive.delete', tone: 'danger', text: '不写入记录，草稿会被丢弃；之后无法从本卡恢复。' }
    };
    var def = defs[kind];
    if (!def) return;
    askConfirm(trigger, {
      title: def.title, action: def.action, payload: { cardId: id }, accept: def.accept, tone: def.tone,
      plain: def.title + '\\n' + ((card && card.preview && card.preview.gist) || '（无摘要）') + '\\n' + def.text,
      body: cardContext(card, id) + '<p>' + esc(def.text) + '</p>'
    });
  }
  function askDisconnectRequest(trigger) {
    askConfirm(trigger, {
      title: '向 fish 发出断开请求？', action: 'disconnect.request', payload: {}, accept: '发出断开请求', tone: 'danger',
      plain: '向 fish 发出断开连接请求？只生成 pending 请求，不会立即断开；需要在 fish 设置页确认。',
      body: '<p>这只会向 fish 生成一个 pending 的断开请求，<strong>不会立即断开</strong>。真实 owner 确认在 fish 自己的设置页完成。</p>' + (LOCAL_CONFIRM ? '<p class="muted">独立演示页还会提供 fake-fish 本地确认按钮，但它不能代表真实 fish。</p>' : '')
    });
  }
  function askDisconnectConfirm(trigger) {
    askConfirm(trigger, {
      title: '确认断开这个连接？', action: 'disconnect.confirm', payload: { requestId: state.pendingRequestId }, accept: '确认断开', tone: 'danger',
      plain: '确认断开连接？\\n这是独立演示页的 fake-fish 本地替身，会停用当前连接。\\n请求 ID：' + state.pendingRequestId,
      body: contextBox('本地演示替身确认', '请求 ID：' + state.pendingRequestId) + '<p>这会立即停用当前连接。独立演示页的假 fish 只是替身；真实 fish 的确认请在 fish 自己的设置页完成。</p>'
    });
  }

  function renderWhy(data) {
    var rec = data && data.record ? data.record : {};
    var chain = Array.isArray(data && data.chain) ? data.chain : [];
    var labels = { question: '问题', appraisal: '自评', record: '记忆', touch: '触碰', audit: '审计', evidence: '证据', interest: '兴趣' };
    var html = '<p class="hint">来源链说明这条记忆是怎么被记下来的。原始数据仍可在页面底部展开查看。</p>';
    html += contextBox(rec.gist || '记忆详情', '记录 ID：' + (data && data.recordId || rec.id || '—') + ' · ' + human(STATE_LABELS, rec.state));
    if (chain.length) {
      html += '<h3>来源链</h3><ol class="timeline">' + chain.map(function (item) {
        var details = item.text || item.herWords || item.note || item.decision || item.kind || '';
        return '<li><div class="kind">' + esc(labels[item.kind] || item.kind || '来源') + ' · ' + fmtTime(item.at) + '</div><div>' + esc(details) + '</div>' + (item.id ? '<div class="record-meta"><code>' + esc(item.id) + '</code></div>' : '') + '</li>';
      }).join('') + '</ol>';
    } else {
      html += '<div class="empty"><strong>没有返回来源链</strong><p>仍可展开页面底部的原始响应查看完整字段。</p></div>';
    }
    var evidence = Array.isArray(data && data.evidence) ? data.evidence : [];
    var touches = Array.isArray(data && data.touches) ? data.touches : [];
    html += '<p class="hint">证据 ' + evidence.length + ' 条 · 触碰 ' + touches.length + ' 次 · 相关审计 ' + ((data && data.audits && data.audits.length) || 0) + ' 条</p>';
    setText('why-title', '为什么记得：' + (rec.gist || '记忆详情'));
    var body = byId('why-body');
    if (body) body.innerHTML = html;
    openNativeDialog(byId('why-dialog'));
  }

  function exportPayload(data) {
    if (data && typeof data.json === 'string') return data.json;
    try { return JSON.stringify(data, null, 2); } catch (error) { return String(data); }
  }
  function downloadJson(text) {
    if (typeof Blob !== 'function' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function' || typeof document.createElement !== 'function') return false;
    try {
      var blob = new Blob([text], { type: 'application/json;charset=utf-8' });
      var url = URL.createObjectURL(blob);
      var a = document.createElement('a');
      var stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\\..*$/, '').replace('T', '-');
      a.href = url;
      a.download = 'assoc-weave-export-' + stamp + '.json';
      a.rel = 'noopener';
      if (document.body && document.body.appendChild) document.body.appendChild(a);
      a.click();
      if (a.remove) a.remove();
      setTimeout(function () { try { URL.revokeObjectURL(url); } catch (error) { /* best effort */ } }, 0);
      return true;
    } catch (error) { return false; }
  }
  function showExport(data) {
    state.exportData = data;
    var text = exportPayload(data);
    var raw = byId('export-out');
    if (raw) raw.textContent = text;
    var rawDetails = byId('export-raw');
    if (rawDetails) rawDetails.hidden = false;
    var count = typeof data.count === 'number' ? data.count : ((data.records && data.records.length) || 0);
    var summary = byId('export-summary');
    if (summary) {
      summary.innerHTML = '<div class="export-result"><strong>导出文件已生成</strong><div class="chips">' +
        chip('记录 ' + count + ' 条', 'neutral') + chip(data.redacted === false ? '未脱敏' : '已脱敏', data.redacted === false ? 'warn' : 'good') +
        (data.format ? chip('格式 ' + data.format, 'neutral') : '') + '</div><p class="hint">已尝试交给浏览器下载；如果未出现下载，可点「再次下载」。' +
        '导出时间：' + esc(data.exportedAt || '—') + '</p></div>';
    }
    var again = byId('export-download');
    if (again) again.hidden = false;
    var ok = downloadJson(text);
    setNotice(ok ? '已生成 JSON 导出并交给浏览器下载，请查看下载列表。' : '已生成 JSON 导出，但浏览器未允许下载；可展开 JSON 原文或再试一次。', ok ? 'success' : 'warn');
  }

  function parseIsoOrEmpty(raw) {
    var value = String(raw || '').trim();
    if (!value) return { ok: true, value: '' };
    var date = new Date(value);
    if (isNaN(date.getTime())) return { ok: false, value: '' };
    return { ok: true, value: date.toISOString() };
  }

  document.addEventListener('click', function (event) {
    var target = event.target;
    var nav = target && target.closest ? target.closest('[data-nav]') : null;
    if (nav && nav.getAttribute('data-nav')) {
      var navName = nav.getAttribute('data-nav');
      if (TABS.indexOf(navName) >= 0) showTab(navName);
      return;
    }
    var dismiss = target && target.closest ? target.closest('[data-dismiss]') : null;
    if (dismiss) {
      var which = dismiss.getAttribute('data-dismiss');
      if (which === 'confirm') { closeConfirmDialog(); return; }
      if (which === 'why') { closeNativeDialog(byId('why-dialog')); return; }
    }
    var button = target && target.closest ? target.closest('[data-ui]') : null;
    if (!button) return;
    event.preventDefault();
    var ui = button.getAttribute('data-ui');
    var id = button.getAttribute('data-id') || '';
    if (ui === 'confirm-cancel') { closeConfirmDialog(); return; }
    if (ui === 'confirm-accept') { acceptConfirm(); return; }
    if (ui === 'why-close') { closeNativeDialog(byId('why-dialog')); return; }
    if (ui === 'retry-view' || ui === 'refresh') { loadView(); return; }
    if (ui === 'memory-search') {
      state.query = byId('memory-query').value.trim();
      state.limit = Number(byId('memory-limit').value) || 50;
      state.offset = 0;
      loadView();
      return;
    }
    if (ui === 'memory-clear') {
      state.query = '';
      state.offset = 0;
      byId('memory-query').value = '';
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
    if (ui === 'pause') { askPause(button, id); return; }
    if (ui === 'resume') { finishAction('resume', { recordId: id }, button); return; }
    if (ui === 'why') { finishAction('why', { recordId: id }, button); return; }
    if (ui === 'retract') { askRetract(button, id); return; }
    if (ui === 'delete') { askDelete(button, id); return; }
    if (ui === 'dnm-add') {
      var ref = byId('dnm-ref').value.trim();
      if (!ref) { setNotice('请先填写 DoNotMention 的禁词或记录 ID。', 'warn'); return; }
      var payload = {
        scope: byId('dnm-scope').value,
        kind: byId('dnm-kind').value,
        ref: ref
      };
      var expires = byId('dnm-expires').value.trim();
      if (expires) payload.expiresAt = expires;
      askDnmAdd(button, payload);
      return;
    }
    if (ui === 'dnm-revoke') { askDnmRevoke(button, id); return; }
    if (ui === 'global-pause') { askGlobalPause(button); return; }
    if (ui === 'global-resume') { finishAction('global.resume', {}, button); return; }
    if (ui === 'anchor-renew') { askAnchorRenew(button, id); return; }
    if (ui === 'anchor-retract') { askAnchorRetract(button, id); return; }
    if (ui === 'safety-ack') { finishAction('safety.ack', { noticeId: id }, button); return; }
    if (ui === 'safety-revoke') { askSafetyRevoke(button, id); return; }
    if (ui === 'sensitive-accept') { askSensitive(button, id, 'accept'); return; }
    if (ui === 'sensitive-dnm') { askSensitive(button, id, 'dnm'); return; }
    if (ui === 'sensitive-dnmr') { askSensitive(button, id, 'dnmr'); return; }
    if (ui === 'sensitive-delete') { askSensitive(button, id, 'delete'); return; }
    if (ui === 'audit-filter') {
      var actionValue = byId('audit-action').value.trim();
      var queryValue = byId('audit-query').value.trim();
      var sinceRaw = byId('audit-since').value.trim();
      var untilRaw = byId('audit-until').value.trim();
      var since = parseIsoOrEmpty(sinceRaw);
      var until = parseIsoOrEmpty(untilRaw);
      if (!since.ok || !until.ok) { setNotice('审计时间格式无效，请填写 ISO 时间，例如 2027-01-01T00:00:00Z。', 'warn'); return; }
      if (since.value && until.value && since.value > until.value) { setNotice('起始时间不能晚于结束时间。', 'warn'); return; }
      state.audit.action = actionValue;
      state.audit.query = queryValue;
      state.audit.since = since.value;
      state.audit.until = until.value;
      state.audit.offset = 0;
      loadView();
      return;
    }
    if (ui === 'audit-clear') {
      state.audit.action = ''; state.audit.query = ''; state.audit.since = ''; state.audit.until = ''; state.audit.offset = 0;
      byId('audit-action').value = ''; byId('audit-query').value = ''; byId('audit-since').value = ''; byId('audit-until').value = '';
      loadView();
      return;
    }
    if (ui === 'audit-prev') {
      state.audit.offset = Math.max(0, state.audit.offset - state.audit.limit);
      loadView();
      return;
    }
    if (ui === 'audit-next') {
      var auditNow = state.view && state.view.audit ? state.view.audit : null;
      if (auditNow && state.audit.offset + (auditNow.count || 0) < numberOrZero(auditNow.total)) {
        state.audit.offset += state.audit.limit;
        loadView();
      }
      return;
    }
    if (ui === 'export') { finishAction('export', { redact: byId('export-redact').checked }, button); return; }
    if (ui === 'export-download') {
      if (!state.exportData) { setNotice('还没有可下载的导出结果，请先点「导出 JSON 文件」。', 'warn'); return; }
      var downloaded = downloadJson(exportPayload(state.exportData));
      setNotice(downloaded ? '已再次交给浏览器下载。' : '当前浏览器没有允许下载；请展开 JSON 原文。', downloaded ? 'success' : 'warn');
      return;
    }
    if (ui === 'disconnect-request') { askDisconnectRequest(button); return; }
    if (ui === 'disconnect-confirm') {
      if (!state.pendingRequestId) { setNotice('还没有断开 pending 请求。请先点「请求断开」。', 'warn'); return; }
      askDisconnectConfirm(button);
      return;
    }
  });

  var form = byId('dnm-form');
  if (form && typeof form.addEventListener === 'function') {
    form.addEventListener('submit', function (event) {
      event.preventDefault();
      var add = form.querySelector ? form.querySelector('[data-ui="dnm-add"]') : null;
      if (add) add.click();
    });
  }
  var confirmNode = confirmDialog();
  if (confirmNode && typeof confirmNode.addEventListener === 'function') {
    confirmNode.addEventListener('close', function () { state.confirm = null; });
  }
  var whyNode = byId('why-dialog');
  if (whyNode && typeof whyNode.addEventListener === 'function') {
    whyNode.addEventListener('click', function (event) { if (event.target === whyNode) closeNativeDialog(whyNode); });
  }
  if (window.addEventListener) window.addEventListener('hashchange', function () {
    var tab = currentHashTab();
    if (tab) showTab(tab); // ignore #main skip-link and any other non-tab fragment
  });

  state.pendingRequestId = readPendingRequestId();
  showTab(currentHashTab() || 'sensitive');
  loadingUi();
  loadView();
})();
</script>
</body>
</html>`;
}
