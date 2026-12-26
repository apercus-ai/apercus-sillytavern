/**
 * Single persistence entry for `chat_metadata.apercus_memory` and
 * `chat_metadata.apercus_state` (`api.md` plugin-3.6, `memory-retrieval.md`
 * §2.2 / §3.3 / §5.8).
 *
 * The writer serializes the whole read-modify-write per stable owner and
 * `groupId|chatId`, freezes the target/chat snapshot and `expectedIntegrity`,
 * applies the caller's pure write functions to structured clones, POSTs
 * `/memory/metadata`, and only commits ST's in-memory namespaces and
 * `integrity` when the 200 response still belongs to the captured chat state.
 * A 409 clears the route slug cache and reloads the matching current chat
 * once; nothing is retried automatically.
 */

import { enqueueForChat } from './audit-store.mjs';
import { MEMORY_KEY, STATE_KEY } from './state-store.mjs';

const NAMESPACES = Object.freeze([MEMORY_KEY, STATE_KEY]);
const NAMESPACE_SET = new Set(NAMESPACES);
// A stable default owner for the per-chat queue. Callers may supply another
// long-lived owner token; the queue itself lives in audit-store.mjs.
const DEFAULT_QUEUE_OWNER = Object.freeze({});

let fallbackUuidCounter = 0;

function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function nonEmptyString(value) {
    return typeof value === 'string' && value.length > 0;
}

function defaultUuid() {
    const cryptoObj = typeof globalThis !== 'undefined' ? globalThis.crypto : null;
    if (cryptoObj && typeof cryptoObj.randomUUID === 'function') {
        try {
            const value = cryptoObj.randomUUID();
            if (nonEmptyString(value)) return value;
        } catch {
            // Fall through to a non-empty local seed.
        }
    }
    fallbackUuidCounter += 1;
    return `apercus-init-${Date.now().toString(36)}-${fallbackUuidCounter.toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function readChatId(context) {
    let chatId = context.chatId;
    if (!nonEmptyString(chatId) && typeof context.getCurrentChatId === 'function') {
        try {
            chatId = context.getCurrentChatId();
        } catch {
            chatId = chatId;
        }
    }
    return nonEmptyString(chatId) ? chatId : null;
}

function readGroupId(context) {
    const raw = context.groupId;
    if (raw === undefined || raw === null || raw === '') return null;
    if (typeof raw === 'string') return raw;
    if (typeof raw === 'number' && Number.isFinite(raw)) return String(raw);
    return null;
}

function normalizeAvatarUrl(value) {
    if (!nonEmptyString(value)) return null;
    return value.endsWith('.png') ? value : `${value}.png`;
}

function readAvatarUrl(context) {
    const characters = Array.isArray(context.characters) ? context.characters : null;
    let character = null;
    if (characters && characters.length > 0) {
        const id = context.characterId;
        if (Number.isInteger(id) && id >= 0 && id < characters.length) {
            character = characters[id];
        } else if (typeof id === 'string' && id.length > 0) {
            if (/^\d+$/.test(id)) {
                const index = Number(id);
                if (index >= 0 && index < characters.length) character = characters[index];
            }
            if (!character) {
                character = characters.find((item) => isPlainObject(item) && (
                    item.avatar === id
                    || item.avatar_url === id
                    || item.character_id === id
                    || item.name === id
                )) || null;
            }
        }
    }
    const candidate = (isPlainObject(character) && (character.avatar || character.avatar_url))
        || (isPlainObject(context.character) && (context.character.avatar || context.character.avatar_url))
        || (isPlainObject(context.currentCharacter) && (context.currentCharacter.avatar || context.currentCharacter.avatar_url))
        || context.avatarUrl
        || context.avatar_url
        || null;
    return normalizeAvatarUrl(candidate);
}

/**
 * Resolve the frozen target/shape fields of a live SillyTavern context.
 * Single chats require a `.png` avatar URL; group chats only need chatId.
 */
export function resolveMetadataTarget(context) {
    if (!isPlainObject(context)) return null;
    const chatId = readChatId(context);
    if (!chatId) return null;
    const groupId = readGroupId(context);
    const characterId = context.characterId === undefined ? null : context.characterId;
    const chat = Array.isArray(context.chat) ? context.chat : null;
    if (groupId !== null) {
        return {
            target: { kind: 'group', chatId },
            characterId,
            groupId,
            chatId,
            chat,
        };
    }
    const avatarUrl = readAvatarUrl(context);
    if (!avatarUrl) return null;
    return {
        target: { kind: 'single', avatarUrl, chatId },
        characterId,
        groupId: null,
        chatId,
        chat,
    };
}

function readMetadataFromContext(context) {
    if (isPlainObject(context.chatMetadata)) return context.chatMetadata;
    if (isPlainObject(context.chat_metadata)) return context.chat_metadata;
    return null;
}

function readLiveState(options) {
    let context;
    try {
        context = typeof options.getContext === 'function'
            ? options.getContext()
            : (typeof options.getLiveContext === 'function' ? options.getLiveContext() : null);
    } catch {
        return null;
    }
    if (!isPlainObject(context)) return null;
    const metadata = readMetadataFromContext(context);
    if (!metadata) return null;
    const resolved = resolveMetadataTarget(context);
    if (!resolved) return null;
    return {
        context,
        metadata,
        target: resolved.target,
        characterId: resolved.characterId,
        groupId: resolved.groupId,
        chatId: resolved.chatId,
        chat: resolved.chat,
    };
}

function sameTarget(left, right) {
    if (!isPlainObject(left) || !isPlainObject(right)) return false;
    if (left.kind !== right.kind || left.chatId !== right.chatId) return false;
    if (left.kind === 'single') return left.avatarUrl === right.avatarUrl;
    return true;
}

function sameChatIdentity(left, right) {
    if (!isPlainObject(left) || !isPlainObject(right)) return false;
    return sameTarget(left.target, right.target)
        && left.characterId === right.characterId
        && left.groupId === right.groupId
        && left.chatId === right.chatId
        && left.chat === right.chat
        && left.metadata === right.metadata;
}

function sameValue(left, right) {
    if (left === right) return true;
    if (typeof left === 'number' && typeof right === 'number'
        && Number.isNaN(left) && Number.isNaN(right)) return true;
    if (Array.isArray(left) || Array.isArray(right)) {
        if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
        for (let index = 0; index < left.length; index += 1) {
            if (!sameValue(left[index], right[index])) return false;
        }
        return true;
    }
    if (!isPlainObject(left) || !isPlainObject(right)) return false;
    const leftKeys = Object.keys(left);
    const rightKeys = Object.keys(right);
    if (leftKeys.length !== rightKeys.length) return false;
    for (const key of leftKeys) {
        if (!Object.prototype.hasOwnProperty.call(right, key)) return false;
        if (!sameValue(left[key], right[key])) return false;
    }
    return true;
}

function namespacesMatchBase(metadata, baseNamespaces) {
    for (const namespace of NAMESPACES) {
        const base = baseNamespaces[namespace];
        const had = Object.prototype.hasOwnProperty.call(metadata, namespace)
            && metadata[namespace] !== undefined;
        if (had !== base.had) return false;
        if (!had) continue;
        if (!sameValue(metadata[namespace], base.value)) return false;
    }
    return true;
}

// A caller's `expectedBase` is a namespace map captured before async work:
// `{ apercus_memory?, apercus_state? }`. Clone it when the operation is
// submitted so later mutation of the caller's object cannot move the guard.
function normalizeExpectedBase(value) {
    if (value === undefined) return { ok: true, base: null };
    if (!isPlainObject(value)) return { ok: false };
    const base = {};
    for (const namespace of NAMESPACES) {
        const had = Object.prototype.hasOwnProperty.call(value, namespace)
            && value[namespace] !== undefined;
        if (!had) {
            base[namespace] = { had: false, value: undefined };
            continue;
        }
        const cloned = cloneNamespaceValue(value[namespace]);
        if (!cloned.ok) return { ok: false };
        base[namespace] = { had: true, value: cloned.value };
    }
    return { ok: true, base };
}

function queueKey(state) {
    return `${state.groupId ?? ''}|${state.chatId}`;
}

function targetCacheKey(target) {
    return target.kind === 'single'
        ? `single\u0000${target.avatarUrl}\u0000${target.chatId}`
        : `group\u0000${target.chatId}`;
}

function normalizeNamespaces(value) {
    const list = typeof value === 'string' ? [value] : value;
    if (!Array.isArray(list) || list.length === 0) return null;
    const result = [];
    for (const item of list) {
        if (!NAMESPACE_SET.has(item)) return null;
        if (!result.includes(item)) result.push(item);
    }
    return result.length > 0 ? result : null;
}

function cloneNamespaceValue(value) {
    if (value === undefined) return { ok: true, value: undefined };
    try {
        return { ok: true, value: structuredClone(value) };
    } catch {
        return { ok: false };
    }
}

function errorCodeFor(response, status) {
    const nested = response && isPlainObject(response.json) && isPlainObject(response.json.error)
        ? response.json.error
        : null;
    if (nested && nonEmptyString(nested.code)) return nested.code;
    if (response && isPlainObject(response.error) && nonEmptyString(response.error.code)) {
        return response.error.code;
    }
    if (status === 0) return 'request_failed';
    if (status === 409) return 'metadata_conflict';
    return 'metadata_write_failed';
}

/**
 * @param {{
 *   getContext?: () => object,          // live ST context (chatMetadata/chat/chatId/characterId/groupId/characters)
 *   getLiveContext?: () => object,      // alias for getContext
 *   request?: (payload: object) => Promise<{ok?:boolean,status?:number,json?:object,error?:object}>,
 *   post?: (payload: object) => Promise<object>, // alias for request
 *   reloadChat?: () => Promise<void>|void,       // ST official reload / loadChat
 *   getLoadEpoch?: () => number,        // optional external load generation
 *   owner?: object,                     // stable queue owner token
 *   queueOwner?: object,                // alias for owner
 *   uuid?: () => string,                // integrity bootstrap seed
 * }} options
 */
export function createMetadataWriter(options = {}) {
    const requestFn = typeof options.request === 'function'
        ? options.request
        : (typeof options.post === 'function' ? options.post : null);
    if (typeof options.getContext !== 'function' && typeof options.getLiveContext !== 'function') {
        throw new TypeError('getContext is required');
    }
    if (!requestFn) throw new TypeError('request is required');

    const queueOwner = options.owner != null
        ? options.owner
        : (options.queueOwner != null ? options.queueOwner : DEFAULT_QUEUE_OWNER);
    const routeSlugs = new Map();
    let localLoadBumps = 0;
    let lastObserved = null;

    function readLoadEpoch() {
        let external = 0;
        if (typeof options.getLoadEpoch === 'function') {
            try {
                const value = options.getLoadEpoch();
                if (Number.isInteger(value) && value >= 0) external = value;
            } catch {
                external = 0;
            }
        }
        return external + localLoadBumps;
    }

    function observe(state) {
        const current = {
            target: state.target,
            characterId: state.characterId,
            groupId: state.groupId,
            chatId: state.chatId,
            chat: state.chat,
            metadata: state.metadata,
        };
        if (lastObserved !== null && !sameChatIdentity(lastObserved, current)) {
            localLoadBumps += 1;
        }
        lastObserved = current;
    }

    function readObservedState() {
        const state = readLiveState(options);
        if (!state) return null;
        observe(state);
        state.loadEpoch = readLoadEpoch();
        return state;
    }

    function readGuardMatch(snapshot) {
        if (readLoadEpoch() !== snapshot.loadEpoch) return null;
        const live = readLiveState(options);
        if (!live) return null;
        if (!sameChatIdentity(snapshot, live)) return null;
        return live;
    }

    async function reloadMatchingChat() {
        if (typeof options.reloadChat === 'function') {
            try {
                await options.reloadChat();
                return true;
            } catch {
                return false;
            }
        }
        if (typeof options.reload === 'function') {
            try {
                await options.reload();
                return true;
            } catch {
                return false;
            }
        }
        return false;
    }

    async function discardLocalConflict(snapshot, cacheKey, reloadState) {
        routeSlugs.delete(cacheKey);
        if (reloadState && readGuardMatch(snapshot)) {
            reloadState.snapshot = snapshot;
        }
        return {
            ok: false,
            applied: false,
            status: 409,
            conflict: true,
            localConflict: true,
            reason: 'metadata_conflict',
            reloaded: false,
        };
    }

    async function runQueued(operation, namespaces, initial, expectedBase, reloadState) {
        const snapshot = readObservedState();
        if (!snapshot) return { ok: false, applied: false, reason: 'context_unavailable' };
        if (!sameChatIdentity(initial, snapshot) || initial.loadEpoch !== snapshot.loadEpoch) {
            return { ok: false, applied: false, reason: 'context_changed' };
        }

        // Clone both namespaces and freeze the integrity token from this single
        // synchronous snapshot; the caller applies existing pure write functions
        // only to these copies, so the token can never pair with a newer patch.
        const snapshotIntegrity = snapshot.metadata.integrity;
        const cacheKey = targetCacheKey(snapshot.target);
        if (expectedBase && !namespacesMatchBase(snapshot.metadata, expectedBase)) {
            return discardLocalConflict(snapshot, cacheKey, reloadState);
        }
        if (routeSlugs.has(cacheKey) && !nonEmptyString(snapshotIntegrity)) {
            return discardLocalConflict(snapshot, cacheKey, reloadState);
        }
        const baseNamespaces = {};
        const draft = {};
        for (const namespace of NAMESPACES) {
            if (!Object.prototype.hasOwnProperty.call(snapshot.metadata, namespace)
                || snapshot.metadata[namespace] === undefined) {
                baseNamespaces[namespace] = { had: false, value: undefined };
                continue;
            }
            const baseClone = cloneNamespaceValue(snapshot.metadata[namespace]);
            if (!baseClone.ok) return { ok: false, applied: false, reason: 'metadata_invalid' };
            baseNamespaces[namespace] = { had: true, value: baseClone.value };
            const draftClone = cloneNamespaceValue(baseClone.value);
            if (!draftClone.ok) return { ok: false, applied: false, reason: 'metadata_invalid' };
            draft[namespace] = draftClone.value;
        }

        let value;
        try {
            value = await operation.apply(draft, {
                target: snapshot.target.kind === 'single'
                    ? { kind: 'single', avatarUrl: snapshot.target.avatarUrl, chatId: snapshot.target.chatId }
                    : { kind: 'group', chatId: snapshot.target.chatId },
                namespaces: [...namespaces],
            });
        } catch {
            return { ok: false, applied: false, reason: 'apply_failed' };
        }
        if (isPlainObject(value) && value.ok === false) {
            return {
                ok: false,
                applied: false,
                reason: nonEmptyString(value.reason) ? value.reason : 'apply_failed',
                value,
            };
        }
        if (isPlainObject(value) && value.skipWrite === true) {
            return { ok: true, applied: false, skipped: true, value };
        }

        const patch = {};
        for (const namespace of namespaces) {
            if (!isPlainObject(draft[namespace])) {
                return { ok: false, applied: false, reason: 'patch_invalid' };
            }
            patch[namespace] = draft[namespace];
        }

        const liveBeforeSend = readGuardMatch(snapshot);
        if (!liveBeforeSend) {
            return { ok: false, applied: false, reason: 'context_changed' };
        }
        // A concurrent scan/roster/analysis write may have replaced either
        // namespace after this queue snapshot. Never send a patch computed from
        // the stale base over that newer local state.
        if (!namespacesMatchBase(liveBeforeSend.metadata, baseNamespaces)) {
            return discardLocalConflict(snapshot, cacheKey, reloadState);
        }

        const initialize = !routeSlugs.has(cacheKey);
        const legacyIntegrity = snapshotIntegrity;
        let expectedIntegrity;
        if (nonEmptyString(legacyIntegrity)) {
            expectedIntegrity = legacyIntegrity;
        } else if (initialize) {
            const generated = typeof options.uuid === 'function' ? options.uuid() : defaultUuid();
            expectedIntegrity = nonEmptyString(generated) ? generated : defaultUuid();
        } else {
            // No slug in the same snapshot: keep the protocol strict rather
            // than pairing a newer token with this patch; the server answers 409.
            expectedIntegrity = '';
        }

        const payload = {
            target: snapshot.target.kind === 'single'
                ? { kind: 'single', avatarUrl: snapshot.target.avatarUrl, chatId: snapshot.target.chatId }
                : { kind: 'group', chatId: snapshot.target.chatId },
            expectedIntegrity,
            initialize,
            patch,
        };

        let response;
        try {
            response = await requestFn(payload);
        } catch {
            return { ok: false, applied: false, status: 0, reason: 'request_failed' };
        }
        const status = isPlainObject(response) && Number.isInteger(response.status) ? response.status : 0;

        if (status === 409) {
            routeSlugs.delete(cacheKey);
            if (reloadState && readGuardMatch(snapshot)) {
                reloadState.snapshot = snapshot;
            }
            return {
                ok: false,
                applied: false,
                status: 409,
                conflict: true,
                reason: 'metadata_conflict',
                reloaded: false,
            };
        }

        if (!isPlainObject(response) || response.ok !== true || status !== 200) {
            return {
                ok: false,
                applied: false,
                status,
                reason: errorCodeFor(response, status),
            };
        }
        const json = isPlainObject(response.json) ? response.json : null;
        if (!json || json.ok !== true || !nonEmptyString(json.integrity)) {
            return {
                ok: false,
                applied: false,
                status,
                reason: 'invalid_response',
            };
        }

        const live = readGuardMatch(snapshot);
        if (!live) {
            return {
                ok: false,
                applied: false,
                discarded: true,
                status,
                reason: 'context_changed',
            };
        }

        // One synchronous commit: every patched namespace and integrity move
        // together, or the previous values are restored on failure.
        const liveMetadata = live.metadata;
        const previous = {};
        for (const namespace of NAMESPACES) {
            previous[namespace] = {
                had: Object.prototype.hasOwnProperty.call(liveMetadata, namespace),
                value: liveMetadata[namespace],
            };
        }
        previous.integrity = {
            had: Object.prototype.hasOwnProperty.call(liveMetadata, 'integrity'),
            value: liveMetadata.integrity,
        };
        try {
            for (const namespace of namespaces) {
                liveMetadata[namespace] = structuredClone(patch[namespace]);
            }
            liveMetadata.integrity = json.integrity;
        } catch {
            for (const namespace of NAMESPACES) {
                if (previous[namespace].had) liveMetadata[namespace] = previous[namespace].value;
                else delete liveMetadata[namespace];
            }
            if (previous.integrity.had) liveMetadata.integrity = previous.integrity.value;
            else delete liveMetadata.integrity;
            return {
                ok: false,
                applied: false,
                status,
                reason: 'memory_commit_failed',
            };
        }

        routeSlugs.set(cacheKey, json.integrity);
        return {
            ok: true,
            applied: true,
            integrity: json.integrity,
            namespaces: [...namespaces],
            value,
        };
    }

    /**
     * Run one frozen read-modify-write transaction for the current chat.
     *
     * @param {{
     *   namespaces: string|string[], // apercus_memory / apercus_state (at least one)
     *   expectedBase?: {apercus_memory?: object, apercus_state?: object},
     *   apply: (draft: object, info: object) => object|Promise<object>
     * }} operation
     *   `expectedBase` is an optional namespace snapshot captured before async
     *   work; a mismatch with the live namespaces at queue execution is a local
     *   `metadata_conflict` (reload, no POST). `apply` receives cloned
     *   namespaces and must use the existing pure write functions on `draft`.
     *   Returning `{ok:false, reason}` aborts before the request; returning
     *   `{ok:true, skipWrite:true}` skips the request.
     */
    async function update(operation) {
        if (!isPlainObject(operation) || typeof operation.apply !== 'function') {
            return { ok: false, applied: false, reason: 'invalid_operation' };
        }
        const namespaces = normalizeNamespaces(operation.namespaces);
        if (!namespaces) return { ok: false, applied: false, reason: 'invalid_operation' };
        const expected = normalizeExpectedBase(operation.expectedBase);
        if (!expected.ok) return { ok: false, applied: false, reason: 'metadata_invalid' };
        const initial = readObservedState();
        if (!initial) return { ok: false, applied: false, reason: 'context_unavailable' };

        let queued;
        const reloadState = { snapshot: null };
        try {
            queued = enqueueForChat(queueOwner, queueKey(initial), () => (
                runQueued(operation, namespaces, initial, expected.base, reloadState)
            ));
        } catch {
            return { ok: false, applied: false, reason: 'writer_failed' };
        }
        let result;
        try {
            result = await queued;
        } catch {
            return { ok: false, applied: false, reason: 'writer_failed' };
        }
        // Reload after the queue slot is released: ST reload emits
        // CHAT_CHANGED/CHAT_LOADED, whose handlers enqueue their own metadata
        // writes on this same queue. Awaiting reload inside the slot deadlocks
        // the event emission and leaves every later write stuck behind it.
        if (reloadState.snapshot && isPlainObject(result)
            && readGuardMatch(reloadState.snapshot)) {
            const reloaded = await reloadMatchingChat();
            return { ...result, reloaded };
        }
        return result;
    }

    return {
        update,
        write: update,
        commit: update,
        noteChatLoaded() {
            localLoadBumps += 1;
        },
        noteChatChanged() {
            localLoadBumps += 1;
        },
        getLoadEpoch: readLoadEpoch,
        clearRouteSlugs() {
            routeSlugs.clear();
        },
    };
}
