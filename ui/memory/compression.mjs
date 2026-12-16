/**
 * Pure compression candidate ordering and batch planning.
 *
 * No SillyTavern imports, model calls, or persistence. The caller supplies
 * exact or contract-approved token counts. A batch is a list of whole floors
 * or whole stale events; a single floor/event is never split.
 */

export const DEFAULT_OUTPUT_RESERVE_TOKENS = 2048;
export const DEFAULT_MAX_COMPRESSION_BATCHES = 5;

function isNonNegativeInteger(value) {
    return Number.isInteger(value) && value >= 0;
}

function isMessageId(value) {
    return Number.isInteger(value) && value >= 0;
}

function validUnit(unit) {
    if (!unit || typeof unit !== 'object') return false;
    if (!Array.isArray(unit.messageids) || unit.messageids.length === 0) return false;
    if (!unit.messageids.every(isMessageId)) return false;
    if (new Set(unit.messageids).size !== unit.messageids.length) return false;
    if (!isNonNegativeInteger(unit.tokens)) return false;
    return unit.kind === 'stale' || unit.kind === 'floor';
}

function flattenMessageIds(units) {
    const ids = [];
    for (const unit of units) {
        for (const id of unit.messageids) ids.push(id);
    }
    return ids;
}

/**
 * Order candidates per the compression rules:
 * valid stale events first by their minimum source messageid, then uncovered
 * floors by messageid. Protected floors (the newest floor) are excluded from
 * automatic floor candidates; stale events are not excluded by that protection.
 *
 * @param {{
 *   staleEvents?: Array<{messageids: number[], tokens: number}>,
 *   floors?: Array<{messageid: number, tokens: number}>,
 *   protectedMessageIds?: number[]
 * }} input
 */
export function orderCompressionCandidates(input) {
    if (!input || typeof input !== 'object') return { ok: false, reason: 'input_invalid' };
    const staleEvents = input.staleEvents ?? [];
    const floors = input.floors ?? [];
    const protectedMessageIds = input.protectedMessageIds ?? [];
    if (!Array.isArray(staleEvents)) return { ok: false, reason: 'staleEvents_invalid' };
    if (!Array.isArray(floors)) return { ok: false, reason: 'floors_invalid' };
    if (!Array.isArray(protectedMessageIds) || !protectedMessageIds.every(isMessageId)) {
        return { ok: false, reason: 'protectedMessageIds_invalid' };
    }
    const protectedSet = new Set(protectedMessageIds);

    const staleUnits = [];
    for (let index = 0; index < staleEvents.length; index += 1) {
        const event = staleEvents[index];
        if (!event || typeof event !== 'object'
            || !Array.isArray(event.messageids)
            || event.messageids.length === 0
            || !event.messageids.every(isMessageId)
            || new Set(event.messageids).size !== event.messageids.length
            || !isNonNegativeInteger(event.tokens)) {
            return { ok: false, reason: `staleEvent_${index}_invalid` };
        }
        staleUnits.push({
            kind: 'stale',
            messageids: Object.freeze([...event.messageids]),
            tokens: event.tokens,
            sortId: Math.min(...event.messageids),
            order: index,
        });
    }
    staleUnits.sort((a, b) => (a.sortId - b.sortId) || (a.order - b.order));

    const floorUnits = [];
    for (let index = 0; index < floors.length; index += 1) {
        const floor = floors[index];
        if (!floor || typeof floor !== 'object'
            || !isMessageId(floor.messageid)
            || !isNonNegativeInteger(floor.tokens)) {
            return { ok: false, reason: `floor_${index}_invalid` };
        }
        if (protectedSet.has(floor.messageid)) continue;
        floorUnits.push({
            kind: 'floor',
            messageids: Object.freeze([floor.messageid]),
            tokens: floor.tokens,
            sortId: floor.messageid,
            order: index,
        });
    }
    floorUnits.sort((a, b) => (a.sortId - b.sortId) || (a.order - b.order));

    const units = [...staleUnits, ...floorUnits].map((unit) => Object.freeze({
        kind: unit.kind,
        messageids: unit.messageids,
        tokens: unit.tokens,
    }));
    return { ok: true, units: Object.freeze(units) };
}

/**
 * Group ordered units into batches under `requestTokenBudget`.
 *
 * `fixedRequestTokens` must already include the system prompt, profile, entity
 * index and any tools. `outputReserveTokens` defaults to 2048 and is counted
 * against the same budget. A unit that cannot fit even in an empty batch is
 * skipped without blocking later units. Each stale event gets its own batch so
 * it can be re-summarised as one event; floors pack together. When `maxBatches`
 * is reached, remaining units stay for the next trigger.
 *
 * @param {{
 *   units: Array<{kind: 'stale' | 'floor', messageids: number[], tokens: number}>,
 *   requestTokenBudget: number,
 *   fixedRequestTokens: number,
 *   outputReserveTokens?: number,
 *   maxBatches?: number
 * }} input
 */
export function planCompressionBatches(input) {
    if (!input || typeof input !== 'object') return { ok: false, reason: 'input_invalid' };
    if (!Array.isArray(input.units)) return { ok: false, reason: 'units_invalid' };
    if (!Number.isInteger(input.requestTokenBudget) || input.requestTokenBudget < 1) {
        return { ok: false, reason: 'requestTokenBudget_invalid' };
    }
    if (!isNonNegativeInteger(input.fixedRequestTokens)) {
        return { ok: false, reason: 'fixedRequestTokens_invalid' };
    }
    const outputReserveTokens = input.outputReserveTokens ?? DEFAULT_OUTPUT_RESERVE_TOKENS;
    const maxBatches = input.maxBatches ?? DEFAULT_MAX_COMPRESSION_BATCHES;
    if (!isNonNegativeInteger(outputReserveTokens)) return { ok: false, reason: 'outputReserveTokens_invalid' };
    if (!Number.isInteger(maxBatches) || maxBatches < 1) return { ok: false, reason: 'maxBatches_invalid' };

    const availableTokens = input.requestTokenBudget - input.fixedRequestTokens - outputReserveTokens;
    if (availableTokens < 0) {
        return {
            ok: false,
            reason: 'fixed_over_budget',
            availableTokens,
        };
    }

    const units = [];
    for (let index = 0; index < input.units.length; index += 1) {
        const unit = input.units[index];
        if (!validUnit(unit)) return { ok: false, reason: `unit_${index}_invalid` };
        units.push(unit);
    }

    const batches = [];
    const skipped = [];
    let openBatch = null;
    let remaining = [];

    for (let index = 0; index < units.length; index += 1) {
        const unit = units[index];
        if (unit.tokens > availableTokens) {
            skipped.push(unit);
            continue;
        }
        if (unit.kind === 'stale') {
            if (batches.length >= maxBatches) {
                remaining = units.slice(index);
                break;
            }
            batches.push({ units: [unit], totalTokens: unit.tokens });
            openBatch = null;
            continue;
        }
        if (openBatch && openBatch.totalTokens + unit.tokens > availableTokens) {
            openBatch = null;
        }
        if (!openBatch) {
            if (batches.length >= maxBatches) {
                remaining = units.slice(index);
                break;
            }
            openBatch = { units: [], totalTokens: 0 };
            batches.push(openBatch);
        }
        openBatch.units.push(unit);
        openBatch.totalTokens += unit.tokens;
    }

    return {
        ok: true,
        availableTokens,
        batches: Object.freeze(batches.map((batch) => Object.freeze({
            units: Object.freeze([...batch.units]),
            messageids: Object.freeze(flattenMessageIds(batch.units)),
            totalTokens: batch.totalTokens,
        }))),
        skipped: Object.freeze([...skipped]),
        remaining: Object.freeze([...remaining]),
    };
}
