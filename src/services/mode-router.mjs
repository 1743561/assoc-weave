/**
 * M15-04 — Mode Router (pure, explainable, read-only).
 *
 * The three routing modes only change ranking (domain affinity), the
 * projection's callback allowance and — outside this module — tone/tools.
 * They are never an authorization decision: Session Gate, DoNotMention,
 * state/paused/scope checks are identical in every mode (see recall-service).
 *
 * Decision inputs, in order (first decisive source wins):
 *   1. an explicit valid `mode` (request.mode or request.context.mode)
 *   2. an explicit valid `intent`/`modeIntent` (`task` | `companion` | `mixed`)
 *   3. deterministic cue-word signals from the cue text:
 *        task-only      -> mode 'task'
 *        companion-only -> mode 'companion'
 *        both kinds     -> 'mixed' (ambiguous; never guesses a side)
 *        neither        -> 'mixed' (default)
 *
 * The result is a tiny derived trace: { mode, source, reason, signals }.
 * It is not persisted and can always be recomputed from the same input.
 * The classifier is deliberately conservative; raw novelty / tone / scores are
 * not inputs. Only explicit cues and cue words matter.
 */

export const MODE_VALUES = Object.freeze(['companion', 'task', 'mixed']);
export const MODE_DEFAULT = 'mixed';
export const MODE_ROUTER_VERSION = 'm15-04-mode-router-v1';

export const TASK_SIGNALS = Object.freeze([
  '帮我', '帮忙', '请帮', '任务', '代码', '报错', 'bug', 'error', '异常', '函数',
  '调试', '测试', '实现', '算法', '接口', '部署', '配置', '命令', '终端', '文件',
  '重构', '优化', '翻译', '总结', '计算', '查一下', '查询', '搜索', '怎么写',
  '如何', '步骤', '方案', '表格', '清单', '排期', '邮件', '报告', '数据分析',
  '正则', '安装', '升级', '依赖', '数据库', '脚本', 'sql', 'json',
]);

export const COMPANION_SIGNALS = Object.freeze([
  '想你', '抱抱', '晚安', '早安', '开心', '难过', '好累', '累死', '陪你',
  '陪我', '聊聊', '谈心', '心情', '无聊', '梦到', '喜欢你', '爱你', '亲亲',
  '吃饭', '睡吧', '周末', '假期', '天气', '委屈', '生气', '伤心', '孤单',
  '在吗', '陪我说', '摸摸头',
]);

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function isValidMode(mode) {
  return typeof mode === 'string' && MODE_VALUES.includes(mode.trim().toLowerCase());
}

function normalizedMode(mode) {
  return mode.trim().toLowerCase();
}

/**
 * Collect the cue text the mode classifier is allowed to look at. No scores,
 * no novelty, no stored state: just her words / current cue and explicit
 * entities.
 */
export function modeCueText(input) {
  if (typeof input === 'string') return input;
  if (Array.isArray(input)) return input.filter((part) => typeof part === 'string').join(' ');
  if (!isPlainObject(input)) return '';
  const parts = [];
  for (const key of ['query', 'cue', 'text', 'herWords', 'modeText', 'intentText']) {
    if (typeof input[key] === 'string') parts.push(input[key]);
  }
  const clues = isPlainObject(input.clues) ? input.clues : null;
  if (clues) {
    if (typeof clues.herWords === 'string') parts.push(clues.herWords);
    if (Array.isArray(clues.entities)) {
      for (const entity of clues.entities) if (typeof entity === 'string') parts.push(entity);
    }
  }
  const question = isPlainObject(input.question) ? input.question : null;
  if (question) {
    if (typeof question.text === 'string') parts.push(question.text);
    if (typeof question.herWords === 'string') parts.push(question.herWords);
  }
  return parts.join(' ');
}

/** Deterministic cue-word probe (used only for explainability/classification). */
export function probeModeSignals(input) {
  const raw = modeCueText(input);
  const text = raw.normalize('NFKC').toLowerCase();
  const task = TASK_SIGNALS.filter((signal) => text.includes(signal));
  const companion = COMPANION_SIGNALS.filter((signal) => text.includes(signal));
  return { task, companion };
}

/**
 * @param {string | object} input  a cue string or a recall-style request object
 * @returns {{mode: 'companion'|'task'|'mixed', source: string, reason: string,
 *            signals: {task: string[], companion: string[]}}}
 */
export function routeMode(input = {}) {
  const request = typeof input === 'string' ? { query: input } : (isPlainObject(input) ? input : {});
  const signals = probeModeSignals(request);

  const explicit = request.mode !== undefined
    ? request.mode
    : (isPlainObject(request.context) ? request.context.mode : undefined);
  if (isValidMode(explicit)) {
    return {
      mode: normalizedMode(explicit),
      source: 'explicit',
      reason: `caller-supplied mode=${normalizedMode(explicit)}`,
      signals,
    };
  }

  const intent = request.modeIntent ?? request.intent;
  if (isValidMode(intent)) {
    return {
      mode: normalizedMode(intent),
      source: 'intent',
      reason: `explicit intent=${normalizedMode(intent)}`,
      signals,
    };
  }

  if (signals.task.length > 0 && signals.companion.length === 0) {
    return {
      mode: 'task',
      source: 'cue-task',
      reason: `task cue words: ${signals.task.join(', ')}`,
      signals,
    };
  }
  if (signals.companion.length > 0 && signals.task.length === 0) {
    return {
      mode: 'companion',
      source: 'cue-companion',
      reason: `companion cue words: ${signals.companion.join(', ')}`,
      signals,
    };
  }
  if (signals.task.length > 0 && signals.companion.length > 0) {
    return {
      mode: 'mixed',
      source: 'ambiguous',
      reason: `both task (${signals.task.join(', ')}) and companion (${signals.companion.join(', ')}) cues -> ambiguous -> mixed`,
      signals,
    };
  }
  return {
    mode: MODE_DEFAULT,
    source: 'default',
    reason: 'no explicit mode and no decisive cue words -> ambiguous default mixed',
    signals,
  };
}

/**
 * Descriptive only (not a quota / never blocks a turn): count her-initiated
 * mode tags. `turns` entries are `{mode, selfInitiated?}`; explicitly
 * requested user work is excluded (design: "用户明确交办不计"). No time
 * window is imposed here; callers may pre-filter their own 7-day rolling set.
 * Returns null when nothing is eligible.
 */
export function describeModeShare(turns) {
  if (!Array.isArray(turns)) return null;
  const counts = { task: 0, companion: 0, mixed: 0 };
  let total = 0;
  for (const turn of turns) {
    if (!turn || typeof turn !== 'object') continue;
    if (turn.selfInitiated === false || turn.userRequested === true) continue;
    if (!isValidMode(turn.mode)) continue;
    counts[normalizedMode(turn.mode)] += 1;
    total += 1;
  }
  if (total === 0) return null;
  return {
    total,
    ...counts,
    // Tool-ish (task) share among her self-initiated turns; mixed is shown
    // separately, not forced into either bucket. Pure description only.
    taskShare: Math.round((counts.task / total) * 1e6) / 1e6,
    target: 0.33,
    descriptiveOnly: true,
  };
}
