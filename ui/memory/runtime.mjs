/**
 * Memory event runtime: binds SillyTavern event order to the pure memory
 * modules through an injected ST adapter and schema/data providers.
 *
 * This file deliberately imports no ST modules and owns no persistent schema.
 * The real UI entrypoint will supply `st` and `providers` adapters; tests use
 * a mock ST modeled on 1.17.0 source behavior.
 */

import {
    createRecallDispatchState,
    captureRecallTag,
} from './recall-dispatch.mjs';
import {
    createInjectionState,
    beginGeneration,
    handleUserMessage,
    mountStateBlocks,
    endGeneration,
    resetInjectionState,
    discardRecallBlock,
    INJECTION_PROMPT_CONFIG,
} from './injection-lifecycle.mjs';
import { canInjectRecall } from './recall.mjs';
import { stripRecallTags } from './tag-codec.mjs';
import { stripRecallTagsFromMessage } from './tags.mjs';
import { renderRecallSearchingBlock } from './recall-prompt.mjs';

// Cleanup and lifecycle events stay required. Only pure observation events
// (CHAT_COMPLETION_PROMPT_READY, GENERATE_AFTER_DATA,
// CHAT_COMPLETION_SETTINGS_READY) may be absent on an unmatched host schema.
const REQUIRED_EVENT_KEYS = [
    'STREAM_TOKEN_RECEIVED',
    'MESSAGE_SENT',
    'MESSAGE_RECEIVED',
    'CHARACTER_MESSAGE_RENDERED',
    'MESSAGE_DELETED',
    'GENERATION_STARTED',
    'GENERATION_ENDED',
    'GENERATION_STOPPED',
    'GROUP_WRAPPER_FINISHED',
    'CHAT_CHANGED',
    'CHAT_LOADED',
];

function hasRecallTagLike(text) {
    return typeof text === 'string' && stripRecallTags(text) !== text;
}

function sameRecallValue(left, right) {
    if (left === right) return true;
    if (typeof left === 'number' && typeof right === 'number'
        && Number.isNaN(left) && Number.isNaN(right)) return true;
    if (Array.isArray(left) || Array.isArray(right)) {
        if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
        for (let index = 0; index < left.length; index += 1) {
            if (!sameRecallValue(left[index], right[index])) return false;
        }
        return true;
    }
    if (!left || typeof left !== 'object' || Array.isArray(left)
        || !right || typeof right !== 'object' || Array.isArray(right)) return false;
    const leftKeys = Object.keys(left);
    const rightKeys = Object.keys(right);
    if (leftKeys.length !== rightKeys.length) return false;
    for (const key of leftKeys) {
        if (!Object.prototype.hasOwnProperty.call(right, key)) return false;
        if (!sameRecallValue(left[key], right[key])) return false;
    }
    return true;
}

function messageNeedsTagStrip(message) {
    if (!message || typeof message !== 'object') return false;
    if (hasRecallTagLike(message.mes)) return true;
    if (hasRecallTagLike(message.extra?.display_text)) return true;
    if (Array.isArray(message.swipes) && message.swipes.some((swipe) => hasRecallTagLike(swipe))) {
        return true;
    }
    if (Array.isArray(message.swipe_info)) {
        for (const info of message.swipe_info) {
            if (hasRecallTagLike(info?.extra?.display_text)) return true;
        }
    }
    return false;
}

function validateSt(st) {
    if (!st || typeof st !== 'object') throw new TypeError('st is required');
    for (const key of ['eventSource', 'eventTypes', 'getChat', 'getChatId', 'getGroupId',
        'setExtensionPrompt', 'syncMesToSwipe', 'saveChat']) {
        if (!(key in st)) throw new TypeError(`st.${key} is required`);
    }
    if (!st.eventSource || typeof st.eventSource.on !== 'function') {
        throw new TypeError('st.eventSource.on is required');
    }
    for (const key of REQUIRED_EVENT_KEYS) {
        if (typeof st.eventTypes[key] !== 'string' || st.eventTypes[key].length === 0) {
            throw new TypeError(`st.eventTypes.${key} is required`);
        }
    }
}

function validateProviders(providers) {
    if (!providers || typeof providers !== 'object') throw new TypeError('providers is required');
    for (const key of ['getEpoch', 'getRecall', 'setRecall', 'buildRecallBlock', 'getStateBlocks', 'onTagDetected']) {
        if (typeof providers[key] !== 'function') {
            throw new TypeError(`providers.${key} is required`);
        }
    }
}

export function createMemoryRuntime({ st, providers }) {
    validateSt(st);
    validateProviders(providers);

    let started = false;
    let injectionState = createInjectionState();
    let dispatchState = createRecallDispatchState();
    // Generations can nest (quiet/dry-run inside a user round). The stack top
    // is the innermost running generation; finishing pops exactly one level.
    const generationStack = [];
    let lastGeneration = null;
    // ST stopGeneration fires GENERATION_ENDED (hideStopButton) and then
    // GENERATION_STOPPED for one user stop. A STOPPED directly after an
    // ENDED finish (no new generation started since) duplicates that same
    // finish and must not pop the next outer generation.
    let lastPopFinished = false;
    let lastFinishKind = null;
    let handledFinalMessageId = null;
    let calibrationDryRun = false;
    // Recall change injected at MESSAGE_SENT but not yet persisted: it is only
    // committed once the request is actually assembled, and restored if the
    // generation is abandoned (/send, interrupted command, zero-member group).
    let pendingRecall = null;
    const requestReadyEvents = ['CHAT_COMPLETION_PROMPT_READY', 'GENERATE_AFTER_COMBINE_PROMPTS']
        .filter((name) => typeof st.eventTypes[name] === 'string' && st.eventTypes[name].length > 0);

    function currentGeneration() {
        return generationStack[generationStack.length - 1] ?? null;
    }

    function setPrompt(key, text) {
        try {
            return st.setExtensionPrompt(key, text, INJECTION_PROMPT_CONFIG);
        } catch {
            return false;
        }
    }

    function applyOps(ops) {
        let ok = true;
        for (const op of ops) {
            const written = op.action === 'set'
                ? setPrompt(op.key, op.block)
                : op.action === 'clear' ? setPrompt(op.key, '') : true;
            if (written === false) ok = false;
        }
        return ok;
    }

    async function getEpoch() {
        return providers.getEpoch();
    }

    async function getRecall() {
        const recall = await providers.getRecall({ chatId: st.getChatId() });
        return recall ?? null;
    }

    async function messageContextMatches(identity) {
        try {
            if (st.getChatId() !== identity.chatId) return false;
            if (st.getChat() !== identity.chat) return false;
            if (await getEpoch() !== identity.epoch) return false;
            const recall = await getRecall();
            return sameRecallValue(recall, identity.recall);
        } catch {
            return false;
        }
    }

    // Provider storage failures must never break the ST generation pipeline:
    // keep the pending pointer on failure so a later restore/retry can run,
    // and swallow the error at this boundary.
    async function persistPendingRecall() {
        if (!pendingRecall) return false;
        const { next } = pendingRecall;
        try {
            await providers.setRecall({ chatId: st.getChatId(), recall: next });
        } catch {
            return false;
        }
        pendingRecall = null;
        return true;
    }

    async function restorePendingRecall(finishingGeneration) {
        if (!pendingRecall) return false;
        // Only the generation that owns the pending injection may restore it;
        // a nested generation ending must leave the outer round's pending
        // recall alone so its own request-ready event can still commit it.
        if (finishingGeneration !== undefined && pendingRecall.generation !== finishingGeneration) {
            return false;
        }
        const { original } = pendingRecall;
        try {
            await providers.setRecall({ chatId: st.getChatId(), recall: original });
        } catch {
            return false;
        }
        pendingRecall = null;
        return true;
    }

    async function getStateBlocks() {
        try {
            const blocks = await providers.getStateBlocks({
                chat: st.getChat(),
                chatId: st.getChatId(),
                epoch: await getEpoch(),
            });
            return blocks ?? {};
        } catch {
            return {};
        }
    }

    function applyStrippedFields(target, stripped) {
        if ('mes' in stripped) target.mes = stripped.mes;
        if ('extra' in stripped) target.extra = stripped.extra;
        if ('swipes' in stripped) target.swipes = stripped.swipes;
        if ('swipe_info' in stripped) target.swipe_info = stripped.swipe_info;
    }

    async function stripAndSyncMessage(messageId) {
        const chat = st.getChat();
        if (!Array.isArray(chat) || !Number.isInteger(messageId)
            || messageId < 0 || messageId >= chat.length) {
            return false;
        }
        const message = chat[messageId];
        if (!messageNeedsTagStrip(message)) return false;
        const stripped = stripRecallTagsFromMessage(message);
        if (!stripped.ok) return false;
        applyStrippedFields(message, stripped.message);
        try {
            st.syncMesToSwipe(messageId);
        } catch {
            // The in-memory message is already stripped; the save below still
            // persists the canonical text.
        }
        try {
            await st.saveChat();
        } catch {
            // Never abort the ST event pipeline because persistence failed.
        }
        return true;
    }

    async function scanAllMessagesForTags() {
        const chat = st.getChat();
        if (!Array.isArray(chat)) return;
        let changed = false;
        for (let messageId = 0; messageId < chat.length; messageId += 1) {
            if (messageNeedsTagStrip(chat[messageId])) {
                const stripped = stripRecallTagsFromMessage(chat[messageId]);
                if (stripped.ok) {
                    applyStrippedFields(chat[messageId], stripped.message);
                    try {
                        st.syncMesToSwipe(messageId);
                    } catch {
                        // Keep scanning the remaining messages.
                    }
                    changed = true;
                }
            }
        }
        if (changed) {
            try {
                await st.saveChat();
            } catch {
                // Best-effort save; the next save writes the stripped state.
            }
        }
    }

    async function stripLatestMessage() {
        const chat = st.getChat();
        if (!Array.isArray(chat) || chat.length === 0) return;
        await stripAndSyncMessage(chat.length - 1);
    }

    function notifyProvider(name, ...args) {
        if (typeof providers[name] !== 'function') return;
        try {
            providers[name](...args);
        } catch {
            // Late observers (counting/calibration) never break ST events.
        }
    }

    async function onGenerationStarted(type, options = {}, dryRun = false) {
        // Calibration dry-run is plugin-owned: do not notify the observer
        // (it must not clear a real-generation permit) and leave mounted
        // state/recall prompts and the active round untouched.
        if (dryRun === true && calibrationDryRun) return;
        // Synchronous and raw: fetch observation must arm or disarm before any
        // async recall work yields to another event.
        notifyProvider('onGenerationStarted', type, options, dryRun);
        const mode = type === undefined ? 'normal' : type;
        const automaticTrigger = Boolean(options && options.automatic_trigger === true);
        const dry = dryRun === true;
        const generation = { mode, dryRun: dry, automaticTrigger };

        // A previous round that injected recall but never assembled a request
        // is abandoned: restore the recall and drop the leaked prompt. A
        // nested suppressed generation (quiet/dry-run) does not abandon the
        // outer round, so its pending recall survives untouched.
        const suppressedStart = dry || mode === 'quiet' || mode === 'impersonate';
        const abandonedPending = pendingRecall !== null && !suppressedStart;
        if (abandonedPending) {
            await restorePendingRecall();
            const discarded = discardRecallBlock(injectionState);
            if (discarded.ok) {
                injectionState = discarded.state;
                applyOps(discarded.ops);
            }
        }

        if (!dry) await stripLatestMessage();
        if (!suppressedStart) {
            // A new visible generation instance starts with a fresh tag gate.
            dispatchState = createRecallDispatchState();
        }

        const startedResult = beginGeneration(injectionState, {
            mode,
            dryRun: dry,
            automaticTrigger,
            abandonRound: abandonedPending,
        });
        if (!startedResult.ok) return;
        if (!startedResult.continuation) {
            // A fresh round supersedes any unfinished frame (e.g. ST's
            // non-streaming auto-swipe starts before the prior round ends).
            generationStack.length = 0;
            generationStack.push(generation);
        } else if (generationStack.length === 0 || suppressedStart) {
            // A group member turn after its predecessor ended, or a nested
            // quiet/dry-run generation, has its own end event.
            generationStack.push(generation);
        }
        // A same-round tool continuation shares the active frame's single
        // end event, so it must not add another stack frame.
        lastPopFinished = false;
        lastFinishKind = null;
        lastGeneration = generation;
        if (!startedResult.continuation) handledFinalMessageId = null;
        injectionState = startedResult.state;
        applyOps(startedResult.ops);

        if (dry || startedResult.continuation) return;
        if (mode === 'swipe' || mode === 'continue' || mode === 'regenerate') {
            const mounted = mountStateBlocks(injectionState, await getStateBlocks());
            if (!mounted.ok) return;
            injectionState = mounted.state;
            applyOps(mounted.ops);
        }
    }

    async function onMessageSent(messageId) {
        const chat = st.getChat();
        const chatId = st.getChatId();
        const message = Array.isArray(chat) && Number.isInteger(messageId) ? chat[messageId] : null;
        const isUser = Boolean(message && message.is_user === true);
        if (!isUser) return;

        let epoch;
        let recall;
        try {
            epoch = await getEpoch();
            recall = await getRecall();
        } catch {
            return;
        }
        if (st.getChat() !== chat || st.getChatId() !== chatId) return;
        const identity = { chatId, chat, epoch, recall };
        let recallBlock = null;
        let recallUnavailable = false;
        if (canInjectRecall(recall, epoch)) {
            try {
                const built = await providers.buildRecallBlock({ chat, chatId, recall, epoch });
                // The block was built against this chat/epoch/recall. If any
                // of them moved while pending, leave the stored recall alone.
                if (!(await messageContextMatches(identity))) return;
                if (built && typeof built === 'object'
                    && (built.stale === true || built.reason === 'context_changed')) {
                    recallUnavailable = true;
                } else if (typeof built === 'string') {
                    recallBlock = built;
                } else if (built && typeof built === 'object' && 'block' in built) {
                    if (typeof built.block === 'string') recallBlock = built.block;
                    else if (built.block === null) recallBlock = ''; // resolved: nothing injectable
                    else recallUnavailable = true;
                } else {
                    // No usable block shape: transient unavailability, not
                    // an empty resolution. Keep the recall for a later round.
                    recallUnavailable = true;
                }
            } catch {
                recallUnavailable = true;
            }
        }
        if (!(await messageContextMatches(identity))) return;
        const stateBlocks = await getStateBlocks();
        if (!(await messageContextMatches(identity))) return;
        const result = handleUserMessage(injectionState, {
            isUser,
            epoch,
            recall,
            recallBlock,
            recallUnavailable,
            searchingBlock: renderRecallSearchingBlock(),
            stateBlocks,
        });
        if (!result.ok) return;
        injectionState = result.state;
        const opsOk = applyOps(result.ops);
        if (result.recall !== recall) {
            if (!opsOk) {
                // The prompt write failed: keep the stored recall as it was.
                const discarded = discardRecallBlock(injectionState);
                if (discarded.ok) {
                    injectionState = discarded.state;
                    applyOps(discarded.ops);
                }
            } else if (requestReadyEvents.length > 0) {
                pendingRecall = { original: recall, next: result.recall, generation: currentGeneration() };
            } else {
                // No request-ready event available: consume immediately.
                try {
                    await providers.setRecall({ chatId, recall: result.recall });
                } catch {
                    const discarded = discardRecallBlock(injectionState);
                    if (discarded.ok) {
                        injectionState = discarded.state;
                        applyOps(discarded.ops);
                    }
                }
            }
        }
    }

    async function onRequestReady() {
        // Only the armed round's own request commits the injection; nested
        // generations and dry runs must not consume it.
        if (!pendingRecall || currentGeneration() !== pendingRecall.generation) return;
        await persistPendingRecall();
    }

    function onCompletionPromptReady(...args) {
        notifyProvider('onCompletionPromptReady', ...args);
    }

    function onGenerateAfterData(...args) {
        notifyProvider('onGenerateAfterData', ...args);
    }

    function onCompletionSettingsReady(generateData) {
        notifyProvider('onCompletionSettingsReady', generateData);
    }

    async function maybeDispatchRecall(text) {
        // A stopped generation's end events can precede its final message,
        // so fall back to the last started generation instead of dropping
        // the tag in its (still visible) reply text.
        const generation = currentGeneration() ?? lastGeneration;
        if (!generation || typeof text !== 'string') return;
        const captured = captureRecallTag(dispatchState, {
            text,
            mode: generation.mode,
            dryRun: generation.dryRun,
        });
        if (!captured.ok) return;
        dispatchState = captured.state;
        if (!captured.dispatch) return;
        try {
            await providers.onTagDetected({
                chatId: st.getChatId(),
                epoch: await getEpoch(),
                text,
                chat: st.getChat(),
            });
        } catch {
            // The search is lost for this round; never break streaming.
        }
    }

    async function onStreamToken(text) {
        await maybeDispatchRecall(text);
    }

    async function onAssistantMessageFinal(messageId) {
        const chat = st.getChat();
        const message = Array.isArray(chat) && Number.isInteger(messageId) ? chat[messageId] : null;
        // Non-streaming replies never emit STREAM_TOKEN_RECEIVED, so capture
        // the tag from the final text before stripping it. A user message is
        // never a recall-tag source even if the user typed the literal tag.
        if (message && message.is_user !== true && typeof message.mes === 'string') {
            await maybeDispatchRecall(message.mes);
        }
        await stripAndSyncMessage(messageId);
        if (typeof providers.onStoryMessageFinal !== 'function') return;
        // A stopped generation ends before its final MESSAGE_RECEIVED, so fall
        // back to the last generation's mode instead of dropping the check.
        const generation = currentGeneration() ?? lastGeneration;
        if (!generation || generation.dryRun === true) return;
        const mode = generation.mode;
        if (mode === 'quiet' || mode === 'impersonate') return;
        if (!Array.isArray(chat) || !Number.isInteger(messageId) || !chat[messageId]) return;
        if (chat[messageId].is_user === true) return;
        // MESSAGE_RECEIVED and CHARACTER_MESSAGE_RENDERED both fire for one
        // message; trigger compression work once per generation.
        if (handledFinalMessageId === messageId) return;
        handledFinalMessageId = messageId;
        try {
            await providers.onStoryMessageFinal({
                chatId: st.getChatId(),
                epoch: await getEpoch(),
                messageId,
                chat,
            });
        } catch {
            // Compression work must never break message finalization.
        }
    }

    async function onMessageDeleted() {
        // Rollback owns the stored recall from here; never re-persist a
        // pending injection from before the deletion. Only an uncommitted
        // pending injection is discarded: a committed round keeps its mounted
        // prompt for tool continuations even when ST deletes a placeholder.
        const hadPending = pendingRecall !== null;
        pendingRecall = null;
        if (hadPending) {
            const discarded = discardRecallBlock(injectionState);
            if (discarded.ok) {
                injectionState = discarded.state;
                applyOps(discarded.ops);
            }
        }
        if (typeof providers.onMessagesDeleted !== 'function') return;
        try {
            await providers.onMessagesDeleted({
                chatId: st.getChatId(),
                chat: st.getChat(),
            });
        } catch {
            // Rollback provider failures must not break deletion handling.
        }
    }

    async function finishGeneration(kind) {
        if (kind === 'stopped' && lastPopFinished && lastFinishKind === 'ended') return;
        const finishing = generationStack.pop() ?? null;
        notifyProvider('onGenerationFinished', kind, { dryRun: finishing ? finishing.dryRun === true : false });
        if (!finishing && lastPopFinished) return;
        if (finishing) {
            lastPopFinished = true;
            lastFinishKind = kind;
            lastGeneration = finishing;
        }
        // No request was assembled in this round: keep the recall for later.
        // Only the owning generation restores its own pending recall.
        await restorePendingRecall(finishing ?? undefined);
        const mode = finishing?.mode;
        const suppressed = !finishing
            || finishing.dryRun === true
            || mode === 'quiet'
            || mode === 'impersonate';
        const keepRecall = Boolean(st.getGroupId()) && !suppressed;
        const ended = endGeneration(injectionState, { keepRecall });
        if (!ended.ok) return;
        injectionState = ended.state;
        applyOps(ended.ops);
    }

    async function captureLatestTag() {
        const chat = st.getChat();
        if (!Array.isArray(chat) || chat.length === 0) return;
        const latest = chat[chat.length - 1];
        if (latest && latest.is_user !== true && typeof latest.mes === 'string') {
            await maybeDispatchRecall(latest.mes);
        }
    }

    async function onGenerationEnded() {
        if (calibrationDryRun) return;
        // A stopped generation can end before MESSAGE_RECEIVED: capture its
        // tag before stripping, or the marker would vanish undispatched.
        await captureLatestTag();
        await stripLatestMessage();
        await finishGeneration('ended');
    }

    async function onGenerationStopped() {
        if (calibrationDryRun) return;
        await captureLatestTag();
        await stripLatestMessage();
        await finishGeneration('stopped');
    }

    async function onGroupWrapperFinished() {
        if (calibrationDryRun) return;
        notifyProvider('onGenerationFinished', 'group_finished');
        const top = generationStack[generationStack.length - 1] ?? null;
        // The whole wrapper round is over: restore any pending recall
        // regardless of which member generation owns it.
        await restorePendingRecall();
        generationStack.length = 0;
        lastPopFinished = true;
        lastFinishKind = 'ended';
        if (top) lastGeneration = top;
        const ended = endGeneration(injectionState, { keepRecall: false });
        if (!ended.ok) return;
        injectionState = ended.state;
        applyOps(ended.ops);
    }

    async function onChatReset() {
        const reset = resetInjectionState(injectionState);
        if (reset.ok) {
            injectionState = reset.state;
            applyOps(reset.ops);
        }
        dispatchState = createRecallDispatchState();
        generationStack.length = 0;
        lastPopFinished = false;
        lastFinishKind = null;
        lastGeneration = null;
        pendingRecall = null;
        await scanAllMessagesForTags();
        if (typeof providers.onChatReset === 'function') {
            try {
                await providers.onChatReset({ chatId: st.getChatId() });
            } catch {
                // Chat reset must complete even if the provider cannot save.
            }
        }
    }

    function on(name, handler) {
        const eventType = st.eventTypes[name];
        if (typeof eventType !== 'string' || eventType.length === 0) return;
        st.eventSource.on(eventType, handler);
    }

    return {
        async start() {
            if (started) return;
            started = true;
            on('STREAM_TOKEN_RECEIVED', onStreamToken);
            on('MESSAGE_SENT', onMessageSent);
            on('MESSAGE_RECEIVED', onAssistantMessageFinal);
            on('CHARACTER_MESSAGE_RENDERED', onAssistantMessageFinal);
            on('MESSAGE_DELETED', onMessageDeleted);
            on('GENERATION_STARTED', onGenerationStarted);
            on('GENERATION_ENDED', onGenerationEnded);
            on('GENERATION_STOPPED', onGenerationStopped);
            on('GROUP_WRAPPER_FINISHED', onGroupWrapperFinished);
            on('CHAT_CHANGED', onChatReset);
            on('CHAT_LOADED', onChatReset);
            for (const name of requestReadyEvents) on(name, onRequestReady);
            on('CHAT_COMPLETION_PROMPT_READY', onCompletionPromptReady);
            on('GENERATE_AFTER_DATA', onGenerateAfterData);
            on('CHAT_COMPLETION_SETTINGS_READY', onCompletionSettingsReady);
            await scanAllMessagesForTags();
        },
        getInjectionState() {
            return injectionState;
        },
        setCalibrationDryRun(active) {
            calibrationDryRun = active === true;
        },
    };
}
