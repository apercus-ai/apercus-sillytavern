/**
 * Pure schema checks for long-term state, state config, summary and analysis profiles.
 *
 * Field names and limits follow `long-term-state.md` §2 and §6. No ST imports,
 * persistence or model calls belong here.
 */

import {
    ROSTER_LIMITS,
    ROSTER_OP_SCHEMA,
    findRosterCharacter,
    validateRoster,
    validateRosterOps,
} from './roster.mjs';

export const COMMIT_STATUSES = Object.freeze(['open', 'done', 'broken']);

export const STATE_LIMITS = Object.freeze({
    whyMaxLength: 80,
    whyFromMaxItems: 2,
    relationKindMaxLength: 80,
    relationFactsMaxLength: 160,
    commitMaxItems: 12,
    commitTextMaxLength: 60,
    arcMomentsMaxItems: 5,
    arcMomentMaxLength: 60,
    extMaxProperties: 12,
    extKeyMaxLength: 32,
    extValueMaxLength: 120,
});

// Floors between two state analyses (`StateConfig.analysisInterval`).
export const ANALYSIS_INTERVAL = Object.freeze({ min: 1, max: 30, default: 20 });

const STATE_BLOCK_KEYS = new Set(['rev', 'why', 'whyFrom', 'rel', 'commit', 'arc', 'ext']);
const STATE_ANALYZE_KEYS = new Set(['name', 'why', 'whyFrom', 'rel', 'commit', 'arc']);
const STATE_RESULT_KEYS = new Set(['roster', 'characters']);
const STATE_PATCH_KEYS = new Set(['why', 'whyFrom', 'rel', 'commit', 'arc', 'ext']);
const STATE_PROGRESS_KEYS = new Set(['messageid', 'hash']);
const RELATION_KEYS = new Set(['kind', 'facts']);
const COMMIT_KEYS = new Set(['id', 'text', 'status']);
const ARC_KEYS = new Set(['moments']);
const STATE_CONFIG_KEYS = new Set(['rev', 'enabled', 'maxCommit', 'analysisInterval']);
const PROFILE_KEYS = new Set(['text', 'locked', 'updatedAt']);
const PROFILES_KEYS = new Set(['schema', 'summaryProfile', 'analysisProfile']);

const COMMIT_ID_RE = /^A[0-9]+$/;
const EXT_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,31}$/;
const HASH_RE = /^[0-9a-f]{16}$/;

const RELATION_SCHEMA = Object.freeze({
    type: 'object',
    additionalProperties: false,
    required: Object.freeze(['kind', 'facts']),
    properties: Object.freeze({
        kind: Object.freeze({ type: 'string', minLength: 1, maxLength: STATE_LIMITS.relationKindMaxLength }),
        facts: Object.freeze({ type: 'string', minLength: 1, maxLength: STATE_LIMITS.relationFactsMaxLength }),
    }),
});

const COMMIT_ITEM_SCHEMA = Object.freeze({
    type: 'object',
    additionalProperties: false,
    required: Object.freeze(['id', 'text', 'status']),
    properties: Object.freeze({
        id: Object.freeze({ type: 'string', pattern: '^A[0-9]+$' }),
        text: Object.freeze({ type: 'string', maxLength: STATE_LIMITS.commitTextMaxLength }),
        status: Object.freeze({ enum: COMMIT_STATUSES }),
    }),
});

const COMMIT_ANALYSIS_ITEM_SCHEMA = Object.freeze({
    ...COMMIT_ITEM_SCHEMA,
    required: Object.freeze(['text', 'status']),
});

const ARC_SCHEMA = Object.freeze({
    type: 'object',
    additionalProperties: false,
    properties: Object.freeze({
        moments: Object.freeze({
            type: 'array',
            maxItems: STATE_LIMITS.arcMomentsMaxItems,
            items: Object.freeze({ type: 'string', maxLength: STATE_LIMITS.arcMomentMaxLength }),
        }),
    }),
});

// Analysis output may list more moments than a block stores; writeback keeps
// the most recent ones.
const ARC_OUTPUT_SCHEMA = Object.freeze({
    type: 'object',
    additionalProperties: false,
    properties: Object.freeze({
        moments: Object.freeze({
            type: 'array',
            items: Object.freeze({ type: 'string', maxLength: STATE_LIMITS.arcMomentMaxLength }),
        }),
    }),
});

export const STATE_BLOCK_SCHEMA = Object.freeze({
    type: 'object',
    additionalProperties: false,
    required: Object.freeze(['rev', 'why', 'whyFrom', 'rel', 'commit', 'arc']),
    properties: Object.freeze({
        rev: Object.freeze({ type: 'integer', minimum: 1, readOnly: true }),
        why: Object.freeze({ type: 'string', minLength: 1, maxLength: STATE_LIMITS.whyMaxLength }),
        whyFrom: Object.freeze({
            type: 'array',
            maxItems: STATE_LIMITS.whyFromMaxItems,
            items: Object.freeze({ type: 'integer', minimum: 0 }),
        }),
        rel: RELATION_SCHEMA,
        commit: Object.freeze({
            type: 'array',
            maxItems: STATE_LIMITS.commitMaxItems,
            items: COMMIT_ITEM_SCHEMA,
        }),
        arc: ARC_SCHEMA,
        ext: Object.freeze({
            type: 'object',
            maxProperties: STATE_LIMITS.extMaxProperties,
            propertyNames: Object.freeze({ pattern: '^[A-Za-z_][A-Za-z0-9_]{0,31}$' }),
            additionalProperties: Object.freeze({ type: 'string', maxLength: STATE_LIMITS.extValueMaxLength }),
        }),
    }),
});

// One character's analysis fields, always complete: the model rewrites them.
// `name` is a formal name or alias in the roster.
export const STATE_ANALYZE_SCHEMA = Object.freeze({
    type: 'object',
    additionalProperties: false,
    required: Object.freeze(['name', 'why', 'whyFrom', 'rel', 'commit', 'arc']),
    properties: Object.freeze({
        name: Object.freeze({
            type: 'string',
            minLength: 1,
            maxLength: ROSTER_LIMITS.nameMaxLength,
        }),
        why: STATE_BLOCK_SCHEMA.properties.why,
        whyFrom: STATE_BLOCK_SCHEMA.properties.whyFrom,
        rel: STATE_BLOCK_SCHEMA.properties.rel,
        commit: Object.freeze({
            type: 'array',
            maxItems: STATE_LIMITS.commitMaxItems,
            items: COMMIT_ANALYSIS_ITEM_SCHEMA,
        }),
        arc: ARC_OUTPUT_SCHEMA,
    }),
});

// One analysis result: roster ops plus the characters written about. Either
// array may be empty when a window has nothing to record.
export const STATE_ANALYSIS_RESULT_SCHEMA = Object.freeze({
    type: 'object',
    additionalProperties: false,
    required: Object.freeze(['roster', 'characters']),
    properties: Object.freeze({
        roster: Object.freeze({ type: 'array', items: ROSTER_OP_SCHEMA }),
        characters: Object.freeze({ type: 'array', items: STATE_ANALYZE_SCHEMA }),
    }),
});

export const STATE_PATCH_SCHEMA = Object.freeze({
    type: 'object',
    additionalProperties: false,
    required: Object.freeze(['why', 'whyFrom', 'rel', 'commit', 'arc']),
    properties: Object.freeze({
        why: STATE_BLOCK_SCHEMA.properties.why,
        whyFrom: STATE_BLOCK_SCHEMA.properties.whyFrom,
        rel: RELATION_SCHEMA,
        commit: Object.freeze({
            type: 'array',
            maxItems: STATE_LIMITS.commitMaxItems,
            items: COMMIT_ANALYSIS_ITEM_SCHEMA,
        }),
        arc: ARC_SCHEMA,
        ext: STATE_BLOCK_SCHEMA.properties.ext,
    }),
});

export const STATE_CONFIG_SCHEMA = Object.freeze({
    type: 'object',
    additionalProperties: false,
    required: Object.freeze(['rev', 'enabled', 'maxCommit']),
    properties: Object.freeze({
        rev: Object.freeze({ type: 'integer', minimum: 1, readOnly: true }),
        enabled: Object.freeze({ type: 'boolean', default: true }),
        maxCommit: Object.freeze({ type: 'integer', minimum: 0, maximum: STATE_LIMITS.commitMaxItems, default: 12 }),
        analysisInterval: Object.freeze({
            type: 'integer',
            minimum: ANALYSIS_INTERVAL.min,
            maximum: ANALYSIS_INTERVAL.max,
            default: ANALYSIS_INTERVAL.default,
        }),
    }),
});

// One editable Markdown profile per request lane, never merged into or used as a
// fallback for the other: summaryProfile only enters summary requests,
// analysisProfile only enters state analysis. Both live under the single
// `extension_settings.apercus_state_profile` key.
const PROFILE_TEXT_SCHEMA = Object.freeze({
    type: 'object',
    additionalProperties: false,
    required: Object.freeze(['text', 'locked', 'updatedAt']),
    properties: Object.freeze({
        text: Object.freeze({ type: 'string', maxLength: 12000 }),
        locked: Object.freeze({ type: 'boolean' }),
        updatedAt: Object.freeze({ type: 'integer', minimum: 0 }),
    }),
});
export const SUMMARY_PROFILE_SCHEMA = PROFILE_TEXT_SCHEMA;
export const ANALYSIS_PROFILE_SCHEMA = PROFILE_TEXT_SCHEMA;
export const PROFILE_SCHEMA = Object.freeze({
    type: 'object',
    additionalProperties: false,
    required: Object.freeze(['schema', 'summaryProfile', 'analysisProfile']),
    properties: Object.freeze({
        schema: Object.freeze({ const: 1 }),
        summaryProfile: PROFILE_TEXT_SCHEMA,
        analysisProfile: PROFILE_TEXT_SCHEMA,
    }),
});

function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonNegativeInteger(value) {
    return Number.isInteger(value) && value >= 0;
}

function isPositiveInteger(value) {
    return Number.isInteger(value) && value >= 1;
}

function isBoundedString(value, maxLength, minLength = 0) {
    return typeof value === 'string' && value.length >= minLength && value.length <= maxLength;
}

function hasOnlyKeys(value, allowed) {
    return Object.keys(value).every((key) => allowed.has(key));
}

function fail(path, reason) {
    return { ok: false, path, reason };
}

function validateWhyFrom(whyFrom, path) {
    if (!Array.isArray(whyFrom) || whyFrom.length > STATE_LIMITS.whyFromMaxItems) {
        return fail(path, 'why_from_invalid');
    }
    if (!whyFrom.every(isNonNegativeInteger)) return fail(path, 'why_from_invalid');
    return { ok: true };
}

function validateRelation(rel, path = 'rel') {
    if (!isPlainObject(rel) || !hasOnlyKeys(rel, RELATION_KEYS)) {
        return fail(path, 'relation_invalid');
    }
    if (!isBoundedString(rel.kind, STATE_LIMITS.relationKindMaxLength, 1)) {
        return fail(`${path}.kind`, 'relation_kind_invalid');
    }
    if (!isBoundedString(rel.facts, STATE_LIMITS.relationFactsMaxLength, 1)) {
        return fail(`${path}.facts`, 'relation_facts_invalid');
    }
    return { ok: true };
}

function validateCommitItem(item, index, path, options = {}) {
    const { idRequired = true, knownIds = null } = options;
    if (!isPlainObject(item) || !hasOnlyKeys(item, COMMIT_KEYS)) {
        return fail(`${path}[${index}]`, 'commit_item_invalid');
    }
    if (idRequired || item.id !== undefined) {
        if (typeof item.id !== 'string' || !COMMIT_ID_RE.test(item.id)) {
            return fail(`${path}[${index}].id`, 'commit_id_invalid');
        }
        if (knownIds && !knownIds.has(item.id)) {
            return fail(`${path}[${index}].id`, 'commit_id_unknown');
        }
    }
    if (!isBoundedString(item.text, STATE_LIMITS.commitTextMaxLength)) {
        return fail(`${path}[${index}].text`, 'commit_text_invalid');
    }
    if (!COMMIT_STATUSES.includes(item.status)) {
        return fail(`${path}[${index}].status`, 'commit_status_invalid');
    }
    return { ok: true };
}

function validateCommitList(commit, path, options) {
    if (!Array.isArray(commit) || commit.length > STATE_LIMITS.commitMaxItems) {
        return fail(path, 'commit_invalid');
    }
    const ids = new Set();
    for (let index = 0; index < commit.length; index += 1) {
        const result = validateCommitItem(commit[index], index, path, options);
        if (!result.ok) return result;
        if (commit[index].id !== undefined) {
            if (ids.has(commit[index].id)) return fail(`${path}[${index}].id`, 'commit_id_duplicate');
            ids.add(commit[index].id);
        }
    }
    return { ok: true };
}

function validateArc(arc, momentsMax = STATE_LIMITS.arcMomentsMaxItems) {
    if (!isPlainObject(arc) || !hasOnlyKeys(arc, ARC_KEYS)) return fail('arc', 'arc_invalid');
    if (arc.moments !== undefined) {
        if (!Array.isArray(arc.moments) || arc.moments.length > momentsMax) {
            return fail('arc.moments', 'arc_moments_invalid');
        }
        for (let index = 0; index < arc.moments.length; index += 1) {
            if (!isBoundedString(arc.moments[index], STATE_LIMITS.arcMomentMaxLength)) {
                return fail(`arc.moments[${index}]`, 'arc_moment_invalid');
            }
        }
    }
    return { ok: true };
}

function validateExt(ext) {
    if (!isPlainObject(ext)) return fail('ext', 'ext_invalid');
    const keys = Object.keys(ext);
    if (keys.length > STATE_LIMITS.extMaxProperties) return fail('ext', 'ext_invalid');
    for (const key of keys) {
        if (!EXT_KEY_RE.test(key)) return fail('ext', 'ext_key_invalid');
        if (!isBoundedString(ext[key], STATE_LIMITS.extValueMaxLength)) {
            return fail(`ext.${key}`, 'ext_value_invalid');
        }
    }
    return { ok: true };
}

function validateCoreFields(block, options = {}) {
    const { idRequired = true, knownCommitIds = null, arcMomentsMax } = options;
    if (!isBoundedString(block.why, STATE_LIMITS.whyMaxLength, 1)) return fail('why', 'why_invalid');
    const whyFrom = validateWhyFrom(block.whyFrom, 'whyFrom');
    if (!whyFrom.ok) return whyFrom;
    const rel = validateRelation(block.rel);
    if (!rel.ok) return rel;
    const commit = validateCommitList(block.commit, 'commit', {
        idRequired,
        knownIds: knownCommitIds,
    });
    if (!commit.ok) return commit;
    return validateArc(block.arc, arcMomentsMax);
}

/**
 * Validate one persisted StateBlock.
 */
export function validateStateBlock(block) {
    if (!isPlainObject(block) || !hasOnlyKeys(block, STATE_BLOCK_KEYS)) {
        return fail('block', 'state_block_invalid');
    }
    if (!isPositiveInteger(block.rev)) return fail('rev', 'state_rev_invalid');
    const core = validateCoreFields(block);
    if (!core.ok) return core;
    if (block.ext !== undefined) return validateExt(block.ext);
    return { ok: true };
}

/**
 * Validate one analysis result: roster ops plus the characters written about.
 *
 * `context.characters` is the roster after the result's roster ops are applied,
 * `context.blocks` the current state blocks keyed by roster id, and
 * `context.merged` the merges those ops just made. Either array may be empty.
 * Every character named must be in that roster, once. Commit ids used must
 * exist in that character's block; new items omit id and the plugin assigns it.
 * A merge that retires a character still holding a block is only valid when
 * the survivor is written in this same result.
 */
export function validateStateAnalysisOutput(output, context = {}) {
    if (!isPlainObject(output) || !hasOnlyKeys(output, STATE_RESULT_KEYS)
        || !Array.isArray(output.roster) || !Array.isArray(output.characters)) {
        return fail('output', 'state_analysis_output_invalid');
    }
    const ops = validateRosterOps(output.roster);
    if (!ops.ok) return ops;
    if (!context || !Array.isArray(context.characters)) {
        return fail('characters', 'state_analysis_output_invalid');
    }
    const rosterChecked = validateRoster(context.characters);
    if (!rosterChecked.ok) return rosterChecked;

    const blocks = context.blocks ?? {};
    const seen = new Set();
    const written = new Set();
    for (let index = 0; index < output.characters.length; index += 1) {
        const item = output.characters[index];
        const path = `characters[${index}]`;
        if (!isPlainObject(item) || !hasOnlyKeys(item, STATE_ANALYZE_KEYS)) {
            return fail(path, 'state_analysis_output_invalid');
        }
        if (!isBoundedString(item.name, ROSTER_LIMITS.nameMaxLength, 1)) {
            return fail(`${path}.name`, 'state_analysis_name_invalid');
        }
        const character = findRosterCharacter(context.characters, item.name);
        if (!character) return fail(`${path}.name`, 'state_analysis_name_unknown');
        if (seen.has(character.id)) return fail(`${path}.name`, 'state_analysis_duplicate');
        seen.add(character.id);
        const core = validateCoreFields(item, {
            idRequired: false,
            knownCommitIds: new Set((blocks[character.id]?.commit ?? []).map((entry) => entry.id)),
            arcMomentsMax: Infinity,
        });
        if (!core.ok) return fail(`${path}.${core.path}`, core.reason);
        written.add(character.id);
    }
    for (const merge of context.merged ?? []) {
        if (blocks[merge.fromId] && !written.has(merge.intoId)) {
            return fail('characters', 'state_analysis_merge_incomplete');
        }
    }
    return { ok: true };
}

/**
 * Validate an assistant state patch. All user-editable content fields are
 * allowed; rev, commit.id assignment and source metadata stay plugin-owned.
 */
export function validateStatePatch(patch, baseline = null) {
    if (!isPlainObject(patch) || !hasOnlyKeys(patch, STATE_PATCH_KEYS)) {
        return fail('patch', 'state_patch_invalid');
    }
    if (baseline !== null) {
        const checked = validateStateBlock(baseline);
        if (!checked.ok) return checked;
    }
    const knownCommitIds = new Set((baseline?.commit ?? []).map((item) => item.id));
    const core = validateCoreFields(patch, {
        idRequired: false,
        knownCommitIds,
    });
    if (!core.ok) return core;
    if (patch.ext !== undefined) return validateExt(patch.ext);
    return { ok: true };
}

/**
 * Validate STATE_CONFIG_SCHEMA. `analysisInterval` may be absent and then
 * means `ANALYSIS_INTERVAL.default`.
 */
export function validateStateConfig(config) {
    if (!isPlainObject(config) || !hasOnlyKeys(config, STATE_CONFIG_KEYS)) {
        return fail('config', 'state_config_invalid');
    }
    if (!isPositiveInteger(config.rev)) return fail('rev', 'state_config_rev_invalid');
    if (typeof config.enabled !== 'boolean') return fail('enabled', 'state_config_enabled_invalid');
    if (!isNonNegativeInteger(config.maxCommit) || config.maxCommit > STATE_LIMITS.commitMaxItems) {
        return fail('maxCommit', 'state_config_max_commit_invalid');
    }
    if (config.analysisInterval !== undefined
        && (!Number.isInteger(config.analysisInterval)
            || config.analysisInterval < ANALYSIS_INTERVAL.min
            || config.analysisInterval > ANALYSIS_INTERVAL.max)) {
        return fail('analysisInterval', 'state_config_interval_invalid');
    }
    return { ok: true };
}

/**
 * Validate `apercus_state.progress`: the last analyzed floor and the hash of
 * its text. `null` means nothing has been analyzed yet.
 */
export function validateStateProgress(progress) {
    if (progress === null) return { ok: true };
    if (!isPlainObject(progress) || !hasOnlyKeys(progress, STATE_PROGRESS_KEYS)
        || !isNonNegativeInteger(progress.messageid)
        || typeof progress.hash !== 'string' || !HASH_RE.test(progress.hash)) {
        return fail('progress', 'state_progress_invalid');
    }
    return { ok: true };
}

function validateProfileAt(profile, path) {
    if (!isPlainObject(profile) || !hasOnlyKeys(profile, PROFILE_KEYS)) {
        return fail(path, 'profile_invalid');
    }
    if (!isBoundedString(profile.text, 12000)) return fail(`${path}.text`, 'profile_text_invalid');
    if (typeof profile.locked !== 'boolean') return fail(`${path}.locked`, 'profile_locked_invalid');
    if (!isNonNegativeInteger(profile.updatedAt)) return fail(`${path}.updatedAt`, 'profile_updated_at_invalid');
    return { ok: true };
}

/**
 * Validate one profile (`summaryProfile` or `analysisProfile`).
 */
export function validateProfile(profile) {
    return validateProfileAt(profile, 'profile');
}

/**
 * Validate the whole `apercus_state_profile` container (PROFILE_SCHEMA).
 */
export function validateProfiles(profiles) {
    if (!isPlainObject(profiles) || !hasOnlyKeys(profiles, PROFILES_KEYS)) {
        return fail('profiles', 'profiles_invalid');
    }
    if (profiles.schema !== 1) return fail('schema', 'profile_schema_invalid');
    const summary = validateProfileAt(profiles.summaryProfile, 'summaryProfile');
    if (!summary.ok) return summary;
    return validateProfileAt(profiles.analysisProfile, 'analysisProfile');
}
