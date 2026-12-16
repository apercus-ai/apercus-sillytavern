/**
 * Pure view models for the memory settings panel.
 *
 * No SillyTavern imports and no DOM. The panel renders these values and calls
 * the controller for writes; every function tolerates missing or malformed
 * stored data and never invents a connected/available state.
 */

export const CONFIG_LIMITS = Object.freeze({
    contextTokenBudget: Object.freeze({ min: 1024, max: 262144, default: 70000 }),
    requestTokenBudget: Object.freeze({ min: 1024, max: 262144, default: 65536 }),
    compressionTriggerRatio: Object.freeze({ exclusiveMin: 0, max: 1, default: 0.95 }),
    compressionTargetTokens: Object.freeze({ min: 1024, max: 262144, default: 45000 }),
    maxInjectMessages: Object.freeze({ min: 1, max: 32, default: 8 }),
    maxInjectTokens: Object.freeze({ min: 1, max: 32000, default: 3000 }),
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
            canDelete: true,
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

const RECALL_LABELS = Object.freeze({
    searching: '检索中',
    ready: '已就绪',
    empty: '无结果',
    timeout: '检索超时',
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
    } else {
        detail = '检索超时，没有可注入的原文。';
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

/**
 * Token line for the panel. `trigger` is contextTokenBudget × ratio.
 * @param {{current?: number, next?: number, trigger?: number}} input
 */
export function tokenView(input) {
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
