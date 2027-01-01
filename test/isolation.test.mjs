import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, lstatSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const THIS_FILE = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(THIS_FILE), '..');
const SRC = path.join(ROOT, 'src');
const TESTS = path.join(ROOT, 'test');
const CONTRACT_SRC = path.join(SRC, 'contract');

function listFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFiles(full));
    else if (entry.isFile()) out.push(full);
  }
  return out.sort();
}

const sourceFiles = listFiles(SRC);
const sourceTexts = sourceFiles.map((file) => ({
  file,
  relative: path.relative(ROOT, file),
  text: readFileSync(file, 'utf8'),
}));
const coreSourceTexts = sourceTexts.filter(
  ({ relative }) =>
    relative === path.join('src', 'index.mjs') ||
    relative.startsWith(path.join('src', 'core') + path.sep),
);
const contractSourceTexts = sourceTexts.filter(({ relative }) =>
  relative.startsWith(path.join('src', 'contract') + path.sep),
);

test('isolation: the project really lives in its own non-symlinked sandbox directory', () => {
  assert.ok(['assoc-weave','assoc-weave-main'].includes(path.basename(ROOT)));
  assert.equal(lstatSync(ROOT).isSymbolicLink(), false);
  assert.equal(lstatSync(SRC).isSymbolicLink(), false);
  assert.equal(lstatSync(TESTS).isSymbolicLink(), false);
  assert.equal(ROOT.split(path.sep).includes('.dsh'), false);
  assert.equal(ROOT.split(path.sep).includes('profiles'), false);
});

test('isolation: local ESM with explicit offline metamemory assets; core has no third-party or node builtins', () => {
  assert.ok(sourceFiles.length >= 8);
  const offlineAssets = new Set([
    'asw_metamemory_embed.py','asw_metamemory_evidence.py',
    'asw_metamemory_features.py','asw_metamemory_joint.py',
    'asw_metamemory_routes.py','asw_metamemory_worker.py',
    'metamemory-coarse.json','metamemory-fact.json','metamemory-requirements.txt',
    'asw_metamemory_association_v2.py','asw_assoc_core.py','asw_assoc_pair.py','asw_assoc_intent.py'
  ].map(name=>path.join(SRC,'services',name)));
  assert.ok(sourceFiles.every(file=>file.endsWith('.mjs')||offlineAssets.has(file)));
  for (const file of offlineAssets) assert.ok(sourceFiles.includes(file));
  for (const {file,text} of sourceTexts.filter(x=>x.file.endsWith('.py'))) {
    assert.ok(offlineAssets.has(file));
    assert.doesNotMatch(text,/\b(?:requests|urllib|socket|subprocess)\b|\.write_text\(|\.write_bytes\(|\.mkdir\(/);
  }
  assert.ok(contractSourceTexts.length >= 4);

  for (const required of [
    'index.mjs',
    path.join('core', 'constants.mjs'),
    path.join('core', 'errors.mjs'),
    path.join('core', 'write-gates.mjs'),
    path.join('core', 'lifecycle.mjs'),
    path.join('core', 'encounter.mjs'),
    path.join('core', 'idempotency.mjs'),
  ]) {
    assert.ok(existsSync(path.join(SRC, required)), `${required} must exist`);
  }
  for (const required of [
    'contract-shape.mjs',
    'fish-contract-loader.mjs',
    'fake-assoc-weave-service.mjs',
    'provider-stub.mjs',
  ]) {
    assert.ok(existsSync(path.join(CONTRACT_SRC, required)), `contract/${required} must exist`);
  }

  const importPattern = /(?:\bfrom\s+|\bimport\s*\(\s*)['"]([^'"]+)['"]/g;
  for (const { file, relative, text } of coreSourceTexts) {
    for (const match of text.matchAll(importPattern)) {
      const specifier = match[1];
      assert.ok(
        specifier.startsWith('./') || specifier.startsWith('../'),
        `${relative}: only local relative imports are allowed, got ${specifier}`,
      );
      assert.equal(specifier.startsWith('node:'), false, `${relative}: builtin import ${specifier}`);
      const resolved = path.resolve(path.dirname(file), specifier);
      assert.ok(
        resolved.startsWith(SRC + path.sep),
        `${relative}: import escapes src/: ${specifier}`,
      );
      assert.ok(existsSync(resolved), `${relative}: import target does not exist: ${specifier}`);
    }
  }
});

test('isolation: core source contains no real home/profile paths, filesystem, network or ambient clock use', () => {
  const forbidden = [
    { label: 'Windows absolute path', pattern: /[A-Za-z]:[\\/]/ },
    { label: 'POSIX home path', pattern: /\/(?:home|Users)\// },
    { label: 'DSH profile path', pattern: /\.dsh\b/ },
    { label: 'fish data filename', pattern: /events\.jsonl/ },
    { label: 'legacy memory store name', pattern: /memsys/ },
    { label: 'environment access', pattern: /\bprocess\.env\b/ },
    { label: 'home directory lookup', pattern: /\bhomedir\s*\(/ },
    {
      label: 'filesystem/process import',
      pattern: /(?:from\s+|import\s*\(\s*|require\s*\(\s*)['"](?:node:)?(?:fs|fs\/promises|child_process|os)['"]/,
    },
    {
      label: 'filesystem write/delete call',
      pattern:
        /\b(?:writeFile|writeFileSync|appendFile|appendFileSync|createWriteStream|mkdir|mkdirSync|mkdtemp|rm|rmSync|unlink|unlinkSync|rename|renameSync|copyFile|copyFileSync|truncate)\s*\(/,
    },
    {
      label: 'network access',
      pattern: /\bfetch\s*\(|WebSocket|XMLHttpRequest|(?:from\s+)['"](?:node:)?(?:http|https|net|dns|tls)['"]/,
    },
    { label: 'ambient clock access', pattern: /\bDate\.now\s*\(|new\s+Date\s*\(\s*\)|performance\.now\s*\(/ },
  ];

  for (const { relative, text } of coreSourceTexts) {
    for (const { label, pattern } of forbidden) {
      assert.equal(pattern.test(text), false, `${relative}: ${label} matched ${pattern}`);
    }
  }
});

test('isolation: contract sources are read-only; only the loader reads env/homedir and node builtins', () => {
  const forbiddenInContract = [
    { label: 'Windows absolute path', pattern: /[A-Za-z]:[\\/]/ },
    { label: 'fish data filename', pattern: /events\.jsonl/ },
    { label: 'legacy memory store name', pattern: /memsys/ },
    {
      label: 'filesystem write/delete call',
      pattern:
        /\b(?:writeFile|writeFileSync|appendFile|appendFileSync|createWriteStream|mkdir|mkdirSync|mkdtemp|rm|rmSync|unlink|unlinkSync|rename|renameSync|copyFile|copyFileSync|truncate)\s*\(/,
    },
    {
      label: 'network access',
      pattern:
        /\bfetch\s*\(|WebSocket|XMLHttpRequest|(?:from\s+)['"](?:node:)?(?:http|https|net|dns|tls)['"]/,
    },
    {
      label: 'ambient clock access',
      pattern: /\bDate\.now\s*\(|new\s+Date\s*\(\s*\)|performance\.now\s*\(/,
    },
  ];

  for (const { relative, text } of contractSourceTexts) {
    for (const { label, pattern } of forbiddenInContract) {
      assert.equal(pattern.test(text), false, `${relative}: ${label} matched ${pattern}`);
    }
  }

  const allowedNodeBuiltins = new Set(['node:fs', 'node:os', 'node:path', 'node:url']);
  const loaderRelative = path.join('src', 'contract', 'fish-contract-loader.mjs');
  const importPattern = /(?:\bfrom\s+|\bimport\s*\(\s*)['"]([^'"]+)['"]/g;
  for (const { file, relative, text } of contractSourceTexts) {
    for (const match of text.matchAll(importPattern)) {
      const specifier = match[1];
      if (specifier.startsWith('node:')) {
        assert.ok(allowedNodeBuiltins.has(specifier), `${relative}: builtin import ${specifier}`);
        assert.equal(
          relative,
          loaderRelative,
          `${relative}: only the loader may import node builtins (${specifier})`,
        );
      } else {
        assert.ok(
          specifier.startsWith('./') || specifier.startsWith('../'),
          `${relative}: only relative or allowed node builtin imports, got ${specifier}`,
        );
        const resolved = path.resolve(path.dirname(file), specifier);
        assert.ok(
          resolved.startsWith(SRC + path.sep),
          `${relative}: import escapes src/: ${specifier}`,
        );
        assert.ok(existsSync(resolved), `${relative}: import target does not exist: ${specifier}`);
      }
    }
  }

  const loader = contractSourceTexts.find(({ relative }) => relative === loaderRelative);
  assert.ok(loader, 'fish-contract-loader.mjs must exist');
  assert.equal(/\bprocess\.env\b/.test(loader.text), true);
  assert.match(loader.text, /import\s*\{\s*existsSync\s*\}\s*from\s*'node:fs'/);
  for (const { relative, text } of contractSourceTexts) {
    if (relative === loaderRelative) continue;
    assert.equal(/\bprocess\.env\b/.test(text), false, `${relative}: only the loader reads env`);
    assert.equal(/\bhomedir\s*\(/.test(text), false, `${relative}: only the loader looks up homedir`);
  }
});

test('isolation: package.json is private ESM, Node >= 24, dependency-free and uses the required test command', () => {
  const pkg = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.name, 'assoc-weave');
  assert.equal(pkg.private, true);
  assert.equal(pkg.type, 'module');
  assert.equal(pkg.engines?.node, '>=24');
  // Node's default per-file test isolation spawns child processes with pipes.
  // This DSH sandbox refuses those pipes (spawn EPERM), so the npm entry adds
  // --test-isolation=none; `test:isolated` is the plain command for normal shells.
  assert.match(
    pkg.scripts?.test ?? '',
    /^node --test --test-concurrency=1(?: --test-isolation=none)?$/,
  );
  assert.equal(pkg.scripts?.['test:isolated'], 'node --test --test-concurrency=1');
  for (const field of [
    'dependencies',
    'devDependencies',
    'optionalDependencies',
    'peerDependencies',
  ]) {
    assert.equal(Object.hasOwn(pkg, field), false, `package.json must not declare ${field}`);
  }
  assert.equal(existsSync(path.join(ROOT, 'node_modules')), false, 'no node_modules for this sandbox');
});

test('isolation: rule tests use fixed times and never write; only schema/repository/sensitive-card/curiosity-decay/indexer/cleanup integration tests write os.tmpdir() temp files', () => {
  const otherTests = listFiles(TESTS).filter((file) => file.endsWith('.test.mjs') && file !== THIS_FILE);
  assert.ok(otherTests.length >= 5);

  // M1-01 schema.test.mjs, M1-02 repository.test.mjs, the M1-07
  // sensitive-card integration test, the M15-01 curiosity-decay real
  // Repository integration test and the M15-03 indexer integration test are
  // the M2-03 cleanup test (temp SQLite DBs + backup files) are
  // the only bounded exceptions: they create
  // temporary SQLite databases below os.tmpdir() with mkdtempSync and remove
  // them in t.after. repository.test.mjs needs a real file for two
  // independent connections, reopen and rollback checks; the M1-07 test needs
  // close/reopen to prove pending/dismissed cards survive a restart; the
  // M15-01 test needs close/reopen to prove decayed state and its opKey
  // receipt survive a restart; the M15-03 test needs a real file for
  // crash/reopen, dropped-FTS rebuild and index_lag/index_retry checks. Every
  // other rule test must stay write-free.
  const tempSqliteTests = [
    // R03-G subprocess integration: copies synthetic worker to private temp directory only.
    path.join(TESTS, 'metamemory-association-v2.test.mjs'),
    path.join(TESTS, 'schema.test.mjs'),
    path.join(TESTS, 'repository.test.mjs'),
    path.join(TESTS, 'sensitive-card-integration.test.mjs'),
    path.join(TESTS, 'curiosity-decay.test.mjs'),
    path.join(TESTS, 'indexer.test.mjs'),
    path.join(TESTS, 'cleanup.test.mjs'),
    path.join(TESTS, 'cleanup-wiring.test.mjs'),
    path.join(TESTS, 'contradiction-service.test.mjs'),
    path.join(TESTS, 'evidence-lifecycle.test.mjs'),
    path.join(TESTS, 'consolidate-service.test.mjs'),
    path.join(TESTS, 'transfer-service.test.mjs'),
    // FM-01/02 regression: temp packaged plugin entry + real fish coordinator
    // + temp SQLite targets.
    path.join(TESTS, 'fm-01-02-transfer-safety.test.mjs'),
    // FM-09/10/11 regression: FM-09 copies the packaged plugin entry into a
    // temp dir and opens a temp SQLite DB to prove unload closes it.
    path.join(TESTS, 'fm-09-11-regression.test.mjs'),
    // FM-06/07/08 regression: FM-08 reopens a temporary SQLite DB to prove the
    // residual disposition state survives a process restart.
    path.join(TESTS, 'fm-06-08-regression.test.mjs'),
    // FM-03/05 regression: file-DB restart for event persistence and the
    // sensitive-card startup/maintenance TTL sweep.
    path.join(TESTS, 'fm-03-05-regression.test.mjs'),
    // FM-04 follow-up: temp fish config root for the real fish shared.js
    // audience-verdict adapter.
    path.join(TESTS, 'fm-04-fish-host-policy.test.mjs'),
    // Independently verify Fish DB namespace persistence and privacy failure
    // with temp SQLite files and a synthetic Fish root under os.tmpdir().
    path.join(TESTS, 'audit-fish-namespace.test.mjs'),
    // P0 experiment: restart and transactional transfer use only mkdtemp(os.tmpdir()).
    path.join(TESTS, 'p0-subjective-memory.test.mjs'),
    // X-08 owner-review CLI test builds real packet/label files under os.tmpdir().
    path.join(TESTS, 'x08-review.test.mjs'),
  ];
  for (const file of tempSqliteTests) {
    assert.ok(otherTests.includes(file), `${path.basename(file)} must exist`);
  }
  const tempSqliteSet = new Set(tempSqliteTests);

  for (const file of otherTests) {
    if (tempSqliteSet.has(file)) continue;
    const text = readFileSync(file, 'utf8');
    const relative = path.relative(ROOT, file);
    assert.equal(/\bDate\.now\s*\(/.test(text), false, `${relative}: Date.now() would make assertions ambient`);
    assert.equal(/new\s+Date\s*\(\s*\)/.test(text), false, `${relative}: new Date() would make assertions ambient`);
    assert.equal(
      /\b(?:writeFile|writeFileSync|appendFile|appendFileSync|createWriteStream|mkdir|mkdirSync|mkdtemp|rm|rmSync|unlink|unlinkSync|rename|renameSync|copyFile|copyFileSync)\s*\(/.test(
        text,
      ),
      false,
      `${relative}: tests must not write files`,
    );
  }

  for (const file of tempSqliteTests) {
    const text = readFileSync(file, 'utf8');
    const relative = path.relative(ROOT, file);
    assert.equal(/\bDate\.now\s*\(/.test(text), false, `${relative}: must use fixed timestamps`);
    assert.equal(/new\s+Date\s*\(\s*\)/.test(text), false, `${relative}: must use fixed timestamps`);
    assert.match(text, /from\s+['"]node:os['"]/, `${relative}: must use the os module`);
    assert.match(text, /\bmkdtempSync\(path\.join\(os\.tmpdir\(\),/, `${relative}: must mkdtemp under os.tmpdir()`);
    assert.match(text, /\brmSync\(/, `${relative}: must clean up its temporary directory`);
    assert.equal(/\.dsh\b|events\.jsonl|memsys/.test(text), false, `${relative}: must not name real data`);
  }
});
