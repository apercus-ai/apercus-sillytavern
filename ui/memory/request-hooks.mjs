/**
 * Network hooks of the memory modules: count the assembled request through the
 * memory-1 estimator (`ui/token/estimator.mjs`), then send it. Both go through
 * the plugin's own fixed routes (`POST /memory/count`, `POST /memory/chat`;
 * plugin-3.4 / plugin-3.5) with the model the caller selects. Nothing here
 * reads SillyTavern or stores anything, and no hook rejects: one that cannot
 * get what it needs answers "unavailable" or "failed", and the runner decides
 * what that means.
 */

import { createTokenEstimator } from '../token/estimator.mjs';

const ACCURACY_VALUES = ['exact', 'approx', 'rough'];
const CHAT_TASKS = ['state', 'summary', 'profile'];

function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function nestedError(result) {
    if (!isPlainObject(result)) return null;
    if (isPlainObject(result.json) && isPlainObject(result.json.error)) return result.json.error;
    return isPlainObject(result.error) ? result.error : null;
}

// The transport's own error code (timeout, network_error, not_connected,
// rate_limited...). Diagnostics only: the runner never looks at it.
function transportReason(result) {
    const error = nestedError(result);
    return error && typeof error.code === 'string' ? error.code : 'request_failed';
}

/**
 * @param {{
 *   request: (path: string, options: object) => Promise<object>,
 *   currentModel: () => (string|null),
 *   onLoginInvalid?: (result: object) => (void|Promise<void>),
 *   localTokenizer?: { countTexts: (texts: string[]) => any, tokenizer?: object },
 * }} deps
 */
export function createMemoryRequestHooks(deps) {
    if (!isPlainObject(deps) || typeof deps.request !== 'function' || typeof deps.currentModel !== 'function') {
        throw new TypeError('deps must provide request(path, options) and currentModel()');
    }
    const onLoginInvalid = typeof deps.onLoginInvalid === 'function' ? deps.onLoginInvalid : () => {};

    async function post(path, body) {
        try {
            // No plugin-set timeout (contract v0.6): Infinity leaves the request
            // without a timer or AbortController, same as /plan.
            return await deps.request(path, { method: 'POST', body, timeoutMs: Infinity });
        } catch {
            return { ok: false, status: 0, json: null, error: { code: 'network_error' } };
        }
    }

    async function notifyLoginInvalid(result) {
        try {
            await onLoginInvalid(result);
        } catch {
            // 处置失败不改变本次结果：这次请求仍然是失败的。
        }
    }

    // Gateway source for the memory-1 estimator: POST /memory/count with the
    // final request view, projecting the plugin's answer to the estimator's
    // accepted shape. Unavailable answers and transport failures become
    // `{status:'unavailable', reason}`; Gateway failures never fall back to
    // bytes, and `auto` no longer calls Gateway.
    async function countGateway(body) {
        const result = await post('/memory/count', JSON.stringify(body));
        if (!isPlainObject(result) || result.ok !== true) {
            await notifyLoginInvalid(result);
            return { status: 'unavailable', reason: transportReason(result) };
        }
        if (!isPlainObject(result.json)) {
            return { status: 'unavailable', reason: 'count_invalid_response' };
        }
        const count = result.json;
        if (count.status !== 'ok' || !Number.isInteger(count.total) || count.total < 0) {
            return {
                status: 'unavailable',
                reason: typeof count.reason === 'string' ? count.reason : 'count_invalid_response',
            };
        }
        if (!ACCURACY_VALUES.includes(count.accuracy) || count.scope !== 'request') {
            return { status: 'unavailable', reason: 'count_invalid_response' };
        }
        const projected = {
            status: 'ok',
            total: count.total,
            accuracy: count.accuracy,
            scope: 'request',
            tokenizer: isPlainObject(count.tokenizer) ? count.tokenizer : {},
        };
        if (typeof count.countedBy === 'string' && count.countedBy.length > 0) {
            projected.countedBy = count.countedBy;
        }
        if (count.bound === 'upper') projected.bound = 'upper';
        if (count.converted === true) projected.converted = true;
        return projected;
    }

    const estimator = createTokenEstimator({
        countGateway,
        localTokenizer: deps.localTokenizer,
        lastRequestStore: deps.lastRequestStore,
        getLastRequestSnapshot: deps.getLastRequestSnapshot,
    });

    // The final request view may carry `model` (§5.6): request.model wins over
    // options.model and currentModel; otherwise options.model, then currentModel.
    function resolveModel(request, options) {
        for (const source of [request, options]) {
            if (isPlainObject(source) && Object.prototype.hasOwnProperty.call(source, 'model')) {
                const model = source.model;
                return typeof model === 'string' && model.length > 0 && model.length <= 512 ? model : null;
            }
        }
        const model = deps.currentModel();
        return typeof model === 'string' && model.length > 0 && model.length <= 512 ? model : null;
    }

    // The memory-1 count interface. A missing model or malformed request answers
    // `request_unavailable` without sending anything (the runner relies on this).
    async function countRequestTokens(request, options) {
        if (!isPlainObject(request) || !Array.isArray(request.messages)) {
            return { status: 'unavailable', reason: 'request_unavailable' };
        }
        const model = resolveModel(request, options);
        if (model === null) {
            return { status: 'unavailable', reason: 'request_unavailable' };
        }
        // Background admission (summary/search/state/profile) needs the
        // Gateway full-request count, so this hook keeps gateway as its
        // default; callers may still explicitly pick auto/local/bytes/actual.
        const source = isPlainObject(options) && options.source !== undefined ? options.source : 'gateway';
        const result = await estimator.countRequestTokens(request, { model, source });
        if (result.status === 'ok') return result;
        if (result.reason === 'request_invalid' || result.reason === 'model_unavailable') {
            return { status: 'unavailable', reason: 'request_unavailable' };
        }
        return { status: 'unavailable', reason: result.reason };
    }

    // POST /memory/chat with the fixed task and optional response_format.
    async function requestChat(request, options) {
        const opts = isPlainObject(options) ? options : {};
        const task = opts.task === undefined ? 'state' : opts.task;
        const responseFormat = opts.responseFormat;
        if (!CHAT_TASKS.includes(task)) {
            return { ok: false, kind: 'request_unavailable' };
        }
        if (responseFormat && (task !== 'summary' || !isPlainObject(responseFormat))) {
            return { ok: false, kind: 'request_unavailable' };
        }
        if (!isPlainObject(request) || !Array.isArray(request.messages)) {
            return { ok: false, kind: 'request_unavailable' };
        }
        const model = resolveModel(request, opts);
        if (model === null) {
            return { ok: false, kind: 'request_unavailable' };
        }
        const body = {
            model,
            messages: request.messages,
            task,
            ...(responseFormat ? { response_format: responseFormat } : {}),
        };
        const result = await post('/memory/chat', JSON.stringify(body));
        if (!isPlainObject(result) || result.ok !== true) {
            await notifyLoginInvalid(result);
            return { ok: false, kind: 'request_failed', reason: transportReason(result) };
        }
        if (!isPlainObject(result.json) || typeof result.json.text !== 'string') {
            return { ok: false, kind: 'response_invalid' };
        }
        return { ok: true, text: result.json.text };
    }

    async function requestAnalysis(request) {
        return requestChat(request, { task: 'state' });
    }

    return { countRequestTokens, requestChat, requestAnalysis, estimator };
}
