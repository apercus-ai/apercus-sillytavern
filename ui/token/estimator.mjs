/**
 * Memory-1 token estimation interface (`docs/memory-retrieval.md` §5.6,
 * `docs/api/api.md` memory-1).
 *
 * Pure ESM with no SillyTavern imports, no persistence and no network code of
 * its own: the gateway channel is injected as `countGateway`. This is the only
 * counting interface the memory module uses; callers decide whether a `rough`
 * result is good enough for their budget gate (§5.5).
 */

import { stripRecallTags } from '../memory/tag-codec.mjs';

export const BYTES_TOKENIZER = Object.freeze({
    id: 'bytes-3.35',
    family: 'bytes',
    encoding: 'utf-8',
    version: '1',
});
export const BYTES_PER_TOKEN = 3.35;
export const DEFAULT_DRAFT_TOKENS = 512;

const UTF8_ENCODER = new TextEncoder();
const IGNORE_SYMBOL = Symbol.for('ignore');
const SOURCES = Object.freeze(['auto', 'gateway', 'bytes']);
const ACCURACIES = Object.freeze(['exact', 'approx', 'rough']);
const ADMITTED_COMPONENT_ACCURACIES = Object.freeze(['exact', 'approx']);
const TOKENIZER_KEYS = Object.freeze(['id', 'family', 'encoding', 'version']);

// Limits mirror the `/memory/count` request contract (plugin-3.4).
const MESSAGES_MAX = 64;
const CONTENT_MAX = 1000000;
const CONTENT_TOTAL_MAX = 2000000;
const TOOL_CALLS_MAX = 16;
const TOOL_CALL_ID_MAX = 128;
const TOOL_CALL_NAME_MAX = 128;
const TOOL_CALL_ARGUMENTS_MAX = 131072;
const TOOLS_MAX = 8;
const TOOL_MAX_CHARS = 32768;
const TOOL_CHOICE_NAME_MAX = 128;
const RESPONSE_FORMAT_MAX = 65536;
const MODEL_MAX = 512;

function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonNegativeInteger(value) {
    return Number.isInteger(value) && value >= 0;
}

function hasExactKeys(value, keys) {
    const own = Object.keys(value);
    return own.length === keys.length && keys.every((key) => Object.prototype.hasOwnProperty.call(value, key));
}

function serializedCharCount(value) {
    try {
        const serialized = JSON.stringify(value);
        return typeof serialized === 'string' ? serialized.length : null;
    } catch {
        return null;
    }
}

function utf8ByteLength(text) {
    return UTF8_ENCODER.encode(text).length;
}

function tokensForBytes(bytes) {
    return bytes === 0 ? 0 : Math.ceil(bytes / BYTES_PER_TOKEN);
}

/**
 * UTF-8 bytes of the recall-tag-stripped text divided by 3.35, rounded up.
 * Empty (or tag-only) text is zero tokens.
 * @param {string} text
 */
export function bytesTokenCount(text) {
    if (typeof text !== 'string') throw new TypeError('text must be a string');
    const stripped = stripRecallTags(text);
    if (stripped.length === 0) return 0;
    return tokensForBytes(utf8ByteLength(stripped));
}

function normalizeModel(model) {
    if (typeof model !== 'string' || model.length === 0 || model.length > MODEL_MAX) {
        return { ok: false, model: typeof model === 'string' ? model : '' };
    }
    return { ok: true, model };
}

function normalizeSource(source) {
    if (source === undefined) return 'auto';
    return SOURCES.includes(source) ? source : null;
}

function normalizeTokenizer(tokenizer) {
    const normalized = {};
    for (const key of TOKENIZER_KEYS) {
        normalized[key] = typeof tokenizer[key] === 'string' ? tokenizer[key] : '';
    }
    return normalized;
}

function unavailable(model, reason) {
    return { status: 'unavailable', model, reason };
}

function validateToolCalls(raw) {
    if (!Array.isArray(raw) || raw.length < 1 || raw.length > TOOL_CALLS_MAX) return false;
    for (const call of raw) {
        if (!isPlainObject(call) || !hasExactKeys(call, ['id', 'type', 'function'])) return false;
        if (typeof call.id !== 'string' || call.id.length < 1 || call.id.length > TOOL_CALL_ID_MAX) return false;
        if (call.type !== 'function') return false;
        const fn = call.function;
        if (!isPlainObject(fn) || !hasExactKeys(fn, ['name', 'arguments'])) return false;
        if (typeof fn.name !== 'string' || fn.name.length < 1 || fn.name.length > TOOL_CALL_NAME_MAX) return false;
        if (typeof fn.arguments !== 'string' || fn.arguments.length > TOOL_CALL_ARGUMENTS_MAX) return false;
    }
    return true;
}

// Request view `{messages, tools?, tool_choice?, response_format?}` with the
// same whitelist and limits as `/memory/count`.
function validateRequestView(request) {
    if (!isPlainObject(request)) return false;
    const allowedTop = ['messages', 'tools', 'tool_choice', 'response_format'];
    if (!Object.keys(request).every((key) => allowedTop.includes(key))) return false;
    const messages = request.messages;
    if (!Array.isArray(messages) || messages.length < 1 || messages.length > MESSAGES_MAX) return false;

    let total = 0;
    for (const item of messages) {
        if (!isPlainObject(item)) return false;
        const role = item.role;
        if (role !== 'system' && role !== 'user' && role !== 'assistant' && role !== 'tool') return false;
        const allowedItemKeys = role === 'assistant'
            ? ['role', 'content', 'tool_calls']
            : role === 'tool'
                ? ['role', 'content', 'tool_call_id']
                : ['role', 'content'];
        if (!Object.keys(item).every((key) => allowedItemKeys.includes(key))) return false;

        const hasContent = Object.prototype.hasOwnProperty.call(item, 'content');
        if (hasContent && (typeof item.content !== 'string' || item.content.length > CONTENT_MAX)) return false;
        if (role === 'assistant') {
            const hasToolCalls = Object.prototype.hasOwnProperty.call(item, 'tool_calls');
            if (hasToolCalls && !validateToolCalls(item.tool_calls)) return false;
            if (!hasToolCalls && (!hasContent || item.content.length === 0)) return false;
            if (hasContent) total += item.content.length;
        } else {
            if (!hasContent || item.content.length === 0) return false;
            total += item.content.length;
            if (role === 'tool') {
                if (!Object.prototype.hasOwnProperty.call(item, 'tool_call_id')) return false;
                const toolCallId = item.tool_call_id;
                if (typeof toolCallId !== 'string'
                    || toolCallId.length < 1
                    || toolCallId.length > TOOL_CALL_ID_MAX) return false;
            }
        }
    }
    if (total > CONTENT_TOTAL_MAX) return false;

    if (Object.prototype.hasOwnProperty.call(request, 'tools')) {
        const tools = request.tools;
        if (!Array.isArray(tools) || tools.length < 1 || tools.length > TOOLS_MAX) return false;
        for (const tool of tools) {
            if (!isPlainObject(tool)) return false;
            const length = serializedCharCount(tool);
            if (length === null || length > TOOL_MAX_CHARS) return false;
        }
    }
    if (Object.prototype.hasOwnProperty.call(request, 'tool_choice')) {
        if (!Object.prototype.hasOwnProperty.call(request, 'tools')) return false;
        const toolChoice = request.tool_choice;
        if (typeof toolChoice === 'string') {
            if (toolChoice !== 'auto' && toolChoice !== 'none' && toolChoice !== 'required') return false;
        } else if (isPlainObject(toolChoice) && hasExactKeys(toolChoice, ['type', 'function'])) {
            const fn = toolChoice.function;
            if (toolChoice.type !== 'function'
                || !isPlainObject(fn)
                || !hasExactKeys(fn, ['name'])
                || typeof fn.name !== 'string'
                || fn.name.length < 1
                || fn.name.length > TOOL_CHOICE_NAME_MAX) return false;
        } else {
            return false;
        }
    }
    if (Object.prototype.hasOwnProperty.call(request, 'response_format')) {
        const responseFormat = request.response_format;
        if (!isPlainObject(responseFormat)) return false;
        const length = serializedCharCount(responseFormat);
        if (length === null || length > RESPONSE_FORMAT_MAX) return false;
    }
    return true;
}

// Byte sum of the request text for the `bytes` fallback: message content,
// tool_call arguments/name, and serialized tools / tool_choice / response_format.
function requestByteLength(request) {
    let bytes = 0;
    for (const message of request.messages) {
        if (typeof message.content === 'string') {
            bytes += utf8ByteLength(stripRecallTags(message.content));
        }
        if (Array.isArray(message.tool_calls)) {
            for (const call of message.tool_calls) {
                bytes += utf8ByteLength(call.function.name);
                bytes += utf8ByteLength(call.function.arguments);
            }
        }
    }
    if (Object.prototype.hasOwnProperty.call(request, 'tools')) {
        bytes += utf8ByteLength(JSON.stringify(request.tools));
    }
    if (Object.prototype.hasOwnProperty.call(request, 'tool_choice')) {
        bytes += utf8ByteLength(JSON.stringify(request.tool_choice));
    }
    if (Object.prototype.hasOwnProperty.call(request, 'response_format')) {
        bytes += utf8ByteLength(JSON.stringify(request.response_format));
    }
    return bytes;
}

function bytesRequestResult(model, request) {
    return {
        status: 'ok',
        model,
        total: tokensForBytes(requestByteLength(request)),
        accuracy: 'rough',
        tokenizer: BYTES_TOKENIZER,
        countedBy: 'bytes',
        scope: 'request',
    };
}

function normalizeGatewayCount(result, model) {
    if (!isPlainObject(result)) return { ok: false, reason: 'count_invalid_response' };
    if (result.status === 'unavailable') {
        return {
            ok: false,
            reason: typeof result.reason === 'string' && result.reason.length > 0
                ? result.reason
                : 'count_invalid_response',
        };
    }
    if (result.status !== 'ok') return { ok: false, reason: 'count_invalid_response' };
    if (!Number.isInteger(result.total) || result.total < 0) {
        return { ok: false, reason: 'count_invalid_response' };
    }
    if (!ACCURACIES.includes(result.accuracy)) return { ok: false, reason: 'count_invalid_response' };
    if (result.scope !== 'request') return { ok: false, reason: 'scope_unavailable' };
    if (typeof result.countedBy !== 'string') {
        return { ok: false, reason: 'count_invalid_response' };
    }
    if (!isPlainObject(result.tokenizer)) return { ok: false, reason: 'count_invalid_response' };

    const normalized = {
        status: 'ok',
        model,
        total: result.total,
        accuracy: result.accuracy,
        tokenizer: normalizeTokenizer(result.tokenizer),
        countedBy: result.countedBy,
        scope: 'request',
    };
    if (result.bound === 'upper') normalized.bound = 'upper';
    if (result.converted === true) normalized.converted = true;
    return { ok: true, value: normalized };
}

function validateMessageViews(messages) {
    if (!Array.isArray(messages)) return null;
    const seen = new Set();
    for (const message of messages) {
        if (!isPlainObject(message)) return null;
        if (!isNonNegativeInteger(message.messageid)) return null;
        if (seen.has(message.messageid)) return null;
        seen.add(message.messageid);
        if (typeof message.text !== 'string') return null;
        if (message.is_system !== undefined && typeof message.is_system !== 'boolean') return null;
        if (message.role !== undefined && typeof message.role !== 'string') return null;
        if (message.extra !== undefined && message.extra !== null && !isPlainObject(message.extra)) return null;
    }
    return messages;
}

function countViews(messages) {
    const counts = new Map();
    let total = 0;
    for (const message of messages) {
        const count = bytesTokenCount(message.text);
        counts.set(message.messageid, count);
        total += count;
    }
    return { counts, total };
}

function draftTokens(draft) {
    if (draft === null || draft === undefined || draft === '') {
        return { ok: true, tokens: DEFAULT_DRAFT_TOKENS };
    }
    if (Array.isArray(draft)) {
        if (draft.length === 0) return { ok: true, tokens: DEFAULT_DRAFT_TOKENS };
        const texts = [];
        for (const item of draft) {
            if (typeof item === 'string') {
                texts.push(item);
                continue;
            }
            if (!isPlainObject(item) || typeof item.text !== 'string') {
                return { ok: false, reason: 'draft_invalid' };
            }
            if (item.messageid !== undefined && !isNonNegativeInteger(item.messageid)) {
                return { ok: false, reason: 'draft_invalid' };
            }
            if (item.is_system !== undefined && typeof item.is_system !== 'boolean') {
                return { ok: false, reason: 'draft_invalid' };
            }
            if (item.extra !== undefined && item.extra !== null && !isPlainObject(item.extra)) {
                return { ok: false, reason: 'draft_invalid' };
            }
            texts.push(item.text);
        }
        let bytes = 0;
        for (const text of texts) bytes += utf8ByteLength(stripRecallTags(text));
        return { ok: true, tokens: tokensForBytes(bytes) };
    }
    if (typeof draft === 'string') {
        return { ok: true, tokens: tokensForBytes(utf8ByteLength(stripRecallTags(draft))) };
    }
    return { ok: false, reason: 'draft_invalid' };
}

/**
 * @param {{ countGateway?: (request: object) => (object|Promise<object>) }} [deps]
 */
export function createTokenEstimator(deps) {
    const countGateway = deps && typeof deps.countGateway === 'function' ? deps.countGateway : null;

    async function countRequestTokens(request, options) {
        const rawOptions = isPlainObject(options) ? options : {};
        // The final request view may carry its own `model` (§5.6); it wins over
        // the option and is never forwarded as a separate request-view field.
        let view = request;
        let modelInput = rawOptions.model;
        if (isPlainObject(request) && Object.prototype.hasOwnProperty.call(request, 'model')) {
            modelInput = request.model;
            const { model: _model, ...rest } = request;
            view = rest;
        }
        const modelInfo = normalizeModel(modelInput);
        if (!modelInfo.ok) return unavailable(modelInfo.model, 'model_unavailable');
        const model = modelInfo.model;
        const source = normalizeSource(rawOptions.source);
        if (source === null) return unavailable(model, 'source_invalid');
        if (!validateRequestView(view)) return unavailable(model, 'request_invalid');

        if (source === 'bytes') return bytesRequestResult(model, view);

        let gatewayResult;
        let gatewayFailed = !countGateway;
        if (countGateway) {
            try {
                gatewayResult = await countGateway({ model, ...view });
            } catch {
                gatewayFailed = true;
            }
        }
        const normalized = gatewayFailed
            ? { ok: false, reason: 'gateway_unavailable' }
            : normalizeGatewayCount(gatewayResult, model);
        if (normalized.ok) return normalized.value;
        if (source === 'gateway') return unavailable(model, normalized.reason);
        return bytesRequestResult(model, view);
    }

    function countMessageTokens(messages, options) {
        const rawOptions = isPlainObject(options) ? options : {};
        const modelInfo = normalizeModel(rawOptions.model);
        if (!modelInfo.ok) return unavailable(modelInfo.model, 'model_unavailable');
        const model = modelInfo.model;
        const source = normalizeSource(rawOptions.source);
        if (source === null) return unavailable(model, 'source_invalid');
        const checked = validateMessageViews(messages);
        if (!checked) return unavailable(model, 'messages_invalid');
        // Current Gateway precheck only provides `scope:'request'`.
        if (source === 'gateway') return unavailable(model, 'scope_unavailable');
        const { counts, total } = countViews(checked);
        return {
            status: 'ok',
            model,
            counts,
            total,
            accuracy: 'rough',
            tokenizer: BYTES_TOKENIZER,
            countedBy: 'bytes',
            scope: 'message_text',
        };
    }

    function estimateVisibleStoryTokens(messages, options) {
        const rawOptions = isPlainObject(options) ? options : {};
        const modelInfo = normalizeModel(rawOptions.model);
        if (!modelInfo.ok) return unavailable(modelInfo.model, 'model_unavailable');
        const model = modelInfo.model;
        const source = normalizeSource(rawOptions.source);
        if (source === null) return unavailable(model, 'source_invalid');
        const checked = validateMessageViews(messages);
        if (!checked) return unavailable(model, 'messages_invalid');
        if (source === 'gateway') return unavailable(model, 'scope_unavailable');
        const visible = checked.filter((message) => (
            message.is_system !== true
            && message.role !== 'tool'
            && !(message.extra && message.extra[IGNORE_SYMBOL])
        ));
        const { total } = countViews(visible);
        return {
            status: 'ok',
            model,
            total,
            accuracy: 'rough',
            tokenizer: BYTES_TOKENIZER,
            countedBy: 'bytes',
            scope: 'visible_story',
        };
    }

    function estimateNextRequestTokens(input) {
        const raw = isPlainObject(input) ? input : {};
        const modelInfo = normalizeModel(raw.model);
        if (!modelInfo.ok) return unavailable(modelInfo.model, 'model_unavailable');
        const model = modelInfo.model;
        const source = normalizeSource(raw.source);
        if (source === null) return unavailable(model, 'source_invalid');
        if (!isNonNegativeInteger(raw.fixedTokens)) return unavailable(model, 'fixedTokens_invalid');
        if (!isNonNegativeInteger(raw.recallReserve)) return unavailable(model, 'recallReserve_invalid');
        const fixedTokensAccuracy = raw.fixedTokensAccuracy === undefined ? 'rough' : raw.fixedTokensAccuracy;
        if (!ACCURACIES.includes(fixedTokensAccuracy)) return unavailable(model, 'accuracy_invalid');

        const draft = draftTokens(raw.draft);
        if (!draft.ok) return unavailable(model, draft.reason);

        const history = estimateVisibleStoryTokens(raw.messages, { model, source });
        if (history.status !== 'ok') return unavailable(model, history.reason);

        const total = raw.fixedTokens + history.total + raw.recallReserve + draft.tokens;
        const bothAdmitted = ADMITTED_COMPONENT_ACCURACIES.includes(fixedTokensAccuracy)
            && ADMITTED_COMPONENT_ACCURACIES.includes(history.accuracy);
        const countedBy = fixedTokensAccuracy !== 'rough' && history.countedBy === 'gateway'
            ? 'gateway'
            : 'bytes';
        return {
            status: 'ok',
            model,
            total,
            breakdown: {
                fixedTokens: raw.fixedTokens,
                historyTokens: history.total,
                recallReserve: raw.recallReserve,
                draftTokens: draft.tokens,
            },
            accuracy: bothAdmitted ? 'approx' : 'rough',
            componentAccuracy: {
                fixedTokens: fixedTokensAccuracy,
                historyTokens: history.accuracy,
            },
            countedBy,
            scope: 'next_request_estimate',
        };
    }

    return {
        countMessageTokens,
        countRequestTokens,
        estimateVisibleStoryTokens,
        estimateNextRequestTokens,
    };
}
