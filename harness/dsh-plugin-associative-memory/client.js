/**
 * M2-04 — DSH native settings.section client entry (2026-12-30).
 *
 * The full owner settings/audit page is served by our same-origin host route
 * (src/plugin/settings-ui-bridge.mjs on DSH's WebServer, auth required) and
 * rendered in the settings panel. That page talks to
 * handle.internal.settings with the real Session Gate — the same service
 * methods as the standalone local HTTP UI. No data logic lives in this module.
 */
(function () {
  function settingsUiBase() {
    try {
      if (typeof document !== 'undefined' && typeof document.baseURI === 'string' && document.baseURI.length > 0) {
        return new URL('associative-memory-ui', document.baseURI).pathname.replace(/\/+$/, '');
      }
    } catch {
      /* fall through to the root deployment path */
    }
    return '/associative-memory-ui';
  }

  window.__ModuleLoader__.load({
    id: 'dsh-plugin-associative-memory',
    factory(require) {
      const React = require('react');
      const h = React.createElement;

      function AssociativeMemorySettingsSection() {
        const src = settingsUiBase() + '/frame';
        return h(
          'div',
          { 'data-m2-04-settings': 'mounted', style: { padding: '0' } },
          h('iframe', {
            'data-m2-04-settings-frame': 'true',
            title: 'Associative Memory · 设置与审计',
            src,
            style: {
              display: 'block',
              width: '100%',
              height: 'calc(100vh - 150px)',
              minHeight: '600px',
              border: '0',
              borderRadius: '8px',
              background: 'transparent',
            },
          }),
        );
      }

      return {
        inject: ['slots'],
        apply(ctx) {
          ctx.slots.inject('settings.section', () => ctx.slots.register({
            name: 'settings.section',
            id: 'associative-memory-m2-04',
            order: 25,
            label: 'Associative Memory 设置与审计',
          }, AssociativeMemorySettingsSection));
        },
      };
    },
  });
})();
