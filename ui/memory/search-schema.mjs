/**
 * Pure schema checks for the recall search tool and final selection.
 *
 * Field names and limits follow `memory-retrieval.md` §4.3. The tool only sees
 * summary id/s/entities; source mapping stays in the plugin.
 */

export const SEARCH_ORDERS = Object.freeze(['desc', 'asc']);
export const QUERY_MODES = Object.freeze(['any', 'all']);

export const READ_SUMMARIES_INPUT_SCHEMA = Object.freeze({
    type: 'object',
    additionalProperties: false,
    properties: Object.freeze({
        entities: Object.freeze({
            type: 'array',
            maxItems: 8,
            uniqueItems: true,
            items: Object.freeze({ type: 'string', minLength: 1, maxLength: 32 }),
        }),
        q: Object.freeze({
            type: 'array',
            minItems: 1,
            maxItems: 8,
            uniqueItems: true,
            items: Object.freeze({ type: 'string', minLength: 1, maxLength: 8 }),
        }),
        q_mode: Object.freeze({ enum: QUERY_MODES, default: 'any' }),
        messageid_from: Object.freeze({ type: 'integer', minimum: 0 }),
        messageid_to: Object.freeze({ type: 'integer', minimum: 0 }),
        order: Object.freeze({ enum: SEARCH_ORDERS, default: 'desc' }),
    }),
});

export const RECALL_SELECTION_SCHEMA = Object.freeze({
    type: 'object',
    additionalProperties: false,
    required: Object.freeze(['ids']),
    properties: Object.freeze({
        ids: Object.freeze({
            type: 'array',
            uniqueItems: true,
            items: Object.freeze({ type: 'string', pattern: '^[0-9]+-[0-9]+$' }),
        }),
    }),
});

const READ_SUMMARIES_KEYS = new Set([
    'entities', 'q', 'q_mode', 'messageid_from', 'messageid_to', 'order',
]);
const SELECTION_KEYS = new Set(['ids']);
const SELECTION_ID_RE = /^[0-9]+-[0-9]+$/;

function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonNegativeInteger(value) {
    return Number.isInteger(value) && value >= 0;
}

function hasOnlyKeys(value, allowed) {
    return Object.keys(value).every((key) => allowed.has(key));
}

function fail(path, reason) {
    return { ok: false, path, reason };
}

/**
 * Validate READ_SUMMARIES_INPUT_SCHEMA.
 */
export function validateReadSummariesInput(input) {
    if (!isPlainObject(input) || !hasOnlyKeys(input, READ_SUMMARIES_KEYS)) {
        return fail('input', 'read_summaries_input_invalid');
    }
    if (input.entities !== undefined) {
        if (!Array.isArray(input.entities) || input.entities.length > 8) {
            return fail('entities', 'read_summaries_entities_invalid');
        }
        const seen = new Set();
        for (let index = 0; index < input.entities.length; index += 1) {
            const entity = input.entities[index];
            if (typeof entity !== 'string' || entity.length === 0 || entity.length > 32
                || seen.has(entity)) {
                return fail(`entities[${index}]`, 'read_summaries_entity_invalid');
            }
            seen.add(entity);
        }
    }
    if (input.q !== undefined) {
        if (!Array.isArray(input.q) || input.q.length === 0 || input.q.length > 8) {
            return fail('q', 'read_summaries_query_invalid');
        }
        const seen = new Set();
        for (let index = 0; index < input.q.length; index += 1) {
            const keyword = input.q[index];
            if (typeof keyword !== 'string' || keyword.length === 0 || keyword.length > 8
                || seen.has(keyword)) {
                return fail(`q[${index}]`, 'read_summaries_query_keyword_invalid');
            }
            seen.add(keyword);
        }
    }
    if (input.q_mode !== undefined && !QUERY_MODES.includes(input.q_mode)) {
        return fail('q_mode', 'read_summaries_q_mode_invalid');
    }
    if (input.messageid_from !== undefined && !isNonNegativeInteger(input.messageid_from)) {
        return fail('messageid_from', 'read_summaries_messageid_from_invalid');
    }
    if (input.messageid_to !== undefined && !isNonNegativeInteger(input.messageid_to)) {
        return fail('messageid_to', 'read_summaries_messageid_to_invalid');
    }
    if (input.order !== undefined && !SEARCH_ORDERS.includes(input.order)) {
        return fail('order', 'read_summaries_order_invalid');
    }
    return { ok: true };
}

/**
 * Validate RECALL_SELECTION_SCHEMA.
 */
export function validateRecallSelection(selection) {
    if (!isPlainObject(selection) || !hasOnlyKeys(selection, SELECTION_KEYS)) {
        return fail('selection', 'recall_selection_invalid');
    }
    if (!Array.isArray(selection.ids)) {
        return fail('ids', 'recall_selection_ids_invalid');
    }
    const seen = new Set();
    for (let index = 0; index < selection.ids.length; index += 1) {
        const id = selection.ids[index];
        if (typeof id !== 'string' || !SELECTION_ID_RE.test(id) || seen.has(id)) {
            return fail(`ids[${index}]`, 'recall_selection_id_invalid');
        }
        seen.add(id);
    }
    return { ok: true };
}
