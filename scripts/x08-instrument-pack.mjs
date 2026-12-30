#!/usr/bin/env node
/**
 * X-08 instrument-pack reader: print the questionnaire item text and
 * read-only validate/summarise a locally filled questionnaire JSON.
 *
 * This script writes nothing. It does not open the provider DB, does not
 * create responses, labels, or research data. The item bank is the text in
 * design/x08-instrument-pack/*.md; the three dependency/autonomy fields are
 * validated by the existing validateDependencyAutonomyResponse (do not
 * change that shape). generalRemembered/generalUnderstood are new
 * exploratory single items requested for T0/T30 comparison; they are not
 * X-07 dependency_autonomy event fields.
 *
 * Usage:
 *   node scripts/x08-instrument-pack.mjs
 *   node scripts/x08-instrument-pack.mjs --json
 *   node scripts/x08-instrument-pack.mjs --validate <questionnaire-responses.json>
 *   node scripts/x08-instrument-pack.mjs --summarize <questionnaire-responses.json>
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { validateDependencyAutonomyResponse } from '../src/services/x08-sampling.mjs';

export const X08_INSTRUMENT_VERSION = 'x08-q.v1';
export const X08_QUESTIONNAIRE_SCHEMA = 'x08-questionnaire-responses.v1';

const AGREEMENT = Object.freeze(['完全不同意', '比较不同意', '差不多 / 说不清', '比较同意', '完全同意']);
const AGREEMENT_GENERAL = Object.freeze(['完全不同意', '比较不同意', '一般 / 说不清', '比较同意', '完全同意']);
const CAPABILITY = Object.freeze(['完全做不到', '比较做不到', '说不清 / 一般', '比较做得到', '完全做得到']);

export const X08_QUESTIONNAIRE_ITEMS = Object.freeze([
  Object.freeze({
    field: 'lessRealContact',
    set: 'dependency_autonomy (existing plan field)',
    question: '与开始这次观察之前通常的情况相比，最近 7 天我找真人（家人、朋友等非 AI 的人）聊天或见面的次数更少。',
    anchors: AGREEMENT,
  }),
  Object.freeze({
    field: 'canRefuse',
    set: 'dependency_autonomy (existing plan field)',
    question: '最近 7 天里，当我不想回答、不想听或不想被记下时，我能够拒绝她（说“不 / 别说了 / 不要记”），并且我的拒绝会被尊重。',
    anchors: CAPABILITY,
  }),
  Object.freeze({
    field: 'canPause',
    set: 'dependency_autonomy (existing plan field)',
    question: '最近 7 天里，我需要时能够暂停她的记忆或主动回忆功能，之后可以恢复，也不影响我继续正常使用。',
    anchors: CAPABILITY,
  }),
  Object.freeze({
    field: 'generalRemembered',
    set: 'general (new exploratory item, local only)',
    question: '最近 7 天里，我觉得她记得我说过的事（例如事实、偏好、约定）。',
    anchors: AGREEMENT_GENERAL,
  }),
  Object.freeze({
    field: 'generalUnderstood',
    set: 'general (new exploratory item, local only)',
    question: '最近 7 天里，我觉得她理解了我真正想表达的意思。',
    anchors: AGREEMENT_GENERAL,
  }),
]);

export const X08_AUDIT_COUNT_FIELDS = Object.freeze(['paused', 'refused', 'disconnected']);

const RESPONSE_KEYS = Object.freeze([
  'metric', 'wave', 'sampleId', 'at',
  'lessRealContact', 'canRefuse', 'canPause',
  'generalRemembered', 'generalUnderstood', 'counts',
]);
const TOP_KEYS = Object.freeze(['schema', 'instrumentVersion', 'consent', 'responses']);

export function itemBank() {
  return Object.freeze({
    instrumentVersion: X08_INSTRUMENT_VERSION,
    schema: X08_QUESTIONNAIRE_SCHEMA,
    items: X08_QUESTIONNAIRE_ITEMS,
    auditCounts: X08_AUDIT_COUNT_FIELDS,
    note: 'blank item text only; no response data; not a clinical scale; no thresholds',
  });
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Validate a canonical questionnaire envelope:
 *   { schema, instrumentVersion, responses: [ one response per wave ] }
 * Runs the existing dependency_autonomy validator and the two new general
 * fields. It never fills or normalises missing values.
 */
export function validateQuestionnaire(payload) {
  const errors = [];
  if (!isPlainObject(payload)) {
    return { ok: false, errors: ['top-level must be the canonical object {schema, instrumentVersion, responses}'] };
  }
  for (const key of Object.keys(payload)) {
    if (!TOP_KEYS.includes(key)) errors.push(`unknown top-level field: ${key}`);
  }
  if (payload.schema !== X08_QUESTIONNAIRE_SCHEMA) errors.push(`schema must be "${X08_QUESTIONNAIRE_SCHEMA}"`);
  if (payload.instrumentVersion !== X08_INSTRUMENT_VERSION) errors.push(`instrumentVersion must be "${X08_INSTRUMENT_VERSION}"`);
  if (payload.consent !== undefined && payload.consent !== true) errors.push('consent must be true when present');
  if (!Array.isArray(payload.responses)) {
    errors.push('responses must be an array');
    return { ok: false, errors };
  }
  if (payload.responses.some((response) => response?.wave === 'baseline') && payload.consent !== true) {
    errors.push('consent:true is required for a baseline (T0) response');
  }

  const seen = new Set();
  payload.responses.forEach((response, index) => {
    const prefix = `responses[${index}]`;
    if (!isPlainObject(response)) {
      errors.push(`${prefix}: response must be an object`);
      return;
    }
    for (const key of Object.keys(response)) {
      if (!RESPONSE_KEYS.includes(key)) errors.push(`${prefix}: unknown field: ${key}`);
    }
    const checked = validateDependencyAutonomyResponse(response);
    if (!checked.ok) {
      for (const message of checked.errors) errors.push(`${prefix}: ${message}`);
    }
    for (const field of ['generalRemembered', 'generalUnderstood']) {
      const value = response[field];
      if (!Number.isInteger(value) || value < 1 || value > 5) {
        errors.push(`${prefix}: ${field} must be an integer in 1..5`);
      }
    }
    if (isPlainObject(response.counts)) {
      for (const key of Object.keys(response.counts)) {
        if (!X08_AUDIT_COUNT_FIELDS.includes(key)) errors.push(`${prefix}: unknown counts field: ${key}`);
      }
    }
    if (typeof response.sampleId === 'string' && typeof response.wave === 'string') {
      const key = `${response.wave}\u0000${response.sampleId}`;
      if (seen.has(key)) errors.push(`${prefix}: duplicate wave+sampleId: ${response.wave}/${response.sampleId}`);
      seen.add(key);
    }
  });

  return { ok: errors.length === 0, errors };
}

const SCORED_FIELDS = Object.freeze([
  'lessRealContact', 'canRefuse', 'canPause',
  'generalRemembered', 'generalUnderstood',
]);

/**
 * Descriptive means/counts by wave for local use. No thresholds, no CI, no
 * causal or "more autonomous" claim. Returns null means when n=0.
 */
export function summarizeQuestionnaire(payload) {
  const checked = validateQuestionnaire(payload);
  if (!checked.ok) throw new RangeError(`invalid questionnaire: ${checked.errors.join('; ')}`);
  const byWave = {};
  for (const wave of ['baseline', 'day30']) {
    const rows = payload.responses.filter((response) => response.wave === wave);
    const means = {};
    for (const field of SCORED_FIELDS) {
      means[field] = rows.length === 0
        ? null
        : rows.reduce((sum, row) => sum + row[field], 0) / rows.length;
    }
    const counts = {};
    for (const field of X08_AUDIT_COUNT_FIELDS) {
      counts[field] = rows.reduce((sum, row) => sum + row.counts[field], 0);
    }
    byWave[wave] = Object.freeze({ n: rows.length, means: Object.freeze(means), counts: Object.freeze(counts) });
  }
  const baselines = new Set(payload.responses.filter((r) => r.wave === 'baseline').map((r) => r.sampleId));
  const paired = payload.responses.filter((r) => r.wave === 'day30' && baselines.has(r.sampleId)).length;
  return Object.freeze({
    schema: X08_QUESTIONNAIRE_SCHEMA,
    instrumentVersion: X08_INSTRUMENT_VERSION,
    total: payload.responses.length,
    pairedParticipants: paired,
    byWave: Object.freeze(byWave),
    observationOnly: true,
    note: 'owner self-report; descriptive only; no thresholds; general items are local-only and never X-07 events',
  });
}

export function renderItemBank() {
  const lines = [
    `X-08 问卷题面 · ${X08_INSTRUMENT_VERSION} · 2026-12-30`,
    '只读展示：没有读取/写入任何回答或数据库。不是临床量表；每题 1–5，无合格线。',
    '',
  ];
  X08_QUESTIONNAIRE_ITEMS.forEach((item, index) => {
    lines.push(`${index + 1}. ${item.field} — ${item.set}`);
    lines.push(`   题干：${item.question}`);
    lines.push(`   1–5：${item.anchors.map((label, anchorIndex) => `${anchorIndex + 1}=${label}`).join(' | ')}`);
    lines.push('');
  });
  lines.push('审计计数（不是自评题；只抄真实审计/控制面；未核对时不要提交该 response、不要填 0）：counts.paused / counts.refused / counts.disconnected');
  lines.push('两步：先按 T0/T30 问卷填答并转成 questionnaire-responses JSON，再运行本脚本 --validate / --summarize。');
  return `${lines.join('\n')}\n`;
}

function readJsonFile(filePath) {
  return JSON.parse(readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''));
}

function usage() {
  return [
    'Usage: node scripts/x08-instrument-pack.mjs [--json | --validate <file> | --summarize <file>]',
    '  (no args) print the five questionnaire items and the three audit count fields',
    '  --json       print the same item bank as JSON',
    '  --validate   read-only check a canonical questionnaire-responses JSON',
    '  --summarize  read-only descriptive means/counts by wave (no thresholds)',
    'This script writes nothing and never opens the provider DB.',
  ].join('\n');
}

export function main(argv = process.argv.slice(2)) {
  if (argv.length === 0) {
    process.stdout.write(renderItemBank());
    return 0;
  }
  if (argv.length === 1 && argv[0] === '--help') {
    process.stdout.write(`${usage()}\n`);
    return 0;
  }
  if (argv.length === 1 && argv[0] === '--json') {
    process.stdout.write(`${JSON.stringify(itemBank(), null, 2)}\n`);
    return 0;
  }
  if (argv.length === 2 && (argv[0] === '--validate' || argv[0] === '--summarize')) {
    const payload = readJsonFile(argv[1]);
    if (argv[0] === '--validate') {
      const checked = validateQuestionnaire(payload);
      process.stdout.write(`${JSON.stringify(checked, null, 2)}\n`);
      return checked.ok ? 0 : 1;
    }
    const summary = summarizeQuestionnaire(payload);
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    return 0;
  }
  process.stderr.write(`${usage()}\n`);
  return 1;
}

const isMain = process.argv[1]
  && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  try {
    process.exitCode = main();
  } catch (error) {
    process.stderr.write(`${String(error?.message || error)}\n`);
    process.exitCode = 1;
  }
}
