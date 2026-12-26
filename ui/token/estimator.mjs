/**
 * Memory-1 token estimation interface (`docs/memory-retrieval.md` §5.2–5.8,
 * `docs/api/api.md` memory-1).
 *
 * Pure ESM with no SillyTavern imports, no persistence and no network code of
 * its own: the gateway channel is injected as `countGateway` and the local
 * tokenizer as `localTokenizer` (defaults to the lazy Web Worker client).
 * Sources: auto/local (vendored o200k_base), gateway (/memory/count proxy),
 * bytes (explicit diagnostic fallback) and actual (in-memory trusted usage
 * anchor only). This is the only counting interface the memory module uses;
 * callers decide whether an accuracy is good enough for their budget gate
 * (§5.5).
 */

import { stripRecallTags } from '../memory/tag-codec.mjs';
import {
    LOCAL_TOKENIZER,
    isConfirmedO200kModel,
    sameTokenizer,
    tokenizerHasExactKeys,
} from './model-assets.mjs';
import {
    buildMessageCountCacheKey,
    createMessageCountCache,
} from './count-cache.mjs';
import {
    DEFAULT_DRAFT_TOKENS,
    normalizeDraft,
    isVisibleStoryMessage,
} from './context-composer.mjs';
import {
    countTextsWith,
    getDefaultTokenizerClient,
} from './tokenizer-engine.mjs';
import { deriveFixedTokens } from './budget.mjs';

export { LOCAL_TOKENIZER, DEFAULT_DRAFT_TOKENS };

export const BYTES_TOKENIZER = Object.freeze({
    id: 'bytes-3.35',
    family: 'bytes',
    encoding: 'utf-8',
    version: '1',
});
export const BYTES_PER_TOKEN = 3.35;

const UTF8_ENCODER = new TextEncoder();

const SOURCES = Object.freeze(['auto', 'local', 'gateway', 'bytes', 'actual']);
const ACCURACIES = Object.freeze(['exact', 'approx', 'rough']);
const ADMITTED_COMPONENT_ACCURACIES = Object.freeze(['exact', 'approx']);
const TOKENIZER_KEYS = Object.freeze(['id', 'family', 'encoding', 'version']);

// Limits mirror the `/memory/count` request contract (plugin-3.4). No fixed
// message count limit: content totals are bounded instead.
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

function isNonEmptyString(value) {
    return typeof value === 'string' && value.length > 0;
}

function isRevisionValue(value) {
    return isNonNegativeInteger(value) || isNonEmptyString(value);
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
    if (!Array.isArray(messages) || messages.length < 1) return false;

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
        source: 'bytes',
        total: tokensForBytes(requestByteLength(request)),
        accuracy: 'rough',
        tokenizer: BYTES_TOKENIZER,
        scope: 'request',
    };
}

function localRequestPieces(request) {
    const pieces = [];
    for (const message of request.messages) {
        if (typeof message.content === 'string') {
            pieces.push(stripRecallTags(message.content));
        }
        if (Array.isArray(message.tool_calls)) {
            for (const call of message.tool_calls) {
                pieces.push(call.function.name);
                pieces.push(call.function.arguments);
            }
        }
    }
    if (Object.prototype.hasOwnProperty.call(request, 'tools')) {
        pieces.push(JSON.stringify(request.tools));
    }
    if (Object.prototype.hasOwnProperty.call(request, 'tool_choice')) {
        pieces.push(JSON.stringify(request.tool_choice));
    }
    if (Object.prototype.hasOwnProperty.call(request, 'response_format')) {
        pieces.push(JSON.stringify(request.response_format));
    }
    return pieces;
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
    if (!isPlainObject(result.tokenizer)) return { ok: false, reason: 'count_invalid_response' };

    const normalized = {
        status: 'ok',
        model,
        source: 'gateway',
        total: result.total,
        accuracy: result.accuracy,
        tokenizer: normalizeTokenizer(result.tokenizer),
        scope: 'request',
    };
    if (Object.prototype.hasOwnProperty.call(result, 'countedBy')) {
        if (typeof result.countedBy !== 'string' || result.countedBy.length === 0) {
            return { ok: false, reason: 'count_invalid_response' };
        }
        normalized.countedBy = result.countedBy;
    }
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

function bytesMessageCounts(messages) {
    const counts = new Map();
    let total = 0;
    for (const message of messages) {
        const count = bytesTokenCount(message.text);
        counts.set(message.messageid, count);
        total += count;
    }
    return { counts, total };
}

function validateFixedTokensMeta(meta, model) {
    if (!isPlainObject(meta)) return { ok: false };
    if (!hasExactKeys(meta, ['source', 'tokenizer', 'chatId', 'modelId', 'requestSeq', 'structureKey'])) {
        return { ok: false };
    }
    if (!SOURCES.includes(meta.source)) return { ok: false };
    if (!tokenizerHasExactKeys(meta.tokenizer)) return { ok: false };
    if (!isNonEmptyString(meta.chatId) || !isNonEmptyString(meta.modelId)
        || !isNonEmptyString(meta.structureKey)) {
        return { ok: false };
    }
    if (meta.modelId !== model) return { ok: false };
    if (!isRevisionValue(meta.requestSeq)) return { ok: false };
    return { ok: true };
}

function isValidActualSnapshot(snapshot, model) {
    if (!isPlainObject(snapshot)) return false;
    if (snapshot.source !== 'actual' || snapshot.accuracy !== 'exact') return false;
    if (snapshot.modelId !== model) return false;
    for (const key of ['chatId', 'modelId', 'catalogRevision', 'structureKey']) {
        if (!isNonEmptyString(snapshot[key])) return false;
    }
    if (!isRevisionValue(snapshot.epoch) || !isRevisionValue(snapshot.requestSeq)) return false;
    if (snapshot.countedBy !== undefined && snapshot.countedBy !== 'gateway') return false;
    if (!sameTokenizer(snapshot.tokenizer, LOCAL_TOKENIZER)) return false;
    if (!Number.isInteger(snapshot.fixedTokens) || snapshot.fixedTokens < 0) return false;
    const derived = deriveFixedTokens({ ...snapshot, historySource: 'local' });
    return derived.ok && derived.fixedTokens === snapshot.fixedTokens;
}

function snapshotMatchesMeta(snapshot, meta, fixedTokens, model) {
    if (!isValidActualSnapshot(snapshot, model)) return false;
    if (snapshot.modelId !== meta.modelId) return false;
    if (snapshot.chatId !== meta.chatId) return false;
    if (snapshot.requestSeq !== meta.requestSeq) return false;
    if (snapshot.structureKey !== meta.structureKey) return false;
    if (!sameTokenizer(meta.tokenizer, LOCAL_TOKENIZER)) return false;
    if (!Number.isInteger(fixedTokens) || snapshot.fixedTokens !== fixedTokens) return false;
    return true;
}

/**
 * @param {{
 *   countGateway?: (request: object) => (object|Promise<object>),
 *   localTokenizer?: { countTexts: (texts: string[]) => any, tokenizer?: object },
 *   counter?: { countTexts: (texts: string[]) => any, tokenizer?: object },
 *   cache?: ReturnType<typeof createMessageCountCache>,
 *   getLastRequestSnapshot?: () => object|null,
 *   lastRequestStore?: { getCurrent?: () => object|null },
 *   lastRequestSnapshot?: object,
 * }} [deps]
 */
export function createTokenEstimator(deps) {
    const rawDeps = deps && typeof deps === 'object' ? deps : {};
    const countGateway = typeof rawDeps.countGateway === 'function' ? rawDeps.countGateway : null;
    const cache = rawDeps.cache && typeof rawDeps.cache === 'object'
        ? rawDeps.cache
        : createMessageCountCache();
    let localCounter = rawDeps.localTokenizer || rawDeps.counter || null;
    let cacheModel = null;

    function prepareCache(model) {
        if (cacheModel !== null && cacheModel !== model) {
            if (typeof cache.clear === 'function') cache.clear();
        }
        cacheModel = model;
    }

    function clearCache() {
        if (typeof cache.clear === 'function') cache.clear();
        cacheModel = null;
    }

    function readCurrentSnapshot() {
        try {
            if (typeof rawDeps.getLastRequestSnapshot === 'function') {
                return rawDeps.getLastRequestSnapshot();
            }
            if (rawDeps.lastRequestStore && typeof rawDeps.lastRequestStore.getCurrent === 'function') {
                return rawDeps.lastRequestStore.getCurrent();
            }
            if (rawDeps.lastRequestSnapshot !== undefined) return rawDeps.lastRequestSnapshot;
        } catch {
            return null;
        }
        return null;
    }

    function resolveLocalCounter() {
        if (!localCounter) localCounter = getDefaultTokenizerClient();
        if (localCounter && localCounter.tokenizer !== undefined
            && !sameTokenizer(localCounter.tokenizer, LOCAL_TOKENIZER)) {
            return { ok: false, reason: 'tokenizer_invalid' };
        }
        return { ok: true, counter: localCounter };
    }

    async function countTextsLocal(texts) {
        const resolved = resolveLocalCounter();
        if (!resolved.ok) return resolved;
        const result = await countTextsWith(resolved.counter, texts);
        if (!result.ok) return result;
        for (let index = 0; index < texts.length; index += 1) {
            const count = result.counts[index];
            if (!Number.isInteger(count) || count < 0) {
                return { ok: false, reason: 'token_count_invalid' };
            }
            if (texts[index].length > 0 && count === 0) {
                return { ok: false, reason: 'token_count_invalid' };
            }
        }
        return result;
    }

    async function countTextsLocalCached(texts, model, scope) {
        prepareCache(model);
        const confirmed = isConfirmedO200kModel(model);
        const accuracy = confirmed ? 'exact' : 'rough';
        const results = new Array(texts.length).fill(null);
        const cacheKeys = new Array(texts.length).fill(null);
        const misses = new Map();

        for (let index = 0; index < texts.length; index += 1) {
            const keyInput = await buildMessageCountCacheKey({
                tokenizer: LOCAL_TOKENIZER,
                text: texts[index],
                scope,
            });
            if (!keyInput.ok) return { ok: false, reason: keyInput.reason };
            cacheKeys[index] = keyInput.key;
            const cached = cache.get(keyInput.key);
            if (cached && Number.isInteger(cached.count) && cached.count >= 0) {
                const canonicalLength = stripRecallTags(texts[index]).length;
                if (canonicalLength > 0 && cached.count === 0) {
                    return { ok: false, reason: 'token_count_invalid' };
                }
                results[index] = cached.count;
                continue;
            }
            const canonical = stripRecallTags(texts[index]);
            if (!misses.has(canonical)) misses.set(canonical, []);
            misses.get(canonical).push(index);
        }

        if (misses.size > 0) {
            const uniqueTexts = [...misses.keys()];
            const local = await countTextsLocal(uniqueTexts);
            if (!local.ok) return { ok: false, reason: local.reason };
            for (let index = 0; index < uniqueTexts.length; index += 1) {
                const count = local.counts[index];
                for (const targetIndex of misses.get(uniqueTexts[index])) {
                    results[targetIndex] = count;
                    cache.set(cacheKeys[targetIndex], { count, accuracy });
                }
            }
        }
        return { ok: true, counts: results, accuracy };
    }

    async function countMessageListLocal(messages, model, scope) {
        const texts = messages.map((message) => message.text);
        const counted = await countTextsLocalCached(texts, model, scope);
        if (!counted.ok) return counted;
        const counts = new Map();
        let total = 0;
        for (let index = 0; index < messages.length; index += 1) {
            const count = counted.counts[index];
            counts.set(messages[index].messageid, count);
            total += count;
        }
        return {
            ok: true,
            counts,
            total,
            accuracy: counted.accuracy,
        };
    }

    async function countDraftWithSource(draftInput, source, model) {
        const normalized = normalizeDraft(draftInput);
        if (!normalized.ok) return { ok: false, reason: normalized.reason };
        if (normalized.reserve) {
            return { ok: true, tokens: DEFAULT_DRAFT_TOKENS };
        }
        if (source === 'bytes') {
            let bytes = 0;
            for (const text of normalized.texts) {
                bytes += utf8ByteLength(stripRecallTags(text));
            }
            return { ok: true, tokens: tokensForBytes(bytes) };
        }
        if (source === 'local') {
            const counted = await countTextsLocalCached(normalized.texts, model, 'draft');
            if (!counted.ok) return { ok: false, reason: counted.reason };
            const tokens = counted.counts.reduce((sum, value) => sum + value, 0);
            return { ok: true, tokens };
        }
        return { ok: false, reason: 'scope_unavailable' };
    }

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

        if (source === 'gateway') {
            if (!countGateway) return unavailable(model, 'gateway_unavailable');
            let gatewayResult;
            try {
                gatewayResult = await countGateway({ model, ...view });
            } catch {
                return unavailable(model, 'gateway_unavailable');
            }
            const normalized = normalizeGatewayCount(gatewayResult, model);
            if (!normalized.ok) return unavailable(model, normalized.reason);
            return normalized.value;
        }

        if (source === 'actual') {
            const snapshot = readCurrentSnapshot();
            if (!isValidActualSnapshot(snapshot, model)) {
                return unavailable(model, 'actual_unavailable');
            }
            return {
                status: 'ok',
                model,
                source: 'actual',
                total: snapshot.totalInputTokens,
                accuracy: 'exact',
                tokenizer: { ...snapshot.tokenizer },
                scope: 'request',
            };
        }

        // auto / local: local text preview. A complete Chat Completions
        // request without chat template/wrapper metadata is only rough.
        prepareCache(model);
        const pieces = localRequestPieces(view);
        const counted = await countTextsLocal(pieces);
        if (!counted.ok) return unavailable(model, counted.reason);
        const total = counted.counts.reduce((sum, value) => sum + value, 0);
        return {
            status: 'ok',
            model,
            source: 'local',
            total,
            accuracy: 'rough',
            tokenizer: LOCAL_TOKENIZER,
            scope: 'request',
        };
    }

    async function countMessageTokens(messages, options) {
        const rawOptions = isPlainObject(options) ? options : {};
        const modelInfo = normalizeModel(rawOptions.model);
        if (!modelInfo.ok) return unavailable(modelInfo.model, 'model_unavailable');
        const model = modelInfo.model;
        const source = normalizeSource(rawOptions.source);
        if (source === null) return unavailable(model, 'source_invalid');
        const checked = validateMessageViews(messages);
        if (!checked) return unavailable(model, 'messages_invalid');

        if (source === 'gateway' || source === 'actual') {
            return unavailable(model, 'scope_unavailable');
        }
        if (source === 'bytes') {
            const { counts, total } = bytesMessageCounts(checked);
            return {
                status: 'ok',
                model,
                source: 'bytes',
                counts,
                total,
                accuracy: 'rough',
                tokenizer: BYTES_TOKENIZER,
                scope: 'message_text',
            };
        }
        const counted = await countMessageListLocal(checked, model, 'message_text');
        if (!counted.ok) return unavailable(model, counted.reason);
        return {
            status: 'ok',
            model,
            source: 'local',
            counts: counted.counts,
            total: counted.total,
            accuracy: counted.accuracy,
            tokenizer: LOCAL_TOKENIZER,
            scope: 'message_text',
        };
    }

    async function estimateVisibleStoryTokens(messages, options) {
        const rawOptions = isPlainObject(options) ? options : {};
        const modelInfo = normalizeModel(rawOptions.model);
        if (!modelInfo.ok) return unavailable(modelInfo.model, 'model_unavailable');
        const model = modelInfo.model;
        const source = normalizeSource(rawOptions.source);
        if (source === null) return unavailable(model, 'source_invalid');
        const checked = validateMessageViews(messages);
        if (!checked) return unavailable(model, 'messages_invalid');

        const visible = checked.filter((message) => isVisibleStoryMessage({
            is_system: message.is_system,
            role: message.role,
            extra: message.extra,
        }));

        if (source === 'gateway' || source === 'actual') {
            return unavailable(model, 'scope_unavailable');
        }
        if (source === 'bytes') {
            const { total } = bytesMessageCounts(visible);
            return {
                status: 'ok',
                model,
                source: 'bytes',
                total,
                accuracy: 'rough',
                tokenizer: BYTES_TOKENIZER,
                scope: 'visible_story',
            };
        }
        const counted = await countMessageListLocal(visible, model, 'visible_story');
        if (!counted.ok) return unavailable(model, counted.reason);
        return {
            status: 'ok',
            model,
            source: 'local',
            total: counted.total,
            accuracy: counted.accuracy,
            tokenizer: LOCAL_TOKENIZER,
            scope: 'visible_story',
        };
    }

    async function estimateNextRequestTokens(input) {
        const raw = isPlainObject(input) ? input : {};
        const modelInfo = normalizeModel(raw.model);
        if (!modelInfo.ok) return unavailable(modelInfo.model, 'model_unavailable');
        const model = modelInfo.model;
        const source = normalizeSource(raw.source);
        if (source === null) return unavailable(model, 'source_invalid');
        if (!validateFixedTokensMeta(raw.fixedTokensMeta, model).ok) {
            return unavailable(model, 'mixed_count_source');
        }
        const meta = raw.fixedTokensMeta;
        if (!isNonNegativeInteger(raw.fixedTokens)) return unavailable(model, 'fixedTokens_invalid');
        if (!isNonNegativeInteger(raw.recallReserve)) return unavailable(model, 'recallReserve_invalid');
        const requestedFixedAccuracy = raw.fixedTokensAccuracy;
        if (requestedFixedAccuracy !== undefined && !ACCURACIES.includes(requestedFixedAccuracy)) {
            return unavailable(model, 'accuracy_invalid');
        }
        const draft = normalizeDraft(raw.draft);
        if (!draft.ok) return unavailable(model, draft.reason);
        const checkedMessages = validateMessageViews(raw.messages);
        if (!checkedMessages) return unavailable(model, 'messages_invalid');

        const history = await estimateVisibleStoryTokens(raw.messages, { model, source });
        if (history.status !== 'ok') return unavailable(model, history.reason);
        const historySource = history.source;
        const fixedSource = meta.source;

        let resultSource;
        let resultTokenizer;
        let fixedAccuracy;
        let componentSources;

        if (fixedSource === historySource) {
            if (fixedSource === 'local') {
                if (!sameTokenizer(meta.tokenizer, LOCAL_TOKENIZER)) {
                    return unavailable(model, 'mixed_count_source');
                }
                fixedAccuracy = isConfirmedO200kModel(model) ? 'exact' : 'rough';
                resultTokenizer = LOCAL_TOKENIZER;
            } else if (fixedSource === 'bytes') {
                if (!sameTokenizer(meta.tokenizer, BYTES_TOKENIZER)) {
                    return unavailable(model, 'mixed_count_source');
                }
                fixedAccuracy = 'rough';
                resultTokenizer = BYTES_TOKENIZER;
            } else {
                return unavailable(model, 'mixed_count_source');
            }
            resultSource = fixedSource;
            componentSources = Object.freeze({
                fixedTokens: fixedSource,
                historyTokens: historySource,
            });
        } else if (fixedSource === 'actual' && historySource === 'local') {
            if (!isConfirmedO200kModel(model)
                || !sameTokenizer(meta.tokenizer, LOCAL_TOKENIZER)
                || !snapshotMatchesMeta(readCurrentSnapshot(), meta, raw.fixedTokens, model)) {
                return unavailable(model, 'mixed_count_source');
            }
            fixedAccuracy = 'exact';
            resultSource = 'actual';
            resultTokenizer = LOCAL_TOKENIZER;
            componentSources = Object.freeze({
                fixedTokens: 'actual',
                historyTokens: 'local',
            });
        } else {
            return unavailable(model, 'mixed_count_source');
        }

        if (requestedFixedAccuracy !== undefined && requestedFixedAccuracy !== fixedAccuracy) {
            return unavailable(model, 'mixed_count_source');
        }

        const draftResult = await countDraftWithSource(raw.draft, historySource, model);
        if (!draftResult.ok) return unavailable(model, draftResult.reason);

        const componentAccuracy = Object.freeze({
            fixedTokens: fixedAccuracy,
            historyTokens: history.accuracy,
        });
        const bothAdmitted = ADMITTED_COMPONENT_ACCURACIES.includes(componentAccuracy.fixedTokens)
            && ADMITTED_COMPONENT_ACCURACIES.includes(componentAccuracy.historyTokens);
        const total = raw.fixedTokens + history.total + raw.recallReserve + draftResult.tokens;
        return {
            status: 'ok',
            model,
            source: resultSource,
            total,
            breakdown: {
                fixedTokens: raw.fixedTokens,
                historyTokens: history.total,
                recallReserve: raw.recallReserve,
                draftTokens: draftResult.tokens,
            },
            accuracy: bothAdmitted ? 'approx' : 'rough',
            componentAccuracy,
            componentSources,
            tokenizer: resultTokenizer,
            scope: 'next_request_estimate',
        };
    }

    return {
        countMessageTokens,
        countRequestTokens,
        estimateVisibleStoryTokens,
        estimateNextRequestTokens,
        clearCache,
    };
}
