/**
 * X-08 diary pilot sampler — deterministic blind-review packets built from
 * REAL fish diary markdown files (`~/.dsh-fish/diary/YYYY-MM-DD.md`).
 *
 * Diary paragraphs are real memory texts written by her, but they are NOT
 * associative-memory `am_record` rows: this is a real-data pilot for the owner's
 * "accurate / useful / overreach" review (H4-style calibration), never X-08
 * completion evidence. Pure, deterministic, no I/O, no clock.
 */

import { selectDeterministicSample } from './x08-sampling.mjs';

export const X08_DIARY_PACKET_SCHEMA = 'x08-diary-pilot.v1';

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

/**
 * Split one diary markdown text into paragraph memory items.
 * Paragraph = blank-line separated block; ids are deterministic from date+index.
 *
 * @param {string} text
 * @param {{ date?: string }} [options] `date` is YYYY-MM-DD (from the filename)
 * @returns {Array<{id: string, diaryDate: string|null, paragraph: number, content: string, chars: number}>}
 */
export function parseDiaryText(text, options = {}) {
  if (typeof text !== 'string') throw new TypeError('text must be a string');
  const opts = options && typeof options === 'object' ? options : {};
  const date = nonEmptyString(opts.date) ? opts.date.trim() : null;
  const blocks = text
    .replace(/^\uFEFF/, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .split(/\n\s*\n+/)
    .map((block) => block.trim())
    .filter((block) => block.length > 0);
  return blocks.map((content, index) => ({
    id: `diary-${date ?? 'undated'}-p${index + 1}`,
    diaryDate: date,
    paragraph: index + 1,
    content,
    chars: content.length,
  }));
}

/**
 * Deterministic diary review packet: sample up to `size` (default 20) real
 * diary paragraphs for the owner's blind review.
 */
export function buildDiaryReviewPacket(items, options = {}) {
  if (!Array.isArray(items)) throw new TypeError('items must be an array');
  const opts = options && typeof options === 'object' ? options : {};
  const size = opts.size === undefined ? 20 : opts.size;
  if (!Number.isInteger(size) || size < 0) throw new RangeError('size must be a non-negative integer');
  const seed = nonEmptyString(opts.seed) ? opts.seed : 'x08-diary-v1';
  const eligible = [];
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    if (!nonEmptyString(item.id) || !nonEmptyString(item.content)) continue;
    eligible.push({
      id: item.id,
      diaryDate: item.diaryDate ?? null,
      paragraph: Number.isInteger(item.paragraph) ? item.paragraph : null,
      content: item.content,
      chars: Number.isFinite(item.chars) ? item.chars : item.content.length,
    });
  }
  const selected = selectDeterministicSample(eligible, {
    size,
    seed,
    namespace: 'x08-diary',
    idPrefix: 'x08dy',
  });
  const outItems = selected.samples.map(({ sampleId, item }) => ({
    sampleId,
    diaryDate: item.diaryDate,
    paragraph: item.paragraph,
    content: item.content,
    chars: item.chars,
  }));
  return Object.freeze({
    schema: X08_DIARY_PACKET_SCHEMA,
    packet: 'x08-diary-memory-pilot-review',
    source: 'fish diary markdown (~/.dsh-fish/diary/YYYY-MM-DD.md) — NOT associative-memory am_record',
    seed,
    requestedSize: size,
    eligible: selected.eligible,
    sampled: selected.sampled,
    items: outItems,
    note: 'real diary paragraphs for owner blind review only; not X-08 associative-memory evidence; labels are human judgments and are not generated here',
  });
}
