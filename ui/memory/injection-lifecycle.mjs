/**
 * Extension prompt injection lifecycle for recall and long-term state.
 *
 * Pure state machine: computes prompt operations, never imports ST or touch
 * extension_prompts directly. The caller applies operations through
 * setExtensionPrompt using the exported prompt config.
 */

import {
    canInjectRecall,
    consumeReadyOnGeneration,
    invalidateRecall,
} from './recall.mjs';

export const RECALL_PROMPT_KEY = 'apercus_recall';
export const STATE_PROMPT_PREFIX = 'apercus_state_';
export const INJECTION_PROMPT_CONFIG = Object.freeze({
    position: 'IN_CHAT',
    role: 'system',
    depth: 4,
    scan: false,
});

const KNOWN_MODES = new Set(['normal', 'swipe', 'continue', 'regenerate', 'quiet', 'impersonate']);

export function statePromptKey(avatar) {
    if (typeof avatar !== 'string' || avatar.length === 0 || /[\u0000-\u001f]/.test(avatar)) {
        return null;
    }
    return `${STATE_PROMPT_PREFIX}${avatar}`;
}

export function createInjectionState() {
    return {
        recallBlock: null,
        stateBlocks: new Map(),
        armedRecall: false,
        awaitingUserMessage: false,
        roundActive: false,
        roundMode: null,
        stateAllowed: false,
        suspended: false,
    };
}

function isValidState(state) {
    if (!state || typeof state !== 'object' || Array.isArray(state)) return false;
    if (!(state.stateBlocks instanceof Map)) return false;
    if (state.recallBlock !== null && typeof state.recallBlock !== 'string') return false;
    for (const [avatar, block] of state.stateBlocks) {
        if (statePromptKey(avatar) === null || typeof block !== 'string') return false;
    }
    return typeof state.armedRecall === 'boolean'
        && typeof state.awaitingUserMessage === 'boolean'
        && typeof state.roundActive === 'boolean'
        && (state.roundMode === null || typeof state.roundMode === 'string')
        && typeof state.stateAllowed === 'boolean'
        && typeof state.suspended === 'boolean';
}

function cloneState(state) {
    return {
        recallBlock: state.recallBlock,
        stateBlocks: new Map(state.stateBlocks),
        armedRecall: state.armedRecall,
        awaitingUserMessage: state.awaitingUserMessage,
        roundActive: state.roundActive,
        roundMode: state.roundMode,
        stateAllowed: state.stateAllowed,
        suspended: state.suspended,
    };
}

function clearOpsForMounted(state, ops) {
    for (const avatar of state.stateBlocks.keys()) {
        const key = statePromptKey(avatar);
        if (key) ops.push({ action: 'clear', key });
    }
    state.stateBlocks = new Map();
}

function normalizeBlocks(blocks) {
    const map = new Map();
    const put = (avatar, block) => {
        if (statePromptKey(avatar) === null) return false;
        if (typeof block !== 'string') return false;
        // An empty block means nothing to mount yet (not analysed), not a
        // reason to suppress recall injection or the other characters.
        if (block.length > 0) map.set(avatar, block);
        return true;
    };
    if (blocks instanceof Map) {
        for (const [avatar, block] of blocks) {
            if (!put(avatar, block)) return null;
        }
        return map;
    }
    if (!blocks || typeof blocks !== 'object' || Array.isArray(blocks)) return null;
    for (const [avatar, block] of Object.entries(blocks)) {
        if (!put(avatar, block)) return null;
    }
    return map;
}

/**
 * Reconcile mounted state blocks to the desired avatar->block map.
 * Emits clears for removed avatars and sets for every desired block.
 */
function reconcileStateBlocks(state, desired, ops) {
    for (const avatar of [...state.stateBlocks.keys()]) {
        if (!desired.has(avatar)) {
            const key = statePromptKey(avatar);
            if (key) ops.push({ action: 'clear', key });
            state.stateBlocks.delete(avatar);
        }
    }
    for (const [avatar, block] of desired) {
        const key = statePromptKey(avatar);
        ops.push({ action: 'set', key, block });
        state.stateBlocks.set(avatar, block);
    }
}

/**
 * Handle GENERATION_STARTED.
 *
 * Re-entering while a generation round is already active is a tool continuation
 * or another member turn inside the same round: keep recall/state prompts.
 */
export function beginGeneration(state, input = {}) {
    if (!isValidState(state)) return { ok: false, reason: 'state_invalid' };
    if (!input || typeof input !== 'object') return { ok: false, reason: 'input_invalid' };
    const mode = input.mode === undefined ? 'normal' : input.mode;
    const dryRun = input.dryRun === undefined ? false : input.dryRun;
    const automaticTrigger = input.automaticTrigger === undefined ? false : input.automaticTrigger;
    const abandonRound = input.abandonRound === undefined ? false : input.abandonRound;
    if (typeof mode !== 'string' || !KNOWN_MODES.has(mode)
        || typeof dryRun !== 'boolean' || typeof automaticTrigger !== 'boolean'
        || typeof abandonRound !== 'boolean') {
        return { ok: false, reason: 'input_invalid' };
    }

    const next = cloneState(state);
    const suppressed = dryRun || mode === 'quiet' || mode === 'impersonate';

    if (next.roundActive) {
        if (suppressed) {
            // A nested quiet/dry-run generation must not see memory prompts and
            // must not tear down the outer round: clear now, restore on end.
            const suspendOps = [];
            if (next.recallBlock !== null) {
                suspendOps.push({ action: 'clear', key: RECALL_PROMPT_KEY });
            }
            for (const avatar of next.stateBlocks.keys()) {
                const key = statePromptKey(avatar);
                if (key) suspendOps.push({ action: 'clear', key });
            }
            next.suspended = true;
            return { ok: true, state: next, ops: suspendOps, continuation: true };
        }
        // A different mode (e.g. auto-swipe after a normal reply) is a new
        // generation, not a continuation. An armed round that never received
        // its user message (slash command, aborted send) or a round the caller
        // knows was abandoned must not be treated as one either.
        const sameMode = next.roundMode === mode;
        const abandoned = next.awaitingUserMessage === true || abandonRound;
        if (sameMode && !abandoned) {
            return { ok: true, state: next, ops: [], continuation: true };
        }
    }

    const ops = [];
    if (next.recallBlock !== null) {
        ops.push({ action: 'clear', key: RECALL_PROMPT_KEY });
        next.recallBlock = null;
    }
    next.armedRecall = false;
    next.awaitingUserMessage = false;

    if (suppressed) {
        clearOpsForMounted(next, ops);
        next.stateAllowed = false;
        next.roundActive = false;
        next.roundMode = null;
        return { ok: true, state: next, ops, continuation: false };
    }

    next.roundActive = true;
    next.roundMode = mode;
    next.stateAllowed = true;
    if (mode === 'normal') {
        if (!automaticTrigger) {
            next.armedRecall = true;
            next.awaitingUserMessage = true;
        }
        return { ok: true, state: next, ops, continuation: false };
    }

    // swipe / continue / regenerate: caller rescans presence and mounts before request.
    clearOpsForMounted(next, ops);
    return { ok: true, state: next, ops, continuation: false };
}

/**
 * Forget the mounted recall block without touching the round. Used when a
 * recall injection is known to be abandoned before request assembly.
 */
export function discardRecallBlock(state) {
    if (!isValidState(state)) return { ok: false, reason: 'state_invalid' };
    const next = cloneState(state);
    const ops = [];
    if (next.recallBlock !== null) {
        ops.push({ action: 'clear', key: RECALL_PROMPT_KEY });
        next.recallBlock = null;
    }
    return { ok: true, state: next, ops };
}

/**
 * Handle MESSAGE_SENT after confirming it is an actual user message.
 * Injects a ready recall once, consumes it, and mounts the freshly scanned
 * state blocks (reconciling away stale keys).
 */
export function handleUserMessage(state, input) {
    if (!isValidState(state)) return { ok: false, reason: 'state_invalid' };
    if (!input || typeof input !== 'object') return { ok: false, reason: 'input_invalid' };
    if (typeof input.isUser !== 'boolean') return { ok: false, reason: 'input_invalid' };
    if (input.recallUnavailable !== undefined && typeof input.recallUnavailable !== 'boolean') {
        return { ok: false, reason: 'input_invalid' };
    }

    const next = cloneState(state);
    if (input.isUser !== true) {
        return {
            ok: true,
            state: next,
            recall: input.recall,
            ops: [],
            injectedRecall: false,
            injectedSearching: false,
        };
    }

    const ops = [];
    let recall = input.recall;
    let injectedRecall = false;
    let injectedSearching = false;

    if (next.armedRecall) {
        const eligible = canInjectRecall(recall, input.epoch);
        const searching = Boolean(recall)
            && recall.status === 'searching'
            && recall.consumed !== true
            && Number.isInteger(input.epoch)
            && recall.epoch === input.epoch;
        if (input.recallUnavailable === true) {
            // The block could not be built this round (transient failure):
            // leave the recall untouched so a later round can retry. This is
            // distinct from an empty block, which resolves to "nothing".
        } else if (eligible && typeof input.recallBlock === 'string' && input.recallBlock.length > 0) {
            ops.push({ action: 'set', key: RECALL_PROMPT_KEY, block: input.recallBlock });
            next.recallBlock = input.recallBlock;
            injectedRecall = true;
            recall = consumeReadyOnGeneration(recall, {
                epoch: input.epoch,
                newUserMessage: true,
            }).recall;
        } else if (eligible) {
            // Ready recall with no injectable content is closed, not retried later.
            recall = invalidateRecall(recall);
        } else if (searching && typeof input.searchingBlock === 'string' && input.searchingBlock.length > 0) {
            ops.push({ action: 'set', key: RECALL_PROMPT_KEY, block: input.searchingBlock });
            next.recallBlock = input.searchingBlock;
            injectedSearching = true;
        } else {
            recall = consumeReadyOnGeneration(recall, {
                epoch: input.epoch,
                newUserMessage: true,
            }).recall;
        }
        next.armedRecall = false;
        next.awaitingUserMessage = false;
    }

    if (next.stateAllowed) {
        const desired = normalizeBlocks(input.stateBlocks);
        if (!desired) return { ok: false, reason: 'blocks_invalid' };
        reconcileStateBlocks(next, desired, ops);
    }

    return { ok: true, state: next, recall, ops, injectedRecall, injectedSearching };
}

/**
 * Rescan presence after swipe/continue/regenerate and reconcile state blocks.
 */
export function mountStateBlocks(state, blocks) {
    if (!isValidState(state)) return { ok: false, reason: 'state_invalid' };
    const desired = normalizeBlocks(blocks);
    if (!desired) return { ok: false, reason: 'blocks_invalid' };

    const next = cloneState(state);
    const ops = [];
    if (!next.stateAllowed) {
        clearOpsForMounted(next, ops);
        return { ok: true, state: next, ops };
    }
    reconcileStateBlocks(next, desired, ops);
    return { ok: true, state: next, ops };
}

/**
 * Handle GENERATION_ENDED / GENERATION_STOPPED cleanup.
 * Recall is cleared unless the caller keeps it for a group wrapper round.
 * State blocks stay mounted until the next refresh or suppression.
 */
export function endGeneration(state, input = {}) {
    if (!isValidState(state)) return { ok: false, reason: 'state_invalid' };
    if (!input || typeof input !== 'object') return { ok: false, reason: 'input_invalid' };
    const keepRecall = input.keepRecall === undefined ? false : input.keepRecall;
    if (typeof keepRecall !== 'boolean') return { ok: false, reason: 'input_invalid' };

    const next = cloneState(state);
    const ops = [];

    if (next.suspended) {
        // End of a nested quiet/dry-run generation: restore the outer prompts
        // and keep the outer round active.
        if (next.recallBlock !== null) {
            ops.push({ action: 'set', key: RECALL_PROMPT_KEY, block: next.recallBlock });
        }
        for (const [avatar, block] of next.stateBlocks) {
            const key = statePromptKey(avatar);
            if (key) ops.push({ action: 'set', key, block });
        }
        next.suspended = false;
        next.armedRecall = false;
        next.awaitingUserMessage = false;
        return { ok: true, state: next, ops };
    }

    next.armedRecall = false;
    next.awaitingUserMessage = false;

    if (keepRecall) {
        next.roundActive = true;
        return { ok: true, state: next, ops };
    }
    if (next.recallBlock !== null) {
        ops.push({ action: 'clear', key: RECALL_PROMPT_KEY });
        next.recallBlock = null;
    }
    next.roundActive = false;
    next.roundMode = null;
    return { ok: true, state: next, ops };
}

/**
 * CHAT_CHANGED / CHAT_LOADED: clear every mounted prompt and reset lifecycle.
 */
export function resetInjectionState(state) {
    if (!isValidState(state)) return { ok: false, reason: 'state_invalid' };
    const next = createInjectionState();
    const ops = [];
    if (state.recallBlock !== null) {
        ops.push({ action: 'clear', key: RECALL_PROMPT_KEY });
    }
    clearOpsForMounted({ ...state, stateBlocks: new Map(state.stateBlocks) }, ops);
    return { ok: true, state: next, ops };
}
