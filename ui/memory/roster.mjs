/**
 * Pure helpers for the shared character roster (`apercus_memory.characters`).
 *
 * One entry per story character: `{ id, name, aliases, alwaysInject }`. The id
 * is plugin-internal and never reused; LLMs refer to characters by name only
 * and report changes as ops, which the plugin applies one at a time so the
 * result does not depend on op order. No ST imports or persistence belong here.
 */

export const ROSTER_LIMITS = Object.freeze({
    nameMinLength: 1,
    nameMaxLength: 32,
    aliasMinLength: 1,
    aliasMaxLength: 8,
});

export const ROSTER_OPS = Object.freeze(['new', 'alias', 'merge']);

// JSON-schema form of one roster op, shared by the analysis and summary outputs.
export const ROSTER_OP_SCHEMA = Object.freeze({
    type: 'object',
    additionalProperties: false,
    required: Object.freeze(['op']),
    properties: Object.freeze({
        op: Object.freeze({ enum: ROSTER_OPS }),
        name: Object.freeze({ type: 'string', minLength: 1, maxLength: ROSTER_LIMITS.nameMaxLength }),
        aliases: Object.freeze({
            type: 'array',
            items: Object.freeze({ type: 'string', minLength: 1, maxLength: ROSTER_LIMITS.aliasMaxLength }),
        }),
        alias: Object.freeze({ type: 'string', minLength: 1, maxLength: ROSTER_LIMITS.aliasMaxLength }),
        from: Object.freeze({ type: 'string', minLength: 1, maxLength: ROSTER_LIMITS.nameMaxLength }),
        into: Object.freeze({ type: 'string', minLength: 1, maxLength: ROSTER_LIMITS.nameMaxLength }),
    }),
});

// One entry holds one name. List or qualifier punctuation inside a name or
// alias means several names were written into a single string.
export const MULTI_NAME_SEPARATOR_RE = /[、，,；;／/|｜（）()【】[\]]/;

export const ROSTER_ID_RE = /^[a-z0-9]{8,32}$/;
const ZERO_WIDTH_RE = /[\u200B-\u200D\uFEFF]/g;
const CHARACTER_KEYS = new Set(['id', 'name', 'aliases', 'alwaysInject']);
const OP_KEYS = new Map([
    ['new', new Set(['op', 'name', 'aliases'])],
    ['alias', new Set(['op', 'name', 'alias'])],
    ['merge', new Set(['op', 'from', 'into'])],
]);

function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasOnlyKeys(value, allowed) {
    return Object.keys(value).every((key) => allowed.has(key));
}

function fail(path, reason) {
    return { ok: false, path, reason };
}

/**
 * NFKC, drop zero-width characters, trim, lowercase: the one way names are
 * compared everywhere in the memory module.
 */
export function normalizeName(value) {
    if (typeof value !== 'string') return '';
    return value.normalize('NFKC').replace(ZERO_WIDTH_RE, '').trim().toLowerCase();
}

function isSingleName(value, minLength, maxLength) {
    if (typeof value !== 'string') return false;
    const trimmed = value.trim();
    return trimmed.length >= minLength && trimmed.length <= maxLength
        && !MULTI_NAME_SEPARATOR_RE.test(trimmed);
}

// Stored aliases may be formal names moved by a merge, so they keep the
// formal-name length cap; aliases an LLM reports stay at aliasMaxLength.
function validateAliasList(aliases, path, maxLength) {
    if (!Array.isArray(aliases)) return fail(path, 'roster_alias_invalid');
    for (const alias of aliases) {
        if (!isSingleName(alias, ROSTER_LIMITS.aliasMinLength, maxLength)) {
            return fail(path, 'roster_alias_invalid');
        }
    }
    return { ok: true };
}

function hasName(character, key) {
    return normalizeName(character.name) === key
        || (character.aliases ?? []).some((alias) => normalizeName(alias) === key);
}

function findIn(characters, name) {
    const key = normalizeName(name);
    if (!key) return undefined;
    return characters.find((character) => hasName(character, key));
}

/**
 * Validate one roster entry.
 */
export function validateRosterCharacter(character) {
    if (!isPlainObject(character) || !hasOnlyKeys(character, CHARACTER_KEYS)) {
        return fail('character', 'roster_character_invalid');
    }
    if (typeof character.id !== 'string' || !ROSTER_ID_RE.test(character.id)) {
        return fail('character.id', 'roster_id_invalid');
    }
    if (!isSingleName(character.name, ROSTER_LIMITS.nameMinLength, ROSTER_LIMITS.nameMaxLength)) {
        return fail('character.name', 'roster_name_invalid');
    }
    if (character.aliases !== undefined) {
        const aliases = validateAliasList(character.aliases, 'character.aliases', ROSTER_LIMITS.nameMaxLength);
        if (!aliases.ok) return aliases;
        const seen = new Set([normalizeName(character.name)]);
        for (const alias of character.aliases) {
            const key = normalizeName(alias);
            if (seen.has(key)) return fail('character.aliases', 'roster_alias_duplicate');
            seen.add(key);
        }
    }
    if (character.alwaysInject !== undefined && typeof character.alwaysInject !== 'boolean') {
        return fail('character.alwaysInject', 'roster_always_inject_invalid');
    }
    return { ok: true };
}

/**
 * Validate the whole roster: unique ids, and every formal name and alias
 * resolves to exactly one character.
 */
export function validateRoster(characters) {
    if (!Array.isArray(characters)) return fail('characters', 'roster_invalid');
    const ids = new Set();
    const owners = new Set();
    for (let index = 0; index < characters.length; index += 1) {
        const character = characters[index];
        const checked = validateRosterCharacter(character);
        if (!checked.ok) return fail(`characters[${index}].${checked.path}`, checked.reason);
        if (ids.has(character.id)) return fail(`characters[${index}].id`, 'roster_id_duplicate');
        ids.add(character.id);
        for (const value of [character.name, ...(character.aliases ?? [])]) {
            const key = normalizeName(value);
            if (owners.has(key)) return fail(`characters[${index}]`, 'roster_name_conflict');
            owners.add(key);
        }
    }
    return { ok: true };
}

function validateRosterOp(op) {
    const allowed = OP_KEYS.get(op?.op);
    if (!isPlainObject(op) || !allowed || !hasOnlyKeys(op, allowed)
        || [...allowed].some((key) => key !== 'aliases' && op[key] === undefined)) {
        return fail('op', 'roster_op_invalid');
    }
    const isName = (value) => isSingleName(value, ROSTER_LIMITS.nameMinLength, ROSTER_LIMITS.nameMaxLength);
    if (op.op === 'merge') {
        if (!isName(op.from)) return fail('from', 'roster_name_invalid');
        if (!isName(op.into)) return fail('into', 'roster_name_invalid');
        return { ok: true };
    }
    if (!isName(op.name)) return fail('name', 'roster_name_invalid');
    if (op.op === 'alias') {
        return isSingleName(op.alias, ROSTER_LIMITS.aliasMinLength, ROSTER_LIMITS.aliasMaxLength)
            ? { ok: true }
            : fail('alias', 'roster_alias_invalid');
    }
    if (op.aliases === undefined) return { ok: true };
    const aliases = validateAliasList(op.aliases, 'aliases', ROSTER_LIMITS.aliasMaxLength);
    if (!aliases.ok) return aliases;
    const seen = new Set([normalizeName(op.name)]);
    for (const alias of op.aliases) {
        const key = normalizeName(alias);
        if (seen.has(key)) return fail('aliases', 'roster_alias_duplicate');
        seen.add(key);
    }
    return { ok: true };
}

/**
 * Validate LLM-reported roster changes. Names are formal names or aliases;
 * ids never appear in ops.
 */
export function validateRosterOps(ops) {
    if (!Array.isArray(ops)) return fail('roster', 'roster_ops_invalid');
    for (let index = 0; index < ops.length; index += 1) {
        const result = validateRosterOp(ops[index]);
        if (!result.ok) return fail(`roster[${index}].${result.path}`, result.reason);
    }
    return { ok: true };
}

/**
 * Return the character a formal name or alias belongs to.
 */
export function findRosterCharacter(characters, name) {
    return Array.isArray(characters) ? findIn(characters, name) : undefined;
}

/**
 * Apply roster ops one at a time. Order never matters and a repeated op is a
 * no-op: an existing name is not created again, a change that names a merged
 * character lands on the survivor, and merging twice changes nothing.
 */
export function applyRosterOps(characters, ops, options = {}) {
    const rosterChecked = validateRoster(characters);
    if (!rosterChecked.ok) return rosterChecked;
    const opsChecked = validateRosterOps(ops);
    if (!opsChecked.ok) return opsChecked;

    const working = characters.map((character) => ({
        id: character.id,
        name: character.name,
        aliases: [...(character.aliases ?? [])],
        alwaysInject: character.alwaysInject === true,
    }));
    const ids = new Set(working.map((character) => character.id));
    const applied = [];
    const merged = [];

    // New names first, then aliases, then merges: a later op may use a name an
    // earlier-listed op creates, and an alias always lands before its owner is
    // merged away.
    for (const kind of ROSTER_OPS) {
        for (const op of ops) {
            if (op.op !== kind) continue;
            if (kind === 'new') {
                if (findIn(working, op.name)) continue;
                if ((op.aliases ?? []).some((alias) => findIn(working, alias))) {
                    return fail('roster', 'roster_alias_conflict');
                }
                const id = typeof options.generateId === 'function' ? options.generateId() : undefined;
                if (typeof id !== 'string' || !ROSTER_ID_RE.test(id) || ids.has(id)) {
                    return fail('roster', 'roster_id_invalid');
                }
                ids.add(id);
                working.push({
                    id,
                    name: op.name.trim(),
                    aliases: (op.aliases ?? []).map((alias) => alias.trim()),
                    alwaysInject: false,
                });
            } else if (kind === 'alias') {
                const character = findIn(working, op.name);
                if (!character) return fail('roster', 'roster_name_unknown');
                if (hasName(character, normalizeName(op.alias))) continue;
                if (findIn(working, op.alias)) return fail('roster', 'roster_alias_conflict');
                character.aliases.push(op.alias.trim());
            } else {
                const from = findIn(working, op.from);
                const into = findIn(working, op.into);
                if (!from || !into) return fail('roster', 'roster_name_unknown');
                if (from === into) continue;
                // Names moved by a merge were valid formal names, so the alias
                // length cap does not apply to them.
                for (const value of [from.name, ...from.aliases]) {
                    if (MULTI_NAME_SEPARATOR_RE.test(value) || hasName(into, normalizeName(value))) continue;
                    into.aliases.push(value);
                }
                into.alwaysInject = into.alwaysInject || from.alwaysInject;
                working.splice(working.indexOf(from), 1);
                merged.push({ fromId: from.id, intoId: into.id, fromName: from.name });
            }
            applied.push(op);
        }
    }

    const resultChecked = validateRoster(working);
    if (!resultChecked.ok) return resultChecked;
    return { ok: true, characters: working, applied, merged };
}

/**
 * One line per character for LLM requests: `正式名 = 别称、别称`.
 */
export function renderRosterLines(characters) {
    if (!Array.isArray(characters)) return '';
    return characters
        .map((character) => (character.aliases?.length
            ? `${character.name} = ${character.aliases.join('、')}`
            : `${character.name}`))
        .join('\n');
}
