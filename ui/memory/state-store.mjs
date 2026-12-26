/**
 * Reads and writes in SillyTavern's `chat_metadata` of what the memory panel
 * edits: the shared roster `apercus_memory.characters`, the summary config
 * `apercus_memory.config` and the state container `apercus_state`
 * (`long-term-state.md` §2.1, `memory-retrieval.md` §2.3). Pure functions over
 * the metadata object the caller hands in; nothing here saves the chat, calls
 * a model or imports SillyTavern. The caller saves after a write returned ok.
 */

import { CONFIG_FIELDS, CONFIG_LIMITS } from './panel-logic.mjs';
import { validateRoster } from './roster.mjs';
import {
    STATE_CONFIG_SCHEMA,
    validateStateBlock,
    validateStateConfig,
    validateStateProgress,
} from './state-schema.mjs';
import { guardStateWriteback } from './state-analysis.mjs';

export const MEMORY_KEY = 'apercus_memory';
export const STATE_KEY = 'apercus_state';

/**
 * Snapshot the two implemented namespaces exactly as they are now so a caller
 * can pass them back as the metadata writer's `expectedBase` after awaiting.
 * Absent namespaces stay absent; cloning failures return null.
 */
export function snapshotExpectedBase(metadata) {
    if (!isPlainObject(metadata)) return null;
    const expected = {};
    for (const key of [MEMORY_KEY, STATE_KEY]) {
        if (!Object.prototype.hasOwnProperty.call(metadata, key) || metadata[key] === undefined) continue;
        try {
            expected[key] = structuredClone(metadata[key]);
        } catch {
            return null;
        }
    }
    return expected;
}

function sameExpectedValue(left, right) {
    if (left === right) return true;
    if (typeof left === 'number' && typeof right === 'number'
        && Number.isNaN(left) && Number.isNaN(right)) return true;
    if (Array.isArray(left) || Array.isArray(right)) {
        if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
        for (let index = 0; index < left.length; index += 1) {
            if (!sameExpectedValue(left[index], right[index])) return false;
        }
        return true;
    }
    if (!isPlainObject(left) || !isPlainObject(right)) return false;
    const leftKeys = Object.keys(left);
    const rightKeys = Object.keys(right);
    if (leftKeys.length !== rightKeys.length) return false;
    for (const key of leftKeys) {
        if (!Object.prototype.hasOwnProperty.call(right, key)) return false;
        if (!sameExpectedValue(left[key], right[key])) return false;
    }
    return true;
}

/**
 * Whether the live metadata namespaces still equal an expectedBase snapshot.
 * Used by callers that must avoid side effects before the writer's own guard.
 */
export function expectedBaseMatches(metadata, expectedBase) {
    if (!isPlainObject(metadata) || !isPlainObject(expectedBase)) return false;
    for (const key of [MEMORY_KEY, STATE_KEY]) {
        const had = Object.prototype.hasOwnProperty.call(metadata, key) && metadata[key] !== undefined;
        const expectedHad = Object.prototype.hasOwnProperty.call(expectedBase, key)
            && expectedBase[key] !== undefined;
        if (had !== expectedHad) return false;
        if (had && !sameExpectedValue(metadata[key], expectedBase[key])) return false;
    }
    return true;
}

// `history` keeps only its last entries.
export const STATE_HISTORY_MAX = 20;

const STATE_KEYS = new Set(['schema', 'epoch', 'blocks', 'recentDiffs', 'previous', 'history', 'config', 'progress']);
const CONFIG_EDIT_KEYS = new Set(['enabled', 'maxCommit', 'analysisInterval']);
const ID_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789';
const ID_LENGTH = 16;

// The eight keys of the summary config a panel or the assistant may write.
// `schema` and `rev` are the plugin's to set.
const SUMMARY_CONFIG_EDIT_KEYS = new Set(CONFIG_FIELDS.map((field) => field.key));
const SUMMARY_CONFIG_KEYS = new Set(['schema', 'rev', ...SUMMARY_CONFIG_EDIT_KEYS]);
const SUMMARY_CONFIG_INTEGER_KEYS = [
    'contextTokenBudget', 'requestTokenBudget', 'compressionTargetTokens', 'maxInjectMessages', 'maxInjectTokens',
];

function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonNegativeInteger(value) {
    return Number.isInteger(value) && value >= 0;
}

function hasOnlyKeys(value, allowed) {
    return Object.keys(value).every((key) => allowed.has(key));
}

function fail(reason) {
    return { ok: false, reason };
}

// The shape the analysis runner expects when it drops a result without pausing.
function discard(reason) {
    return { ok: false, pause: false, kind: reason };
}

/**
 * Documented defaults of `StateConfig`.
 */
export function defaultStateConfig() {
    const properties = STATE_CONFIG_SCHEMA.properties;
    return {
        rev: 1,
        enabled: properties.enabled.default,
        maxCommit: properties.maxCommit.default,
        analysisInterval: properties.analysisInterval.default,
    };
}

// The container as it would be created.
function emptyState() {
    return {
        schema: 1,
        epoch: 0,
        blocks: {},
        recentDiffs: [],
        previous: null,
        history: [],
        config: defaultStateConfig(),
        progress: null,
    };
}

// Returns a reason when a stored container cannot be used, else null.
function containerError(state) {
    if (!isPlainObject(state) || !hasOnlyKeys(state, STATE_KEYS)) return 'state_invalid';
    if (state.schema !== 1 || !isNonNegativeInteger(state.epoch)
        || !isPlainObject(state.blocks) || !Array.isArray(state.history)) {
        return 'state_invalid';
    }
    if (!isPlainObject(state.config) || !validateStateConfig(state.config).ok) return 'config_invalid';
    if (!validateStateProgress(state.progress ?? null).ok) return 'progress_invalid';
    return null;
}

/**
 * The stored roster, or an empty one. Invalid stored data is reported.
 */
export function readRoster(metadata) {
    const stored = isPlainObject(metadata) && isPlainObject(metadata[MEMORY_KEY])
        ? metadata[MEMORY_KEY].characters
        : undefined;
    const checked = validateRoster(stored ?? []);
    return checked.ok ? { ok: true, characters: stored ?? [] } : fail(checked.reason);
}

/**
 * A stored summary config in its documented shape: exactly the ten keys, with
 * native types and documented limits. This is stricter than the form
 * validation in panel-logic on purpose: a number stored as text is bad data.
 */
export function validateSummaryConfig(config) {
    if (!isPlainObject(config) || !hasOnlyKeys(config, SUMMARY_CONFIG_KEYS)
        || Object.keys(config).length !== SUMMARY_CONFIG_KEYS.size) {
        return fail('config_invalid');
    }
    if (config.schema !== 1 || !Number.isInteger(config.rev) || config.rev < 1) return fail('config_invalid');
    if (typeof config.enabled !== 'boolean') return fail('config_invalid');
    for (const key of SUMMARY_CONFIG_INTEGER_KEYS) {
        const limits = CONFIG_LIMITS[key];
        if (!Number.isInteger(config[key]) || config[key] < limits.min || config[key] > limits.max) {
            return fail('config_invalid');
        }
    }
    // The lower bound of the ratio is exclusive: 0 < ratio <= 1.
    const ratio = config.compressionTriggerRatio;
    if (typeof ratio !== 'number' || !(ratio > 0) || ratio > CONFIG_LIMITS.compressionTriggerRatio.max) {
        return fail('config_invalid');
    }
    if (typeof config.prompt !== 'string' || config.prompt.trim().length === 0
        || config.prompt.length > CONFIG_LIMITS.promptMaxLength) {
        return fail('config_invalid');
    }
    return { ok: true, config };
}

/**
 * The stored summary config, or `null` when the chat has none. Invalid stored
 * data is reported, not repaired; nothing is created.
 */
export function readSummaryConfig(metadata) {
    if (!isPlainObject(metadata) || metadata[MEMORY_KEY] === undefined) return { ok: true, config: null };
    const memory = metadata[MEMORY_KEY];
    if (!isPlainObject(memory)) return fail('memory_invalid');
    if (memory.config === undefined) return { ok: true, config: null };
    return validateSummaryConfig(memory.config).ok ? { ok: true, config: memory.config } : fail('config_invalid');
}

/**
 * Write edited summary config fields. The write must name the rev it was based
 * on (`null` when the chat had no config); `rev` moves by one. With no stored
 * config all eight fields are required and the config is created with rev 1.
 * The settings panel and the assistant share this path. Only `.config` is
 * touched, and nothing is written unless the result validates.
 *
 * @param {Object} fields the eight editable fields, or a subset of an existing config
 * @param {number|null} expectedRev
 */
export function writeSummaryConfig(metadata, fields, expectedRev) {
    if (!isPlainObject(metadata)) return fail('metadata_invalid');
    if (!isPlainObject(fields) || !hasOnlyKeys(fields, SUMMARY_CONFIG_EDIT_KEYS)) return fail('fields_invalid');
    const read = readSummaryConfig(metadata);
    if (!read.ok) return read;
    const base = read.config;
    if (base === null) {
        // "Based on no config" is null or undefined; anything else is stale.
        if (expectedRev !== null && expectedRev !== undefined) return fail('rev_changed');
        if (Object.keys(fields).length !== SUMMARY_CONFIG_EDIT_KEYS.size) return fail('fields_invalid');
    } else if (expectedRev !== base.rev) {
        return fail('rev_changed');
    }
    const config = { schema: 1, ...base, ...fields, rev: base === null ? 1 : base.rev + 1 };
    if (!validateSummaryConfig(config).ok) return fail('config_invalid');
    if (metadata[MEMORY_KEY] === undefined) metadata[MEMORY_KEY] = {};
    metadata[MEMORY_KEY].config = config;
    return { ok: true, config };
}

/**
 * The per-request budget of background model requests. It is a field of the
 * summary config (`memory-retrieval.md` §2.3), which lives in the chat's own
 * `apercus_memory.config`. A missing or invalid config reads as "no budget":
 * the caller then neither counts nor sends, and no default is invented.
 */
export function readRequestTokenBudget(metadata) {
    const read = readSummaryConfig(metadata);
    return read.ok && read.config !== null ? read.config.requestTokenBudget : undefined;
}

/**
 * The state container for reading. A missing container reads as the defaults
 * and is not created; invalid stored data is reported, not repaired. `state` is
 * the live container when one exists.
 */
export function readAnalysisState(metadata) {
    if (!isPlainObject(metadata) || metadata[STATE_KEY] === undefined) {
        return { ok: true, state: emptyState() };
    }
    const error = containerError(metadata[STATE_KEY]);
    return error ? fail(error) : { ok: true, state: metadata[STATE_KEY] };
}

/**
 * Everything one analysis run reads: epoch, roster, blocks, progress, config,
 * the request token budget and the analysis profile. Nothing is created.
 */
export function readAnalysisContext(metadata, options = {}) {
    const roster = readRoster(metadata);
    if (!roster.ok) return roster;
    const read = readAnalysisState(metadata);
    if (!read.ok) return read;
    for (const block of Object.values(read.state.blocks)) {
        if (!validateStateBlock(block).ok) return fail('block_invalid');
    }
    return {
        ok: true,
        context: {
            epoch: read.state.epoch,
            // Copies: a request is built from them and the writeback guard
            // compares against them later.
            characters: structuredClone(roster.characters),
            blocks: structuredClone(read.state.blocks),
            progress: read.state.progress ?? null,
            config: read.state.config,
            requestTokenBudget: options.requestTokenBudget,
            analysisProfile: typeof options.analysisProfile === 'string' ? options.analysisProfile : '',
        },
    };
}

// The live container, created with defaults when absent.
function ensureState(metadata) {
    if (metadata[STATE_KEY] === undefined) metadata[STATE_KEY] = emptyState();
    return metadata[STATE_KEY];
}

/**
 * Replace the roster with the validated `characters`. Other keys of
 * `apercus_memory` are left alone.
 */
export function writeRoster(metadata, characters) {
    const checked = validateRoster(characters);
    if (!checked.ok) return { ok: false, reason: checked.reason, path: checked.path };
    if (!isPlainObject(metadata)) return fail('metadata_invalid');
    if (metadata[MEMORY_KEY] === undefined) metadata[MEMORY_KEY] = {};
    else if (!isPlainObject(metadata[MEMORY_KEY])) return fail('memory_invalid');
    metadata[MEMORY_KEY].characters = characters.map((character) => {
        const stored = { id: character.id, name: character.name, alwaysInject: character.alwaysInject === true };
        if (character.aliases !== undefined) stored.aliases = [...character.aliases];
        return stored;
    });
    return { ok: true, characters: metadata[MEMORY_KEY].characters };
}

/**
 * Write edited config fields. The write must name the rev it was based on;
 * `rev` moves by one. The settings panel and the assistant share this path.
 *
 * @param {Partial<{enabled: boolean, maxCommit: number, analysisInterval: number}>} fields
 * @param {number} expectedRev
 */
export function writeStateConfig(metadata, fields, expectedRev) {
    if (!isPlainObject(metadata)) return fail('metadata_invalid');
    if (!isPlainObject(fields) || Object.keys(fields).some((key) => !CONFIG_EDIT_KEYS.has(key))) {
        return fail('fields_invalid');
    }
    const read = readAnalysisState(metadata);
    if (!read.ok) return read;
    if (expectedRev !== read.state.config.rev) return fail('rev_changed');
    const config = { ...read.state.config, ...fields, rev: read.state.config.rev + 1 };
    const checked = validateStateConfig(config);
    if (!checked.ok) return { ok: false, reason: checked.reason, path: checked.path };
    ensureState(metadata).config = config;
    return { ok: true, config };
}

/**
 * Move the epoch on by one so a result built for the previous chat state is
 * discarded. Nothing is created when no container exists.
 */
export function bumpStateEpoch(metadata) {
    const read = readAnalysisState(metadata);
    if (!read.ok) return read;
    if (isPlainObject(metadata) && metadata[STATE_KEY] !== undefined) read.state.epoch += 1;
    return { ok: true, epoch: read.state.epoch };
}

/**
 * Write one analysis result after the writeback guard: the roster, the blocks
 * the result touched and the progress, plus one `analyze` history entry per
 * changed block. Blocks the result did not touch are left as they are now.
 * `floors` are the chat as it is now; `editing` says the user has unsaved
 * panel edits.
 *
 * @param {{
 *   base: {epoch: number, characters: Array, blocks: Object, snapshot: Array,
 *          window: {start: number, end: number}, touched?: string[]},
 *   next: {characters: Array, blocks: Object, progress: Object, changes?: Array},
 *   floors: Array, editing?: boolean, at?: number
 * }} input
 * @returns {Promise<{ok: true}|{ok: false, pause: false, kind: string}>} the runner's commit shape
 */
export async function commitAnalysis(metadata, input) {
    if (!isPlainObject(metadata) || !isPlainObject(input)) return discard('state_invalid');
    const { base, next, floors, editing = false, at = 0 } = input;
    const read = readAnalysisState(metadata);
    if (!read.ok) return discard(read.reason);
    const roster = readRoster(metadata);
    if (!roster.ok) return discard(roster.reason);
    const memorySlot = (source, key) => (isPlainObject(source[MEMORY_KEY]) ? source[MEMORY_KEY][key] : undefined);
    const containerBefore = metadata[STATE_KEY];
    const rosterBefore = memorySlot(metadata, 'characters');
    const guard = await guardStateWriteback({
        base,
        current: {
            epoch: read.state.epoch,
            characters: roster.characters,
            blocks: read.state.blocks,
            floors,
            editing,
        },
    });
    if (!guard.ok) return discard(guard.reason);
    // The guard waited: the container, its blocks and the roster it compared
    // must still be the very objects of a moment ago.
    if (metadata[STATE_KEY] !== containerBefore
        || memorySlot(metadata, 'characters') !== rosterBefore
        || (containerBefore !== undefined && containerBefore.blocks !== read.state.blocks)) {
        return discard('epoch_changed');
    }
    const written = writeRoster(metadata, next.characters);
    if (!written.ok) return discard(written.reason);

    const blocks = { ...read.state.blocks };
    for (const id of base.touched ?? []) {
        if (Object.hasOwn(next.blocks, id)) blocks[id] = next.blocks[id];
        else delete blocks[id];
    }
    const state = ensureState(metadata);
    state.blocks = blocks;
    state.progress = next.progress;
    const entries = (Array.isArray(next.changes) ? next.changes : [])
        .map((change) => ({ at, id: change.id, kind: 'analyze', from: change.from, to: change.to }));
    state.history = [...state.history, ...entries].slice(-STATE_HISTORY_MAX);
    return { ok: true };
}

/**
 * A new roster id: random, plugin-internal, never reused.
 * @param {() => number} random
 */
export function createStateId(random = Math.random) {
    let id = '';
    for (let index = 0; index < ID_LENGTH; index += 1) {
        id += ID_ALPHABET[Math.floor(random() * ID_ALPHABET.length)];
    }
    return id;
}
