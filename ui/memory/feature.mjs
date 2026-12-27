/**
 * Wiring of the memory runtime, injection providers, recall search and
 * compression flow to live SillyTavern state. All ST access comes through the
 * injected adapter/context functions; nothing here touches browser storage,
 * keys or raw credentials.
 */

import { createMemoryRuntime } from './runtime.mjs';
import { hashText, stripRecallTags } from './tag-codec.mjs';
import { buildSourceIdentity } from './source-identity.mjs';
import { applyRosterOps, renderRosterLines } from './roster.mjs';
import { readProfile } from './profile.mjs';
import { MEMORY_KEY, expectedBaseMatches, readRoster, readSummaryConfig, readRequestTokenBudget, snapshotExpectedBase, createStateId, writeRoster } from './state-store.mjs';
import { buildStateBlocks } from './state-injection.mjs';
import {
    readMemoryEpoch,
    readRecall,
    writeRecall,
    readEntries,
    readValidEntries,
    readExcluded,
    writeExcluded,
    writeEntries,
    readFailures,
    writeFailures,
    readLastCompression,
    writeLastCompression,
    bumpMemoryEpoch,
    allocateBatchId,
    removeFailure,
    recordFailure,
} from './memory-store.mjs';
import {
    applyHideReadback,
    classifyEntrySources,
    filterVisibleStoryMessages,
    markEntryStale,
    markEntryStalePreserveHidden,
    planHideRanges,
} from './visibility.mjs';
import { planReloadCoordinates, planReloadEntries } from './reload.mjs';
import { prepareSummaryWrite, summarizeBatch } from './summary-service.mjs';
import { entrySourceView, validateEntryEditDraft } from './panel-logic.mjs';
import { buildRecallBlockFromPlan } from './recall-block.mjs';
import { runRecallSearch } from './recall-search.mjs';
import { BUDGET_DEFAULTS, effectiveRecallTokens } from '../token/budget.mjs';
import {
    canDispatch,
    createDispatch,
    invalidateRecall,
    reconcileRecallAfterRollback,
    settleSearchResult,
} from './recall.mjs';
import { validateEntry } from './entry-schema.mjs';
import { enqueueForChat } from './audit-store.mjs';
import {
    planMemoryVisibility,
    applyMemoryVisibilityPlan,
    executeMemoryVisibilityPlan,
    runCompressionFlow,
} from './compression-flow.mjs';

const SEARCH_OUTPUT_RESERVE = 2048;
const RECALL_SNAPSHOT_LIMIT = 3;

function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function randomRequestId() {
    return `r-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

async function safeSave(fn) {
    try {
        await fn();
        return true;
    } catch {
        return false;
    }
}

async function buildMessageViewsChecked(chat) {
    const views = await buildMessageViews(chat);
    if (!Array.isArray(views)) return { ok: false, reason: 'message_invalid' };
    return { ok: true, views };
}

function messageRole(message) {
    return message && message.is_user === true ? 'user' : 'assistant';
}

function isNonNegativeInteger(value) {
    return Number.isInteger(value) && value >= 0;
}

function isPositiveInteger(value) {
    return Number.isInteger(value) && value >= 1;
}

function applyRosterOpsToDraft(metadata, ops) {
    if (!Array.isArray(ops) || ops.length === 0) return { ok: true, changed: false };
    const read = readRoster(metadata);
    if (!read.ok) return { ok: false, reason: read.reason };
    let characters = read.characters;
    let changed = false;
    for (const op of ops) {
        const applied = applyRosterOps(characters, [op], {
            generateId: () => createStateId(),
        });
        if (!applied.ok) continue;
        characters = applied.characters;
        changed = true;
    }
    if (!changed) return { ok: true, changed: false };
    const written = writeRoster(metadata, characters);
    if (!written.ok) return { ok: false, reason: written.reason };
    return { ok: true, changed: true };
}

function pruneRecallInDraft(metadata, entries) {
    const recall = readRecall(metadata);
    if (!recall || !Array.isArray(recall.matches)) return { ok: true, changed: false };
    const validIds = new Set((Array.isArray(entries) ? entries : [])
        .filter((entry) => isPlainObject(entry) && entry.status === 'ok' && validateEntry(entry).ok)
        .map((entry) => entry.id));
    const matches = recall.matches.filter((match) => isPlainObject(match) && validIds.has(match.id));
    if (matches.length === recall.matches.length) return { ok: true, changed: false };
    const next = { ...recall, matches };
    if (next.status === 'ready' && matches.length === 0) {
        next.status = 'empty';
        next.consumed = true;
    }
    const written = writeRecall(metadata, next);
    return { ok: written.ok, changed: written.ok, reason: written.reason };
}

function sameSourceSet(sources, floors) {
    if (!Array.isArray(sources) || !Array.isArray(floors) || sources.length !== floors.length) return false;
    const left = sources
        .map((source) => `${source.messageid}\u0000${source.hash}\u0000${source.role}`)
        .sort();
    const right = floors
        .map((floor) => `${floor.messageid}\u0000${floor.hash}\u0000${floor.role}`)
        .sort();
    return left.every((value, index) => value === right[index]);
}

function entrySourcesSignature(sources) {
    if (!Array.isArray(sources)) return null;
    return sources
        .map((source) => (
            isPlainObject(source)
                ? `${source.messageid}\u0000${source.hash}\u0000${source.role}\u0000${source.hiddenByMemory === true ? 1 : 0}`
                : 'invalid'
        ))
        .sort()
        .join('\u0001');
}

function sameEntrySourceSet(left, right) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
    return entrySourcesSignature(left) === entrySourcesSignature(right);
}

function uniqueEntryById(entries, id) {
    if (!Array.isArray(entries) || typeof id !== 'string' || id.length === 0) return null;
    const matches = entries.filter((entry) => isPlainObject(entry) && entry.id === id);
    return matches.length === 1 ? matches[0] : null;
}

function entryTargetMatches(current, target, options = {}) {
    if (!isPlainObject(current) || !isPlainObject(target)) return false;
    if (current.id !== target.id) return false;
    if (current.rev !== target.rev) return false;
    if (current.status !== target.status) return false;
    if (current.batchId !== target.batchId) return false;
    if (!sameEntrySourceSet(current.sources, target.sources)) return false;
    if (options.checkContent !== false) {
        if (current.s !== target.s) return false;
        try {
            if (JSON.stringify(current.entities) !== JSON.stringify(target.entities)) return false;
        } catch {
            return false;
        }
    }
    return true;
}

function fixStaleSummaryEntries(entries, oldEntry, workingEntries) {
    const used = new Set(workingEntries
        .filter((entry) => entry.id !== oldEntry.id)
        .map((entry) => entry.id));
    const fixed = [];
    for (let index = 0; index < entries.length; index += 1) {
        let id;
        if (index === 0) {
            id = oldEntry.id;
            used.add(id);
        } else {
            let suffix = 1;
            while (used.has(`${oldEntry.batchId}-${suffix}`)) suffix += 1;
            id = `${oldEntry.batchId}-${suffix}`;
            used.add(id);
        }
        const entry = {
            ...entries[index],
            id,
            batchId: oldEntry.batchId,
            rev: oldEntry.rev + 1,
        };
        const checked = validateEntry(entry);
        if (!checked.ok) return { ok: false, reason: checked.reason };
        fixed.push(entry);
    }
    return { ok: true, entries: fixed };
}

function buildLastCompressionCandidate(batchId, entries, viewsById) {
    const messageids = [];
    for (const entry of entries) {
        for (const source of entry.sources) messageids.push(source.messageid);
    }
    if (messageids.length === 0) return null;
    const fromMessageid = Math.min(...messageids);
    const toMessageid = Math.max(...messageids);
    const view = viewsById.get(toMessageid);
    if (!view || typeof view.hash !== 'string' || view.hash.length === 0) return null;
    return {
        batchId,
        fromMessageid,
        toMessageid,
        endBoundaryHash: view.hash,
    };
}

function isLaterCompression(candidate, existing) {
    if (!existing) return true;
    if (candidate.toMessageid !== existing.toMessageid) {
        return candidate.toMessageid > existing.toMessageid;
    }
    if (candidate.fromMessageid !== existing.fromMessageid) {
        return candidate.fromMessageid > existing.fromMessageid;
    }
    return candidate.batchId >= existing.batchId;
}

function skippedCompression(mode) {
    return {
        ok: true,
        mode,
        skipped: 'count_unavailable',
        batchesRun: 0,
        batchesFailed: 0,
        failuresAdded: 0,
        remainingUnits: 0,
        entriesAdded: 0,
        entriesReplaced: 0,
        hiddenFailed: 0,
    };
}

async function buildMessageViews(chat) {
    if (!Array.isArray(chat)) return null;
    const views = [];
    for (let messageid = 0; messageid < chat.length; messageid += 1) {
        const message = chat[messageid];
        const messageObject = isPlainObject(message);
        const rawText = messageObject && typeof message.mes === 'string' ? message.mes : '';
        const identity = await buildSourceIdentity({
            messageid,
            text: rawText,
            isUser: messageObject && message.is_user === true,
        });
        if (!identity.ok) return null;
        let text;
        try {
            text = stripRecallTags(rawText);
        } catch {
            return null;
        }
        const view = {
            messageid,
            hash: identity.source.hash,
            role: messageObject && message.role === 'tool' ? 'tool' : identity.source.role,
            is_system: messageObject && message.is_system === true,
            text,
        };
        if (messageObject && message.extra !== undefined && message.extra !== null) {
            if (!isPlainObject(message.extra)) return null;
            view.extra = message.extra;
        }
        views.push(view);
    }
    return views;
}

function sourcePairKey(messageid, hash) {
    return `${messageid}\u0000${hash}`;
}

function buildChatFingerprint(chat) {
    if (!Array.isArray(chat)) return null;
    const identities = [];
    for (const message of chat) {
        const object = isPlainObject(message);
        const rawText = object && typeof message.mes === 'string' ? message.mes : '';
        let hash;
        try {
            hash = hashText(rawText);
        } catch {
            return null;
        }
        const role = object && message.role === 'tool'
            ? 'tool'
            : (object && message.is_user === true ? 'user' : 'assistant');
        identities.push(`${role}\u0000${hash}`);
    }
    return identities;
}

// Deletion events only carry the new chat length. Comparing the remembered
// pre-deletion identities with the current chat yields the actual deleted
// interval when it is uniquely determined; duplicate bodies can leave more
// than one valid interval, in which case record rebinding must not guess.
function findDeletionInterval(oldIdentities, newIdentities) {
    if (!Array.isArray(oldIdentities) || !Array.isArray(newIdentities)) return null;
    const removed = oldIdentities.length - newIdentities.length;
    if (!Number.isInteger(removed) || removed < 1) return null;
    const newLength = newIdentities.length;
    let prefix = 0;
    while (prefix < newLength && oldIdentities[prefix] === newIdentities[prefix]) prefix += 1;
    let suffix = 0;
    while (suffix < newLength
        && oldIdentities[oldIdentities.length - 1 - suffix]
            === newIdentities[newLength - 1 - suffix]) {
        suffix += 1;
    }
    const start = newLength - suffix;
    const upper = Math.min(prefix, newLength);
    if (start !== upper) return null;
    return { start, count: removed };
}

function isDeletionInterval(value) {
    return isPlainObject(value)
        && Number.isInteger(value.start) && value.start >= 0
        && Number.isInteger(value.count) && value.count >= 1;
}

function mapDeletionMessageId(messageid, interval) {
    if (!isNonNegativeInteger(messageid) || !isDeletionInterval(interval)) return null;
    if (messageid < interval.start) return messageid;
    if (messageid >= interval.start + interval.count) return messageid - interval.count;
    return null;
}

function classifyDeletionCoordinate(record, views, interval) {
    if (!isPlainObject(record) || !isNonNegativeInteger(record.messageid)
        || typeof record.hash !== 'string' || record.hash.length === 0) {
        return { ok: false, reason: 'record_invalid' };
    }
    if (!Array.isArray(views)) return { ok: false, reason: 'views_invalid' };
    if (!isDeletionInterval(interval)) return { ok: false, reason: 'deletion_interval_unavailable' };
    const messageid = mapDeletionMessageId(record.messageid, interval);
    if (messageid === null) return { ok: false, reason: 'deleted_source' };
    const view = views[messageid];
    if (!isPlainObject(view) || view.messageid !== messageid) {
        return { ok: false, reason: 'expected_position_missing' };
    }
    if (view.hash !== record.hash) return { ok: false, reason: 'hash_mismatch' };
    return {
        ok: true,
        kind: messageid === record.messageid ? 'positioned' : 'relocated',
        messageid,
    };
}

function rebindExcludedRecords(excluded, views, interval) {
    let changed = false;
    const unavailable = [];
    const records = excluded.map((tombstone, index) => {
        const classified = classifyDeletionCoordinate(tombstone, views, interval);
        if (!classified.ok) {
            unavailable.push({
                kind: 'excluded',
                index,
                messageid: isPlainObject(tombstone) && isNonNegativeInteger(tombstone.messageid)
                    ? tombstone.messageid
                    : null,
                hash: isPlainObject(tombstone) && typeof tombstone.hash === 'string'
                    ? tombstone.hash
                    : null,
                reason: classified.reason,
            });
            return tombstone;
        }
        if (classified.kind === 'positioned') return tombstone;
        changed = true;
        return { ...tombstone, messageid: classified.messageid };
    });
    return { changed, excluded: records, unavailable };
}

function rebindFailureRecords(failures, views, interval) {
    let changed = false;
    const unavailable = [];
    const records = failures.map((failure, index) => {
        if (!isPlainObject(failure)
            || !Array.isArray(failure.messageids)
            || !Array.isArray(failure.hashes)
            || failure.messageids.length !== failure.hashes.length) {
            unavailable.push({
                kind: 'failures',
                index,
                id: isPlainObject(failure) && typeof failure.id === 'string' ? failure.id : null,
                reason: 'record_invalid',
            });
            return failure;
        }
        const nextMessageids = [];
        let recordChanged = false;
        let unresolvedReason = null;
        for (let item = 0; item < failure.messageids.length; item += 1) {
            const messageid = failure.messageids[item];
            const hash = failure.hashes[item];
            const classified = classifyDeletionCoordinate({ messageid, hash }, views, interval);
            if (!classified.ok) {
                unresolvedReason = classified.reason;
                break;
            }
            nextMessageids.push(classified.messageid);
            if (classified.kind === 'relocated') recordChanged = true;
        }
        if (unresolvedReason !== null) {
            unavailable.push({
                kind: 'failures',
                index,
                id: typeof failure.id === 'string' ? failure.id : null,
                reason: unresolvedReason,
            });
            return failure;
        }
        if (recordChanged) {
            changed = true;
            return { ...failure, messageids: nextMessageids };
        }
        return failure;
    });
    return { changed, failures: records, unavailable };
}

function rebindLastCompressionRecord(lastCompression, entries, nextEntries, views, interval) {
    const unavailable = () => ({ changed: false, lastCompression, unavailable: true });
    if (!isPlainObject(lastCompression)
        || !Number.isInteger(lastCompression.batchId) || lastCompression.batchId < 1
        || !isNonNegativeInteger(lastCompression.fromMessageid)
        || !isNonNegativeInteger(lastCompression.toMessageid)
        || typeof lastCompression.endBoundaryHash !== 'string'
        || lastCompression.endBoundaryHash.length === 0) {
        return unavailable();
    }
    if (!isDeletionInterval(interval) || !Array.isArray(views)
        || !Array.isArray(entries) || !Array.isArray(nextEntries)) {
        return unavailable();
    }
    const expectedFrom = mapDeletionMessageId(lastCompression.fromMessageid, interval);
    const expectedTo = mapDeletionMessageId(lastCompression.toMessageid, interval);
    if (expectedFrom === null || expectedTo === null) return unavailable();
    const boundary = views[expectedTo];
    if (!isPlainObject(boundary) || boundary.messageid !== expectedTo
        || boundary.hash !== lastCompression.endBoundaryHash) {
        return unavailable();
    }

    // No delta fallback: every Entry of the batch and every source must still
    // be ok, re-bound exactly to its deletion-interval position, and match the
    // current chat identity before the boundary record may move.
    const batchEntries = entries.filter((entry) => (
        isPlainObject(entry) && entry.batchId === lastCompression.batchId
    ));
    if (batchEntries.length === 0) return unavailable();
    const nextById = new Map();
    for (const entry of nextEntries) {
        if (!isPlainObject(entry) || typeof entry.id !== 'string' || nextById.has(entry.id)) {
            return unavailable();
        }
        nextById.set(entry.id, entry);
    }
    const mappedIds = [];
    for (const entry of batchEntries) {
        if (entry.status !== 'ok' || !Array.isArray(entry.sources) || entry.sources.length === 0) {
            return unavailable();
        }
        const nextEntry = nextById.get(entry.id);
        if (!isPlainObject(nextEntry) || nextEntry.status !== 'ok'
            || !Array.isArray(nextEntry.sources)
            || nextEntry.sources.length !== entry.sources.length) {
            return unavailable();
        }
        for (let index = 0; index < entry.sources.length; index += 1) {
            const source = entry.sources[index];
            const nextSource = nextEntry.sources[index];
            if (!isPlainObject(source) || !isNonNegativeInteger(source.messageid)
                || typeof source.hash !== 'string' || source.hash.length === 0
                || typeof source.role !== 'string' || source.role.length === 0
                || !isPlainObject(nextSource)) {
                return unavailable();
            }
            const expectedId = mapDeletionMessageId(source.messageid, interval);
            if (expectedId === null) return unavailable();
            if (nextSource.messageid !== expectedId
                || nextSource.hash !== source.hash
                || nextSource.role !== source.role) {
                return unavailable();
            }
            const view = views[expectedId];
            if (!isPlainObject(view) || view.messageid !== expectedId
                || view.hash !== source.hash || view.role !== source.role) {
                return unavailable();
            }
            mappedIds.push(expectedId);
        }
    }
    if (mappedIds.length === 0) return unavailable();
    const min = Math.min(...mappedIds);
    const max = Math.max(...mappedIds);
    if (min !== expectedFrom || max !== expectedTo) return unavailable();
    if (min === lastCompression.fromMessageid && max === lastCompression.toMessageid) {
        return { changed: false, lastCompression, unavailable: false };
    }
    return {
        changed: true,
        lastCompression: {
            ...lastCompression,
            fromMessageid: min,
            toMessageid: max,
        },
        unavailable: false,
    };
}

function attachUnavailableRecords(outcome, unavailableRecords) {
    if (!isPlainObject(outcome)) return outcome;
    const hasUnavailable = unavailableRecords.excluded.length > 0
        || unavailableRecords.failures.length > 0
        || unavailableRecords.lastCompression === true;
    if (!hasUnavailable) return outcome;
    return { ...outcome, unavailableRecords };
}

// Trigger message is the latest visible user message; include the two visible
// story floors before it (ascending). Never include hidden floors.
export function buildRecallSnapshot(chat) {    const filtered = filterVisibleStoryMessages(chat);
    if (!filtered.ok) return [];
    const visible = filtered.messages;
    let triggerIndex = -1;
    for (let index = visible.length - 1; index >= 0; index -= 1) {
        if (visible[index].is_user === true) {
            triggerIndex = index;
            break;
        }
    }
    if (triggerIndex < 0) triggerIndex = visible.length - 1;
    if (triggerIndex < 0) return [];
    const start = Math.max(0, triggerIndex - (RECALL_SNAPSHOT_LIMIT - 1));
    return visible.slice(start, triggerIndex + 1).map((message) => ({
        role: messageRole(message),
        content: stripRecallTags(typeof message.mes === 'string' ? message.mes : ''),
    }));
}

/**
 * @param {{
 *   st: object,                      // createStAdapter() result
 *   getMetadata: () => object|null,
 *   getExtensionSettings: () => object|null,
 *   metadataWriter: { update: Function }, // single metadata persistence entry
 *   saveChat?: () => Promise,             // ST chat file save for hide/tag side effects
 *   hooks: object,                   // createMemoryRequestHooks() result
 *   currentModel: () => (string|null),
 *   generate?: (body: object) => Promise<object>,
 *   searchTransportReady?: () => boolean, // 当前 ST custom_url 是否仍精确指向网关
 *   hideRange?: (start: number, end: number, unhide: boolean) => Promise<void>|void,
 *   getFixedTokens?: () => {tokens: number, accuracy: string},
 *   getRecallReserve?: () => number,
 *   getDraft?: () => string,
 *   now?: () => number,
 *   onChange?: () => void,
 *   onCompressionResult?: (result: object, mode: 'auto'|'backfill') => void,
 * }} deps
 */
export function createMemoryFeature(deps) {
    if (!isPlainObject(deps) || !isPlainObject(deps.st) || !isPlainObject(deps.hooks)) {
        throw new TypeError('deps.st and deps.hooks are required');
    }
    const now = typeof deps.now === 'function' ? deps.now : () => Date.now();
    const onChange = typeof deps.onChange === 'function' ? deps.onChange : () => {};
    const onCompressionResult = typeof deps.onCompressionResult === 'function'
        ? deps.onCompressionResult
        : null;
    const metadata = () => (typeof deps.getMetadata === 'function' ? deps.getMetadata() : null);
    const extensionSettings = () => (
        typeof deps.getExtensionSettings === 'function' ? deps.getExtensionSettings() : null
    );

    function writeMetadata(operation) {
        const writer = deps.metadataWriter;
        if (isPlainObject(writer) && typeof writer.update === 'function') {
            return writer.update(operation);
        }
        if (typeof writer === 'function') {
            try {
                return Promise.resolve(writer(operation));
            } catch {
                return Promise.resolve({ ok: false, applied: false, reason: 'writer_failed' });
            }
        }
        if (typeof deps.writeMetadata === 'function') {
            try {
                return Promise.resolve(deps.writeMetadata(operation));
            } catch {
                return Promise.resolve({ ok: false, applied: false, reason: 'writer_failed' });
            }
        }
        return Promise.resolve({ ok: false, applied: false, reason: 'writer_unavailable' });
    }

    function writeMemory(apply, options = {}) {
        const operation = { namespaces: [MEMORY_KEY], apply };
        if (isPlainObject(options) && options.expectedBase !== undefined) {
            operation.expectedBase = options.expectedBase;
        }
        return writeMetadata(operation);
    }

    const structuredCapability = { unsupported: false };
    let pendingSearches = 0;
    let pendingRecallSettlement = null;
    let compressionInFlight = false;
    let recallReserveTokens = 0;
    let recallReserveSnapshot = null;
    let recallReserveIdentity = null;
    let lifecycleGeneration = 0;
    let lastChatBaseline = null;
    const deletionQueueOwner = {};

    async function hideRange(start, end, unhide) {
        if (typeof deps.hideRange === 'function') {
            return deps.hideRange(start, end, unhide);
        }
        if (typeof deps.st.hideChatMessageRange === 'function') {
            return deps.st.hideChatMessageRange(start, end, unhide);
        }
        throw new Error('hide_unavailable');
    }

    function currentModel() {
        const model = typeof deps.currentModel === 'function' ? deps.currentModel() : null;
        return typeof model === 'string' && model.length > 0 ? model : null;
    }

    function searchTransportReady() {
        if (typeof deps.searchTransportReady !== 'function') return false;
        try {
            return deps.searchTransportReady() === true;
        } catch {
            return false;
        }
    }

    async function countMessagesLocal(messages, model) {
        return deps.hooks.estimator.countMessageTokens(messages, { model, source: 'local' });
    }

    async function countDraftTokens(draft, model) {
        if (draft.length === 0) return { ok: true, tokens: BUDGET_DEFAULTS.draftTokens };
        const counted = await countMessagesLocal([{
            messageid: 0,
            text: draft,
            is_system: false,
            role: 'user',
            extra: {},
        }], model);
        if (!isPlainObject(counted) || counted.status !== 'ok'
            || counted.scope !== 'message_text' || counted.source !== 'local'
            || counted.accuracy !== 'exact'
            || !isNonNegativeInteger(counted.total) || counted.total <= 0) {
            return { ok: false };
        }
        return { ok: true, tokens: counted.total };
    }

    function readFixedTokens() {
        if (typeof deps.getFixedTokens !== 'function') return { ok: false };
        let value;
        try {
            value = deps.getFixedTokens();
        } catch {
            return { ok: false };
        }
        if (!isPlainObject(value) || value.ok === false) return { ok: false };
        if (!isNonNegativeInteger(value.tokens)) return { ok: false };
        if (!['exact', 'approx', 'rough'].includes(value.accuracy)) return { ok: false };
        const meta = isPlainObject(value.meta)
            ? value.meta
            : (isPlainObject(value.fixedTokensMeta) ? value.fixedTokensMeta : null);
        return { ok: true, tokens: value.tokens, accuracy: value.accuracy, meta };
    }

    function currentChatId() {
        try {
            const id = deps.st.getChatId();
            return typeof id === 'string' ? id : null;
        } catch {
            return null;
        }
    }

    function captureRuntimeContext(md) {
        const chatId = currentChatId();
        if (typeof chatId !== 'string' || chatId.length === 0) return null;
        let chat;
        try {
            chat = deps.st.getChat();
        } catch {
            return null;
        }
        return {
            chatId,
            epoch: readMemoryEpoch(md),
            generation: lifecycleGeneration,
            chat: Array.isArray(chat) ? chat : null,
        };
    }

    function isRuntimeContextCurrent(context) {
        if (!context) return false;
        if (currentChatId() !== context.chatId) return false;
        if (lifecycleGeneration !== context.generation) return false;
        const md = metadata();
        if (!md || readMemoryEpoch(md) !== context.epoch) return false;
        let chat;
        try {
            chat = deps.st.getChat();
        } catch {
            return false;
        }
        if (context.chat !== null && chat !== context.chat) return false;
        return true;
    }

    function captureMatchedContext(md, chat, chatId = null, epoch = null) {
        if (!isPlainObject(md) || !Array.isArray(chat)) return null;
        const context = captureRuntimeContext(md);
        if (!context || context.chat !== chat) return null;
        if (typeof chatId === 'string' && chatId.length > 0 && context.chatId !== chatId) {
            return null;
        }
        if (isNonNegativeInteger(epoch) && context.epoch !== epoch) return null;
        return context;
    }

    function checkBaseCurrent(context, expectedBase) {
        if (!isRuntimeContextCurrent(context)) {
            return { ok: false, kind: 'context_changed', reason: 'context_changed' };
        }
        let md;
        try {
            md = metadata();
        } catch {
            md = null;
        }
        if (!isPlainObject(md) || !expectedBaseMatches(md, expectedBase)) {
            return { ok: false, kind: 'metadata_conflict', reason: 'metadata_conflict', conflict: true };
        }
        return { ok: true };
    }

    function staleRecallBlock() {
        return { block: null, reserveTokens: 0, stale: true, reason: 'context_changed' };
    }

    function compressionContextFields(context) {
        return {
            chatId: context.chatId,
            epoch: context.epoch,
            chatGeneration: context.generation,
            getLiveState: () => ({
                chatId: currentChatId(),
                epoch: readMemoryEpoch(metadata()),
                generation: lifecycleGeneration,
                chat: deps.st.getChat(),
            }),
        };
    }

    function getRecallReserve() {
        const md = metadata();
        const recall = readRecall(md);
        if (!recall || recall.status !== 'ready' || recall.consumed === true) return 0;
        if (!recallReserveIdentity
            || recall.requestId !== recallReserveIdentity.requestId
            || recall.epoch !== recallReserveIdentity.epoch) return 0;
        return isNonNegativeInteger(recallReserveTokens) ? recallReserveTokens : 0;
    }

    function getRecallReserveSnapshot() {
        if (!recallReserveSnapshot) return 0;
        if (recallReserveSnapshot.chatId !== null
            && currentChatId() !== recallReserveSnapshot.chatId) return 0;
        if (recallReserveSnapshot.epoch !== null) {
            const md = metadata();
            const epoch = md ? readMemoryEpoch(md) : null;
            if (epoch !== recallReserveSnapshot.epoch) return 0;
        }
        return recallReserveSnapshot.tokens;
    }

    function readRecallReserve() {
        if (typeof deps.getRecallReserve !== 'function') {
            return { ok: true, tokens: getRecallReserve() };
        }
        let value;
        try {
            value = deps.getRecallReserve();
        } catch {
            return { ok: false };
        }
        if (value === undefined || value === null) return { ok: true, tokens: getRecallReserve() };
        if (!isNonNegativeInteger(value)) return { ok: false };
        return { ok: true, tokens: value };
    }

    async function prepareCompressionInputs(model) {
        const fixed = readFixedTokens();
        if (!fixed.ok) return { ok: false };
        const recall = readRecallReserve();
        if (!recall.ok) return { ok: false };
        let rawDraft = '';
        if (typeof deps.getDraft === 'function') {
            try {
                rawDraft = deps.getDraft();
            } catch {
                return { ok: false };
            }
        }
        if (typeof rawDraft !== 'string') return { ok: false };
        const draft = rawDraft;
        let draftTokens = 512;
        let draftTokensAccuracy = 'exact';
        if (draft.length > 0) {
            const counted = await deps.hooks.estimator.countMessageTokens([{
                messageid: 0,
                text: draft,
                is_system: false,
                role: 'user',
                extra: {},
            }], { model, source: 'local' });
            if (!counted || counted.status !== 'ok' || counted.scope !== 'message_text'
                || counted.source !== 'local' || counted.accuracy !== 'exact'
                || !Number.isInteger(counted.total) || counted.total <= 0) {
                return { ok: false };
            }
            draftTokens = counted.total;
            draftTokensAccuracy = counted.accuracy;
        }
        return {
            ok: true,
            value: {
                fixedTokens: fixed.tokens,
                fixedTokensAccuracy: fixed.accuracy,
                fixedTokensMeta: fixed.meta,
                recallReserve: recall.tokens,
                draft,
                draftTokens,
                draftTokensAccuracy,
            },
        };
    }

    function visibilityScanResult(plan, effects) {
        if (!plan || plan.ok !== true) {
            return { ok: false, reason: plan && plan.reason ? plan.reason : 'scan_failed' };
        }
        if (!effects || effects.ok !== true) {
            return {
                ok: false,
                reason: effects && effects.reason ? effects.reason : 'context_changed',
            };
        }
        return {
            ok: true,
            changed: Boolean(plan.changed || effects.unhideChanged),
            staleEntryIds: [...plan.staleEntryIds],
            unhiddenIds: [...effects.unhiddenIds],
            relocatedEntryIds: [...plan.relocatedEntryIds],
            markedHiddenIds: [...plan.markedHiddenIds],
            ambiguousEntryIds: [...plan.ambiguousEntryIds],
            missingEntryIds: [...plan.missingEntryIds],
            excludedAdded: plan.excludedAdded,
            unhideFailedIds: [...effects.unhideFailedIds],
        };
    }

    // Visibility repair computes a pure plan on the metadata writer's cloned
    // draft and commits that patch first. hide/unhide floor side effects only
    // execute after the route accepted the patch for this same chat; a failed
    // scan or metadata write leaves no floor side effects behind.
    async function scanAndCommit({ chat, context = null, nowValue = now() }) {
        if (!context || !isRuntimeContextCurrent(context)) {
            const failed = { ok: false, applied: false, reason: 'context_changed' };
            return {
                scanned: { ok: false, reason: 'context_changed' },
                outcome: failed,
                memoryChanged: false,
                plan: null,
                effects: null,
            };
        }
        let plan = null;
        let plannedChanged = false;
        const outcome = await writeMemory(async (draft) => {
            if (!isRuntimeContextCurrent(context)) {
                return { ok: false, reason: 'context_changed' };
            }
            const planned = await planMemoryVisibility({
                metadata: draft,
                chat,
                now: nowValue,
                isCurrent: () => isRuntimeContextCurrent(context),
            });
            if (!planned || planned.ok !== true) {
                return {
                    ok: false,
                    reason: planned && planned.reason ? planned.reason : 'scan_failed',
                };
            }
            plan = planned;
            if (!planned.changed) {
                return { ok: true, skipWrite: true, value: { changed: false } };
            }
            if (!isRuntimeContextCurrent(context)) {
                return { ok: false, reason: 'context_changed' };
            }
            const applied = applyMemoryVisibilityPlan(draft, planned);
            if (!applied.ok) {
                return { ok: false, reason: applied.reason || 'metadata_invalid' };
            }
            plannedChanged = true;
            return { ok: true, value: { changed: true } };
        });

        let effects = {
            ok: true,
            aborted: false,
            unhiddenIds: [],
            unhideFailedIds: [],
            unhideChanged: false,
        };
        const committed = outcome && outcome.ok === true && outcome.applied === true;
        if (committed && plan) {
            if (!isRuntimeContextCurrent(context)) {
                effects = { ...effects, ok: false, aborted: true, reason: 'context_changed' };
            } else {
                effects = await executeMemoryVisibilityPlan(
                    plan,
                    hideRange,
                    () => isRuntimeContextCurrent(context),
                );
            }
        }

        let scanned;
        if (!outcome || outcome.ok !== true) {
            scanned = {
                ok: false,
                reason: outcome && outcome.reason ? outcome.reason : 'scan_failed',
            };
        } else if (outcome.applied !== true) {
            scanned = plan && plan.ok === true && plannedChanged === false
                ? visibilityScanResult(plan, effects)
                : { ok: false, reason: 'scan_not_applied' };
        } else if (!plan || plan.ok !== true) {
            scanned = { ok: false, reason: 'scan_failed' };
        } else if (!effects || effects.ok !== true) {
            scanned = {
                ok: false,
                reason: effects && effects.reason ? effects.reason : 'context_changed',
            };
        } else {
            scanned = visibilityScanResult(plan, effects);
        }
        return {
            scanned,
            outcome,
            memoryChanged: committed && plannedChanged,
            plan,
            effects,
        };
    }

    async function scanBeforeCompression(md, chat, context) {
        try {
            const { scanned, outcome } = await scanAndCommit({ chat, context, nowValue: now() });
            if (!context || !isRuntimeContextCurrent(context)) {
                return { ok: false, kind: 'context_changed', reason: 'context_changed' };
            }
            if (!outcome || outcome.ok !== true) {
                const reason = outcome && outcome.reason ? outcome.reason : 'metadata_write_failed';
                return {
                    ok: false,
                    kind: reason === 'context_changed' ? 'context_changed' : 'metadata_write_failed',
                    reason,
                };
            }
            if (!scanned || scanned.ok !== true) {
                const reason = scanned && scanned.reason ? scanned.reason : 'scan_failed';
                return {
                    ok: false,
                    kind: reason === 'context_changed' ? 'context_changed' : 'scan_failed',
                    reason,
                };
            }
            if (!isRuntimeContextCurrent(context)) {
                return { ok: false, kind: 'context_changed', reason: 'context_changed' };
            }
            if (outcome.ok === true && outcome.applied === true && scanned.changed) {
                // Visibility/tag side effects still persist through ST's chat file.
                if (typeof deps.saveChat === 'function') await safeSave(deps.saveChat);
            }
            return scanned;
        } catch {
            return { ok: false, kind: 'scan_failed', reason: 'scan_failed' };
        }
    }

    function readRecallConfigLimits(md) {
        const read = readSummaryConfig(md);
        if (!read.ok) return { ok: false, reason: read.reason };
        if (read.config === null) {
            return {
                ok: true,
                limits: {
                    contextTokenBudget: BUDGET_DEFAULTS.contextTokenBudget,
                    maxInjectMessages: BUDGET_DEFAULTS.maxInjectMessages,
                    maxInjectTokens: BUDGET_DEFAULTS.maxInjectTokens,
                },
            };
        }
        return {
            ok: true,
            limits: {
                contextTokenBudget: read.config.contextTokenBudget,
                maxInjectMessages: read.config.maxInjectMessages,
                maxInjectTokens: read.config.maxInjectTokens,
            },
        };
    }

    async function buildRecallBlock({ chat, chatId, recall, epoch }) {
        rememberChatBaseline();
        recallReserveTokens = 0;
        recallReserveSnapshot = null;
        recallReserveIdentity = null;
        const md = metadata();
        if (!md || !recall || !Array.isArray(chat)) return { block: null, reserveTokens: 0 };
        const context = captureMatchedContext(md, chat, chatId, epoch);
        if (!context) return staleRecallBlock();
        try {
            const { scanned, outcome } = await scanAndCommit({ chat, context, nowValue: now() });
            if (!isRuntimeContextCurrent(context)) return staleRecallBlock();
            if (outcome && outcome.ok === true && outcome.applied === true
                && scanned && scanned.ok === true && scanned.changed) {
                if (typeof deps.saveChat === 'function') await safeSave(deps.saveChat);
            }
        } catch {
            // Visibility repair is best effort; injection still re-checks identities.
        }
        if (!isRuntimeContextCurrent(context)) return staleRecallBlock();
        const model = currentModel();
        if (!model) return { block: null, reserveTokens: 0 };
        const entriesRead = readValidEntries(md);
        if (!entriesRead.ok) return { block: null, reserveTokens: 0 };
        const views = await buildMessageViews(chat);
        if (!isRuntimeContextCurrent(context)) return staleRecallBlock();
        if (!views) return { block: null, reserveTokens: 0 };
        const entryById = new Map();
        for (const entry of entriesRead.entries) {
            if (entry.status === 'ok') entryById.set(entry.id, entry);
        }

        const events = [];
        const sourceMessageIds = [];
        const sourceTexts = new Map();
        for (const match of recall.matches) {
            const entry = isPlainObject(match) ? entryById.get(match.id) : null;
            if (!entry) continue;
            const classified = classifyEntrySources(entry, views);
            if (!classified.ok || classified.kind !== 'unchanged') continue;
            const sources = [];
            for (const source of entry.sources) {
                if (source.hiddenByMemory !== true) continue;
                const message = chat[source.messageid];
                if (!isPlainObject(message) || message.is_system !== true) continue;
                const text = stripRecallTags(typeof message.mes === 'string' ? message.mes : '');
                if (text.length === 0) continue;
                sources.push({ messageid: source.messageid, text });
                sourceTexts.set(source.messageid, text);
            }
            if (sources.length === 0) continue;
            events.push({ id: entry.id, s: entry.s, sources });
            for (const source of sources) sourceMessageIds.push(source.messageid);
        }
        if (events.length === 0) return { block: null, reserveTokens: 0 };

        // Dynamic recall ceiling (`memory-retrieval.md` §4.5): every component
        // must be locally exact and admitted; unavailable components fail
        // closed instead of injecting against a guessed or rough budget.
        const limitsRead = readRecallConfigLimits(md);
        if (!limitsRead.ok) return { block: null, reserveTokens: 0 };
        const fixed = readFixedTokens();
        if (!fixed.ok || fixed.accuracy !== 'exact') return { block: null, reserveTokens: 0 };
        const history = await deps.hooks.estimator.estimateVisibleStoryTokens(views, {
            model,
            source: 'local',
        });
        if (!isRuntimeContextCurrent(context)) return staleRecallBlock();
        if (!isPlainObject(history) || history.status !== 'ok'
            || history.source !== 'local' || history.scope !== 'visible_story'
            || history.accuracy !== 'exact' || !isNonNegativeInteger(history.total)) {
            return { block: null, reserveTokens: 0 };
        }
        let rawDraft;
        try {
            rawDraft = typeof deps.getDraft === 'function' ? deps.getDraft() : null;
        } catch {
            return { block: null, reserveTokens: 0 };
        }
        if (typeof rawDraft !== 'string') return { block: null, reserveTokens: 0 };
        const draftCount = await countDraftTokens(rawDraft, model);
        if (!isRuntimeContextCurrent(context)) return staleRecallBlock();
        if (!draftCount.ok) return { block: null, reserveTokens: 0 };
        const effective = effectiveRecallTokens({
            contextTokenBudget: limitsRead.limits.contextTokenBudget,
            fixedTokens: fixed.tokens,
            historyTokens: history.total,
            draftTokens: draftCount.tokens,
            maxInjectTokens: limitsRead.limits.maxInjectTokens,
        });
        if (!effective.ok || effective.tokens <= 0) return { block: null, reserveTokens: 0 };

        // Precompute the candidate neighbor floors around source messageids:
        // only floors hidden by the memory module and covered by a valid entry
        // whose sources are all unchanged and still hidden right now.
        const coveredHidden = new Set();
        for (const entry of entriesRead.entries) {
            if (entry.status !== 'ok') continue;
            const classified = classifyEntrySources(entry, views);
            if (!classified.ok || classified.kind !== 'unchanged') continue;
            const allHidden = entry.sources.every((source) => {
                if (source.hiddenByMemory !== true) return false;
                const message = chat[source.messageid];
                return isPlainObject(message) && message.is_system === true;
            });
            if (!allHidden) continue;
            for (const source of entry.sources) coveredHidden.add(source.messageid);
        }
        const neighborIds = new Set();
        for (const messageid of sourceMessageIds) {
            for (const candidate of [messageid - 1, messageid + 1]) {
                if (candidate < 0 || !coveredHidden.has(candidate)) continue;
                if (sourceMessageIds.includes(candidate)) continue;
                const message = chat[candidate];
                if (!isPlainObject(message) || message.is_system !== true) continue;
                neighborIds.add(candidate);
            }
        }

        // Count every text through the local o200k tokenizer. Injection only
        // admits exact local message_text counts; rough/approx cannot admit.
        const viewsForCount = [];
        const seenSource = new Set();
        events.forEach((event, index) => {
            for (const source of event.sources) {
                if (seenSource.has(source.messageid)) continue;
                seenSource.add(source.messageid);
                viewsForCount.push({
                    messageid: source.messageid,
                    text: source.text,
                    is_system: true,
                    role: 'assistant',
                    extra: {},
                });
            }
            viewsForCount.push({
                messageid: 100000000 + index,
                text: event.s,
                is_system: true,
                role: 'assistant',
                extra: {},
            });
        });
        const neighborTexts = new Map();
        for (const messageid of neighborIds) {
            const message = chat[messageid];
            const text = stripRecallTags(typeof message.mes === 'string' ? message.mes : '');
            if (text.length === 0) continue;
            neighborTexts.set(messageid, text);
            viewsForCount.push({
                messageid,
                text,
                is_system: true,
                role: 'assistant',
                extra: {},
            });
        }
        const counts = await countMessagesLocal(viewsForCount, model);
        if (!isRuntimeContextCurrent(context)) return staleRecallBlock();
        if (!isPlainObject(counts) || counts.status !== 'ok'
            || counts.scope !== 'message_text' || counts.source !== 'local'
            || counts.accuracy !== 'exact' || !isNonNegativeInteger(counts.total)) {
            return { block: null, reserveTokens: 0 };
        }
        const countOf = (messageid) => {
            const value = counts.counts instanceof Map
                ? counts.counts.get(messageid)
                : counts.counts?.[messageid];
            return Number.isInteger(value) && value >= 0 ? value : null;
        };

        const plannedEvents = [];
        for (let index = 0; index < events.length; index += 1) {
            const event = events[index];
            const sources = [];
            let valid = true;
            for (const source of event.sources) {
                const tokens = countOf(source.messageid);
                if (tokens === null) {
                    valid = false;
                    break;
                }
                sources.push({ messageid: source.messageid, tokens, text: source.text });
            }
            const summaryTokens = countOf(100000000 + index);
            if (!valid || summaryTokens === null) return { block: null, reserveTokens: 0 };
            plannedEvents.push({
                id: event.id,
                s: event.s,
                summaryTokens,
                sources,
            });
        }

        const neighbors = [];
        for (const [messageid, text] of neighborTexts) {
            const tokens = countOf(messageid);
            if (tokens === null) return { block: null, reserveTokens: 0 };
            neighbors.push({ messageid, tokens, eligible: true, text });
        }

        const built = buildRecallBlockFromPlan({
            events: plannedEvents,
            neighbors,
            maxInjectMessages: limitsRead.limits.maxInjectMessages,
            maxInjectTokens: effective.tokens,
        });
        if (!built.ok) return { block: null, reserveTokens: 0 };
        recallReserveTokens = built.reserveTokens;
        const identityRequestId = typeof recall.requestId === 'string' && recall.requestId.length > 0
            ? recall.requestId
            : null;
        const identityEpoch = isNonNegativeInteger(recall.epoch) ? recall.epoch : null;
        recallReserveIdentity = identityRequestId !== null && identityEpoch !== null
            ? { requestId: identityRequestId, epoch: identityEpoch }
            : null;
        const snapshotChatId = typeof chatId === 'string' ? chatId : currentChatId();
        const snapshotEpoch = isNonNegativeInteger(epoch) ? epoch : readMemoryEpoch(md);
        recallReserveSnapshot = {
            tokens: built.reserveTokens,
            chatId: snapshotChatId,
            epoch: isNonNegativeInteger(snapshotEpoch) ? snapshotEpoch : null,
        };
        return { block: built.block, reserveTokens: built.reserveTokens };
    }

    async function writeRecallSettlement(settlement) {
        const { chatId, requestId, epoch, matches } = settlement;
        let wrote = false;
        let outcome;
        try {
            // Latest-draft writer mode: unrelated concurrent writes must not
            // discard the search result. The apply callback re-checks the live
            // chat and recall identity before writing.
            outcome = await writeMemory((draft) => {
                if (!chatId || currentChatId() !== chatId) {
                    return { ok: true, skipWrite: true };
                }
                const current = readRecall(draft);
                if (!current || current.status !== 'searching' || current.consumed === true
                    || current.requestId !== requestId || current.epoch !== epoch) {
                    return { ok: true, skipWrite: true };
                }
                const settled = settleSearchResult(current, { requestId, epoch, matches });
                if (!settled.applied) return { ok: true, skipWrite: true };
                const written = writeRecall(draft, settled.recall);
                if (!written.ok) return { ok: false, reason: written.reason };
                wrote = true;
                return { ok: true };
            });
        } catch {
            outcome = { ok: false, reason: 'writer_failed' };
        }
        return { outcome, wrote };
    }

    function clearPendingRecallSettlement(settlement) {
        const pending = pendingRecallSettlement;
        if (!pending) return;
        if (settlement && (pending.chatId !== settlement.chatId
            || pending.requestId !== settlement.requestId || pending.epoch !== settlement.epoch)) {
            return;
        }
        pendingRecallSettlement = null;
    }

    function shouldRetryRecallSettlement(outcome) {
        if (!isPlainObject(outcome) || outcome.ok === true || outcome.conflict === true) {
            return false;
        }
        if (outcome.status === 0) return true;
        if (Number.isInteger(outcome.status)) {
            return outcome.status >= 500 && outcome.status <= 599;
        }
        return outcome.reason === 'request_failed';
    }

    async function settleRecall(settlement, delays = [0, 0, 200]) {
        let lastOutcome = null;
        for (let attempt = 0; attempt < delays.length; attempt += 1) {
            if (attempt > 0) {
                await new Promise((resolve) => setTimeout(resolve, delays[attempt]));
            }
            const { outcome, wrote } = await writeRecallSettlement(settlement);
            lastOutcome = outcome;
            if (outcome && outcome.ok === true) {
                clearPendingRecallSettlement(settlement);
                if (outcome.applied === true && wrote) onChange();
                return { ok: true, changed: wrote };
            }
            if (!shouldRetryRecallSettlement(outcome)) break;
        }
        // 写回失败先把收口留待重试：只在当前 recall 仍是同一次 searching 时
        // 保留，后续事件重试仍受 requestId / epoch 校验保护，不会覆盖新 recall。
        let live = null;
        try {
            const md = metadata();
            live = md ? readRecall(md) : null;
        } catch {
            live = null;
        }
        if (live && live.status === 'searching' && live.consumed !== true
            && live.requestId === settlement.requestId && live.epoch === settlement.epoch
            && currentChatId() === settlement.chatId) {
            pendingRecallSettlement = settlement;
        } else {
            clearPendingRecallSettlement(settlement);
        }
        return { ok: false, changed: false, outcome: lastOutcome };
    }

    async function retryPendingRecallSettlement() {
        const pending = pendingRecallSettlement;
        if (!pending) return;
        let live = null;
        try {
            const md = metadata();
            live = md ? readRecall(md) : null;
        } catch {
            live = null;
        }
        if (!live || live.status !== 'searching' || live.consumed === true
            || live.requestId !== pending.requestId || live.epoch !== pending.epoch
            || currentChatId() !== pending.chatId) {
            clearPendingRecallSettlement(pending);
            return;
        }
        await settleRecall(pending, [0]);
    }

    async function runSearch({ chat, chatId, epoch, requestId }) {
        const searchChatId = typeof chatId === 'string' && chatId.length > 0
            ? chatId
            : currentChatId();
        const settle = (matches) => settleRecall({
            chatId: searchChatId,
            requestId,
            epoch,
            matches,
        });
        if (!searchTransportReady()) return settle([]);
        try {
            const model = currentModel();
            const md = metadata();
            if (!md || !model) return settle([]);
            const budget = readRequestTokenBudget(md);
            if (!Number.isInteger(budget) || budget < 1) return settle([]);
            const entries = readValidEntries(md);
            if (!entries.ok) return settle([]);
            const usableEntries = entries.entries.filter((entry) => entry.status === 'ok' && validateEntry(entry).ok);
            const roster = readRoster(md);
            const characters = roster.ok ? roster.characters : [];
            const rosterText = renderRosterLines(characters);
            const rosterLines = typeof rosterText === 'string' && rosterText.length > 0
                ? rosterText.split('\n').filter((line) => line.length > 0)
                : [];
            const snapshot = buildRecallSnapshot(chat);
            if (snapshot.length === 0) return settle([]);

            const countRequestTokens = async (view) => {
                if (!searchTransportReady()) return { status: 'unavailable', reason: 'request_unavailable' };
                if (!isPlainObject(view)) return { status: 'unavailable', reason: 'request_invalid' };
                const { model: viewModel, ...request } = view;
                return deps.hooks.estimator.countRequestTokens(request, {
                    model: typeof viewModel === 'string' && viewModel.length > 0 ? viewModel : model,
                    source: 'gateway',
                });
            };
            const callModel = async ({ messages, tools, tool_choice }) => {
                if (!searchTransportReady()) return { ok: false, kind: 'request_failed' };
                if (typeof deps.generate !== 'function') return { ok: false, kind: 'request_failed' };
                let response;
                try {
                    response = await deps.generate({
                        chat_completion_source: 'custom',
                        custom_url: 'https://api.apercus.ai/v1',
                        model,
                        messages,
                        tools,
                        tool_choice,
                        temperature: 0.2,
                        max_tokens: 2048,
                        stream: false,
                    });
                } catch {
                    return { ok: false, kind: 'request_failed' };
                }
                if (!isPlainObject(response) || response.ok !== true || !isPlainObject(response.json)) {
                    return { ok: false, kind: 'request_failed' };
                }
                const json = response.json;
                if (json.error) return { ok: false, kind: 'request_failed' };
                const message = json.choices?.[0]?.message;
                if (!isPlainObject(message)) return { ok: false, kind: 'request_failed' };
                return {
                    ok: true,
                    message: {
                        content: typeof message.content === 'string' ? message.content : '',
                        tool_calls: message.tool_calls,
                    },
                };
            };

            // If the three-message snapshot does not fit the budget, drop from
            // the oldest until it fits (the trigger message always stays).
            let result = null;
            for (let drop = 0; drop <= snapshot.length - 1; drop += 1) {
                const candidate = snapshot.slice(drop);
                result = await runRecallSearch({
                    model,
                    requestTokenBudget: budget,
                    snapshot: candidate,
                    rosterLines,
                    entries: usableEntries,
                    characters,
                    countRequestTokens,
                    callModel,
                });
                const initialOverBudget = result.reason === 'over_budget'
                    && result.requests === 0;
                if (!initialOverBudget) break;
                // Only retry without sending a model call; stop when no trim left.
                if (candidate.length <= 1) break;
            }
            await settle(result && result.status === 'ready' ? result.matches : []);
        } catch {
            await settle([]);
        }
    }

    async function onTagDetected({ chatId, epoch, chat }) {
        rememberChatBaseline();
        const md = metadata();
        if (!md) return;
        if (pendingRecallSettlement) await retryPendingRecallSettlement();
        const expectedBase = snapshotExpectedBase(md);
        if (!expectedBase) return;
        const recall = readRecall(md);
        if (!canDispatch(recall)) return;
        const requestId = randomRequestId();
        const searching = createDispatch(requestId, epoch);
        if (!searching) return;
        const budget = readRequestTokenBudget(md);
        if (!Number.isInteger(budget) || budget < 1) {
            // No request budget: do not dispatch, close as empty + consumed.
            let wrote = false;
            const outcome = await writeMemory((draft) => {
                const written = writeRecall(draft, {
                    status: 'empty', requestId, epoch, matches: [], consumed: true,
                });
                if (!written.ok) return { ok: false, reason: written.reason };
                wrote = true;
                return { ok: true };
            }, { expectedBase });
            if (outcome.ok === true && outcome.applied === true && wrote) onChange();
            return;
        }
        let wroteSearching = false;
        const outcome = await writeMemory((draft) => {
            const written = writeRecall(draft, searching);
            if (!written.ok) return { ok: false, reason: written.reason };
            wroteSearching = true;
            return { ok: true };
        }, { expectedBase });
        if (!(outcome.ok === true && outcome.applied === true && wroteSearching)) return;
        onChange();
        pendingSearches += 1;
        void runSearch({ chat, chatId, epoch, requestId }).finally(() => {
            pendingSearches -= 1;
        });
    }

    async function onChatReset() {
        rememberChatBaseline();
        lifecycleGeneration += 1;
        recallReserveTokens = 0;
        recallReserveSnapshot = null;
        recallReserveIdentity = null;
        const md = metadata();
        if (!md) return;
        const epochOutcome = await writeMemory((draft) => {
            const bumped = bumpMemoryEpoch(draft);
            if (!bumped.ok) return { ok: false, reason: bumped.reason };
            const recall = readRecall(draft);
            if (recall && recall.consumed !== true) {
                const written = writeRecall(draft, invalidateRecall(recall));
                if (!written.ok) return { ok: false, reason: written.reason };
            }
            return { ok: true };
        });
        if (typeof deps.onChatReset === 'function') {
            try { await deps.onChatReset(); } catch { /* observer resets are best effort */ }
        }
        if (epochOutcome && epochOutcome.ok === true && epochOutcome.applied === true) {
            await reconcileReload();
        }
        onChange();
    }

    function currentGroupId() {
        try {
            const value = typeof deps.st.getGroupId === 'function' ? deps.st.getGroupId() : null;
            if (typeof value === 'string') return value;
            if (typeof value === 'number' && Number.isFinite(value)) return String(value);
            return null;
        } catch {
            return null;
        }
    }

    function rememberChatBaseline() {
        let chat;
        try {
            chat = deps.st.getChat();
        } catch {
            return;
        }
        if (!Array.isArray(chat)) return;
        const chatId = currentChatId();
        if (typeof chatId !== 'string' || chatId.length === 0) return;
        // Only remember the ordered floor references; identities are computed
        // when a deletion arrives so unrelated reads never touch message bodies.
        lastChatBaseline = { chatId, messages: chat.slice() };
    }

    function captureDeletionContext() {
        const md = metadata();
        if (!md) return null;
        const expectedBase = snapshotExpectedBase(md);
        if (!expectedBase) return null;
        const chatId = currentChatId();
        if (typeof chatId !== 'string' || chatId.length === 0) return null;
        let chat;
        try {
            chat = deps.st.getChat();
        } catch {
            return null;
        }
        if (!Array.isArray(chat)) return null;
        const oldIdentities = lastChatBaseline && lastChatBaseline.chatId === chatId
            ? buildChatFingerprint(lastChatBaseline.messages)
            : null;
        const deletionInterval = findDeletionInterval(oldIdentities, buildChatFingerprint(chat));
        return {
            chatId,
            groupId: currentGroupId(),
            chat,
            metadata: md,
            epoch: readMemoryEpoch(md),
            generation: lifecycleGeneration,
            expectedBase,
            deletionInterval,
        };
    }

    function isDeletionChatCurrent(context) {
        if (!context) return false;
        if (lifecycleGeneration !== context.generation) return false;
        if (currentChatId() !== context.chatId) return false;
        if (currentGroupId() !== context.groupId) return false;
        let chat;
        try {
            chat = deps.st.getChat();
        } catch {
            return false;
        }
        return chat === context.chat;
    }

    function isDeletionContextCurrent(context) {
        if (!isDeletionChatCurrent(context)) return false;
        let md;
        try {
            md = metadata();
        } catch {
            return false;
        }
        return md && md === context.metadata && readMemoryEpoch(md) === context.epoch;
    }

    function isDeletionBaseCurrent(context) {
        if (!isDeletionContextCurrent(context)) return false;
        let md;
        try {
            md = metadata();
        } catch {
            return false;
        }
        return expectedBaseMatches(md, context.expectedBase);
    }

    // Best-effort delete reconciliation (`memory-retrieval.md` §3.5): rebind
    // shifted sources, mark ambiguous stale, and for a missing source rollback
    // the earliest invalid batch and everything after it in story order.
    async function reconcileDeletedMessages(context) {
        const staleContext = () => ({ ok: false, reason: 'context_changed' });
        if (!isDeletionContextCurrent(context)) return staleContext();
        const md = context.metadata;
        const chat = context.chat;
        // Captured when the deletion entered, before awaiting views/hides:
        // every write below carries it so a newer committed Entry is preserved.
        const expectedBase = context.expectedBase;
        const read = readValidEntries(md);
        if (!read.ok) return { ok: true, applied: false };
        const views = await buildMessageViews(chat);
        if (!isDeletionContextCurrent(context)) return staleContext();
        if (!views) return { ok: false, reason: 'views_unavailable' };
        const entries = read.entries.map((entry) => structuredClone(entry));
        const updates = [];
        let rollbackStart = null;
        for (const entry of entries) {
            const classified = classifyEntrySources(entry, views);
            if (!classified.ok) continue;
            if (classified.kind === 'missing') {
                const minSource = Math.min(...entry.sources.map((source) => source.messageid));
                if (rollbackStart === null || minSource < rollbackStart) rollbackStart = minSource;
            } else if (classified.kind === 'ambiguous') {
                const marked = markEntryStale(entry);
                if (marked.ok) updates.push(marked.entry);
            } else if (classified.kind === 'relocated') {
                const next = {
                    ...entry,
                    sources: entry.sources.map((source, index) => ({
                        ...source,
                        messageid: classified.mapping[index],
                    })),
                };
                updates.push(next);
            } else {
                updates.push(entry);
            }
        }
        const nextEntries = [];
        const dropped = [];
        for (const entry of entries) {
            const maxSource = Math.max(...entry.sources.map((source) => source.messageid));
            if (rollbackStart !== null && maxSource >= rollbackStart) {
                dropped.push(entry);
                continue;
            }
            nextEntries.push(updates.find((item) => item.id === entry.id) || entry);
        }
        if (!isDeletionContextCurrent(context)) return staleContext();

        const entriesChanged = !dropsEqual(read.entries, nextEntries);
        const excludedRead = readExcluded(md);
        const failuresRead = readFailures(md);
        const lastRead = readLastCompression(md);
        const priorExcluded = excludedRead.ok
            ? excludedRead.excluded.map((item) => (isPlainObject(item) ? structuredClone(item) : item))
            : null;
        let excluded = excludedRead.ok
            ? excludedRead.excluded.map((item) => (isPlainObject(item) ? structuredClone(item) : item))
            : null;
        let failures = failuresRead.ok
            ? failuresRead.failures.map((item) => (isPlainObject(item) ? structuredClone(item) : item))
            : null;
        const hadLastCompression = lastRead.ok && lastRead.lastCompression !== null;
        let lastCompression = hadLastCompression ? structuredClone(lastRead.lastCompression) : null;
        let excludedChanged = false;
        let failuresChanged = false;
        let lastChanged = false;
        const unavailableRecords = { excluded: [], failures: [], lastCompression: false };

        const droppedPairs = new Set();
        for (const entry of dropped) {
            for (const source of entry.sources) {
                droppedPairs.add(sourcePairKey(source.messageid, source.hash));
            }
        }
        const droppedIds = new Set(dropped.map((entry) => entry.id));

        if (rollbackStart !== null) {
            // Only dropped Entry sources and the rolled-back range are cleared;
            // a tombstone outside the range is never removed by a global hash
            // match with a deleted floor.
            if (excluded !== null) {
                const filtered = excluded.filter((tomb) => {
                    if (!isPlainObject(tomb)) return false;
                    if (droppedPairs.has(sourcePairKey(tomb.messageid, tomb.hash))) return false;
                    if (isNonNegativeInteger(tomb.messageid) && tomb.messageid >= rollbackStart) return false;
                    return true;
                });
                if (!dropsEqual(excluded, filtered)) excludedChanged = true;
                excluded = filtered;
            }
            if (failures !== null) {
                const filtered = failures.filter((failure) => {
                    if (!isPlainObject(failure) || !Array.isArray(failure.hashes)) return false;
                    const messageids = Array.isArray(failure.messageids) ? failure.messageids : [];
                    if (messageids.length !== failure.hashes.length) return false;
                    for (let index = 0; index < messageids.length; index += 1) {
                        const messageid = messageids[index];
                        if (isNonNegativeInteger(messageid) && messageid >= rollbackStart) return false;
                        if (droppedPairs.has(sourcePairKey(messageid, failure.hashes[index]))) {
                            return false;
                        }
                    }
                    return true;
                });
                if (!dropsEqual(failures, filtered)) failuresChanged = true;
                failures = filtered;
            }
            if (lastCompression !== null && droppedIds.size > 0
                && lastCompression.toMessageid >= rollbackStart) {
                lastCompression = null;
                lastChanged = true;
            }
        }

        // Deletion-specific rebind from the actual removed interval: compute
        // each old coordinate's expected new position (no ±5 cap), then verify
        // the record hash at that exact current slot. Any mismatch keeps the
        // original record and reports it unavailable; never search by hash.
        const deletionInterval = context.deletionInterval;
        if (excluded !== null) {
            const rebound = rebindExcludedRecords(excluded, views, deletionInterval);
            if (rebound.changed) {
                excluded = rebound.excluded;
                excludedChanged = true;
            }
            unavailableRecords.excluded = rebound.unavailable;
        }
        if (failures !== null) {
            const rebound = rebindFailureRecords(failures, views, deletionInterval);
            if (rebound.changed) {
                failures = rebound.failures;
                failuresChanged = true;
            }
            unavailableRecords.failures = rebound.unavailable;
        }
        if (hadLastCompression && lastCompression !== null) {
            const rebound = rebindLastCompressionRecord(
                lastCompression,
                entries,
                nextEntries,
                views,
                deletionInterval,
            );
            if (rebound.changed) {
                lastCompression = rebound.lastCompression;
                lastChanged = true;
            }
            unavailableRecords.lastCompression = rebound.unavailable;
        }
        if (!isDeletionContextCurrent(context)) return staleContext();

        if (rollbackStart === null) {
            // Only status flips, rebinds or record shifts stay in place: never
            // bump the epoch.
            if (!entriesChanged && !excludedChanged && !failuresChanged && !lastChanged) {
                return attachUnavailableRecords({ ok: true, applied: false }, unavailableRecords);
            }
            const outcome = await writeMemory((draft) => {
                if (!isDeletionContextCurrent(context)) {
                    return { ok: false, reason: 'context_changed' };
                }
                if (entriesChanged) {
                    const written = writeEntries(draft, nextEntries);
                    if (!written.ok) return { ok: false, reason: written.reason };
                }
                if (excludedChanged) {
                    const written = writeExcluded(draft, excluded);
                    if (!written.ok) return { ok: false, reason: written.reason };
                }
                if (failuresChanged) {
                    const written = writeFailures(draft, failures);
                    if (!written.ok) return { ok: false, reason: written.reason };
                }
                if (lastChanged) {
                    const written = writeLastCompression(draft, lastCompression);
                    if (!written.ok) return { ok: false, reason: written.reason };
                }
                return { ok: true };
            }, { expectedBase });
            if (outcome.ok === true && outcome.applied === true) onChange();
            return attachUnavailableRecords(outcome, unavailableRecords);
        }
        // Unhide surviving hidden sources of dropped entries by identity.
        // A concurrent metadata commit already invalidates this rollback base:
        // skip floor side effects and let the writer return its local conflict.
        let baseMoved = !isDeletionBaseCurrent(context);
        if (!baseMoved) {
            for (const entry of dropped) {
                for (const source of entry.sources) {
                    if (source.hiddenByMemory !== true) continue;
                    const matches = views.filter((view) => (
                        view.hash === source.hash && view.role === source.role
                    ));
                    if (matches.length !== 1) continue;
                    const messageid = matches[0].messageid;
                    const tombstoned = Array.isArray(priorExcluded) && priorExcluded.some((tomb) => (
                        isPlainObject(tomb)
                        && (tomb.messageid === source.messageid
                            || tomb.messageid === messageid
                            || mapDeletionMessageId(tomb.messageid, context.deletionInterval) === messageid)
                        && tomb.hash === source.hash
                        && tomb.batchId === entry.batchId
                    ));
                    if (tombstoned) continue;
                    if (!isDeletionContextCurrent(context)) return staleContext();
                    if (!isDeletionBaseCurrent(context)) {
                        baseMoved = true;
                        break;
                    }
                    try {
                        await hideRange(messageid, messageid, true);
                    } catch {
                        // Keep hidden; user can unhide manually.
                        continue;
                    }
                    if (!isDeletionContextCurrent(context)) return staleContext();
                    if (chat[messageid]) chat[messageid].is_system = false;
                }
                if (baseMoved) break;
            }
        }
        if (!isDeletionContextCurrent(context)) return staleContext();
        const outcome = await writeMemory((draft) => {
            if (!isDeletionContextCurrent(context)) {
                return { ok: false, reason: 'context_changed' };
            }
            const entriesWritten = writeEntries(draft, nextEntries);
            if (!entriesWritten.ok) return { ok: false, reason: entriesWritten.reason };
            const validIds = nextEntries
                .filter((entry) => entry.status === 'ok')
                .map((entry) => entry.id);
            const recall = readRecall(draft);
            if (recall) {
                const recallWritten = writeRecall(draft, reconcileRecallAfterRollback(recall, validIds));
                if (!recallWritten.ok) return { ok: false, reason: recallWritten.reason };
            }
            if (excluded !== null) {
                const excludedWritten = writeExcluded(draft, excluded);
                if (!excludedWritten.ok) return { ok: false, reason: excludedWritten.reason };
            }
            if (failures !== null) {
                const failuresWritten = writeFailures(draft, failures);
                if (!failuresWritten.ok) return { ok: false, reason: failuresWritten.reason };
            }
            if (lastChanged) {
                const lastWritten = writeLastCompression(draft, lastCompression);
                if (!lastWritten.ok) return { ok: false, reason: lastWritten.reason };
            }
            const bumped = bumpMemoryEpoch(draft);
            if (!bumped.ok) return { ok: false, reason: bumped.reason };
            return { ok: true };
        }, { expectedBase });
        if (outcome.ok === true && outcome.applied === true) onChange();
        return attachUnavailableRecords(outcome, unavailableRecords);
    }

    async function onMessagesDeleted() {
        lifecycleGeneration += 1;
        recallReserveTokens = 0;
        recallReserveSnapshot = null;
        recallReserveIdentity = null;
        const context = captureDeletionContext();
        if (!context) return;
        const key = `${context.groupId ?? ''}|${context.chatId}`;
        return enqueueForChat(deletionQueueOwner, key, async () => {
            const result = await reconcileDeletedMessages(context);
            if (isDeletionChatCurrent(context)) rememberChatBaseline();
            return result;
        });
    }

    function notifyCompressionResult(result, mode) {
        if (!result || typeof result !== 'object') return;
        if (typeof result.pauseReason !== 'string') return;
        if (!onCompressionResult) return;
        try {
            onCompressionResult(result, mode);
        } catch {
            // UI notification must not break the compression lifecycle.
        }
    }

    async function onStoryMessageFinal({ chat }) {
        rememberChatBaseline();
        const md = metadata();
        if (!md) return;
        if (compressionInFlight) return;
        const read = readSummaryConfig(md);
        if (!read.ok || read.config === null || read.config.enabled !== true) return;
        const model = currentModel();
        if (!model) return;
        const context = captureRuntimeContext(md);
        if (!context) return;
        compressionInFlight = true;
        try {
            const profile = readProfile(extensionSettings(), 'summary');
            const profileText = profile.ok ? profile.profile.text : '';
            const prepared = await prepareCompressionInputs(model);
            if (!isRuntimeContextCurrent(context)) return;
            if (!prepared.ok) return;
            const chatNow = context.chat;
            if (!Array.isArray(chatNow)) return;
            const scan = await scanBeforeCompression(md, chatNow, context);
            if (!isRuntimeContextCurrent(context)) return;
            if (!scan || scan.ok !== true) {
                return {
                    ok: false,
                    kind: scan && scan.kind ? scan.kind : 'visibility_scan_failed',
                    mode: 'auto',
                    ...(scan && scan.reason ? { reason: scan.reason } : {}),
                };
            }
            const run = runCompressionFlow({
                metadata: md,
                chat: chatNow,
                config: read.config,
                model,
                profileText,
                ...prepared.value,
                ...compressionContextFields(context),
                mode: 'auto',
                structuredCapability,
                now: now(),
                countMessageTokens: deps.hooks.estimator.countMessageTokens,
                countRequestTokens: deps.hooks.countRequestTokens,
                estimateNextRequestTokens: deps.hooks.estimator.estimateNextRequestTokens,
                requestChat: deps.hooks.requestChat,
                hideRange,
                persist: (operation) => writeMetadata(operation),
            });
            const result = await run.catch(() => undefined);
            notifyCompressionResult(result, 'auto');
            onChange();
            return result;
        } finally {
            compressionInFlight = false;
        }
    }

    // Exposed for manual backfill/retry buttons in the panel.
    async function runBackfill() {
        if (compressionInFlight) return { ok: false, kind: 'busy' };
        const md = metadata();
        if (!md) return { ok: false, kind: 'metadata_unavailable' };
        const read = readSummaryConfig(md);
        if (!read.ok || read.config === null) return { ok: false, kind: 'config_unavailable' };
        const model = currentModel();
        if (!model) return { ok: false, kind: 'model_unavailable' };
        const context = captureRuntimeContext(md);
        if (!context) return { ok: false, kind: 'context_unavailable' };
        if (compressionInFlight) return { ok: false, kind: 'busy' };
        compressionInFlight = true;
        try {
            const profile = readProfile(extensionSettings(), 'summary');
            const chatNow = context.chat;
            if (!Array.isArray(chatNow)) return { ok: false, kind: 'chat_unavailable' };
            const scan = await scanBeforeCompression(md, chatNow, context);
            if (!isRuntimeContextCurrent(context)) return { ok: false, kind: 'context_changed' };
            if (!scan || scan.ok !== true) {
                return {
                    ok: false,
                    kind: scan && scan.kind ? scan.kind : 'visibility_scan_failed',
                    mode: 'backfill',
                    ...(scan && scan.reason ? { reason: scan.reason } : {}),
                };
            }
            const result = await runCompressionFlow({
                metadata: md,
                chat: chatNow,
                config: { ...read.config, enabled: true },
                model,
                profileText: profile.ok ? profile.profile.text : '',
                ...compressionContextFields(context),
                mode: 'backfill',
                structuredCapability,
                now: now(),
                countMessageTokens: deps.hooks.estimator.countMessageTokens,
                countRequestTokens: deps.hooks.countRequestTokens,
                estimateNextRequestTokens: deps.hooks.estimator.estimateNextRequestTokens,
                requestChat: deps.hooks.requestChat,
                hideRange,
                persist: (operation) => writeMetadata(operation),
            });
            notifyCompressionResult(result, 'backfill');
            onChange();
            return result;
        } finally {
            compressionInFlight = false;
        }
    }

    async function hideEntrySet(chat, entries, isCurrent, options = {}) {
        const state = () => (typeof isCurrent === 'function' ? isCurrent() === true : true);
        const onlyVisible = options.onlyVisible === true;
        const sourceFilter = typeof options.sourceFilter === 'function' ? options.sourceFilter : null;
        let attempted = false;
        for (const entry of entries) {
            if (!state()) return { aborted: true, attempted, entries: [], hiddenFailed: 0 };
            const messageids = entry.sources
                .filter((source) => {
                    const message = Array.isArray(chat) ? chat[source.messageid] : null;
                    if (sourceFilter) return sourceFilter(source, message, entry) === true;
                    if (!onlyVisible) return true;
                    return !(isPlainObject(message) && message.is_system === true);
                })
                .map((source) => source.messageid);
            if (messageids.length === 0) continue;
            const ranges = planHideRanges(messageids);
            if (!ranges.ok) continue;
            for (const range of ranges.ranges) {
                if (!state()) return { aborted: true, attempted, entries: [], hiddenFailed: 0 };
                attempted = true;
                try {
                    await hideRange(range.start, range.end, false);
                } catch {
                    // Readback below records the sources that stayed visible.
                }
                if (!state()) return { aborted: true, attempted, entries: [], hiddenFailed: 0 };
            }
        }
        if (!state()) return { aborted: true, attempted, entries: [], hiddenFailed: 0 };
        const readback = new Map();
        for (const entry of entries) {
            for (const source of entry.sources) {
                const message = Array.isArray(chat) ? chat[source.messageid] : null;
                readback.set(source.messageid, Boolean(message && message.is_system === true));
            }
        }
        let hiddenFailed = 0;
        const resultEntries = [];
        for (const entry of entries) {
            const applied = applyHideReadback(entry, readback);
            if (!applied.ok) {
                resultEntries.push(entry);
                hiddenFailed += 1;
                continue;
            }
            resultEntries.push(applied.entry);
            if (!applied.allHidden) hiddenFailed += 1;
        }
        return { aborted: false, attempted, entries: resultEntries, hiddenFailed };
    }

    function markStructuredFallback(summary) {
        if (!summary || summary.fallbackUsed !== true) return;
        structuredCapability.unsupported = true;
        if (isPlainObject(deps.structuredCapability)) {
            try { deps.structuredCapability.unsupported = true; } catch { /* optional */ }
        }
    }

    // Exposed for the summary panel's read-only source viewer.
    async function getEntrySources(entryId) {
        if (typeof entryId !== 'string' || entryId.length === 0) {
            return { ok: false, reason: 'entry_id_invalid', sources: [] };
        }
        const md = metadata();
        if (!isPlainObject(md)) return { ok: false, reason: 'metadata_invalid', sources: [] };
        let chat;
        try { chat = deps.st.getChat(); } catch { chat = null; }
        if (!Array.isArray(chat)) return { ok: false, reason: 'chat_invalid', sources: [] };
        const entriesRead = readValidEntries(md);
        if (!entriesRead.ok) return { ok: false, reason: entriesRead.reason, sources: [] };
        const entry = entriesRead.entries.find((item) => item.id === entryId);
        if (!entry) return { ok: false, reason: 'entry_not_found', sources: [] };
        const view = entrySourceView(entry, chat);
        return view.ok ? { ...view, entryId } : view;
    }

    // Panel edit of `s` / `entities`; schema validation happens before any
    // write and the writer's expectedBase/rev guards protect concurrent edits.
    async function patchEntry(input) {
        if (!isPlainObject(input) || typeof input.id !== 'string' || input.id.length === 0) {
            return {
                ok: false,
                applied: false,
                reason: 'entry_id_invalid',
                errors: [{ field: 'id', reason: 'entry_id_invalid' }],
            };
        }
        const md = metadata();
        if (!isPlainObject(md)) {
            return { ok: false, applied: false, reason: 'metadata_invalid', errors: [] };
        }
        const entriesRead = readEntries(md);
        if (!entriesRead.ok) {
            return { ok: false, applied: false, reason: entriesRead.reason, errors: [] };
        }
        const current = entriesRead.entries.find((entry) => (
            isPlainObject(entry) && entry.id === input.id
        ));
        if (!current) {
            return { ok: false, applied: false, reason: 'entry_not_found', errors: [] };
        }
        const expectedRev = input.expectedRev !== undefined ? input.expectedRev : current.rev;
        const draft = {
            s: input.s,
            entities: input.entities !== undefined ? input.entities : input.entitiesText,
        };
        const checked = validateEntryEditDraft({ entry: current, draft, expectedRev });
        if (!checked.ok) {
            return {
                ok: false,
                applied: false,
                reason: checked.errors[0]?.reason || 'entry_invalid',
                errors: checked.errors,
            };
        }
        const expectedBase = snapshotExpectedBase(md);
        if (!expectedBase) {
            return { ok: false, applied: false, reason: 'metadata_invalid', errors: [] };
        }
        let nextEntry = checked.entry;
        const outcome = await writeMemory((draftMeta) => {
            const allRead = readEntries(draftMeta);
            if (!allRead.ok) return { ok: false, reason: allRead.reason };
            const index = allRead.entries.findIndex((entry) => (
                isPlainObject(entry) && entry.id === input.id
            ));
            if (index < 0) return { ok: false, reason: 'entry_not_found' };
            const rechecked = validateEntryEditDraft({
                entry: allRead.entries[index],
                draft,
                expectedRev,
            });
            if (!rechecked.ok) {
                return {
                    ok: false,
                    reason: rechecked.errors[0]?.reason || 'entry_invalid',
                    value: { errors: rechecked.errors },
                };
            }
            const next = allRead.entries.slice();
            next[index] = rechecked.entry;
            const written = writeEntries(draftMeta, next);
            if (!written.ok) return { ok: false, reason: written.reason };
            nextEntry = rechecked.entry;
            return { ok: true };
        }, { expectedBase });
        if (outcome.ok === true && outcome.applied === true) {
            onChange();
            return { ok: true, applied: true, entry: nextEntry };
        }
        const applyResult = outcome && outcome.value && typeof outcome.value === 'object'
            ? outcome.value
            : null;
        const errors = applyResult && applyResult.value && Array.isArray(applyResult.value.errors)
            ? applyResult.value.errors
            : [];
        return {
            ok: false,
            applied: false,
            reason: outcome && outcome.reason ? outcome.reason : 'metadata_write_failed',
            errors,
            conflict: Boolean(outcome && outcome.conflict),
        };
    }

    // Refresh/load recovery: a persisted `searching` recall can no longer be
    // fulfilled after the page reloads. Reuse onChatReset's invalidateRecall
    // outcome (empty + consumed:true), persisted through the metadata writer.
    async function invalidateSearchingRecall() {
        const md = metadata();
        if (!isPlainObject(md)) return { ok: false, reason: 'metadata_invalid' };
        const recall = readRecall(md);
        if (!recall || recall.status !== 'searching' || recall.consumed === true) {
            return { ok: true, changed: false };
        }
        const expectedBase = snapshotExpectedBase(md);
        if (!expectedBase) return { ok: false, reason: 'metadata_invalid' };
        let chat;
        try { chat = deps.st.getChat(); } catch { chat = null; }
        const context = Array.isArray(chat) ? captureMatchedContext(md, chat) : null;
        if (!context) return { ok: false, reason: 'context_unavailable' };
        let changed = false;
        const outcome = await writeMemory((draft) => {
            if (!isRuntimeContextCurrent(context)) return { ok: false, reason: 'context_changed' };
            const current = readRecall(draft);
            if (!current || current.status !== 'searching' || current.consumed === true) {
                return { ok: true };
            }
            const written = writeRecall(draft, invalidateRecall(current));
            if (!written.ok) return { ok: false, reason: written.reason };
            changed = true;
            return { ok: true };
        }, { expectedBase });
        if (!(outcome.ok === true && outcome.applied === true)) {
            return {
                ok: false,
                changed: false,
                reason: outcome && outcome.reason ? outcome.reason : 'metadata_write_failed',
                conflict: Boolean(outcome && outcome.conflict),
                reloaded: Boolean(outcome && outcome.reloaded),
            };
        }
        if (changed) onChange();
        return { ok: true, changed };
    }

    // Chat-load / panel-open reload pass: reload.mjs ±5 classification for
    // entries and hash-only records, plus the §2.1 visibility rules on both
    // positioned entries and ±5-moved entries whose proposed mapping verifies.
    // Live deletion keeps the negative-displacement logic in
    // reconcileDeletedMessages.
    async function reconcileReload() {
        const md = metadata();
        if (!isPlainObject(md)) return { ok: false, reason: 'metadata_invalid' };
        let chat;
        try { chat = deps.st.getChat(); } catch { chat = null; }
        if (!Array.isArray(chat)) return { ok: false, reason: 'chat_invalid' };
        const context = captureMatchedContext(md, chat);
        if (!context) return { ok: false, reason: 'context_unavailable' };
        const expectedBase = snapshotExpectedBase(md);
        if (!expectedBase) return { ok: false, reason: 'metadata_invalid' };
        const entriesRead = readEntries(md);
        if (!entriesRead.ok) return { ok: false, reason: entriesRead.reason };
        const excludedRead = readExcluded(md);
        if (!excludedRead.ok) return { ok: false, reason: excludedRead.reason };
        const failuresRead = readFailures(md);
        if (!failuresRead.ok) return { ok: false, reason: failuresRead.reason };
        const lastRead = readLastCompression(md);
        if (!lastRead.ok) return { ok: false, reason: lastRead.reason };
        const viewsBuilt = await buildMessageViewsChecked(chat);
        if (!isRuntimeContextCurrent(context)) return { ok: false, reason: 'context_changed' };
        if (!viewsBuilt.ok) return { ok: false, reason: viewsBuilt.reason };
        const views = viewsBuilt.views;
        const viewById = new Map(views.map((view) => [view.messageid, view]));
        const reloadPlan = planReloadEntries({ entries: entriesRead.entries, messages: views });
        if (!reloadPlan.ok) return { ok: false, reason: reloadPlan.reason };
        const coordPlan = planReloadCoordinates({
            excluded: excludedRead.excluded,
            failures: failuresRead.failures,
            lastCompression: lastRead.lastCompression,
            messages: views,
        });
        if (!coordPlan.ok) return { ok: false, reason: coordPlan.reason };

        const entries = reloadPlan.entries.map((entry) => structuredClone(entry));
        let excluded = coordPlan.excluded.map((item) => (isPlainObject(item) ? structuredClone(item) : item));
        const failures = coordPlan.failures;
        const lastCompression = coordPlan.lastCompression;
        let entriesChanged = reloadPlan.changed;
        let excludedChanged = coordPlan.excludedChanged;
        const staleEntryIds = [...reloadPlan.staleEntryIds];
        const orphanEntryIds = [...reloadPlan.orphanEntryIds];
        const positionedIds = new Set(reloadPlan.positionedEntryIds);
        const proposalById = new Map(
            reloadPlan.proposals.map((proposal) => [proposal.entryId, proposal.mapping]),
        );
        const markedHiddenIds = [];
        const unhidePlans = [];
        let excludedAdded = 0;
        const nowValue = now();
        for (let index = 0; index < entries.length; index += 1) {
            const entry = entries[index];
            const originalEntry = entriesRead.entries[index];
            const proposalMapping = proposalById.get(entry.id);
            if (proposalMapping) {
                if (!isPlainObject(originalEntry) || originalEntry.status !== 'ok') continue;
                if (!Array.isArray(proposalMapping)
                    || proposalMapping.length !== originalEntry.sources.length
                    || new Set(proposalMapping).size !== proposalMapping.length) {
                    continue;
                }
                const mappedMessages = proposalMapping.map((messageid) => viewById.get(messageid));
                const mappingValid = mappedMessages.every((message, sourceIndex) => (
                    isPlainObject(message)
                    && message.messageid === proposalMapping[sourceIndex]
                    && message.hash === originalEntry.sources[sourceIndex].hash
                    && message.role === originalEntry.sources[sourceIndex].role
                    && (message.role === 'user' || message.role === 'assistant')
                ));
                if (!mappingValid) continue;
                const anyUserUnhidden = originalEntry.sources.some((source, sourceIndex) => (
                    source.hiddenByMemory === true
                    && mappedMessages[sourceIndex].is_system === false
                ));
                if (!anyUserUnhidden) continue;
                const marked = markEntryStale(originalEntry);
                if (!marked.ok) return { ok: false, reason: marked.reason };
                const checked = validateEntry(marked.entry);
                if (!checked.ok) return { ok: false, reason: checked.reason };
                entries[index] = marked.entry;
                entriesChanged = true;
                if (!staleEntryIds.includes(originalEntry.id)) staleEntryIds.push(originalEntry.id);
                for (let sourceIndex = 0; sourceIndex < originalEntry.sources.length; sourceIndex += 1) {
                    const source = originalEntry.sources[sourceIndex];
                    const excludedMessageId = proposalMapping[sourceIndex];
                    const duplicate = excluded.some((item) => isPlainObject(item)
                        && item.messageid === excludedMessageId
                        && item.hash === source.hash
                        && item.batchId === originalEntry.batchId);
                    if (duplicate) continue;
                    excluded.push({
                        messageid: excludedMessageId,
                        hash: source.hash,
                        batchId: originalEntry.batchId,
                        at: nowValue,
                    });
                    excludedAdded += 1;
                    excludedChanged = true;
                }
                const unhideIds = [];
                for (let sourceIndex = 0; sourceIndex < originalEntry.sources.length; sourceIndex += 1) {
                    const source = originalEntry.sources[sourceIndex];
                    if (source.hiddenByMemory === true && mappedMessages[sourceIndex].is_system === true) {
                        unhideIds.push(proposalMapping[sourceIndex]);
                    }
                }
                if (unhideIds.length > 0) {
                    unhidePlans.push({ entryId: originalEntry.id, messageids: unhideIds });
                }
                continue;
            }
            if (entry.status !== 'ok' || !positionedIds.has(entry.id)) continue;
            const currentMessages = entry.sources.map((source) => viewById.get(source.messageid));
            if (currentMessages.some((message, sourceIndex) => (
                !message
                || message.hash !== entry.sources[sourceIndex].hash
                || message.role !== entry.sources[sourceIndex].role
            ))) continue;
            const anyUserUnhidden = entry.sources.some((source, sourceIndex) => (
                source.hiddenByMemory === true && currentMessages[sourceIndex].is_system === false
            ));
            if (anyUserUnhidden) {
                const marked = markEntryStale(entry);
                if (!marked.ok) return { ok: false, reason: marked.reason };
                entries[index] = marked.entry;
                entriesChanged = true;
                staleEntryIds.push(entry.id);
                for (const source of entry.sources) {
                    const duplicate = excluded.some((item) => isPlainObject(item)
                        && item.messageid === source.messageid
                        && item.hash === source.hash
                        && item.batchId === entry.batchId);
                    if (duplicate) continue;
                    excluded.push({
                        messageid: source.messageid,
                        hash: source.hash,
                        batchId: entry.batchId,
                        at: nowValue,
                    });
                    excludedAdded += 1;
                    excludedChanged = true;
                }
                const unhideIds = [];
                for (let sourceIndex = 0; sourceIndex < entry.sources.length; sourceIndex += 1) {
                    const source = entry.sources[sourceIndex];
                    if (source.hiddenByMemory === true && currentMessages[sourceIndex].is_system === true) {
                        unhideIds.push(currentMessages[sourceIndex].messageid);
                    }
                }
                if (unhideIds.length > 0) unhidePlans.push({ entryId: entry.id, messageids: unhideIds });
                continue;
            }
            let repaired = false;
            const nextSources = entry.sources.map((source, sourceIndex) => {
                const message = currentMessages[sourceIndex];
                if (source.hiddenByMemory !== true && message.is_system === true) {
                    repaired = true;
                    markedHiddenIds.push(source.messageid);
                    return { ...source, hiddenByMemory: true };
                }
                return source;
            });
            if (repaired) {
                entries[index] = { ...entry, sources: nextSources };
                entriesChanged = true;
            }
        }

        const changed = entriesChanged || excludedChanged
            || coordPlan.failuresChanged || coordPlan.lastCompressionChanged;
        if (!changed) {
            return {
                ok: true,
                changed: false,
                staleEntryIds: [...new Set(staleEntryIds)],
                orphanEntryIds: [...new Set(orphanEntryIds)],
                markedHiddenIds: [],
                excludedAdded: 0,
                unhiddenIds: [],
                unhideFailedIds: [],
                relocatedExcluded: coordPlan.relocated.excluded,
                relocatedFailures: coordPlan.relocated.failures,
                relocatedLastCompression: coordPlan.relocated.lastCompression,
                proposals: reloadPlan.proposals,
            };
        }
        const outcome = await writeMemory((draft) => {
            if (!isRuntimeContextCurrent(context)) return { ok: false, reason: 'context_changed' };
            if (entriesChanged) {
                const written = writeEntries(draft, entries);
                if (!written.ok) return { ok: false, reason: written.reason };
            }
            if (excludedChanged) {
                const written = writeExcluded(draft, excluded);
                if (!written.ok) return { ok: false, reason: written.reason };
            }
            if (coordPlan.failuresChanged) {
                const written = writeFailures(draft, failures);
                if (!written.ok) return { ok: false, reason: written.reason };
            }
            if (coordPlan.lastCompressionChanged) {
                const written = writeLastCompression(draft, lastCompression);
                if (!written.ok) return { ok: false, reason: written.reason };
            }
            return { ok: true };
        }, { expectedBase });
        if (!(outcome.ok === true && outcome.applied === true)) {
            return {
                ok: false,
                reason: outcome && outcome.reason ? outcome.reason : 'metadata_write_failed',
                conflict: Boolean(outcome && outcome.conflict),
                reloaded: Boolean(outcome && outcome.reloaded),
            };
        }
        const unhiddenIds = [];
        const unhideFailedIds = [];
        let aborted = false;
        for (const plan of unhidePlans) {
            const ranges = planHideRanges(plan.messageids);
            if (!ranges.ok) continue;
            for (const range of ranges.ranges) {
                if (!isRuntimeContextCurrent(context)) { aborted = true; break; }
                try {
                    await hideRange(range.start, range.end, true);
                    if (!isRuntimeContextCurrent(context)) { aborted = true; break; }
                    for (let id = range.start; id <= range.end; id += 1) {
                        if (!unhiddenIds.includes(id)) unhiddenIds.push(id);
                    }
                } catch {
                    for (let id = range.start; id <= range.end; id += 1) {
                        if (!unhideFailedIds.includes(id)) unhideFailedIds.push(id);
                    }
                }
            }
            if (aborted) break;
        }
        if (aborted) {
            return {
                ok: false,
                reason: 'context_changed',
                staleEntryIds: [...new Set(staleEntryIds)],
                orphanEntryIds: [...new Set(orphanEntryIds)],
                unhiddenIds,
                unhideFailedIds,
            };
        }
        if (unhiddenIds.length > 0 && typeof deps.saveChat === 'function') {
            await safeSave(deps.saveChat);
        }
        onChange();
        return {
            ok: true,
            changed: true,
            staleEntryIds: [...new Set(staleEntryIds)],
            orphanEntryIds: [...new Set(orphanEntryIds)],
            markedHiddenIds,
            excludedAdded,
            unhiddenIds,
            unhideFailedIds,
            relocatedExcluded: coordPlan.relocated.excluded,
            relocatedFailures: coordPlan.relocated.failures,
            relocatedLastCompression: coordPlan.relocated.lastCompression,
            proposals: reloadPlan.proposals,
        };
    }

    // Panel "取消隐藏": unhide exact source ranges without touching floors of
    // other Entries or user-hidden floors, then write excluded tombstones and
    // mark the Entry stale while keeping its summary. The expectedBase guard
    // is checked before every await/hideRange; any later conflict or partial
    // unhide failure rolls already-unhidden ranges back (re-hide).
    async function unhideEntry(entryId) {
        if (typeof entryId !== 'string' || entryId.length === 0) {
            return { ok: false, kind: 'entry_id_invalid' };
        }
        const md = metadata();
        if (!isPlainObject(md)) return { ok: false, kind: 'metadata_invalid' };
        let chat;
        try { chat = deps.st.getChat(); } catch { chat = null; }
        if (!Array.isArray(chat)) return { ok: false, kind: 'chat_invalid' };
        const context = captureMatchedContext(md, chat);
        if (!context) return { ok: false, kind: 'context_unavailable' };
        const expectedBase = snapshotExpectedBase(md);
        if (!expectedBase) return { ok: false, kind: 'metadata_invalid' };
        const initialCheck = checkBaseCurrent(context, expectedBase);
        if (!initialCheck.ok) {
            return {
                ok: false,
                kind: initialCheck.kind,
                reason: initialCheck.reason,
                entryId,
                conflict: Boolean(initialCheck.conflict),
            };
        }
        const entriesRead = readValidEntries(md);
        if (!entriesRead.ok) return { ok: false, kind: 'metadata_invalid' };
        const entry = entriesRead.entries.find((item) => item.id === entryId);
        if (!entry) return { ok: false, kind: 'entry_not_found' };
        const sourceIds = new Set(entry.sources.map((source) => source.messageid));
        const sourceConflict = entriesRead.entries.some((other) => (
            other.id !== entry.id
            && other.status === 'ok'
            && other.sources.some((source) => sourceIds.has(source.messageid))
        ));
        if (sourceConflict) return { ok: false, kind: 'source_conflict', entryId };
        const viewsBuilt = await buildMessageViewsChecked(chat);
        if (!isRuntimeContextCurrent(context)) return { ok: false, kind: 'context_changed', entryId };
        const afterViewsCheck = checkBaseCurrent(context, expectedBase);
        if (!afterViewsCheck.ok) {
            return {
                ok: false,
                kind: afterViewsCheck.kind,
                reason: afterViewsCheck.reason,
                entryId,
                conflict: Boolean(afterViewsCheck.conflict),
            };
        }
        if (!viewsBuilt.ok) return { ok: false, kind: 'chat_invalid' };
        const viewById = new Map(viewsBuilt.views.map((view) => [view.messageid, view]));
        for (const source of entry.sources) {
            const view = viewById.get(source.messageid);
            if (!view || view.hash !== source.hash || view.role !== source.role) {
                return { ok: false, kind: 'coordinate_mismatch', entryId };
            }
        }
        const unhideIds = [];
        for (const source of entry.sources) {
            const message = chat[source.messageid];
            if (source.hiddenByMemory === true && isPlainObject(message) && message.is_system === true) {
                unhideIds.push(source.messageid);
            }
        }
        const rangesResult = planHideRanges(unhideIds);
        if (!rangesResult.ok) return { ok: false, kind: 'sources_invalid', entryId };

        // Metadata-first: commit stale + excluded tombstones before touching any
        // floor. A metadata conflict or write failure therefore leaves every
        // source floor untouched.
        let nextEntry = null;
        let excludedAdded = 0;
        let addedTombstones = [];
        const outcome = await writeMemory((draft) => {
            if (!isRuntimeContextCurrent(context)) return { ok: false, reason: 'context_changed' };
            const allRead = readEntries(draft);
            if (!allRead.ok) return { ok: false, reason: allRead.reason };
            const current = uniqueEntryById(allRead.entries, entryId);
            if (!current || !entryTargetMatches(current, entry)) {
                return { ok: false, reason: 'metadata_conflict' };
            }
            const marked = markEntryStalePreserveHidden(current);
            if (!marked.ok) return { ok: false, reason: marked.reason };
            const checked = validateEntry(marked.entry);
            if (!checked.ok) return { ok: false, reason: checked.reason };
            const nextEntries = allRead.entries.slice();
            const index = allRead.entries.indexOf(current);
            nextEntries[index] = marked.entry;
            const written = writeEntries(draft, nextEntries);
            if (!written.ok) return { ok: false, reason: written.reason };
            const excludedRead = readExcluded(draft);
            if (!excludedRead.ok) return { ok: false, reason: excludedRead.reason };
            const excluded = excludedRead.excluded.map((item) => (
                isPlainObject(item) ? structuredClone(item) : item
            ));
            const at = now();
            const added = [];
            for (const source of current.sources) {
                const duplicate = excluded.some((item) => isPlainObject(item)
                    && item.messageid === source.messageid
                    && item.hash === source.hash
                    && item.batchId === entry.batchId);
                if (duplicate) continue;
                const tombstone = {
                    messageid: source.messageid,
                    hash: source.hash,
                    batchId: entry.batchId,
                    at,
                };
                excluded.push(tombstone);
                added.push(tombstone);
            }
            const excludedWritten = writeExcluded(draft, excluded);
            if (!excludedWritten.ok) return { ok: false, reason: excludedWritten.reason };
            nextEntry = marked.entry;
            excludedAdded = added.length;
            addedTombstones = added.map((item) => structuredClone(item));
            return { ok: true, value: { excludedAdded: added.length } };
        }, { expectedBase });
        if (!(outcome.ok === true && outcome.applied === true)) {
            const reason = outcome && outcome.reason ? outcome.reason : 'metadata_write_failed';
            const kind = reason === 'metadata_conflict'
                ? 'metadata_conflict'
                : (reason === 'context_changed' ? 'context_changed' : 'metadata_write_failed');
            return {
                ok: false,
                kind,
                reason,
                entryId,
                conflict: Boolean(outcome && outcome.conflict) || reason === 'metadata_conflict',
                reloaded: Boolean(outcome && outcome.reloaded),
            };
        }
        const committedExcluded = outcome.value && outcome.value.value
            && Number.isInteger(outcome.value.value.excludedAdded)
            ? outcome.value.value.excludedAdded
            : excludedAdded;
        onChange();
        const clearStaleHiddenFlags = async (baseEntry) => {
            if (!isRuntimeContextCurrent(context)) {
                return {
                    ok: false,
                    kind: 'context_changed',
                    reason: 'context_changed',
                    unresolved: true,
                };
            }
            const flagBase = snapshotExpectedBase(metadata());
            if (!flagBase) {
                return {
                    ok: false,
                    kind: 'metadata_invalid',
                    reason: 'metadata_invalid',
                    unresolved: true,
                };
            }
            let finalEntry = baseEntry;
            const flagOutcome = await writeMemory((draft) => {
                if (!isRuntimeContextCurrent(context)) return { ok: false, reason: 'context_changed' };
                const allRead = readEntries(draft);
                if (!allRead.ok) return { ok: false, reason: allRead.reason };
                const current = uniqueEntryById(allRead.entries, entryId);
                if (!current || !entryTargetMatches(current, baseEntry, { checkContent: false })) {
                    return { ok: false, reason: 'metadata_conflict' };
                }
                const next = {
                    ...current,
                    sources: current.sources.map((source) => ({ ...source, hiddenByMemory: false })),
                };
                const checked = validateEntry(next);
                if (!checked.ok) return { ok: false, reason: checked.reason };
                const nextEntries = allRead.entries.slice();
                const index = allRead.entries.indexOf(current);
                nextEntries[index] = next;
                const written = writeEntries(draft, nextEntries);
                if (!written.ok) return { ok: false, reason: written.reason };
                finalEntry = next;
                return { ok: true };
            }, { expectedBase: flagBase });
            if (!(flagOutcome.ok === true && flagOutcome.applied === true)) {
                const reason = flagOutcome && flagOutcome.reason
                    ? flagOutcome.reason
                    : 'metadata_write_failed';
                const kind = reason === 'metadata_conflict'
                    ? 'metadata_conflict'
                    : (reason === 'context_changed' ? 'context_changed' : 'metadata_write_failed');
                return {
                    ok: false,
                    kind,
                    reason,
                    conflict: Boolean(flagOutcome && flagOutcome.conflict) || reason === 'metadata_conflict',
                    reloaded: Boolean(flagOutcome && flagOutcome.reloaded),
                    unresolved: true,
                };
            }
            onChange();
            return { ok: true, entry: finalEntry };
        };
        const unresolvedFlagFailure = (flagResult, completedIds) => ({
            ok: false,
            kind: flagResult.kind,
            reason: flagResult.reason,
            entryId,
            committed: true,
            unresolved: true,
            unresolvedIds: nextEntry.sources
                .filter((source) => source.hiddenByMemory !== false)
                .map((source) => source.messageid),
            entry: nextEntry,
            excludedAdded: committedExcluded,
            unhiddenIds: completedIds,
            flagResetFailed: true,
            conflict: Boolean(flagResult.conflict),
            reloaded: Boolean(flagResult.reloaded),
        });
        if (unhideIds.length === 0) {
            const flagsCleared = await clearStaleHiddenFlags(nextEntry);
            if (!flagsCleared.ok) return unresolvedFlagFailure(flagsCleared, []);
            return {
                ok: true,
                entryId,
                entry: flagsCleared.entry,
                excludedAdded: committedExcluded,
                unhiddenIds: [],
                committed: true,
            };
        }

        const completedRanges = [];
        const unhiddenIds = [];
        const rollbackUnhidden = async () => {
            const rolledBackIds = [];
            const rollbackFailedIds = [];
            let stopped = false;
            for (let index = completedRanges.length - 1; index >= 0; index -= 1) {
                const range = completedRanges[index];
                if (!isRuntimeContextCurrent(context)) {
                    stopped = true;
                    for (let remaining = index; remaining >= 0; remaining -= 1) {
                        const pending = completedRanges[remaining];
                        for (let id = pending.start; id <= pending.end; id += 1) {
                            if (!rollbackFailedIds.includes(id)) rollbackFailedIds.push(id);
                        }
                    }
                    break;
                }
                try {
                    await hideRange(range.start, range.end, false);
                } catch {
                    for (let id = range.start; id <= range.end; id += 1) {
                        if (!rollbackFailedIds.includes(id)) rollbackFailedIds.push(id);
                    }
                    if (!isRuntimeContextCurrent(context)) {
                        stopped = true;
                        for (let remaining = index - 1; remaining >= 0; remaining -= 1) {
                            const pending = completedRanges[remaining];
                            for (let id = pending.start; id <= pending.end; id += 1) {
                                if (!rollbackFailedIds.includes(id)) rollbackFailedIds.push(id);
                            }
                        }
                        break;
                    }
                    continue;
                }
                if (!isRuntimeContextCurrent(context)) {
                    stopped = true;
                    for (let id = range.start; id <= range.end; id += 1) {
                        if (!rolledBackIds.includes(id)) rolledBackIds.push(id);
                    }
                    for (let remaining = index - 1; remaining >= 0; remaining -= 1) {
                        const pending = completedRanges[remaining];
                        for (let id = pending.start; id <= pending.end; id += 1) {
                            if (!rollbackFailedIds.includes(id)) rollbackFailedIds.push(id);
                        }
                    }
                    break;
                }
                for (let id = range.start; id <= range.end; id += 1) {
                    if (!rolledBackIds.includes(id)) rolledBackIds.push(id);
                }
            }
            if (!stopped && isRuntimeContextCurrent(context)
                && (rolledBackIds.length > 0 || rollbackFailedIds.length > 0)
                && typeof deps.saveChat === 'function') {
                await safeSave(deps.saveChat);
            }
            return { rolledBackIds, rollbackFailedIds, stopped };
        };
        const restoreFailedUnhideMetadata = async () => {
            if (!isRuntimeContextCurrent(context)) {
                return {
                    ok: false,
                    kind: 'context_changed',
                    reason: 'context_changed',
                    unresolved: true,
                };
            }
            const restoreBase = snapshotExpectedBase(metadata());
            if (!restoreBase) {
                return {
                    ok: false,
                    kind: 'metadata_invalid',
                    reason: 'metadata_invalid',
                    unresolved: true,
                };
            }
            let restoredEntry = null;
            const restoreOutcome = await writeMemory((draft) => {
                if (!isRuntimeContextCurrent(context)) return { ok: false, reason: 'context_changed' };
                const allRead = readEntries(draft);
                if (!allRead.ok) return { ok: false, reason: allRead.reason };
                const current = uniqueEntryById(allRead.entries, entryId);
                if (!current || !entryTargetMatches(current, nextEntry, { checkContent: false })) {
                    return { ok: false, reason: 'metadata_conflict' };
                }
                const checked = validateEntry(entry);
                if (!checked.ok) return { ok: false, reason: checked.reason };
                const original = structuredClone(entry);
                const nextEntries = allRead.entries.slice();
                const index = allRead.entries.indexOf(current);
                nextEntries[index] = original;
                const written = writeEntries(draft, nextEntries);
                if (!written.ok) return { ok: false, reason: written.reason };
                if (addedTombstones.length > 0) {
                    const excludedRead = readExcluded(draft);
                    if (!excludedRead.ok) return { ok: false, reason: excludedRead.reason };
                    const filtered = excludedRead.excluded.filter((item) => (
                        !addedTombstones.some((added) => (
                            isPlainObject(item)
                            && item.messageid === added.messageid
                            && item.hash === added.hash
                            && item.batchId === added.batchId
                            && item.at === added.at
                        ))
                    ));
                    const excludedWritten = writeExcluded(draft, filtered);
                    if (!excludedWritten.ok) return { ok: false, reason: excludedWritten.reason };
                }
                restoredEntry = original;
                return { ok: true };
            }, { expectedBase: restoreBase });
            if (!(restoreOutcome.ok === true && restoreOutcome.applied === true)) {
                const reason = restoreOutcome && restoreOutcome.reason
                    ? restoreOutcome.reason
                    : 'metadata_write_failed';
                const kind = reason === 'metadata_conflict'
                    ? 'metadata_conflict'
                    : (reason === 'context_changed' ? 'context_changed' : 'metadata_write_failed');
                return {
                    ok: false,
                    kind,
                    reason,
                    conflict: Boolean(restoreOutcome && restoreOutcome.conflict)
                        || reason === 'metadata_conflict',
                    reloaded: Boolean(restoreOutcome && restoreOutcome.reloaded),
                    unresolved: true,
                };
            }
            onChange();
            return { ok: true, entry: restoredEntry };
        };

        for (const range of rangesResult.ranges) {
            if (!isRuntimeContextCurrent(context)) {
                const unresolvedIds = unhideIds.filter((id) => !unhiddenIds.includes(id));
                return {
                    ok: false,
                    kind: 'context_changed',
                    reason: 'context_changed',
                    entryId,
                    committed: true,
                    unresolved: true,
                    unresolvedIds,
                    entry: nextEntry,
                    excludedAdded: committedExcluded,
                    unhiddenIds,
                };
            }
            try {
                await hideRange(range.start, range.end, true);
            } catch {
                const failedRangeIds = unhideIds.filter((id) => (
                    id >= range.start && id <= range.end
                ));
                // hideChatMessageRange may have already toggled is_system and
                // only failed afterwards (for example when saveChat throws).
                // Re-hide the current range too whenever any of its floors is
                // now visible; otherwise leave completed-range rollback intact.
                const failedRangeVisible = failedRangeIds.some((id) => {
                    const message = chat[id];
                    return isPlainObject(message) && message.is_system === false;
                });
                if (failedRangeVisible) completedRanges.push(range);
                const rollback = await rollbackUnhidden();
                const contextLost = rollback.stopped || !isRuntimeContextCurrent(context);
                if (contextLost) {
                    return {
                        ok: false,
                        kind: 'context_changed',
                        reason: 'context_changed',
                        entryId,
                        committed: true,
                        unresolved: true,
                        unresolvedIds: [...new Set([
                            ...failedRangeIds,
                            ...rollback.rollbackFailedIds,
                        ])],
                        unhideFailedIds: failedRangeIds,
                        entry: nextEntry,
                        excludedAdded: committedExcluded,
                        unhiddenIds,
                        ...rollback,
                    };
                }
                if (rollback.rollbackFailedIds.length > 0) {
                    return {
                        ok: false,
                        kind: 'unhide_failed',
                        entryId,
                        committed: true,
                        unresolved: true,
                        unresolvedIds: rollback.rollbackFailedIds,
                        unhideFailedIds: failedRangeIds,
                        entry: nextEntry,
                        excludedAdded: committedExcluded,
                        unhiddenIds,
                        ...rollback,
                    };
                }
                const notHiddenIds = entry.sources
                    .filter((source) => source.hiddenByMemory === true)
                    .map((source) => source.messageid)
                    .filter((messageid) => {
                        const message = chat[messageid];
                        return !isPlainObject(message) || message.is_system !== true;
                    });
                if (notHiddenIds.length > 0) {
                    return {
                        ok: false,
                        kind: 'unhide_failed',
                        entryId,
                        committed: true,
                        unresolved: true,
                        unresolvedIds: notHiddenIds,
                        restoreSkipped: true,
                        unhideFailedIds: failedRangeIds,
                        entry: nextEntry,
                        excludedAdded: committedExcluded,
                        unhiddenIds,
                        ...rollback,
                    };
                }
                const restored = await restoreFailedUnhideMetadata();
                if (!restored.ok) {
                    return {
                        ok: false,
                        kind: restored.kind === 'context_changed'
                            ? 'context_changed'
                            : 'unhide_failed',
                        reason: restored.reason,
                        entryId,
                        committed: true,
                        unresolved: true,
                        unresolvedIds: [],
                        restoreFailed: true,
                        restoreError: restored.kind,
                        conflict: Boolean(restored.conflict),
                        reloaded: Boolean(restored.reloaded),
                        unhideFailedIds: failedRangeIds,
                        entry: nextEntry,
                        excludedAdded: committedExcluded,
                        unhiddenIds,
                        ...rollback,
                    };
                }
                return {
                    ok: false,
                    kind: 'unhide_failed',
                    entryId,
                    committed: true,
                    unresolved: false,
                    unresolvedIds: [],
                    unhideFailedIds: failedRangeIds,
                    entry: restored.entry,
                    restored: true,
                    excludedAdded: 0,
                    unhiddenIds,
                    ...rollback,
                };
            }
            if (!isRuntimeContextCurrent(context)) {
                const unresolvedIds = unhideIds.filter((id) => !unhiddenIds.includes(id));
                return {
                    ok: false,
                    kind: 'context_changed',
                    reason: 'context_changed',
                    entryId,
                    committed: true,
                    unresolved: true,
                    unresolvedIds,
                    entry: nextEntry,
                    excludedAdded: committedExcluded,
                    unhiddenIds,
                };
            }
            completedRanges.push(range);
            for (let id = range.start; id <= range.end; id += 1) {
                if (!unhiddenIds.includes(id)) unhiddenIds.push(id);
            }
        }
        if (!isRuntimeContextCurrent(context)) {
            const unresolvedIds = unhideIds.filter((id) => !unhiddenIds.includes(id));
            return {
                ok: false,
                kind: 'context_changed',
                reason: 'context_changed',
                entryId,
                committed: true,
                unresolved: true,
                unresolvedIds,
                entry: nextEntry,
                excludedAdded: committedExcluded,
                unhiddenIds,
            };
        }
        if (typeof deps.saveChat === 'function') await safeSave(deps.saveChat);
        if (!isRuntimeContextCurrent(context)) {
            return {
                ok: false,
                kind: 'context_changed',
                reason: 'context_changed',
                entryId,
                committed: true,
                unresolved: true,
                unresolvedIds: unhideIds,
                entry: nextEntry,
                excludedAdded: committedExcluded,
                unhiddenIds,
            };
        }
        const flagsCleared = await clearStaleHiddenFlags(nextEntry);
        if (!flagsCleared.ok) return unresolvedFlagFailure(flagsCleared, unhiddenIds);
        return {
            ok: true,
            entryId,
            entry: flagsCleared.entry,
            excludedAdded: committedExcluded,
            unhiddenIds,
            committed: true,
        };
    }

    async function resummarizeBatch(batchId) {
        if (!isPositiveInteger(batchId)) return { ok: false, kind: 'batch_invalid' };
        if (compressionInFlight) return { ok: false, kind: 'busy' };
        const md = metadata();
        if (!isPlainObject(md)) return { ok: false, kind: 'metadata_invalid' };
        const configRead = readSummaryConfig(md);
        if (!configRead.ok || configRead.config === null) {
            return { ok: false, kind: 'config_unavailable' };
        }
        const model = currentModel();
        if (!model) return { ok: false, kind: 'model_unavailable' };
        const context = captureRuntimeContext(md);
        if (!context || !Array.isArray(context.chat)) {
            return { ok: false, kind: 'context_unavailable' };
        }
        const chat = context.chat;
        const expectedBase = snapshotExpectedBase(md);
        if (!expectedBase) return { ok: false, kind: 'metadata_invalid' };
        compressionInFlight = true;
        try {
            const entriesRead = readValidEntries(md);
            if (!entriesRead.ok) return { ok: false, kind: 'metadata_invalid' };
            const excludedRead = readExcluded(md);
            if (!excludedRead.ok) return { ok: false, kind: 'metadata_invalid' };
            const batchEntries = entriesRead.entries
                .filter((entry) => entry.batchId === batchId)
                .map((entry) => structuredClone(entry));
            const batchExcluded = excludedRead.excluded.filter((item) => (
                isPlainObject(item) && item.batchId === batchId
            ));
            if (batchEntries.length === 0 && batchExcluded.length === 0) {
                return { ok: false, kind: 'batch_not_found' };
            }
            const viewsBuilt = await buildMessageViewsChecked(chat);
            if (!isRuntimeContextCurrent(context)) return { ok: false, kind: 'context_changed' };
            if (!viewsBuilt.ok) return { ok: false, kind: 'chat_invalid' };
            const views = viewsBuilt.views;
            const viewById = new Map(views.map((view) => [view.messageid, view]));
            const floorMap = new Map();
            const addFloor = (view) => {
                if (!view || floorMap.has(view.messageid)) return;
                floorMap.set(view.messageid, {
                    messageid: view.messageid,
                    role: view.role,
                    text: view.text,
                    hash: view.hash,
                });
            };
            const oldSourceMappings = new Map();
            const reloadPlan = planReloadEntries({ entries: batchEntries, messages: views });
            if (!reloadPlan.ok) return { ok: false, kind: 'coordinate_mismatch' };
            const proposalById = new Map(
                reloadPlan.proposals.map((proposal) => [proposal.entryId, proposal.mapping]),
            );
            const positionedIds = new Set(reloadPlan.positionedEntryIds);
            for (const entry of batchEntries) {
                let mapping = null;
                if (proposalById.has(entry.id)) {
                    mapping = proposalById.get(entry.id);
                } else if (positionedIds.has(entry.id)) {
                    mapping = entry.sources.map((source) => source.messageid);
                }
                if (!Array.isArray(mapping)
                    || mapping.length !== entry.sources.length
                    || new Set(mapping).size !== mapping.length) {
                    return { ok: false, kind: 'coordinate_mismatch', entryId: entry.id };
                }
                const mappedViews = [];
                for (let sourceIndex = 0; sourceIndex < entry.sources.length; sourceIndex += 1) {
                    const source = entry.sources[sourceIndex];
                    const view = viewById.get(mapping[sourceIndex]);
                    if (!view || view.hash !== source.hash || view.role !== source.role) {
                        return { ok: false, kind: 'coordinate_mismatch', entryId: entry.id };
                    }
                    addFloor(view);
                    mappedViews.push(view);
                }
                oldSourceMappings.set(entry.id, mappedViews);
            }
            for (const tomb of batchExcluded) {
                if (!isPlainObject(tomb) || !isNonNegativeInteger(tomb.messageid)
                    || typeof tomb.hash !== 'string') continue;
                let view = viewById.get(tomb.messageid);
                if (!view || view.hash !== tomb.hash) {
                    const matches = views.filter((item) => item.hash === tomb.hash);
                    if (matches.length === 1) view = matches[0];
                    else continue;
                }
                addFloor(view);
            }
            const floors = [...floorMap.values()]
                .filter((floor) => floor.role === 'user' || floor.role === 'assistant')
                .sort((left, right) => left.messageid - right.messageid);
            if (floors.length === 0) return { ok: false, kind: 'sources_unavailable' };
            if (floors.length !== floorMap.size) {
                return { ok: false, kind: 'coordinate_mismatch' };
            }
            const profile = readProfile(extensionSettings(), 'summary');
            const summary = await summarizeBatch({
                floors,
                entries: entriesRead.entries,
                config: configRead.config,
                profileText: profile.ok ? profile.profile.text : '',
                model,
                structuredSupported: !structuredCapability.unsupported,
                countRequestTokens: deps.hooks.countRequestTokens,
                requestChat: deps.hooks.requestChat,
            });
            if (!isRuntimeContextCurrent(context)) return { ok: false, kind: 'context_changed' };
            if (!summary.ok) {
                return { ok: false, kind: summary.kind || 'request_failed', sent: summary.sent || 0 };
            }
            markStructuredFallback(summary);
            const currentBuilt = await buildMessageViewsChecked(chat);
            if (!isRuntimeContextCurrent(context)) return { ok: false, kind: 'context_changed' };
            if (!currentBuilt.ok) return { ok: false, kind: 'chat_invalid' };
            const currentById = new Map(currentBuilt.views.map((view) => [view.messageid, view]));
            for (const floor of floors) {
                const current = currentById.get(floor.messageid);
                if (!current || current.hash !== floor.hash || current.role !== floor.role) {
                    return { ok: false, kind: 'source_changed' };
                }
            }
            let allocatedBatchId = null;
            let falseEntries = null;
            const beforeFirstCheck = checkBaseCurrent(context, expectedBase);
            if (!beforeFirstCheck.ok) {
                return {
                    ok: false,
                    kind: beforeFirstCheck.kind,
                    reason: beforeFirstCheck.reason,
                    conflict: Boolean(beforeFirstCheck.conflict),
                };
            }
            const first = await writeMemory((draft) => {
                if (!isRuntimeContextCurrent(context)) return { ok: false, reason: 'context_changed' };
                const currentBatch = readValidEntries(draft);
                if (!currentBatch.ok) return { ok: false, reason: currentBatch.reason };
                const currentBatchEntries = currentBatch.entries.filter((entry) => entry.batchId === batchId);
                if (currentBatchEntries.length !== batchEntries.length) {
                    return { ok: false, reason: 'metadata_conflict' };
                }
                for (const oldEntry of batchEntries) {
                    const currentEntry = uniqueEntryById(currentBatch.entries, oldEntry.id);
                    if (!currentEntry || !entryTargetMatches(currentEntry, oldEntry)) {
                        return { ok: false, reason: 'metadata_conflict' };
                    }
                }
                const allocated = allocateBatchId(draft);
                if (!allocated.ok) return { ok: false, reason: allocated.reason };
                const prepared = prepareSummaryWrite({
                    events: summary.events,
                    floors,
                    batchId: allocated.batchId,
                });
                if (!prepared.ok) return { ok: false, reason: prepared.reason || 'invalid_output' };
                const nextFalse = prepared.entries.map((entry) => ({
                    ...entry,
                    status: 'ok',
                    sources: entry.sources.map((source) => ({
                        ...source,
                        hiddenByMemory: false,
                    })),
                }));
                for (const entry of nextFalse) {
                    const checked = validateEntry(entry);
                    if (!checked.ok) return { ok: false, reason: checked.reason };
                }
                const allRead = readEntries(draft);
                if (!allRead.ok) return { ok: false, reason: allRead.reason };
                const written = writeEntries(draft, allRead.entries.concat(nextFalse));
                if (!written.ok) return { ok: false, reason: written.reason };
                allocatedBatchId = allocated.batchId;
                falseEntries = nextFalse;
                return { ok: true, value: { rosterOps: prepared.rosterOps } };
            }, { expectedBase: expectedBase });
            const firstConflict = Boolean(first && first.conflict)
                || (first && first.reason === 'metadata_conflict');
            if (!(first.ok === true && first.applied === true)) {
                return {
                    ok: false,
                    kind: firstConflict ? 'metadata_conflict' : 'metadata_write_failed',
                    reason: first && first.reason ? first.reason : 'metadata_write_failed',
                    conflict: firstConflict,
                    reloaded: Boolean(first && first.reloaded),
                };
            }
            const baseAfterPersist = snapshotExpectedBase(metadata());
            if (!baseAfterPersist) {
                return { ok: false, kind: 'metadata_invalid', batchId: allocatedBatchId };
            }
            const rosterOps = first.value && first.value.value
                && Array.isArray(first.value.value.rosterOps)
                ? first.value.value.rosterOps
                : [];
            if (!isRuntimeContextCurrent(context)) {
                return { ok: false, kind: 'context_changed', batchId: allocatedBatchId };
            }
            const hideResult = await hideEntrySet(
                chat,
                falseEntries,
                () => isRuntimeContextCurrent(context),
                { onlyVisible: false },
            );
            if (hideResult.attempted && typeof deps.saveChat === 'function') await safeSave(deps.saveChat);
            if (hideResult.aborted || !isRuntimeContextCurrent(context)) {
                return {
                    ok: false,
                    kind: 'context_changed',
                    batchId: allocatedBatchId,
                    entryIds: falseEntries.map((entry) => entry.id),
                };
            }
            const hiddenEntries = hideResult.entries;
            const allHidden = hiddenEntries.every((entry) => (
                entry.sources.every((source) => source.hiddenByMemory === true)
            ));
            const newCovered = new Set();
            for (const entry of hiddenEntries) {
                for (const source of entry.sources) newCovered.add(source.messageid);
            }
            const cleanupHiddenIds = [];
            const cleanupOwners = new Map();
            for (const oldEntry of batchEntries) {
                const mappedViews = oldSourceMappings.get(oldEntry.id);
                if (!Array.isArray(mappedViews) || mappedViews.length !== oldEntry.sources.length) {
                    return {
                        ok: false,
                        kind: 'coordinate_mismatch',
                        batchId: allocatedBatchId,
                        entryId: oldEntry.id,
                        retainedOldIds: batchEntries.map((entry) => entry.id),
                    };
                }
                for (let sourceIndex = 0; sourceIndex < oldEntry.sources.length; sourceIndex += 1) {
                    const source = oldEntry.sources[sourceIndex];
                    if (source.hiddenByMemory !== true) continue;
                    const mappedView = mappedViews[sourceIndex];
                    if (!isPlainObject(mappedView)
                        || !isNonNegativeInteger(mappedView.messageid)
                        || mappedView.hash !== source.hash
                        || mappedView.role !== source.role) {
                        return {
                            ok: false,
                            kind: 'coordinate_mismatch',
                            batchId: allocatedBatchId,
                            entryId: oldEntry.id,
                            retainedOldIds: batchEntries.map((entry) => entry.id),
                        };
                    }
                    const mappedId = mappedView.messageid;
                    if (newCovered.has(mappedId)) continue;
                    const message = chat[mappedId];
                    if (!isPlainObject(message)) {
                        return {
                            ok: false,
                            kind: 'coordinate_mismatch',
                            batchId: allocatedBatchId,
                            entryId: oldEntry.id,
                            retainedOldIds: batchEntries.map((entry) => entry.id),
                        };
                    }
                    if (message.is_system === true) {
                        cleanupHiddenIds.push(mappedId);
                        if (!cleanupOwners.has(mappedId)) cleanupOwners.set(mappedId, new Set());
                        cleanupOwners.get(mappedId).add(oldEntry.id);
                    }
                }
            }
            const retainedOldIds = new Set();
            if (cleanupHiddenIds.length > 0) {
                const ranges = planHideRanges(cleanupHiddenIds);
                if (!ranges.ok) {
                    return {
                        ok: false,
                        kind: 'old_entry_cleanup_failed',
                        batchId: allocatedBatchId,
                        entryIds: hiddenEntries.map((entry) => entry.id),
                        retainedOldIds: batchEntries.map((entry) => entry.id),
                    };
                }
                for (const range of ranges.ranges) {
                    if (!isRuntimeContextCurrent(context)) {
                        return {
                            ok: false,
                            kind: 'context_changed',
                            batchId: allocatedBatchId,
                            retainedOldIds: batchEntries.map((entry) => entry.id),
                        };
                    }
                    try {
                        await hideRange(range.start, range.end, true);
                        if (!isRuntimeContextCurrent(context)) {
                            return {
                                ok: false,
                                kind: 'context_changed',
                                batchId: allocatedBatchId,
                                retainedOldIds: batchEntries.map((entry) => entry.id),
                            };
                        }
                    } catch {
                        for (let id = range.start; id <= range.end; id += 1) {
                            const owners = cleanupOwners.get(id);
                            if (owners) for (const ownerId of owners) retainedOldIds.add(ownerId);
                        }
                    }
                }
                if (typeof deps.saveChat === 'function') await safeSave(deps.saveChat);
            }
            const oldIds = new Set(batchEntries.map((entry) => entry.id));
            const baseFinal = baseAfterPersist;
            const final = await writeMemory((draft) => {
                if (!isRuntimeContextCurrent(context)) return { ok: false, reason: 'context_changed' };
                const allRead = readEntries(draft);
                if (!allRead.ok) return { ok: false, reason: allRead.reason };
                for (const oldEntry of batchEntries) {
                    const currentOld = uniqueEntryById(allRead.entries, oldEntry.id);
                    if (!currentOld || !entryTargetMatches(currentOld, oldEntry)) {
                        return { ok: false, reason: 'metadata_conflict' };
                    }
                }
                for (const falseEntry of falseEntries) {
                    const currentFalse = uniqueEntryById(allRead.entries, falseEntry.id);
                    if (!currentFalse || !entryTargetMatches(currentFalse, falseEntry)) {
                        return { ok: false, reason: 'metadata_conflict' };
                    }
                }
                const hiddenById = new Map(hiddenEntries.map((entry) => [entry.id, entry]));
                let next = allRead.entries.filter((entry) => {
                    if (!isPlainObject(entry)) return true;
                    if (oldIds.has(entry.id) && !retainedOldIds.has(entry.id)) return false;
                    return true;
                });
                next = next.map((entry) => (
                    isPlainObject(entry) && hiddenById.has(entry.id) ? hiddenById.get(entry.id) : entry
                ));
                for (const entry of hiddenEntries) {
                    if (!next.some((item) => isPlainObject(item) && item.id === entry.id)) next.push(entry);
                }
                for (const entry of hiddenEntries) {
                    const checked = validateEntry(entry);
                    if (!checked.ok) return { ok: false, reason: checked.reason };
                }
                const written = writeEntries(draft, next);
                if (!written.ok) return { ok: false, reason: written.reason };
                if (allHidden) {
                    const excludedRead = readExcluded(draft);
                    if (!excludedRead.ok) return { ok: false, reason: excludedRead.reason };
                    const pairSet = new Set(floors.map((floor) => (
                        `${floor.messageid}\u0000${floor.hash}`
                    )));
                    const filtered = excludedRead.excluded.filter((item) => (
                        !(isPlainObject(item)
                            && pairSet.has(`${item.messageid}\u0000${item.hash}`))
                    ));
                    if (filtered.length !== excludedRead.excluded.length) {
                        const excludedWritten = writeExcluded(draft, filtered);
                        if (!excludedWritten.ok) return { ok: false, reason: excludedWritten.reason };
                    }
                    const candidate = buildLastCompressionCandidate(
                        allocatedBatchId,
                        hiddenEntries,
                        currentById,
                    );
                    if (candidate) {
                        const lastReadDraft = readLastCompression(draft);
                        if (!lastReadDraft.ok) return { ok: false, reason: lastReadDraft.reason };
                        if (isLaterCompression(candidate, lastReadDraft.lastCompression)) {
                            const lastWritten = writeLastCompression(draft, candidate);
                            if (!lastWritten.ok) return { ok: false, reason: lastWritten.reason };
                        }
                    }
                }
                if (rosterOps.length > 0) {
                    const rosterApplied = applyRosterOpsToDraft(draft, rosterOps);
                    if (!rosterApplied.ok) return { ok: false, reason: rosterApplied.reason };
                }
                const pruned = pruneRecallInDraft(draft, next);
                if (!pruned.ok) return { ok: false, reason: pruned.reason };
                return { ok: true };
            }, { expectedBase: baseFinal });
            const finalConflict = Boolean(final && final.conflict)
                || (final && final.reason === 'metadata_conflict');
            if (!(final.ok === true && final.applied === true)) {
                return {
                    ok: false,
                    kind: finalConflict ? 'metadata_conflict' : 'metadata_write_failed',
                    reason: final && final.reason ? final.reason : 'metadata_write_failed',
                    conflict: finalConflict,
                    batchId: allocatedBatchId,
                    entryIds: hiddenEntries.map((entry) => entry.id),
                };
            }
            onChange();
            if (!allHidden || retainedOldIds.size > 0) {
                return {
                    ok: false,
                    kind: retainedOldIds.size > 0 ? 'old_entry_cleanup_failed' : 'hide_failed',
                    batchId: allocatedBatchId,
                    entryIds: hiddenEntries.map((entry) => entry.id),
                    unresolvedEntries: hiddenEntries.filter((entry) => (
                        !entry.sources.every((source) => source.hiddenByMemory === true)
                    )).length,
                    retainedOldIds: [...retainedOldIds],
                };
            }
            return {
                ok: true,
                batchId: allocatedBatchId,
                entryIds: hiddenEntries.map((entry) => entry.id),
                floors: floors.length,
            };
        } finally {
            compressionInFlight = false;
        }
    }

    async function retryFailure(failureId) {
        if (typeof failureId !== 'string' || failureId.length === 0) {
            return { ok: false, kind: 'failure_invalid' };
        }
        if (compressionInFlight) return { ok: false, kind: 'busy' };
        const md = metadata();
        if (!isPlainObject(md)) return { ok: false, kind: 'metadata_invalid' };
        const configRead = readSummaryConfig(md);
        if (!configRead.ok || configRead.config === null) {
            return { ok: false, kind: 'config_unavailable' };
        }
        const model = currentModel();
        if (!model) return { ok: false, kind: 'model_unavailable' };
        const context = captureRuntimeContext(md);
        if (!context || !Array.isArray(context.chat)) {
            return { ok: false, kind: 'context_unavailable' };
        }
        const chat = context.chat;
        const expectedBase = snapshotExpectedBase(md);
        if (!expectedBase) return { ok: false, kind: 'metadata_invalid' };
        compressionInFlight = true;
        try {
            const failuresRead = readFailures(md);
            if (!failuresRead.ok) return { ok: false, kind: 'metadata_invalid' };
            const failure = failuresRead.failures.find((item) => (
                isPlainObject(item) && item.id === failureId
            ));
            if (!failure) return { ok: false, kind: 'failure_not_found' };
            const { messageids, hashes } = failure;
            const discardFailure = async () => {
                const outcome = await writeMemory((draft) => {
                    const removed = removeFailure(draft, failureId);
                    if (!removed.ok) return { ok: false, reason: removed.reason };
                    return { ok: true };
                }, { expectedBase });
                if (outcome.ok === true && outcome.applied === true) onChange();
                return outcome;
            };
            if (!Array.isArray(messageids) || !Array.isArray(hashes)
                || messageids.length === 0 || messageids.length !== hashes.length) {
                const discarded = await discardFailure();
                return {
                    ok: false,
                    kind: 'failure_invalid',
                    discarded: discarded.ok === true && discarded.applied === true,
                };
            }
            const viewsBuilt = await buildMessageViewsChecked(chat);
            if (!isRuntimeContextCurrent(context)) return { ok: false, kind: 'context_changed' };
            if (!viewsBuilt.ok) return { ok: false, kind: 'chat_invalid' };
            const views = viewsBuilt.views;
            const viewById = new Map(views.map((view) => [view.messageid, view]));
            const floors = [];
            let mismatch = false;
            for (let index = 0; index < messageids.length; index += 1) {
                const messageid = messageids[index];
                const hash = hashes[index];
                if (!isNonNegativeInteger(messageid) || typeof hash !== 'string' || hash.length === 0) {
                    mismatch = true;
                    break;
                }
                const view = viewById.get(messageid);
                if (!view || view.hash !== hash
                    || (view.role !== 'user' && view.role !== 'assistant')) {
                    mismatch = true;
                    break;
                }
                floors.push({
                    messageid: view.messageid,
                    role: view.role,
                    text: view.text,
                    hash: view.hash,
                });
            }
            floors.sort((left, right) => left.messageid - right.messageid);
            for (let index = 1; index < floors.length; index += 1) {
                if (floors[index].messageid === floors[index - 1].messageid) mismatch = true;
            }
            if (mismatch) {
                const discarded = await discardFailure();
                return {
                    ok: false,
                    kind: 'failure_source_changed',
                    discarded: discarded.ok === true && discarded.applied === true,
                    failureId,
                };
            }
            const entriesRead = readValidEntries(md);
            if (!entriesRead.ok) return { ok: false, kind: 'metadata_invalid' };
            const profile = readProfile(extensionSettings(), 'summary');
            const summary = await summarizeBatch({
                floors,
                entries: entriesRead.entries,
                config: configRead.config,
                profileText: profile.ok ? profile.profile.text : '',
                model,
                structuredSupported: !structuredCapability.unsupported,
                countRequestTokens: deps.hooks.countRequestTokens,
                requestChat: deps.hooks.requestChat,
            });
            if (!isRuntimeContextCurrent(context)) return { ok: false, kind: 'context_changed' };
            if (!summary.ok) {
                const kind = summary.kind === 'invalid_output' ? 'invalid_output' : 'request_failed';
                const recorded = await writeMemory((draft) => {
                    const result = recordFailure(draft, {
                        id: failureId,
                        at: now(),
                        kind,
                        messageids: floors.map((floor) => floor.messageid),
                        hashes: floors.map((floor) => floor.hash),
                    });
                    if (!result.ok) return { ok: false, reason: result.reason };
                    return { ok: true };
                }, { expectedBase });
                if (recorded.ok === true && recorded.applied === true) onChange();
                return {
                    ok: false,
                    kind,
                    failureId,
                    sent: summary.sent || 0,
                    recorded: recorded.ok === true && recorded.applied === true,
                    autoResend: false,
                };
            }
            markStructuredFallback(summary);
            const currentBuilt = await buildMessageViewsChecked(chat);
            if (!isRuntimeContextCurrent(context)) return { ok: false, kind: 'context_changed' };
            if (!currentBuilt.ok) return { ok: false, kind: 'chat_invalid' };
            const currentById = new Map(currentBuilt.views.map((view) => [view.messageid, view]));
            for (const floor of floors) {
                const current = currentById.get(floor.messageid);
                if (!current || current.hash !== floor.hash || current.role !== floor.role) {
                    return { ok: false, kind: 'source_changed', failureId };
                }
            }
            const targetStale = entriesRead.entries.find((entry) => (
                entry.status === 'stale' && sameSourceSet(entry.sources, floors)
            )) || null;
            let allocatedBatchId = null;
            let falseEntries = null;
            let rosterOps = [];
            const beforeFirstCheck = checkBaseCurrent(context, expectedBase);
            if (!beforeFirstCheck.ok) {
                return {
                    ok: false,
                    kind: beforeFirstCheck.kind,
                    reason: beforeFirstCheck.reason,
                    failureId,
                    conflict: Boolean(beforeFirstCheck.conflict),
                };
            }
            const first = await writeMemory((draft) => {
                if (!isRuntimeContextCurrent(context)) return { ok: false, reason: 'context_changed' };
                const allRead = readEntries(draft);
                if (!allRead.ok) return { ok: false, reason: allRead.reason };
                const failuresNow = readFailures(draft);
                if (!failuresNow.ok) return { ok: false, reason: failuresNow.reason };
                const failureNow = failuresNow.failures.find((item) => (
                    isPlainObject(item) && item.id === failureId
                ));
                if (!failureNow
                    || JSON.stringify(failureNow.messageids) !== JSON.stringify(failure.messageids)
                    || JSON.stringify(failureNow.hashes) !== JSON.stringify(failure.hashes)) {
                    return { ok: false, reason: 'metadata_conflict' };
                }
                if (targetStale) {
                    const currentStale = uniqueEntryById(allRead.entries, targetStale.id);
                    if (!currentStale || !entryTargetMatches(currentStale, targetStale)) {
                        return { ok: false, reason: 'metadata_conflict' };
                    }
                }
                let batchId;
                if (targetStale) {
                    batchId = targetStale.batchId;
                } else {
                    const allocated = allocateBatchId(draft);
                    if (!allocated.ok) return { ok: false, reason: allocated.reason };
                    batchId = allocated.batchId;
                }
                const prepared = prepareSummaryWrite({
                    events: summary.events,
                    floors,
                    batchId,
                });
                if (!prepared.ok) return { ok: false, reason: prepared.reason || 'invalid_output' };
                let nextFalse = prepared.entries.map((entry) => ({
                    ...entry,
                    status: 'ok',
                    sources: entry.sources.map((source) => ({
                        ...source,
                        hiddenByMemory: false,
                    })),
                }));
                if (targetStale) {
                    const fixed = fixStaleSummaryEntries(nextFalse, targetStale, allRead.entries);
                    if (!fixed.ok) return { ok: false, reason: fixed.reason };
                    nextFalse = fixed.entries;
                }
                for (const entry of nextFalse) {
                    const checked = validateEntry(entry);
                    if (!checked.ok) return { ok: false, reason: checked.reason };
                }
                let nextEntries;
                if (targetStale) {
                    nextEntries = [];
                    for (const entry of allRead.entries) {
                        if (isPlainObject(entry) && entry.id === targetStale.id) {
                            nextEntries.push(...nextFalse);
                        } else {
                            nextEntries.push(entry);
                        }
                    }
                } else {
                    nextEntries = allRead.entries.concat(nextFalse);
                }
                const removed = removeFailure(draft, failureId);
                if (!removed.ok) return { ok: false, reason: removed.reason };
                const written = writeEntries(draft, nextEntries);
                if (!written.ok) return { ok: false, reason: written.reason };
                allocatedBatchId = batchId;
                falseEntries = nextFalse;
                rosterOps = Array.isArray(prepared.rosterOps) ? prepared.rosterOps : [];
                return { ok: true };
            }, { expectedBase });
            const firstConflict = Boolean(first && first.conflict)
                || (first && first.reason === 'metadata_conflict');
            if (!(first.ok === true && first.applied === true)) {
                return {
                    ok: false,
                    kind: firstConflict ? 'metadata_conflict' : 'metadata_write_failed',
                    reason: first && first.reason ? first.reason : 'metadata_write_failed',
                    failureId,
                    conflict: firstConflict,
                    reloaded: Boolean(first && first.reloaded),
                };
            }
            const baseAfterPersist = snapshotExpectedBase(metadata());
            if (!baseAfterPersist) {
                return { ok: false, kind: 'metadata_invalid', failureId, batchId: allocatedBatchId };
            }
            if (!isRuntimeContextCurrent(context)) {
                return { ok: false, kind: 'context_changed', failureId, batchId: allocatedBatchId };
            }
            const hideResult = await hideEntrySet(
                chat,
                falseEntries,
                () => isRuntimeContextCurrent(context),
                { onlyVisible: false },
            );
            if (hideResult.attempted && typeof deps.saveChat === 'function') await safeSave(deps.saveChat);
            if (hideResult.aborted || !isRuntimeContextCurrent(context)) {
                return {
                    ok: false,
                    kind: 'context_changed',
                    failureId,
                    batchId: allocatedBatchId,
                    entryIds: falseEntries.map((entry) => entry.id),
                };
            }
            const hiddenEntries = hideResult.entries;
            const allHidden = hiddenEntries.every((entry) => (
                entry.sources.every((source) => source.hiddenByMemory === true)
            ));
            const baseFinal = baseAfterPersist;
            const final = await writeMemory((draft) => {
                if (!isRuntimeContextCurrent(context)) return { ok: false, reason: 'context_changed' };
                const allRead = readEntries(draft);
                if (!allRead.ok) return { ok: false, reason: allRead.reason };
                for (const falseEntry of falseEntries) {
                    const currentFalse = uniqueEntryById(allRead.entries, falseEntry.id);
                    if (!currentFalse || !entryTargetMatches(currentFalse, falseEntry)) {
                        return { ok: false, reason: 'metadata_conflict' };
                    }
                }
                const hiddenById = new Map(hiddenEntries.map((entry) => [entry.id, entry]));
                const next = allRead.entries.map((entry) => (
                    isPlainObject(entry) && hiddenById.has(entry.id)
                        ? hiddenById.get(entry.id)
                        : entry
                ));
                for (const entry of hiddenEntries) {
                    if (!next.some((item) => isPlainObject(item) && item.id === entry.id)) next.push(entry);
                    const checked = validateEntry(entry);
                    if (!checked.ok) return { ok: false, reason: checked.reason };
                }
                const written = writeEntries(draft, next);
                if (!written.ok) return { ok: false, reason: written.reason };
                if (allHidden) {
                    const candidate = buildLastCompressionCandidate(
                        allocatedBatchId,
                        hiddenEntries,
                        currentById,
                    );
                    if (candidate) {
                        const lastRead = readLastCompression(draft);
                        if (!lastRead.ok) return { ok: false, reason: lastRead.reason };
                        if (isLaterCompression(candidate, lastRead.lastCompression)) {
                            const lastWritten = writeLastCompression(draft, candidate);
                            if (!lastWritten.ok) return { ok: false, reason: lastWritten.reason };
                        }
                    }
                }
                if (rosterOps.length > 0) {
                    const rosterApplied = applyRosterOpsToDraft(draft, rosterOps);
                    if (!rosterApplied.ok) return { ok: false, reason: rosterApplied.reason };
                }
                const pruned = pruneRecallInDraft(draft, next);
                if (!pruned.ok) return { ok: false, reason: pruned.reason };
                return { ok: true };
            }, { expectedBase: baseFinal });
            const finalConflict = Boolean(final && final.conflict)
                || (final && final.reason === 'metadata_conflict');
            if (!(final.ok === true && final.applied === true)) {
                return {
                    ok: false,
                    kind: finalConflict ? 'metadata_conflict' : 'metadata_write_failed',
                    reason: final && final.reason ? final.reason : 'metadata_write_failed',
                    conflict: finalConflict,
                    failureId,
                    batchId: allocatedBatchId,
                    entryIds: hiddenEntries.map((entry) => entry.id),
                };
            }
            onChange();
            if (!allHidden) {
                return {
                    ok: false,
                    kind: 'hide_failed',
                    failureId,
                    batchId: allocatedBatchId,
                    entryIds: hiddenEntries.map((entry) => entry.id),
                    unresolvedEntries: hiddenEntries.filter((entry) => (
                        !entry.sources.every((source) => source.hiddenByMemory === true)
                    )).length,
                };
            }
            return {
                ok: true,
                failureId,
                batchId: allocatedBatchId,
                entryIds: hiddenEntries.map((entry) => entry.id),
                floors: floors.length,
            };
        } finally {
            compressionInFlight = false;
        }
    }

    async function retryHideEntry(entryId) {
        if (typeof entryId !== 'string' || entryId.length === 0) {
            return { ok: false, kind: 'entry_id_invalid' };
        }
        const md = metadata();
        if (!isPlainObject(md)) return { ok: false, kind: 'metadata_invalid' };
        let chat;
        try { chat = deps.st.getChat(); } catch { chat = null; }
        if (!Array.isArray(chat)) return { ok: false, kind: 'chat_invalid' };
        const context = captureMatchedContext(md, chat);
        if (!context) return { ok: false, kind: 'context_unavailable' };
        const expectedBase = snapshotExpectedBase(md);
        if (!expectedBase) return { ok: false, kind: 'metadata_invalid' };
        const entriesRead = readValidEntries(md);
        if (!entriesRead.ok) return { ok: false, kind: 'metadata_invalid' };
        const entry = entriesRead.entries.find((item) => item.id === entryId);
        if (!entry) return { ok: false, kind: 'entry_not_found' };
        if (entry.status !== 'ok') {
            return { ok: false, kind: 'not_eligible', reason: 'status' };
        }
        const viewsBuilt = await buildMessageViewsChecked(chat);
        if (!isRuntimeContextCurrent(context)) return { ok: false, kind: 'context_changed' };
        if (!viewsBuilt.ok) return { ok: false, kind: 'chat_invalid' };
        const viewById = new Map(viewsBuilt.views.map((view) => [view.messageid, view]));
        for (const source of entry.sources) {
            const view = viewById.get(source.messageid);
            if (!view || view.hash !== source.hash || view.role !== source.role) {
                return { ok: false, kind: 'not_eligible', reason: 'source_changed' };
            }
        }
        for (const source of entry.sources) {
            if (source.hiddenByMemory !== true) continue;
            const message = chat[source.messageid];
            if (!isPlainObject(message) || message.is_system !== true) {
                return {
                    ok: false,
                    kind: 'not_eligible',
                    reason: 'hidden_flag_mismatch',
                    entryId,
                    persisted: false,
                };
            }
        }
        const hasFalseVisible = entry.sources.some((source) => {
            if (source.hiddenByMemory !== false) return false;
            const message = chat[source.messageid];
            return isPlainObject(message) && message.is_system !== true;
        });
        if (!hasFalseVisible) {
            return { ok: false, kind: 'not_eligible', reason: 'source_not_visible' };
        }
        const persistedEntry = structuredClone(entry);
        const ensured = await writeMemory((draft) => {
            if (!isRuntimeContextCurrent(context)) return { ok: false, reason: 'context_changed' };
            const allRead = readEntries(draft);
            if (!allRead.ok) return { ok: false, reason: allRead.reason };
            const current = uniqueEntryById(allRead.entries, entryId);
            if (!current || !entryTargetMatches(current, entry)) {
                return { ok: false, reason: 'metadata_conflict' };
            }
            const checked = validateEntry(persistedEntry);
            if (!checked.ok) return { ok: false, reason: checked.reason };
            const index = allRead.entries.indexOf(current);
            const next = allRead.entries.slice();
            next[index] = persistedEntry;
            const written = writeEntries(draft, next);
            if (!written.ok) return { ok: false, reason: written.reason };
            return { ok: true };
        }, { expectedBase });
        const ensuredConflict = Boolean(ensured && ensured.conflict)
            || (ensured && ensured.reason === 'metadata_conflict');
        if (!(ensured.ok === true && ensured.applied === true)) {
            return {
                ok: false,
                kind: ensuredConflict
                    ? 'metadata_conflict'
                    : (ensured && ensured.reason === 'context_changed'
                        ? 'context_changed'
                        : 'metadata_write_failed'),
                reason: ensured && ensured.reason ? ensured.reason : 'metadata_write_failed',
                entryId,
                persisted: false,
                conflict: ensuredConflict,
            };
        }
        const baseAfterPersist = snapshotExpectedBase(metadata());
        if (!baseAfterPersist) {
            return { ok: false, kind: 'metadata_invalid', entryId, persisted: true };
        }
        if (!isRuntimeContextCurrent(context)) {
            return { ok: false, kind: 'context_changed', entryId, persisted: true };
        }
        const hideResult = await hideEntrySet(
            chat,
            [persistedEntry],
            () => isRuntimeContextCurrent(context),
            {
                sourceFilter: (source, message) => (
                    source.hiddenByMemory === false
                    && !(isPlainObject(message) && message.is_system === true)
                ),
            },
        );
        if (hideResult.attempted && typeof deps.saveChat === 'function') await safeSave(deps.saveChat);
        if (hideResult.aborted || !isRuntimeContextCurrent(context)) {
            return { ok: false, kind: 'context_changed', entryId, persisted: true };
        }
        const updated = hideResult.entries[0];
        const trueSourceVisible = updated.sources.some((source) => {
            if (source.hiddenByMemory !== true) return false;
            const message = chat[source.messageid];
            return !(isPlainObject(message) && message.is_system === true);
        });
        if (trueSourceVisible) {
            onChange();
            return {
                ok: false,
                kind: 'not_eligible',
                reason: 'hidden_flag_mismatch',
                entryId,
                persisted: true,
            };
        }
        const allHidden = updated.sources.every((source) => source.hiddenByMemory === true);
        if (!allHidden) {
            onChange();
            return {
                ok: false,
                kind: 'hide_failed',
                entryId,
                persisted: true,
                unresolvedSources: updated.sources
                    .filter((source) => source.hiddenByMemory !== true)
                    .map((source) => source.messageid),
            };
        }
        const baseFinal = baseAfterPersist;
        const currentBuilt = await buildMessageViewsChecked(chat);
        if (!isRuntimeContextCurrent(context)) {
            return { ok: false, kind: 'context_changed', entryId, persisted: true };
        }
        if (!currentBuilt.ok) return { ok: false, kind: 'chat_invalid', entryId, persisted: true };
        const currentById = new Map(currentBuilt.views.map((view) => [view.messageid, view]));
        const candidate = buildLastCompressionCandidate(entry.batchId, [updated], currentById);
        let mergedEntry = null;
        const final = await writeMemory((draft) => {
            if (!isRuntimeContextCurrent(context)) return { ok: false, reason: 'context_changed' };
            const allRead = readEntries(draft);
            if (!allRead.ok) return { ok: false, reason: allRead.reason };
            const current = uniqueEntryById(allRead.entries, entryId);
            if (!current || !entryTargetMatches(current, persistedEntry, { checkContent: false })) {
                return { ok: false, reason: 'metadata_conflict' };
            }
            const merged = { ...current, sources: updated.sources };
            const checked = validateEntry(merged);
            if (!checked.ok) return { ok: false, reason: checked.reason };
            const index = allRead.entries.indexOf(current);
            const next = allRead.entries.slice();
            next[index] = merged;
            const written = writeEntries(draft, next);
            if (!written.ok) return { ok: false, reason: written.reason };
            const excludedRead = readExcluded(draft);
            if (!excludedRead.ok) return { ok: false, reason: excludedRead.reason };
            const pairSet = new Set(updated.sources.map((source) => (
                `${source.messageid}\u0000${source.hash}`
            )));
            const filtered = excludedRead.excluded.filter((item) => (
                !(isPlainObject(item) && pairSet.has(`${item.messageid}\u0000${item.hash}`))
            ));
            if (filtered.length !== excludedRead.excluded.length) {
                const excludedWritten = writeExcluded(draft, filtered);
                if (!excludedWritten.ok) return { ok: false, reason: excludedWritten.reason };
            }
            if (candidate) {
                const lastRead = readLastCompression(draft);
                if (!lastRead.ok) return { ok: false, reason: lastRead.reason };
                if (isLaterCompression(candidate, lastRead.lastCompression)) {
                    const lastWritten = writeLastCompression(draft, candidate);
                    if (!lastWritten.ok) return { ok: false, reason: lastWritten.reason };
                }
            }
            mergedEntry = merged;
            return { ok: true };
        }, { expectedBase: baseFinal });
        const finalConflict = Boolean(final && final.conflict)
            || (final && final.reason === 'metadata_conflict');
        if (!(final.ok === true && final.applied === true)) {
            return {
                ok: false,
                kind: finalConflict ? 'metadata_conflict' : 'metadata_write_failed',
                reason: final && final.reason ? final.reason : 'metadata_write_failed',
                conflict: finalConflict,
                entryId,
                persisted: true,
            };
        }
        onChange();
        return { ok: true, entryId, entry: mergedEntry };
    }

    const providers = {
        getEpoch: () => readMemoryEpoch(metadata()),
        getRecall: () => readRecall(metadata()),
        setRecall: async ({ recall }) => {
            const md = metadata();
            if (!md) throw new Error('metadata_unavailable');
            const expectedBase = snapshotExpectedBase(md);
            if (!expectedBase) throw new Error('metadata_invalid');
            let wrote = false;
            const outcome = await writeMemory((draft) => {
                const written = writeRecall(draft, recall);
                if (!written.ok) return { ok: false, reason: written.reason };
                wrote = true;
                return { ok: true };
            }, { expectedBase });
            if (!(outcome.ok === true && outcome.applied === true && wrote)) {
                throw new Error(outcome.reason || 'metadata_write_failed');
            }
        },
        buildRecallBlock,
        getStateBlocks: async ({ chat }) => {
            const built = buildStateBlocks({ metadata: metadata(), chat });
            return built.ok ? built.blocks : {};
        },
        onTagDetected,
        onChatReset,
        onMessagesDeleted,
        onStoryMessageFinal,
        onGenerationStarted: (...args) => {
            rememberChatBaseline();
            if (typeof deps.onGenerationStarted === 'function') deps.onGenerationStarted(...args);
        },
        onCompletionPromptReady: deps.onCompletionPromptReady,
        onGenerateAfterData: deps.onGenerateAfterData,
        onCompletionSettingsReady: deps.onCompletionSettingsReady,
        onGenerationFinished: (...args) => {
            rememberChatBaseline();
            const info = args[1];
            if (!info || info.dryRun !== true) {
                recallReserveSnapshot = null;
                const recall = readRecall(metadata());
                if (!recall || recall.status !== 'ready' || recall.consumed === true) {
                    recallReserveTokens = 0;
                    recallReserveIdentity = null;
                }
            }
            if (typeof deps.onGenerationFinished === 'function') deps.onGenerationFinished(...args);
        },
    };

    const runtime = createMemoryRuntime({ st: deps.st, providers });
    rememberChatBaseline();

    return {
        runtime,
        providers,
        structuredCapability,
        scanVisibility: async () => {
            const md = metadata();
            const chat = deps.st.getChat();
            if (!isPlainObject(md)) return { ok: false, reason: 'metadata_invalid' };
            if (!Array.isArray(chat)) return { ok: false, reason: 'chat_invalid' };
            const context = captureMatchedContext(md, chat);
            if (!context) return { ok: false, reason: 'context_unavailable' };
            const { scanned, outcome } = await scanAndCommit({ chat, context, nowValue: now() });
            if (!outcome || outcome.ok !== true) {
                return {
                    ok: false,
                    reason: outcome && outcome.reason ? outcome.reason : 'metadata_write_failed',
                };
            }
            if (!scanned || scanned.ok !== true) {
                return { ok: false, reason: scanned && scanned.reason ? scanned.reason : 'scan_failed' };
            }
            if (!isRuntimeContextCurrent(context)) return { ok: false, reason: 'context_changed' };
            if (outcome.ok === true && outcome.applied === true && scanned.changed
                && typeof deps.saveChat === 'function') {
                await safeSave(deps.saveChat);
            }
            return scanned;
        },
        runBackfill,
        invalidateSearchingRecall,
        reconcileReload,
        getEntrySources,
        patchEntry,
        resummarizeBatch,
        unhideEntry,
        retryFailure,
        retryHideEntry,
        getRecallReserve,
        getRecallReserveSnapshot,
        pendingSearchCount: () => pendingSearches,
        start: async () => {
            await runtime.start();
        },
    };
}

function dropsEqual(left, right) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
    try {
        return JSON.stringify(left) === JSON.stringify(right);
    } catch {
        return false;
    }
}
