/**
 * Pure recall injection budget planning.
 *
 * No SillyTavern imports, prompt writes, or persistence. The caller resolves
 * valid entries and current token counts before passing events here.
 */

export const DEFAULT_MAX_INJECT_MESSAGES = 16;
export const DEFAULT_MAX_INJECT_TOKENS = 24000;
export const DEFAULT_MAX_SOURCE_EVENTS = 3;

function isNonNegativeInteger(value) {
    return Number.isInteger(value) && value >= 0;
}

function validEvent(event) {
    if (!event || typeof event !== 'object') return false;
    if (typeof event.id !== 'string' || event.id.length === 0) return false;
    if (!Array.isArray(event.sources) || event.sources.length === 0) return false;
    for (const source of event.sources) {
        if (!source || typeof source !== 'object'
            || !isNonNegativeInteger(source.messageid)
            || !isNonNegativeInteger(source.tokens)) return false;
    }
    if (!isNonNegativeInteger(event.summaryTokens)) return false;
    return true;
}

/**
 * Plan one recall injection under the independent message/token caps.
 *
 * Each event is an atomic candidate:
 * 1. all source messages fit -> inject sources (only the first 3 events in
 *    model order may inject sources; the 4th onwards inject the summary `s`);
 * 2. they do not fit or the event is past the source cap -> fall back to the
 *    event summary if that fits;
 * 3. otherwise drop the event.
 * A dropped event never blocks later events.
 */
export function planRecallInjection(input) {
    if (!input || typeof input !== 'object') return { ok: false, reason: 'input_invalid' };
    if (!Array.isArray(input.events)) return { ok: false, reason: 'events_invalid' };
    const maxInjectMessages = input.maxInjectMessages ?? DEFAULT_MAX_INJECT_MESSAGES;
    const maxInjectTokens = input.maxInjectTokens ?? DEFAULT_MAX_INJECT_TOKENS;
    const maxSourceEvents = input.maxSourceEvents ?? DEFAULT_MAX_SOURCE_EVENTS;
    if (!Number.isInteger(maxInjectMessages) || maxInjectMessages < 1) {
        return { ok: false, reason: 'maxInjectMessages_invalid' };
    }
    if (!Number.isInteger(maxInjectTokens) || maxInjectTokens < 1) {
        return { ok: false, reason: 'maxInjectTokens_invalid' };
    }
    if (!Number.isInteger(maxSourceEvents) || maxSourceEvents < 0) {
        return { ok: false, reason: 'maxSourceEvents_invalid' };
    }

    const events = [];
    for (let index = 0; index < input.events.length; index += 1) {
        const event = input.events[index];
        if (!validEvent(event)) return { ok: false, reason: `event_${index}_invalid` };
        events.push(event);
    }

    let usedTokens = 0;
    let usedMessages = 0;
    const selected = [];
    const droppedEventIds = [];

    for (let eventIndex = 0; eventIndex < events.length; eventIndex += 1) {
        const event = events[eventIndex];
        const sourceTokens = event.sources.reduce((sum, source) => sum + source.tokens, 0);
        const sourceCount = event.sources.length;
        const mayInjectSources = eventIndex < maxSourceEvents;
        if (mayInjectSources
            && usedMessages + sourceCount <= maxInjectMessages
            && usedTokens + sourceTokens <= maxInjectTokens) {
            selected.push({
                eventId: event.id,
                mode: 'sources',
                messageids: event.sources.map((source) => source.messageid),
                messageCount: sourceCount,
                tokens: sourceTokens,
            });
            usedMessages += sourceCount;
            usedTokens += sourceTokens;
            continue;
        }

        if (usedMessages + 1 <= maxInjectMessages
            && usedTokens + event.summaryTokens <= maxInjectTokens) {
            selected.push({
                eventId: event.id,
                mode: 'summary',
                messageids: [],
                messageCount: 1,
                tokens: event.summaryTokens,
            });
            usedMessages += 1;
            usedTokens += event.summaryTokens;
            continue;
        }

        droppedEventIds.push(event.id);
    }

    return {
        ok: true,
        maxInjectMessages,
        maxInjectTokens,
        maxSourceEvents,
        selected,
        droppedEventIds,
        usedMessages,
        usedTokens,
        remainingMessages: maxInjectMessages - usedMessages,
        remainingTokens: maxInjectTokens - usedTokens,
    };
}

/**
 * Plan neighbor floors after source events were selected.
 *
 * Candidates are recorded messageids ±1 around selected source floors. The
 * caller marks each candidate `eligible` only when it is hiddenByMemory, hidden
 * now and covered by a valid Entry. Whole floors are admitted in ascending
 * messageid order while both remaining caps hold.
 */
export function planRecallNeighborFloors(input) {
    if (!input || typeof input !== 'object') return { ok: false, reason: 'input_invalid' };
    if (!Array.isArray(input.sourceMessageIds)) return { ok: false, reason: 'sources_invalid' };
    for (let index = 0; index < input.sourceMessageIds.length; index += 1) {
        if (!isNonNegativeInteger(input.sourceMessageIds[index])) {
            return { ok: false, reason: `source_${index}_invalid` };
        }
    }
    if (!isNonNegativeInteger(input.remainingMessages)
        || !isNonNegativeInteger(input.remainingTokens)) {
        return { ok: false, reason: 'remaining_invalid' };
    }
    if (!Array.isArray(input.neighbors)) return { ok: false, reason: 'neighbors_invalid' };

    const byId = new Map();
    for (let index = 0; index < input.neighbors.length; index += 1) {
        const neighbor = input.neighbors[index];
        if (!neighbor || typeof neighbor !== 'object'
            || !isNonNegativeInteger(neighbor.messageid)
            || !isNonNegativeInteger(neighbor.tokens)
            || typeof neighbor.eligible !== 'boolean') {
            return { ok: false, reason: `neighbor_${index}_invalid` };
        }
        if (byId.has(neighbor.messageid)) {
            return { ok: false, reason: `neighbor_${index}_duplicate` };
        }
        byId.set(neighbor.messageid, neighbor);
    }

    const sourceSet = new Set(input.sourceMessageIds);
    const candidateIds = new Set();
    for (const messageid of input.sourceMessageIds) {
        if (messageid > 0) candidateIds.add(messageid - 1);
        candidateIds.add(messageid + 1);
    }
    const ordered = [...candidateIds]
        .filter((messageid) => !sourceSet.has(messageid))
        .sort((a, b) => a - b);

    let usedMessages = 0;
    let usedTokens = 0;
    const addedMessageIds = [];
    const skippedMessageIds = [];
    for (const messageid of ordered) {
        const neighbor = byId.get(messageid);
        if (!neighbor) continue;
        if (!neighbor.eligible) {
            skippedMessageIds.push(messageid);
            continue;
        }
        if (usedMessages + 1 <= input.remainingMessages
            && usedTokens + neighbor.tokens <= input.remainingTokens) {
            addedMessageIds.push(messageid);
            usedMessages += 1;
            usedTokens += neighbor.tokens;
        } else {
            skippedMessageIds.push(messageid);
        }
    }

    return {
        ok: true,
        addedMessageIds,
        skippedMessageIds,
        usedMessages,
        usedTokens,
        remainingMessages: input.remainingMessages - usedMessages,
        remainingTokens: input.remainingTokens - usedTokens,
    };
}
