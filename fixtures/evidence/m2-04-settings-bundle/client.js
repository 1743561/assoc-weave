window.__ModuleLoader__.load({
  id: '@local/dsh-m2-04-settings-slot-probe',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    function ProbeSection() {
      return h(
        'section',
        { 'data-m2-04-settings-slot': 'mounted', style: { padding: '16px', lineHeight: 1.6 } },
        h('h2', { style: { marginTop: 0 } }, 'Associative Memory · M2-04 设置 / 审计'),
        h('p', null, '这是通过 DSH Client 的 settings.section slot 挂载的真实最小设置页（隔离 profile 探针）。'),
        h('p', null, 'slot: settings.section · id: m2-04-settings-slot-probe'),
        h('p', null, '真实数据面由 associative-memory 的 settings-service / handle.internal.settings 提供；本探针只证明设置页可挂载。'),
        h(
          'div',
          { 'data-m2-04-settings-slot': 'capabilities', style: { marginTop: '12px' } },
          '覆盖：连接状态 · 记忆清单 · 暂停/删除 · why remembered · DoNotMention · 全局暂停 · anchor 复核 · 审计 · 导出 · 断开',
        ),
      );
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: 'm2-04-settings-slot-probe',
          order: 900,
          label: 'Associative Memory M2-04',
        }, ProbeSection));
      },
    };
  },
});
