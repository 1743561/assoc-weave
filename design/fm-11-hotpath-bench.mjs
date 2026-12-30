/**
 * FM-11 local hot-path comparison.
 *
 * Synthetic in-memory SQLite only: N short records, one matching record and
 * a synced FTS index. This is a local micro-benchmark, NOT a production
 * measurement. Usage: node design/fm-11-hotpath-bench.mjs [--json]
 */
import { performance } from 'node:perf_hooks';
import { openDb } from '../src/storage/sqlite.mjs';
import { Repository } from '../src/storage/repository.mjs';
import { createIndexer } from '../src/indexer/indexer.mjs';
import { createRecallService } from '../src/services/recall-service.mjs';

const NOW = '2027-02-01T04:00:00.000Z';
const SESSION = 'desk-1';
const CONTEXT = { channelId: 'owner:desk' };
const SIZES = [1000, 5000];

function makeRecord(index) {
  const matching = index === 0;
  return {
    id: `rec_bench_${String(index).padStart(5, '0')}`,
    kind: 'semantic',
    entry: 'curiosity',
    domain: 'world',
    gist: matching
      ? '渡鸦能记住人脸，实验记录持续数年'
      : `合成短记录 ${index} 雨天 爵士 阅读 散步 工作`,
    herWords: matching
      ? '渡鸦实验 只有 12 只鸟'
      : `普通原话 ${index} 没有目标线索`,
    confidence: 0.5,
    importance: 0.5,
    storageStrength: 0.5,
    retrievalStrength: 1.0,
    state: 'provisional',
    validFrom: '2026-12-01T00:00:00.000Z',
    scope: 'owner:desk',
    curiosityState: 'fresh',
    lastTouchedAt: NOW,
    touchCount: 0,
    touchKinds: [],
    policyVersion: 'bench',
    createdAt: NOW,
    updatedAt: NOW,
  };
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

function measure(fn, { warmup = 2, iterations = 5 } = {}) {
  for (let index = 0; index < warmup; index += 1) fn();
  const samples = [];
  for (let index = 0; index < iterations; index += 1) {
    const start = performance.now();
    const result = fn();
    samples.push(performance.now() - start);
    if (result && result.ok === false) {
      throw new Error(`benchmark target failed: ${JSON.stringify(result).slice(0, 400)}`);
    }
  }
  return Number(median(samples).toFixed(3));
}

function runSize(size) {
  const db = openDb(':memory:');
  const repo = new Repository(db, { now: () => NOW });
  try {
    repo.transaction(() => {
      for (let index = 0; index < size; index += 1) repo.insertRecord(makeRecord(index));
    });
    const indexer = createIndexer({ repository: repo, now: () => NOW });
    const caught = indexer.catchUp();
    if (!caught.ok) throw new Error(`catchUp failed: ${JSON.stringify(caught).slice(0, 300)}`);
    const recall = createRecallService({
      store: repo,
      now: () => NOW,
      authorize: () => true,
      isEnabled: () => true,
      isPaused: () => false,
      sanitizeMemory: (value) => value,
      indexer,
    });
    const request = { sessionId: SESSION, context: CONTEXT, query: '渡鸦', topK: 5 };
    const result = recall.recall(request);
    if (!result.ok || !result.hits.some((hit) => hit.record?.id === 'rec_bench_00000')) {
      throw new Error(`recall did not hit the one target record: ${JSON.stringify(result).slice(0, 500)}`);
    }
    if (indexer.getStatus().pending !== 0) {
      throw new Error('benchmark expects a synced index');
    }
    // Telemetry read proxy: the old all-record list vs the new narrow sample.
    let touchOffset = 0;
    const oldTouchRead = () => {
      const first = repo.findRecords({});
      const second = repo.findRecords({});
      return first.length + second.length;
    };
    const hasNarrow = typeof repo.findRecordTouchFields === 'function';
    const newTouchRead = () => {
      const ids = repo.findRecordTouchFields({ limit: 24, offset: touchOffset % size }).map((row) => row.id);
      touchOffset += 24;
      return repo.findRecordTouchFields({ ids }).length;
    };
    return {
      size,
      statusPending: indexer.getStatus().pending,
      search_ms: measure(() => indexer.search('渡鸦', { limit: 5 })),
      getStatus_ms: measure(() => indexer.getStatus()),
      recall_ms: measure(() => recall.recall(request)),
      telemetryOldRead_ms: measure(oldTouchRead),
      ...(hasNarrow ? { telemetryNewRead_ms: measure(newTouchRead) } : {}),
    };
  } finally {
    repo.close();
  }
}

const results = SIZES.map(runSize);
if (process.argv.includes('--json')) {
  process.stdout.write(JSON.stringify({ measuredAt: new Date().toISOString(), results }, null, 2));
  process.stdout.write('\n');
} else {
  for (const row of results) {
    process.stdout.write(JSON.stringify(row));
    process.stdout.write('\n');
  }
}
