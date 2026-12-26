/**
 * Automatic compression / backfill orchestration (`memory-retrieval.md`
 * §2.1/§2.2/§3.1–§3.4, §5.5/§5.6).
 *
 * Pure ESM with injected I/O: message/request counting, model chat, hiding and
 * persistence are caller hooks. This module owns the state machine: visibility
 * scan writeback, threshold gating, batch selection, summary writeback, hide
 * readback, lastCompression, roster ops and the failure pause.
 */

import { planCompression } from '../token/budget.mjs';
import {
    DEFAULT_MAX_COMPRESSION_BATCHES,
    DEFAULT_OUTPUT_RESERVE_TOKENS,
    orderCompressionCandidates,
    planCompressionBatches,
} from './compression.mjs';
import { SUMMARY_EVENT_SCHEMA, validateEntry } from './entry-schema.mjs';
import {
    allocateBatchId,
    readExcluded,
    readFailures,
    readLastCompression,
    readMemoryContainer,
    readMemoryEpoch,
    readRecall,
    readValidEntries,
    recordFailure,
    writeEntries,
    writeExcluded,
    writeFailures,
    writeLastCompression,
    writeMemoryEpoch,
    writeNextBatchId,
    writeRecall,
} from './memory-store.mjs';
import { applyRosterOps } from './roster.mjs';
import { buildSourceIdentity } from './source-identity.mjs';
import { createStateId, MEMORY_KEY, readRoster, snapshotExpectedBase, writeRoster } from './state-store.mjs';
import {
    SUMMARY_RESPONSE_FORMAT,
    buildExistingEntities,
} from './summary-request.mjs';
import { prepareSummaryWrite, summarizeBatch } from './summary-service.mjs';
import { stripRecallTags } from './tag-codec.mjs';
import {
    applyHideReadback,
    classifyEntrySources,
    filterVisibleStoryMessages,
    markEntryStale,
    planHideRanges,
    planVisibilityScan,
} from './visibility.mjs';

const MODES = Object.freeze(['auto', 'backfill', 'retry']);
const EMBEDDED_SCHEMA_HEADER = '\n\n## 输出格式（JSON Schema）\n';

function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonNegativeInteger(value) {
    return Number.isInteger(value) && value >= 0;
}

function isPositiveInteger(value) {
    return Number.isInteger(value) && value >= 1;
}

async function callSafely(hook, ...args) {
    try {
        return await hook(...args);
    } catch {
        return undefined;
    }
}

function skippedResult(mode, skipped, extra = {}) {
    return {
        ok: true,
        mode,
        skipped,
        batchesRun: 0,
        batchesFailed: 0,
        failuresAdded: 0,
        remainingUnits: 0,
        entriesAdded: 0,
        entriesReplaced: 0,
        hiddenFailed: 0,
        ...extra,
    };
}

function sortedKey(messageids) {
    return [...messageids].sort((left, right) => left - right).join(',');
}

/**
 * Build the per-message views used everywhere in this module. A chat item may
 * already carry `hash`/`role`; otherwise identity comes from `mes`/`is_user`
 * via `buildSourceIdentity`, which hashes the recall-tag-stripped body.
 */
async function buildMessageViews(chat) {
    if (!Array.isArray(chat)) return { ok: false, reason: 'chat_invalid' };
    const views = [];
    for (let messageid = 0; messageid < chat.length; messageid += 1) {
        const item = chat[messageid];
        if (!isPlainObject(item)) return { ok: false, reason: `chat_${messageid}_invalid` };
        const rawText = typeof item.mes === 'string'
            ? item.mes
            : (typeof item.text === 'string' ? item.text : '');
        let text;
        try {
            text = stripRecallTags(rawText);
        } catch {
            return { ok: false, reason: `chat_${messageid}_text_invalid` };
        }
        const role = item.role === 'tool'
            ? 'tool'
            : (item.role === 'user' || item.role === 'assistant'
                ? item.role
                : (item.is_user === true ? 'user' : 'assistant'));
        let hash = typeof item.hash === 'string' && item.hash.length > 0 ? item.hash : null;
        if (hash === null) {
            const isUser = role === 'user';
            const built = await buildSourceIdentity({ messageid, text: rawText, isUser });
            if (!built.ok) return { ok: false, reason: built.reason };
            hash = built.source.hash;
        }
        const view = {
            messageid,
            text,
            hash,
            role,
            is_system: item.is_system === true,
        };
        if (item.extra !== undefined) view.extra = item.extra;
        views.push(view);
    }
    return { ok: true, views };
}

function countFor(counts, messageid) {
    if (counts instanceof Map) return counts.get(messageid);
    if (counts && typeof counts === 'object' && Object.hasOwn(counts, messageid)) {
        return counts[messageid];
    }
    return undefined;
}

function tokenForView(view, counts) {
    const value = countFor(counts, view.messageid);
    if (!isNonNegativeInteger(value)) return null;
    // A zero count for non-empty text is a counting failure (§5.6).
    if (value === 0 && view.text.length > 0) return null;
    return value;
}

function excludedMatches(excluded, messageid, hash) {
    return excluded.some((item) => isPlainObject(item)
        && item.messageid === messageid
        && item.hash === hash);
}

function configErrorFor(config, mode) {
    if (!isPlainObject(config)) return 'config_invalid';
    if (!isPositiveInteger(config.requestTokenBudget)) return 'requestTokenBudget_invalid';
    if (typeof config.prompt !== 'string' || config.prompt.trim().length === 0) return 'prompt_invalid';
    if (mode === 'auto') {
        if (!isPositiveInteger(config.contextTokenBudget)) return 'contextTokenBudget_invalid';
        if (typeof config.compressionTriggerRatio !== 'number'
            || !Number.isFinite(config.compressionTriggerRatio)
            || config.compressionTriggerRatio <= 0
            || config.compressionTriggerRatio > 1) {
            return 'compressionTriggerRatio_invalid';
        }
        if (!isPositiveInteger(config.compressionTargetTokens)) return 'compressionTargetTokens_invalid';
    }
    return null;
}

async function computeFixedRequestTokens(input, config, entries, structuredUnsupported) {
    if (typeof input.countRequestTokens !== 'function') {
        return { ok: false, reason: 'countRequestTokens_unavailable' };
    }
    const existingEntities = buildExistingEntities(entries);
    const payload = {};
    if (existingEntities.length > 0) payload.existing_entities = existingEntities;
    const profile = typeof input.profileText === 'string' ? input.profileText.trim() : '';
    if (profile.length > 0) payload.profile_baseline = profile;
    payload.messages = [];
    const systemContent = structuredUnsupported
        ? `${config.prompt}${EMBEDDED_SCHEMA_HEADER}${JSON.stringify(SUMMARY_EVENT_SCHEMA)}`
        : config.prompt;
    const request = {
        model: input.model,
        messages: [
            { role: 'system', content: systemContent },
            { role: 'user', content: JSON.stringify(payload) },
        ],
    };
    if (!structuredUnsupported) request.response_format = SUMMARY_RESPONSE_FORMAT;
    const result = await callSafely(input.countRequestTokens, request);
    if (result && result.status === 'ok' && isNonNegativeInteger(result.total)) {
        if (result.scope !== undefined && result.scope !== 'request') {
            return { ok: false, reason: 'count_invalid_response' };
        }
        if (result.source === 'gateway' || result.source === undefined) {
            return { ok: true, tokens: result.total };
        }
        return { ok: false, reason: 'count_source_invalid' };
    }
    return {
        ok: false,
        reason: result && typeof result.reason === 'string' ? result.reason : 'count_unavailable',
    };
}

function fixStaleEntries(entries, oldEntry, workingEntries) {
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

function sameJson(left, right) {
    if (left === right) return true;
    if (left === undefined || right === undefined) return left === right;
    try {
        return JSON.stringify(left) === JSON.stringify(right);
    } catch {
        return false;
    }
}

// Roster changes are not a whole-field diff: pending roster ops are applied to
// the latest draft only after the writer's expectedBase guard accepts it.
const MEMORY_FIELD_WRITERS = Object.freeze([
    ['entries', (metadata, value) => writeEntries(metadata, value)],
    ['excluded', (metadata, value) => writeExcluded(metadata, value)],
    ['failures', (metadata, value) => writeFailures(metadata, value)],
    ['lastCompression', (metadata, value) => writeLastCompression(metadata, value)],
    ['recall', (metadata, value) => writeRecall(metadata, value)],
    ['nextBatchId', (metadata, value) => writeNextBatchId(metadata, value)],
    ['epoch', (metadata, value) => writeMemoryEpoch(metadata, value)],
]);

async function hideEntries(chat, entries, hideRange, isCurrent) {
    const state = () => (typeof isCurrent === 'function' ? isCurrent() === true : true);
    for (const entry of entries) {
        if (!state()) return { aborted: true, entries: [], hiddenFailed: 0 };
        const ranges = planHideRanges(entry.sources.map((source) => source.messageid));
        if (!ranges.ok) continue;
        for (const range of ranges.ranges) {
            if (!state()) return { aborted: true, entries: [], hiddenFailed: 0 };
            try {
                await hideRange(range.start, range.end, false);
            } catch {
                // Readback below records the sources that stayed visible.
            }
            if (!state()) return { aborted: true, entries: [], hiddenFailed: 0 };
        }
    }
    if (!state()) return { aborted: true, entries: [], hiddenFailed: 0 };
    const readback = new Map();
    for (const entry of entries) {
        for (const source of entry.sources) {
            const message = Array.isArray(chat) ? chat[source.messageid] : undefined;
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
    return { entries: resultEntries, hiddenFailed };
}

function buildLastCompression(batchId, entries, snapshotById, currentById) {
    const messageids = [];
    for (const entry of entries) {
        for (const source of entry.sources) messageids.push(source.messageid);
    }
    if (messageids.length === 0) return null;
    const fromMessageid = Math.min(...messageids);
    const toMessageid = Math.max(...messageids);
    const boundary = snapshotById.get(toMessageid) ?? currentById.get(toMessageid);
    if (!boundary) return null;
    return {
        batchId,
        fromMessageid,
        toMessageid,
        endBoundaryHash: boundary.hash,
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

function applyRosterOpsToMetadata(metadata, ops) {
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

function pruneRecallForEntries(metadata, entries) {
    const recall = readRecall(metadata);
    if (!recall || !Array.isArray(recall.matches)) return { changed: false };
    const validIds = new Set(entries
        .filter((entry) => entry.status === 'ok')
        .map((entry) => entry.id));
    const matches = recall.matches.filter((match) => validIds.has(match.id));
    if (matches.length === recall.matches.length) return { changed: false };
    const next = { ...recall, matches };
    if (next.status === 'ready' && matches.length === 0) {
        next.status = 'empty';
        next.consumed = true;
    }
    const written = writeRecall(metadata, next);
    return { changed: written.ok };
}

/**
 * Compute the visibility repair plan without mutating `metadata` or calling
 * `hideRange` (`memory-retrieval.md` §2.1):
 * - relocated sources get their new `messageid`;
 * - crash/interrupted hides get `hiddenByMemory:true`;
 * - user-unhidden sources mark the entry stale and add excluded tombstones for
 *   every source; remaining plugin-hidden sources are returned as unhide plans;
 * - ambiguous entries are marked stale; missing entries are left untouched
 *   (deletion rollback is a separate flow).
 *
 * Callers commit the metadata patch first and only then execute the returned
 * unhide plan, so a failed metadata write never leaves floor side effects.
 *
 * @param {{
 *   metadata: object,
 *   chat: Array,
 *   isCurrent?: () => boolean,
 *   now?: number
 * }} input
 */
export async function planMemoryVisibility(input) {
    if (!isPlainObject(input)) return { ok: false, reason: 'input_invalid' };
    if (!isPlainObject(input.metadata)) return { ok: false, reason: 'metadata_invalid' };
    if (!Array.isArray(input.chat)) return { ok: false, reason: 'chat_invalid' };
    const state = () => {
        if (typeof input.isCurrent !== 'function') return true;
        try {
            return input.isCurrent() === true;
        } catch {
            return false;
        }
    };
    const stale = () => ({ ok: false, reason: 'context_changed' });
    if (!state()) return stale();
    const now = isNonNegativeInteger(input.now) ? input.now : Date.now();
    const containerRead = readMemoryContainer(input.metadata);
    if (!containerRead.ok) return { ok: false, reason: containerRead.reason };
    const entriesRead = readValidEntries(input.metadata);
    if (!entriesRead.ok) return { ok: false, reason: entriesRead.reason };
    const excludedRead = containerRead.memory === null
        ? { ok: true, excluded: [] }
        : readExcluded(input.metadata);
    if (!excludedRead.ok) return { ok: false, reason: excludedRead.reason };
    const viewsBuilt = await buildMessageViews(input.chat);
    if (!state()) return stale();
    if (!viewsBuilt.ok) return { ok: false, reason: viewsBuilt.reason };

    const plan = planVisibilityScan({ entries: entriesRead.entries, messages: viewsBuilt.views });
    if (!plan.ok) return { ok: false, reason: plan.reason };

    const relocatedById = new Map(plan.relocated.map((item) => [item.entryId, item.mapping]));
    const markHiddenById = new Map();
    for (const item of plan.markHiddenByMemory) {
        if (!markHiddenById.has(item.entryId)) markHiddenById.set(item.entryId, new Set());
        markHiddenById.get(item.entryId).add(item.messageid);
    }
    const staleById = new Map(plan.staleEntries.map((item) => [item.entryId, item.unhideMessageIds]));
    const ambiguousIds = new Set(plan.ambiguousEntryIds);

    const entries = entriesRead.entries.map((entry) => structuredClone(entry));
    const excluded = excludedRead.excluded.map((item) => (isPlainObject(item) ? structuredClone(item) : item));
    const staleEntryIds = [];
    const relocatedEntryIds = [];
    const markedHiddenIds = [];
    let excludedAdded = 0;
    let entriesChanged = false;
    let excludedChanged = false;

    for (let index = 0; index < entries.length; index += 1) {
        let entry = entries[index];
        let entryChanged = false;

        const mapping = relocatedById.get(entry.id);
        if (mapping) {
            entry = {
                ...entry,
                sources: entry.sources.map((source, sourceIndex) => ({
                    ...source,
                    messageid: mapping[sourceIndex],
                })),
            };
            entryChanged = true;
            relocatedEntryIds.push(entry.id);
        }

        const hiddenIds = markHiddenById.get(entry.id);
        if (hiddenIds && hiddenIds.size > 0) {
            let marked = false;
            entry = {
                ...entry,
                sources: entry.sources.map((source) => {
                    if (hiddenIds.has(source.messageid) && source.hiddenByMemory !== true) {
                        marked = true;
                        markedHiddenIds.push(source.messageid);
                        return { ...source, hiddenByMemory: true };
                    }
                    return source;
                }),
            };
            if (marked) entryChanged = true;
        }

        if (staleById.has(entry.id)) {
            const marked = markEntryStale(entry);
            if (!marked.ok) return { ok: false, reason: marked.reason };
            entry = marked.entry;
            entryChanged = true;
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
                    at: now,
                });
                excludedAdded += 1;
                excludedChanged = true;
            }
        } else if (ambiguousIds.has(entry.id)) {
            const marked = markEntryStale(entry);
            if (!marked.ok) return { ok: false, reason: marked.reason };
            entry = marked.entry;
            entryChanged = true;
            staleEntryIds.push(entry.id);
        }

        if (entryChanged) {
            entries[index] = entry;
            entriesChanged = true;
        }
    }

    return {
        ok: true,
        changed: entriesChanged || excludedChanged,
        entriesChanged,
        excludedChanged,
        entries,
        excluded,
        staleEntries: plan.staleEntries.map((item) => ({
            entryId: item.entryId,
            unhideMessageIds: Array.isArray(item.unhideMessageIds) ? [...item.unhideMessageIds] : [],
        })),
        staleEntryIds,
        relocatedEntryIds,
        markedHiddenIds,
        ambiguousEntryIds: [...plan.ambiguousEntryIds],
        missingEntryIds: [...plan.missingEntryIds],
        excludedAdded,
    };
}

/** Apply a pure visibility plan to `metadata` through the store writers. */
export function applyMemoryVisibilityPlan(metadata, plan) {
    if (!isPlainObject(metadata)) return { ok: false, reason: 'metadata_invalid' };
    if (!isPlainObject(plan) || plan.ok !== true) return { ok: false, reason: 'plan_invalid' };
    if (plan.entriesChanged) {
        const written = writeEntries(metadata, plan.entries);
        if (!written.ok) return { ok: false, reason: written.reason };
    }
    if (plan.excludedChanged) {
        const written = writeExcluded(metadata, plan.excluded);
        if (!written.ok) return { ok: false, reason: written.reason };
    }
    return { ok: true };
}

/**
 * Execute the unhide ranges planned by `planMemoryVisibility`. The caller must
 * only invoke this after the metadata patch was persisted successfully, and
 * `isCurrent` is checked before every hideRange call and after every await.
 */
export async function executeMemoryVisibilityPlan(plan, hideRange, isCurrent) {
    const state = () => {
        if (typeof isCurrent !== 'function') return true;
        try {
            return isCurrent() === true;
        } catch {
            return false;
        }
    };
    const result = {
        ok: true,
        aborted: false,
        unhiddenIds: [],
        unhideFailedIds: [],
        unhideChanged: false,
    };
    if (!isPlainObject(plan) || plan.ok !== true) {
        return { ...result, ok: false, reason: 'plan_invalid' };
    }
    const staleEntries = Array.isArray(plan.staleEntries) ? plan.staleEntries : [];
    for (const stale of staleEntries) {
        if (!isPlainObject(stale) || !Array.isArray(stale.unhideMessageIds)
            || stale.unhideMessageIds.length === 0) continue;
        const ranges = planHideRanges(stale.unhideMessageIds);
        if (!ranges.ok) continue;
        for (const range of ranges.ranges) {
            if (!state()) {
                return { ...result, ok: false, aborted: true, reason: 'context_changed' };
            }
            if (typeof hideRange !== 'function') {
                for (let id = range.start; id <= range.end; id += 1) result.unhideFailedIds.push(id);
                continue;
            }
            try {
                await hideRange(range.start, range.end, true);
                if (!state()) {
                    return { ...result, ok: false, aborted: true, reason: 'context_changed' };
                }
                for (let id = range.start; id <= range.end; id += 1) {
                    if (!result.unhiddenIds.includes(id)) result.unhiddenIds.push(id);
                }
                result.unhideChanged = true;
            } catch {
                for (let id = range.start; id <= range.end; id += 1) result.unhideFailedIds.push(id);
            }
        }
    }
    if (!state()) {
        return { ...result, ok: false, aborted: true, reason: 'context_changed' };
    }
    return result;
}

/**
 * Direct visibility scan helper for callers that own live metadata. It applies
 * the pure plan to `metadata` first, then executes unhide ranges with context
 * checks. Metadata-writer callers must use `planMemoryVisibility` plus
 * `applyMemoryVisibilityPlan` so hideRange never runs inside an apply callback.
 */
export async function scanMemoryVisibility(input) {
    const plan = await planMemoryVisibility(input);
    if (!plan.ok) return plan;
    const state = () => {
        if (typeof input.isCurrent !== 'function') return true;
        try {
            return input.isCurrent() === true;
        } catch {
            return false;
        }
    };
    if (!state()) return { ok: false, reason: 'context_changed' };
    const applied = applyMemoryVisibilityPlan(input.metadata, plan);
    if (!applied.ok) return { ok: false, reason: applied.reason };
    const effects = await executeMemoryVisibilityPlan(plan, input.hideRange, input.isCurrent);
    if (!effects.ok) return { ok: false, reason: effects.reason || 'context_changed' };
    return {
        ok: true,
        changed: plan.changed || effects.unhideChanged,
        staleEntryIds: [...plan.staleEntryIds],
        unhiddenIds: effects.unhiddenIds,
        relocatedEntryIds: [...plan.relocatedEntryIds],
        markedHiddenIds: [...plan.markedHiddenIds],
        ambiguousEntryIds: [...plan.ambiguousEntryIds],
        missingEntryIds: [...plan.missingEntryIds],
        excludedAdded: plan.excludedAdded,
        unhideFailedIds: effects.unhideFailedIds,
    };
}

/**
 * Run one compression round (at most `maxBatches`, default 5).
 *
 * Modes:
 * - `auto`: requires `config.enabled === true`, pauses on non-empty failures,
 *   gates on an exact next-request estimate, then uses `planCompression` to
 *   pick the compressible boundary. Stale unchanged events are included.
 * - `backfill`: ignores the trigger threshold, still pauses on failures and
 *   protects the newest floor; only uncovered floors are processed.
 * - `retry`: ignores the trigger threshold and the failure pause, processes
 *   stale events and uncovered floors, and never writes failures.
 *
 * @param {{
 *   metadata: object,
 *   chat: Array,
 *   config: object,
 *   model: string,
 *   profileText?: string,
 *   fixedTokens?: number,
 *   fixedTokensAccuracy?: string,
 *   recallReserve?: number,
 *   draftTokens?: number,
 *   draftTokensAccuracy?: string,
 *   now?: number,
 *   mode?: 'auto'|'backfill'|'retry',
 *   structuredCapability?: {unsupported: boolean},
 *   countMessageTokens: (messages: Array, options: {model: string, source: 'gateway'}) => object|Promise<object>,
 *   countRequestTokens?: (request: object) => object|Promise<object>,
 *   estimateNextRequestTokens?: (input: object) => object|Promise<object>,
 *   requestChat: (request: object, meta: object) => Promise<{ok: true, text: string}|{ok: false, kind: string}>,
 *   hideRange: (start: number, end: number, unhide: boolean) => Promise<void>|void,
 *   persist?: () => Promise<void>|void,
 *   maxBatches?: number
 * }} input
 */
export async function runCompressionFlow(input) {
    if (!isPlainObject(input)) return { ok: false, kind: 'input_invalid' };
    const mode = input.mode ?? 'auto';
    if (!MODES.includes(mode)) return { ok: false, kind: 'config_invalid', reason: 'mode_invalid' };
    if (!isPlainObject(input.metadata)) return { ok: false, kind: 'metadata_invalid' };
    if (!Array.isArray(input.chat)) return { ok: false, kind: 'chat_invalid' };
    if (!isPlainObject(input.config)) return { ok: false, kind: 'config_invalid', reason: 'config_invalid' };
    if (mode === 'auto' && input.config.enabled !== true) {
        return skippedResult('auto', 'disabled');
    }
    const configError = configErrorFor(input.config, mode);
    if (configError) return { ok: false, kind: 'config_invalid', reason: configError };
    if (typeof input.model !== 'string' || input.model.trim().length === 0) {
        return { ok: false, kind: 'model_invalid' };
    }
    if (typeof input.countMessageTokens !== 'function') {
        return { ok: false, kind: 'input_invalid', reason: 'countMessageTokens_invalid' };
    }
    if (typeof input.requestChat !== 'function') {
        return { ok: false, kind: 'input_invalid', reason: 'requestChat_invalid' };
    }
    if (typeof input.hideRange !== 'function') {
        return { ok: false, kind: 'input_invalid', reason: 'hideRange_invalid' };
    }
    if (mode === 'auto' && typeof input.estimateNextRequestTokens !== 'function') {
        return { ok: false, kind: 'input_invalid', reason: 'estimator_invalid' };
    }
    for (const key of ['fixedTokens', 'recallReserve', 'draftTokens']) {
        if (mode === 'auto') {
            if (!isNonNegativeInteger(input[key])) {
                return { ok: false, kind: 'input_invalid', reason: `${key}_invalid` };
            }
        } else if (input[key] !== undefined && !isNonNegativeInteger(input[key])) {
            return { ok: false, kind: 'input_invalid', reason: `${key}_invalid` };
        }
    }
    if (input.profileText !== undefined && typeof input.profileText !== 'string') {
        return { ok: false, kind: 'input_invalid', reason: 'profileText_invalid' };
    }
    const maxBatches = input.maxBatches ?? DEFAULT_MAX_COMPRESSION_BATCHES;
    if (!isPositiveInteger(maxBatches)) {
        return { ok: false, kind: 'input_invalid', reason: 'maxBatches_invalid' };
    }
    const now = isNonNegativeInteger(input.now) ? input.now : Date.now();
    const config = input.config;
    const liveState = typeof input.getLiveState === 'function' ? input.getLiveState : null;
    const frozen = {
        chatId: typeof input.chatId === 'string' && input.chatId.length > 0 ? input.chatId : null,
        epoch: isNonNegativeInteger(input.epoch) ? input.epoch : readMemoryEpoch(input.metadata),
        generation: input.chatGeneration === undefined ? null : input.chatGeneration,
        chat: input.chat,
    };
    // All planning works on a private metadata copy. The live metadata is the
    // fixed SillyTavern chat_metadata object and only the metadata route may
    // replace its namespaces, after the request succeeds for the same chat.
    let model;
    let persisted;
    let expectedBase;
    try {
        model = structuredClone(input.metadata);
        persisted = structuredClone(input.metadata);
        expectedBase = snapshotExpectedBase(persisted);
    } catch {
        expectedBase = null;
    }
    if (!expectedBase) {
        return { ok: false, kind: 'metadata_invalid', reason: 'metadata_invalid' };
    }

    function isContextCurrent() {
        if (readMemoryEpoch(input.metadata) !== frozen.epoch) return false;
        if (!liveState) return true;
        let live;
        try {
            live = liveState();
        } catch {
            return false;
        }
        if (!isPlainObject(live)) return false;
        if (frozen.chatId !== null && live.chatId !== frozen.chatId) return false;
        if (live.epoch !== frozen.epoch) return false;
        if (frozen.generation !== null && live.generation !== frozen.generation) return false;
        if (live.chat !== undefined && live.chat !== frozen.chat) return false;
        return true;
    }

    function abortContextChanged(extra = {}) {
        return {
            ok: false,
            kind: 'context_changed',
            mode,
            batchesRun: 0,
            batchesFailed: 0,
            failuresAdded: 0,
            remainingUnits: 0,
            entriesAdded: 0,
            entriesReplaced: 0,
            hiddenFailed: 0,
            ...extra,
        };
    }

    if (!isContextCurrent()) return abortContextChanged();

    const containerRead = readMemoryContainer(model);
    if (!containerRead.ok) return { ok: false, kind: 'metadata_invalid', reason: containerRead.reason };
    let hasMemory = containerRead.memory !== null;
    const failuresRead = hasMemory
        ? readFailures(model)
        : { ok: true, failures: [] };
    if (!failuresRead.ok) return { ok: false, kind: 'metadata_invalid', reason: failuresRead.reason };
    if ((mode === 'auto' || mode === 'backfill') && failuresRead.failures.length > 0) {
        return skippedResult(mode, 'paused');
    }
    const entriesRead = readValidEntries(model);
    if (!entriesRead.ok) return { ok: false, kind: 'metadata_invalid', reason: entriesRead.reason };
    const excludedRead = hasMemory
        ? readExcluded(model)
        : { ok: true, excluded: [] };
    if (!excludedRead.ok) return { ok: false, kind: 'metadata_invalid', reason: excludedRead.reason };
    const lastRead = readLastCompression(model);
    if (!lastRead.ok) return { ok: false, kind: 'metadata_invalid', reason: lastRead.reason };

    let workingEntries = entriesRead.entries.map((entry) => structuredClone(entry));
    const excluded = excludedRead.excluded.map((item) => (isPlainObject(item) ? structuredClone(item) : item));
    let lastCompression = lastRead.lastCompression;

    const viewsBuilt = await buildMessageViews(input.chat);
    if (!isContextCurrent()) return abortContextChanged();
    if (!viewsBuilt.ok) return { ok: false, kind: 'chat_invalid', reason: viewsBuilt.reason };
    const views = viewsBuilt.views;
    const viewsById = new Map(views.map((view) => [view.messageid, view]));

    const countResult = await callSafely(
        input.countMessageTokens,
        views,
        { model: input.model, source: 'auto' },
    );
    if (!isContextCurrent()) return abortContextChanged();
    if (!countResult || countResult.status !== 'ok'
        || countResult.scope !== 'message_text'
        || countResult.accuracy !== 'exact'
        || (countResult.source !== undefined && countResult.source !== 'local')
        || !countResult.counts) {
        return skippedResult(mode, 'count_unavailable');
    }

    const visibleFiltered = filterVisibleStoryMessages(views);
    if (!visibleFiltered.ok) return { ok: false, kind: 'chat_invalid', reason: visibleFiltered.reason };
    const visibleViews = visibleFiltered.messages;
    const visibleIds = new Set(visibleViews.map((view) => view.messageid));
    const visibleFloors = [];
    for (const view of visibleViews) {
        const tokens = tokenForView(view, countResult.counts);
        if (tokens === null) return skippedResult(mode, 'count_unavailable');
        visibleFloors.push({ messageid: view.messageid, tokens, view });
    }

    let compressSet = null;
    let effectiveDraftTokens = input.draftTokens;
    if (mode === 'auto') {
        if (!isPlainObject(input.fixedTokensMeta) || input.fixedTokensMeta.source !== 'actual') {
            return skippedResult(mode, 'count_unavailable');
        }
        const estimate = await callSafely(input.estimateNextRequestTokens, {
            fixedTokens: input.fixedTokens,
            fixedTokensMeta: input.fixedTokensMeta,
            fixedTokensAccuracy: input.fixedTokensAccuracy,
            messages: visibleViews,
            draft: input.draft === undefined ? null : input.draft,
            draftTokens: input.draftTokens,
            draftTokensAccuracy: input.draftTokensAccuracy,
            recallReserve: input.recallReserve,
            model: input.model,
            source: 'auto',
        });
        if (!isContextCurrent()) return abortContextChanged();
        if (!estimate || estimate.status !== 'ok'
            || !isPlainObject(estimate.componentAccuracy)
            || estimate.componentAccuracy.fixedTokens !== 'exact'
            || estimate.componentAccuracy.historyTokens !== 'exact') {
            return skippedResult(mode, 'count_unavailable');
        }
        if (estimate.componentSources !== undefined && !(
            isPlainObject(estimate.componentSources)
            && estimate.componentSources.fixedTokens === 'actual'
            && estimate.componentSources.historyTokens === 'local'
        )) {
            return skippedResult(mode, 'count_unavailable');
        }
        if (estimate.source !== undefined && estimate.source !== 'actual') {
            return skippedResult(mode, 'count_unavailable');
        }
        if (isPlainObject(estimate.breakdown)) {
            const draftFromEstimate = estimate.breakdown.draftTokens;
            if (isNonNegativeInteger(draftFromEstimate)) effectiveDraftTokens = draftFromEstimate;
            if (isNonNegativeInteger(estimate.breakdown.fixedTokens)
                && estimate.breakdown.fixedTokens !== input.fixedTokens) {
                return skippedResult(mode, 'count_unavailable');
            }
            if (isNonNegativeInteger(estimate.breakdown.historyTokens)
                && estimate.breakdown.historyTokens !== visibleFloors.reduce((sum, floor) => sum + floor.tokens, 0)) {
                return skippedResult(mode, 'count_unavailable');
            }
            if (isNonNegativeInteger(estimate.breakdown.recallReserve)
                && estimate.breakdown.recallReserve !== input.recallReserve) {
                return skippedResult(mode, 'count_unavailable');
            }
        }
        const trigger = config.contextTokenBudget * config.compressionTriggerRatio;
        const ownTotal = input.fixedTokens
            + visibleFloors.reduce((sum, floor) => sum + floor.tokens, 0)
            + input.recallReserve
            + effectiveDraftTokens;
        const total = isNonNegativeInteger(estimate.total) ? estimate.total : ownTotal;
        if (total < trigger) {
            return skippedResult(mode, 'below_threshold', { total, trigger });
        }
        const plan = planCompression({
            fixedTokens: input.fixedTokens,
            messages: visibleFloors.map(({ messageid, tokens }) => ({ messageid, tokens })),
            recallReserve: input.recallReserve,
            draftTokens: effectiveDraftTokens,
            contextTokenBudget: config.contextTokenBudget,
            compressionTriggerRatio: config.compressionTriggerRatio,
            compressionTargetTokens: config.compressionTargetTokens,
        });
        if (!plan.ok) return { ok: false, kind: 'config_invalid', reason: plan.reason };
        if (!plan.triggered) {
            return skippedResult(mode, 'below_threshold', { total: plan.total, trigger: plan.trigger });
        }
        compressSet = new Set(plan.compressMessageIds);
    }

    const includeStale = mode === 'auto' || mode === 'retry';
    const staleUnits = [];
    const staleEntriesByKey = new Map();
    if (includeStale) {
        for (const entry of workingEntries) {
            if (entry.status !== 'stale') continue;
            const classified = classifyEntrySources(entry, views);
            if (!classified.ok || classified.kind !== 'unchanged') continue;
            if (entry.sources.some((source) => !visibleIds.has(source.messageid))) continue;
            if (entry.sources.some((source) => excludedMatches(excluded, source.messageid, source.hash))) {
                continue;
            }
            let tokens = 0;
            let countsOk = true;
            for (const source of entry.sources) {
                const view = viewsById.get(source.messageid);
                const count = view ? tokenForView(view, countResult.counts) : null;
                if (count === null) {
                    countsOk = false;
                    break;
                }
                tokens += count;
            }
            if (!countsOk) return skippedResult(mode, 'count_unavailable');
            const messageids = entry.sources.map((source) => source.messageid);
            staleUnits.push({ kind: 'stale', messageids, tokens });
            const key = sortedKey(messageids);
            if (!staleEntriesByKey.has(key)) staleEntriesByKey.set(key, []);
            staleEntriesByKey.get(key).push(entry);
        }
    }

    const covered = new Set();
    const blockedNonOk = new Set();
    for (const entry of workingEntries) {
        for (const source of entry.sources) {
            if (entry.status === 'ok') covered.add(source.messageid);
            else blockedNonOk.add(source.messageid);
        }
    }
    const floorUnits = [];
    for (const floor of visibleFloors) {
        const view = viewsById.get(floor.messageid);
        if (!view) continue;
        if (covered.has(floor.messageid) || blockedNonOk.has(floor.messageid)) continue;
        if (excludedMatches(excluded, floor.messageid, view.hash)) continue;
        if (mode === 'auto' && compressSet && !compressSet.has(floor.messageid)) continue;
        floorUnits.push({ kind: 'floor', messageid: floor.messageid, tokens: floor.tokens });
    }

    const latestVisibleId = visibleFloors.length > 0
        ? visibleFloors[visibleFloors.length - 1].messageid
        : null;
    const protectedMessageIds = latestVisibleId === null ? [] : [latestVisibleId];
    const ordered = orderCompressionCandidates({
        staleEvents: staleUnits,
        floors: floorUnits,
        protectedMessageIds,
    });
    if (!ordered.ok) return { ok: false, kind: 'config_invalid', reason: ordered.reason };

    let structuredUnsupported = input.structuredCapability?.unsupported === true;
    let fixedRequestTokens = 0;
    if (ordered.units.length > 0) {
        if (!isContextCurrent()) return abortContextChanged();
        const computedFixed = await computeFixedRequestTokens(
            input,
            config,
            workingEntries,
            structuredUnsupported,
        );
        if (!isContextCurrent()) return abortContextChanged();
        if (!computedFixed.ok) {
            return skippedResult(mode, 'count_unavailable', { reason: computedFixed.reason });
        }
        fixedRequestTokens = computedFixed.tokens;
    }
    const batchesPlan = planCompressionBatches({
        units: ordered.units,
        requestTokenBudget: config.requestTokenBudget,
        fixedRequestTokens,
        outputReserveTokens: DEFAULT_OUTPUT_RESERVE_TOKENS,
        maxBatches,
    });
    if (!batchesPlan.ok) {
        return { ok: false, kind: 'config_invalid', reason: batchesPlan.reason };
    }

    const stats = {
        batchesRun: 0,
        batchesFailed: 0,
        failuresAdded: 0,
        entriesAdded: 0,
        entriesReplaced: 0,
        hiddenFailed: 0,
        unresolvedEntries: 0,
        batchesDiscarded: 0,
        batchesPlanned: batchesPlan.batches.length,
        skippedUnits: batchesPlan.skipped.length,
        structuredUnsupported,
    };
    let mutated = false;
    let persistFailed = false;
    let pendingRosterOps = [];
    let appliedRosterCharacters = null;

    const buildPersistOperation = () => {
        const modelMemory = isPlainObject(model[MEMORY_KEY]) ? model[MEMORY_KEY] : null;
        const baseMemory = isPlainObject(persisted[MEMORY_KEY]) ? persisted[MEMORY_KEY] : null;
        const changes = [];
        if (modelMemory) {
            for (const [field, writer] of MEMORY_FIELD_WRITERS) {
                const after = modelMemory[field];
                if (after === undefined) continue;
                const before = baseMemory ? baseMemory[field] : undefined;
                if (!sameJson(before, after)) {
                    changes.push([writer, structuredClone(after)]);
                }
            }
        }
        const rosterOps = pendingRosterOps.map((op) => structuredClone(op));
        appliedRosterCharacters = null;
        return {
            namespaces: [MEMORY_KEY],
            expectedBase: structuredClone(expectedBase),
            apply(draft) {
                let changed = false;
                for (const [writer, value] of changes) {
                    const written = writer(draft, value);
                    if (!written || written.ok !== true) {
                        return { ok: false, reason: written && written.reason ? written.reason : 'metadata_write_failed' };
                    }
                    changed = true;
                }
                let rosterChanged = false;
                if (rosterOps.length > 0) {
                    const rosterResult = applyRosterOpsToMetadata(draft, rosterOps);
                    if (!rosterResult.ok) {
                        return { ok: false, reason: rosterResult.reason || 'metadata_write_failed' };
                    }
                    rosterChanged = rosterResult.changed === true;
                    if (rosterChanged) {
                        const read = readRoster(draft);
                        if (read.ok) appliedRosterCharacters = structuredClone(read.characters);
                    }
                }
                if (!changed && !rosterChanged) return { ok: true, skipWrite: true };
                return { ok: true };
            },
        };
    };

    const acceptPersistedModel = () => {
        if (appliedRosterCharacters !== null) {
            if (!isPlainObject(model[MEMORY_KEY])) model[MEMORY_KEY] = {};
            const written = writeRoster(model, appliedRosterCharacters);
            if (!written.ok) return false;
        }
        pendingRosterOps = [];
        persisted = structuredClone(model);
        const nextBase = snapshotExpectedBase(persisted);
        if (!nextBase) return false;
        expectedBase = nextBase;
        return true;
    };

    const persistModel = async () => {
        if (typeof input.persist !== 'function') {
            return { ok: false, stale: false, reason: 'persist_unavailable' };
        }
        if (!isContextCurrent()) return { ok: false, stale: true, reason: 'context_changed' };
        let result;
        try {
            result = await input.persist(buildPersistOperation());
        } catch {
            return {
                ok: false,
                stale: !isContextCurrent(),
                reason: 'metadata_write_failed',
            };
        }
        if (isPlainObject(result)) {
            if (result.ok === true) {
                if (!acceptPersistedModel()) {
                    return { ok: false, stale: false, reason: 'metadata_invalid' };
                }
                if (!isContextCurrent()) return { ok: false, stale: true, reason: 'context_changed' };
                return { ok: true, applied: result.applied === true, skipped: result.skipped === true };
            }
            if (result.discarded === true || result.reason === 'context_changed') {
                return { ok: false, stale: true, reason: 'context_changed' };
            }
            return {
                ok: false,
                stale: !isContextCurrent(),
                reason: typeof result.reason === 'string' ? result.reason : 'metadata_write_failed',
            };
        }
        if (result === false) {
            return { ok: false, stale: !isContextCurrent(), reason: 'metadata_write_failed' };
        }
        // A legacy void persist is only a success when it did not return false.
        if (!acceptPersistedModel()) {
            return { ok: false, stale: false, reason: 'metadata_invalid' };
        }
        if (!isContextCurrent()) return { ok: false, stale: true, reason: 'context_changed' };
        return { ok: true, applied: true };
    };

    const flushPersist = async () => {
        if (!mutated || typeof input.persist !== 'function') return true;
        if (!isContextCurrent()) return false;
        const result = await persistModel();
        if (!result.ok) {
            persistFailed = true;
        } else {
            mutated = false;
        }
        return true;
    };
    const resultFields = () => ({
        ...stats,
        structuredUnsupported,
        remainingUnits: batchesPlan.remaining.length,
    });
    const abortStopped = (extra = {}) => abortContextChanged({ ...resultFields(), ...extra });
    const failFlow = async (kind, extra = {}) => {
        if (!isContextCurrent()) return abortStopped();
        const flushed = await flushPersist();
        if (!flushed) return abortStopped();
        return {
            ok: false,
            kind,
            mode,
            ...resultFields(),
            ...(persistFailed ? { persistFailed: true } : {}),
            ...extra,
        };
    };
    const countUnresolvedEntries = (entries) => entries.filter((entry) => (
        entry && entry.status === 'ok' && Array.isArray(entry.sources)
        && entry.sources.some((source) => source.hiddenByMemory !== true)
    )).length;
    const persistStaged = async () => {
        if (!isContextCurrent()) return { ok: false, stale: true };
        if (typeof input.persist !== 'function') return { ok: false, stale: false };
        const result = await persistModel();
        if (!result.ok) {
            return {
                ok: false,
                stale: result.stale === true || !isContextCurrent(),
                reason: result.reason,
            };
        }
        mutated = false;
        return { ok: true };
    };
    const recordAutoFailure = (failureKind, batchIndex, staleEntry, snapshotFloors) => {
        if (mode !== 'auto') return {};
        // memory-store's recordFailure expects the container to exist; create
        // it through the store before appending when this is the chat's first
        // memory write.
        if (!hasMemory) {
            const initialized = writeFailures(model, []);
            if (!initialized.ok) return {};
            hasMemory = true;
            mutated = true;
        }
        const failureId = `${staleEntry ? staleEntry.batchId : `auto-${batchIndex + 1}`}-${now}`;
        const recorded = recordFailure(model, {
            id: failureId,
            at: now,
            kind: failureKind,
            messageids: snapshotFloors.map((floor) => floor.messageid),
            hashes: snapshotFloors.map((floor) => floor.hash),
        });
        if (!recorded.ok) return {};
        stats.failuresAdded += 1;
        mutated = true;
        return { failureId };
    };

    for (let batchIndex = 0; batchIndex < batchesPlan.batches.length; batchIndex += 1) {
        if (!isContextCurrent()) return abortStopped();
        const batch = batchesPlan.batches[batchIndex];
        const isStale = batch.units.length === 1 && batch.units[0].kind === 'stale';
        let staleEntry = null;
        if (isStale) {
            const list = staleEntriesByKey.get(sortedKey(batch.units[0].messageids));
            staleEntry = list && list.length > 0 ? list.shift() : null;
            if (!staleEntry) {
                stats.batchesDiscarded += 1;
                continue;
            }
        }

        const batchIds = [...new Set(batch.messageids)].sort((left, right) => left - right);
        const snapshotFloors = [];
        let snapshotOk = true;
        for (const messageid of batchIds) {
            const view = viewsById.get(messageid);
            if (!view) {
                snapshotOk = false;
                break;
            }
            snapshotFloors.push({
                messageid,
                role: view.role,
                text: view.text,
                hash: view.hash,
                is_system: view.is_system,
            });
        }
        if (!snapshotOk) {
            stats.batchesDiscarded += 1;
            continue;
        }

        let summary;
        try {
            summary = await summarizeBatch({
                floors: snapshotFloors.map(({ messageid, role, text, hash }) => ({
                    messageid, role, text, hash,
                })),
                entries: workingEntries,
                config,
                profileText: input.profileText,
                model: input.model,
                structuredSupported: !structuredUnsupported,
                countRequestTokens: input.countRequestTokens,
                requestChat: input.requestChat,
            });
        } catch {
            summary = { ok: false, kind: 'request_failed' };
        }

        if (!isContextCurrent()) return abortStopped();
        if (!summary.ok) {
            const failureKind = summary.kind === 'invalid_output' ? 'invalid_output' : 'request_failed';
            stats.batchesFailed += 1;
            const failure = recordAutoFailure(failureKind, batchIndex, staleEntry, snapshotFloors);
            await flushPersist();
            return {
                ok: false,
                kind: failureKind,
                mode,
                ...resultFields(),
                cause: summary.kind,
                ...(persistFailed ? { persistFailed: true } : {}),
                ...failure,
            };
        }

        if (summary.fallbackUsed === true) {
            structuredUnsupported = true;
            stats.structuredUnsupported = true;
            if (isPlainObject(input.structuredCapability)) {
                try {
                    input.structuredCapability.unsupported = true;
                } catch {
                    // A frozen capability object still leaves the local flag set.
                }
            }
        }

        // Writeback snapshot check: any source whose current hash/role differs
        // discards that whole event without a failure record.
        const currentBuilt = await buildMessageViews(input.chat);
        if (!isContextCurrent()) return abortStopped();
        if (!currentBuilt.ok) {
            stats.batchesDiscarded += 1;
            continue;
        }
        const currentById = new Map(currentBuilt.views.map((view) => [view.messageid, view]));
        const snapshotById = new Map(snapshotFloors.map((floor) => [floor.messageid, floor]));
        const keptEvents = [];
        for (const event of summary.events) {
            let unchanged = true;
            for (const messageid of event.messageids) {
                const snapshot = snapshotById.get(messageid);
                const current = currentById.get(messageid);
                if (!snapshot || !current
                    || current.hash !== snapshot.hash
                    || current.role !== snapshot.role) {
                    unchanged = false;
                    break;
                }
            }
            if (unchanged) keptEvents.push(event);
        }
        if (keptEvents.length === 0) {
            stats.batchesDiscarded += 1;
            continue;
        }
        const keptIds = new Set();
        for (const event of keptEvents) {
            for (const messageid of event.messageids) keptIds.add(messageid);
        }
        const keptFloors = snapshotFloors
            .filter((floor) => keptIds.has(floor.messageid))
            .sort((left, right) => left.messageid - right.messageid);

        let batchId;
        if (isStale) {
            batchId = staleEntry.batchId;
        } else {
            if (!isContextCurrent()) return abortStopped();
            const allocated = allocateBatchId(model);
            if (!allocated.ok) return failFlow('metadata_invalid', { reason: allocated.reason });
            mutated = true;
            batchId = allocated.batchId;
        }

        if (!isContextCurrent()) return abortStopped();
        const prepared = prepareSummaryWrite({ events: keptEvents, floors: keptFloors, batchId });
        if (!prepared.ok) {
            stats.batchesFailed += 1;
            const failure = recordAutoFailure('invalid_output', batchIndex, staleEntry, keptFloors);
            await flushPersist();
            return {
                ok: false,
                kind: 'invalid_output',
                mode,
                ...resultFields(),
                cause: prepared.reason,
                ...(persistFailed ? { persistFailed: true } : {}),
                ...failure,
            };
        }

        let newEntries = prepared.entries;
        if (isStale) {
            const fixed = fixStaleEntries(newEntries, staleEntry, workingEntries);
            if (!fixed.ok) {
                stats.batchesFailed += 1;
                const failure = recordAutoFailure('invalid_output', batchIndex, staleEntry, keptFloors);
                await flushPersist();
                return {
                    ok: false,
                    kind: 'invalid_output',
                    mode,
                    ...resultFields(),
                    cause: fixed.reason,
                    ...(persistFailed ? { persistFailed: true } : {}),
                    ...failure,
                };
            }
            newEntries = fixed.entries;
        }

        if (!isContextCurrent()) return abortStopped();
        const falseEntries = newEntries.map((entry) => ({
            ...entry,
            status: 'ok',
            sources: entry.sources.map((source) => ({
                ...source,
                hiddenByMemory: false,
            })),
        }));
        const mergeIntoWorking = (base, replacement) => {
            if (!isStale) return [...base, ...replacement];
            const next = base.slice();
            const index = next.findIndex((entry) => entry.id === staleEntry.id);
            if (index >= 0) next.splice(index, 1, ...replacement);
            else next.push(...replacement);
            return next;
        };
        const previousWorking = workingEntries;
        const falseCandidate = mergeIntoWorking(previousWorking, falseEntries);
        const falseWritten = writeEntries(model, falseCandidate);
        if (!falseWritten.ok) {
            return failFlow('metadata_invalid', { reason: falseWritten.reason });
        }
        mutated = true;
        const falsePersist = await persistStaged();
        if (!falsePersist.ok) {
            // First write failed: never call hideRange without a persisted
            // false Entry. The live metadata is left at its last accepted state.
            if (falsePersist.stale || !isContextCurrent()) {
                workingEntries = falseCandidate;
                mutated = false;
                stats.unresolvedEntries = countUnresolvedEntries(falseCandidate);
                return abortStopped({
                    pauseReason: 'unresolved_false_entry_context_changed',
                    unresolvedEntries: stats.unresolvedEntries,
                });
            }
            workingEntries = previousWorking;
            mutated = false;
            persistFailed = true;
            stats.batchesFailed += 1;
            return {
                ok: false,
                kind: 'metadata_write_failed',
                mode,
                ...resultFields(),
                reason: 'entry_false_persist_failed',
                persistFailed: true,
                pauseReason: 'entry_false_write_failed',
            };
        }
        if (!isContextCurrent()) {
            workingEntries = falseCandidate;
            stats.unresolvedEntries = countUnresolvedEntries(falseCandidate);
            return abortStopped({
                pauseReason: 'unresolved_false_entry_context_changed',
                unresolvedEntries: stats.unresolvedEntries,
            });
        }
        mutated = false;
        workingEntries = falseCandidate;
        if (isStale) {
            stats.entriesReplaced += 1;
            if (falseEntries.length > 1) stats.entriesAdded += falseEntries.length - 1;
        } else {
            stats.entriesAdded += falseEntries.length;
        }

        const hidden = await hideEntries(input.chat, falseEntries, input.hideRange, isContextCurrent);
        if (hidden.aborted || !isContextCurrent()) {
            // The persisted false Entry already covers every source; never
            // unhide by old messageid ranges after stale/chat switch.
            stats.hiddenFailed += hidden.hiddenFailed || 0;
            stats.unresolvedEntries += countUnresolvedEntries(falseCandidate);
            return abortStopped({
                pauseReason: 'unresolved_false_entry_context_changed',
                unresolvedEntries: stats.unresolvedEntries,
            });
        }
        stats.hiddenFailed += hidden.hiddenFailed;
        const hiddenEntries = hidden.entries;
        const unresolvedEntries = hiddenEntries.filter((entry) => (
            !entry.sources.every((source) => source.hiddenByMemory === true)
        ));
        if (unresolvedEntries.length > 0) {
            // Strict v0.8 contract: the persisted false Entry (status ok,
            // every source hiddenByMemory:false) is kept as-is. Never unhide
            // floors or mark it stale here; the panel retries hiding from
            // this Entry without re-running model extraction.
            workingEntries = falseCandidate;
            mutated = false;
            stats.unresolvedEntries = countUnresolvedEntries(falseCandidate);
            stats.batchesRun += 1;
            return {
                ok: true,
                mode,
                ...resultFields(),
                pauseReason: 'unresolved_false_entry_retry_hide',
                unresolvedEntries: stats.unresolvedEntries,
            };
        }

        if (!isContextCurrent()) {
            stats.unresolvedEntries += falseEntries.length;
            return abortStopped({
                pauseReason: 'unresolved_false_entry_context_changed',
                unresolvedEntries: countUnresolvedEntries(falseCandidate),
            });
        }
        const hiddenCandidate = mergeIntoWorking(previousWorking, hiddenEntries);
        const trueWritten = writeEntries(model, hiddenCandidate);
        if (!trueWritten.ok) {
            workingEntries = falseCandidate;
            stats.unresolvedEntries += falseEntries.length;
            mutated = false;
            return failFlow('metadata_invalid', {
                reason: trueWritten.reason,
                pauseReason: 'unresolved_false_entry_write_failed',
                unresolvedEntries: stats.unresolvedEntries,
            });
        }
        mutated = true;
        const truePersist = await persistStaged();
        if (!truePersist.ok) {
            // The live metadata stays at the last accepted false Entry.
            if (truePersist.stale || !isContextCurrent()) {
                workingEntries = hiddenCandidate;
                mutated = false;
                stats.unresolvedEntries += falseEntries.length;
                return abortStopped({
                    pauseReason: 'compression_write_context_changed',
                    unresolvedEntries: stats.unresolvedEntries,
                });
            }
            workingEntries = falseCandidate;
            mutated = false;
            stats.unresolvedEntries += falseEntries.length;
            persistFailed = true;
            return {
                ok: false,
                kind: 'metadata_write_failed',
                mode,
                ...resultFields(),
                reason: 'entry_true_persist_failed',
                persistFailed: true,
                pauseReason: 'unresolved_false_entry_visibility_repair',
                unresolvedEntries: stats.unresolvedEntries,
            };
        }
        if (!isContextCurrent()) {
            // Do not restore old entries after the target changed.
            workingEntries = hiddenCandidate;
            mutated = false;
            stats.unresolvedEntries += falseEntries.length;
            return abortStopped({
                pauseReason: 'compression_write_context_changed',
                unresolvedEntries: stats.unresolvedEntries,
            });
        }
        mutated = false;
        workingEntries = hiddenCandidate;

        const finalEntries = hiddenEntries;
        const allHidden = finalEntries.every((entry) => (
            entry.sources.every((source) => source.hiddenByMemory === true)
        ));
        if (allHidden) {
            const candidate = buildLastCompression(batchId, finalEntries, snapshotById, currentById);
            if (candidate && isLaterCompression(candidate, lastCompression)) {
                if (!isContextCurrent()) return abortStopped();
                const written = writeLastCompression(model, candidate);
                if (written.ok) {
                    lastCompression = candidate;
                    mutated = true;
                }
            }
        }

        if (Array.isArray(prepared.rosterOps) && prepared.rosterOps.length > 0) {
            if (!isContextCurrent()) return abortStopped();
            pendingRosterOps.push(...prepared.rosterOps.map((op) => structuredClone(op)));
            mutated = true;
        }

        if (!isContextCurrent()) return abortStopped();
        const pruned = pruneRecallForEntries(model, workingEntries);
        if (pruned.changed) mutated = true;

        if (mutated) {
            const postPersist = await persistStaged();
            if (!postPersist.ok) {
                if (postPersist.stale || !isContextCurrent()) return abortStopped();
                persistFailed = true;
                stats.unresolvedEntries = countUnresolvedEntries(workingEntries);
                return {
                    ok: false,
                    kind: 'metadata_write_failed',
                    mode,
                    ...resultFields(),
                    reason: 'post_hide_metadata_persist_failed',
                    persistFailed: true,
                    ...(stats.unresolvedEntries > 0 ? {
                        pauseReason: 'unresolved_false_entry_visibility_repair',
                        unresolvedEntries: stats.unresolvedEntries,
                    } : {}),
                };
            }
            if (!isContextCurrent()) return abortStopped();
            mutated = false;
        }

        stats.batchesRun += 1;
    }

    if (!(await flushPersist())) return abortStopped();
    if (!isContextCurrent()) return abortStopped();
    const unresolved = countUnresolvedEntries(workingEntries);
    if (unresolved > 0) stats.unresolvedEntries = unresolved;
    const pauseReason = unresolved > 0 ? 'unresolved_false_entry_retry_hide' : null;
    return {
        ok: true,
        mode,
        ...resultFields(),
        ...(pauseReason ? {
            pauseReason,
            unresolvedEntries: stats.unresolvedEntries,
        } : {}),
        ...(persistFailed ? { persistFailed: true } : {}),
    };
}
