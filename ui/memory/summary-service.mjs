/**
 * Summary batch runner: build, count, send, validate and retry once with the
 * schema embedded in the system prompt (`memory-retrieval.md` §3.2, §5.5).
 *
 * Pure ESM with all I/O injected: no SillyTavern imports, persistence, token
 * estimation or model access. The caller supplies `countRequestTokens` and
 * `requestChat`; both hooks receive the final request view including `model`.
 */

import { DEFAULT_OUTPUT_RESERVE_TOKENS } from './compression.mjs';
import {
    buildEntriesFromEvents,
    buildExistingEntities,
    buildSummaryRequest,
    parseSummaryOutput,
} from './summary-request.mjs';

const SUMMARY_FLOOR_ROLES = new Set(['user', 'assistant']);
const SUMMARY_MAX_ATTEMPTS = 2;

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

function floorsError(floors) {
    if (!Array.isArray(floors) || floors.length === 0) return 'floors_invalid';
    let previous = -1;
    for (let index = 0; index < floors.length; index += 1) {
        const floor = floors[index];
        if (!isPlainObject(floor)) return `floor_${index}_invalid`;
        if (!isNonNegativeInteger(floor.messageid)) return `floor_${index}_messageid_invalid`;
        if (!SUMMARY_FLOOR_ROLES.has(floor.role)) return `floor_${index}_role_invalid`;
        if (typeof floor.text !== 'string') return `floor_${index}_text_invalid`;
        if (typeof floor.hash !== 'string' || floor.hash.length === 0) {
            return `floor_${index}_hash_invalid`;
        }
        if (index > 0 && floor.messageid <= previous) return 'floors_order_invalid';
        previous = floor.messageid;
    }
    return null;
}

// §5.5: a whole-request count is admitted only as `exact` or as an `approx`
// count whose source explicitly declares a conservative upper bound.
function admittedCount(count) {
    if (!isPlainObject(count) || count.status !== 'ok' || count.scope !== 'request') return false;
    if (!isNonNegativeInteger(count.total)) return false;
    if (count.accuracy === 'exact') return true;
    return count.accuracy === 'approx' && count.bound === 'upper';
}

function countFailure(kind, sent, firstWasStructured) {
    if (sent === 0) return { ok: false, kind, sent: 0 };
    return { ok: false, kind, sent, structuredUnsupported: firstWasStructured };
}

/**
 * Summarize one selected batch of floors.
 *
 * The first attempt uses structured output unless `structuredSupported === false`;
 * any request failure or invalid output gets the single automatic retry with the
 * schema embedded in the system prompt. A count failure on the first attempt
 * stops before any model call and does not try the embedded variant.
 *
 * @param {{
 *   floors: Array<{messageid: number, role: 'user'|'assistant', text: string, hash: string}>,
 *   entries?: Array,
 *   config: {requestTokenBudget: number, prompt: string},
 *   profileText?: string,
 *   model: string,
 *   structuredSupported?: boolean,
 *   countRequestTokens: (request: {model: string, messages: Array, response_format?: object}) => Promise<object>,
 *   requestChat: (request: {model: string, messages: Array, response_format?: object}, meta: {task: 'summary', responseFormat?: object}) => Promise<{ok: true, text: string}|{ok: false, kind: string}>,
 *   outputReserve?: number
 * }} input
 */
export async function summarizeBatch(input) {
    if (!isPlainObject(input)) {
        return { ok: false, kind: 'request_invalid', reason: 'input_invalid', sent: 0 };
    }
    const {
        floors,
        entries = [],
        config,
        profileText,
        model,
        structuredSupported,
    } = input;
    const outputReserve = input.outputReserve === undefined
        ? DEFAULT_OUTPUT_RESERVE_TOKENS
        : input.outputReserve;
    if (!isNonNegativeInteger(outputReserve)) {
        return { ok: false, kind: 'request_invalid', reason: 'output_reserve_invalid', sent: 0 };
    }
    if (typeof model !== 'string' || model.trim().length === 0) {
        return { ok: false, kind: 'request_invalid', reason: 'model_invalid', sent: 0 };
    }
    if (typeof input.countRequestTokens !== 'function' || typeof input.requestChat !== 'function') {
        return { ok: false, kind: 'request_invalid', reason: 'hooks_invalid', sent: 0 };
    }
    // A missing or invalid budget is "no budget", never a default limit.
    if (!isPlainObject(config) || !isPositiveInteger(config.requestTokenBudget)) {
        return { ok: false, kind: 'count_unavailable', sent: 0 };
    }
    if (!Array.isArray(entries)) {
        return { ok: false, kind: 'request_invalid', reason: 'entries_invalid', sent: 0 };
    }
    if (profileText !== undefined && typeof profileText !== 'string') {
        return { ok: false, kind: 'request_invalid', reason: 'profile_text_invalid', sent: 0 };
    }
    const floorsProblem = floorsError(floors);
    if (floorsProblem) {
        return { ok: false, kind: 'request_invalid', reason: floorsProblem, sent: 0 };
    }

    const existingEntities = buildExistingEntities(entries);
    const messageids = floors.map((floor) => floor.messageid);
    const firstWasStructured = structuredSupported !== false;
    let sent = 0;

    for (let attempt = 1; attempt <= SUMMARY_MAX_ATTEMPTS; attempt += 1) {
        const useStructured = attempt === 1 ? firstWasStructured : false;
        const built = buildSummaryRequest({
            prompt: config.prompt,
            existingEntities,
            profileText,
            floors: floors.map(({ messageid, role, text }) => ({ messageid, role, text })),
            useStructuredOutput: useStructured,
        });
        if (!built.ok) {
            return { ok: false, kind: 'request_invalid', reason: built.reason, sent };
        }
        const requestView = { model, ...built.request };
        const count = await callSafely(input.countRequestTokens, requestView);
        if (!admittedCount(count)) {
            return countFailure('count_unavailable', sent, firstWasStructured);
        }
        if (count.total + outputReserve > config.requestTokenBudget) {
            return countFailure('over_budget', sent, firstWasStructured);
        }

        sent += 1;
        const response = await callSafely(input.requestChat, requestView, {
            task: 'summary',
            responseFormat: built.request.response_format,
        });
        if (!response || response.ok !== true || typeof response.text !== 'string') {
            if (attempt < SUMMARY_MAX_ATTEMPTS) continue;
            return {
                ok: false,
                kind: 'request_failed',
                sent,
                structuredUnsupported: firstWasStructured,
            };
        }
        const parsed = parseSummaryOutput(response.text, { messageids });
        if (!parsed.ok) {
            if (attempt < SUMMARY_MAX_ATTEMPTS) continue;
            return {
                ok: false,
                kind: 'invalid_output',
                sent,
                structuredUnsupported: firstWasStructured,
            };
        }
        return {
            ok: true,
            events: parsed.events,
            structured: useStructured,
            fallbackUsed: attempt === 2 && firstWasStructured,
            sent,
        };
    }
    return { ok: false, kind: 'request_failed', sent };
}

/**
 * Map the runner's floors (`{messageid, role, text, hash}`) to the batch floor
 * shape `buildEntriesFromEvents` expects and build the Entry objects + roster
 * ops for one batch. Nothing is mutated.
 *
 * @param {{
 *   events: Array,
 *   floors: Array<{messageid: number, role: string, text: string, hash: string}>,
 *   batchId: number
 * }} input
 */
export function prepareSummaryWrite(input) {
    if (!isPlainObject(input)) return { ok: false, reason: 'input_invalid' };
    const { events, floors, batchId } = input;
    if (!Array.isArray(floors) || floors.length === 0) return { ok: false, reason: 'floors_invalid' };
    const batchFloors = [];
    for (const floor of floors) {
        if (!isPlainObject(floor)
            || !isNonNegativeInteger(floor.messageid)
            || !SUMMARY_FLOOR_ROLES.has(floor.role)
            || typeof floor.hash !== 'string'
            || floor.hash.length === 0) {
            return { ok: false, reason: 'floors_invalid' };
        }
        batchFloors.push({ messageid: floor.messageid, hash: floor.hash, role: floor.role });
    }
    return buildEntriesFromEvents({ events, batch: { batchId, floors: batchFloors } });
}
