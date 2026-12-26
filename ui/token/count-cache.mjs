/**
 * In-memory per-message and fixed-component token count cache.
 *
 * Key contract (docs/memory-retrieval.md §5.7):
 * - message text: encoding + canonical text hash + scope;
 * - fixed component: configuration structure hash.
 * Model, accuracy and tokenizer identity are not part of the key: switching
 * chat, model, tokenizer or catalog clears the whole cache (callers own the
 * clear). Values hold count metadata only; raw text is never stored, and
 * nothing is persisted. Unknown tokenizer versions are never cached.
 */

import { hashText } from '../memory/tag-codec.mjs';

const ALLOWED_VALUE_KEYS = new Set(['count', 'accuracy']);
const ACCURACY_VALUES = new Set(['exact', 'approx', 'rough']);
const MAX_CACHE_ENTRIES = 2000;

function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonEmptyString(value) {
    return typeof value === 'string' && value.length > 0;
}

function validateTokenizer(tokenizer) {
    if (!isPlainObject(tokenizer)) return 'tokenizer_invalid';
    if (!isNonEmptyString(tokenizer.id) || !isNonEmptyString(tokenizer.family)) {
        return 'tokenizer_invalid';
    }
    if (!isNonEmptyString(tokenizer.version)) return 'tokenizer_version_unknown';
    if (!isNonEmptyString(tokenizer.encoding)) return 'tokenizer_invalid';
    return null;
}

/**
 * Build a message count cache key from encoding, canonical text hash and
 * scope. Unknown tokenizer metadata fails closed so callers neither cache nor
 * mark counts exact.
 */
export async function buildMessageCountCacheKey(input) {
    if (!isPlainObject(input)) return { ok: false, reason: 'input_invalid' };
    const { tokenizer, text, scope } = input;
    if (typeof text !== 'string' || !isNonEmptyString(scope)) {
        return { ok: false, reason: 'input_invalid' };
    }
    const tokenizerError = validateTokenizer(tokenizer);
    if (tokenizerError) return { ok: false, reason: tokenizerError };

    const hash = hashText(text);
    const key = JSON.stringify(['message', tokenizer.encoding, hash, scope]);
    return { ok: true, key };
}

/**
 * Build a fixed-component cache key from its configuration structure hash.
 * The caller computes the structure hash over the component's config/content
 * (context-composer does this); tokenizer metadata is still validated because
 * unknown versions must not be cached.
 */
export async function buildComponentCountCacheKey(input) {
    if (!isPlainObject(input)) return { ok: false, reason: 'input_invalid' };
    const { tokenizer, structureHash } = input;
    const tokenizerError = validateTokenizer(tokenizer);
    if (tokenizerError) return { ok: false, reason: tokenizerError };
    if (!isNonEmptyString(structureHash)) return { ok: false, reason: 'structure_hash_invalid' };
    return { ok: true, key: JSON.stringify(['component', structureHash]) };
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
            if (!isPlainObject(value)) {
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
