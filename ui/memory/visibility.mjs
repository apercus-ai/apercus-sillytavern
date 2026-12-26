/**
 * Pure source-location and visibility helpers for memory entries.
 *
 * No SillyTavern imports, DOM access, or persistence. Callers pass read-only
 * message views and entries; write actions are returned for the caller to apply.
 */

function isMessageId(value) {
    return Number.isInteger(value) && value >= 0;
}

function isSource(value) {
    if (!value || typeof value !== 'object') return false;
    if (!isMessageId(value.messageid)) return false;
    if (typeof value.hash !== 'string' || value.hash.length === 0) return false;
    if (typeof value.role !== 'string' || value.role.length === 0) return false;
    return true;
}

function isMessage(value) {
    if (!value || typeof value !== 'object') return false;
    if (!isMessageId(value.messageid)) return false;
    if (typeof value.hash !== 'string' || value.hash.length === 0) return false;
    if (typeof value.role !== 'string' || value.role.length === 0) return false;
    if (typeof value.is_system !== 'boolean') return false;
    return true;
}

function sameIdentity(source, message) {
    return source.hash === message.hash
        && source.role === message.role;
}

function sameSourceAtPosition(source, message) {
    return source.messageid === message.messageid && sameIdentity(source, message);
}

function indexMessages(messages) {
    if (!Array.isArray(messages)) return { ok: false, reason: 'messages_invalid' };
    const byId = new Map();
    for (let index = 0; index < messages.length; index += 1) {
        const message = messages[index];
        if (!isMessage(message)) return { ok: false, reason: `message_${index}_invalid` };
        if (byId.has(message.messageid)) return { ok: false, reason: `message_${index}_duplicate` };
        byId.set(message.messageid, message);
    }
    return { ok: true, byId };
}

function validEntry(entry) {
    if (!entry || typeof entry !== 'object') return false;
    if (typeof entry.id !== 'string' || entry.id.length === 0) return false;
    if (typeof entry.status !== 'string') return false;
    if (!Number.isInteger(entry.rev) || entry.rev < 1) return false;
    if (!Array.isArray(entry.sources) || entry.sources.length === 0) return false;
    return entry.sources.every(isSource);
}

/**
 * Classify how an entry's sources map onto the current chat.
 *
 * The recorded position wins when it still matches. Only sources whose recorded
 * position failed participate in the common-displacement check. A relocation
 * requires one unique negative displacement; positive/inconsistent/ambiguous
 * moves are returned as `ambiguous`, and any source with no identity match is
 * returned as `missing`.
 *
 * @param {{id:string,status:string,rev:number,sources:Array<object>}} entry
 * @param {Array<{messageid:number,hash:string,role:string,is_system:boolean}>} messages
 */
export function classifyEntrySources(entry, messages) {
    if (!validEntry(entry)) return { ok: false, reason: 'entry_invalid' };
    const indexed = indexMessages(messages);
    if (!indexed.ok) return indexed;
    const byId = indexed.byId;

    const mapping = new Array(entry.sources.length).fill(null);
    const moved = [];
    for (let index = 0; index < entry.sources.length; index += 1) {
        const source = entry.sources[index];
        const atPosition = byId.get(source.messageid);
        if (atPosition && sameSourceAtPosition(source, atPosition)) {
            mapping[index] = source.messageid;
        } else {
            moved.push(index);
        }
    }

    if (moved.length === 0) {
        return { ok: true, kind: 'unchanged', mapping, byId };
    }

    const positionsByIdentity = new Map();
    for (const message of messages) {
        const key = `${message.hash}\u0000${message.role}`;
        if (!positionsByIdentity.has(key)) positionsByIdentity.set(key, []);
        positionsByIdentity.get(key).push(message.messageid);
    }

    const candidateSets = [];
    for (const index of moved) {
        const source = entry.sources[index];
        const key = `${source.hash}\u0000${source.role}`;
        const positions = positionsByIdentity.get(key);
        if (!positions || positions.length === 0) {
            return { ok: true, kind: 'missing', mapping: null, byId };
        }
        const shifts = new Set(positions.map((position) => position - source.messageid));
        candidateSets.push(shifts);
    }

    let common = new Set([...candidateSets[0]].filter((shift) => shift < 0));
    for (let index = 1; index < candidateSets.length; index += 1) {
        common = new Set([...common].filter((shift) => candidateSets[index].has(shift)));
    }

    if (common.size !== 1) {
        return { ok: true, kind: 'ambiguous', mapping: null, byId };
    }

    const shift = [...common][0];
    for (const index of moved) {
        const source = entry.sources[index];
        const newId = source.messageid + shift;
        const matched = byId.get(newId);
        if (!matched || !sameIdentity(source, matched)) {
            return { ok: true, kind: 'ambiguous', mapping: null, byId };
        }
        mapping[index] = newId;
    }

    return { ok: true, kind: 'relocated', mapping, shift, byId };
}

/**
 * Scan ok entries against current messages and return visibility actions.
 *
 * - `staleEntries`: user unhid a plugin-hidden source; mark stale and unhide
 *   the remaining plugin-hidden sources of that entry.
 * - `markHiddenByMemory`: source matches and is currently hidden but the
 *   persisted flag is false; repair the crash/interrupted-hide state.
 * - `relocated`: write back new source positions before continuing.
 * - `ambiguous`: all sources exist but no unique negative displacement.
 * - `missing`: at least one source identity cannot be found.
 *
 * @param {{
 *   entries: Array<object>,
 *   messages: Array<object>
 * }} input
 */
export function planVisibilityScan(input) {
    if (!input || typeof input !== 'object') return { ok: false, reason: 'input_invalid' };
    if (!Array.isArray(input.entries)) return { ok: false, reason: 'entries_invalid' };
    const indexed = indexMessages(input.messages);
    if (!indexed.ok) return indexed;

    const validEntryIds = [];
    const staleEntries = [];
    const markHiddenByMemory = [];
    const relocated = [];
    const ambiguousEntryIds = [];
    const missingEntryIds = [];

    for (let entryIndex = 0; entryIndex < input.entries.length; entryIndex += 1) {
        const entry = input.entries[entryIndex];
        if (!validEntry(entry)) return { ok: false, reason: `entry_${entryIndex}_invalid` };
        if (entry.status !== 'ok') continue;

        const classified = classifyEntrySources(entry, input.messages);
        if (!classified.ok) return classified;

        if (classified.kind === 'missing') {
            missingEntryIds.push(entry.id);
            continue;
        }
        if (classified.kind === 'ambiguous') {
            ambiguousEntryIds.push(entry.id);
            continue;
        }
        if (classified.kind === 'relocated') {
            relocated.push({ entryId: entry.id, mapping: classified.mapping, shift: classified.shift });
        }

        const currentMessages = classified.mapping.map((messageid) => indexed.byId.get(messageid));
        const anyUserUnhidden = entry.sources.some((source, index) => (
            source.hiddenByMemory === true && currentMessages[index].is_system === false
        ));
        if (anyUserUnhidden) {
            const unhideMessageIds = [];
            for (let sourceIndex = 0; sourceIndex < entry.sources.length; sourceIndex += 1) {
                if (entry.sources[sourceIndex].hiddenByMemory === true
                    && currentMessages[sourceIndex].is_system === true) {
                    unhideMessageIds.push(currentMessages[sourceIndex].messageid);
                }
            }
            staleEntries.push({ entryId: entry.id, unhideMessageIds });
            continue;
        }

        for (let sourceIndex = 0; sourceIndex < entry.sources.length; sourceIndex += 1) {
            const source = entry.sources[sourceIndex];
            const message = currentMessages[sourceIndex];
            if (source.hiddenByMemory !== true && message.is_system === true) {
                markHiddenByMemory.push({ entryId: entry.id, messageid: message.messageid });
            }
        }

        const allHidden = entry.sources.every((source, index) => (
            source.hiddenByMemory === true && currentMessages[index].is_system === true
        ));
        if (allHidden) validEntryIds.push(entry.id);
    }

    return {
        ok: true,
        validEntryIds,
        staleEntries,
        markHiddenByMemory,
        relocated,
        ambiguousEntryIds,
        missingEntryIds,
    };
}

/**
 * Apply hide readback results to an entry's sources. Only sources read back as
 * `is_system:true` become `hiddenByMemory:true`; existing true flags stay true.
 *
 * @param {object} entry
 * @param {Map<number, boolean> | Record<string, boolean>} readback
 */
export function applyHideReadback(entry, readback) {
    if (!validEntry(entry)) return { ok: false, reason: 'entry_invalid' };
    const getReadback = (messageid) => {
        if (readback instanceof Map) return readback.get(messageid) === true;
        if (readback && typeof readback === 'object') return readback[messageid] === true;
        return false;
    };

    const sources = entry.sources.map((source) => Object.freeze({
        ...source,
        hiddenByMemory: source.hiddenByMemory === true || getReadback(source.messageid),
    }));
    const allHidden = sources.every((source) => source.hiddenByMemory === true);
    return {
        ok: true,
        entry: { ...entry, sources },
        allHidden,
    };
}

/**
 * Mark an entry stale after an edit/swipe or coordinate ambiguity and clear its
 * plugin-hidden flags. Optional current identities update hash/role in the
 * same source order without changing messageid.
 *
 * @param {object} entry
 * @param {Array<{hash:string,role:string}>} [currentIdentities]
 */
export function markEntryStale(entry, currentIdentities = null) {
    if (!validEntry(entry)) return { ok: false, reason: 'entry_invalid' };
    if (currentIdentities !== null) {
        if (!Array.isArray(currentIdentities) || currentIdentities.length !== entry.sources.length) {
            return { ok: false, reason: 'currentIdentities_invalid' };
        }
        for (let index = 0; index < currentIdentities.length; index += 1) {
            const identity = currentIdentities[index];
            if (!identity || typeof identity.hash !== 'string' || identity.hash.length === 0
                || typeof identity.role !== 'string' || identity.role.length === 0) {
                return { ok: false, reason: `currentIdentity_${index}_invalid` };
            }
        }
    }

    const sources = entry.sources.map((source, index) => {
        const identity = currentIdentities?.[index];
        return {
            ...source,
            ...(identity ? {
                hash: identity.hash,
                role: identity.role,
            } : {}),
            hiddenByMemory: false,
        };
    });
    return {
        ok: true,
        entry: {
            ...entry,
            status: 'stale',
            rev: entry.rev + 1,
            sources,
        },
    };
}

/**
 * Mark an entry stale without clearing the recorded `hiddenByMemory` flags.
 * Metadata-first unhide uses this so a failed/rolled-back unhide still lets a
 * later deletion rollback find and unhide floors left hidden by this plugin.
 *
 * @param {object} entry
 */
export function markEntryStalePreserveHidden(entry) {
    if (!validEntry(entry)) return { ok: false, reason: 'entry_invalid' };
    return {
        ok: true,
        entry: {
            ...entry,
            status: 'stale',
            rev: entry.rev + 1,
            sources: entry.sources.map((source) => ({ ...source })),
        },
    };
}

/**
 * Merge covered source messageids into inclusive consecutive ranges for
 * hideChatMessageRange. Gaps are never bridged; order is ascending.
 */
export function planHideRanges(messageIds) {
    if (!Array.isArray(messageIds)) return { ok: false, reason: 'messageIds_invalid' };
    for (let index = 0; index < messageIds.length; index += 1) {
        if (!isMessageId(messageIds[index])) return { ok: false, reason: `messageid_${index}_invalid` };
    }
    const sorted = [...new Set(messageIds)].sort((a, b) => a - b);
    const ranges = [];
    for (const messageid of sorted) {
        const last = ranges[ranges.length - 1];
        if (last && messageid === last.end + 1) {
            last.end = messageid;
        } else {
            ranges.push({ start: messageid, end: messageid });
        }
    }
    return { ok: true, ranges };
}

/**
 * Story message visibility: !is_system and not runtime-ignored. Tool invocation
 * messages written by ST 1.17.0 are is_system with extra.tool_invocations; they
 * are excluded by is_system and the explicit tool_invocations check. Any
 * `role:'tool'` message view is excluded uniformly as well.
 */
export function isVisibleStoryMessage(message) {
    if (!message || typeof message !== 'object') return false;
    if (message.is_system === true) return false;
    if (message.role === 'tool') return false;
    const extra = message.extra;
    if (extra && typeof extra === 'object') {
        if (extra[Symbol.for('ignore')]) return false;
        if (Array.isArray(extra.tool_invocations)) return false;
    }
    return true;
}

export function filterVisibleStoryMessages(messages) {
    if (!Array.isArray(messages)) return { ok: false, reason: 'messages_invalid' };
    for (let index = 0; index < messages.length; index += 1) {
        if (!messages[index] || typeof messages[index] !== 'object') {
            return { ok: false, reason: `message_${index}_invalid` };
        }
    }
    return { ok: true, messages: messages.filter((message) => isVisibleStoryMessage(message)) };
}
