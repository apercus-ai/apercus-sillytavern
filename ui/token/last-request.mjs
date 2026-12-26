/**
 * In-memory last final request snapshot.
 *
 * Stores token counts, component totals and tokenizer metadata only. Never
 * stores request text/body. Missing identity fields fail closed; callers must
 * pass the current identity on read so chat, model, catalog, epoch, request
 * sequence or request-shape changes invalidate immediately. A snapshot is
 * always an actual-usage anchor paired with local history (fixedTokens can
 * only be derived from that legal pairing).
 */

import { deriveFixedTokens } from './budget.mjs';
import { sameTokenizer, tokenizerHasExactKeys } from './model-assets.mjs';

const SNAPSHOT_KEYS = new Set([
    'chatId',
    'modelId',
    'catalogRevision',
    'epoch',
    'requestSeq',
    'structureKey',
    'source',
    'totalInputTokens',
    'historyTokens',
    'recallTokens',
    'accuracy',
    'countedBy',
    'tokenizer',
    'historySource',
]);
const COUNTED_BY = new Set(['gateway']);
const ACCURACIES = new Set(['exact']);
const SOURCES = new Set(['actual']);

function isNonEmptyString(value) {
    return typeof value === 'string' && value.length > 0;
}

function isNonNegativeInteger(value) {
    return Number.isInteger(value) && value >= 0;
}

function isRevisionValue(value) {
    return isNonNegativeInteger(value) || isNonEmptyString(value);
}

function validTokenizer(tokenizer) {
    if (!tokenizer || typeof tokenizer !== 'object' || Array.isArray(tokenizer)) return false;
    if (!tokenizerHasExactKeys(tokenizer)) return false;
    for (const key of ['id', 'family', 'encoding', 'version']) {
        if (!isNonEmptyString(tokenizer[key])) return false;
    }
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
    if (input.epoch === undefined || !isRevisionValue(input.epoch)) {
        return { ok: false, reason: 'epoch_invalid' };
    }
    if (input.requestSeq === undefined || !isRevisionValue(input.requestSeq)) {
        return { ok: false, reason: 'requestSeq_invalid' };
    }
    if (!SOURCES.has(input.source)) return { ok: false, reason: 'source_invalid' };
    if (!ACCURACIES.has(input.accuracy)) return { ok: false, reason: 'accuracy_invalid' };
    if (input.countedBy !== undefined) {
        if (typeof input.countedBy !== 'string' || !COUNTED_BY.has(input.countedBy)) {
            return { ok: false, reason: 'countedBy_invalid' };
        }
    }
    if (!validTokenizer(input.tokenizer)) return { ok: false, reason: 'tokenizer_invalid' };
    if (input.historySource !== undefined && input.historySource !== 'local') {
        return { ok: false, reason: 'history_source_invalid' };
    }

    const derived = deriveFixedTokens({
        ...input,
        historySource: input.historySource === undefined ? 'local' : input.historySource,
    });
    if (!derived.ok) return derived;

    const tokenizer = {
        id: input.tokenizer.id,
        family: input.tokenizer.family,
        encoding: input.tokenizer.encoding,
        version: input.tokenizer.version,
    };
    const snapshot = Object.freeze({
        chatId: input.chatId,
        modelId: input.modelId,
        catalogRevision: input.catalogRevision,
        epoch: input.epoch,
        requestSeq: input.requestSeq,
        structureKey: input.structureKey,
        source: input.source,
        totalInputTokens: input.totalInputTokens,
        historyTokens: input.historyTokens,
        recallTokens: input.recallTokens,
        fixedTokens: derived.fixedTokens,
        accuracy: input.accuracy,
        ...(input.countedBy === undefined ? {} : { countedBy: input.countedBy }),
        tokenizer: Object.freeze(tokenizer),
    });
    return { ok: true, snapshot };
}

export function isLastRequestSnapshotValid(snapshot, identity) {
    if (!snapshot || typeof snapshot !== 'object' || !identity || typeof identity !== 'object') {
        return { ok: false, reason: 'input_invalid' };
    }
    if (typeof identity.chatId !== 'string' || typeof identity.modelId !== 'string'
        || typeof identity.catalogRevision !== 'string' || typeof identity.structureKey !== 'string'
        || identity.epoch === undefined || !isRevisionValue(identity.epoch)
        || identity.requestSeq === undefined || !isRevisionValue(identity.requestSeq)) {
        return { ok: false, reason: 'identity_invalid' };
    }
    if (identity.chatId !== snapshot.chatId) return { ok: false, reason: 'chat_changed' };
    if (identity.modelId !== snapshot.modelId) return { ok: false, reason: 'model_changed' };
    if (identity.catalogRevision !== snapshot.catalogRevision) {
        return { ok: false, reason: 'catalog_changed' };
    }
    if (identity.epoch !== snapshot.epoch) return { ok: false, reason: 'epoch_changed' };
    if (identity.requestSeq !== snapshot.requestSeq) {
        return { ok: false, reason: 'request_seq_changed' };
    }
    if (identity.structureKey !== snapshot.structureKey) {
        return { ok: false, reason: 'structure_changed' };
    }
    if (identity.source !== undefined && identity.source !== snapshot.source) {
        return { ok: false, reason: 'source_changed' };
    }
    if (identity.tokenizer !== undefined && !sameTokenizer(identity.tokenizer, snapshot.tokenizer)) {
        return { ok: false, reason: 'tokenizer_changed' };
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
        getCurrent() {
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
