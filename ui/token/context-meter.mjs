/**
 * Runtime context meter for the Apercus memory panel (docs/memory-retrieval.md
 * §5.2/§5.7/§5.8, docs/api/api.md memory-1).
 *
 * Responsibilities:
 * - debounce structure changes (~600ms), rebuild local component composition;
 * - anchor real usage on usage-anchor + last-request snapshot;
 * - schedule low-frequency official preview count (single in-flight, min
 *   interval, seq/hash stale discard, 429 backoff, other failures keep local
 *   and mark uncalibrated); the preview/dry-run stage is exposed separately so
 *   generation start never waits for the untimed official count request;
 * - expose a view model for the memory panel.
 *
 * No SillyTavern imports, no storage, no persisted request text. Callers inject
 * read-only providers and the local composer/counter.
 */

import {
    createContextComposer,
    hashStructure,
} from './context-composer.mjs';
import { BUDGET_DEFAULTS } from './budget.mjs';
import {
    createLastRequestSnapshot,
    createLastRequestStore,
    isLastRequestSnapshotValid,
} from './last-request.mjs';
import { createUsageAnchorTracker } from './usage-anchor.mjs';
import {
    LOCAL_TOKENIZER,
    sameTokenizer,
    tokenizerHasExactKeys,
} from './model-assets.mjs';
import { stripRecallTags } from '../memory/tag-codec.mjs';

export const DEFAULT_DEBOUNCE_MS = 600;
export const DEFAULT_MIN_INTERVAL_MS = 4000;
export const DEFAULT_BACKOFF_MS = 30000;
export const DEFAULT_MAX_BACKOFF_MS = 300000;

function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonEmptyString(value) {
    return typeof value === 'string' && value.length > 0;
}

function isNonNegativeInteger(value) {
    return Number.isInteger(value) && value >= 0;
}

function isRevisionValue(value) {
    return isNonNegativeInteger(value) || isNonEmptyString(value);
}

function normalizeIdentity(raw) {
    if (!isPlainObject(raw)) return null;
    if (!isNonEmptyString(raw.chatId) || !isNonEmptyString(raw.modelId)) return null;
    if (!isNonEmptyString(raw.catalogRevision)) return null;
    if (!isRevisionValue(raw.epoch)) return null;
    return {
        chatId: raw.chatId,
        modelId: raw.modelId,
        catalogRevision: raw.catalogRevision,
        epoch: raw.epoch,
    };
}

function sameIdentity(left, right) {
    if (!left || !right) return false;
    return left.chatId === right.chatId
        && left.modelId === right.modelId
        && left.catalogRevision === right.catalogRevision
        && left.epoch === right.epoch;
}

function readComponentLabel(component) {
    const id = typeof component.id === 'string' ? component.id : '';
    const kind = typeof component.kind === 'string' ? component.kind : '';
    const lower = `${kind} ${id}`.toLowerCase();
    if (lower.includes('world')) return '世界书';
    if (lower.includes('preset') || lower.includes('system')) return '预设提示';
    if (lower.includes('state')) return '状态块';
    if (lower.includes('roster')) return '人物名册';
    if (lower.includes('recall')) return '召回注入';
    if (lower.includes('profile')) return '画像';
    if (lower.includes('config')) return '配置注入';
    if (id.length > 0) return id;
    return '固定注入';
}

function buildMessageViews(chat) {
    if (!Array.isArray(chat)) return [];
    const views = [];
    for (let messageid = 0; messageid < chat.length; messageid += 1) {
        const item = chat[messageid];
        if (!isPlainObject(item)) continue;
        const rawText = typeof item.mes === 'string'
            ? item.mes
            : (typeof item.text === 'string' ? item.text : '');
        let text;
        try {
            text = stripRecallTags(rawText);
        } catch {
            text = rawText;
        }
        const role = item.role === 'tool'
            ? 'tool'
            : (item.is_user === true ? 'user' : 'assistant');
        const view = {
            messageid,
            text,
            role,
            is_system: item.is_system === true,
        };
        if (isPlainObject(item.extra)) view.extra = item.extra;
        else if (item.extra && typeof item.extra === 'object') view.extra = item.extra;
        views.push(view);
    }
    return views;
}

function fixedStructureKeyOf(composition) {
    if (!isPlainObject(composition)) return null;
    const components = Array.isArray(composition.components)
        ? composition.components.map((component) => ({
            id: component.id,
            kind: component.kind,
            structureHash: component.structureHash,
        }))
        : [];
    return hashStructure({
        model: composition.model,
        tokenizer: composition.tokenizer,
        components,
    });
}

function normalizeOfficialResult(result, identity) {
    if (!isPlainObject(result)) return { ok: false, reason: 'count_invalid_response' };
    if (result.status !== 'ok') {
        return {
            ok: false,
            reason: typeof result.reason === 'string' && result.reason.length > 0
                ? result.reason
                : 'count_unavailable',
        };
    }
    if (!Number.isInteger(result.total) || result.total < 0) {
        return { ok: false, reason: 'count_invalid_response' };
    }
    if (result.scope !== undefined && result.scope !== 'request') {
        return { ok: false, reason: 'count_invalid_response' };
    }
    if (result.accuracy !== 'exact' && result.accuracy !== 'approx' && result.accuracy !== 'rough') {
        return { ok: false, reason: 'count_invalid_response' };
    }
    if (result.model !== undefined && result.model !== identity.modelId) {
        return { ok: false, reason: 'count_invalid_response' };
    }
    const official = {
        total: result.total,
        accuracy: result.accuracy,
        scope: 'request',
        source: 'gateway',
        tokenizer: isPlainObject(result.tokenizer) ? { ...result.tokenizer } : null,
    };
    if (isNonEmptyString(result.countedBy)) official.countedBy = result.countedBy;
    return { ok: true, value: official };
}

function looksRateLimited(value) {
    if (!isPlainObject(value)) return false;
    if (value.status === 429 || value.code === 429) return true;
    if (value.reason === 'count_rate_limited' || value.reason === 'rate_limited'
        || value.code === 'count_rate_limited' || value.code === 'rate_limited') {
        return true;
    }
    if (isPlainObject(value.error) && looksRateLimited(value.error)) return true;
    if (isPlainObject(value.json) && isPlainObject(value.json.error)
        && looksRateLimited(value.json.error)) {
        return true;
    }
    return false;
}

/**
 * @param {{
 *   getIdentity: () => ({chatId:string, modelId:string, catalogRevision:string, epoch:number|string}|null),
 *   getChat?: () => Array,
 *   getComponents?: () => Array|Promise<Array>,
 *   getDraft?: () => string|Array|null,
 *   getRecallReserve?: () => number,
 *   getRecallReserveSnapshot?: () => number,
 *   getContextTokenBudget?: () => number,
 *   getTriggerRatio?: () => number,
 *   getOfficialRequest?: (info: object) => object|Promise<object|null>|null,
 *   getPreviewRequest?: (info: object) => object|Promise<object|null>|null,
 *   countOfficialPreview?: (request: object, options: object) => object|Promise<object>,
 *   countRequestTokens?: (request: object, options: object) => object|Promise<object>,
 *   composer?: object,
 *   counter?: object,
 *   cache?: object,
 *   lastRequestStore?: object,
 *   usageAnchor?: object,
 *   debounceMs?: number,
 *   minIntervalMs?: number,
 *   backoffMs?: number,
 *   maxBackoffMs?: number,
 *   timers?: {setTimeout?: Function, clearTimeout?: Function},
 *   now?: () => number,
 *   onUpdate?: (view: object) => void,
 * }} deps
 */
export function createContextMeter(deps) {
    if (!isPlainObject(deps) || typeof deps.getIdentity !== 'function') {
        throw new TypeError('deps.getIdentity is required');
    }
    const rawDeps = deps;
    const now = typeof rawDeps.now === 'function' ? rawDeps.now : () => Date.now();
    const timerApi = isPlainObject(rawDeps.timers) ? rawDeps.timers : {};
    const setTimeoutFn = typeof timerApi.setTimeout === 'function'
        ? timerApi.setTimeout
        : (typeof globalThis.setTimeout === 'function' ? globalThis.setTimeout.bind(globalThis) : null);
    const clearTimeoutFn = typeof timerApi.clearTimeout === 'function'
        ? timerApi.clearTimeout
        : (typeof globalThis.clearTimeout === 'function' ? globalThis.clearTimeout.bind(globalThis) : null);
    const debounceMs = Number.isInteger(rawDeps.debounceMs) && rawDeps.debounceMs >= 0
        ? rawDeps.debounceMs
        : DEFAULT_DEBOUNCE_MS;
    const minIntervalMs = Number.isInteger(rawDeps.minIntervalMs) && rawDeps.minIntervalMs >= 0
        ? rawDeps.minIntervalMs
        : DEFAULT_MIN_INTERVAL_MS;
    const baseBackoffMs = Number.isInteger(rawDeps.backoffMs) && rawDeps.backoffMs >= 0
        ? rawDeps.backoffMs
        : DEFAULT_BACKOFF_MS;
    const maxBackoffMs = Number.isInteger(rawDeps.maxBackoffMs) && rawDeps.maxBackoffMs >= baseBackoffMs
        ? rawDeps.maxBackoffMs
        : Math.max(DEFAULT_MAX_BACKOFF_MS, baseBackoffMs);
    const onUpdate = typeof rawDeps.onUpdate === 'function' ? rawDeps.onUpdate : () => {};
    const composer = isPlainObject(rawDeps.composer) && typeof rawDeps.composer.compose === 'function'
        ? rawDeps.composer
        : createContextComposer({
            counter: rawDeps.counter,
            cache: rawDeps.cache,
        });
    const lastRequestStore = isPlainObject(rawDeps.lastRequestStore)
        && typeof rawDeps.lastRequestStore.set === 'function'
        && typeof rawDeps.lastRequestStore.clear === 'function'
        ? rawDeps.lastRequestStore
        : createLastRequestStore();
    const usageAnchor = isPlainObject(rawDeps.usageAnchor)
        && typeof rawDeps.usageAnchor.recordActualUsage === 'function'
        && typeof rawDeps.usageAnchor.estimate === 'function'
        ? rawDeps.usageAnchor
        : createUsageAnchorTracker();

    let disposed = false;
    let identity = null;
    let revision = 0;
    let local = null;
    let localError = null;
    let actualObserved = null;
    let official = null;
    let previewRequest = null;
    let debounceTimer = null;
    let localBuildSeq = 0;
    let calibrationSequence = 0;
    let calibrationTask = null;
    let calibrationPreviewGate = null;
    const captureRequests = new Map();

    const calibration = {
        status: 'idle', // idle|pending|in_flight|official|backoff|failed
        failure: null,
        uncalibrated: false,
        inFlight: null,
        timer: null,
        nextAllowedAt: 0,
        backoffMs: baseBackoffMs,
        pendingAfterFlight: false,
    };

    function maybeUnref(handle) {
        if (handle && typeof handle.unref === 'function') {
            try { handle.unref(); } catch { /* ignore */ }
        }
        return handle;
    }

    function readIdentity() {
        try {
            return normalizeIdentity(rawDeps.getIdentity());
        } catch {
            return null;
        }
    }

    function clearTimer(handle) {
        if (handle !== null && handle !== undefined && typeof clearTimeoutFn === 'function') {
            try { clearTimeoutFn(handle); } catch { /* ignore */ }
        }
    }

    function clearDebounce() {
        if (debounceTimer !== null) {
            clearTimer(debounceTimer);
            debounceTimer = null;
        }
    }

    function clearCalibrationTimer() {
        if (calibration.timer !== null) {
            clearTimer(calibration.timer);
            calibration.timer = null;
        }
    }

    function clearCalibrationFields() {
        clearCalibrationTimer();
        calibration.status = 'idle';
        calibration.failure = null;
        calibration.uncalibrated = false;
        calibration.inFlight = null;
        calibration.nextAllowedAt = 0;
        calibration.backoffMs = baseBackoffMs;
        calibration.pendingAfterFlight = false;
        calibrationSequence += 1;
    }

    function resetInternal() {
        clearDebounce();
        clearCalibrationFields();
        localBuildSeq += 1;
        local = null;
        localError = null;
        actualObserved = null;
        official = null;
        previewRequest = null;
        captureRequests.clear();
        if (typeof composer.clearCache === 'function') {
            try { composer.clearCache(); } catch { /* ignore */ }
        }
        if (typeof lastRequestStore.clear === 'function') lastRequestStore.clear();
        if (typeof usageAnchor.reset === 'function') usageAnchor.reset();
    }

    function ensureIdentity() {
        const current = readIdentity();
        if (identity === null) {
            identity = current;
            return current;
        }
        if (!current || !sameIdentity(current, identity)) {
            resetInternal();
            identity = current;
            return current;
        }
        return current;
    }

    function emitUpdate() {
        if (disposed) return;
        try {
            onUpdate(getView());
        } catch {
            // panel update failures must not break counting
        }
    }

    function readBudget() {
        let value;
        try {
            value = typeof rawDeps.getContextTokenBudget === 'function'
                ? rawDeps.getContextTokenBudget()
                : undefined;
        } catch {
            return null;
        }
        if (value === undefined) return BUDGET_DEFAULTS.contextTokenBudget;
        if (!Number.isInteger(value) || value < 1) return null;
        return value;
    }

    function readTriggerRatio() {
        let value;
        try {
            value = typeof rawDeps.getTriggerRatio === 'function'
                ? rawDeps.getTriggerRatio()
                : undefined;
        } catch {
            return BUDGET_DEFAULTS.compressionTriggerRatio;
        }
        if (value === undefined) return BUDGET_DEFAULTS.compressionTriggerRatio;
        if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value > 1) {
            return BUDGET_DEFAULTS.compressionTriggerRatio;
        }
        return value;
    }

    async function resolveComponents() {
        if (typeof rawDeps.getComponents !== 'function') return [];
        const value = await rawDeps.getComponents();
        if (!Array.isArray(value)) throw new Error('components_invalid');
        return value;
    }

    function normalizeRecallReserveGetter(getter) {
        if (typeof getter !== 'function') return 0;
        const value = getter();
        if (value === undefined || value === null) return 0;
        if (!isNonNegativeInteger(value)) throw new Error('recall_reserve_invalid');
        return value;
    }

    function resolveRecallReserve() {
        return normalizeRecallReserveGetter(rawDeps.getRecallReserve);
    }

    function resolveRecallReserveSnapshot() {
        if (typeof rawDeps.getRecallReserveSnapshot === 'function') {
            return normalizeRecallReserveGetter(rawDeps.getRecallReserveSnapshot);
        }
        return resolveRecallReserve();
    }

    function readDraft() {
        if (typeof rawDeps.getDraft !== 'function') return '';
        try {
            const value = rawDeps.getDraft();
            if (typeof value === 'string' || value === null || value === undefined
                || Array.isArray(value)) {
                return value;
            }
            return '';
        } catch {
            return '';
        }
    }

    function readChat() {
        if (typeof rawDeps.getChat !== 'function') return [];
        try {
            const chat = rawDeps.getChat();
            return Array.isArray(chat) ? chat : [];
        } catch {
            return [];
        }
    }

    function composeWith({ modelIdentity, messages, components, draft, recallReserve }) {
        return composer.compose({
            model: modelIdentity.modelId,
            chatId: modelIdentity.chatId,
            catalogRevision: modelIdentity.catalogRevision,
            components,
            messages,
            draft,
            recallReserve,
        });
    }

    function makeLocalEntry(composition, buildIdentity, buildRevision) {
        const fixedStructureKey = fixedStructureKeyOf(composition);
        if (!fixedStructureKey) return null;
        return {
            composition,
            fixedStructureKey,
            fullStructureHash: composition.structureHash,
            revision: buildRevision,
            identity: { ...buildIdentity },
            computedAt: now(),
        };
    }

    function officialIsCurrent() {
        if (!official || !local) return null;
        if (official.fullStructureHash !== local.fullStructureHash) return null;
        if (official.fixedStructureKey !== local.fixedStructureKey) return null;
        return official;
    }

    function scheduleCalibration(delayMs) {
        if (disposed || typeof setTimeoutFn !== 'function') return;
        clearCalibrationTimer();
        const delay = Math.max(0, Number.isFinite(delayMs) ? delayMs : 0);
        calibration.timer = maybeUnref(setTimeoutFn(() => {
            calibration.timer = null;
            void startCalibration();
        }, delay));
    }

    function schedulePendingAfterFlight() {
        if (!calibration.pendingAfterFlight || disposed) return;
        if (!local) return;
        calibration.pendingAfterFlight = false;
        const delay = Math.max(0, calibration.nextAllowedAt - now());
        scheduleCalibration(delay);
    }

    function normalizeOfficialRequest(value, currentIdentity) {
        if (value === null || value === undefined) return null;
        let request = value;
        let dryRun = false;
        if (isPlainObject(value) && isPlainObject(value.request) && !Array.isArray(value.messages)) {
            request = value.request;
            dryRun = value.dryRun === true || value.preview === true;
        }
        if (!isPlainObject(request) || !Array.isArray(request.messages) || request.messages.length === 0) {
            return null;
        }
        const model = typeof request.model === 'string' && request.model.length > 0
            ? request.model
            : currentIdentity.modelId;
        if (model !== currentIdentity.modelId) return null;
        return {
            request: { ...request, model },
            dryRun,
        };
    }

    async function resolveOfficialRequest(currentIdentity) {
        const info = {
            identity: { ...currentIdentity },
            chatId: currentIdentity.chatId,
            modelId: currentIdentity.modelId,
            epoch: currentIdentity.epoch,
            revision,
            structureHash: local ? local.fullStructureHash : null,
        };
        let value = null;
        try {
            if (typeof rawDeps.getOfficialRequest === 'function') {
                value = await rawDeps.getOfficialRequest(info);
            } else if (typeof rawDeps.getPreviewRequest === 'function') {
                value = await rawDeps.getPreviewRequest(info);
            } else if (previewRequest !== null) {
                value = previewRequest;
            }
        } catch {
            return null;
        }
        const normalized = normalizeOfficialRequest(value, currentIdentity);
        if (!normalized) return null;
        return normalized;
    }

    async function maybeStartCalibration(onPreviewSettled) {
        if (disposed) return;
        const currentIdentity = ensureIdentity();
        if (!currentIdentity || !local) return;
        if (calibration.inFlight !== null) {
            calibration.pendingAfterFlight = true;
            return;
        }
        const nowMs = now();
        if (nowMs < calibration.nextAllowedAt) {
            scheduleCalibration(calibration.nextAllowedAt - nowMs);
            return;
        }
        const countPreview = typeof rawDeps.countOfficialPreview === 'function'
            ? rawDeps.countOfficialPreview
            : (typeof rawDeps.countRequestTokens === 'function' ? rawDeps.countRequestTokens : null);
        if (countPreview === null) {
            // No official count provider: local preview stays pending and
            // explicitly uncalibrated, no failure traffic.
            if (calibration.status !== 'failed' && calibration.status !== 'backoff') {
                calibration.status = 'pending';
            }
            calibration.uncalibrated = true;
            emitUpdate();
            return;
        }
        const seq = calibrationSequence + 1;
        calibrationSequence = seq;
        const requestInfo = {
            seq,
            revision,
            hash: local.fullStructureHash,
            fixedStructureKey: local.fixedStructureKey,
            identity: { ...currentIdentity },
            startedAt: nowMs,
        };
        calibration.inFlight = requestInfo;
        calibration.status = 'in_flight';
        calibration.pendingAfterFlight = false;
        calibration.nextAllowedAt = nowMs + minIntervalMs;
        emitUpdate();

        let officialRequest = null;
        try {
            officialRequest = await resolveOfficialRequest(currentIdentity);
        } finally {
            // The preview/dry-run stage ends here. The official count below
            // stays in the background; callers gating generation only need
            // this stage and never wait for untimed network completion.
            if (typeof onPreviewSettled === 'function') onPreviewSettled();
        }
        if (disposed || calibration.inFlight !== requestInfo) return;
        if (!officialRequest) {
            calibration.inFlight = null;
            calibration.status = 'pending';
            calibration.uncalibrated = true;
            emitUpdate();
            return;
        }
        // Do not send a count for a stale structure assembled while resolving.
        if (requestInfo.seq !== calibrationSequence
            || requestInfo.revision !== revision
            || !local || local.fullStructureHash !== requestInfo.hash
            || !sameIdentity(identity, requestInfo.identity)) {
            calibration.inFlight = null;
            calibration.status = 'pending';
            calibration.uncalibrated = true;
            emitUpdate();
            schedulePendingAfterFlight();
            return;
        }

        let result;
        let thrown = null;
        try {
            result = await countPreview(officialRequest.request, {
                model: currentIdentity.modelId,
                source: 'gateway',
                dryRun: officialRequest.dryRun === true,
            });
        } catch (error) {
            thrown = error;
        }
        // Stale response check: sequence, revision, structure hash and identity.
        const stale = disposed
            || requestInfo.seq !== calibrationSequence
            || requestInfo.revision !== revision
            || !local
            || local.fullStructureHash !== requestInfo.hash
            || !identity
            || !sameIdentity(identity, requestInfo.identity);
        if (calibration.inFlight === requestInfo) calibration.inFlight = null;
        if (stale) {
            calibration.status = 'pending';
            calibration.uncalibrated = true;
            emitUpdate();
            schedulePendingAfterFlight();
            return;
        }

        const rateLimited = looksRateLimited(result) || looksRateLimited(thrown);
        if (rateLimited) {
            calibration.status = 'backoff';
            calibration.failure = 'count_rate_limited';
            calibration.uncalibrated = true;
            calibration.pendingAfterFlight = false;
            const delay = calibration.backoffMs;
            calibration.backoffMs = Math.min(
                Math.max(delay * 2, baseBackoffMs),
                maxBackoffMs,
            );
            calibration.nextAllowedAt = now() + delay;
            emitUpdate();
            scheduleCalibration(delay);
            return;
        }
        if (thrown !== null) {
            calibration.status = 'failed';
            calibration.failure = 'count_failed';
            calibration.uncalibrated = true;
            calibration.pendingAfterFlight = false;
            emitUpdate();
            return;
        }
        const normalized = normalizeOfficialResult(result, currentIdentity);
        if (!normalized.ok) {
            calibration.status = 'failed';
            calibration.failure = normalized.reason;
            calibration.uncalibrated = true;
            calibration.pendingAfterFlight = false;
            emitUpdate();
            return;
        }
        official = {
            ...normalized.value,
            revision: requestInfo.revision,
            fullStructureHash: requestInfo.hash,
            fixedStructureKey: requestInfo.fixedStructureKey,
            at: now(),
            dryRun: officialRequest.dryRun === true,
        };
        calibration.status = 'official';
        calibration.failure = null;
        calibration.uncalibrated = false;
        calibration.backoffMs = baseBackoffMs;
        calibration.pendingAfterFlight = false;
        emitUpdate();
    }

    function startCalibration() {
        if (calibrationTask !== null) {
            if (calibration.inFlight !== null) calibration.pendingAfterFlight = true;
            return calibrationTask;
        }
        let resolvePreview;
        const previewPromise = new Promise((resolve) => { resolvePreview = resolve; });
        const previewGate = {
            promise: previewPromise,
            settled: false,
            settle() {
                if (this.settled) return;
                this.settled = true;
                resolvePreview();
            },
        };
        calibrationPreviewGate = previewGate;
        const task = Promise.resolve()
            .then(() => maybeStartCalibration(() => previewGate.settle()))
            .catch(() => undefined)
            .finally(() => {
                previewGate.settle();
                if (calibrationTask === task) calibrationTask = null;
                if (calibrationPreviewGate === previewGate) calibrationPreviewGate = null;
            });
        calibrationTask = task;
        return task;
    }

    function waitForCalibration() {
        return calibrationTask === null ? Promise.resolve() : calibrationTask;
    }

    function waitForCalibrationPreview() {
        if (calibrationPreviewGate === null || calibrationPreviewGate.settled) {
            return Promise.resolve();
        }
        return calibrationPreviewGate.promise;
    }

    async function rebuildLocal({ calibrate }) {
        const currentIdentity = ensureIdentity();
        if (!currentIdentity) {
            localError = 'identity_unavailable';
            emitUpdate();
            return { ok: false, reason: localError };
        }
        const buildSeq = localBuildSeq + 1;
        localBuildSeq = buildSeq;
        const buildRevision = revision;
        try {
            const components = await resolveComponents();
            const messages = buildMessageViews(readChat());
            const draft = readDraft();
            const recallReserve = resolveRecallReserve();
            const composition = await composeWith({
                modelIdentity: currentIdentity,
                messages,
                components,
                draft,
                recallReserve,
            });
            if (disposed || buildSeq !== localBuildSeq) return { ok: false, reason: 'stale' };
            const latestIdentity = ensureIdentity();
            const changed = revision !== buildRevision
                || !latestIdentity
                || !sameIdentity(latestIdentity, currentIdentity);
            if (changed || !composition || composition.ok !== true) {
                if (!changed && composition && composition.ok !== true) {
                    localError = typeof composition.reason === 'string'
                        ? composition.reason
                        : 'compose_failed';
                    calibration.uncalibrated = true;
                    if (calibration.status !== 'in_flight' && calibration.status !== 'backoff') {
                        calibration.status = 'failed';
                        calibration.failure = localError;
                    }
                    emitUpdate();
                    return { ok: false, reason: localError };
                }
                return { ok: false, reason: 'stale' };
            }
            const entry = makeLocalEntry(composition, currentIdentity, buildRevision);
            if (!entry) {
                localError = 'composition_invalid';
                calibration.uncalibrated = true;
                emitUpdate();
                return { ok: false, reason: localError };
            }
            local = entry;
            localError = null;
            const currentOfficial = officialIsCurrent();
            if (!currentOfficial) {
                calibration.uncalibrated = true;
                if (calibration.status !== 'failed' && calibration.status !== 'backoff'
                    && calibration.status !== 'in_flight') {
                    calibration.status = 'pending';
                }
            } else {
                calibration.uncalibrated = false;
                if (calibration.status !== 'in_flight') calibration.status = 'official';
            }
            emitUpdate();
            if (calibrate) void startCalibration();
            return { ok: true, composition };
        } catch (error) {
            if (disposed || buildSeq !== localBuildSeq) return { ok: false, reason: 'stale' };
            localError = error && typeof error.message === 'string' && error.message.length > 0
                ? error.message
                : 'compose_failed';
            // Keep last valid local value if identity still matches; mark uncalibrated.
            calibration.uncalibrated = true;
            if (calibration.status !== 'in_flight' && calibration.status !== 'backoff') {
                calibration.status = 'failed';
                calibration.failure = localError;
            }
            emitUpdate();
            return { ok: false, reason: localError };
        }
    }

    function markStructureChanged(reason) {
        if (disposed) return;
        ensureIdentity();
        revision += 1;
        clearDebounce();
        clearCalibrationTimer();
        if (local) {
            // Existing official preview belongs to the old structure hash.
            if (calibration.status !== 'in_flight' && calibration.status !== 'backoff'
                && calibration.status !== 'failed') {
                calibration.status = 'pending';
            }
            calibration.uncalibrated = true;
        } else if (calibration.status === 'idle' || calibration.status === 'official') {
            calibration.status = 'pending';
            calibration.uncalibrated = true;
        }
        emitUpdate();
        if (typeof setTimeoutFn !== 'function') {
            void rebuildLocal({ calibrate: true });
            return;
        }
        debounceTimer = maybeUnref(setTimeoutFn(() => {
            debounceTimer = null;
            void rebuildLocal({ calibrate: true });
        }, debounceMs));
        void reason;
    }

    async function refreshLocalNow(options = {}) {
        const calibrate = options && options.calibrate === true;
        clearDebounce();
        return rebuildLocal({ calibrate });
    }

    function reset() {
        ensureIdentity(); // sync identity before reset (may already reset)
        clearDebounce();
        clearCalibrationFields();
        localBuildSeq += 1;
        local = null;
        localError = null;
        actualObserved = null;
        official = null;
        previewRequest = null;
        captureRequests.clear();
        if (typeof composer.clearCache === 'function') {
            try { composer.clearCache(); } catch { /* ignore */ }
        }
        if (typeof lastRequestStore.clear === 'function') lastRequestStore.clear();
        if (typeof usageAnchor.reset === 'function') usageAnchor.reset();
        identity = readIdentity();
        revision += 1;
        emitUpdate();
    }

    function handleChatChanged() {
        reset();
        markStructureChanged('chat');
    }

    function notePreviewRequest(request, options = {}) {
        if (disposed) return false;
        const currentIdentity = ensureIdentity();
        if (!currentIdentity) return false;
        const normalized = normalizeOfficialRequest(request, currentIdentity);
        if (!normalized) return false;
        previewRequest = {
            request: normalized.request,
            dryRun: options && options.dryRun === false ? false : true,
            revision,
            at: now(),
        };
        return true;
    }

    function noteRequestPaired(pairing) {
        if (disposed || !isPlainObject(pairing)) return null;
        const eventIdentity = normalizeIdentity(pairing.identity);
        if (!eventIdentity || !isNonEmptyString(pairing.model)) return null;
        if (!isRevisionValue(pairing.requestSeq)) return null;
        const chatSnapshot = readChat().slice();
        let recallReserve;
        try {
            recallReserve = resolveRecallReserveSnapshot();
        } catch {
            return null;
        }
        const capture = (async () => {
            try {
                const components = await resolveComponents();
                const messages = buildMessageViews(chatSnapshot);
                const composition = await composeWith({
                    modelIdentity: eventIdentity,
                    messages,
                    components,
                    draft: '',
                    recallReserve,
                });
                if (!composition || composition.ok !== true) return null;
                const entry = makeLocalEntry(composition, eventIdentity, revision);
                if (!entry) return null;
                return {
                    identity: { ...eventIdentity },
                    requestSeq: pairing.requestSeq,
                    model: pairing.model,
                    composition,
                    fixedStructureKey: entry.fixedStructureKey,
                    fullStructureHash: entry.fullStructureHash,
                    historyTokens: composition.breakdown.historyTokens,
                    recallTokens: composition.breakdown.recallReserve,
                    // 锚点基线对应已经发出的请求，不包含下一轮草稿预留；
                    // 若把 capture 的 512 空草稿预留算进来，后续带草稿的
                    // 本地增量会把它抵消成负数，锚定总数会跌到 0。
                    localTokens: composition.breakdown.totalTokens - composition.breakdown.draftTokens,
                };
            } catch {
                return null;
            }
        })();
        captureRequests.set(pairing.requestSeq, capture);
        if (captureRequests.size > 32) {
            const oldest = captureRequests.keys().next().value;
            if (oldest !== pairing.requestSeq) captureRequests.delete(oldest);
        }
        return capture;
    }

    async function recordActualUsage(event) {
        if (disposed) return { ok: false, reason: 'disposed' };
        if (!isPlainObject(event) || !isPlainObject(event.usage)) {
            return { ok: false, reason: 'usage_invalid' };
        }
        const currentIdentity = ensureIdentity();
        const eventIdentity = normalizeIdentity(event.identity);
        if (!currentIdentity || !eventIdentity || !sameIdentity(currentIdentity, eventIdentity)) {
            return { ok: false, reason: 'identity_mismatch' };
        }
        if (event.source !== 'actual' || event.accuracy !== 'exact' || event.scope !== 'request') {
            return { ok: false, reason: 'source_invalid' };
        }
        if (event.model !== currentIdentity.modelId) {
            return { ok: false, reason: 'model_mismatch' };
        }
        if (typeof event.requestSeq !== 'number' && typeof event.requestSeq !== 'string') {
            return { ok: false, reason: 'request_seq_invalid' };
        }
        const usage = event.usage;
        if (!isNonNegativeInteger(usage.input_tokens)
            || !isNonNegativeInteger(usage.output_tokens)
            || !isNonNegativeInteger(usage.cached_tokens)
            || usage.cached_tokens > usage.input_tokens) {
            return { ok: false, reason: 'usage_invalid' };
        }
        const validTokenizer = event.tokenizer !== null
            && event.tokenizer !== undefined
            && tokenizerHasExactKeys(event.tokenizer)
            && sameTokenizer(event.tokenizer, LOCAL_TOKENIZER);
        const nowMs = now();
        // Always keep the observed actual metadata for the panel, even if it
        // cannot become a budget anchor (e.g. tokenizer omitted).
        actualObserved = {
            totalInputTokens: usage.input_tokens,
            outputTokens: usage.output_tokens,
            cachedTokens: usage.cached_tokens,
            accuracy: 'exact',
            source: 'actual',
            scope: 'request',
            model: event.model,
            requestSeq: event.requestSeq,
            tokenizer: validTokenizer ? { ...LOCAL_TOKENIZER } : null,
            at: nowMs,
            anchored: false,
        };
        if (!validTokenizer) {
            emitUpdate();
            return { ok: false, reason: 'tokenizer_unavailable' };
        }

        let capture = null;
        const pending = captureRequests.get(event.requestSeq);
        if (pending) {
            captureRequests.delete(event.requestSeq);
            capture = await pending;
        }
        const latestIdentity = ensureIdentity();
        if (!latestIdentity || !sameIdentity(latestIdentity, currentIdentity)) {
            return { ok: false, reason: 'identity_changed' };
        }
        if (!capture || !sameIdentity(capture.identity, currentIdentity)) {
            emitUpdate();
            return { ok: false, reason: 'local_context_unavailable' };
        }

        const snapshotInput = {
            chatId: currentIdentity.chatId,
            modelId: currentIdentity.modelId,
            catalogRevision: currentIdentity.catalogRevision,
            epoch: currentIdentity.epoch,
            requestSeq: event.requestSeq,
            structureKey: capture.fixedStructureKey,
            source: 'actual',
            totalInputTokens: usage.input_tokens,
            historyTokens: capture.historyTokens,
            recallTokens: capture.recallTokens,
            accuracy: 'exact',
            tokenizer: { ...LOCAL_TOKENIZER },
        };
        const snapshotCheck = createLastRequestSnapshot(snapshotInput);
        if (!snapshotCheck.ok) {
            emitUpdate();
            return snapshotCheck;
        }
        const anchorRecording = usageAnchor.recordActualUsage({
            chatId: currentIdentity.chatId,
            modelId: currentIdentity.modelId,
            structureKey: capture.fixedStructureKey,
            tokenizer: { ...LOCAL_TOKENIZER },
            totalInputTokens: usage.input_tokens,
            localTokens: capture.localTokens,
            source: 'actual',
            accuracy: 'exact',
            scope: 'request',
            catalogRevision: currentIdentity.catalogRevision,
            epoch: currentIdentity.epoch,
            requestSeq: event.requestSeq,
        });
        if (!anchorRecording.ok) {
            emitUpdate();
            return anchorRecording;
        }
        const stored = lastRequestStore.set(snapshotInput);
        if (!stored.ok) {
            emitUpdate();
            return stored;
        }
        actualObserved.anchored = true;
        if (!local) {
            const entry = makeLocalEntry(capture.composition, currentIdentity, revision);
            if (entry) local = entry;
        }
        emitUpdate();
        return {
            ok: true,
            snapshot: stored.snapshot,
            anchor: anchorRecording.anchor,
            calibration: anchorRecording.calibration,
        };
    }

    function currentSnapshot() {
        const currentIdentity = ensureIdentity();
        if (!currentIdentity) return null;
        let snapshot = null;
        try {
            snapshot = typeof lastRequestStore.getCurrent === 'function'
                ? lastRequestStore.getCurrent()
                : null;
        } catch {
            snapshot = null;
        }
        if (!snapshot) return null;
        const check = isLastRequestSnapshotValid(snapshot, {
            chatId: currentIdentity.chatId,
            modelId: currentIdentity.modelId,
            catalogRevision: currentIdentity.catalogRevision,
            epoch: currentIdentity.epoch,
            requestSeq: snapshot.requestSeq,
            structureKey: snapshot.structureKey,
            source: 'actual',
            tokenizer: snapshot.tokenizer,
        });
        if (!check.ok) return null;
        return snapshot;
    }

    function snapshotMeta(snapshot) {
        if (!snapshot) return null;
        return {
            source: 'actual',
            tokenizer: {
                id: snapshot.tokenizer.id,
                family: snapshot.tokenizer.family,
                encoding: snapshot.tokenizer.encoding,
                version: snapshot.tokenizer.version,
            },
            chatId: snapshot.chatId,
            modelId: snapshot.modelId,
            requestSeq: snapshot.requestSeq,
            structureKey: snapshot.structureKey,
        };
    }

    function getFixedTokens() {
        const currentIdentity = ensureIdentity();
        if (!currentIdentity) return { ok: false, reason: 'identity_unavailable' };
        const snapshot = currentSnapshot();
        if (!snapshot) return { ok: false, reason: 'fixed_unavailable' };
        if (local && local.fixedStructureKey !== snapshot.structureKey) {
            return { ok: false, reason: 'structure_changed' };
        }
        return {
            ok: true,
            tokens: snapshot.fixedTokens,
            accuracy: 'exact',
            meta: snapshotMeta(snapshot),
        };
    }

    function getFixedTokensMeta() {
        const fixed = getFixedTokens();
        return fixed.ok ? fixed.meta : null;
    }

    function calibrationView() {
        const currentOfficial = officialIsCurrent();
        let status = calibration.status;
        if (currentOfficial) status = 'official';
        if (status === 'idle' && local && !currentOfficial) status = 'pending';
        const uncalibrated = !currentOfficial && (calibration.uncalibrated
            || status === 'pending' || status === 'failed' || status === 'backoff');
        return {
            status,
            failure: calibration.failure,
            uncalibrated,
            official: currentOfficial
                ? {
                    total: currentOfficial.total,
                    accuracy: currentOfficial.accuracy,
                    source: 'gateway',
                    scope: 'request',
                    tokenizer: currentOfficial.tokenizer,
                    ...(currentOfficial.countedBy ? { countedBy: currentOfficial.countedBy } : {}),
                    dryRun: currentOfficial.dryRun === true,
                    at: currentOfficial.at,
                }
                : null,
            inFlight: calibration.inFlight !== null,
            nextAllowedAt: calibration.nextAllowedAt,
            backoffMs: calibration.backoffMs,
        };
    }

    function getView() {
        const currentIdentity = ensureIdentity();
        const budget = readBudget();
        const ratio = readTriggerRatio();
        const trigger = budget !== null ? budget * ratio : null;
        const components = [];
        let breakdown = null;
        let localView = null;
        if (local && local.composition) {
            const composition = local.composition;
            breakdown = {
                fixedTokens: composition.breakdown.fixedTokens,
                historyTokens: composition.breakdown.historyTokens,
                recallReserve: composition.breakdown.recallReserve,
                draftTokens: composition.breakdown.draftTokens,
                framingTokens: composition.breakdown.framingTokens,
                totalTokens: composition.breakdown.totalTokens,
            };
            const componentAccuracy = composition.componentAccuracy || {};
            for (const component of composition.components || []) {
                components.push({
                    id: component.id,
                    kind: component.kind,
                    label: readComponentLabel(component),
                    tokens: component.tokens,
                    accuracy: component.accuracy,
                });
            }
            components.push({
                id: 'history',
                kind: 'history',
                label: '历史对话',
                tokens: composition.history.tokens,
                accuracy: composition.history.accuracy,
            });
            components.push({
                id: 'recall_reserve',
                kind: 'recall',
                label: '召回预留',
                tokens: composition.recallReserve,
                accuracy: componentAccuracy.historyTokens || 'rough',
            });
            components.push({
                id: 'draft_reserve',
                kind: 'draft',
                label: '草稿预留',
                tokens: composition.draft.tokens,
                accuracy: composition.draft.accuracy,
            });
            components.push({
                id: 'framing',
                kind: 'framing',
                label: '消息封装预留',
                tokens: composition.framing.tokens,
                accuracy: composition.framing.accuracy,
            });
            localView = {
                total: composition.breakdown.totalTokens,
                accuracy: composition.accuracy,
                breakdown,
                structureHash: local.fullStructureHash,
                fixedStructureKey: local.fixedStructureKey,
                revision: local.revision,
                model: composition.model,
                tokenizer: composition.tokenizer,
            };
        }

        let anchored = null;
        const anchor = typeof usageAnchor.getAnchor === 'function' ? usageAnchor.getAnchor() : null;
        if (local && currentIdentity && anchor
            && anchor.chatId === currentIdentity.chatId
            && anchor.modelId === currentIdentity.modelId) {
            const estimated = usageAnchor.estimate({
                chatId: currentIdentity.chatId,
                modelId: currentIdentity.modelId,
                structureKey: local.fixedStructureKey,
                localTokens: local.composition.breakdown.totalTokens,
                tokenizer: local.composition.tokenizer,
            });
            if (estimated.ok) {
                anchored = {
                    total: estimated.total,
                    ratio: estimated.ratio,
                    appliedRatio: estimated.appliedRatio,
                    deltaLocal: estimated.deltaLocal,
                    structureChanged: estimated.structureChanged === true,
                    anchorTotal: anchor.totalInputTokens,
                    anchorLocal: anchor.localTokens,
                };
            }
        }

        const officialView = calibrationView();
        let status = 'unavailable';
        let total = null;
        let accuracy = null;
        let basis = null;
        if (anchored) {
            status = 'actual';
            total = anchored.total;
            basis = 'actual_anchor';
            const componentAccuracy = local && local.composition.componentAccuracy
                ? local.composition.componentAccuracy
                : {};
            const bothExact = componentAccuracy.fixedTokens === 'exact'
                && componentAccuracy.historyTokens === 'exact';
            accuracy = bothExact ? 'approx' : 'rough';
        } else if (officialView.official) {
            status = 'official_preview';
            total = officialView.official.total;
            accuracy = officialView.official.accuracy;
            basis = 'official_preview';
        } else if (localView) {
            status = 'local_preview';
            total = localView.total;
            accuracy = localView.accuracy || 'rough';
            basis = 'local_preview';
        } else if (actualObserved) {
            status = 'actual';
            total = actualObserved.totalInputTokens;
            accuracy = 'exact';
            basis = 'actual_observed';
        }

        let remaining = null;
        let percent = null;
        let level = 'normal';
        if (budget !== null && total !== null) {
            remaining = budget - total;
            percent = Math.round((total / budget) * 1000) / 10;
            if (total >= budget || (trigger !== null && total >= trigger)) level = 'over';
            else if (trigger !== null && total >= trigger * 0.9) level = 'near';
            if (total >= budget) level = 'over';
        }
        const actualView = actualObserved
            ? {
                totalInputTokens: actualObserved.totalInputTokens,
                outputTokens: actualObserved.outputTokens,
                cachedTokens: actualObserved.cachedTokens,
                accuracy: 'exact',
                source: 'actual',
                model: actualObserved.model,
                requestSeq: actualObserved.requestSeq,
                tokenizer: actualObserved.tokenizer,
                anchored: actualObserved.anchored === true,
            }
            : null;

        return {
            ok: status !== 'unavailable',
            status,
            basis,
            total,
            budget,
            trigger,
            remaining,
            distanceToTrigger: trigger !== null && total !== null
                ? Math.round(trigger - total)
                : null,
            percent,
            level,
            accuracy,
            uncalibrated: officialView.uncalibrated,
            calibrationStatus: officialView.status,
            calibrationFailure: officialView.failure,
            calibration: officialView,
            local: localView,
            official: officialView.official,
            actual: actualView,
            anchor: anchored,
            components,
            breakdown,
            revision,
            structureHash: local ? local.fullStructureHash : null,
            fixedStructureKey: local ? local.fixedStructureKey : null,
            identity: currentIdentity ? { ...currentIdentity } : null,
            reason: status === 'unavailable'
                ? (localError || (currentIdentity ? 'local_unavailable' : 'identity_unavailable'))
                : null,
            localError,
        };
    }

    function createDefaultPreviewRequester() {
        return {
            notePreviewRequest,
            clearPreviewRequest() { previewRequest = null; },
        };
    }

    // Initial identity sync; actual local build is caller-driven (start /
    // refreshLocalNow), so creating a meter does not count during module load.
    identity = readIdentity();
    const previewRequester = createDefaultPreviewRequester();

    return {
        refreshLocalNow,
        markStructureChanged,
        reset,
        handleChatChanged,
        waitForCalibration,
        waitForCalibrationPreview,
        noteRequestPaired,
        recordActualUsage,
        notePreviewRequest: previewRequester.notePreviewRequest,
        clearPreviewRequest: previewRequester.clearPreviewRequest,
        getView,
        getFixedTokens,
        getFixedTokensMeta,
        getSnapshot: currentSnapshot,
        getCalibrationState() {
            return {
                status: calibration.status,
                failure: calibration.failure,
                inFlight: calibration.inFlight !== null,
                nextAllowedAt: calibration.nextAllowedAt,
                backoffMs: calibration.backoffMs,
            };
        },
        getAnchor() {
            return typeof usageAnchor.getAnchor === 'function' ? usageAnchor.getAnchor() : null;
        },
        getRatio() {
            return typeof usageAnchor.getRatio === 'function' ? usageAnchor.getRatio() : null;
        },
        requestSequence() {
            return calibrationSequence;
        },
        dispose() {
            disposed = true;
            clearDebounce();
            clearCalibrationTimer();
            localBuildSeq += 1;
            captureRequests.clear();
        },
    };
}
