/**
 * Reload/chat-load source rebinding rules.
 *
 * Unlike live deletion handling, reload cannot infer an exact deletion point:
 * - recorded position matching keeps the entry's existing status;
 * - a unique identity match within messageid ±5 marks stale and proposes
 *   updated coordinates for user confirmation;
 * - missing, duplicate or out-of-window matches mark orphan, never guess.
 */

const REBIND_WINDOW = 5;

export const RELOAD_REBIND_WINDOW = REBIND_WINDOW;

function isMessageId(value) {
    return Number.isInteger(value) && value >= 0;
}

function validSource(source) {
    if (!source || typeof source !== 'object') return false;
    if (!isMessageId(source.messageid)) return false;
    if (typeof source.hash !== 'string' || source.hash.length === 0) return false;
    if (typeof source.role !== 'string' || source.role.length === 0) return false;
    return true;
}

function validEntry(entry) {
    if (!entry || typeof entry !== 'object') return false;
    if (typeof entry.id !== 'string' || entry.id.length === 0) return false;
    if (!Array.isArray(entry.sources) || entry.sources.length === 0) return false;
    return entry.sources.every(validSource);
}

function validMessage(message) {
    if (!message || typeof message !== 'object') return false;
    if (!isMessageId(message.messageid)) return false;
    if (typeof message.hash !== 'string' || message.hash.length === 0) return false;
    if (typeof message.role !== 'string' || message.role.length === 0) return false;
    return true;
}

function sameIdentity(source, message) {
    return source.hash === message.hash
        && source.role === message.role;
}

export function classifyReloadEntry(entry, messages) {
    if (!validEntry(entry)) return { ok: false, reason: 'entry_invalid' };
    if (!Array.isArray(messages)) return { ok: false, reason: 'messages_invalid' };

    const byId = new Map();
    for (let index = 0; index < messages.length; index += 1) {
        const message = messages[index];
        if (!validMessage(message)) return { ok: false, reason: `message_${index}_invalid` };
        if (byId.has(message.messageid)) return { ok: false, reason: `message_${index}_duplicate` };
        byId.set(message.messageid, message);
    }

    const mapping = new Array(entry.sources.length).fill(null);
    let needsConfirm = false;
    let orphan = false;

    for (let index = 0; index < entry.sources.length; index += 1) {
        const source = entry.sources[index];
        const atPosition = byId.get(source.messageid);
        if (atPosition && sameIdentity(source, atPosition)) {
            mapping[index] = source.messageid;
            continue;
        }

        const matches = messages.filter((message) => sameIdentity(source, message));
        if (matches.length !== 1) {
            orphan = true;
            break;
        }
        const match = matches[0];
        if (Math.abs(match.messageid - source.messageid) > REBIND_WINDOW) {
            orphan = true;
            break;
        }
        mapping[index] = match.messageid;
        needsConfirm = true;
    }

    if (orphan) {
        return { ok: true, entryId: entry.id, kind: 'orphan', mapping: null, needsConfirm: false };
    }
    if (needsConfirm) {
        return { ok: true, entryId: entry.id, kind: 'stale', mapping, needsConfirm: true };
    }
    return { ok: true, entryId: entry.id, kind: 'positioned', mapping, needsConfirm: false };
}

function validHashCoordinate(record) {
    if (!record || typeof record !== 'object' || Array.isArray(record)) return false;
    if (!isMessageId(record.messageid)) return false;
    return typeof record.hash === 'string' && record.hash.length > 0;
}

function validHashMessage(message) {
    if (!message || typeof message !== 'object' || Array.isArray(message)) return false;
    if (!isMessageId(message.messageid)) return false;
    return typeof message.hash === 'string' && message.hash.length > 0;
}

/**
 * Conservative rebind for hash-only records (`excluded`, `failures`,
 * `lastCompression`). A record whose recorded position still carries the hash
 * stays put. Otherwise only one same-hash match within messageid ±5 is
 * relocated; duplicate or out-of-window matches are reported as unavailable
 * and never guessed.
 */
export function classifyReloadCoordinate(record, messages) {
    if (!validHashCoordinate(record)) return { ok: false, reason: 'record_invalid' };
    if (!Array.isArray(messages)) return { ok: false, reason: 'messages_invalid' };

    const byId = new Map();
    for (let index = 0; index < messages.length; index += 1) {
        const message = messages[index];
        if (!validHashMessage(message)) return { ok: false, reason: `message_${index}_invalid` };
        if (byId.has(message.messageid)) return { ok: false, reason: `message_${index}_duplicate` };
        byId.set(message.messageid, message);
    }

    const atPosition = byId.get(record.messageid);
    if (atPosition && atPosition.hash === record.hash) {
        return {
            ok: true,
            kind: 'positioned',
            messageid: record.messageid,
            shift: 0,
        };
    }

    const sameHash = messages.filter((message) => message.hash === record.hash);
    const matches = sameHash.filter((message) => (
        Math.abs(message.messageid - record.messageid) <= REBIND_WINDOW
    ));
    if (matches.length > 1 || (sameHash.length > 1 && matches.length > 0)) {
        return { ok: true, kind: 'ambiguous', messageid: null, shift: null };
    }
    if (matches.length === 1) {
        return {
            ok: true,
            kind: 'relocated',
            messageid: matches[0].messageid,
            shift: matches[0].messageid - record.messageid,
        };
    }
    return {
        ok: true,
        kind: sameHash.length > 0 ? 'out_of_window' : 'missing',
        messageid: null,
        shift: null,
    };
}

function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function bumpRev(entry) {
    return Number.isInteger(entry.rev) && entry.rev >= 1 ? entry.rev + 1 : 1;
}

/**
 * Pure reload pass over stored entries (`memory-retrieval.md` §3.6).
 *
 * - positioned entries keep their status; a stale entry never becomes ok just
 *   because its recorded position matches again;
 * - a unique ±5 match marks the entry stale and returns a proposed mapping
 *   for user confirmation (coordinates are not rewritten here);
 * - missing, duplicated or out-of-window matches mark the entry orphan.
 *
 * @param {{entries: Array, messages: Array}} input
 */
export function planReloadEntries(input) {
    if (!isPlainObject(input)) return { ok: false, reason: 'input_invalid' };
    if (!Array.isArray(input.entries)) return { ok: false, reason: 'entries_invalid' };
    if (!Array.isArray(input.messages)) return { ok: false, reason: 'messages_invalid' };
    const entries = [];
    const staleEntryIds = [];
    const orphanEntryIds = [];
    const positionedEntryIds = [];
    const proposals = [];
    let changed = false;
    for (let index = 0; index < input.entries.length; index += 1) {
        const entry = input.entries[index];
        const classified = classifyReloadEntry(entry, input.messages);
        if (!classified.ok) return { ok: false, reason: classified.reason };
        let next = entry;
        if (classified.kind === 'orphan') {
            if (entry.status !== 'orphan') {
                next = { ...entry, status: 'orphan', rev: bumpRev(entry) };
                changed = true;
            }
            orphanEntryIds.push(entry.id);
        } else if (classified.kind === 'stale') {
            if (entry.status !== 'stale') {
                next = { ...entry, status: 'stale', rev: bumpRev(entry) };
                changed = true;
            }
            staleEntryIds.push(entry.id);
            proposals.push({ entryId: entry.id, mapping: [...classified.mapping] });
        } else {
            positionedEntryIds.push(entry.id);
        }
        entries.push(next);
    }
    return {
        ok: true,
        entries,
        changed,
        staleEntryIds,
        orphanEntryIds,
        positionedEntryIds,
        proposals,
    };
}

function relocateExcluded(records, messages, stats) {
    let changed = false;
    const next = records.map((item) => {
        if (!isPlainObject(item) || typeof item.hash !== 'string' || !isMessageId(item.messageid)) {
            stats.unavailable += 1;
            return item;
        }
        const classified = classifyReloadCoordinate(
            { messageid: item.messageid, hash: item.hash },
            messages,
        );
        if (!classified.ok) {
            stats.unavailable += 1;
            return item;
        }
        if (classified.kind === 'relocated') {
            changed = true;
            stats.relocated += 1;
            return { ...item, messageid: classified.messageid };
        }
        if (classified.kind !== 'positioned') stats.unavailable += 1;
        return item;
    });
    return { records: next, changed };
}

function relocateFailure(record, messages, stats) {
    if (!isPlainObject(record)
        || !Array.isArray(record.messageids)
        || !Array.isArray(record.hashes)
        || record.messageids.length !== record.hashes.length) {
        stats.unavailable += 1;
        return record;
    }
    const messageids = record.messageids.slice();
    let changed = false;
    for (let index = 0; index < record.messageids.length; index += 1) {
        const messageid = record.messageids[index];
        const hash = record.hashes[index];
        if (!isMessageId(messageid) || typeof hash !== 'string' || hash.length === 0) {
            stats.unavailable += 1;
            continue;
        }
        const classified = classifyReloadCoordinate({ messageid, hash }, messages);
        if (!classified.ok) {
            stats.unavailable += 1;
            continue;
        }
        if (classified.kind === 'relocated') {
            messageids[index] = classified.messageid;
            changed = true;
            stats.relocated += 1;
        } else if (classified.kind !== 'positioned') {
            stats.unavailable += 1;
        }
    }
    return changed ? { ...record, messageids } : record;
}

function relocateLastCompression(record, messages, stats) {
    if (!isPlainObject(record)
        || !Number.isInteger(record.toMessageid)
        || typeof record.endBoundaryHash !== 'string'
        || record.endBoundaryHash.length === 0) {
        stats.unavailable += 1;
        return record;
    }
    const classified = classifyReloadCoordinate(
        { messageid: record.toMessageid, hash: record.endBoundaryHash },
        messages,
    );
    if (!classified.ok) {
        stats.unavailable += 1;
        return record;
    }
    if (classified.kind !== 'relocated') {
        if (classified.kind !== 'positioned') stats.unavailable += 1;
        return record;
    }
    const shift = classified.shift;
    const fromMessageid = Number.isInteger(record.fromMessageid)
        ? record.fromMessageid + shift
        : record.fromMessageid;
    if (!isMessageId(fromMessageid) || !isMessageId(classified.messageid)) {
        stats.unavailable += 1;
        return record;
    }
    stats.relocated += 1;
    return {
        ...record,
        fromMessageid,
        toMessageid: classified.messageid,
    };
}

/**
 * Pure conservative ±5 coordinate rebind for `excluded`, `failures` and
 * `lastCompression` on chat load. Unresolvable records are left untouched and
 * counted as unavailable; nothing is guessed or dropped here.
 *
 * @param {{
 *   excluded?: Array,
 *   failures?: Array,
 *   lastCompression?: object|null,
 *   messages: Array
 * }} input
 */
export function planReloadCoordinates(input) {
    if (!isPlainObject(input)) return { ok: false, reason: 'input_invalid' };
    if (!Array.isArray(input.messages)) return { ok: false, reason: 'messages_invalid' };
    const excludedInput = Array.isArray(input.excluded) ? input.excluded : [];
    const failuresInput = Array.isArray(input.failures) ? input.failures : [];
    const excludedStats = { relocated: 0, unavailable: 0 };
    const failureStats = { relocated: 0, unavailable: 0 };
    const lastStats = { relocated: 0, unavailable: 0 };
    const excluded = relocateExcluded(excludedInput, input.messages, excludedStats);
    let failures = failuresInput;
    let failuresChanged = false;
    const nextFailures = failuresInput.map((record) => {
        const next = relocateFailure(record, input.messages, failureStats);
        if (next !== record) failuresChanged = true;
        return next;
    });
    if (failuresChanged) failures = nextFailures;
    let lastCompression = input.lastCompression ?? null;
    let lastCompressionChanged = false;
    if (isPlainObject(lastCompression)) {
        const next = relocateLastCompression(lastCompression, input.messages, lastStats);
        if (next !== lastCompression) {
            lastCompression = next;
            lastCompressionChanged = true;
        }
    }
    return {
        ok: true,
        excluded: excluded.records,
        excludedChanged: excluded.changed,
        failures,
        failuresChanged,
        lastCompression,
        lastCompressionChanged,
        relocated: {
            excluded: excludedStats.relocated,
            failures: failureStats.relocated,
            lastCompression: lastStats.relocated,
        },
        unavailable: {
            excluded: excludedStats.unavailable,
            failures: failureStats.unavailable,
            lastCompression: lastStats.unavailable,
        },
    };
}
