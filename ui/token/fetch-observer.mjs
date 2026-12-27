/**
 * Read-only fetch observer for Apercus main chat generation usage
 * (docs/api/api.md memory-1, docs/memory-retrieval.md §5.8).
 *
 * It wraps fetch only to observe responses of a single request already bound
 * through GENERATION_STARTED -> CHAT_COMPLETION_SETTINGS_READY -> target POST.
 * The original fetch is invoked with Reflect.apply and the original response
 * promise is returned untouched. Only a paired response is cloned. No request
 * or response body/key is stored; only a hash + length fingerprint and the
 * validated metadata counts survive. Every observer failure is swallowed.
 */

import { sha256Exact } from '../memory/tag-codec.mjs';
import {
    LOCAL_TOKENIZER,
    sameTokenizer,
    tokenizerHasExactKeys,
} from './model-assets.mjs';

export const TARGET_GENERATE_PATH = '/api/backends/chat-completions/generate';
export const GATEWAY_CUSTOM_URL = 'https://api.apercus.ai/v1';
export const GENERATION_TYPES = Object.freeze(['normal', 'continue', 'regenerate', 'swipe']);

const USAGE_KEYS = Object.freeze(['input_tokens', 'output_tokens', 'cached_tokens']);
const APERCUS_KEYS = new Set([
    'usage',
    'model',
    'source',
    'accuracy',
    'scope',
    'tokenizer',
    'breakdown',
]);

function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasOwn(object, key) {
    return Object.prototype.hasOwnProperty.call(object, key);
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

function ownValue(object, key) {
    return hasOwn(object, key) ? object[key] : undefined;
}

// ---------- strict JSON (duplicate keys fail closed) ----------

export function parseStrictJson(text) {
    if (typeof text !== 'string') return { ok: false, reason: 'json_invalid' };
    let index = 0;
    const length = text.length;

    function skipWhitespace() {
        while (index < length) {
            const code = text.charCodeAt(index);
            if (code === 0x20 || code === 0x0a || code === 0x0d || code === 0x09) index += 1;
            else break;
        }
    }

    function fail(reason) {
        const error = new Error(reason);
        error.reason = reason;
        throw error;
    }

    function parseString() {
        if (text[index] !== '"') fail('json_string_invalid');
        index += 1;
        let result = '';
        while (index < length) {
            const ch = text[index];
            if (ch === '"') {
                index += 1;
                return result;
            }
            if (ch === '\\') {
                index += 1;
                if (index >= length) fail('json_string_invalid');
                const esc = text[index];
                index += 1;
                if (esc === '"' || esc === '\\' || esc === '/') result += esc;
                else if (esc === 'b') result += '\b';
                else if (esc === 'f') result += '\f';
                else if (esc === 'n') result += '\n';
                else if (esc === 'r') result += '\r';
                else if (esc === 't') result += '\t';
                else if (esc === 'u') {
                    const hex = text.slice(index, index + 4);
                    if (!/^[0-9a-fA-F]{4}$/.test(hex)) fail('json_string_invalid');
                    result += String.fromCharCode(parseInt(hex, 16));
                    index += 4;
                } else {
                    fail('json_string_invalid');
                }
                continue;
            }
            if (ch.charCodeAt(0) < 0x20) fail('json_string_invalid');
            result += ch;
            index += 1;
        }
        fail('json_string_invalid');
        return '';
    }

    function parseNumber() {
        const rest = text.slice(index);
        const match = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(rest);
        if (!match) fail('json_number_invalid');
        index += match[0].length;
        const value = Number(match[0]);
        if (!Number.isFinite(value)) fail('json_number_invalid');
        return value;
    }

    function parseValue(depth) {
        if (depth > 64) fail('json_depth_invalid');
        skipWhitespace();
        if (index >= length) fail('json_invalid');
        const ch = text[index];
        if (ch === '{') return parseObject(depth + 1);
        if (ch === '[') return parseArray(depth + 1);
        if (ch === '"') return parseString();
        if (ch === 't') {
            if (text.slice(index, index + 4) !== 'true') fail('json_literal_invalid');
            index += 4;
            return true;
        }
        if (ch === 'f') {
            if (text.slice(index, index + 5) !== 'false') fail('json_literal_invalid');
            index += 5;
            return false;
        }
        if (ch === 'n') {
            if (text.slice(index, index + 4) !== 'null') fail('json_literal_invalid');
            index += 4;
            return null;
        }
        if (ch === '-' || (ch >= '0' && ch <= '9')) return parseNumber();
        fail('json_invalid');
        return null;
    }

    function parseObject(depth) {
        index += 1;
        const object = Object.create(null);
        const keys = new Set();
        skipWhitespace();
        if (text[index] === '}') {
            index += 1;
            return object;
        }
        for (;;) {
            skipWhitespace();
            if (text[index] !== '"') fail('json_key_invalid');
            const key = parseString();
            if (keys.has(key)) fail('json_duplicate_key');
            keys.add(key);
            skipWhitespace();
            if (text[index] !== ':') fail('json_colon_invalid');
            index += 1;
            const value = parseValue(depth);
            Object.defineProperty(object, key, {
                value,
                enumerable: true,
                writable: true,
                configurable: true,
            });
            skipWhitespace();
            if (text[index] === ',') {
                index += 1;
                continue;
            }
            if (text[index] === '}') {
                index += 1;
                return object;
            }
            fail('json_object_invalid');
        }
    }

    function parseArray(depth) {
        index += 1;
        const array = [];
        skipWhitespace();
        if (text[index] === ']') {
            index += 1;
            return array;
        }
        for (;;) {
            array.push(parseValue(depth));
            skipWhitespace();
            if (text[index] === ',') {
                index += 1;
                continue;
            }
            if (text[index] === ']') {
                index += 1;
                return array;
            }
            fail('json_array_invalid');
        }
    }

    try {
        const value = parseValue(0);
        skipWhitespace();
        if (index !== length) return { ok: false, reason: 'json_trailing' };
        return { ok: true, value };
    } catch (error) {
        return { ok: false, reason: error && error.reason ? error.reason : 'json_invalid' };
    }
}

// ---------- apercus metadata validation ----------

export function validateApercusMetadata(raw, expected) {
    if (!isPlainObject(raw)) return { ok: false, reason: 'apercus_invalid' };
    for (const key of Object.keys(raw)) {
        if (!APERCUS_KEYS.has(key)) return { ok: false, reason: 'apercus_unexpected_field' };
    }
    if (raw.source !== 'actual') return { ok: false, reason: 'source_invalid' };
    if (raw.accuracy !== 'exact') return { ok: false, reason: 'accuracy_invalid' };
    if (raw.scope !== 'request') return { ok: false, reason: 'scope_invalid' };
    if (!isNonEmptyString(raw.model)) return { ok: false, reason: 'model_invalid' };
    if (!isPlainObject(expected)) return { ok: false, reason: 'expected_invalid' };
    if (!isNonEmptyString(expected.model) || raw.model !== expected.model) {
        return { ok: false, reason: 'model_mismatch' };
    }

    const usage = raw.usage;
    if (!isPlainObject(usage)) return { ok: false, reason: 'usage_invalid' };
    const usageKeys = Object.keys(usage);
    if (usageKeys.length !== USAGE_KEYS.length
        || !USAGE_KEYS.every((key) => hasOwn(usage, key))) {
        return { ok: false, reason: 'usage_invalid' };
    }
    for (const key of USAGE_KEYS) {
        if (!isNonNegativeInteger(usage[key])) return { ok: false, reason: 'usage_invalid' };
    }
    if (usage.cached_tokens > usage.input_tokens) return { ok: false, reason: 'usage_invalid' };

    let tokenizer = null;
    if (hasOwn(raw, 'tokenizer')) {
        if (!tokenizerHasExactKeys(raw.tokenizer)
            || !sameTokenizer(raw.tokenizer, LOCAL_TOKENIZER)) {
            return { ok: false, reason: 'tokenizer_mismatch' };
        }
        tokenizer = {
            id: raw.tokenizer.id,
            family: raw.tokenizer.family,
            encoding: raw.tokenizer.encoding,
            version: raw.tokenizer.version,
        };
    }

    let breakdown;
    if (hasOwn(raw, 'breakdown')) {
        if (!isPlainObject(raw.breakdown)) return { ok: false, reason: 'breakdown_invalid' };
        const copy = {};
        for (const key of Object.keys(raw.breakdown)) {
            if (typeof key !== 'string' || key.length === 0
                || !isNonNegativeInteger(raw.breakdown[key])) {
                return { ok: false, reason: 'breakdown_invalid' };
            }
            copy[key] = raw.breakdown[key];
        }
        breakdown = copy;
    }

    return {
        ok: true,
        value: {
            usage: {
                input_tokens: usage.input_tokens,
                output_tokens: usage.output_tokens,
                cached_tokens: usage.cached_tokens,
            },
            model: raw.model,
            source: 'actual',
            accuracy: 'exact',
            scope: 'request',
            tokenizer,
            ...(breakdown === undefined ? {} : { breakdown }),
        },
    };
}

// ---------- SSE parser ----------

function makeSseState() {
    return {
        buffer: '',
        dataLines: [],
        abandoned: false,
        doneSeen: false,
        apercus: null,
        apercusCount: 0,
        sawApercus: false,
    };
}

function dispatchSseEvent(state) {
    if (state.dataLines.length === 0) return true;
    const data = state.dataLines.join('\n');
    state.dataLines = [];
    if (state.abandoned) return false;
    if (data.trim() === '[DONE]') {
        state.doneSeen = true;
        return true;
    }
    if (state.doneSeen) {
        state.abandoned = true;
        return false;
    }
    const parsed = parseStrictJson(data);
    if (!parsed.ok || !isPlainObject(parsed.value)) {
        state.abandoned = true;
        return false;
    }
    if (state.sawApercus) {
        // The reserved metadata frame must be the final data frame.
        state.abandoned = true;
        return false;
    }
    if (hasOwn(parsed.value, 'apercus')) {
        state.sawApercus = true;
        state.apercusCount += 1;
        if (state.apercusCount !== 1) {
            state.abandoned = true;
            return false;
        }
        state.apercus = parsed.value.apercus;
    }
    return true;
}

function processSseLine(state, rawLine) {
    let line = rawLine;
    if (line.endsWith('\r')) line = line.slice(0, -1);
    if (line === '') return dispatchSseEvent(state);
    if (line.startsWith(':')) return true;
    const colon = line.indexOf(':');
    let field;
    let value;
    if (colon < 0) {
        field = line;
        value = '';
    } else {
        field = line.slice(0, colon);
        value = line.slice(colon + 1);
        if (value.startsWith(' ')) value = value.slice(1);
    }
    if (field === 'data') state.dataLines.push(value);
    // event/id/retry and unknown fields carry no usage; ignore.
    return true;
}

function pushSseChunk(state, chunk) {
    if (state.abandoned) return false;
    if (typeof chunk !== 'string') return true;
    if (state.doneSeen) {
        if (chunk.trim().length > 0) {
            state.abandoned = true;
            return false;
        }
        return true;
    }
    state.buffer += chunk;
    let newline = state.buffer.indexOf('\n');
    while (newline >= 0) {
        const line = state.buffer.slice(0, newline);
        state.buffer = state.buffer.slice(newline + 1);
        if (!processSseLine(state, line)) return false;
        if (state.doneSeen) {
            if (state.buffer.trim().length > 0) {
                state.abandoned = true;
                return false;
            }
            state.buffer = '';
            return true;
        }
        newline = state.buffer.indexOf('\n');
    }
    return true;
}

function finishSseState(state) {
    if (state.abandoned) return { ok: false, reason: 'sse_ambiguous' };
    if (state.buffer.trim().length > 0) return { ok: false, reason: 'sse_truncated' };
    if (state.dataLines.length > 0) return { ok: false, reason: 'sse_truncated' };
    return { ok: true, apercus: state.sawApercus ? state.apercus : null };
}

/**
 * Parse a complete SSE text fixture (used by tests; the response path uses a
 * streaming reader with TextDecoderStream).
 */
export function parseSseText(text) {
    if (typeof text !== 'string') return { ok: false, reason: 'sse_invalid' };
    const state = makeSseState();
    if (!pushSseChunk(state, text)) return { ok: false, reason: 'sse_ambiguous' };
    return finishSseState(state);
}

function openTextReader(body) {
    if (typeof TextDecoderStream === 'function' && typeof body.pipeThrough === 'function') {
        const readable = body.pipeThrough(new TextDecoderStream());
        return readable.getReader();
    }
    const raw = body.getReader();
    const decoder = new TextDecoder('utf-8');
    return {
        async read() {
            const { done, value } = await raw.read();
            if (done) return { done: true, value: undefined };
            return { done: false, value: decoder.decode(value, { stream: true }) };
        },
        async cancel() {
            if (typeof raw.cancel === 'function') return raw.cancel();
            return undefined;
        },
    };
}

async function cancelReaderQuietly(reader) {
    if (!reader || typeof reader.cancel !== 'function') return;
    try {
        await reader.cancel();
    } catch {
        // ignore cancel errors
    }
}

async function readSseStream(clone) {
    if (!clone || !clone.body || typeof clone.body.getReader !== 'function') {
        if (clone && typeof clone.text === 'function') {
            const text = await clone.text();
            return parseSseText(typeof text === 'string' ? text : '');
        }
        return { ok: false, reason: 'body_unavailable' };
    }
    const state = makeSseState();
    let reader;
    try {
        reader = openTextReader(clone.body);
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!pushSseChunk(state, value)) {
                await cancelReaderQuietly(reader);
                return { ok: false, reason: 'sse_ambiguous' };
            }
            if (state.doneSeen) {
                await cancelReaderQuietly(reader);
                break;
            }
        }
    } catch {
        await cancelReaderQuietly(reader);
        return { ok: false, reason: 'stream_error' };
    }
    return finishSseState(state);
}

// ---------- observer ----------

function fingerprint(serialized) {
    return { hash: sha256Exact(serialized), length: serialized.length };
}

function normalizeIdentity(raw) {
    if (!isPlainObject(raw)) return null;
    if (!isNonEmptyString(raw.chatId) || !isNonEmptyString(raw.modelId)) return null;
    if (!isRevisionValue(raw.epoch)) return null;
    const catalogRevision = typeof raw.catalogRevision === 'string' ? raw.catalogRevision : null;
    return {
        chatId: raw.chatId,
        modelId: raw.modelId,
        epoch: raw.epoch,
        catalogRevision,
    };
}

function sameIdentity(left, right) {
    if (!left || !right) return false;
    return left.chatId === right.chatId
        && left.modelId === right.modelId
        && left.epoch === right.epoch
        && left.catalogRevision === right.catalogRevision;
}

function matchTargetUrl(url) {
    if (typeof url !== 'string') return false;
    if (url === TARGET_GENERATE_PATH) return true;
    try {
        const locationOrigin = globalThis.location
            && typeof globalThis.location.origin === 'string'
            && globalThis.location.origin.length > 0
            ? globalThis.location.origin
            : null;
        const base = locationOrigin || 'http://localhost';
        const parsed = new URL(url, base);
        if (parsed.pathname !== TARGET_GENERATE_PATH) return false;
        if (parsed.search !== '' || parsed.hash !== '') return false;
        if (url.startsWith('/')) return parsed.origin === base;
        if (locationOrigin !== null) return parsed.origin === locationOrigin;
        return true;
    } catch {
        return false;
    }
}

function requestUrlOf(input) {
    if (typeof input === 'string') return input;
    if (input && typeof input === 'object' && typeof input.url === 'string') return input.url;
    return null;
}

export function createFetchObserver(deps) {
    const rawDeps = isPlainObject(deps) ? deps : {};
    const getIdentity = typeof rawDeps.getIdentity === 'function' ? rawDeps.getIdentity : () => null;
    const onUsage = typeof rawDeps.onUsage === 'function' ? rawDeps.onUsage : () => {};
    const onRequestPaired = typeof rawDeps.onRequestPaired === 'function'
        ? rawDeps.onRequestPaired
        : () => {};
    const initialFetch = typeof rawDeps.fetchImpl === 'function' ? rawDeps.fetchImpl : null;

    let nativeFetch = initialFetch;
    let installed = false;
    let installTarget = null;
    let wrapper = null;
    let armed = null; // { type, identity }
    let permit = null; // { requestSeq, type, model, identity, fingerprint }
    let sequence = 0;

    function readIdentity() {
        try {
            return normalizeIdentity(getIdentity());
        } catch {
            return null;
        }
    }

    function clearAll() {
        armed = null;
        permit = null;
    }

    function disarm() {
        clearAll();
    }

    function reset() {
        clearAll();
    }

    function onGenerationStarted(type, options, dryRun) {
        try {
            if (GENERATION_TYPES.includes(type) && dryRun === false) {
                permit = null;
                armed = { type, identity: readIdentity() };
            } else {
                clearAll();
            }
        } catch {
            clearAll();
        }
    }

    function onSettingsReady(generateData) {
        try {
            if (!armed) {
                permit = null;
                return false;
            }
            const previousArmed = armed;
            armed = null;
            permit = null;
            const identity = readIdentity();
            if (!isPlainObject(generateData)) return false;
            if (!GENERATION_TYPES.includes(generateData.type)
                || generateData.type !== previousArmed.type) return false;
            if (generateData.chat_completion_source !== 'custom') return false;
            if (generateData.custom_url !== GATEWAY_CUSTOM_URL) return false;
            if (typeof generateData.model !== 'string' || generateData.model.length === 0) return false;
            if (!identity || !previousArmed.identity
                || !sameIdentity(identity, previousArmed.identity)) return false;
            if (generateData.model !== identity.modelId) return false;
            const serialized = JSON.stringify(generateData);
            if (typeof serialized !== 'string') return false;
            sequence += 1;
            permit = {
                requestSeq: sequence,
                type: previousArmed.type,
                model: generateData.model,
                identity: { ...identity },
                stream: generateData.stream === true,
                fingerprint: fingerprint(serialized),
            };
            return true;
        } catch {
            clearAll();
            return false;
        }
    }

    function consumePermit(input, init) {
        if (permit === null) return null;
        const pending = permit;
        permit = null;
        const identity = readIdentity();
        if (!identity || !sameIdentity(identity, pending.identity)) return null;
        const method = isPlainObject(init) && typeof init.method === 'string'
            ? init.method.toUpperCase()
            : (input && typeof input === 'object' && typeof input.method === 'string'
                ? input.method.toUpperCase()
                : 'GET');
        if (method !== 'POST') return null;
        if (!matchTargetUrl(requestUrlOf(input))) return null;
        if (!isPlainObject(init) || typeof init.body !== 'string') return null;
        let fp;
        try {
            fp = fingerprint(init.body);
        } catch {
            return null;
        }
        if (fp.hash !== pending.fingerprint.hash || fp.length !== pending.fingerprint.length) {
            return null;
        }
        const paired = {
            requestSeq: pending.requestSeq,
            type: pending.type,
            model: pending.model,
            identity: { ...pending.identity },
            stream: pending.stream,
        };
        try {
            onRequestPaired({ ...paired });
        } catch {
            // observer callbacks never break fetch
        }
        return paired;
    }

    function emit(rawApercus, pairing, stream) {
        const validated = validateApercusMetadata(rawApercus, { model: pairing.model });
        if (!validated.ok) return;
        try {
            onUsage({
                requestSeq: pairing.requestSeq,
                ...validated.value,
                identity: { ...pairing.identity },
                stream,
            });
        } catch {
            // observe failures are swallowed
        }
    }

    async function consumeClone(clone, pairing, isSse) {
        if (isSse) {
            const parsed = await readSseStream(clone);
            if (!parsed.ok || parsed.apercus === null) return;
            emit(parsed.apercus, pairing, true);
            return;
        }
        let text = null;
        if (typeof clone.text === 'function') {
            text = await clone.text();
        } else if (typeof clone.json === 'function') {
            const value = await clone.json();
            if (!isPlainObject(value) || !hasOwn(value, 'apercus')) return;
            emit(value.apercus, pairing, false);
            return;
        }
        if (typeof text !== 'string') return;
        const parsed = parseStrictJson(text);
        if (!parsed.ok || !isPlainObject(parsed.value)) return;
        if (!hasOwn(parsed.value, 'apercus')) return;
        emit(parsed.value.apercus, pairing, false);
    }

    function consumeResponse(response, pairing) {
        if (!response || typeof response !== 'object') return;
        if (response.ok === false) return;
        let clone;
        try {
            if (typeof response.clone !== 'function') return;
            clone = response.clone();
        } catch {
            return;
        }
        if (!clone) return;
        let contentType = '';
        try {
            if (response.headers && typeof response.headers.get === 'function') {
                contentType = response.headers.get('content-type') || '';
            } else if (clone.headers && typeof clone.headers.get === 'function') {
                contentType = clone.headers.get('content-type') || '';
            }
        } catch {
            contentType = '';
        }
        // ST 1.19.1 的 forwardFetchResponse 只管道 SSE 正文，不转发上游
        // Content-Type，因此流式判定以本请求的 generate_data.stream 为准。
        const isSse = pairing.stream === true
            || (typeof contentType === 'string' && contentType.toLowerCase().includes('text/event-stream'));
        Promise.resolve()
            .then(() => consumeClone(clone, pairing, isSse))
            .catch(() => {});
    }

    function wrappedFetch(...args) {
        let pairing = null;
        try {
            pairing = consumePermit(args[0], args[1]);
        } catch {
            pairing = null;
        }
        const receiver = this === undefined ? globalThis : this;
        const result = Reflect.apply(nativeFetch, receiver, args);
        if (pairing) {
            try {
                if (result && typeof result.then === 'function') {
                    Promise.resolve(result).then(
                        (response) => {
                            try {
                                consumeResponse(response, pairing);
                            } catch {
                                // ignore
                            }
                        },
                        () => {},
                    );
                } else {
                    consumeResponse(result, pairing);
                }
            } catch {
                // observer never affects the original response
            }
        }
        return result;
    }

    function install(target) {
        if (installed) return wrapper;
        const destination = target && typeof target === 'object' ? target : globalThis;
        if (!nativeFetch) {
            if (!destination || typeof destination.fetch !== 'function') return null;
            nativeFetch = destination.fetch;
        }
        wrapper = wrappedFetch;
        installTarget = destination;
        destination.fetch = wrapper;
        installed = true;
        return wrapper;
    }

    function uninstall() {
        if (!installed) return;
        try {
            if (installTarget && installTarget.fetch === wrapper) {
                installTarget.fetch = nativeFetch;
            }
        } catch {
            // ignore
        }
        installed = false;
        installTarget = null;
        wrapper = null;
    }

    return {
        install,
        uninstall,
        onGenerationStarted,
        onSettingsReady,
        disarm,
        reset,
        get nativeFetch() {
            return nativeFetch;
        },
        get originalFetch() {
            return nativeFetch;
        },
        get installed() {
            return installed;
        },
        getState() {
            return {
                installed,
                armed: armed === null ? null : { type: armed.type, identity: armed.identity ? { ...armed.identity } : null },
                permit: permit === null ? null : {
                    requestSeq: permit.requestSeq,
                    type: permit.type,
                    model: permit.model,
                    identity: { ...permit.identity },
                    fingerprint: { ...permit.fingerprint },
                },
                lastRequestSeq: sequence,
            };
        },
    };
}
