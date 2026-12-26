/**
 * Recall final-result parsing and mapping back to candidate events.
 *
 * Candidates are only the events actually returned by this recall's tool
 * results (caller-supplied). The final model output selects summary ids; the
 * plugin maps those ids back to the candidate entries and their sources.
 */

import { validateRecallSelection } from './search-schema.mjs';

const SUMMARY_ID_RE = /^[0-9]+-[0-9]+$/;

function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validCandidate(event) {
    if (!isPlainObject(event)) return false;
    if (typeof event.id !== 'string' || !SUMMARY_ID_RE.test(event.id)) return false;
    if (!Array.isArray(event.sources) || event.sources.length === 0) return false;
    const messageids = new Set();
    return event.sources.every((source) => {
        if (!isPlainObject(source)
            || !Number.isInteger(source.messageid) || source.messageid < 0
            || messageids.has(source.messageid)) {
            return false;
        }
        messageids.add(source.messageid);
        return true;
    });
}

/**
 * Parse a final assistant message as the exact `{"ids":[...]}` shape.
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
    const checked = validateRecallSelection(parsed);
    if (!checked.ok) return { ok: false, reason: 'invalid_output' };
    return { ok: true, ids: [...parsed.ids] };
}

/**
 * Map selected summary ids back to candidate events and include all sources of
 * each selected event. Unknown ids are ignored; order is first-mentioned.
 */
export function resolveRecallMatches(input) {
    if (!isPlainObject(input) || !Array.isArray(input.ids) || !Array.isArray(input.candidates)) {
        return { ok: false, reason: 'input_invalid' };
    }
    const selection = validateRecallSelection({ ids: input.ids });
    if (!selection.ok) return { ok: false, reason: 'selection_invalid' };

    const eventById = new Map();
    for (let index = 0; index < input.candidates.length; index += 1) {
        const event = input.candidates[index];
        if (!validCandidate(event)) return { ok: false, reason: `candidate_${index}_invalid` };
        if (eventById.has(event.id)) return { ok: false, reason: `candidate_${index}_duplicate` };
        eventById.set(event.id, event);
    }

    const selected = [];
    const selectedIds = new Set();
    for (const id of input.ids) {
        const event = eventById.get(id);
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
    if (!isPlainObject(input)) return { ok: false, reason: 'input_invalid' };
    const parsed = parseRecallFinalText(input.finalText);
    if (!parsed.ok) return parsed;
    return resolveRecallMatches({ ids: parsed.ids, candidates: input.candidates });
}
