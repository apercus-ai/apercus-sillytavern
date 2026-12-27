/**
 * Pure view models for the memory settings panel.
 *
 * No SillyTavern imports and no DOM. The panel renders these values and calls
 * the controller for writes; every function tolerates missing or malformed
 * stored data and never invents a connected/available state.
 */

import { ROSTER_LIMITS, validateRoster, validateRosterCharacter } from './roster.mjs';
import { ANALYSIS_INTERVAL, STATE_CONFIG_SCHEMA, validateStateConfig } from './state-schema.mjs';
import { STATE_FAILURE_ERROR_THRESHOLD } from './state-analysis.mjs';
import { ENTRY_LIMITS, validateEntry } from './entry-schema.mjs';

export const CONFIG_LIMITS = Object.freeze({
    contextTokenBudget: Object.freeze({ min: 1024, max: 262144, default: 63000 }),
    requestTokenBudget: Object.freeze({ min: 1024, max: 262144, default: 70000 }),
    compressionTriggerRatio: Object.freeze({ exclusiveMin: 0, max: 1, default: 0.95 }),
    compressionTargetTokens: Object.freeze({ min: 1024, max: 262144, default: 40000 }),
    maxInjectMessages: Object.freeze({ min: 1, max: 32, default: 16 }),
    maxInjectTokens: Object.freeze({ min: 1, max: 32000, default: 24000 }),
    promptMaxLength: 12000,
});

export const CONFIG_FIELDS = Object.freeze([
    Object.freeze({ key: 'enabled', kind: 'boolean', label: '启用摘要' }),
    Object.freeze({ key: 'contextTokenBudget', kind: 'integer', label: '正文输入预算（token）' }),
    Object.freeze({ key: 'requestTokenBudget', kind: 'integer', label: '后台请求预算（token）' }),
    Object.freeze({ key: 'compressionTriggerRatio', kind: 'ratio', label: '触发比例' }),
    Object.freeze({ key: 'compressionTargetTokens', kind: 'integer', label: '压缩目标（token）' }),
    Object.freeze({ key: 'maxInjectMessages', kind: 'integer', label: '召回最多注入楼数' }),
    Object.freeze({ key: 'maxInjectTokens', kind: 'integer', label: '召回最多注入 token' }),
    Object.freeze({ key: 'prompt', kind: 'text', label: '摘要提示词' }),
]);

// The documented default summary prompt (`memory-retrieval.md` §3「默认摘要提示词（V1）」).
// It says what is worth remembering and how; the output schema travels with the
// request and is never part of this text.
export const DEFAULT_SUMMARY_PROMPT = [
    '你是互动叙事小说的剧情记忆压缩器。你的输出不会直接展示给玩家，也不会替代原文；它会被另一个检索模型用来判断哪些旧剧情与当前问题相关，然后由插件找回原文。因此摘要必须具体、自包含、便于语义检索。',
    '',
    '输入说明：',
    '- messages 是按时间顺序排列的剧情楼层，每条包含 messageid、role、text。',
    '- role 只区分 user / assistant，不代表具体角色名。用户消息可能包含用户的选择或行动，助手消息可能包含角色动作、对话或旁白。',
    '- existing_entities 是当前实体索引里的名称与别名（人物、物品、其他都带），用于保持一致。',
    '- profile_baseline 是摘要画像（`summaryProfile`）的 `text`，只影响摘要侧重点，不能补成剧情事实；为空时省略，不用分析画像顶替。',
    '',
    '输出结构由 SUMMARY_EVENT_SCHEMA 约束，你只需要决定每个字段写什么。',
    '',
    '事件切分：',
    '- 一个事件应当有明确的剧情动作、决定、揭示、冲突、关系变化或物品变化。',
    '- 同一事件的延续即使跨多条消息也应合并；出现明显转折、新目标、场景结束或无关段落时可以拆分。',
    '- 不要机械逐楼生成一条，也不要把无关内容硬合并。',
    '- 每条输入消息必须且只能归属于一个事件，不重不漏。',
    '',
    'messageids：',
    '- 填写这条事件实际覆盖的输入楼层。',
    '',
    's：',
    '- 用“谁 + 对谁/何物 + 做了什么 + 结果/新状态 + 谁知道或不知道 + 未决事项”来写，保持因果和事件顺序。',
    '- 摘要要像检索锚点：具体人名、物品名、组织名、动作和结果优先，少用代词，少写抒情。',
    '- 必须自包含，脱离上下文也能看懂；不要写“他继续之前的事”这类依赖前文的表达。',
    '- 保留人名、别名、物品名、数字、承诺或约定的原词；地点可以写进 s 帮助定位，但不要抽成地点实体。',
    '- 保留会影响后续剧情的事实，例如决定、约定、承诺、交易、揭示、冲突、伤势、物品归属、角色关系变化。',
    '- “知情状态”也是事实：谁知道了秘密、谁仍不知道、谁把某物交给了谁；原文明确写出时才记。',
    '- 只写本事件新发生或发生变化的事实；未变化的背景不要复述，但摘要仍须脱离上下文可读。',
    '- 只写原文明确发生的内容，不推断动机、心理或后续，不补背景，不把偏好基线当剧情事实。',
    '- 不写作者评价、写作建议、楼层号、token 或“本段摘要”等元话。',
    '- 不超过 200 字，使用原文的主要语言。',
    '',
    'entities：',
    '- 抽取这条事件里值得跨事件追踪的稳定对象，没有则为空数组；不要把所有名词都抽成实体。',
    '- character：人物、生物、AI、幽灵等稳定角色。',
    '- object：具体、可持续追踪的实体物品。',
    '- other：其他值得跨事件追踪的对象，例如组织、家族、特定概念。',
    '- 不抽地点、动作、情绪、时间或裸统称。',
    '- name 写正式名字，只写一个称呼；要加限定语就直接写进名字，如「铁匠王老板」，不用括号、顿号或斜杠。',
    '- aliases 写原文里对同一个对象的其他叫法：别称、昵称、头衔、译名、化名、伪装身份，一项一个，数量不限；只有当前原文里只指这一个角色的叫法才算，「老板」「大哥」这类谁都能叫的不算。没有就不写。',
    '- 人物名册里已有相同名字或别名时，复用统一叫法，不新建近名实体；无法确认是同一对象时不要强行合并。',
    '- 不为实体写 note 或描述，说明文字放在 s 里。',
    '',
    '摘要正反例：',
    '- 不好：“两人关系恶化，发生了冲突。” 这句话放在很多事件上都成立，找不回具体是哪一次。',
    '- 好：“Seraphina 发现用户拿走了旧钥匙，愤怒离开，并约定午夜在剧院门口对峙。” 人物、动作、结果和后续约定都具体。',
].join('\n');

const INTEGER_RE = /^\d+$/;
const RATIO_RE = /^(?:0?\.\d+|[01](?:\.\d+)?)$/;

function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseInteger(value) {
    const text = typeof value === 'number' ? String(value) : value;
    if (typeof text !== 'string' || !INTEGER_RE.test(text.trim())) return null;
    const number = Number(text.trim());
    return Number.isSafeInteger(number) ? number : null;
}

function parseRatio(value) {
    const text = typeof value === 'number' ? String(value) : value;
    if (typeof text !== 'string' || !RATIO_RE.test(text.trim())) return null;
    const number = Number(text.trim());
    return Number.isFinite(number) ? number : null;
}

/**
 * Initial form values: documented defaults, summary off, empty prompt.
 */
export function defaultConfigDraft() {
    return {
        enabled: false,
        prompt: '',
        contextTokenBudget: String(CONFIG_LIMITS.contextTokenBudget.default),
        requestTokenBudget: String(CONFIG_LIMITS.requestTokenBudget.default),
        compressionTriggerRatio: String(CONFIG_LIMITS.compressionTriggerRatio.default),
        compressionTargetTokens: String(CONFIG_LIMITS.compressionTargetTokens.default),
        maxInjectMessages: String(CONFIG_LIMITS.maxInjectMessages.default),
        maxInjectTokens: String(CONFIG_LIMITS.maxInjectTokens.default),
    };
}

/**
 * Form values for a stored summary config: the inverse of what
 * `validateConfigDraft` returns, so a config round-trips through the form
 * unchanged.
 *
 * @param {Object} config a validated stored config
 */
export function configDraftOf(config) {
    return {
        enabled: config.enabled,
        prompt: config.prompt,
        contextTokenBudget: String(config.contextTokenBudget),
        requestTokenBudget: String(config.requestTokenBudget),
        compressionTriggerRatio: String(config.compressionTriggerRatio),
        compressionTargetTokens: String(config.compressionTargetTokens),
        maxInjectMessages: String(config.maxInjectMessages),
        maxInjectTokens: String(config.maxInjectTokens),
    };
}

/**
 * Validate an edited config draft (form strings) against the documented
 * limits. Returns the exact config object on success, or per-field errors.
 *
 * @param {{enabled?: boolean|string, prompt?: string, [key: string]: unknown}} draft
 */
export function validateConfigDraft(draft) {
    if (!isPlainObject(draft)) return { ok: false, errors: [{ field: null, reason: 'draft_invalid' }] };
    const errors = [];
    const config = {};

    const enabled = draft.enabled;
    if (typeof enabled === 'boolean') {
        config.enabled = enabled;
    } else if (enabled === 'true' || enabled === 'false') {
        config.enabled = enabled === 'true';
    } else {
        errors.push({ field: 'enabled', reason: 'enabled_invalid' });
    }

    for (const key of ['contextTokenBudget', 'requestTokenBudget', 'compressionTargetTokens',
        'maxInjectMessages', 'maxInjectTokens']) {
        const limits = CONFIG_LIMITS[key];
        const parsed = parseInteger(draft[key]);
        if (parsed === null || parsed < limits.min || parsed > limits.max) {
            errors.push({ field: key, reason: `${key}_invalid` });
        } else {
            config[key] = parsed;
        }
    }

    const ratio = parseRatio(draft.compressionTriggerRatio);
    const ratioLimits = CONFIG_LIMITS.compressionTriggerRatio;
    if (ratio === null || ratio <= ratioLimits.exclusiveMin || ratio > ratioLimits.max) {
        errors.push({ field: 'compressionTriggerRatio', reason: 'compressionTriggerRatio_invalid' });
    } else {
        config.compressionTriggerRatio = ratio;
    }

    if (typeof draft.prompt !== 'string'
        || draft.prompt.trim().length === 0
        || draft.prompt.length > CONFIG_LIMITS.promptMaxLength) {
        errors.push({ field: 'prompt', reason: 'prompt_invalid' });
    } else {
        config.prompt = draft.prompt;
    }

    if (errors.length > 0) return { ok: false, errors };
    return { ok: true, config };
}

function integerRange(limits) {
    return `${limits.min}–${limits.max}`;
}

// What each validation reason tells the user to fix, and how.
const CONFIG_ERROR_TEXT = Object.freeze({
    draft_invalid: '设置内容无效',
    enabled_invalid: '「启用摘要」只能是开或关',
    contextTokenBudget_invalid: `正文输入预算要填 ${integerRange(CONFIG_LIMITS.contextTokenBudget)} 的整数`,
    requestTokenBudget_invalid: `后台请求预算要填 ${integerRange(CONFIG_LIMITS.requestTokenBudget)} 的整数`,
    compressionTriggerRatio_invalid: '触发比例要填大于 0、不超过 1 的数',
    compressionTargetTokens_invalid: `压缩目标要填 ${integerRange(CONFIG_LIMITS.compressionTargetTokens)} 的整数`,
    maxInjectMessages_invalid: `召回最多注入楼数要填 ${integerRange(CONFIG_LIMITS.maxInjectMessages)} 的整数`,
    maxInjectTokens_invalid: `召回最多注入 token 要填 ${integerRange(CONFIG_LIMITS.maxInjectTokens)} 的整数`,
    prompt_invalid: `摘要提示词不能为空，也不能超过 ${CONFIG_LIMITS.promptMaxLength} 字`,
});

/**
 * One sentence telling the user which summary settings to fix and how.
 * @param {Array<{field: string|null, reason: string}>} errors
 */
export function configErrorText(errors) {
    const list = Array.isArray(errors) ? errors : [];
    if (list.length === 0) return '设置没有改动，未保存。';
    return list.map((error) => CONFIG_ERROR_TEXT[error?.reason] ?? '内容无效').join('；') + '，未保存。';
}

const ENTRY_STATUS_LABELS = Object.freeze({
    ok: '有效',
    stale: '待重摘',
    orphan: '来源不明',
    unknown: '状态未知',
});

/**
 * Rows for the summary list. Invalid entries are counted, not rendered.
 * @param {unknown} memory stored `apercus_memory` value or null
 */
export function entriesView(memory) {
    const entries = isPlainObject(memory) && Array.isArray(memory.entries) ? memory.entries : [];
    const rows = [];
    let invalid = 0;
    const counts = { ok: 0, stale: 0, orphan: 0, unknown: 0 };

    for (const entry of entries) {
        if (!isPlainObject(entry) || typeof entry.id !== 'string' || entry.id.length === 0) {
            invalid += 1;
            continue;
        }
        const status = typeof entry.status === 'string' ? entry.status : 'unknown';
        const known = Object.hasOwn(ENTRY_STATUS_LABELS, status) ? status : 'unknown';
        counts[known] += 1;
        rows.push({
            id: entry.id,
            status: known,
            statusLabel: ENTRY_STATUS_LABELS[known],
            summary: typeof entry.s === 'string' ? entry.s : '',
            rev: Number.isInteger(entry.rev) ? entry.rev : null,
            sourceCount: Array.isArray(entry.sources) ? entry.sources.length : 0,
            canRetry: known === 'stale' || known === 'orphan',
            canUnhide: true,
        });
    }

    return {
        ok: true,
        rows,
        invalid,
        total: rows.length,
        counts,
    };
}

export const ENTRIES_PAGE_SIZE = 10;

/**
 * Full panel rows for one page of the summary list (`memory-retrieval.md`
 * §3.7). Kept separate from `entriesView` so the compact row shape stays
 * stable.
 *
 * @param {unknown} memory stored `apercus_memory` value or null
 * @param {{page?: number, pageSize?: number}} [options]
 */
export function entriesPanelView(memory, options = {}) {
    const entries = isPlainObject(memory) && Array.isArray(memory.entries) ? memory.entries : [];
    const pageSize = Number.isInteger(options?.pageSize) && options.pageSize > 0
        ? options.pageSize
        : ENTRIES_PAGE_SIZE;
    const rows = [];
    let invalid = 0;
    const counts = { ok: 0, stale: 0, orphan: 0, unknown: 0 };

    for (const entry of entries) {
        if (!isPlainObject(entry) || typeof entry.id !== 'string' || entry.id.length === 0) {
            invalid += 1;
            continue;
        }
        const status = typeof entry.status === 'string' ? entry.status : 'unknown';
        const known = Object.hasOwn(ENTRY_STATUS_LABELS, status) ? status : 'unknown';
        counts[known] += 1;
        const sources = Array.isArray(entry.sources)
            ? entry.sources.filter((source) => isPlainObject(source)).map((source) => ({
                messageid: source.messageid,
                role: source.role,
                hiddenByMemory: source.hiddenByMemory === true,
            }))
            : [];
        const entities = Array.isArray(entry.entities)
            ? entry.entities.filter((entity) => isPlainObject(entity))
            : [];
        rows.push({
            id: entry.id,
            batchId: Number.isInteger(entry.batchId) && entry.batchId >= 1 ? entry.batchId : null,
            status: known,
            statusLabel: ENTRY_STATUS_LABELS[known],
            summary: typeof entry.s === 'string' ? entry.s : '',
            rev: Number.isInteger(entry.rev) ? entry.rev : null,
            sourceCount: Array.isArray(entry.sources) ? entry.sources.length : 0,
            sources,
            entities,
            entityCount: entities.length,
            canRetry: known === 'stale' || known === 'orphan',
            canUnhide: true,
            canResummarize: Number.isInteger(entry.batchId) && entry.batchId >= 1,
        });
    }

    const total = rows.length;
    const pageCount = Math.max(1, Math.ceil(total / pageSize));
    const requested = Number.isInteger(options?.page) ? options.page : 1;
    const page = Math.min(Math.max(1, requested), pageCount);
    const start = (page - 1) * pageSize;
    return {
        ok: true,
        rows: rows.slice(start, start + pageSize),
        invalid,
        total,
        counts,
        page,
        pageCount,
        pageSize,
        hasPrev: page > 1,
        hasNext: page < pageCount,
    };
}

const EDIT_ERROR_TEXT = Object.freeze({
    rev_conflict: '摘要已被修改，请重新打开编辑',
    entities_json_invalid: '实体不是有效的 JSON 数组',
    entities_invalid: `实体必须是最多 ${ENTRY_LIMITS.entitiesMaxItems} 项的数组`,
    entry_summary_invalid: `摘要不能为空，且不超过 ${ENTRY_LIMITS.summaryMaxLength} 字`,
    entity_name_invalid: `实体名称不能为空、不超过 ${ENTRY_LIMITS.entityNameMaxLength} 字，且不能含并列叫法分隔符`,
    entity_type_invalid: '实体类型必须是 character、object 或 other',
    entity_alias_invalid: `实体别名不能为空、不超过 ${ENTRY_LIMITS.aliasMaxLength} 字且不能重复`,
    entity_aliases_invalid: '实体别名必须是字符串数组',
    entity_key_unknown: '实体含有不支持的字段',
    entity_invalid: '实体格式无效',
});

/**
 * Validate one panel edit of an Entry's editable fields (`s` / `entities`).
 * Reuses `validateEntry` so schema limits and system-field shape match the
 * shared write path. Returns a new Entry with `rev + 1`; nothing is mutated
 * and the caller writes only after this returns ok.
 *
 * @param {{
 *   entry: object,
 *   draft: {s?: unknown, entities?: unknown, entitiesText?: unknown},
 *   expectedRev?: number|null
 * }} input
 */
export function validateEntryEditDraft(input) {
    if (!isPlainObject(input) || !isPlainObject(input.entry) || !isPlainObject(input.draft)) {
        return { ok: false, errors: [{ field: null, reason: 'draft_invalid' }] };
    }
    const { entry, draft, expectedRev } = input;
    const baseChecked = validateEntry(entry);
    if (!baseChecked.ok) {
        return { ok: false, errors: [{ field: baseChecked.path || null, reason: baseChecked.reason }] };
    }
    if (expectedRev !== undefined && expectedRev !== null && entry.rev !== expectedRev) {
        return { ok: false, errors: [{ field: 'rev', reason: 'rev_conflict' }] };
    }
    const s = draft.s !== undefined ? draft.s : entry.s;
    let entities = draft.entities !== undefined ? draft.entities : draft.entitiesText;
    if (entities === undefined) entities = entry.entities;
    if (typeof entities === 'string') {
        const trimmed = entities.trim();
        if (trimmed.length === 0) {
            entities = [];
        } else {
            try {
                entities = JSON.parse(trimmed);
            } catch {
                return { ok: false, errors: [{ field: 'entities', reason: 'entities_json_invalid' }] };
            }
        }
    }
    if (typeof s !== 'string') {
        return { ok: false, errors: [{ field: 's', reason: 's_invalid' }] };
    }
    if (!Array.isArray(entities)) {
        return { ok: false, errors: [{ field: 'entities', reason: 'entities_invalid' }] };
    }
    const next = { ...entry, s, entities, rev: entry.rev + 1 };
    const checked = validateEntry(next);
    if (!checked.ok) {
        return {
            ok: false,
            errors: [{ field: checked.path || null, reason: checked.reason }],
        };
    }
    return { ok: true, entry: next };
}

/**
 * One Chinese sentence explaining why an Entry edit was not saved.
 * @param {Array<{field?: string|null, reason?: string}>} errors
 */
export function entryEditErrorText(errors) {
    const list = Array.isArray(errors) ? errors : [];
    if (list.length === 0) return '摘要编辑内容无效，未保存。';
    const parts = [];
    for (const error of list) {
        const reason = error && typeof error.reason === 'string' ? error.reason : '';
        let text = EDIT_ERROR_TEXT[reason];
        if (!text && reason === 's_invalid') text = '摘要必须是文本';
        if (!text && reason.startsWith('entity_')) text = '实体格式无效';
        if (!text) text = `字段 ${error?.field || '?'} 内容无效`;
        if (!parts.includes(text)) parts.push(text);
    }
    return `${parts.join('；')}，未保存。`;
}

/**
 * Read-only view of one Entry's source floors. Every source is included,
 * whether plugin-hidden or manually hidden by the user; nothing is filtered,
 * injected or mutated.
 *
 * @param {object} entry
 * @param {Array} chat live chat array
 */
export function entrySourceView(entry, chat) {
    if (!isPlainObject(entry) || !Array.isArray(entry.sources)) {
        return { ok: false, reason: 'entry_invalid', sources: [] };
    }
    if (!Array.isArray(chat)) return { ok: false, reason: 'chat_invalid', sources: [] };
    const sources = entry.sources.map((source) => {
        const messageid = isPlainObject(source) && Number.isInteger(source.messageid)
            ? source.messageid
            : null;
        const message = messageid !== null && messageid >= 0 ? chat[messageid] : null;
        const exists = isPlainObject(message);
        const hiddenByMemory = isPlainObject(source) && source.hiddenByMemory === true;
        const isSystem = exists && message.is_system === true;
        let role = isPlainObject(source) && typeof source.role === 'string' ? source.role : 'unknown';
        if (!isPlainObject(source) || typeof source.role !== 'string') {
            if (exists) role = message.is_user === true ? 'user' : 'assistant';
        }
        let text = '';
        if (exists) {
            if (typeof message.mes === 'string') text = message.mes;
            else if (typeof message.text === 'string') text = message.text;
        }
        return {
            messageid,
            role,
            exists,
            hiddenByMemory,
            isSystem,
            manuallyHidden: exists && isSystem && !hiddenByMemory,
            visible: exists && !isSystem,
            text,
        };
    });
    return { ok: true, sources };
}

/**
 * Whether the panel should offer "重试隐藏" for an Entry: status ok, every
 * source identity is valid, at least one source still carries
 * hiddenByMemory:false and is currently visible, and existing true flags are
 * preserved by the write path.
 *
 * @param {object} entry
 * @param {Array} chat live chat array
 */
export function canRetryHideEntry(entry, chat) {
    if (!isPlainObject(entry) || entry.status !== 'ok') return false;
    if (!Array.isArray(entry.sources) || entry.sources.length === 0) return false;
    if (!Array.isArray(chat)) return false;
    let falseVisible = false;
    for (const source of entry.sources) {
        if (!isPlainObject(source)) return false;
        if (!Number.isInteger(source.messageid) || source.messageid < 0) return false;
        if (typeof source.hash !== 'string' || source.hash.length === 0) return false;
        if (source.role !== 'user' && source.role !== 'assistant') return false;
        if (typeof source.hiddenByMemory !== 'boolean') return false;
        const message = chat[source.messageid];
        if (!isPlainObject(message)) return false;
        if (source.hiddenByMemory === true) {
            if (message.is_system !== true) return false;
            continue;
        }
        if (message.is_system !== true) falseVisible = true;
    }
    return falseVisible;
}

const FAILURE_KIND_LABELS = Object.freeze({
    request_failed: '请求失败',
    invalid_output: '输出无效',
});

/**
 * Rows for persisted `failures` records (`memory-retrieval.md` §3.4).
 * Invalid records are counted, not rendered.
 *
 * @param {unknown} memory stored `apercus_memory` value or null
 */
export function failuresView(memory) {
    const failures = isPlainObject(memory) && Array.isArray(memory.failures) ? memory.failures : [];
    const rows = [];
    let invalid = 0;
    for (const failure of failures) {
        if (!isPlainObject(failure)
            || typeof failure.id !== 'string'
            || failure.id.length === 0
            || !Array.isArray(failure.messageids)
            || !Array.isArray(failure.hashes)
            || failure.messageids.length === 0
            || failure.messageids.length !== failure.hashes.length
            || !failure.messageids.every((id) => Number.isInteger(id) && id >= 0)) {
            invalid += 1;
            continue;
        }
        const ids = [...failure.messageids].sort((left, right) => left - right);
        const kind = typeof failure.kind === 'string' ? failure.kind : 'unknown';
        rows.push({
            id: failure.id,
            kind,
            kindLabel: FAILURE_KIND_LABELS[kind] || '未知失败',
            messageids: ids,
            messageRange: `${ids[0]}–${ids[ids.length - 1]}`,
            at: Number.isInteger(failure.at) ? failure.at : null,
            canRetry: true,
        });
    }
    return { ok: true, rows, total: rows.length, invalid };
}

const RECALL_LABELS = Object.freeze({
    searching: '检索中',
    ready: '已就绪',
    empty: '无结果',
});

/**
 * @param {unknown} recall stored recall record or null
 */
export function recallView(recall) {
    if (recall === null || recall === undefined) {
        return { status: 'none', label: '无召回', detail: '', consumed: false };
    }
    if (!isPlainObject(recall) || !Object.hasOwn(RECALL_LABELS, recall.status)) {
        return { status: 'unknown', label: '召回状态未知', detail: '', consumed: false };
    }
    const consumed = recall.consumed === true;
    let detail = '';
    if (recall.status === 'searching') {
        detail = '搜索结束后，结果会在下一次用户消息时注入。';
    } else if (recall.status === 'ready') {
        detail = consumed ? '已注入，记录保留到本轮结束。' : '下一次用户消息会注入原文。';
    } else if (recall.status === 'empty') {
        detail = '没有可注入的原文。';
    }
    return { status: recall.status, label: RECALL_LABELS[recall.status], detail, consumed };
}

/**
 * @param {{failures?: unknown, remainingUnits?: number, lastCompression?: unknown}} input
 */
export function compressionView(input) {
    const failures = Array.isArray(input?.failures) ? input.failures.length : 0;
    if (failures > 0) {
        return { level: 'paused', text: `摘要已暂停：${failures} 条失败待重试。` };
    }
    const remaining = Number.isInteger(input?.remainingUnits) ? input.remainingUnits : 0;
    if (remaining > 0) {
        return { level: 'running', text: `本轮达到批次上限，剩余 ${remaining} 栋待下一次触发。` };
    }
    const last = input?.lastCompression;
    if (isPlainObject(last)) {
        if (Number.isInteger(last.fromMessageid) && Number.isInteger(last.toMessageid)) {
            return {
                level: 'idle',
                text: `上次压缩：第 ${last.fromMessageid}–${last.toMessageid} 楼。`,
            };
        }
    }
    return { level: 'idle', text: '尚无压缩记录。' };
}

function formatNumber(value) {
    return String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

function isInteger(value) {
    return Number.isInteger(value);
}

const ACCURACY_LABELS = Object.freeze({
    exact: '精确',
    approx: '近似',
    rough: '粗估',
});

function roundedPercent(value) {
    if (typeof value !== 'number' || !Number.isFinite(value)) return 0;
    return Math.max(0, Math.min(100, Math.round(value * 10) / 10));
}

function contextTokenizerId(view) {
    const candidates = [
        view?.official?.tokenizer,
        view?.local?.tokenizer,
        view?.actual?.tokenizer,
    ];
    for (const tokenizer of candidates) {
        if (isPlainObject(tokenizer) && typeof tokenizer.id === 'string' && tokenizer.id.length > 0) {
            return tokenizer.id;
        }
    }
    return null;
}

/**
 * View model for the plugin context meter (`ui/token/context-meter.mjs` getView).
 * All labels are plain Chinese; raw accuracy values stay available for tests.
 */
function contextMeterTokenView(input) {
    const status = typeof input.status === 'string' ? input.status : 'unavailable';
    const total = isInteger(input.total) && input.total >= 0 ? input.total : null;
    const budget = isInteger(input.budget) && input.budget > 0 ? input.budget : null;
    const remaining = total !== null && budget !== null ? budget - total : null;
    const percent = total !== null && budget !== null
        ? roundedPercent((total / budget) * 100)
        : null;
    const accuracy = typeof input.accuracy === 'string' ? input.accuracy : null;
    const accuracyLabel = accuracy ? (ACCURACY_LABELS[accuracy] || accuracy) : '未知';
    const level = ['normal', 'near', 'over'].includes(input.level) ? input.level : 'normal';

    const badgeByStatus = {
        actual: '实际 usage',
        official_preview: '官方预检',
        local_preview: '本地预览',
        unavailable: '计数不可用',
    };
    let badgeLabel = badgeByStatus[status] || '计数不可用';
    let stateText;
    if (status === 'unavailable' || total === null) {
        badgeLabel = '计数不可用';
        stateText = '上下文计数暂不可用；发送消息或重新打开面板后会重新计算。';
    } else if (status === 'actual') {
        stateText = input.basis === 'actual_anchor'
            ? '以上一轮真实 usage 为锚点，之后按本地增量预计。'
            : '显示上一轮真实 usage。';
    } else if (status === 'official_preview') {
        stateText = '官方预检：Gateway 完整请求计数，仅作预览，不代表本轮实际用量。';
    } else {
        stateText = '本地预览：尚未获得官方预检，数字仅供预算参考。';
    }

    const calibrationLabels = {
        idle: '',
        pending: '待校准',
        in_flight: '正在校准…',
        official: '已官方预检',
        backoff: '校准退避中，稍后自动重试',
        failed: '校准未成功，保留本地估算',
    };
    let calibrationLabel = calibrationLabels[input.calibrationStatus] || '';
    if (input.uncalibrated === true && status !== 'actual' && !calibrationLabel) {
        calibrationLabel = '待校准';
    }
    if (input.uncalibrated === true && status === 'actual' && calibrationLabel === '已官方预检') {
        calibrationLabel = '待校准';
    }
    if (input.uncalibrated === true && status !== 'actual' && calibrationLabel
        && !calibrationLabel.includes('待校准')) {
        calibrationLabel = `待校准 · ${calibrationLabel}`;
    }
    const accuracyText = `准确度：${accuracyLabel}`;
    const tokenizerId = contextTokenizerId(input);
    const metaParts = [accuracyText];
    if (tokenizerId) metaParts.push(`分词器 ${tokenizerId}`);
    if (calibrationLabel) metaParts.push(calibrationLabel);

    const sourceLabel = status === 'actual'
        ? (input.basis === 'actual_anchor' ? '真实 usage 锚定' : '真实 usage')
        : status === 'official_preview'
            ? '官方预检'
            : status === 'local_preview' ? '本地预览' : '不可用';

    const componentItems = Array.isArray(input.components)
        ? input.components.filter((item) => isPlainObject(item))
        : [];
    const breakdown = isPlainObject(input.breakdown) ? input.breakdown : null;
    const componentRows = [];
    let segments = [];
    const usedComponents = [];
    for (const item of componentItems) {
        if (!isInteger(item.tokens) || item.tokens < 0) continue;
        const label = typeof item.label === 'string' && item.label.length > 0
            ? item.label
            : (typeof item.id === 'string' ? item.id : '组件');
        usedComponents.push({ id: typeof item.id === 'string' ? item.id : label, label, tokens: item.tokens });
    }
    if (usedComponents.length > 0) {
        for (const item of usedComponents) {
            componentRows.push({
                id: item.id,
                label: item.label,
                tokens: item.tokens,
                value: formatNumber(item.tokens),
            });
        }
        segments = usedComponents.map((item) => ({
            key: item.id,
            label: item.label,
            tokens: item.tokens,
            widthPercent: total !== null && total > 0
                ? roundedPercent((item.tokens / total) * 100)
                : 0,
        }));
    } else if (breakdown) {
        const fallback = [
            ['fixedTokens', '固定注入'],
            ['historyTokens', '历史对话'],
            ['recallReserve', '召回预留'],
            ['draftTokens', '草稿预留'],
            ['framingTokens', '消息封装预留'],
        ];
        for (const [key, label] of fallback) {
            if (!isInteger(breakdown[key]) || breakdown[key] < 0) continue;
            componentRows.push({ id: key, label, tokens: breakdown[key], value: formatNumber(breakdown[key]) });
            segments.push({
                key,
                label,
                tokens: breakdown[key],
                widthPercent: total !== null && total > 0
                    ? roundedPercent((breakdown[key] / total) * 100)
                    : 0,
            });
        }
    }

    const hasValue = status !== 'unavailable' && total !== null;
    const totalText = hasValue ? formatNumber(total) : '未知';
    const budgetText = budget !== null ? formatNumber(budget) : '不可用';
    const remainingText = remaining !== null
        ? (remaining < 0 ? `超出 ${formatNumber(Math.abs(remaining))}` : formatNumber(remaining))
        : '未知';
    const summaryLabel = status === 'actual' && input.basis === 'actual_anchor' ? '预计' : '当前';
    const summaryText = hasValue
        ? `${summaryLabel} ${totalText} / 预算 ${budgetText} · 剩余 ${remainingText}`
        : `${summaryLabel} ${totalText} / 预算 ${budgetText}`;

    return {
        ok: hasValue,
        kind: 'context',
        status,
        level,
        total,
        budget,
        remaining,
        percent,
        accuracy,
        accuracyLabel,
        badgeLabel,
        badgeClass: `ag-token-badge ag-token-${status}`,
        sourceLabel,
        stateText,
        calibrationLabel,
        metaText: metaParts.join(' · '),
        summaryText,
        totalText,
        budgetText,
        remainingText,
        progressPercent: percent === null ? 0 : roundedPercent(Math.min(100, Math.max(0, percent))),
        segments,
        componentRows,
        tokenizerId,
        text: `${badgeLabel} · ${summaryText} · ${accuracyText}${calibrationLabel ? ` · ${calibrationLabel}` : ''}`,
    };
}

/**
 * Token line for the panel. Supports the legacy `{current,next,trigger}` shape
 * and the live context meter view from `ui/token/context-meter.mjs`.
 * `trigger` is contextTokenBudget × ratio.
 * @param {{current?: number, next?: number, trigger?: number}|object} input
 */
export function tokenView(input) {
    if (isPlainObject(input)
        && typeof input.status === 'string'
        && (input.status === 'unavailable'
            || Object.hasOwn(input, 'budget')
            || Object.hasOwn(input, 'breakdown')
            || Object.hasOwn(input, 'components'))) {
        return contextMeterTokenView(input);
    }
    const current = input?.current;
    const next = input?.next;
    const trigger = input?.trigger;
    for (const value of [current, next]) {
        if (!Number.isInteger(value) || value < 0) return { ok: false, text: '计数不可用。' };
    }
    // The trigger is contextTokenBudget × ratio, so it may be fractional.
    if (typeof trigger !== 'number' || !Number.isFinite(trigger) || trigger < 0) {
        return { ok: false, text: '计数不可用。' };
    }
    const roundedTrigger = Math.round(trigger);
    const level = next >= trigger ? 'over' : next >= trigger * 0.9 ? 'near' : 'normal';
    return {
        ok: true,
        kind: 'legacy',
        level,
        current,
        next,
        trigger,
        text: `当前 ${formatNumber(current)} · 下一条预计 ${formatNumber(next)} · 触发 ${formatNumber(roundedTrigger)}`,
    };
}

function formatDiffValue(value) {
    if (value === undefined) return '（无）';
    let text;
    try {
        text = JSON.stringify(value);
    } catch {
        text = '（无法显示）';
    }
    if (typeof text !== 'string') return '（无法显示）';
    return text.length > 120 ? `${text.slice(0, 117)}…` : text;
}

const DIFF_LABELS = Object.freeze({
    added: '+',
    removed: '-',
    changed: '~',
});

/**
 * Preview lines for the assistant's pending edits.
 * @param {unknown} diff result of diffJson
 */
export function assistantDiffView(diff) {
    if (!isPlainObject(diff) || diff.ok !== true || !Array.isArray(diff.changes)) {
        return { ok: false, lines: [], text: '没有可预览的变更。' };
    }
    const valid = diff.changes.filter((change) => (
        isPlainObject(change) && typeof change.path === 'string'
    ));
    if (valid.length !== diff.changes.length) {
        return { ok: false, lines: [], text: '没有可预览的变更。' };
    }
    const lines = valid.map((change) => {
        const sign = DIFF_LABELS[change.kind] ?? '?';
        const before = formatDiffValue(change.before);
        const after = formatDiffValue(change.after);
        const text = change.kind === 'added'
            ? `${change.path}：${after}`
            : change.kind === 'removed'
                ? `${change.path}：${before}`
                : `${change.path}：${before} → ${after}`;
        return { sign, path: change.path, text };
    });
    return {
        ok: true,
        lines,
        text: lines.length === 0 ? '没有变更。' : `${lines.length} 处变更`,
    };
}

/**
 * Rows for the roster list of the state panel. Invalid rows are counted, not
 * rendered; `ok` says whether the whole stored roster passes validation.
 * @param {unknown} characters stored `apercus_memory.characters`
 */
export function rosterView(characters) {
    const list = Array.isArray(characters) ? characters : [];
    const rows = [];
    const seen = new Set();
    for (const character of list) {
        const checked = validateRosterCharacter(character);
        if (!checked.ok || seen.has(character.id)) continue;
        seen.add(character.id);
        rows.push({
            id: character.id,
            name: character.name,
            aliases: [...(character.aliases ?? [])],
            alwaysInject: character.alwaysInject === true,
        });
    }
    return {
        ok: validateRoster(list).ok,
        rows,
        invalid: list.length - rows.length,
        total: rows.length,
    };
}

// The panel edits aliases in one text field; list punctuation separates them.
const ALIAS_SEPARATOR_RE = /[、，,；;／/|｜\n]+/;

// Returns the alias list, or null when the input is not a usable list. An
// empty field means no aliases; an empty item inside a list is an error.
function parseAliases(value) {
    if (typeof value === 'string' && value.trim() === '') return [];
    const parts = typeof value === 'string'
        ? value.split(ALIAS_SEPARATOR_RE)
        : (Array.isArray(value) ? value : null);
    if (!parts) return null;
    const aliases = [];
    for (const part of parts) {
        if (typeof part !== 'string') return null;
        const alias = part.trim();
        if (!alias) return null;
        aliases.push(alias);
    }
    return aliases;
}

/**
 * Validate an edited roster: the same characters in the same order, each with
 * possibly a new formal name, new aliases or another "always inject" tick.
 * Characters are not added, removed or re-identified here.
 *
 * @param {unknown} draft rows `{id, name, aliases: string|string[], alwaysInject}`
 * @param {unknown} original stored roster the draft was built from
 */
export function validateRosterDraft(draft, original) {
    if (!Array.isArray(draft)) return { ok: false, errors: [{ row: null, field: null, reason: 'draft_invalid' }] };
    if (!Array.isArray(original) || !validateRoster(original).ok || draft.length !== original.length) {
        return { ok: false, errors: [{ row: null, field: null, reason: 'draft_invalid' }] };
    }
    const characters = [];
    const errors = [];
    for (let index = 0; index < draft.length; index += 1) {
        const row = draft[index];
        if (!isPlainObject(row) || row.id !== original[index].id) {
            errors.push({ row: index, field: 'id', reason: 'roster_id_invalid' });
            continue;
        }
        const aliases = parseAliases(row.aliases);
        if (aliases === null) {
            errors.push({ row: index, field: 'aliases', reason: 'roster_alias_invalid' });
            continue;
        }
        const character = { id: row.id, name: row.name, aliases, alwaysInject: row.alwaysInject === true };
        const checked = validateRosterCharacter(character);
        if (!checked.ok) {
            errors.push({
                row: index,
                field: checked.path.replace(/^character\./, ''),
                reason: checked.reason,
            });
            continue;
        }
        characters.push(character);
    }
    // Every formal name and alias must still resolve to one character.
    if (characters.length === original.length) {
        const whole = validateRoster(characters);
        if (!whole.ok) {
            const match = /characters\[(\d+)\]/.exec(whole.path);
            errors.push({ row: match ? Number(match[1]) : null, field: 'name', reason: whole.reason });
        }
    }
    return errors.length > 0 ? { ok: false, errors } : { ok: true, characters };
}

/**
 * Form values for the state config: documented defaults.
 */
export function defaultStateConfigDraft() {
    const properties = STATE_CONFIG_SCHEMA.properties;
    return {
        enabled: true,
        maxCommit: String(properties.maxCommit.default),
        analysisInterval: String(properties.analysisInterval.default),
    };
}

/**
 * Validate an edited state config draft (form strings) and return the config
 * fields; `rev` is added by whoever writes.
 *
 * @param {{enabled?: boolean|string, maxCommit?: unknown, analysisInterval?: unknown}} draft
 */
export function validateStateConfigDraft(draft) {
    if (!isPlainObject(draft)) return { ok: false, errors: [{ field: null, reason: 'draft_invalid' }] };
    const errors = [];
    const config = {};
    const enabled = draft.enabled;
    if (typeof enabled === 'boolean') {
        config.enabled = enabled;
    } else if (enabled === 'true' || enabled === 'false') {
        config.enabled = enabled === 'true';
    } else {
        errors.push({ field: 'enabled', reason: 'enabled_invalid' });
    }
    const ranges = {
        maxCommit: [0, STATE_CONFIG_SCHEMA.properties.maxCommit.maximum],
        analysisInterval: [ANALYSIS_INTERVAL.min, ANALYSIS_INTERVAL.max],
    };
    for (const key of Object.keys(ranges)) {
        const parsed = parseInteger(draft[key]);
        if (parsed === null || parsed < ranges[key][0] || parsed > ranges[key][1]) {
            errors.push({ field: key, reason: `${key}_invalid` });
        } else {
            config[key] = parsed;
        }
    }
    if (errors.length > 0) return { ok: false, errors };
    // The shared validator has the last word.
    const checked = validateStateConfig({ ...config, rev: 1 });
    return checked.ok ? { ok: true, config } : { ok: false, errors: [checked] };
}

// What a run that sent nothing says about why, by the kind it stopped with.
const STATE_STOP_TEXT = Object.freeze({
    count_unavailable: '拿不到完整请求的计数，状态分析没运行。',
    over_budget: '要分析的内容超过了一次请求的预算，状态分析没运行。可以试试把分析间隔调小。',
    request_too_large: '这一段的内容超过了记忆后台请求的上限，状态分析没运行。可以试试把分析间隔调小。',
});
// Why a failed state analysis stopped, by the kind the run failed with. A
// failure is shown at once and retried only by the user.
export const STATE_FAILURE_TEXT = Object.freeze({
    request_failed: '状态分析请求没成功（网络错误或网关暂时不可用），这次没有写回。点「立即分析」重试。',
    invalid_output: '模型这次的分析输出不合格，重发一次仍不合格，没有写回。点「立即分析」重试。',
});
// Said for any other failure kind.
const STATE_FAILURE_FALLBACK_TEXT = '状态分析没成功，没有写回。点「立即分析」重试。';
// Said after the progress line while the last run that analyzed something was
// admitted on an approximate count.
export const STATE_ESTIMATED_TEXT = '按估算计数。';

// The mismatch is reported; the user decides what to do about it.
export const STATE_MISMATCH_TEXT = '上次分析到的楼层和记录对不上（可能删过楼、编辑过或切换过回复），下次会从那一楼重新读。';
// The same, said by a run that did re-read from that floor.
export const STATE_MISMATCH_DONE_TEXT = '上次分析到的楼层和记录对不上（可能删过楼、编辑过或切换过回复），已从那一楼重新分析。';

/**
 * Line for the state panel about automatic analysis: why the last run that
 * sent nothing stopped (`lastKind`), why the last analysis failed (`lastFailure`,
 * shown at once and retried only by the user), the count fallback after
 * `STATE_FAILURE_ERROR_THRESHOLD` failures, and the last analyzed floor.
 * `mismatch` is a separate line for a run that re-read a floor no longer
 * matching the recorded progress. `estimated` adds a note when the last run
 * that analyzed something was counted approximately.
 * @param {{status?: {running?: boolean, consecutiveFailures?: number}, progress?: unknown,
 *          lastKind?: string|null, lastFailure?: string|null,
 *          progressMismatch?: boolean, estimated?: boolean}} input
 */
export function stateAnalysisView(input) {
    const status = isPlainObject(input?.status) ? input.status : {};
    if (status.running === true) return { level: 'running', text: '状态分析进行中。', mismatch: '' };
    const progress = input?.progress;
    const progressLine = (isPlainObject(progress) && Number.isInteger(progress.messageid)
        ? `已分析到第 ${progress.messageid} 楼。`
        : '尚未分析。') + (input?.estimated === true ? STATE_ESTIMATED_TEXT : '');
    const failures = Number.isInteger(status.consecutiveFailures) ? status.consecutiveFailures : 0;
    let view;
    if (typeof input?.lastKind === 'string' && Object.hasOwn(STATE_STOP_TEXT, input.lastKind)) {
        view = { level: 'unavailable', text: `${STATE_STOP_TEXT[input.lastKind]}${progressLine}` };
    } else if (typeof input?.lastFailure === 'string' && input.lastFailure.length > 0) {
        const reason = Object.hasOwn(STATE_FAILURE_TEXT, input.lastFailure)
            ? STATE_FAILURE_TEXT[input.lastFailure]
            : STATE_FAILURE_FALLBACK_TEXT;
        const count = failures >= 2 ? `已连续失败 ${failures} 次。` : '';
        view = { level: 'error', text: `${count}${reason}${progressLine}` };
    } else if (failures >= STATE_FAILURE_ERROR_THRESHOLD) {
        view = {
            level: 'error',
            text: `状态分析已连续失败 ${failures} 次。点「立即分析」重试。${progressLine}`,
        };
    } else {
        view = { level: 'idle', text: progressLine };
    }
    return { ...view, mismatch: input?.progressMismatch === true ? STATE_MISMATCH_TEXT : '' };
}

const ROSTER_ERROR_TEXT = Object.freeze({
    roster_id_invalid: '这一行和原来的人物对不上',
    roster_name_invalid: `正式名只能填 ${ROSTER_LIMITS.nameMinLength}–${ROSTER_LIMITS.nameMaxLength} 字的一个名字`,
    roster_alias_invalid: `别称每条 ${ROSTER_LIMITS.aliasMinLength}–${ROSTER_LIMITS.nameMaxLength} 字，多个用顿号分开，不能留空`,
    roster_alias_duplicate: '别称和正式名或另一条别称重复了',
    roster_name_conflict: '正式名或别称和别的人物重复了',
});

/**
 * One sentence telling the user which roster rows to fix and how.
 * @param {Array<{row: number|null, field?: string|null, reason: string}>} errors
 */
export function rosterErrorText(errors) {
    const list = Array.isArray(errors) ? errors : [];
    if (list.length === 0) return '名册没有改动，未保存。';
    return list.map((error) => {
        if (!Number.isInteger(error?.row)) return '名册和存着的人物对不上';
        return `第 ${error.row + 1} 行：${ROSTER_ERROR_TEXT[error.reason] ?? '内容无效'}`;
    }).join('；') + '，未保存。';
}
