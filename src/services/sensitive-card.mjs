/**
 * M1-07 — Sensitive write card (pre-write consent gate).
 *
 * 依据 (design v1.1 / tasks v1.0 M1-07 / external audit P0-4):
 *  - health / emotion / family / third_party 等敏感类别在长期化前必须先出可见卡；
 *    四个选择：接受（写）、别提（DoNotMention、不删）、别记（不写）、删（forget）。
 *  - 无确认不得不可逆长期化：敏感类自动写不能静默落 am_record。
 *  - 别提 = 可存但永不主动提：写 record，再插 am_do_not_mention(target=record) 硬过滤。
 *  - 别记 = 不写长期 MemoryRecord，也不建 DoNotMention（只是别记）。
 *  - 删 = 不写，丢掉待写原文；pending 卡还没有 record 可 tombstone。
 *  - pending 过期（TTL）→ expired，不写、不再可接受，草稿原文一并抹掉。
 *  - accept 不走捷径：经 writeService.commitStagedWrite() 重新走原 write gate /
 *    anchor gate / state / confidence / opKey（只跳过 sensitive 预检）。
 *    write-service 的 appraiseAndCommit / recordAnchor 已默认先走本卡（M1-07 集成）。
 *  - 权限只认 owner:desk（和 recall 一样；可注入 authorize 让 Session Gate 自己判）。
 *
 * ---------------------------------------------------------------------------
 * 分类器 (纯函数，无 I/O)
 * ---------------------------------------------------------------------------
 * 六类 canonical categories（顺序固定）:
 *   health / emotion（含 mental、心理）/ family / relationship /
 *   third_party / personal_info
 * 写回 am_record.sensitivity（schema 只有四个枚举值）时按下列方式折叠：
 *   health→health, emotion→emotion, family|relationship→family,
 *   third_party|personal_info→third_party; 空→none。
 * 分类输入可以是 string，或含 text / herWords / gist / candidate.gist 等字段的对象。
 * 显式字段优先：
 *   sensitiveCategories: ['health', ...] 给出（含 []）→ 只看它，不再猜文本；
 *   [] 就是显式“不敏感”（显式覆盖文本猜测）。
 *   没有 sensitiveCategories 时，sensitivity（non-none）也算显式；
 *   sensitivity:'none' 不压过文本猜测（它常是 schema 默认值）。
 * 返回: { sensitive, categories, reason, confidence, source, matches }
 *   source: 'explicit' | 'keyword' | 'none'; confidence 是分类把握，不是事实置信度。
 * 关键词/正则分类是保守的（宁可多出卡让人选）；不是医学/法律判断。
 *
 * ---------------------------------------------------------------------------
 * Pending card 状态机
 * ---------------------------------------------------------------------------
 *   pending ──accept──────────→ accepted          （经 write gate 写 record）
 *   pending ──doNotMention────→ do_not_mention    （写 record + DoNotMention 硬过滤）
 *   pending ──doNotRemember───→ do_not_remember   （不写 record；草稿原文抹掉）
 *   pending ──delete──────────→ deleted           （不写 record；草稿原文抹掉）
 *   pending ──TTL─────────────→ expired            （不写 record；草稿原文抹掉）
 * 终态不可再迁移：resolve 再点返回 ok:false + CARD_SETTLED；到期后返回 CARD_EXPIRED。
 * pending 不是 MemoryRecord：不存在 am_record 行 → recall/read 看不到、也没法 touch。
 *
 * ---------------------------------------------------------------------------
 * 存储（不改 schema）
 * ---------------------------------------------------------------------------
 * pending card 不是 canonical 表。本模块用现有 am_meta 的 key/value 存 JSON：
 *   key   = `sensitive_card.v1:<cardId>`
 *   value = JSON.stringify(card)
 * 只依赖 Repository 现有方法: getMeta / setMeta / listMeta / insertAudit /
 * insertDoNotMention / getRecord，以及 store.transaction（可用嵌套 savepoint，
 * writeService 的 executeOperation 也在其中）。后续应加 am_sensitive_card 表
 * （见 design/m1-07-sensitive-report.md）做索引、TTL sweep 与原子操作。
 * 终态卡片会清掉 writeRequest / preview / reason 原文，只留 id、状态、类别、
 * 时间与 recordId / doNotMentionId；审计 note 也不含原文。
 *
 * ---------------------------------------------------------------------------
 * API
 * ---------------------------------------------------------------------------
 * createSensitiveCardService({ store, writeService, now?, newId?, policyVersion?,
 *                              cardTtlMs?, authorize? })
 *   store        Repository 形状（上面那些方法）。同步。
 *   writeService createWriteService(...) 的实例；必需（.write 必需）。
 *   now          () => Time | Time，固定时钟；默认 new Date()。
 *   newId        (prefix) => string；默认 `<prefix>_<randomUUID>`。
 *   cardTtlMs    pending TTL，毫秒；默认 DEFAULT_SENSITIVE_CARD_TTL_MS (24h)。
 *   authorize    (request) => boolean | {allowed:boolean}；给了就由它全权判
 *                权限（Session Gate 接法），否则要求 request.channelId 或
 *                request.context.channelId === 'owner:desk'。
 *
 * 方法（都与本仓库其它 service 一样返回扁平对象，不抛业务异常）：
 *   stageWrite(request)            写前入口。request 即 writeService 的
 *                                  appraise_and_commit / record_anchor 同形请求
 *                                  ＋ channelId（或 context.channelId）。
 *       非敏感 → 原样转 writeService.write()，返回带 staged:false, card:null 的
 *               写结果（写门/状态/etc 全照旧）。
 *       敏感且 write gate（anchor gate）本就过不了 → 同样交给 writeService.write()
 *                走原有拒绝/Appraisal 归档，不产生卡。
 *       敏感且门过 → 不写，创建 pending card，返回
 *                {ok:true, staged:true, pending:true, status:'pending', card, cardId, deduped}。
 *       同一 entry + opKey 重试（同请求）→ dedupe 回原卡；不同请求同一 opKey → STALE。
 *   stageSensitive(request, entry)  write-service 接缝：调用方（write-service）已做
 *      权限与 write gate 检查，这里只做“敏感 → 建/查 pending 卡”。不查 owner、
 *      不转写；同 entry+opKey 返回已有卡的状态（pending/accepted/...）。
 *   resolve({cardId, action, channelId|context, by?})
 *       action: 'accept' | 'doNotMention' | 'doNotRemember' | 'delete'
 *               （也收 do_not_mention / do_not_remember / do-not-mention 别名）。
 *       by: 'owner' | 'her' | 'safety'，默认 'owner'（也是 DoNotMention.source）。
 *       返回 {ok:true, status, card, cardId, ...} 或 {ok:false, code, ...}。
 *   accept(cardId, opts) / doNotMention(cardId, opts) / doNotRemember(cardId, opts) /
 *   delete(cardId, opts)            resolve 的四个按钮便捷封装。
 *   getCard(cardId, { channelId? }) 公共卡片（无 writeRequest）；到期先懒过期。
 *   listCards({status?, entry?, channelId?}) / listPendingCards()
 *   sweepExpired()                  扫所有 pending 卡，把到期的转 expired。
 *
 * Codes: SENSITIVE_CARD_CODES。审计 action 名见 SENSITIVE_CARD_AUDIT。
 *
 * 集成（已做）：createWriteService() 默认用同一 store 建本服务并挂
 * writeService.sensitiveCards；appraiseAndCommit / recordAnchor 在写 record 前
 * 调 stageSensitive（敏感且 gate 通过才 pending），控制面用
 * listSensitiveCards / resolveSensitiveCard 操作同一实例。provider 的
 * handle.internal.control 能访问这些方法。详见 design/m1-07-sensitive-report.md。
 */

import { createHash, randomUUID } from 'node:crypto';
import { POLICY_VERSION } from '../core/constants.mjs';
import { MemoryRuleError } from '../core/errors.mjs';
import { stableStringify } from '../core/idempotency.mjs';
import { toEpochMs, toIsoTime } from '../core/time.mjs';
import { evaluateWriteGate } from '../core/write-gates.mjs';
import { isGlobalAutoPaused } from './control-flags.mjs';

/** 六类 canonical sensitive categories（分类器返回的 categories 用这些名字）。 */
export const SENSITIVE_CATEGORIES = Object.freeze([
  'health',
  'emotion',
  'family',
  'relationship',
  'third_party',
  'personal_info',
]);

/** am_record.sensitivity 的 schema 枚举（M1 schema 只有四类 + none）。 */
export const SENSITIVITY_ENUM = Object.freeze(['none', 'health', 'emotion', 'family', 'third_party']);

export const SENSITIVE_CARD_STATUS = Object.freeze({
  PENDING: 'pending',
  ACCEPTED: 'accepted',
  DO_NOT_MENTION: 'do_not_mention',
  DO_NOT_REMEMBER: 'do_not_remember',
  DELETED: 'deleted',
  EXPIRED: 'expired',
});

export const SENSITIVE_CARD_ACTIONS = Object.freeze({
  ACCEPT: 'accept',
  DO_NOT_MENTION: 'doNotMention',
  DO_NOT_REMEMBER: 'doNotRemember',
  DELETE: 'delete',
});

export const SENSITIVE_CARD_CODES = Object.freeze({
  NOT_OWNER: 'NOT_OWNER',
  INVALID: 'INVALID',
  NOT_FOUND: 'NOT_FOUND',
  CARD_EXPIRED: 'CARD_EXPIRED',
  CARD_SETTLED: 'CARD_SETTLED',
  STALE: 'STALE',
  UNAVAILABLE: 'UNAVAILABLE',
});

export const SENSITIVE_CARD_AUDIT = Object.freeze({
  STAGED: 'sensitive_card_staged',
  ACCEPTED: 'sensitive_card_accepted',
  DO_NOT_MENTION: 'sensitive_card_do_not_mention',
  DO_NOT_REMEMBER: 'sensitive_card_do_not_remember',
  DELETED: 'sensitive_card_deleted',
  EXPIRED: 'sensitive_card_expired',
});

export const DEFAULT_SENSITIVE_CARD_TTL_MS = 24 * 60 * 60 * 1000;

export const SENSITIVE_CARD_META_PREFIX = 'sensitive_card.v1:';

const OWNER_DESK = 'owner:desk';
const STATUS_VALUES = Object.freeze(Object.values(SENSITIVE_CARD_STATUS));
const BY_VALUES = Object.freeze(['owner', 'her', 'safety']);
const ACTION_ALIASES = new Map([
  ['accept', SENSITIVE_CARD_ACTIONS.ACCEPT],
  ['doNotMention', SENSITIVE_CARD_ACTIONS.DO_NOT_MENTION],
  ['do_not_mention', SENSITIVE_CARD_ACTIONS.DO_NOT_MENTION],
  ['do-not-mention', SENSITIVE_CARD_ACTIONS.DO_NOT_MENTION],
  ['doNotRemember', SENSITIVE_CARD_ACTIONS.DO_NOT_REMEMBER],
  ['do_not_remember', SENSITIVE_CARD_ACTIONS.DO_NOT_REMEMBER],
  ['do-not-remember', SENSITIVE_CARD_ACTIONS.DO_NOT_REMEMBER],
  ['delete', SENSITIVE_CARD_ACTIONS.DELETE],
]);

// ---------------------------------------------------------------------------
// small helpers
// ---------------------------------------------------------------------------

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

function stableHash(value) {
  return sha256(stableStringify(value));
}

function fail(code, detail) {
  return detail === undefined ? { ok: false, code } : { ok: false, code, detail };
}

// ---------------------------------------------------------------------------
// pure classifier
// ---------------------------------------------------------------------------

/**
 * 别名 → canonical category（含 schema 的 sensitivity 枚举）。
 * 未知的显式标签原样保留为 lowercase token（仍算 sensitive，保守）。
 */
const CATEGORY_ALIASES = new Map([
  ['health', 'health'],
  ['健康', 'health'],
  ['medical', 'health'],
  ['emotion', 'emotion'],
  ['emotions', 'emotion'],
  ['emotional', 'emotion'],
  ['mental', 'emotion'],
  ['mental_health', 'emotion'],
  ['mental-health', 'emotion'],
  ['emotion/mental', 'emotion'],
  ['emotion_mental', 'emotion'],
  ['情绪', 'emotion'],
  ['心理', 'emotion'],
  ['family', 'family'],
  ['家庭', 'family'],
  ['relationship', 'relationship'],
  ['relationships', 'relationship'],
  ['romantic', 'relationship'],
  ['亲密关系', 'relationship'],
  ['third_party', 'third_party'],
  ['third-party', 'third_party'],
  ['thirdparty', 'third_party'],
  ['third party', 'third_party'],
  ['第三方', 'third_party'],
  ['personal_info', 'personal_info'],
  ['personal-info', 'personal_info'],
  ['personal info', 'personal_info'],
  ['personalinfo', 'personal_info'],
  ['pii', 'personal_info'],
  ['个人信息', 'personal_info'],
  ['隐私', 'personal_info'],
]);

/** 关键词表（保守；命中即算 sensitive，多类可同时命中）。 */
const CATEGORY_TERMS = Object.freeze({
  health: Object.freeze([
    '医院', '医生', '生病', '病了', '疾病', '确诊', '诊断', '住院', '手术', '吃药', '服药', '用药',
    '药物', '过敏', '怀孕', '流产', '体检', '病史', '症状', '病情', '病历', '发烧', '咳嗽', '感冒',
    '疼痛', '高血压', '糖尿病', '化疗', '放疗', '抗生素', '止痛药', '抗抑郁药', '精神科', '复查',
    '输液', '胃镜', '心脏', '偏头痛', '产后', '残疾', '残障', '打针', '疫苗', '副作用', '血压',
    '血糖', '血脂', '甲状腺', '哮喘', '鼻炎', '胃炎', '骨折', '拔牙', '牙医', '双相', '强迫症',
    'hospital', 'doctor', 'clinic', 'diagnosis', 'diagnosed', 'disease', 'illness', 'surgery',
    'medication', 'medicine', 'prescription', 'allergy', 'allergic', 'pregnant', 'pregnancy',
    'cancer', 'tumor', 'symptom', 'migraine', 'blood pressure', 'diabetes', 'asthma', 'therapist',
    'therapy', 'vaccine', 'dosage', 'side effect', 'disorder',
  ]),
  emotion: Object.freeze([
    '情绪', '难过', '伤心', '哭了', '想哭', '大哭', '崩溃', '焦虑', '抑郁', '孤独', '烦躁', '害怕',
    '恐惧', '心理', '创伤', '自杀', '自残', '绝望', '低落', '压力大', '失眠', '内耗', '想死',
    '恐慌', '惊恐', '心理咨询', '心理医生', '精神状态', '心情不好', '情绪不好', '情绪低落', '悲伤',
    '抑郁症', '焦虑症', '应激', '心理压力', '厌世', '轻生', '自伤', '暴食', '厌食', '空虚',
    'depressed', 'depression', 'anxiety', 'anxious', 'lonely', 'loneliness', 'suicidal', 'suicide',
    'self-harm', 'self harm', 'trauma', 'ptsd', 'panic attack', 'panic', 'emotional', 'grief',
    'crying', 'overwhelmed', 'mental health', 'bipolar', 'ocd', 'insomnia', 'eating disorder',
  ]),
  family: Object.freeze([
    '家人', '家里人', '家里', '父母', '爸妈', '爸爸', '妈妈', '我爸', '我妈', '父亲', '母亲',
    '老公', '老婆', '丈夫', '妻子', '孩子', '儿子', '女儿', '哥哥', '姐姐', '弟弟', '妹妹', '爷爷',
    '奶奶', '外婆', '外公', '亲戚', '家庭', '老家', '家暴', '继父', '继母', '公公', '婆婆', '岳父',
    '岳母', '家长', '独生', '亲妈', '亲爸', '父母亲', '祖父', '祖母', '外祖父', '外祖母', '家人群',
    'family', 'mother', 'father', 'mom', 'dad', 'parents', 'parent', 'husband', 'wife', 'son',
    'daughter', 'brother', 'sister', 'sibling', 'grandma', 'grandpa', 'grandmother', 'grandfather',
    'relatives', 'stepfather', 'stepmother', 'in-laws',
  ]),
  relationship: Object.freeze([
    '恋爱', '谈恋爱', '男朋友', '女朋友', '男友', '女友', '前任', '分手', '暗恋', '表白', '约会',
    '订婚', '结婚', '婚姻', '离婚', '出轨', '伴侣', '配偶', '相亲', '暧昧', '复合', '冷战',
    '喜欢的人', '相亲对象', '前男友', '前女友', '背叛', '婚外情',
    'boyfriend', 'girlfriend', 'dating', 'breakup', 'broke up', 'married', 'marriage', 'divorce',
    'affair', 'crush', 'fiance', 'fiancé', 'romantic', 'spouse', 'ex-boyfriend', 'ex-girlfriend',
  ]),
  third_party: Object.freeze([
    '第三方', '他人', '别人', '人家', '某人', '朋友', '同事', '同学', '室友', '邻居', '闺蜜', '老板',
    '上司', '客户', '老师', '亲戚', '陌生人', '路人', '网友', '朋友家', '同事家', '同学家',
    'third party', 'someone else', 'another person', 'other people', 'friend', 'coworker',
    'co-worker', 'colleague', 'classmate', 'roommate', 'neighbour', 'neighbor', 'boss',
    'supervisor', 'client', 'teacher', 'relative', 'stranger',
  ]),
  personal_info: Object.freeze([
    '身份证', '手机号', '手机号码', '电话号码', '住址', '家庭住址', '门牌号', '银行卡', '卡号',
    '密码', '验证码', '邮箱', '电子邮箱', '生日', '出生日期', '护照', '社保号', '社保卡', '微信号',
    '微信账号', 'QQ号', '真实姓名', '全名', '地址', '小区', '车牌号', '工牌号', '单位地址',
    '家庭地址', '学校地址', '籍贯', '户口', '户口本', '银行账号', '支付宝账号', '支付宝', '医保卡',
    '医保号', '驾照', '驾驶执照',
    'password', 'passcode', 'credit card', 'bank account', 'bank card', 'card number',
    'social security', 'home address', 'phone number', 'email address', 'email', 'passport number',
    'id number', 'date of birth', 'birthday', 'license plate', 'address', 'zip code', 'postcode',
  ]),
});

const PERSONAL_INFO_PATTERNS = Object.freeze([
  { label: 'email', regex: /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/ },
  { label: 'phone', regex: /(?<!\d)1[3-9]\d{9}(?!\d)/ },
  { label: 'idcard', regex: /(?<!\d)\d{17}[\dXx](?!\d)/ },
  { label: 'bankcard', regex: /(?<!\d)\d{16,19}(?!\d)/ },
]);

const WEIGHT_PATTERN = 0.95;
const WEIGHT_KEYWORD = 0.82;
const WEIGHT_THIRD_PARTY = 0.72;

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isAsciiTerm(term) {
  return /^[A-Za-z0-9][A-Za-z0-9 '\-]*$/.test(term);
}

/** ASCII term 用词边界+可选复数；中文 term 直接包含。 */
function termMatches(text, term) {
  if (isAsciiTerm(term)) {
    const body = escapeRegExp(term).replace(/\s+/g, '\\s+');
    const plural = /[A-Za-z]$/.test(term) ? '(?:s|es)?' : '';
    return new RegExp(`(?:^|[^A-Za-z0-9])${body}${plural}(?=$|[^A-Za-z0-9])`, 'i').test(text);
  }
  return text.includes(term);
}

/**
 * Clean up text for third_party matching: "男朋友/女朋友/boyfriend/girlfriend"
 * contain "朋友/friend" and are relationship categories, not third-party gossip.
 */
function thirdPartyHaystack(text) {
  let out = text;
  for (const word of ['男朋友', '女朋友', 'boyfriend', 'girlfriend']) {
    out = out.split(word).join(' ');
  }
  return out;
}

/**
 * Collect the text the classifier guesses from. Explicit fields are handled by
 * classifySensitivity before this is used.
 * @param {unknown} input
 * @returns {string}
 */
export function collectSensitivityText(input) {
  if (typeof input === 'string') return input;
  if (!isPlainObject(input)) return '';
  const parts = [];
  const add = (value) => {
    if (typeof value === 'string' && value.length > 0) parts.push(value);
  };
  add(input.text);
  add(input.herWords);
  add(input.her_words);
  add(input.gist);
  add(input.content);
  add(input.summary);
  if (isPlainObject(input.candidate)) {
    add(input.candidate.gist);
    add(input.candidate.herWords);
  }
  if (isPlainObject(input.preview)) {
    add(input.preview.gist);
    add(input.preview.herWords);
  }
  return parts.join('\n');
}

/**
 * Normalize one explicit category token to a canonical category (or unknown
 * lowercase token). Returns null for empty/non-string input.
 * @param {unknown} raw
 * @returns {string|null}
 */
function normalizeCategoryToken(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  const lower = trimmed.toLowerCase();
  if (CATEGORY_ALIASES.has(lower)) return CATEGORY_ALIASES.get(lower);
  if (CATEGORY_ALIASES.has(trimmed)) return CATEGORY_ALIASES.get(trimmed);
  // Caller-supplied labels may contain raw text (bug-hunter R4-F3). They are
  // only allowed on the PENDING card (needed for the visible card) and are
  // scrubbed on every terminal state; audit notes never interpolate category
  // labels (they put only counts back into reports).
  return lower.replace(/[\s\-]+/g, '_');
}

function normalizeCategoryList(raw) {
  let items;
  if (Array.isArray(raw)) items = raw;
  else if (typeof raw === 'string') items = raw.split(/[|,，]/);
  else return [];
  const out = [];
  for (const item of items) {
    const token = normalizeCategoryToken(item);
    if (token !== null && !out.includes(token)) out.push(token);
  }
  return sortCategories(out);
}

function sortCategories(categories) {
  const known = SENSITIVE_CATEGORIES;
  return [...new Set(categories)].sort((a, b) => {
    const ai = known.indexOf(a);
    const bi = known.indexOf(b);
    if (ai !== -1 && bi !== -1) return ai - bi;
    if (ai !== -1) return -1;
    if (bi !== -1) return 1;
    return a.localeCompare(b);
  });
}

/**
 * Fold canonical categories down to the single am_record.sensitivity enum.
 * Schema order of precedence: health > emotion > (family|relationship) >
 * (third_party|personal_info). Unknown explicit categories are conservatively
 * folded to third_party. Empty → none.
 * @param {string[]} categories
 * @returns {'none'|'health'|'emotion'|'family'|'third_party'}
 */
export function sensitivityForRecord(categories) {
  if (!Array.isArray(categories) || categories.length === 0) return 'none';
  if (categories.includes('health')) return 'health';
  if (categories.includes('emotion')) return 'emotion';
  if (categories.includes('family') || categories.includes('relationship')) return 'family';
  if (categories.includes('third_party') || categories.includes('personal_info')) return 'third_party';
  // Unknown explicit categories: fail conservatively inside the four enum values.
  return 'third_party';
}

/** camelCase-friendly alias of sensitivityForRecord. */
export const toRecordSensitivity = sensitivityForRecord;

/**
 * M1-07 sensitive-category classifier (pure).
 *
 * Accepts a string (text only) or an input object with optional
 * sensitiveCategories / sensitivity and text fields (text / herWords / gist /
 * candidate.gist...).
 *
 * Text classification ALWAYS runs. Explicit categories can only ADD hits:
 * `sensitiveCategories: []` (or a missing field) never clears a text hit.
 * This prevents a caller from bypassing the gate by self-declaring an empty
 * category list; the conservative classifier still sees the sensitive text.
 *
 * @param {unknown} input
 * @returns {{sensitive: boolean, categories: string[], reason: string,
 *            confidence: number, source: 'explicit'|'keyword'|'none',
 *            matches: Array<{category: string, term: string, weight: number}>}}
 */
export function classifySensitivity(input) {
  const explicitCategories = [];
  if (isPlainObject(input)) {
    // Explicit categories are additive only. [] / missing never override text.
    if (hasOwn(input, 'sensitiveCategories') && input.sensitiveCategories !== undefined
      && input.sensitiveCategories !== null) {
      explicitCategories.push(...normalizeCategoryList(input.sensitiveCategories));
    }
    // sensitivity (the schema enum) is additive too; 'none' adds nothing.
    if (typeof input.sensitivity === 'string') {
      const sensitivity = input.sensitivity.trim().toLowerCase();
      if (sensitivity !== 'none' && SENSITIVITY_ENUM.includes(sensitivity)) {
        explicitCategories.push(...normalizeCategoryList([sensitivity]));
      }
    }
  }
  const explicit = sortCategories(explicitCategories);
  const explicitReason = explicit.length > 0
    ? `explicit categories: ${explicit.join(', ')}`
    : null;

  const text = collectSensitivityText(input);
  const hasText = text.trim().length > 0;
  const haystack = hasText ? text.normalize('NFKC').toLowerCase() : '';

  const matches = [];
  const keywordCategories = [];
  if (hasText) {
    for (const category of SENSITIVE_CATEGORIES) {
      const hay = category === 'third_party' ? thirdPartyHaystack(haystack) : haystack;
      const terms = CATEGORY_TERMS[category];
      let found = false;
      for (const term of terms) {
        if (!termMatches(hay, term)) continue;
        const weight = category === 'third_party' ? WEIGHT_THIRD_PARTY : WEIGHT_KEYWORD;
        matches.push({ category, term, weight });
        found = true;
        break; // one representative term per category is enough for the reason
      }
      if (category === 'personal_info') {
        for (const pattern of PERSONAL_INFO_PATTERNS) {
          if (!pattern.regex.test(haystack)) continue;
          matches.push({ category, term: `[${pattern.label}]`, weight: WEIGHT_PATTERN });
          found = true;
        }
      }
      if (found) keywordCategories.push(category);
    }
  }

  const categories = sortCategories([...keywordCategories, ...explicit]);
  if (categories.length === 0) {
    return {
      sensitive: false,
      categories: [],
      reason: hasText ? 'no sensitive cue matched' : 'no text to classify',
      confidence: 0,
      source: 'none',
      matches: [],
    };
  }

  const reasons = [];
  if (explicitReason !== null) reasons.push(explicitReason);
  if (matches.length > 0) {
    reasons.push(`matched cues: ${matches.slice(0, 6).map((match) => `${match.term}(${match.category})`).join(', ')}`);
  }
  const explicitHit = explicit.length > 0;
  const maxWeight = matches.length > 0 ? Math.max(...matches.map((match) => match.weight)) : 0;
  const confidence = explicitHit
    ? 1
    : Math.min(0.98, Math.round((maxWeight + 0.03 * (categories.length - 1)) * 100) / 100);
  return {
    sensitive: true,
    categories,
    reason: reasons.join('; '),
    confidence,
    source: explicitHit ? 'explicit' : 'keyword',
    matches,
  };
}

// ---------------------------------------------------------------------------
// service
// ---------------------------------------------------------------------------

function publicCard(card) {
  if (card === null || card === undefined) return null;
  const { writeRequest: _writeRequest, ...visible } = card;
  return clone(visible);
}

/** Owner identity attached to a request by the provider's handle (descriptor.ownerId). */
function requestOwnerId(request) {
  return isPlainObject(request)
    && typeof request.ownerId === 'string'
    && request.ownerId.length > 0
    ? request.ownerId
    : null;
}

/**
 * Stage key: cards from different owners never collide (two ownerIds can share
 * one provider/repository). Cards created without an owner (direct writeService
 * use in tests) keep the old `entry:opKey` key.
 */
function stageKeyOf(entry, opKey, ownerId) {
  return ownerId === null || ownerId === undefined
    ? `${entry}:${opKey}`
    : `${ownerId}\u001f${entry}:${opKey}`;
}

function publicClassification(card) {
  return {
    sensitive: true,
    categories: Array.isArray(card.categories) ? [...card.categories] : [],
    reason: card.reason ?? 'settled',
    confidence: card.confidence ?? 1,
    source: card.source ?? 'keyword',
  };
}

/**
 * @param {{
 *   store: object, writeService: object, now?: unknown, newId?: Function,
 *   policyVersion?: string, cardTtlMs?: number, authorize?: Function
 * }} options
 */
export function createSensitiveCardService(options = {}) {
  const opts = isPlainObject(options) ? options : {};
  const store = opts.store;
  for (const method of ['getMeta', 'setMeta', 'listMeta', 'insertAudit', 'insertDoNotMention']) {
    if (!store || typeof store !== 'object' || typeof store[method] !== 'function') {
      throw new MemoryRuleError(
        'INVALID',
        `createSensitiveCardService: store must expose ${method}() (Repository-compatible)`,
      );
    }
  }
  const writeService = opts.writeService;
  if (!writeService || typeof writeService !== 'object' || typeof writeService.write !== 'function') {
    throw new MemoryRuleError(
      'INVALID',
      'createSensitiveCardService: writeService with a write(request) method is required',
    );
  }
  if (opts.newId !== undefined && typeof opts.newId !== 'function') {
    throw new MemoryRuleError('INVALID', 'createSensitiveCardService: newId must be a function');
  }
  if (opts.authorize !== undefined && typeof opts.authorize !== 'function') {
    throw new MemoryRuleError('INVALID', 'createSensitiveCardService: authorize must be a function');
  }
  const cardTtlMs = opts.cardTtlMs === undefined ? DEFAULT_SENSITIVE_CARD_TTL_MS : opts.cardTtlMs;
  if (typeof cardTtlMs !== 'number' || !Number.isFinite(cardTtlMs) || cardTtlMs <= 0) {
    throw new MemoryRuleError('INVALID', 'createSensitiveCardService: cardTtlMs must be a positive finite number');
  }

  const policyVersion = opts.policyVersion ?? POLICY_VERSION;
  const nowOption = opts.now;
  const idFactory = opts.newId ?? ((prefix) => `${prefix}_${randomUUID()}`);
  const authorize = opts.authorize;

  function nowIso() {
    const value = typeof nowOption === 'function' ? nowOption() : (nowOption ?? new Date());
    return toIsoTime(value, 'now');
  }

  function nextId(prefix) {
    const id = idFactory(prefix);
    if (!isNonEmptyString(id)) {
      throw new MemoryRuleError('INVALID', `newId(${JSON.stringify(prefix)}) returned an empty id`);
    }
    return id;
  }

  function runTransaction(fn) {
    if (typeof store.transaction === 'function') return store.transaction(fn);
    return fn();
  }

  function isOwnerRequest(request) {
    if (typeof authorize === 'function') {
      try {
        const verdict = authorize(request);
        if (verdict === true) return true;
        return Boolean(verdict && typeof verdict === 'object' && verdict.allowed === true);
      } catch {
        return false;
      }
    }
    const top = isPlainObject(request) ? request.channelId : undefined;
    const ctx = isPlainObject(request) && isPlainObject(request.context)
      ? request.context.channelId
      : undefined;
    if (top !== undefined && top !== OWNER_DESK) return false;
    if (ctx !== undefined && ctx !== OWNER_DESK) return false;
    return top === OWNER_DESK || ctx === OWNER_DESK;
  }

  // ---- card persistence in am_meta (no schema change) --------------------

  function metaKey(cardId) {
    return `${SENSITIVE_CARD_META_PREFIX}${cardId}`;
  }

  function readCard(cardId) {
    if (!isNonEmptyString(cardId)) return null;
    const raw = store.getMeta(metaKey(cardId));
    if (raw === null || raw === undefined) return null;
    try {
      const parsed = JSON.parse(raw);
      return isPlainObject(parsed) ? parsed : null;
    } catch {
      throw new MemoryRuleError('UNAVAILABLE', `sensitive card ${cardId} has unreadable meta JSON`);
    }
  }

  function writeCard(card) {
    store.setMeta(metaKey(card.id), JSON.stringify(card));
    return card;
  }

  function listStoredCards() {
    const meta = store.listMeta();
    const cards = [];
    for (const [key, value] of Object.entries(meta ?? {})) {
      if (!key.startsWith(SENSITIVE_CARD_META_PREFIX)) continue;
      try {
        const parsed = JSON.parse(value);
        if (isPlainObject(parsed) && isNonEmptyString(parsed.id)) cards.push(parsed);
      } catch {
        // A corrupt card cannot be shown or acted on; fail closed by ignoring it.
      }
    }
    cards.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)) || String(a.id).localeCompare(String(b.id)));
    return cards;
  }

  function findCardByStageKey(stageKey) {
    return listStoredCards().find((card) => card.stageKey === stageKey) ?? null;
  }

  function appendAudit({ at, actor, action, objectId, note = null, beforeHash = null, afterHash = null }) {
    const row = {
      id: nextId('audit'),
      at,
      actor,
      action,
      objectType: 'am_sensitive_card',
      objectId: objectId ?? null,
      beforeHash,
      afterHash,
      policyVersion,
      note,
    };
    store.insertAudit(row);
    return row;
  }

  function auditActor(by) {
    // am_audit.actor is unconstrained; match the vocabulary already used by
    // write-service (her / owner) and add safety where relevant.
    return by === 'her' ? 'her' : by === 'safety' ? 'safety' : 'owner';
  }

  // ---- state transitions -------------------------------------------------

  function scrubDraft(card) {
    return {
      ...card,
      writeRequest: null,
      preview: null,
      reason: null,
      // Caller-controlled category labels can contain raw sensitive text;
      // never keep them after a terminal choice / TTL expiry.
      categories: [],
    };
  }

  function isDue(card, now) {
    return card.status === SENSITIVE_CARD_STATUS.PENDING
      && toEpochMs(card.expiresAt, 'expiresAt') <= toEpochMs(now, 'now');
  }

  /** Persist the pending→expired transition. Caller is inside a transaction. */
  function expireCard(card, now) {
    const expired = {
      ...scrubDraft(card),
      status: SENSITIVE_CARD_STATUS.EXPIRED,
      updatedAt: now,
      resolvedAt: now,
      resolvedBy: 'timeout',
    };
    writeCard(expired);
    appendAudit({
      at: now,
      actor: 'provider',
      action: SENSITIVE_CARD_AUDIT.EXPIRED,
      objectId: expired.id,
      note: `entry=${expired.entry};ttl_expired`,
      afterHash: expired.draftHash ?? null,
    });
    return expired;
  }

  /** If due, expire and return the expired card; otherwise null. */
  function expireIfDue(card, now) {
    if (!isDue(card, now)) return null;
    return expireCard(card, now);
  }

  function settle(card, { status, now, by, recordId = null, doNotMentionId = null }) {
    return {
      ...scrubDraft(card),
      status,
      updatedAt: now,
      resolvedAt: now,
      resolvedBy: by ?? null,
      recordId: recordId ?? card.recordId ?? null,
      doNotMentionId: doNotMentionId ?? card.doNotMentionId ?? null,
    };
  }

  function gateFor(request, entry, now) {
    if (entry === 'anchor') {
      return evaluateWriteGate({
        entry: 'anchor',
        anchorKind: request.anchorKind,
        anchorSourceRef: request.anchorSourceRef,
        ownerConfirmed: request.ownerConfirmed,
        reviewAt: request.reviewAt,
      }, { now });
    }
    return evaluateWriteGate(
      { entry: 'curiosity', curious: request.curious, herWords: request.herWords },
      { now },
    );
  }

  function previewFor(request, entry, classification, sensitivity) {
    const candidateGist = isPlainObject(request.candidate) && typeof request.candidate.gist === 'string'
      ? request.candidate.gist
      : null;
    const gist = entry === 'anchor'
      ? (typeof request.gist === 'string' ? request.gist : null)
      : (candidateGist ?? (typeof request.herWords === 'string' ? request.herWords : null));
    return {
      entry,
      gist,
      candidateGist,
      herWords: typeof request.herWords === 'string' ? request.herWords : null,
      questionId: typeof request.questionId === 'string' ? request.questionId : null,
      anchorKind: typeof request.anchorKind === 'string' ? request.anchorKind : null,
      sensitivity,
      categories: [...classification.categories],
      confidence: classification.confidence,
      reason: classification.reason,
    };
  }

  // ---- stageWrite --------------------------------------------------------

  function stageInner(request) {
    if (!isPlainObject(request)) {
      return fail(SENSITIVE_CARD_CODES.INVALID, 'request must be a plain object');
    }
    if (!isOwnerRequest(request)) {
      return fail(SENSITIVE_CARD_CODES.NOT_OWNER, 'sensitive cards only accept owner:desk');
    }
    if (isGlobalAutoPaused(store)) {
      return fail(SENSITIVE_CARD_CODES.NOT_OWNER, 'global pause is active');
    }
    if (!isNonEmptyString(request.opKey)) {
      return fail(SENSITIVE_CARD_CODES.INVALID, 'opKey must be a non-empty string');
    }
    const entry = request.entry === undefined || request.entry === null ? 'curiosity' : request.entry;
    if (entry !== 'curiosity' && entry !== 'anchor') {
      // Same UNKNOWN_ENTRY contract as writeService.write(); nothing to stage.
      const result = writeService.write(request);
      return { ...(result ?? {}), ok: result?.ok === true, staged: false, card: null };
    }

    const classification = classifySensitivity(request);
    if (!classification.sensitive) {
      // Not sensitive: this service adds no gate; the normal write path runs.
      const result = writeService.write(request);
      return {
        ...(result ?? {}),
        ok: result?.ok === true,
        staged: false,
        card: null,
        classification,
      };
    }

    const now = nowIso();
    const gate = gateFor(request, entry, now);
    if (!gate.ok) {
      // A request that the normal write gate would reject never becomes a
      // card. Delegating preserves Appraisal archiving + exact gate codes.
      const result = writeService.write(request);
      return {
        ...(result ?? {}),
        ok: result?.ok === true,
        staged: false,
        card: null,
        classification,
      };
    }

    return runTransaction(() => stageExistingOrCreate(request, entry, classification, now));
  }

  /**
   * Core "find an existing card for this entry+opKey, or create one" routine.
   * Caller has already classified the request as sensitive (and for stageWrite,
   * checked the normal write gate). Must be called inside a transaction.
   */
  function stageExistingOrCreate(request, entry, classification, now) {
    const ownerId = requestOwnerId(request);
    const stageKey = stageKeyOf(entry, request.opKey, ownerId);
    // Normalise the request exactly once: the mapped am_record.sensitivity is
    // part of the stored write request (and of the idempotency payload used
    // later by writeService.commitStagedWrite). Both stageWrite() and
    // writeService's gate therefore hash the same shape.
    const sensitivity = sensitivityForRecord(classification.categories);
    const writeRequest = { ...request, entry, sensitivity };
    const requestHash = stableHash(writeRequest);
    const existing = findCardByStageKey(stageKey);
    if (existing) {
      if (existing.requestHash !== requestHash) {
        return fail(
          SENSITIVE_CARD_CODES.STALE,
          `opKey ${JSON.stringify(request.opKey)} was already staged with a different payload`,
        );
      }
      let card = existing;
      // Lazy TTL: a pending card whose time has passed becomes expired (and
      // its draft is scrubbed) before reporting its status.
      if (isDue(card, now)) card = expireCard(card, now);
      const pending = card.status === SENSITIVE_CARD_STATUS.PENDING;
      return {
        ok: true,
        staged: pending,
        deduped: true,
        pending,
        status: card.status,
        cardId: card.id,
        card: publicCard(card),
        classification: publicClassification(card),
      };
    }

    const cardId = nextId('scard');
    const preview = previewFor(request, entry, classification, sensitivity);
    const card = {
      id: cardId,
      status: SENSITIVE_CARD_STATUS.PENDING,
      entry,
      ownerId,
      sensitive: true,
      categories: [...classification.categories],
      sensitivity,
      reason: classification.reason,
      confidence: classification.confidence,
      source: classification.source,
      preview,
      writeRequest,
      draftHash: stableHash(preview),
      requestHash,
      stageKey,
      opKey: request.opKey,
      createdAt: now,
      updatedAt: now,
      expiresAt: toIsoTime(toEpochMs(now) + cardTtlMs),
      resolvedAt: null,
      resolvedBy: null,
      recordId: null,
      doNotMentionId: null,
    };
    writeCard(card);
    appendAudit({
      at: now,
      actor: 'provider',
      action: SENSITIVE_CARD_AUDIT.STAGED,
      objectId: cardId,
      note: `entry=${entry};categoryCount=${classification.categories.length};source=${classification.source};confidence=${classification.confidence}`,
      afterHash: card.draftHash,
    });
    return {
      ok: true,
      staged: true,
      deduped: false,
      pending: true,
      status: SENSITIVE_CARD_STATUS.PENDING,
      cardId,
      card: publicCard(card),
      classification,
    };
  }

  function stageWrite(request) {
    try {
      return stageInner(request);
    } catch (error) {
      return failureFromThrown(error);
    }
  }

  /**
   * Write-service integration seam (M1-07): stage an ALREADY-authorized,
   * gate-passing write request that write-service classified as sensitive.
   *
   * Unlike stageWrite(), this does not check owner:desk, does not re-run the
   * write gate and never falls back to writeService.write(); write-service
   * calls it only after its own permission / gate checks. Dedupe by
   * entry+opKey is the same as stageWrite. Returns the existing card's status
   * (pending / accepted / do_not_mention / do_not_remember / deleted /
   * expired) so the caller can decide: pending → return the pending result;
   * accepted/do_not_mention → replay the write result; dismissed/expired →
   * do not write.
   */
  function stageSensitive(request, entry = 'curiosity') {
    try {
      if (!isPlainObject(request)) {
        return fail(SENSITIVE_CARD_CODES.INVALID, 'request must be a plain object');
      }
      if (!isNonEmptyString(request.opKey)) {
        return fail(SENSITIVE_CARD_CODES.INVALID, 'opKey must be a non-empty string');
      }
      if (entry !== 'curiosity' && entry !== 'anchor') {
        return fail(SENSITIVE_CARD_CODES.INVALID, 'entry must be curiosity or anchor');
      }
      if (isGlobalAutoPaused(store)) {
        return fail(SENSITIVE_CARD_CODES.NOT_OWNER, 'global pause is active');
      }
      const classification = classifySensitivity(request);
      if (!classification.sensitive) {
        return fail(SENSITIVE_CARD_CODES.INVALID, 'stageSensitive requires a sensitive request');
      }
      const now = nowIso();
      return runTransaction(() => stageExistingOrCreate(request, entry, classification, now));
    } catch (error) {
      return failureFromThrown(error);
    }
  }

  // ---- resolve / four actions -------------------------------------------

  function normalizeAction(action) {
    if (typeof action !== 'string') return null;
    return ACTION_ALIASES.get(action) ?? null;
  }

  function writeFailure(writeResult) {
    const code = writeResult && typeof writeResult.code === 'string'
      ? writeResult.code
      : SENSITIVE_CARD_CODES.UNAVAILABLE;
    const detail = writeResult && typeof writeResult.detail === 'string'
      ? writeResult.detail
      : 'writeService.write() did not return a successful result';
    return { ok: false, code, detail };
  }

  function doNotMentionSource(by) {
    if (by === 'her') return 'her';
    if (by === 'safety') return 'safety';
    return 'owner';
  }

  function resolveInner(request) {
    if (!isPlainObject(request)) return fail(SENSITIVE_CARD_CODES.INVALID, 'request must be a plain object');
    if (!isOwnerRequest(request)) {
      return fail(SENSITIVE_CARD_CODES.NOT_OWNER, 'sensitive cards only accept owner:desk');
    }
    const action = normalizeAction(request.action);
    if (action === null) {
      return fail(
        SENSITIVE_CARD_CODES.INVALID,
        'action must be one of accept, doNotMention, doNotRemember, delete',
      );
    }
    const cardId = request.cardId;
    if (!isNonEmptyString(cardId)) return fail(SENSITIVE_CARD_CODES.INVALID, 'cardId must be a non-empty string');
    const by = request.by === undefined || request.by === null ? 'owner' : request.by;
    if (!BY_VALUES.includes(by)) {
      return fail(SENSITIVE_CARD_CODES.INVALID, `by must be one of ${BY_VALUES.join(', ')}`);
    }

    return runTransaction(() => {
      const now = nowIso();
      const card = readCard(cardId);
      if (!card) {
        return { ok: false, code: SENSITIVE_CARD_CODES.NOT_FOUND, cardId, detail: 'sensitive card not found' };
      }
      if (request.ownerId !== undefined && (card.ownerId ?? null) !== request.ownerId) {
        return {
          ok: false,
          code: SENSITIVE_CARD_CODES.NOT_OWNER,
          cardId,
          detail: 'sensitive card belongs to another owner',
        };
      }
      if (card.status !== SENSITIVE_CARD_STATUS.PENDING) {
        return {
          ok: false,
          code: SENSITIVE_CARD_CODES.CARD_SETTLED,
          cardId,
          status: card.status,
          card: publicCard(card),
          detail: `sensitive card is already ${card.status}`,
        };
      }
      const expired = expireIfDue(card, now);
      if (expired !== null) {
        return {
          ok: false,
          code: SENSITIVE_CARD_CODES.CARD_EXPIRED,
          cardId,
          status: expired.status,
          card: publicCard(expired),
          detail: 'sensitive card TTL expired before a choice was made',
        };
      }

      if (action === SENSITIVE_CARD_ACTIONS.DO_NOT_REMEMBER) {
        const settled = settle(card, {
          status: SENSITIVE_CARD_STATUS.DO_NOT_REMEMBER,
          now,
          by,
        });
        writeCard(settled);
        appendAudit({
          at: now,
          actor: auditActor(by),
          action: SENSITIVE_CARD_AUDIT.DO_NOT_REMEMBER,
          objectId: cardId,
      note: `entry=${card.entry};no_record_written`,
          beforeHash: card.draftHash ?? null,
        });
        return {
          ok: true,
          status: SENSITIVE_CARD_STATUS.DO_NOT_REMEMBER,
          cardId,
          card: publicCard(settled),
          recordId: null,
        };
      }

      if (action === SENSITIVE_CARD_ACTIONS.DELETE) {
        const settled = settle(card, {
          status: SENSITIVE_CARD_STATUS.DELETED,
          now,
          by,
        });
        writeCard(settled);
        appendAudit({
          at: now,
          actor: auditActor(by),
          action: SENSITIVE_CARD_AUDIT.DELETED,
          objectId: cardId,
      note: `entry=${card.entry};pending_draft_discarded`,
          beforeHash: card.draftHash ?? null,
        });
        return {
          ok: true,
          status: SENSITIVE_CARD_STATUS.DELETED,
          cardId,
          card: publicCard(settled),
          recordId: null,
        };
      }

      // accept / doNotMention both need the normal write gate. When writeService
      // exposes commitStagedWrite() (the M1-07 integration seam), that path
      // skips only the sensitive-card pre-check and still runs the normal
      // write gate / anchor gate / state validation / confidence / opKey.
      const commitWrite = typeof writeService.commitStagedWrite === 'function'
        ? writeService.commitStagedWrite.bind(writeService)
        : writeService.write.bind(writeService);
      const writeResult = commitWrite(card.writeRequest);
      if (!writeResult || writeResult.ok !== true) {
        const failure = writeFailure(writeResult);
        return {
          ...failure,
          cardId,
          status: SENSITIVE_CARD_STATUS.PENDING,
          card: publicCard(card),
          writeResult,
        };
      }
      const recordId = writeResult.recordId;
      if (!isNonEmptyString(recordId)) {
        return {
          ok: false,
          code: SENSITIVE_CARD_CODES.UNAVAILABLE,
          detail: 'writeService.write() succeeded without a recordId',
          cardId,
          status: SENSITIVE_CARD_STATUS.PENDING,
          card: publicCard(card),
          writeResult,
        };
      }
      const record = writeResult.record
        ?? (typeof store.getRecord === 'function' ? store.getRecord(recordId) : null);

      if (action === SENSITIVE_CARD_ACTIONS.ACCEPT) {
        const accepted = settle(card, {
          status: SENSITIVE_CARD_STATUS.ACCEPTED,
          now,
          by,
          recordId,
        });
        writeCard(accepted);
        appendAudit({
          at: now,
          actor: auditActor(by),
          action: SENSITIVE_CARD_AUDIT.ACCEPTED,
          objectId: cardId,
      note: `entry=${card.entry};recordId=${recordId};by=${by}`,
          afterHash: accepted.draftHash ?? null,
        });
        return {
          ok: true,
          status: SENSITIVE_CARD_STATUS.ACCEPTED,
          cardId,
          card: publicCard(accepted),
          recordId,
          record,
          writeResult,
        };
      }

      // doNotMention: keep the record but hard-filter it everywhere recall /
      // read / projection reads it. This is DoNotMention, NOT delete.
      const dnmId = nextId('dnm');
      const doNotMention = {
        id: dnmId,
        scope: OWNER_DESK,
        target: { kind: 'record', ref: recordId },
        source: doNotMentionSource(by),
        createdAt: now,
        expiresAt: null,
        state: 'active',
        revokedAt: null,
        updatedAt: now,
      };
      store.insertDoNotMention(doNotMention);
      const settled = settle(card, {
        status: SENSITIVE_CARD_STATUS.DO_NOT_MENTION,
        now,
        by,
        recordId,
        doNotMentionId: dnmId,
      });
      writeCard(settled);
      appendAudit({
        at: now,
        actor: auditActor(by),
        action: SENSITIVE_CARD_AUDIT.DO_NOT_MENTION,
        objectId: cardId,
      note: `entry=${card.entry};recordId=${recordId};doNotMentionId=${dnmId};by=${by}`,
        afterHash: settled.draftHash ?? null,
      });
      return {
        ok: true,
        status: SENSITIVE_CARD_STATUS.DO_NOT_MENTION,
        cardId,
        card: publicCard(settled),
        recordId,
        record,
        doNotMentionId: dnmId,
        doNotMention,
        writeResult,
      };
    });
  }

  function resolve(request) {
    try {
      return resolveInner(request);
    } catch (error) {
      return failureFromThrown(error);
    }
  }

  function cardAction(cardId, action, options = {}) {
    return resolve({ ...(isPlainObject(options) ? options : {}), cardId, action });
  }

  // ---- reads / maintenance ----------------------------------------------

  function getCard(cardId, options = {}) {
    try {
      const channel = isPlainObject(options) ? options.channelId : undefined;
      const ctxChannel = isPlainObject(options) && isPlainObject(options.context)
        ? options.context.channelId
        : undefined;
      const ownerId = isPlainObject(options) ? options.ownerId : undefined;
      if (channel !== undefined && channel !== OWNER_DESK) return null;
      if (ctxChannel !== undefined && ctxChannel !== OWNER_DESK) return null;
      return runTransaction(() => {
        let card = readCard(cardId);
        if (!card) return null;
        if (ownerId !== undefined && (card.ownerId ?? null) !== ownerId) return null;
        const expired = expireIfDue(card, nowIso());
        if (expired !== null) card = expired;
        return publicCard(card);
      });
    } catch {
      return null;
    }
  }

  /**
   * Internal write-service lookup: the card for this entry+opKey, if any.
   * Returns the public card (requestHash included) or null; lazy TTL applies.
   * Lets write-service detect "this opKey already has a card" BEFORE evaluating
   * the gate, so a same-key/same-payload retry replays the pending card instead
   * of being re-judged (and a same-key/different-payload call becomes STALE).
   */
  function getCardByStageKey(entry, opKey, ownerId = null) {
    try {
      if (entry !== 'curiosity' && entry !== 'anchor') return null;
      if (!isNonEmptyString(opKey)) return null;
      const owner = typeof ownerId === 'string' && ownerId.length > 0 ? ownerId : null;
      return runTransaction(() => {
        let card = findCardByStageKey(stageKeyOf(entry, opKey, owner));
        if (!card) return null;
        const expired = expireIfDue(card, nowIso());
        if (expired !== null) card = expired;
        return publicCard(card);
      });
    } catch {
      return null;
    }
  }

  function listCards(filter = {}) {
    try {
      const f = isPlainObject(filter) ? filter : {};
      const channel = f.channelId;
      const ctxChannel = isPlainObject(f.context) ? f.context.channelId : undefined;
      if (channel !== undefined && channel !== OWNER_DESK) return [];
      if (ctxChannel !== undefined && ctxChannel !== OWNER_DESK) return [];
      return runTransaction(() => {
        const now = nowIso();
        let cards = listStoredCards();
        if (f.ownerId !== undefined) {
          cards = cards.filter((card) => (card.ownerId ?? null) === f.ownerId);
        }
        for (let index = 0; index < cards.length; index += 1) {
          const card = cards[index];
          const expired = expireIfDue(card, now);
          if (expired !== null) cards[index] = expired;
        }
        if (f.status !== undefined) {
          const wanted = Array.isArray(f.status) ? f.status : [f.status];
          cards = cards.filter((card) => wanted.includes(card.status));
        }
        if (f.entry !== undefined) cards = cards.filter((card) => card.entry === f.entry);
        return cards.map(publicCard);
      });
    } catch {
      return [];
    }
  }

  function listPendingCards(options = {}) {
    return listCards({ ...(isPlainObject(options) ? options : {}), status: SENSITIVE_CARD_STATUS.PENDING });
  }

  function sweepExpired() {
    try {
      return runTransaction(() => {
        const now = nowIso();
        const cards = listStoredCards();
        const expiredIds = [];
        for (const card of cards) {
          if (isDue(card, now)) expiredIds.push(expireCard(card, now).id);
        }
        return { ok: true, expired: expiredIds, scanned: cards.length };
      });
    } catch (error) {
      return failureFromThrown(error);
    }
  }

  const service = {
    stageWrite,
    stageSensitive,
    resolve,
    getCard,
    getCardByStageKey,
    listCards,
    listPendingCards,
    sweepExpired,
    accept: (cardId, options) => cardAction(cardId, SENSITIVE_CARD_ACTIONS.ACCEPT, options),
    doNotMention: (cardId, options) => cardAction(cardId, SENSITIVE_CARD_ACTIONS.DO_NOT_MENTION, options),
    doNotRemember: (cardId, options) => cardAction(cardId, SENSITIVE_CARD_ACTIONS.DO_NOT_REMEMBER, options),
    delete: (cardId, options) => cardAction(cardId, SENSITIVE_CARD_ACTIONS.DELETE, options),
  };
  // snake_case aliases for the design vocabulary.
  service.stage = stageWrite;
  service.stage_write = stageWrite;
  service.stage_sensitive = stageSensitive;
  service.get_card_by_stage_key = getCardByStageKey;
  service.list_pending_cards = listPendingCards;
  service.sweep_expired = sweepExpired;
  service.do_not_mention = service.doNotMention;
  service.do_not_remember = service.doNotRemember;
  return service;
}

function failureFromThrown(error) {
  const code = error instanceof MemoryRuleError && typeof error.code === 'string'
    ? error.code
    : SENSITIVE_CARD_CODES.UNAVAILABLE;
  return {
    ok: false,
    code,
    detail: error && typeof error.message === 'string' ? error.message : String(error),
  };
}

/** Exposed for tests / report / future schema migration. */
export const SENSITIVE_CARD_STATUS_VALUES = STATUS_VALUES;
