/**
 * Summary and analysis profiles (`long-term-state.md` §6).
 *
 * Both profiles live under the single `extension_settings.apercus_state_profile`
 * key. Reading and writing are pure over the settings object handed in: nothing
 * here imports SillyTavern, persists settings or calls a model. Profile learning
 * takes its count and chat hooks from the caller, like the summary runner.
 */

import { validateProfiles } from './state-schema.mjs';

export const PROFILE_TEXT_MAX = 12000;

const PROFILE_OUTPUT_RESERVE = 16384;
const PROFILE_SCOPES = Object.freeze({
    summary: 'summaryProfile',
    analysis: 'analysisProfile',
});

const PROFILE_LEARN_PROMPT = [
    '你是互动叙事插件的画像整理器。用户在画像编辑器里手动修改了这份画像并点击了「应用并学习」。',
    '请阅读旧画像（before）、用户手动保存的新画像（after）与字段级差异（diff），推断用户对这条通道的偏好、习惯和之前总结不到位的地方，整理成这份画像新的文本。',
    '',
    '规则：',
    '- 只处理当前这一份画像，不涉及另一份画像，也不要引入剧情内容或编造用户没有表达的要求。',
    '- 保留用户明确写出的偏好和原有仍然有效的内容，表达要清晰、可执行。',
    '- 只输出新的画像纯文本；不要输出代码围栏（```），不要解释、标题前缀或前后缀。',
    `- 新画像不超过 ${PROFILE_TEXT_MAX} 字。`,
].join('\n');

function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonNegativeInteger(value) {
    return Number.isInteger(value) && value >= 0;
}

function isPositiveInteger(value) {
    return Number.isInteger(value) && value >= 1;
}

function profileKey(scope) {
    return PROFILE_SCOPES[scope];
}

function cloneProfile(profile) {
    return { text: profile.text, locked: profile.locked, updatedAt: profile.updatedAt };
}

async function callSafely(hook, ...args) {
    try {
        return await hook(...args);
    } catch {
        return undefined;
    }
}

/**
 * Fresh default settings: two empty, unlocked profiles at revision time 0.
 */
export function createDefaultProfileSettings() {
    return {
        schema: 1,
        summaryProfile: { text: '', locked: false, updatedAt: 0 },
        analysisProfile: { text: '', locked: false, updatedAt: 0 },
    };
}

/**
 * Strict container validation (`PROFILE_SCHEMA`): exact keys, schema 1, both
 * profiles with exact `text` / `locked` / `updatedAt` shapes and limits.
 */
export function validateProfileSettings(value) {
    const checked = validateProfiles(value);
    return checked.ok ? { ok: true } : { ok: false, reason: checked.reason };
}

function readSettings(extensionSettings) {
    if (extensionSettings === undefined) {
        return { ok: true, settings: createDefaultProfileSettings(), existed: false };
    }
    if (!isPlainObject(extensionSettings)) {
        return { ok: false, reason: 'settings_invalid' };
    }
    const stored = extensionSettings.apercus_state_profile;
    if (stored === undefined) {
        return { ok: true, settings: createDefaultProfileSettings(), existed: false };
    }
    const checked = validateProfileSettings(stored);
    if (!checked.ok) return checked;
    return { ok: true, settings: stored, existed: true };
}

/**
 * Read one profile from `extension_settings.apercus_state_profile`. Missing
 * settings read as the defaults without creating or mutating anything.
 *
 * @param {object|undefined} extensionSettings
 * @param {'summary'|'analysis'} scope
 */
export function readProfile(extensionSettings, scope) {
    const key = profileKey(scope);
    if (!key) return { ok: false, reason: 'scope_invalid' };
    const read = readSettings(extensionSettings);
    if (!read.ok) return read;
    return { ok: true, profile: cloneProfile(read.settings[key]), settings: read.settings };
}

/**
 * Write one profile's text. The caller names the `updatedAt` it read; a
 * mismatch is a conflict and writes nothing. `updatedAt` moves to
 * `max(now, old + 1)`; the other profile and `locked` are untouched. Inputs are
 * never mutated.
 *
 * @param {object|undefined} extensionSettings
 * @param {'summary'|'analysis'} scope
 * @param {{text: string, expectedUpdatedAt: number, now?: number}} input
 */
export function writeProfile(extensionSettings, scope, input) {
    const key = profileKey(scope);
    if (!key) return { ok: false, reason: 'scope_invalid' };
    if (!isPlainObject(input)) return { ok: false, reason: 'input_invalid' };
    const { text, expectedUpdatedAt, now = Date.now() } = input;
    if (typeof text !== 'string' || text.length > PROFILE_TEXT_MAX) {
        return { ok: false, reason: 'profile_text_invalid' };
    }
    if (!isNonNegativeInteger(now)) return { ok: false, reason: 'now_invalid' };
    const read = readSettings(extensionSettings);
    if (!read.ok) return read;
    const old = read.settings[key];
    if (old.updatedAt !== expectedUpdatedAt) return { ok: false, reason: 'conflict' };

    const nextProfile = {
        text,
        locked: old.locked,
        updatedAt: Math.max(now, old.updatedAt + 1),
    };
    const settings = {
        schema: 1,
        summaryProfile: scope === 'summary'
            ? cloneProfile(nextProfile)
            : cloneProfile(read.settings.summaryProfile),
        analysisProfile: scope === 'analysis'
            ? cloneProfile(nextProfile)
            : cloneProfile(read.settings.analysisProfile),
    };
    const checked = validateProfileSettings(settings);
    if (!checked.ok) return checked;
    return { ok: true, settings, profile: cloneProfile(nextProfile) };
}

/**
 * Build the `POST /memory/chat` (`task:'profile'`) request for one profile's
 * learning pass. The user payload carries only this profile's old/new text and
 * its field-level diff; no story or other profile is included.
 *
 * @param {{scope: 'summary'|'analysis', before: string, after: string}} input
 */
export function buildProfileLearnRequest(input) {
    if (!isPlainObject(input)) return { ok: false, reason: 'input_invalid' };
    const { scope, before, after } = input;
    if (!profileKey(scope)) return { ok: false, reason: 'scope_invalid' };
    if (typeof before !== 'string') return { ok: false, reason: 'before_invalid' };
    if (typeof after !== 'string') return { ok: false, reason: 'after_invalid' };
    const diff = before === after
        ? []
        : [{ path: 'text', kind: 'changed', before, after }];
    return {
        ok: true,
        request: {
            messages: [
                { role: 'system', content: PROFILE_LEARN_PROMPT },
                { role: 'user', content: JSON.stringify({ scope, before, after, diff }) },
            ],
        },
    };
}

/**
 * Validate a profile-learning answer: trimmed plain text, non-empty, at most
 * `PROFILE_TEXT_MAX` characters and not wrapped in a code fence.
 */
export function parseProfileLearnOutput(text) {
    if (typeof text !== 'string') return { ok: false, kind: 'invalid_output' };
    const trimmed = text.trim();
    if (trimmed.length === 0 || trimmed.length > PROFILE_TEXT_MAX) {
        return { ok: false, kind: 'invalid_output' };
    }
    if (trimmed.startsWith('```') || trimmed.endsWith('```')) {
        return { ok: false, kind: 'invalid_output' };
    }
    return { ok: true, text: trimmed };
}

function admittedCount(count) {
    if (!isPlainObject(count) || count.status !== 'ok' || count.scope !== 'request') return false;
    if (!isNonNegativeInteger(count.total)) return false;
    if (count.accuracy === 'exact') return true;
    return count.accuracy === 'approx' && count.bound === 'upper';
}

/**
 * Run one profile-learning request: count the final request, admit it under
 * `requestTokenBudget` with the 16384 output reserve, send once, parse the
 * plain-text answer. No retry.
 *
 * @param {{
 *   scope: 'summary'|'analysis',
 *   before: string,
 *   after: string,
 *   model: string,
 *   requestTokenBudget: number,
 *   countRequestTokens: (request: {model: string, messages: Array}) => Promise<object>,
 *   requestChat: (request: {model: string, messages: Array}, meta: {task: 'profile'}) => Promise<{ok: true, text: string}|{ok: false, kind: string}>,
 *   outputReserve?: number
 * }} input
 */
export async function runProfileLearn(input) {
    if (!isPlainObject(input)) return { ok: false, kind: 'request_invalid' };
    const outputReserve = input.outputReserve === undefined
        ? PROFILE_OUTPUT_RESERVE
        : input.outputReserve;
    if (!isNonNegativeInteger(outputReserve)) return { ok: false, kind: 'request_invalid' };
    if (typeof input.model !== 'string' || input.model.trim().length === 0) {
        return { ok: false, kind: 'request_invalid', reason: 'model_invalid' };
    }
    if (typeof input.countRequestTokens !== 'function' || typeof input.requestChat !== 'function') {
        return { ok: false, kind: 'request_invalid', reason: 'hooks_invalid' };
    }
    // Missing or invalid budget is "no budget": neither count nor send.
    if (!isPositiveInteger(input.requestTokenBudget)) {
        return { ok: false, kind: 'count_unavailable' };
    }
    const built = buildProfileLearnRequest({
        scope: input.scope,
        before: input.before,
        after: input.after,
    });
    if (!built.ok) return { ok: false, kind: 'request_invalid', reason: built.reason };

    const requestView = { model: input.model, ...built.request };
    const count = await callSafely(input.countRequestTokens, requestView);
    if (!admittedCount(count)) return { ok: false, kind: 'count_unavailable' };
    if (count.total + outputReserve > input.requestTokenBudget) {
        return { ok: false, kind: 'over_budget' };
    }

    const response = await callSafely(input.requestChat, requestView, { task: 'profile' });
    if (!response || response.ok !== true || typeof response.text !== 'string') {
        const kind = typeof response?.kind === 'string' && response.kind.length > 0
            ? response.kind
            : 'request_failed';
        return { ok: false, kind };
    }
    const parsed = parseProfileLearnOutput(response.text);
    if (!parsed.ok) return { ok: false, kind: 'invalid_output' };
    return { ok: true, text: parsed.text };
}
