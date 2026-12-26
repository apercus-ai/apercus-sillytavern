/**
 * Actual usage anchor and local-increment calibration (§5.2, §5.7).
 *
 * A trusted Gateway usage anchor is `exact` and belongs to the current chat /
 * model. Subsequent requests are estimated as anchor actual + local delta
 * (optionally scaled by the calibrated ratio). Delta calibration uses two
 * consecutive anchors: only a positive actual delta and positive local delta
 * with ratio in [0.3, 3.0] is accepted; non-positive deltas, out-of-range
 * ratios, chat/model/tokenizer/catalog/epoch/structure mismatches discard the
 * calibration and never inflate a budget claim.
 */

import { LOCAL_TOKENIZER, isConfirmedO200kModel, isLocalTokenizer } from './model-assets.mjs';

export const MIN_CALIBRATION_RATIO = 0.3;
export const MAX_CALIBRATION_RATIO = 3.0;

function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonNegativeInteger(value) {
    return Number.isInteger(value) && value >= 0;
}

function isNonEmptyString(value) {
    return typeof value === 'string' && value.length > 0;
}

function validRevisionValue(value) {
    return isNonEmptyString(value) || isNonNegativeInteger(value);
}

/**
 * Validate and normalize a trusted actual usage anchor.
 */
export function validateActualUsageAnchor(input) {
    if (!isPlainObject(input)) return { ok: false, reason: 'anchor_invalid' };
    if (!isNonEmptyString(input.chatId)) return { ok: false, reason: 'chat_id_invalid' };
    if (!isNonEmptyString(input.modelId)) return { ok: false, reason: 'model_id_invalid' };
    if (!isConfirmedO200kModel(input.modelId)) return { ok: false, reason: 'model_unverified' };
    if (!isNonEmptyString(input.structureKey)) return { ok: false, reason: 'structure_key_invalid' };
    if (!isLocalTokenizer(input.tokenizer)) return { ok: false, reason: 'tokenizer_invalid' };
    if (!isNonNegativeInteger(input.totalInputTokens)) return { ok: false, reason: 'total_input_invalid' };
    if (!isNonNegativeInteger(input.localTokens)) return { ok: false, reason: 'local_tokens_invalid' };
    if (input.source !== 'actual') {
        return { ok: false, reason: 'source_invalid' };
    }
    if (input.accuracy !== 'exact') {
        return { ok: false, reason: 'accuracy_invalid' };
    }
    if (input.scope !== 'request') {
        return { ok: false, reason: 'scope_invalid' };
    }
    if (input.catalogRevision !== undefined && !isNonEmptyString(input.catalogRevision)) {
        return { ok: false, reason: 'catalog_revision_invalid' };
    }
    if (input.epoch !== undefined && !validRevisionValue(input.epoch)) {
        return { ok: false, reason: 'epoch_invalid' };
    }
    if (input.requestSeq !== undefined && !validRevisionValue(input.requestSeq)) {
        return { ok: false, reason: 'request_seq_invalid' };
    }

    const anchor = {
        source: 'actual',
        accuracy: 'exact',
        scope: 'request',
        chatId: input.chatId,
        modelId: input.modelId,
        structureKey: input.structureKey,
        tokenizer: {
            id: input.tokenizer.id,
            family: input.tokenizer.family,
            encoding: input.tokenizer.encoding,
            version: input.tokenizer.version,
        },
        totalInputTokens: input.totalInputTokens,
        localTokens: input.localTokens,
    };
    if (input.catalogRevision !== undefined) anchor.catalogRevision = input.catalogRevision;
    if (input.epoch !== undefined) anchor.epoch = input.epoch;
    if (input.requestSeq !== undefined) anchor.requestSeq = input.requestSeq;
    return { ok: true, anchor: Object.freeze(anchor) };
}

/**
 * Calibrate a local ratio from consecutive anchor deltas. Boundary values
 * 0.3 and 3.0 are accepted.
 */
export function computeCalibrationRatio(deltaActual, deltaLocal) {
    if (typeof deltaActual !== 'number' || typeof deltaLocal !== 'number'
        || !Number.isFinite(deltaActual) || !Number.isFinite(deltaLocal)) {
        return { ok: false, reason: 'delta_invalid' };
    }
    if (deltaActual <= 0 || deltaLocal <= 0) {
        return { ok: false, reason: 'delta_non_positive' };
    }
    const ratio = deltaActual / deltaLocal;
    if (!Number.isFinite(ratio) || ratio < MIN_CALIBRATION_RATIO || ratio > MAX_CALIBRATION_RATIO) {
        return { ok: false, reason: 'ratio_out_of_range' };
    }
    return { ok: true, ratio };
}

/**
 * Estimate the next request from an anchor plus local delta. Structure change
 * keeps the anchor for incremental updates but is reported for visibility.
 */
export function estimateAnchoredTotal(input) {
    if (!isPlainObject(input) || !isPlainObject(input.anchor)) {
        return { ok: false, reason: 'anchor_invalid' };
    }
    const { anchor, localTokens } = input;
    if (!isNonNegativeInteger(localTokens)) return { ok: false, reason: 'local_tokens_invalid' };
    if (!isNonNegativeInteger(anchor.totalInputTokens) || !isNonNegativeInteger(anchor.localTokens)) {
        return { ok: false, reason: 'anchor_invalid' };
    }
    let ratio = 1;
    if (input.ratio !== undefined && input.ratio !== null) {
        if (typeof input.ratio !== 'number' || !Number.isFinite(input.ratio)
            || input.ratio < MIN_CALIBRATION_RATIO || input.ratio > MAX_CALIBRATION_RATIO) {
            return { ok: false, reason: 'ratio_invalid' };
        }
        ratio = input.ratio;
    }
    const deltaLocal = localTokens - anchor.localTokens;
    const raw = anchor.totalInputTokens + deltaLocal * ratio;
    const total = Math.max(0, Math.round(raw));
    return {
        ok: true,
        total,
        anchored: true,
        ratio: input.ratio === undefined || input.ratio === null ? null : ratio,
        appliedRatio: ratio,
        deltaLocal,
        structureChanged: typeof input.structureKey === 'string'
            && input.structureKey !== anchor.structureKey,
    };
}

function sameCalibrationIdentity(previous, next) {
    if (previous.chatId !== next.chatId) return false;
    if (previous.modelId !== next.modelId) return false;
    if (previous.tokenizer.id !== next.tokenizer.id
        || previous.tokenizer.family !== next.tokenizer.family
        || previous.tokenizer.encoding !== next.tokenizer.encoding
        || previous.tokenizer.version !== next.tokenizer.version) {
        return false;
    }
    if (!isNonEmptyString(previous.catalogRevision) || !isNonEmptyString(next.catalogRevision)
        || previous.catalogRevision !== next.catalogRevision) {
        return false;
    }
    if (previous.epoch === undefined || next.epoch === undefined || previous.epoch !== next.epoch) {
        return false;
    }
    return true;
}

export function createUsageAnchorTracker() {
    let anchor = null;
    let ratio = null;

    function recordActualUsage(input) {
        const validated = validateActualUsageAnchor(input);
        if (!validated.ok) return validated;
        const next = validated.anchor;
        let calibration;

        if (anchor === null) {
            calibration = {
                applied: false,
                discarded: false,
                reason: 'no_previous_anchor',
            };
            ratio = null;
        } else if (!sameCalibrationIdentity(anchor, next)) {
            calibration = {
                applied: false,
                discarded: true,
                reason: 'identity_mismatch',
            };
            ratio = null;
        } else if (anchor.structureKey !== next.structureKey) {
            calibration = {
                applied: false,
                discarded: true,
                reason: 'structure_changed',
            };
            ratio = null;
        } else {
            const deltaActual = next.totalInputTokens - anchor.totalInputTokens;
            const deltaLocal = next.localTokens - anchor.localTokens;
            const computed = computeCalibrationRatio(deltaActual, deltaLocal);
            if (computed.ok) {
                ratio = computed.ratio;
                calibration = {
                    applied: true,
                    discarded: false,
                    ratio,
                    deltaActual,
                    deltaLocal,
                };
            } else {
                // Keep a previously accepted ratio (if any); never fabricate a
                // new one from a non-positive delta or an out-of-range ratio.
                calibration = {
                    applied: false,
                    discarded: true,
                    reason: computed.reason,
                    deltaActual,
                    deltaLocal,
                };
            }
        }

        anchor = next;
        return {
            ok: true,
            anchor,
            ratio,
            calibration,
        };
    }

    function estimate(input) {
        if (anchor === null) return { ok: false, reason: 'anchor_missing' };
        if (!isPlainObject(input)) return { ok: false, reason: 'input_invalid' };
        if (!isNonEmptyString(input.chatId) || !isNonEmptyString(input.modelId)) {
            return { ok: false, reason: 'identity_invalid' };
        }
        if (!isConfirmedO200kModel(anchor.modelId) || !isConfirmedO200kModel(input.modelId)) {
            return { ok: false, reason: 'model_unverified' };
        }
        if (!isNonEmptyString(input.structureKey)) return { ok: false, reason: 'structure_key_invalid' };
        if (!isNonNegativeInteger(input.localTokens)) return { ok: false, reason: 'local_tokens_invalid' };
        if (anchor.chatId !== input.chatId) return { ok: false, reason: 'chat_mismatch' };
        if (anchor.modelId !== input.modelId) return { ok: false, reason: 'model_mismatch' };
        if (input.tokenizer !== undefined && !isLocalTokenizer(input.tokenizer)) {
            return { ok: false, reason: 'tokenizer_mismatch' };
        }
        const estimated = estimateAnchoredTotal({
            anchor,
            localTokens: input.localTokens,
            ratio,
            structureKey: input.structureKey,
        });
        if (!estimated.ok) return estimated;
        return estimated;
    }

    return {
        recordActualUsage,
        estimate,
        getAnchor() {
            return anchor;
        },
        getRatio() {
            return ratio;
        },
        reset() {
            anchor = null;
            ratio = null;
        },
    };
}

export { LOCAL_TOKENIZER };
