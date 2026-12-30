/**
 * M15-06 — shared UTC-day encounter-question budget.
 *
 * The design says: “由 encounter 带来的新问题每天最多 1 个”. That limit must
 * hold for EVERY origin='encounter' open_question path, not only for the
 * convenience spark() wrapper:
 *   - writeService.openQuestion({origin:'encounter', ...})  (write path)
 *   - handle.write({action:'open_question', ...}) / handle.internal.open_question
 *   - encounter-service.sparkEncounter(...)  (which delegates to writeService)
 *
 * This module is the ONE gate/ledger consulted inside the write-service
 * openQuestion transaction (the same transaction that inserts the question).
 * The encounter service has no separate quota counter; it relies on the same
 * gate. A day is a UTC calendar day: [floor(now/24h)*24h, +24h).
 *
 * Two durable traces are consulted (boolean OR, not two separate quotas):
 *   - fm_question rows with origin='encounter' whose createdAt is in the day;
 *   - fm_audit rows action='encounter_sparked' whose at is in the day.
 * write-service writes the `encounter_sparked` audit for every successful
 * encounter-origin open (new question AND deduped reuse of a live question),
 * so a deduped spark also uses up the day. Counting the question row as well
 * keeps pre-existing encounter questions covered.
 */

import { DAY_MS } from '../core/constants.mjs';
import { toEpochMs } from '../core/time.mjs';

export const ENCOUNTER_DAILY_LIMIT = 1;
export const ENCOUNTER_SPARKED_AUDIT = 'encounter_sparked';

/**
 * UTC calendar-day window containing nowIso.
 * @param {unknown} nowIso canonical ISO time (or other core Time value)
 * @returns {{ start:number, end:number }}
 */
export function utcDayWindow(nowIso) {
  const nowMs = toEpochMs(nowIso, 'now');
  const start = Math.floor(nowMs / DAY_MS) * DAY_MS;
  return { start, end: start + DAY_MS };
}

/**
 * @param {unknown} value ISO time to test
 * @param {{ start:number, end:number }} window
 * @returns {boolean}
 */
export function withinUtcDayWindow(value, window) {
  if (typeof value !== 'string') return false;
  try {
    const ms = toEpochMs(value, 'time');
    return ms >= window.start && ms < window.end;
  } catch {
    return false;
  }
}

/**
 * Has an encounter-origin question / spark already been recorded in this UTC
 * day? Read-only. Call inside the same transaction as the open_question write.
 *
 * @param {object} tx Repository-like transaction object (findQuestions/findAudits)
 * @param {unknown} nowIso
 * @returns {boolean}
 */
export function encounterQuestionUsedToday(tx, nowIso) {
  const window = utcDayWindow(nowIso);
  let questions = [];
  if (typeof tx.findQuestions === 'function') {
    questions = tx.findQuestions({ origin: 'encounter' });
  } else if (tx.questions && typeof tx.questions.values === 'function') {
    // Small in-memory store ports (M1-04 test fakes) keep a Map named
    // `questions`; support the same gate there instead of silently skipping.
    questions = [...tx.questions.values()];
  }
  if (Array.isArray(questions)
    && questions.some((question) => withinUtcDayWindow(question.createdAt, window))) {
    return true;
  }
  let audits = [];
  if (typeof tx.findAudits === 'function') {
    audits = tx.findAudits({ action: ENCOUNTER_SPARKED_AUDIT });
  } else if (tx.audits && typeof tx.audits.values === 'function') {
    audits = [...tx.audits.values()].filter((audit) => audit?.action === ENCOUNTER_SPARKED_AUDIT);
  }
  if (Array.isArray(audits)
    && audits.some((audit) => withinUtcDayWindow(audit.at, window))) {
    return true;
  }
  return false;
}
