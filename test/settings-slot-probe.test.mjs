import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BUNDLE = path.join(ROOT, 'fixtures', 'evidence', 'm2-04-settings-bundle');
const ISOLATED_WEB = path.join(ROOT, 'fixtures', 'evidence', 'ui-probe', 'dsh-home', 'profiles', 'web');

test('M2-04 DSH settings.slot probe: isolated web profile installs the bundle and its client registers settings.section', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(BUNDLE, 'package.json'), 'utf8'));
  assert.equal(pkg.name, '@local/dsh-m2-04-settings-slot-probe');
  assert.equal(pkg.dsh.bundle.patch, './cordis.patch.yml');
  assert.equal(pkg.dsh.client.platform, 'web');
  assert.equal(pkg.dsh.client.immediately, true);
  assert.ok(pkg.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-settings-general'));
  assert.ok(pkg.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-settings'));

  const patch = fs.readFileSync(path.join(BUNDLE, 'cordis.patch.yml'), 'utf8');
  assert.match(patch, /m2-04-settings-slot-probe/);
  assert.match(patch, /@local\/dsh-m2-04-settings-slot-probe/);
  assert.ok(fs.existsSync(path.join(BUNDLE, 'index.js')));
  assert.ok(fs.existsSync(path.join(BUNDLE, 'locale', 'en.json')));
  assert.ok(fs.existsSync(path.join(BUNDLE, 'locale', 'zh.json')));
  assert.ok(fs.existsSync(path.join(BUNDLE, 'icon.svg')));

  let loaded = null;
  const sandbox = { window: { __ModuleLoader__: { load(spec) { loaded = spec; } } } };
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(BUNDLE, 'client.js'), 'utf8'), sandbox, {
    filename: 'm2-04-settings-bundle/client.js',
  });
  assert.ok(loaded);
  assert.equal(loaded.id, pkg.name);

  const React = { createElement(type, props, ...children) { return { type, props: props || {}, children }; } };
  const plugin = loaded.factory((name) => {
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
  assert.equal(registration.id, 'm2-04-settings-slot-probe');
  assert.equal(registration.label, 'Associative Memory M2-04');
  const tree = registration.component({ close() {} });
  assert.equal(tree.props['data-m2-04-settings-slot'], 'mounted');
  assert.ok(JSON.stringify(tree).includes('Associative Memory'));

  // The throw-away isolated profile fixture (sanitized evidence, outside the
  // repo's excluded runtime state) has the
  // dependency and auto-added its bundle layer (no real profile is involved).
  const profilePkg = JSON.parse(fs.readFileSync(path.join(ISOLATED_WEB, 'package.json'), 'utf8'));
  assert.ok(profilePkg.dependencies[pkg.name]);
  assert.ok(profilePkg.dsh.profile.bundles.includes(pkg.name));

  const evidence = JSON.parse(
    fs.readFileSync(path.join(ROOT, 'fixtures', 'evidence', 'ui-probe', 'evidence.json'), 'utf8'),
  );
  assert.equal(evidence.isolatedWebServesPage, true);
  assert.equal(evidence.clientModuleListedInHtml, true);
  assert.equal(evidence.noTokenRequestStatus, 401);
  assert.equal(evidence.composedConfigIncludesPlugin, true);
});
