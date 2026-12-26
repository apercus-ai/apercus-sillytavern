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

function isMessageId(value) {
    return Number.isInteger(value) && value >= 0;
}

function validSource(source) {
    if (!source || typeof source !== 'object') return false;
    if (!isMessageId(source.messageid)) return false;
    if (typeof source.hash !== 'string' || source.hash.length === 0) return false;
    if (typeof source.role !== 'string' || source.role.length === 0) return false;
    if (source.npc !== undefined && source.npc !== null && typeof source.npc !== 'string') return false;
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
    if (message.npc !== undefined && message.npc !== null && typeof message.npc !== 'string') return false;
    return true;
}

function normalizeNpc(value) {
    return value === undefined || value === null ? null : value;
}

function sameIdentity(source, message) {
    return source.hash === message.hash
        && source.role === message.role
        && normalizeNpc(source.npc) === normalizeNpc(message.npc);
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
