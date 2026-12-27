/**
 * One compression round: trigger, boundary, ordering, batching, model calls,
 * validation, writeback, retry and pause.
 *
 * No SillyTavern imports and no schema. Every model- or data-facing step is an
 * injected async function supplied by the caller; tests pass fakes. Counts must
 * come from the Gateway counting contract; this module never estimates.
 */

import { planCompression } from '../token/budget.mjs';
import {
    orderCompressionCandidates,
    planCompressionBatches,
    DEFAULT_OUTPUT_RESERVE_TOKENS,
    DEFAULT_MAX_COMPRESSION_BATCHES,
} from './compression.mjs';

function validConfig(config) {
    if (!config || typeof config !== 'object') return 'config_invalid';
    if (!Number.isInteger(config.contextTokenBudget) || config.contextTokenBudget < 1) {
        return 'contextTokenBudget_invalid';
    }
    if (typeof config.compressionTriggerRatio !== 'number'
        || !Number.isFinite(config.compressionTriggerRatio)
        || config.compressionTriggerRatio <= 0
        || config.compressionTriggerRatio > 1) return 'compressionTriggerRatio_invalid';
    if (!Number.isInteger(config.compressionTargetTokens) || config.compressionTargetTokens < 1) {
        return 'compressionTargetTokens_invalid';
    }
    if (!Number.isInteger(config.requestTokenBudget) || config.requestTokenBudget < 1) {
        return 'requestTokenBudget_invalid';
    }
    return null;
}

function validHooks(input) {
    for (const key of ['countTokens', 'buildRequest', 'requestSummary', 'parseEvents', 'applyBatch']) {
        if (typeof input[key] !== 'function') return `${key}_invalid`;
    }
    return null;
}

/**
 * @param {{
 *   config: {contextTokenBudget:number, compressionTriggerRatio:number,
 *            compressionTargetTokens:number, requestTokenBudget:number},
 *   fixedTokens: number,
 *   recallReserve: number,
 *   draftTokens: number,
 *   fixedRequestTokens: number,
 *   outputReserveTokens?: number,
 *   maxBatches?: number,
 *   messages: Array<{messageid:number, text:string}>,
 *   staleEvents?: Array<{messageids:number[], tokens:number}>,
 *   protectedMessageIds?: number[],
 *   countTokens: (text: string) => Promise<number>,
 *   buildRequest: (batch: object) => Promise<object>,
 *   requestSummary: (request: object) => Promise<{ok:true,text:string}|{ok:false,kind:string}>,
 *   parseEvents: (text: string, batch: object) => Promise<{ok:true,events:any[]}|{ok:false,kind:string}>,
 *   applyBatch: (batch: object, events: any[]) => Promise<{ok:true}|{ok:false,kind:string}>,
 *   onFailure?: (info: {batch: object, kind: string}) => Promise<void> | void,
 *   isPaused?: () => boolean
 * }} input
 */
export async function runCompressionRound(input) {
    if (!input || typeof input !== 'object') return { ok: false, reason: 'input_invalid' };
    const configError = validConfig(input.config);
    if (configError) return { ok: false, reason: configError };
    const hookError = validHooks(input);
    if (hookError) return { ok: false, reason: hookError };
    if (!Number.isInteger(input.fixedTokens) || input.fixedTokens < 0) {
        return { ok: false, reason: 'fixedTokens_invalid' };
    }
    if (!Number.isInteger(input.recallReserve) || input.recallReserve < 0) {
        return { ok: false, reason: 'recallReserve_invalid' };
    }
    if (!Number.isInteger(input.draftTokens) || input.draftTokens < 0) {
        return { ok: false, reason: 'draftTokens_invalid' };
    }
    if (!Number.isInteger(input.fixedRequestTokens) || input.fixedRequestTokens < 0) {
        return { ok: false, reason: 'fixedRequestTokens_invalid' };
    }
    if (!Array.isArray(input.messages)) return { ok: false, reason: 'messages_invalid' };
    for (let index = 0; index < input.messages.length; index += 1) {
        const message = input.messages[index];
        if (!message || typeof message !== 'object'
            || !Number.isInteger(message.messageid)
            || typeof message.text !== 'string') {
            return { ok: false, reason: `message_${index}_invalid` };
        }
    }
    const outputReserveTokens = input.outputReserveTokens ?? DEFAULT_OUTPUT_RESERVE_TOKENS;
    const maxBatches = input.maxBatches ?? DEFAULT_MAX_COMPRESSION_BATCHES;
    if (!Number.isInteger(outputReserveTokens) || outputReserveTokens < 0) {
        return { ok: false, reason: 'outputReserveTokens_invalid' };
    }
    if (!Number.isInteger(maxBatches) || maxBatches < 1) {
        return { ok: false, reason: 'maxBatches_invalid' };
    }

    const floors = [];
    for (const message of input.messages) {
        let tokens;
        try {
            tokens = await input.countTokens(message.text);
        } catch {
            return { ok: false, reason: `count_${message.messageid}_failed` };
        }
        // A zero count for non-empty text is a counting failure, not a fact.
        if (!Number.isInteger(tokens) || tokens < 0
            || (tokens === 0 && message.text.length > 0)) {
            return { ok: false, reason: `count_${message.messageid}_invalid` };
        }
        floors.push({ messageid: message.messageid, tokens });
    }

    const plan = planCompression({
        fixedTokens: input.fixedTokens,
        messages: floors,
        recallReserve: input.recallReserve,
        draftTokens: input.draftTokens,
        contextTokenBudget: input.config.contextTokenBudget,
        compressionTriggerRatio: input.config.compressionTriggerRatio,
        compressionTargetTokens: input.config.compressionTargetTokens,
    });
    if (!plan.ok) return plan;
    if (!plan.triggered) {
        return {
            ok: true,
            triggered: false,
            total: plan.total,
            trigger: plan.trigger,
            historyTarget: plan.historyTarget,
            historyTokens: plan.historyTokens,
        };
    }

    const compressible = new Set(plan.compressMessageIds);
    const ordered = orderCompressionCandidates({
        staleEvents: input.staleEvents ?? [],
        floors: floors.filter((floor) => compressible.has(floor.messageid)),
        protectedMessageIds: input.protectedMessageIds
            ?? (floors.length > 0 ? [floors[floors.length - 1].messageid] : []),
    });
    if (!ordered.ok) return ordered;

    const batchesPlan = planCompressionBatches({
        units: ordered.units,
        requestTokenBudget: input.config.requestTokenBudget,
        fixedRequestTokens: input.fixedRequestTokens,
        outputReserveTokens,
        maxBatches,
    });
    if (!batchesPlan.ok) return batchesPlan;

    const result = {
        ok: true,
        triggered: true,
        plan,
        availableTokens: batchesPlan.availableTokens,
        batchesPlanned: batchesPlan.batches.length,
        batchesRun: 0,
        batchesDiscarded: 0,
        batchesSkipped: batchesPlan.skipped.length,
        remainingUnits: batchesPlan.remaining.length,
        pausedByFailure: false,
        stoppedByPause: false,
        failures: [],
    };

    const safeIsPaused = () => {
        if (typeof input.isPaused !== 'function') return false;
        try {
            return input.isPaused() === true;
        } catch {
            return true;
        }
    };

    for (const batch of batchesPlan.batches) {
        if (safeIsPaused()) {
            result.stoppedByPause = true;
            break;
        }
        let failureKind = null;
        let discarded = false;
        for (let attempt = 1; attempt <= 2; attempt += 1) {
            if (attempt > 1 && safeIsPaused()) {
                result.stoppedByPause = true;
                failureKind = null;
                break;
            }
            let request;
            try {
                request = await input.buildRequest(batch);
            } catch {
                request = null;
            }
            if (!request) {
                failureKind = 'request_failed';
                continue;
            }
            let response;
            try {
                response = await input.requestSummary(request);
            } catch {
                failureKind = 'request_failed';
                continue;
            }
            if (!response || response.ok !== true || typeof response.text !== 'string') {
                failureKind = 'request_failed';
                continue;
            }
            let parsed;
            try {
                parsed = await input.parseEvents(response.text, batch);
            } catch {
                failureKind = 'invalid_output';
                continue;
            }
            if (!parsed || parsed.ok !== true || !Array.isArray(parsed.events)) {
                failureKind = 'invalid_output';
                continue;
            }
            let applied;
            try {
                applied = await input.applyBatch(batch, parsed.events);
            } catch {
                failureKind = 'apply_failed';
                continue;
            }
            if (!applied || applied.ok !== true) {
                // Source-change discards are not failures: no retry, no pause.
                if (applied && applied.pause === false) {
                    failureKind = null;
                    discarded = true;
                    result.batchesDiscarded += 1;
                    break;
                }
                failureKind = applied?.kind ?? 'apply_failed';
                continue;
            }
            failureKind = null;
            break;
        }

        if (result.stoppedByPause) break;
        if (discarded) continue;
        if (failureKind) {
            result.pausedByFailure = true;
            result.failures.push({ batch, kind: failureKind });
            if (typeof input.onFailure === 'function') {
                try {
                    await input.onFailure({ batch, kind: failureKind });
                } catch {
                    // Failure recording is best effort; the pause still holds.
                }
            }
            break;
        }
        result.batchesRun += 1;
    }

    return result;
}
