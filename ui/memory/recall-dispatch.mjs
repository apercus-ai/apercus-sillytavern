/**
 * Recall tag capture gate for one generation instance.
 *
 * The caller resets state at GENERATION_STARTED (including swipe/continue)
 * and feeds the accumulated message text. The first complete tag dispatches
 * once; quiet, impersonate and dry runs never dispatch or touch the flag.
 */

import { hasRecallTag } from './tag-codec.mjs';

const SUPPRESSED_MODES = new Set(['quiet', 'impersonate']);

export function createRecallDispatchState() {
    return { dispatched: false };
}

/**
 * @param {{dispatched: boolean}} state
 * @param {{text: string, mode?: string, dryRun?: boolean}} input
 */
export function captureRecallTag(state, input) {
    if (!state || typeof state !== 'object' || typeof state.dispatched !== 'boolean') {
        return { ok: false, reason: 'state_invalid' };
    }
    if (!input || typeof input !== 'object' || typeof input.text !== 'string') {
        return { ok: false, reason: 'input_invalid' };
    }
    if (input.dryRun !== undefined && typeof input.dryRun !== 'boolean') {
        return { ok: false, reason: 'input_invalid' };
    }
    if (input.mode !== undefined && (typeof input.mode !== 'string' || input.mode.length === 0)) {
        return { ok: false, reason: 'input_invalid' };
    }

    if (input.dryRun === true || SUPPRESSED_MODES.has(input.mode)) {
        return { ok: true, dispatch: false, state: { dispatched: state.dispatched } };
    }
    if (state.dispatched || !hasRecallTag(input.text)) {
        return { ok: true, dispatch: false, state: { dispatched: state.dispatched } };
    }
    return { ok: true, dispatch: true, state: { dispatched: true } };
}
