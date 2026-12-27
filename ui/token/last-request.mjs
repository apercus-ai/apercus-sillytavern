/**
 * In-memory last final request snapshot.
 *
 * Stores token counts, component totals and tokenizer metadata only. Never
 * stores request text/body. Missing identity fields fail closed; callers must
 * pass the current identity on read so chat, model, catalog or request-shape
 * changes invalidate immediately.
 */

import { deriveFixedTokens } from './budget.mjs';

const SNAPSHOT_KEYS = new Set([
    'chatId',
    'modelId',
    'catalogRevision',
    'structureKey',
    'totalInputTokens',
    'historyTokens',
    'recallTokens',
    'fixedTokens',
    'accuracy',
    'countedBy',
    'tokenizer',
]);
const TOKENIZER_KEYS = new Set(['id', 'family', 'encoding', 'version']);
const ACCURACIES = new Set(['exact', 'approx', 'rough']);
const COUNTED_BY = new Set(['gateway', 'bytes']);

function isNonEmptyString(value) {
    return typeof value === 'string' && value.length > 0;
}

function isNonNegativeInteger(value) {
    return Number.isInteger(value) && value >= 0;
}

function validTokenizer(tokenizer) {
    if (!tokenizer || typeof tokenizer !== 'object' || Array.isArray(tokenizer)) return false;
    if (!Object.keys(tokenizer).every((key) => TOKENIZER_KEYS.has(key))) return false;
    if (!isNonEmptyString(tokenizer.id) || !isNonEmptyString(tokenizer.family)
        || !isNonEmptyString(tokenizer.version)) return false;
    if (tokenizer.encoding !== undefined && tokenizer.encoding !== null
        && typeof tokenizer.encoding !== 'string') return false;
    return true;
}

export function createLastRequestSnapshot(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
        return { ok: false, reason: 'input_invalid' };
    }
    if (!Object.keys(input).every((key) => SNAPSHOT_KEYS.has(key) && key !== 'fixedTokens')) {
        return { ok: false, reason: 'unexpected_fields' };
    }
    for (const key of ['chatId', 'modelId', 'catalogRevision', 'structureKey']) {
        if (!isNonEmptyString(input[key])) return { ok: false, reason: `${key}_invalid` };
    }
    const derived = deriveFixedTokens(input);
    if (!derived.ok) return derived;
    if (!ACCURACIES.has(input.accuracy)) return { ok: false, reason: 'accuracy_invalid' };
    if (!COUNTED_BY.has(input.countedBy)) return { ok: false, reason: 'countedBy_invalid' };
    if (!validTokenizer(input.tokenizer)) return { ok: false, reason: 'tokenizer_invalid' };

    const tokenizer = {
        id: input.tokenizer.id,
        family: input.tokenizer.family,
        ...(input.tokenizer.encoding === undefined ? {} : { encoding: input.tokenizer.encoding }),
        version: input.tokenizer.version,
    };
    const snapshot = Object.freeze({
        chatId: input.chatId,
        modelId: input.modelId,
        catalogRevision: input.catalogRevision,
        structureKey: input.structureKey,
        totalInputTokens: input.totalInputTokens,
        historyTokens: input.historyTokens,
        recallTokens: input.recallTokens,
        fixedTokens: derived.fixedTokens,
        accuracy: input.accuracy,
        countedBy: input.countedBy,
        tokenizer: Object.freeze(tokenizer),
    });
    return { ok: true, snapshot };
}

export function isLastRequestSnapshotValid(snapshot, identity) {
    if (!snapshot || typeof snapshot !== 'object' || !identity || typeof identity !== 'object') {
        return { ok: false, reason: 'input_invalid' };
    }
    if (typeof identity.chatId !== 'string' || typeof identity.modelId !== 'string'
        || typeof identity.catalogRevision !== 'string' || typeof identity.structureKey !== 'string') {
        return { ok: false, reason: 'identity_invalid' };
    }
    if (identity.chatId !== snapshot.chatId) return { ok: false, reason: 'chat_changed' };
    if (identity.modelId !== snapshot.modelId) return { ok: false, reason: 'model_changed' };
    if (identity.catalogRevision !== snapshot.catalogRevision) {
        return { ok: false, reason: 'catalog_changed' };
    }
    if (identity.structureKey !== snapshot.structureKey) {
        return { ok: false, reason: 'structure_changed' };
    }
    return { ok: true };
}

export function createLastRequestStore() {
    let current = null;
    return {
        get(identity) {
            if (current === null) return null;
            const check = isLastRequestSnapshotValid(current, identity);
            if (!check.ok) {
                current = null;
                return null;
            }
            return current;
        },
        set(input) {
            const created = createLastRequestSnapshot(input);
            if (!created.ok) return created;
            current = created.snapshot;
            return { ok: true, snapshot: current };
        },
        clear() {
            current = null;
        },
    };
}
