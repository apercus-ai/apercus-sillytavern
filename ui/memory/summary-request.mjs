/**
 * Summary request building and output validation (`memory-retrieval.md` §3.2).
 *
 * Pure functions over plain data: no SillyTavern imports, persistence or model
 * calls. The caller supplies the summary prompt, existing entity index, profile
 * baseline and floors; the service layer adds the model and sends the request.
 */

import {
    SOURCE_ROLES,
    SUMMARY_EVENT_SCHEMA,
    validateEntry,
    validateSummaryEvents,
} from './entry-schema.mjs';

export const SUMMARY_RESPONSE_FORMAT = Object.freeze({
    type: 'json_schema',
    json_schema: Object.freeze({
        name: 'summary_events',
        schema: SUMMARY_EVENT_SCHEMA,
    }),
});

// Appended to the system prompt when structured output is unavailable. The
// schema is plugin-owned and never comes from the user-editable prompt.
const EMBEDDED_SCHEMA_HEADER = '\n\n## 输出格式（JSON Schema）\n';
const FLOOR_ROLES = new Set(SOURCE_ROLES);

function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonNegativeInteger(value) {
    return Number.isInteger(value) && value >= 0;
}

function fail(reason) {
    return { ok: false, reason };
}

function validateFloors(floors) {
    if (!Array.isArray(floors) || floors.length === 0) return 'floors_invalid';
    let previous = -1;
    for (let index = 0; index < floors.length; index += 1) {
        const floor = floors[index];
        if (!isPlainObject(floor)) return `floor_${index}_invalid`;
        if (!isNonNegativeInteger(floor.messageid)) return `floor_${index}_messageid_invalid`;
        if (!FLOOR_ROLES.has(floor.role)) return `floor_${index}_role_invalid`;
        if (typeof floor.text !== 'string') return `floor_${index}_text_invalid`;
        if (index > 0 && floor.messageid <= previous) return 'floors_order_invalid';
        previous = floor.messageid;
    }
    return null;
}

function validateExistingEntities(entities) {
    if (!Array.isArray(entities)) return 'existing_entities_invalid';
    for (let index = 0; index < entities.length; index += 1) {
        const entity = entities[index];
        if (!isPlainObject(entity)) return `existing_entity_${index}_invalid`;
        if (typeof entity.name !== 'string' || entity.name.length === 0) {
            return `existing_entity_${index}_name_invalid`;
        }
        if (entity.aliases !== undefined) {
            if (!Array.isArray(entity.aliases)) {
                return `existing_entity_${index}_aliases_invalid`;
            }
            for (const alias of entity.aliases) {
                if (typeof alias !== 'string' || alias.length === 0) {
                    return `existing_entity_${index}_aliases_invalid`;
                }
            }
        }
    }
    return null;
}

/**
 * Build the `POST /memory/chat` (`task:'summary'`) request view.
 *
 * The returned request has `messages` and, when `useStructuredOutput === true`,
 * `response_format`. The model is added by the caller.
 *
 * @param {{
 *   prompt: string,
 *   existingEntities?: Array<{name: string, aliases?: string[]}>,
 *   profileText?: string,
 *   floors: Array<{messageid: number, role: 'user'|'assistant', text: string}>,
 *   useStructuredOutput?: boolean
 * }} input
 */
export function buildSummaryRequest(input) {
    if (!isPlainObject(input)) return fail('input_invalid');
    const {
        prompt,
        existingEntities = [],
        profileText,
        floors,
        useStructuredOutput = true,
    } = input;
    if (typeof prompt !== 'string' || prompt.trim().length === 0) return fail('prompt_invalid');
    const floorsError = validateFloors(floors);
    if (floorsError) return fail(floorsError);
    const entitiesError = validateExistingEntities(existingEntities);
    if (entitiesError) return fail(entitiesError);
    if (profileText !== undefined && typeof profileText !== 'string') {
        return fail('profile_text_invalid');
    }

    const structured = useStructuredOutput === true;
    const systemContent = structured
        ? prompt
        : `${prompt}${EMBEDDED_SCHEMA_HEADER}${JSON.stringify(SUMMARY_EVENT_SCHEMA)}`;
    const trimmedProfile = typeof profileText === 'string' ? profileText.trim() : '';

    const payload = {};
    if (existingEntities.length > 0) {
        payload.existing_entities = existingEntities.map((entity) => ({
            name: entity.name,
            ...(Array.isArray(entity.aliases) && entity.aliases.length > 0
                ? { aliases: [...entity.aliases] }
                : {}),
        }));
    }
    if (trimmedProfile.length > 0) payload.profile_baseline = trimmedProfile;
    payload.messages = floors.map(({ messageid, role, text }) => ({ messageid, role, text }));

    const request = {
        messages: [
            { role: 'system', content: systemContent },
            { role: 'user', content: JSON.stringify(payload) },
        ],
    };
    if (structured) request.response_format = SUMMARY_RESPONSE_FORMAT;
    return { ok: true, request };
}

function messageidsError(messageids) {
    if (!Array.isArray(messageids) || messageids.length === 0) return true;
    const seen = new Set();
    for (const messageid of messageids) {
        if (!isNonNegativeInteger(messageid) || seen.has(messageid)) return true;
        seen.add(messageid);
    }
    return false;
}

function coverageError(events, messageids) {
    const expected = new Set(messageids);
    const seen = new Set();
    for (const event of events) {
        for (const messageid of event.messageids) {
            if (seen.has(messageid)) return 'messageids_duplicate';
            seen.add(messageid);
        }
    }
    if (seen.size !== expected.size) return 'messageids_mismatch';
    for (const messageid of expected) {
        if (!seen.has(messageid)) return 'messageids_mismatch';
    }
    return null;
}

/**
 * Parse and validate a model summary answer. Every input messageid must appear
 * in exactly one event and no other messageid may appear.
 *
 * @param {string} text
 * @param {{messageids: number[]}} input
 */
export function parseSummaryOutput(text, input) {
    if (typeof text !== 'string') {
        return { ok: false, kind: 'invalid_output', reason: 'text_invalid' };
    }
    const messageids = isPlainObject(input) ? input.messageids : undefined;
    if (messageidsError(messageids)) {
        return { ok: false, kind: 'invalid_output', reason: 'input_invalid' };
    }
    const trimmed = text.trim();
    if (trimmed.length === 0) {
        return { ok: false, kind: 'invalid_output', reason: 'json_invalid' };
    }
    let events;
    try {
        events = JSON.parse(trimmed);
    } catch {
        return { ok: false, kind: 'invalid_output', reason: 'json_invalid' };
    }
    if (!Array.isArray(events)) {
        return { ok: false, kind: 'invalid_output', reason: 'events_invalid' };
    }
    const checked = validateSummaryEvents(events);
    if (!checked.ok) {
        return { ok: false, kind: 'invalid_output', reason: checked.reason };
    }
    const mismatch = coverageError(events, messageids);
    if (mismatch) {
        return { ok: false, kind: 'invalid_output', reason: mismatch };
    }
    return { ok: true, events };
}

/**
 * Fold the entities of valid (`status:'ok'`) entries into the entity index sent
 * to the summary model: unique by name, aliases merged without duplicates,
 * most recently appearing first (max source messageid descending).
 */
export function buildExistingEntities(entries) {
    if (!Array.isArray(entries)) return [];
    const byName = new Map();
    let order = 0;
    for (const entry of entries) {
        if (!isPlainObject(entry) || entry.status !== 'ok') continue;
        if (!Array.isArray(entry.entities) || !Array.isArray(entry.sources)) continue;
        const messageids = entry.sources
            .map((source) => (isPlainObject(source) ? source.messageid : undefined))
            .filter(isNonNegativeInteger);
        const recency = messageids.length > 0 ? Math.max(...messageids) : -1;
        for (const entity of entry.entities) {
            if (!isPlainObject(entity) || typeof entity.name !== 'string' || entity.name.length === 0) {
                continue;
            }
            let record = byName.get(entity.name);
            if (!record) {
                record = { name: entity.name, aliases: [], recency: -1, order: order++ };
                byName.set(entity.name, record);
            }
            record.recency = Math.max(record.recency, recency);
            if (!Array.isArray(entity.aliases)) continue;
            for (const alias of entity.aliases) {
                if (typeof alias !== 'string' || alias.length === 0 || alias === record.name) continue;
                if (!record.aliases.includes(alias)) record.aliases.push(alias);
            }
        }
    }
    return [...byName.values()]
        .sort((left, right) => (right.recency - left.recency) || (left.order - right.order))
        .map((record) => (record.aliases.length > 0
            ? { name: record.name, aliases: record.aliases }
            : { name: record.name }));
}

function cloneRosterOp(op) {
    const copy = { op: op.op };
    for (const key of ['name', 'alias', 'from', 'into']) {
        if (op[key] !== undefined) copy[key] = op[key];
    }
    if (Array.isArray(op.aliases)) copy.aliases = [...op.aliases];
    return copy;
}

function validateBatch(batch) {
    if (!isPlainObject(batch) || !Number.isInteger(batch.batchId) || batch.batchId < 1) {
        return 'batch_invalid';
    }
    if (!Array.isArray(batch.floors) || batch.floors.length === 0) {
        return 'batch_floors_invalid';
    }
    const floorById = new Map();
    for (const floor of batch.floors) {
        if (!isPlainObject(floor)
            || !isNonNegativeInteger(floor.messageid)
            || !FLOOR_ROLES.has(floor.role)
            || typeof floor.hash !== 'string'
            || floor.hash.length === 0
            || floorById.has(floor.messageid)) {
            return 'batch_floors_invalid';
        }
        floorById.set(floor.messageid, floor);
    }
    return floorById;
}

/**
 * Turn validated summary events into new Entry objects for one batch and
 * collect the optional roster ops separately. Nothing is mutated.
 *
 * `nextBatchId` is accepted for call-site symmetry; Entry ids use
 * `batch.batchId` (`<batchId>-<index+1>`).
 *
 * @param {{
 *   events: Array,
 *   batch: {batchId: number, floors: Array<{messageid: number, hash: string, role: string}>},
 *   nextBatchId?: number
 * }} input
 */
export function buildEntriesFromEvents(input) {
    if (!isPlainObject(input)) return fail('input_invalid');
    const { events, batch } = input;
    const floorById = validateBatch(batch);
    if (typeof floorById === 'string') return fail(floorById);
    const checked = validateSummaryEvents(events);
    if (!checked.ok) return fail(checked.reason);
    const mismatch = coverageError(events, [...floorById.keys()]);
    if (mismatch) return fail(mismatch);

    const entries = [];
    const rosterOps = [];
    for (let index = 0; index < events.length; index += 1) {
        const event = events[index];
        const entry = {
            id: `${batch.batchId}-${index + 1}`,
            batchId: batch.batchId,
            sources: event.messageids.map((messageid) => {
                const floor = floorById.get(messageid);
                return {
                    messageid,
                    hash: floor.hash,
                    role: floor.role,
                    hiddenByMemory: false,
                };
            }),
            rev: 1,
            s: event.s,
            entities: event.entities.map((entity) => ({
                name: entity.name,
                type: entity.type,
                ...(entity.aliases !== undefined ? { aliases: [...entity.aliases] } : {}),
            })),
            status: 'ok',
        };
        const entryChecked = validateEntry(entry);
        if (!entryChecked.ok) return fail(entryChecked.reason);
        entries.push(entry);
        if (Array.isArray(event.roster)) {
            for (const op of event.roster) rosterOps.push(cloneRosterOp(op));
        }
    }
    return { ok: true, entries, rosterOps };
}
