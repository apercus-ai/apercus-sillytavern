/**
 * Recall final-result parsing and mapping back to candidate events.
 *
 * Candidates are only the events actually returned by this recall's tool
 * results (caller-supplied). Invalid/unknown message ids are ignored; events
 * are deduped in first-mentioned order and capped at three.
 */

export const RECALL_MAX_SELECTED_EVENTS = 3;

function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validCandidate(event) {
    if (!event || typeof event !== 'object' || Array.isArray(event)) return false;
    if (typeof event.id !== 'string' || event.id.length === 0) return false;
    if (!Array.isArray(event.sources) || event.sources.length === 0) return false;
    return event.sources.every((source) => (
        source && typeof source === 'object'
        && Number.isInteger(source.messageid) && source.messageid >= 0
    ));
}

/**
 * Parse a final assistant message as the exact `{"messageids":[...]}` shape.
 * Non-integer or negative ids are treated as invalid and ignored.
 */
export function parseRecallFinalText(text) {
    if (typeof text !== 'string') return { ok: false, reason: 'invalid_output' };
    const trimmed = text.trim();
    if (trimmed.length === 0) return { ok: false, reason: 'invalid_output' };

    let parsed;
    try {
        parsed = JSON.parse(trimmed);
    } catch {
        return { ok: false, reason: 'invalid_output' };
    }
    if (!isPlainObject(parsed)) return { ok: false, reason: 'invalid_output' };
    const keys = Object.keys(parsed);
    if (keys.length !== 1 || keys[0] !== 'messageids' || !Array.isArray(parsed.messageids)) {
        return { ok: false, reason: 'invalid_output' };
    }

    const messageids = parsed.messageids.filter((id) => Number.isInteger(id) && id >= 0);
    return { ok: true, messageids };
}

/**
 * Map selected message ids back to candidate events and include all sources of
 * each selected event.
 */
export function resolveRecallMatches(input) {
    if (!input || typeof input !== 'object' || !Array.isArray(input.messageids)
        || !Array.isArray(input.candidates)) {
        return { ok: false, reason: 'input_invalid' };
    }
    for (let index = 0; index < input.messageids.length; index += 1) {
        if (!Number.isInteger(input.messageids[index]) || input.messageids[index] < 0) {
            return { ok: false, reason: `messageid_${index}_invalid` };
        }
    }

    const eventById = new Map();
    for (let index = 0; index < input.candidates.length; index += 1) {
        const event = input.candidates[index];
        if (!validCandidate(event)) return { ok: false, reason: `candidate_${index}_invalid` };
        if (eventById.has(event.id)) return { ok: false, reason: `candidate_${index}_duplicate` };
        eventById.set(event.id, event);
    }

    const eventByMessageId = new Map();
    for (const event of eventById.values()) {
        for (const source of event.sources) {
            if (!eventByMessageId.has(source.messageid)) {
                eventByMessageId.set(source.messageid, event);
            }
        }
    }

    const selected = [];
    const selectedIds = new Set();
    for (const messageid of input.messageids) {
        if (selected.length >= RECALL_MAX_SELECTED_EVENTS) break;
        const event = eventByMessageId.get(messageid);
        if (!event || selectedIds.has(event.id)) continue;
        selectedIds.add(event.id);
        selected.push(event);
    }

    return {
        ok: true,
        events: selected.map((event) => ({
            eventId: event.id,
            messageids: event.sources.map((source) => source.messageid),
        })),
    };
}

/**
 * Parse final text and resolve it against candidates in one step.
 */
export function selectRecallMatches(input) {
    if (!input || typeof input !== 'object') return { ok: false, reason: 'input_invalid' };
    const parsed = parseRecallFinalText(input.finalText);
    if (!parsed.ok) return parsed;
    return resolveRecallMatches({ messageids: parsed.messageids, candidates: input.candidates });
}
