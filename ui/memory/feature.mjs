/**
 * Wiring of the memory runtime, injection providers, recall search and
 * compression flow to live SillyTavern state. All ST access comes through the
 * injected adapter/context functions; nothing here touches browser storage,
 * keys or raw credentials.
 */

import { createMemoryRuntime } from './runtime.mjs';
import { stripRecallTags } from './tag-codec.mjs';
import { buildSourceIdentity } from './source-identity.mjs';
import { renderRosterLines } from './roster.mjs';
import { readProfile } from './profile.mjs';
import { readRoster, readSummaryConfig, readRequestTokenBudget } from './state-store.mjs';
import { buildStateBlocks } from './state-injection.mjs';
import {
    readMemoryEpoch,
    readRecall,
    writeRecall,
    readValidEntries,
    readExcluded,
    writeExcluded,
    writeEntries,
    readFailures,
    writeFailures,
    readLastCompression,
    writeLastCompression,
    bumpMemoryEpoch,
} from './memory-store.mjs';
import {
    classifyEntrySources,
    filterVisibleStoryMessages,
    markEntryStale,
} from './visibility.mjs';
import { buildRecallBlockFromPlan } from './recall-block.mjs';
import { runRecallSearch } from './recall-search.mjs';
import {
    canDispatch,
    createDispatch,
    invalidateRecall,
    reconcileRecallAfterRollback,
    settleSearchResult,
} from './recall.mjs';
import { validateEntry } from './entry-schema.mjs';
import { bytesTokenCount } from '../token/estimator.mjs';
import { scanMemoryVisibility, runCompressionFlow } from './compression-flow.mjs';

const DEFAULT_MAX_INJECT_MESSAGES = 16;
const DEFAULT_MAX_INJECT_TOKENS = 24000;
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

function messageRole(message) {
    return message && message.is_user === true ? 'user' : 'assistant';
}

async function buildMessageViews(chat) {
    const views = [];
    for (let messageid = 0; messageid < chat.length; messageid += 1) {
        const message = chat[messageid];
        const text = isPlainObject(message) && typeof message.mes === 'string' ? message.mes : '';
        const identity = await buildSourceIdentity({
            messageid,
            text,
            isUser: isPlainObject(message) && message.is_user === true,
        });
        if (!identity.ok) return null;
        views.push({
            messageid,
            hash: identity.source.hash,
            role: identity.source.role,
            is_system: isPlainObject(message) && message.is_system === true,
        });
    }
    return views;
}

// Trigger message is the latest visible user message; include the two visible
// story floors before it (ascending). Never include hidden floors.
export function buildRecallSnapshot(chat) {
    const filtered = filterVisibleStoryMessages(chat);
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

function admittedInjectionCount(count) {
    if (!isPlainObject(count) || count.status !== 'ok') return false;
    if (!Number.isInteger(count.total) || count.total < 0) return false;
    if (count.accuracy === 'exact') return true;
    return count.accuracy === 'approx' && count.bound === 'upper';
}

/**
 * @param {{
 *   st: object,                      // createStAdapter() result
 *   getMetadata: () => object|null,
 *   getExtensionSettings: () => object|null,
 *   saveMetadata: () => Promise,
 *   saveChat?: () => Promise,
 *   hooks: object,                   // createMemoryRequestHooks() result
 *   currentModel: () => (string|null),
 *   generate?: (body: object) => Promise<object>,
 *   hideRange?: (start: number, end: number, unhide: boolean) => Promise<void>|void,
 *   getFixedTokens?: () => {tokens: number, accuracy: string},
 *   getRecallReserve?: () => number,
 *   getDraft?: () => string,
 *   now?: () => number,
 *   onChange?: () => void,
 * }} deps
 */
export function createMemoryFeature(deps) {
    if (!isPlainObject(deps) || !isPlainObject(deps.st) || !isPlainObject(deps.hooks)) {
        throw new TypeError('deps.st and deps.hooks are required');
    }
    const now = typeof deps.now === 'function' ? deps.now : () => Date.now();
    const onChange = typeof deps.onChange === 'function' ? deps.onChange : () => {};
    const metadata = () => (typeof deps.getMetadata === 'function' ? deps.getMetadata() : null);
    const extensionSettings = () => (
        typeof deps.getExtensionSettings === 'function' ? deps.getExtensionSettings() : null
    );

    const structuredCapability = { unsupported: false };
    let pendingSearches = 0;
    let compressionInFlight = null;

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

    async function countMessagesGateway(messages, model) {
        return deps.hooks.estimator.countMessageTokens(messages, { model, source: 'gateway' });
    }

    function draftTokenReserve() {
        const draft = typeof deps.getDraft === 'function' ? deps.getDraft() : '';
        if (typeof draft !== 'string' || draft.length === 0) return 512;
        return bytesTokenCount(draft);
    }

    async function scanBeforeCompression(md, chat) {
        try {
            const scanned = await scanMemoryVisibility({ metadata: md, chat, hideRange, now: now() });
            if (scanned && scanned.ok && scanned.changed) {
                await safeSave(deps.saveMetadata);
                if (typeof deps.saveChat === 'function') await safeSave(deps.saveChat);
            }
            return scanned;
        } catch {
            return null;
        }
    }

    function summaryLimits(md) {
        const read = readSummaryConfig(md);
        if (read.ok && read.config !== null) {
            return {
                maxInjectMessages: read.config.maxInjectMessages,
                maxInjectTokens: read.config.maxInjectTokens,
            };
        }
        return { maxInjectMessages: DEFAULT_MAX_INJECT_MESSAGES, maxInjectTokens: DEFAULT_MAX_INJECT_TOKENS };
    }

    async function buildRecallBlock({ chat, recall, epoch }) {
        const md = metadata();
        if (!md || !recall || !Array.isArray(chat)) return { block: null };
        try {
            const scanned = await scanMemoryVisibility({
                metadata: md,
                chat,
                hideRange,
                now: now(),
            });
            if (scanned && scanned.ok && scanned.changed) {
                await safeSave(deps.saveMetadata);
                if (typeof deps.saveChat === 'function') await safeSave(deps.saveChat);
            }
        } catch {
            // Visibility repair is best effort; injection still re-checks identities.
        }
        const model = currentModel();
        if (!model) return { block: null };
        const entriesRead = readValidEntries(md);
        if (!entriesRead.ok) return { block: null };
        const views = await buildMessageViews(chat);
        if (!views) return { block: null };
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
        if (events.length === 0) return { block: null };

        // Precompute the candidate neighbor floors around source messageids:
        // only floors hidden by the memory module and covered by a valid entry.
        const coveredHidden = new Set();
        for (const entry of entriesRead.entries) {
            if (entry.status !== 'ok') continue;
            for (const source of entry.sources) {
                if (source.hiddenByMemory === true) coveredHidden.add(source.messageid);
            }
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

        // Count every text through memory-1. The injection gate requires exact
        // (or an explicitly upper-bounded approx); `rough` cannot admit.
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
        const counts = await countMessagesGateway(viewsForCount, model);
        if (!admittedInjectionCount(counts) || counts.scope !== 'message_text') return { block: null };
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
            if (!valid || summaryTokens === null) return { block: null };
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
            if (tokens === null) return { block: null };
            neighbors.push({ messageid, tokens, eligible: true, text });
        }

        const limits = summaryLimits(md);
        const built = buildRecallBlockFromPlan({
            events: plannedEvents,
            neighbors,
            maxInjectMessages: limits.maxInjectMessages,
            maxInjectTokens: limits.maxInjectTokens,
        });
        if (!built.ok) return { block: null };
        return { block: built.block };
    }

    async function runSearch({ chat, chatId, epoch, requestId }) {
        const settle = async (matches) => {
            const md = metadata();
            if (!md) return;
            const current = readRecall(md);
            const settled = settleSearchResult(current, { requestId, epoch, matches });
            if (!settled.applied) return;
            writeRecall(md, settled.recall);
            await safeSave(deps.saveMetadata);
            onChange();
        };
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
                if (!isPlainObject(view)) return { status: 'unavailable', reason: 'request_invalid' };
                const { model: viewModel, ...request } = view;
                return deps.hooks.estimator.countRequestTokens(request, {
                    model: typeof viewModel === 'string' && viewModel.length > 0 ? viewModel : model,
                    source: 'gateway',
                });
            };
            const callModel = async ({ messages, tools, tool_choice }) => {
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
        const md = metadata();
        if (!md) return;
        const recall = readRecall(md);
        if (!canDispatch(recall)) return;
        const requestId = randomRequestId();
        const searching = createDispatch(requestId, epoch);
        if (!searching) return;
        const budget = readRequestTokenBudget(md);
        if (!Number.isInteger(budget) || budget < 1) {
            // No request budget: do not dispatch, close as empty + consumed.
            writeRecall(md, {
                status: 'empty', requestId, epoch, matches: [], consumed: true,
            });
            await safeSave(deps.saveMetadata);
            onChange();
            return;
        }
        writeRecall(md, searching);
        const saved = await safeSave(deps.saveMetadata);
        if (!saved) {
            writeRecall(md, recall);
            return;
        }
        onChange();
        pendingSearches += 1;
        void runSearch({ chat, chatId, epoch, requestId }).finally(() => {
            pendingSearches -= 1;
        });
    }

    async function onChatReset() {
        const md = metadata();
        if (!md) return;
        bumpMemoryEpoch(md);
        const recall = readRecall(md);
        if (recall && recall.consumed !== true) {
            writeRecall(md, invalidateRecall(recall));
        }
        await safeSave(deps.saveMetadata);
        onChange();
    }

    // Best-effort delete reconciliation (`memory-retrieval.md` §3.5): rebind
    // shifted sources, mark ambiguous stale, and for a missing source rollback
    // the earliest invalid batch and everything after it in story order.
    async function onMessagesDeleted() {
        const md = metadata();
        if (!md) return;
        const chat = deps.st.getChat();
        if (!Array.isArray(chat)) return;
        const read = readValidEntries(md);
        if (!read.ok || read.entries.length === 0) return;
        const views = await buildMessageViews(chat);
        if (!views) return;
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
        if (rollbackStart === null) {
            // Only status flips or rebinds stay in place: never bump the epoch.
            if (!dropsEqual(read.entries, nextEntries)) {
                writeEntries(md, nextEntries);
                await safeSave(deps.saveMetadata);
                onChange();
            }
            return;
        }
        // Unhide surviving hidden sources of dropped entries by identity.
        for (const entry of dropped) {
            for (const source of entry.sources) {
                if (source.hiddenByMemory !== true) continue;
                const matches = views.filter((view) => (
                    view.hash === source.hash && view.role === source.role
                ));
                if (matches.length !== 1) continue;
                const messageid = matches[0].messageid;
                try {
                    await hideRange(messageid, messageid, true);
                    chat[messageid].is_system = false;
                } catch {
                    // Keep hidden; user can unhide manually.
                }
            }
        }
        const droppedIds = new Set(dropped.map((entry) => entry.id));
        writeEntries(md, nextEntries);
        const validIds = nextEntries
            .filter((entry) => entry.status === 'ok')
            .map((entry) => entry.id);
        const recall = readRecall(md);
        if (recall) writeRecall(md, reconcileRecallAfterRollback(recall, validIds));

        const excludedRead = readExcluded(md);
        if (excludedRead.ok) {
            const droppedSources = dropped.flatMap((entry) => entry.sources.map((source) => ({
                messageid: source.messageid, hash: source.hash,
            })));
            const hashes = new Set(droppedSources.map((source) => source.hash));
            writeExcluded(md, excludedRead.excluded.filter((tomb) => {
                if (!isPlainObject(tomb)) return false;
                return !hashes.has(tomb.hash);
            }));
        }
        const droppedHashes = new Set(dropped.flatMap((entry) => entry.sources.map((source) => source.hash)));
        const failuresRead = readFailures(md);
        if (failuresRead.ok) {
            writeFailures(md, failuresRead.failures.filter((failure) => {
                if (!isPlainObject(failure) || !Array.isArray(failure.hashes)) return false;
                return !failure.hashes.some((hash) => droppedHashes.has(hash));
            }));
        }
        const lastRead = readLastCompression(md);
        if (lastRead.ok && lastRead.lastCompression !== null
            && droppedIds.size > 0 && lastRead.lastCompression.toMessageid >= rollbackStart) {
            writeLastCompression(md, null);
        }
        bumpMemoryEpoch(md);
        await safeSave(deps.saveMetadata);
        onChange();
    }

    async function onStoryMessageFinal({ chat }) {
        const md = metadata();
        if (!md) return;
        if (compressionInFlight) return;
        const read = readSummaryConfig(md);
        if (!read.ok || read.config === null || read.config.enabled !== true) return;
        const model = currentModel();
        if (!model) return;
        const profile = readProfile(extensionSettings(), 'summary');
        const profileText = profile.ok ? profile.profile.text : '';
        const fixed = typeof deps.getFixedTokens === 'function'
            ? deps.getFixedTokens()
            : { tokens: 0, accuracy: 'rough' };
        const recallReserve = typeof deps.getRecallReserve === 'function'
            ? deps.getRecallReserve()
            : 0;
        const chatNow = deps.st.getChat();
        await scanBeforeCompression(md, chatNow);
        const run = runCompressionFlow({
            metadata: md,
            chat: chatNow,
            config: read.config,
            model,
            profileText,
            fixedTokens: Number.isInteger(fixed?.tokens) ? fixed.tokens : 0,
            fixedTokensAccuracy: typeof fixed?.accuracy === 'string' ? fixed.accuracy : 'rough',
            recallReserve: Number.isInteger(recallReserve) ? recallReserve : 0,
            draftTokens: draftTokenReserve(),
            mode: 'auto',
            structuredCapability,
            now: now(),
            countMessageTokens: deps.hooks.estimator.countMessageTokens,
            countRequestTokens: deps.hooks.countRequestTokens,
            estimateNextRequestTokens: deps.hooks.estimator.estimateNextRequestTokens,
            requestChat: deps.hooks.requestChat,
            hideRange,
            persist: deps.saveMetadata,
        }).then((result) => {
            onChange();
            return result;
        }).finally(() => {
            compressionInFlight = null;
        });
        compressionInFlight = run;
        await run.catch(() => undefined);
    }

    // Exposed for manual backfill/retry buttons in the panel.
    async function runBackfill() {
        const md = metadata();
        if (!md) return { ok: false, kind: 'metadata_unavailable' };
        const read = readSummaryConfig(md);
        if (!read.ok || read.config === null) return { ok: false, kind: 'config_unavailable' };
        const model = currentModel();
        if (!model) return { ok: false, kind: 'model_unavailable' };
        const profile = readProfile(extensionSettings(), 'summary');
        const fixed = typeof deps.getFixedTokens === 'function'
            ? deps.getFixedTokens()
            : { tokens: 0, accuracy: 'rough' };
        const recallReserve = typeof deps.getRecallReserve === 'function'
            ? deps.getRecallReserve()
            : 0;
        const chatNow = deps.st.getChat();
        await scanBeforeCompression(md, chatNow);
        const result = await runCompressionFlow({
            metadata: md,
            chat: chatNow,
            config: { ...read.config, enabled: true },
            model,
            profileText: profile.ok ? profile.profile.text : '',
            fixedTokens: Number.isInteger(fixed?.tokens) ? fixed.tokens : 0,
            fixedTokensAccuracy: typeof fixed?.accuracy === 'string' ? fixed.accuracy : 'rough',
            recallReserve: Number.isInteger(recallReserve) ? recallReserve : 0,
            draftTokens: draftTokenReserve(),
            mode: 'backfill',
            structuredCapability,
            now: now(),
            countMessageTokens: deps.hooks.estimator.countMessageTokens,
            countRequestTokens: deps.hooks.countRequestTokens,
            estimateNextRequestTokens: deps.hooks.estimator.estimateNextRequestTokens,
            requestChat: deps.hooks.requestChat,
            hideRange,
            persist: deps.saveMetadata,
        });
        onChange();
        return result;
    }

    const providers = {
        getEpoch: () => readMemoryEpoch(metadata()),
        getRecall: () => readRecall(metadata()),
        setRecall: async ({ recall }) => {
            const md = metadata();
            if (!md) throw new Error('metadata_unavailable');
            const written = writeRecall(md, recall);
            if (!written.ok) throw new Error(written.reason);
            await deps.saveMetadata();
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
    };

    const runtime = createMemoryRuntime({ st: deps.st, providers });

    return {
        runtime,
        providers,
        structuredCapability,
        scanVisibility: () => scanMemoryVisibility({
            metadata: metadata(),
            chat: deps.st.getChat(),
            hideRange,
            now: now(),
        }),
        runBackfill,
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
