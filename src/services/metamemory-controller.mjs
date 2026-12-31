// Experimental only. One controller per trusted Fish handle and session.
// The host owns the authorization epoch, model adapter and interrupt events.
// No timer is installed until run(). No long-term writes, touch, wake or tools.
const denied = Symbol('denied');
const MAX_MS = 600_000;
const liveClock = {
  now: () => performance.now(),
  schedule: (fn, ms) => setTimeout(fn, ms),
  clear: id => clearTimeout(id),
};

function positive(n, name) {
  if (!Number.isSafeInteger(n) || n < 1) throw new RangeError(name);
  return n;
}

export function createSlowThink({
  readCandidate, isCurrent, runSegment, clock = liveClock,
  timeoutMs = MAX_MS, segmentTimeoutMs = 45_000, maxSegments = 3,
}) {
  if (![readCandidate, isCurrent, runSegment].every(fn => typeof fn === 'function')) {
    throw new TypeError('Requires trusted readCandidate, isCurrent and runSegment callbacks');
  }
  const budget = Math.min(MAX_MS, positive(timeoutMs, 'timeoutMs'));
  const perSegment = Math.min(budget, positive(segmentTimeoutMs, 'segmentTimeoutMs'));
  const limit = Math.min(20, positive(maxSegments, 'maxSegments'));
  let active = null;
  let closed = false;

  function cancel() { active?.abort('cancelled'); }
  function dispose() { closed = true; cancel(); }

  async function run(id) {
    if (closed) return {status: 'disposed', segments: 0};
    if (active) return {status: 'busy', segments: 0};
    if (typeof id !== 'string' || !id.trim()) return {status: 'invalid', segments: 0};
    const job = new AbortController();
    active = job;
    const {signal} = job;
    let segments = 0;
    const result = status => ({status, segments});
    const seen = new Set();
    let question = null;
    let source;
    let alarm;
    try {
      const deadline = clock.now() + budget;
      let until = deadline;
      function check() {
        const now = clock.now();
        if (!Number.isFinite(now) || !Number.isFinite(until)) job.abort('clock-error');
        else if (now >= deadline) job.abort('deadline');
        else if (now >= until) job.abort('segment-timeout');
        if (signal.aborted) throw signal.reason;
      }
      function read() {
        check();
        if (isCurrent() !== true) throw denied;
        const item = readCandidate(id);
        check();
        if (item?.id !== id || typeof item.text !== 'string' || !item.text.trim()
            || item.text.length > 8192 || isCurrent() !== true) throw denied;
        if (source !== undefined && source !== item.text) throw denied;
        source = item.text;
        return source;
      }

      while (segments < limit) {
        const text = read();
        check();
        until = Math.min(deadline, clock.now() + perSegment);
        const remaining = until - clock.now();
        check();
        // Race cancellation even if the adapter ignores AbortSignal.
        // Its late resolution is never consumed by the next job.
        let onAbort;
        const interrupted = new Promise((_, reject) => {
          onAbort = () => reject(signal.reason);
          signal.addEventListener('abort', onAbort, {once: true});
        });
        let answer;
        try {
          alarm = clock.schedule(() => job.abort(until === deadline ? 'deadline' : 'segment-timeout'),
            Math.max(1, Math.ceil(remaining)));
          segments++;
          const task = Promise.resolve().then(() => {
            check();
            read();
            check();
            return runSegment({signal, text, question, segment: segments, budgetMs: until - clock.now()});
          });
          answer = await Promise.race([task, interrupted]);
        } finally {
          clock.clear(alarm);
          signal.removeEventListener('abort', onAbort);
        }
        check();
        read();
        check();
        if (answer?.action === 'stop') return result('stopped');
        if (!['continue','park'].includes(answer?.action)) return result('invalid');
        const q = typeof answer.question === 'string' ? answer.question.trim() : '';
        if (!q || q.length > 300) return result('invalid');
        const key = q.normalize('NFKC').toLowerCase().replace(/[\s\p{P}]+/gu, '');
        if (!key) return result('invalid');
        if (seen.has(key)) return result('repeated');
        seen.add(key);
        // Keep only the next short question. No transcript or automatic commit.
        question = q;
        check();
        if (answer.action === 'park') {
          read();
          check();
          return {...result('parked'), question};
        }
      }
      return result('segment-limit');
    } catch (error) {
      return result(signal.aborted ? signal.reason : error === denied ? 'denied' : 'failed');
    } finally {
      if (active === job) active = null;
    }
  }
  return Object.freeze({run, cancel, dispose});
}
