/**
 * The two network hooks of the analysis runner (`state-analysis.mjs`): count the
 * assembled request, then send it. Both go through the plugin's own fixed routes
 * (`POST /memory/count`, `POST /memory/chat`; plugin-3.4 / plugin-3.5) with the
 * model the caller selects. Nothing here reads SillyTavern or stores anything,
 * and no hook rejects: one that cannot get what it needs answers "unavailable"
 * or "failed", and the runner decides what that means.
 */

const ACCURACY_VALUES = ['exact', 'approx', 'rough'];
// The server tries each call twice with a 60s / 15s budget and may refresh the
// key in between; the browser waits a little longer than that.
const COUNT_TIMEOUT_MS = 45000;
const CHAT_TIMEOUT_MS = 150000;
// No model or no messages: there is nothing to send, so nothing is sent.
const NOTHING_TO_SEND = Symbol('nothing-to-send');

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
 *   timeouts?: { count?: number, chat?: number },
 * }} deps
 */
export function createMemoryRequestHooks(deps) {
    if (!isPlainObject(deps) || typeof deps.request !== 'function' || typeof deps.currentModel !== 'function') {
        throw new TypeError('deps must provide request(path, options) and currentModel()');
    }
    const onLoginInvalid = typeof deps.onLoginInvalid === 'function' ? deps.onLoginInvalid : () => {};
    const timeouts = isPlainObject(deps.timeouts) ? deps.timeouts : {};
    const countTimeoutMs = timeouts.count ?? COUNT_TIMEOUT_MS;
    const chatTimeoutMs = timeouts.chat ?? CHAT_TIMEOUT_MS;

    // One body for both calls: what was counted is exactly what gets sent.
    function bodyFor(request) {
        const model = deps.currentModel();
        if (typeof model !== 'string' || model.length === 0) return null;
        if (!isPlainObject(request) || !Array.isArray(request.messages)) return null;
        return JSON.stringify({ model, messages: request.messages });
    }

    async function post(path, request, timeoutMs) {
        const body = bodyFor(request);
        if (body === null) return NOTHING_TO_SEND;
        try {
            return await deps.request(path, { method: 'POST', body, timeoutMs });
        } catch {
            return { ok: false, status: 0, json: null, error: { code: 'network_error' } };
        }
    }

    // {status:'ok', total, accuracy, scope, countedBy, tokenizer, bound?, converted?}
    // or {status:'unavailable', reason}. Values the server should never send fall
    // to the conservative side rather than being trusted.
    async function countRequestTokens(request) {
        const result = await post('/memory/count', request, countTimeoutMs);
        if (result === NOTHING_TO_SEND) return { status: 'unavailable', reason: 'request_unavailable' };
        if (!isPlainObject(result) || result.ok !== true) {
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
        const projected = {
            status: 'ok',
            total: count.total,
            accuracy: ACCURACY_VALUES.includes(count.accuracy) ? count.accuracy : 'rough',
            scope: count.scope === 'request' ? 'request' : 'text',
            countedBy: typeof count.countedBy === 'string' ? count.countedBy : 'unknown',
            tokenizer: isPlainObject(count.tokenizer) ? count.tokenizer : {},
        };
        if (count.bound === 'upper' || count.bound === 'lower') projected.bound = count.bound;
        if (count.converted === true) projected.converted = true;
        return projected;
    }

    async function requestAnalysis(request) {
        const result = await post('/memory/chat', request, chatTimeoutMs);
        if (result === NOTHING_TO_SEND) return { ok: false, kind: 'request_unavailable' };
        if (!isPlainObject(result) || result.ok !== true) {
            try {
                await onLoginInvalid(result);
            } catch {
                // 处置失败不改变本次结果：这次请求仍然是失败的。
            }
            return { ok: false, kind: 'request_failed', reason: transportReason(result) };
        }
        if (!isPlainObject(result.json) || typeof result.json.text !== 'string') {
            return { ok: false, kind: 'response_invalid' };
        }
        return { ok: true, text: result.json.text };
    }

    return { countRequestTokens, requestAnalysis };
}
