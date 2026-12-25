/**
 * Pure schema checks for memory entries, entities and persisted recall.
 *
 * No SillyTavern imports or persistence. Field names and limits follow
 * `memory-retrieval.md` §2.2; callers validate before writeback or after load.
 */

import { MULTI_NAME_SEPARATOR_RE, ROSTER_OP_SCHEMA, validateRosterOps } from './roster.mjs';

export const ENTITY_TYPES = Object.freeze(['character', 'object', 'other']);

export const ENTRY_STATUSES = Object.freeze(['ok', 'stale', 'orphan']);

export const SOURCE_ROLES = Object.freeze(['user', 'assistant']);

export const RECALL_STATUSES = Object.freeze(['searching', 'ready', 'empty', 'timeout']);

export const ENTRY_LIMITS = Object.freeze({
    summaryMaxLength: 200,
    entitiesMaxItems: 8,
    entityNameMaxLength: 32,
    aliasMaxLength: 8,
});

export const SUMMARY_EVENT_SCHEMA = Object.freeze({
    type: 'array',
    minItems: 1,
    items: Object.freeze({
        type: 'object',
        additionalProperties: false,
        required: Object.freeze(['messageids', 's', 'entities']),
        properties: Object.freeze({
            messageids: Object.freeze({
                type: 'array',
                minItems: 1,
                uniqueItems: true,
                items: Object.freeze({ type: 'integer', minimum: 0 }),
            }),
            s: Object.freeze({ type: 'string', minLength: 1, maxLength: ENTRY_LIMITS.summaryMaxLength }),
            entities: Object.freeze({
                type: 'array',
                maxItems: ENTRY_LIMITS.entitiesMaxItems,
                items: Object.freeze({
                    type: 'object',
                    additionalProperties: false,
                    required: Object.freeze(['name', 'type']),
                    properties: Object.freeze({
                        name: Object.freeze({ type: 'string', minLength: 1, maxLength: ENTRY_LIMITS.entityNameMaxLength }),
                        type: Object.freeze({ enum: ENTITY_TYPES }),
                        aliases: Object.freeze({
                            type: 'array',
                            uniqueItems: true,
                            items: Object.freeze({ type: 'string', minLength: 1, maxLength: ENTRY_LIMITS.aliasMaxLength }),
                        }),
                    }),
                }),
            }),
            // Optional roster changes, reported on the event that mentions them.
            roster: Object.freeze({ type: 'array', items: ROSTER_OP_SCHEMA }),
        }),
    }),
});

const HASH_RE = /^[0-9a-f]{16}$/;
const ENTRY_ID_RE = /^(\d+)-(\d+)$/;
const ENTRY_KEYS = new Set([
    'id', 'batchId', 'sources', 'rev', 's', 'entities', 'status',
]);
const SOURCE_KEYS = new Set(['messageid', 'hash', 'role', 'hiddenByMemory']);
const ENTITY_KEYS = new Set(['name', 'type', 'aliases']);
const RECALL_KEYS = new Set(['status', 'requestId', 'epoch', 'matches', 'consumed']);
const RECALL_MATCH_KEYS = new Set(['id', 'sources']);
const RECALL_SOURCE_KEYS = new Set(['messageid', 'hash']);
const SUMMARY_EVENT_KEYS = new Set(['messageids', 's', 'entities', 'roster']);

function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonNegativeInteger(value) {
    return Number.isInteger(value) && value >= 0;
}

function isPositiveInteger(value) {
    return Number.isInteger(value) && value >= 1;
}

function hasOnlyKeys(value, allowed) {
    return Object.keys(value).every((key) => allowed.has(key));
}

function isHash(value) {
    return typeof value === 'string' && HASH_RE.test(value);
}

function fail(path, reason) {
    return { ok: false, path, reason };
}

/**
 * Validate one entity object from an Entry.
 */
export function validateEntity(entity) {
    if (!isPlainObject(entity)) return fail('entity', 'entity_invalid');
    if (!hasOnlyKeys(entity, ENTITY_KEYS)) return fail('entity', 'entity_key_unknown');
    if (typeof entity.name !== 'string'
        || entity.name.length === 0
        || entity.name.length > ENTRY_LIMITS.entityNameMaxLength) {
        return fail('entity.name', 'entity_name_invalid');
    }
    if (MULTI_NAME_SEPARATOR_RE.test(entity.name)) return fail('entity.name', 'entity_name_invalid');
    if (!ENTITY_TYPES.includes(entity.type)) return fail('entity.type', 'entity_type_invalid');
    if (entity.aliases !== undefined) {
        if (!Array.isArray(entity.aliases)) {
            return fail('entity.aliases', 'entity_aliases_invalid');
        }
        const seen = new Set();
        for (const alias of entity.aliases) {
            if (typeof alias !== 'string'
                || alias.length === 0
                || alias.length > ENTRY_LIMITS.aliasMaxLength
                || MULTI_NAME_SEPARATOR_RE.test(alias)
                || seen.has(alias)) {
                return fail('entity.aliases', 'entity_alias_invalid');
            }
            seen.add(alias);
        }
    }
    return { ok: true };
}

/**
 * Validate an Entry's entities array.
 */
export function validateEntities(entities) {
    if (!Array.isArray(entities) || entities.length > ENTRY_LIMITS.entitiesMaxItems) {
        return fail('entities', 'entities_invalid');
    }
    for (let index = 0; index < entities.length; index += 1) {
        const result = validateEntity(entities[index]);
        if (!result.ok) return fail(`entities[${index}].${result.path.replace(/^entity\.?/, '') || 'entity'}`, result.reason);
    }
    return { ok: true };
}

/**
 * Validate one persisted source record.
 */
function validateSource(source) {
    if (!isPlainObject(source)) return fail('source', 'source_invalid');
    if (!hasOnlyKeys(source, SOURCE_KEYS)) return fail('source', 'source_key_unknown');
    if (!isNonNegativeInteger(source.messageid)) return fail('source.messageid', 'source_messageid_invalid');
    if (!isHash(source.hash)) return fail('source.hash', 'source_hash_invalid');
    if (!SOURCE_ROLES.includes(source.role)) return fail('source.role', 'source_role_invalid');
    if (typeof source.hiddenByMemory !== 'boolean') {
        return fail('source.hiddenByMemory', 'source_hidden_invalid');
    }
    return { ok: true };
}

/**
 * Validate the model-facing summary event array before plugin fields are added.
 */
export function validateSummaryEvents(events) {
    if (!Array.isArray(events) || events.length === 0) {
        return fail('events', 'summary_events_invalid');
    }
    const allMessageids = new Set();
    for (let index = 0; index < events.length; index += 1) {
        const event = events[index];
        if (!isPlainObject(event) || !hasOnlyKeys(event, SUMMARY_EVENT_KEYS)) {
            return fail(`events[${index}]`, 'summary_event_invalid');
        }
        if (!Array.isArray(event.messageids) || event.messageids.length === 0) {
            return fail(`events[${index}].messageids`, 'summary_messageids_invalid');
        }
        const seen = new Set();
        for (const messageid of event.messageids) {
            if (!isNonNegativeInteger(messageid) || seen.has(messageid) || allMessageids.has(messageid)) {
                return fail(`events[${index}].messageids`, 'summary_messageids_invalid');
            }
            seen.add(messageid);
            allMessageids.add(messageid);
        }
        if (typeof event.s !== 'string'
            || event.s.length === 0
            || event.s.length > ENTRY_LIMITS.summaryMaxLength) {
            return fail(`events[${index}].s`, 'summary_text_invalid');
        }
        const entities = validateEntities(event.entities);
        if (!entities.ok) {
            return fail(`events[${index}].${entities.path}`, entities.reason);
        }
        if (event.roster !== undefined) {
            const roster = validateRosterOps(event.roster);
            if (!roster.ok) return fail(`events[${index}].${roster.path}`, roster.reason);
        }
    }
    return { ok: true };
}

/**
 * Validate a persisted Entry. Derived projections are not persisted.
 */
export function validateEntry(entry) {
    if (!isPlainObject(entry)) return fail('entry', 'entry_invalid');
    if (!hasOnlyKeys(entry, ENTRY_KEYS)) return fail('entry', 'entry_key_unknown');
    if (typeof entry.id !== 'string') return fail('id', 'entry_id_invalid');
    const idMatch = ENTRY_ID_RE.exec(entry.id);
    if (!idMatch) return fail('id', 'entry_id_invalid');
    if (!isPositiveInteger(entry.batchId)) return fail('batchId', 'entry_batch_id_invalid');
    if (!entry.id.startsWith(`${entry.batchId}-`)) return fail('id', 'entry_id_batch_mismatch');

    if (!Array.isArray(entry.sources) || entry.sources.length === 0) {
        return fail('sources', 'entry_sources_invalid');
    }
    const sourceMessageids = new Set();
    for (let index = 0; index < entry.sources.length; index += 1) {
        const result = validateSource(entry.sources[index]);
        if (!result.ok) {
            const suffix = result.path.replace(/^source\.?/, '');
            return fail(`sources[${index}]${suffix ? `.${suffix}` : ''}`, result.reason);
        }
        if (sourceMessageids.has(entry.sources[index].messageid)) {
            return fail(`sources[${index}].messageid`, 'source_messageid_duplicate');
        }
        sourceMessageids.add(entry.sources[index].messageid);
    }

    if (!isPositiveInteger(entry.rev)) return fail('rev', 'entry_rev_invalid');
    if (typeof entry.s !== 'string'
        || entry.s.length === 0
        || entry.s.length > ENTRY_LIMITS.summaryMaxLength) {
        return fail('s', 'entry_summary_invalid');
    }
    const entities = validateEntities(entry.entities);
    if (!entities.ok) return entities;
    if (!ENTRY_STATUSES.includes(entry.status)) return fail('status', 'entry_status_invalid');
    return { ok: true };
}

/**
 * Validate a persisted Recall record. `matches[].sources` only needs
 * `{messageid, hash}` because identity is re-checked against entries later.
 */
export function validateRecall(recall) {
    if (recall === null) return { ok: true };
    if (!isPlainObject(recall)) return fail('recall', 'recall_invalid');
    if (!hasOnlyKeys(recall, RECALL_KEYS)) return fail('recall', 'recall_key_unknown');
    if (!RECALL_STATUSES.includes(recall.status)) return fail('recall.status', 'recall_status_invalid');
    if (typeof recall.requestId !== 'string' || recall.requestId.length === 0) {
        return fail('recall.requestId', 'recall_request_id_invalid');
    }
    if (!isNonNegativeInteger(recall.epoch)) return fail('recall.epoch', 'recall_epoch_invalid');
    if (typeof recall.consumed !== 'boolean') return fail('recall.consumed', 'recall_consumed_invalid');
    if (!Array.isArray(recall.matches) || recall.matches.length > 3) {
        return fail('recall.matches', 'recall_matches_invalid');
    }
    if (recall.status === 'searching' && (recall.matches.length !== 0 || recall.consumed)) {
        return fail('recall', 'recall_searching_invalid');
    }
    if (recall.status === 'ready' && recall.matches.length === 0) {
        return fail('recall.matches', 'recall_matches_invalid');
    }
    if ((recall.status === 'empty' || recall.status === 'timeout') && recall.matches.length !== 0) {
        return fail('recall.matches', 'recall_matches_invalid');
    }
    const matchIds = new Set();
    for (let index = 0; index < recall.matches.length; index += 1) {
        const match = recall.matches[index];
        if (!isPlainObject(match) || !hasOnlyKeys(match, RECALL_MATCH_KEYS)) {
            return fail(`recall.matches[${index}]`, 'recall_match_invalid');
        }
        if (typeof match.id !== 'string' || !ENTRY_ID_RE.test(match.id)) {
            return fail(`recall.matches[${index}].id`, 'recall_match_id_invalid');
        }
        if (matchIds.has(match.id)) {
            return fail(`recall.matches[${index}].id`, 'recall_match_id_duplicate');
        }
        matchIds.add(match.id);
        if (!Array.isArray(match.sources) || match.sources.length === 0) {
            return fail(`recall.matches[${index}].sources`, 'recall_match_sources_invalid');
        }
        const sourceMessageids = new Set();
        for (let sourceIndex = 0; sourceIndex < match.sources.length; sourceIndex += 1) {
            const source = match.sources[sourceIndex];
            if (!isPlainObject(source) || !hasOnlyKeys(source, RECALL_SOURCE_KEYS)
                || !isNonNegativeInteger(source.messageid) || !isHash(source.hash)) {
                return fail(`recall.matches[${index}].sources[${sourceIndex}]`, 'recall_match_source_invalid');
            }
            if (sourceMessageids.has(source.messageid)) {
                return fail(`recall.matches[${index}].sources[${sourceIndex}].messageid`, 'recall_match_source_duplicate');
            }
            sourceMessageids.add(source.messageid);
        }
    }
    return { ok: true };
}
