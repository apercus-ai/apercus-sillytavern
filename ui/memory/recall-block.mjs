/**
 * Build one recall injection block from resolved, verified events.
 *
 * Pure: all token counts and message texts are supplied by the caller, who
 * resolves entries, checks source identities and runs the memory-1 count
 * interface. Planning follows `memory-retrieval.md` §4.5: model order, first
 * three events may inject sources, later events inject only `s`, then eligible
 * neighbor floors while both caps hold.
 */

import { planRecallInjection, planRecallNeighborFloors } from './injection.mjs';
import { renderRecallBlock } from './recall-prompt.mjs';

export { effectiveRecallTokens } from '../token/budget.mjs';

function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonNegativeInteger(value) {
    return Number.isInteger(value) && value >= 0;
}

/**
 * @param {{
 *   events: Array<{id:string, s:string, summaryTokens:number,
 *                  sources:Array<{messageid:number, tokens:number, text:string}>}>,
 *   maxInjectMessages?: number,
 *   maxInjectTokens?: number,
 *   neighbors?: Array<{messageid:number, tokens:number, eligible:boolean, text:string}>
 * }} input
 */
export function buildRecallBlockFromPlan(input) {
    if (!isPlainObject(input) || !Array.isArray(input.events)) {
        return { ok: false, reason: 'input_invalid' };
    }
    const events = [];
    for (let index = 0; index < input.events.length; index += 1) {
        const event = input.events[index];
        if (!isPlainObject(event) || typeof event.id !== 'string'
            || typeof event.s !== 'string' || event.s.length === 0
            || !isNonNegativeInteger(event.summaryTokens)
            || !Array.isArray(event.sources) || event.sources.length === 0) {
            return { ok: false, reason: `event_${index}_invalid` };
        }
        const sources = [];
        for (let s = 0; s < event.sources.length; s += 1) {
            const source = event.sources[s];
            if (!isPlainObject(source) || !isNonNegativeInteger(source.messageid)
                || !isNonNegativeInteger(source.tokens) || typeof source.text !== 'string') {
                return { ok: false, reason: `event_${index}_source_${s}_invalid` };
            }
            sources.push(source);
        }
        events.push({ ...event, sources });
    }

    const planned = planRecallInjection({
        events: events.map((event) => ({
            id: event.id,
            sources: event.sources.map((source) => ({
                messageid: source.messageid,
                tokens: source.tokens,
            })),
            summaryTokens: event.summaryTokens,
        })),
        maxInjectMessages: input.maxInjectMessages,
        maxInjectTokens: input.maxInjectTokens,
    });
    if (!planned.ok) return planned;

    const eventById = new Map(events.map((event) => [event.id, event]));
    const parts = [];
    const sourceMessageIds = [];
    for (const item of planned.selected) {
        const event = eventById.get(item.eventId);
        if (item.mode === 'sources') {
            for (const messageid of item.messageids) {
                const source = event.sources.find((candidate) => candidate.messageid === messageid);
                parts.push(source.text);
                sourceMessageIds.push(messageid);
            }
        } else {
            parts.push(event.s);
        }
    }

    let reserveTokens = planned.usedTokens;
    let addedNeighborIds = [];
    if (sourceMessageIds.length > 0 && Array.isArray(input.neighbors)
        && planned.remainingMessages > 0 && planned.remainingTokens > 0) {
        const neighborPlan = planRecallNeighborFloors({
            sourceMessageIds,
            neighbors: input.neighbors.map((neighbor) => ({
                messageid: neighbor.messageid,
                tokens: neighbor.tokens,
                eligible: neighbor.eligible === true,
            })),
            remainingMessages: planned.remainingMessages,
            remainingTokens: planned.remainingTokens,
        });
        if (neighborPlan.ok) {
            const byId = new Map(input.neighbors.map((neighbor) => [neighbor.messageid, neighbor]));
            for (const messageid of neighborPlan.addedMessageIds) {
                const neighbor = byId.get(messageid);
                if (neighbor && typeof neighbor.text === 'string') {
                    parts.push(neighbor.text);
                    addedNeighborIds.push(messageid);
                }
            }
            reserveTokens = planned.usedTokens + neighborPlan.usedTokens;
        }
    }

    if (parts.length === 0) {
        return {
            ok: true,
            block: null,
            reserveTokens: 0,
            selected: planned.selected,
            droppedEventIds: planned.droppedEventIds,
            addedNeighborIds,
        };
    }
    const rendered = renderRecallBlock(parts);
    if (!rendered.ok) return { ok: false, reason: rendered.reason };
    return {
        ok: true,
        block: rendered.block,
        reserveTokens,
        selected: planned.selected,
        droppedEventIds: planned.droppedEventIds,
        addedNeighborIds,
    };
}
