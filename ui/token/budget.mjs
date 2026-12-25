/**
 * Pure token-budget calculations for memory compression.
 *
 * No SillyTavern imports, network calls, or persistence. Token counts are
 * supplied by the caller from the Gateway counting contract; this module only
 * applies the documented budget rules.
 */

export const TOKEN_ROUNDING_UNIT = 512;

export const BUDGET_DEFAULTS = Object.freeze({
    contextTokenBudget: 63000,
    requestTokenBudget: 70000,
    compressionTriggerRatio: 0.95,
    compressionTargetTokens: 40000,
    maxInjectMessages: 16,
    maxInjectTokens: 24000,
    draftTokens: 512,
    maxCompressionBatches: 5,
});

function isNonNegativeInteger(value) {
    return Number.isInteger(value) && value >= 0;
}

function validCounts(input) {
    if (!input || typeof input !== 'object') return 'input_invalid';
    for (const key of ['fixedTokens', 'historyTokens', 'recallReserve', 'draftTokens']) {
        if (!isNonNegativeInteger(input[key])) return `${key}_invalid`;
    }
    return null;
}

function validConfig(input) {
    if (!input || typeof input !== 'object') return 'config_invalid';
    if (!Number.isInteger(input.contextTokenBudget) || input.contextTokenBudget < 1) return 'contextTokenBudget_invalid';
    if (typeof input.compressionTriggerRatio !== 'number'
        || !Number.isFinite(input.compressionTriggerRatio)
        || input.compressionTriggerRatio <= 0
        || input.compressionTriggerRatio > 1) return 'compressionTriggerRatio_invalid';
    if (!Number.isInteger(input.compressionTargetTokens) || input.compressionTargetTokens < 1) return 'compressionTargetTokens_invalid';
    return null;
}

/**
 * Round a non-negative token count to the nearest 512-token unit.
 * @param {number} value
 * @returns {number | null}
 */
export function roundTo512(value) {
    if (!isNonNegativeInteger(value)) return null;
    return Math.round(value / TOKEN_ROUNDING_UNIT) * TOKEN_ROUNDING_UNIT;
}

/**
 * Derive fixed injection tokens from the final request snapshot:
 * fixedTokens = totalInputTokens - visibleHistory - temporaryRecall.
 */
export function deriveFixedTokens(input) {
    if (!input || typeof input !== 'object') return { ok: false, reason: 'input_invalid' };
    for (const key of ['totalInputTokens', 'historyTokens', 'recallTokens']) {
        if (!isNonNegativeInteger(input[key])) return { ok: false, reason: `${key}_invalid` };
    }
    if (input.historyTokens + input.recallTokens > input.totalInputTokens) {
        return { ok: false, reason: 'fixed_negative' };
    }
    return {
        ok: true,
        fixedTokens: input.totalInputTokens - input.historyTokens - input.recallTokens,
    };
}

/**
 * Estimate the next normal request from its documented components.
 * The total is a sum, not a claim that the next request is already assembled.
 *
 * @param {{
 *   fixedTokens: number,
 *   historyTokens: number,
 *   recallReserve: number,
 *   draftTokens: number
 * }} input
 */
export function estimateNextRequest(input) {
    const invalid = validCounts(input);
    if (invalid) return { ok: false, reason: invalid };

    const breakdown = Object.freeze({
        fixedTokens: input.fixedTokens,
        historyTokens: input.historyTokens,
        recallReserve: input.recallReserve,
        draftTokens: input.draftTokens,
    });
    const total = input.fixedTokens + input.historyTokens + input.recallReserve + input.draftTokens;
    return { ok: true, total, roundedTotal: roundTo512(total), breakdown };
}

/**
 * Apply the compression trigger and choose the whole-floor retention boundary.
 *
 * `messages` are visible story floors in oldest-to-newest order. Each floor
 * carries `messageid` and its exact text token count. When triggered, floors
 * are retained from newest to oldest; after each added floor the total input
 * is rounded to 512 tokens before comparison with `compressionTargetTokens`.
 *
 * @param {{
 *   fixedTokens: number,
 *   messages: Array<{messageid: string | number, tokens: number}>,
 *   recallReserve: number,
 *   draftTokens: number,
 *   contextTokenBudget: number,
 *   compressionTriggerRatio: number,
 *   compressionTargetTokens: number
 * }} input
 */
export function planCompression(input) {
    if (!input || typeof input !== 'object') return { ok: false, reason: 'input_invalid' };
    const invalidConfig = validConfig(input);
    if (invalidConfig) return { ok: false, reason: invalidConfig };
    if (!isNonNegativeInteger(input.fixedTokens)) return { ok: false, reason: 'fixedTokens_invalid' };
    if (!isNonNegativeInteger(input.recallReserve)) return { ok: false, reason: 'recallReserve_invalid' };
    if (!isNonNegativeInteger(input.draftTokens)) return { ok: false, reason: 'draftTokens_invalid' };
    if (!Array.isArray(input.messages)) return { ok: false, reason: 'messages_invalid' };

    let historyTokens = 0;
    let previousMessageId = null;
    for (let index = 0; index < input.messages.length; index += 1) {
        const message = input.messages[index];
        if (!message || typeof message !== 'object'
            || !isNonNegativeInteger(message.messageid)
            || !isNonNegativeInteger(message.tokens)) {
            return { ok: false, reason: `message_${index}_invalid` };
        }
        // Oldest-to-newest order is required: retention walks from the newest
        // floor, so a reversed list would compress the newest floors instead.
        if (previousMessageId !== null && message.messageid <= previousMessageId) {
            return { ok: false, reason: 'messages_not_ascending' };
        }
        previousMessageId = message.messageid;
        historyTokens += message.tokens;
    }

    const trigger = input.contextTokenBudget * input.compressionTriggerRatio;
    const total = input.fixedTokens + historyTokens + input.recallReserve + input.draftTokens;
    const triggered = total >= trigger;
    const historyTarget = Math.max(
        0,
        input.compressionTargetTokens - input.fixedTokens - input.recallReserve - input.draftTokens,
    );
    const fixedOverTrigger = input.fixedTokens + input.recallReserve + input.draftTokens >= trigger;

    if (!triggered) {
        return {
            ok: true,
            triggered: false,
            total,
            trigger,
            historyTarget,
            historyTokens,
            retainedHistoryTokens: historyTokens,
            roundedTotal: roundTo512(total),
            keepCount: input.messages.length,
            compressCount: 0,
            compressMessageIds: [],
            fixedOverTrigger,
        };
    }

    let keepCount = 0;
    let retainedHistoryTokens = 0;
    for (let index = input.messages.length - 1; index >= 0; index -= 1) {
        const candidateTotal = input.fixedTokens
            + retainedHistoryTokens
            + input.messages[index].tokens
            + input.recallReserve
            + input.draftTokens;
        if (roundTo512(candidateTotal) > input.compressionTargetTokens) break;
        retainedHistoryTokens += input.messages[index].tokens;
        keepCount += 1;
    }

    // The newest floor is always retained; never split a floor.
    if (input.messages.length > 0 && keepCount === 0) {
        keepCount = 1;
        retainedHistoryTokens = input.messages[input.messages.length - 1].tokens;
    }

    const compressCount = input.messages.length - keepCount;
    const compressMessageIds = input.messages
        .slice(0, compressCount)
        .map((message) => message.messageid);

    return {
        ok: true,
        triggered: true,
        total,
        trigger,
        historyTarget,
        historyTokens,
        retainedHistoryTokens,
        roundedTotal: roundTo512(
            input.fixedTokens + retainedHistoryTokens + input.recallReserve + input.draftTokens,
        ),
        keepCount,
        compressCount,
        compressMessageIds,
        fixedOverTrigger,
    };
}
