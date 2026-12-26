/**
 * In-memory per-message text token count cache.
 *
 * Cache keys include model/tokenizer metadata, scope and a hash of the
 * canonical (recall-tag-stripped) text. Values hold count metadata only; raw
 * text is never stored, and nothing is persisted.
 */

import { hashText } from '../memory/tag-codec.mjs';

const ALLOWED_VALUE_KEYS = new Set(['count', 'accuracy']);
const ACCURACY_VALUES = new Set(['exact', 'approx', 'rough']);
const MAX_CACHE_ENTRIES = 2000;

function isNonEmptyString(value) {
    return typeof value === 'string' && value.length > 0;
}

function hashCanonicalText(text) {
    // Shared TagCodec contract: sha-256 of the tag-stripped UTF-8 body.
    return hashText(text);
}

/**
 * Build a cache key. Unknown tokenizer version returns a failure so callers
 * neither cache nor mark counts exact.
 */
export async function buildMessageCountCacheKey(input) {
    if (!input || typeof input !== 'object') return { ok: false, reason: 'input_invalid' };
    const { modelId, tokenizer, text, scope } = input;
    if (!isNonEmptyString(modelId) || typeof text !== 'string' || !isNonEmptyString(scope)) {
        return { ok: false, reason: 'input_invalid' };
    }
    if (!tokenizer || typeof tokenizer !== 'object') {
        return { ok: false, reason: 'tokenizer_invalid' };
    }
    if (!isNonEmptyString(tokenizer.id) || !isNonEmptyString(tokenizer.family)) {
        return { ok: false, reason: 'tokenizer_invalid' };
    }
    if (!isNonEmptyString(tokenizer.version)) {
        return { ok: false, reason: 'tokenizer_version_unknown' };
    }
    const encoding = tokenizer.encoding === undefined ? null : tokenizer.encoding;
    if (encoding !== null && typeof encoding !== 'string') {
        return { ok: false, reason: 'tokenizer_invalid' };
    }

    const hash = hashCanonicalText(text);

    const key = JSON.stringify([
        modelId,
        tokenizer.id,
        tokenizer.family,
        encoding,
        tokenizer.version,
        hash,
        scope,
    ]);
    return { ok: true, key };
}

export function createMessageCountCache() {
    const entries = new Map();
    return {
        get(key) {
            if (!isNonEmptyString(key)) return null;
            const value = entries.get(key);
            return value ? { ...value } : null;
        },
        set(key, value) {
            if (!isNonEmptyString(key)) return { ok: false, reason: 'key_invalid' };
            if (!value || typeof value !== 'object' || Array.isArray(value)) {
                return { ok: false, reason: 'value_invalid' };
            }
            if (!Object.keys(value).every((name) => ALLOWED_VALUE_KEYS.has(name))) {
                return { ok: false, reason: 'unexpected_fields' };
            }
            if (!Number.isInteger(value.count) || value.count < 0) {
                return { ok: false, reason: 'value_invalid' };
            }
            if (value.accuracy !== undefined && !ACCURACY_VALUES.has(value.accuracy)) {
                return { ok: false, reason: 'value_invalid' };
            }
            const stored = value.accuracy === undefined
                ? { count: value.count }
                : { count: value.count, accuracy: value.accuracy };
            if (!entries.has(key) && entries.size >= MAX_CACHE_ENTRIES) {
                entries.delete(entries.keys().next().value);
            }
            entries.set(key, stored);
            return { ok: true };
        },
        clear() {
            entries.clear();
        },
        get size() {
            return entries.size;
        },
    };
}
