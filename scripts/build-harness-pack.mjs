#!/usr/bin/env node
/**
 * Build the associative-memory harness test/data-collection pack (staging directory +
 * SHA256SUMS) in the workspace root. No real data is copied: `.isolated`,
 * `.settings-ui`, temp packets and real diary/memory packets are excluded.
 *
 * Usage: node scripts/build-harness-pack.mjs [stamp]
 */
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const workspace = path.resolve(root, '..');
const stamp = process.argv[2] || '20261229';
const name = `associative-memory-harness-pack-${stamp}`;
const packDir = path.join(workspace, name);

if (existsSync(packDir)) rmSync(packDir, { recursive: true, force: true });
mkdirSync(packDir, { recursive: true });

const copy = (from, to, filter) => {
  if (!existsSync(from)) return false;
  mkdirSync(path.dirname(to), { recursive: true });
  cpSync(from, to, { recursive: true, dereference: false, ...(filter ? { filter } : {}) });
  return true;
};

// 1) self-contained DSH plugin
const pluginOut = path.join(packDir, 'harness-plugin', 'dsh-plugin-associative-memory');
copy(path.join(root, 'harness', 'dsh-plugin-associative-memory'), pluginOut);
copy(path.join(root, 'src'), path.join(pluginOut, 'src'));
copy(path.join(root, 'migrations'), path.join(pluginOut, 'migrations'));

// 2) trimmed sandbox (source/tests/scripts/design; no .isolated/.settings-ui)
const sandboxOut = path.join(packDir, 'associative-memory');
for (const dir of ['src', 'test', 'scripts', 'migrations', 'fixtures', 'harness', 'design']) {
  copy(path.join(root, dir), path.join(sandboxOut, dir));
}
for (const file of ['package.json', 'README.md']) {
  copy(path.join(root, file), path.join(sandboxOut, file));
}

// 3) top-level design/architecture/audit/tasks docs
const designDocs = [
  'associative-memory-design-v1.0.md',
  'associative-memory-architecture-v1.0.md',
  'associative-memory-external-audit-v1.0.md',
  'associative-memory-tasks-v1.1.md',
  'associative-memory-interface-v0.2.md',
  'associative-memory-gpt6.3-handoff-v1.1.md',
];
for (const file of designDocs) {
  copy(path.join(workspace, 'design', file), path.join(packDir, 'design', file));
}
for (const file of ['OPENCODE_HANDOFF.md', 'AGENTS.md']) {
  copy(path.join(workspace, file), path.join(packDir, 'design', file));
}

// 3b) minimal .isolated evidence needed by the tests that assert probe/report artifacts
const evidenceFiles = [
  '.isolated/m0-05/m0-05-full.json',
  '.isolated/m0-05/m0-05-report.json',
  '.isolated/m0-05/host-report.json',
  '.isolated/m0-05-gate/real-gate-report.json',
  '.isolated/m0-06/probe.json',
  '.isolated/m0-07/probe.json',
  '.isolated/m0-08/probe.json',
  '.isolated/ui-probe/evidence.json',
  '.isolated/ui-probe/dsh-home/profiles/web/package.json',
];
for (const rel of evidenceFiles) {
  copy(path.join(root, rel), path.join(sandboxOut, rel));
}
copy(path.join(root, '.isolated', 'm2-04-settings-bundle'), path.join(sandboxOut, '.isolated', 'm2-04-settings-bundle'));

// 4) guide
copy(path.join(root, 'harness', 'HARNESS_TEST_GUIDE.md'), path.join(packDir, 'HARNESS_TEST_GUIDE.md'));

// 5) SHA256SUMS over everything in the pack
function walk(dir, base = dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, base, out);
    else if (entry.isFile()) out.push(path.relative(base, full));
  }
  return out;
}
const files = walk(packDir).filter((rel) => rel !== 'SHA256SUMS.txt');
const lines = [];
let totalBytes = 0;
for (const rel of files) {
  const full = path.join(packDir, rel);
  totalBytes += statSync(full).size;
  const hash = createHash('sha256').update(readFileSync(full)).digest('hex');
  lines.push(`${hash}  ${rel.split(path.sep).join('/')}`);
}
writeFileSync(path.join(packDir, 'SHA256SUMS.txt'), `${lines.join('\n')}\n`, 'utf8');

console.log(JSON.stringify({
  packDir,
  files: files.length + 1,
  totalBytes,
  plugin: path.join(pluginOut, 'index.mjs'),
  sandbox: sandboxOut,
  guide: path.join(packDir, 'HARNESS_TEST_GUIDE.md'),
}, null, 2));
