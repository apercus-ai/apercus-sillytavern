/**
 * Local context component composer (docs/memory-retrieval.md §5.2, §5.7).
 *
 * Produces component breakdowns, an explicit rough framing reserve and a
 * stable structure hash. It only uses the injected local token counter and
 * the shared 2000-entry count cache; it never calls Gateway or ST counters.
 * Full Chat Completions requests without chat template/wrapper metadata stay
 * `rough` even when the text-range counts are exact.
 */

import { stripRecallTags, hashText } from '../memory/tag-codec.mjs';
import { LOCAL_TOKENIZER, isConfirmedO200kModel, sameTokenizer } from './model-assets.mjs';
import {
    buildMessageCountCacheKey,
    buildComponentCountCacheKey,
    createMessageCountCache,
} from './count-cache.mjs';
import { countTextsWith, getDefaultTokenizerClient } from './tokenizer-engine.mjs';

export const DEFAULT_DRAFT_TOKENS = 512;
export const FRAMING_RESERVE = Object.freeze({ base: 3, perMessage: 4 });

const IGNORE_SYMBOL = Symbol.for('ignore');
const MODEL_MAX = 512;

function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonNegativeInteger(value) {
    return Number.isInteger(value) && value >= 0;
}

function isNonEmptyString(value) {
    return typeof value === 'string' && value.length > 0;
}

/**
 * Deterministic JSON serialization for structure hashing (object keys sorted;
 * undefined object fields skipped like JSON.stringify).
 */
export function stableStringify(value) {
    if (value === null) return 'null';
    if (typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
    if (typeof value === 'number') return Number.isFinite(value) ? JSON.stringify(value) : 'null';
    if (Array.isArray(value)) {
        return `[${value.map((item) => (
            item === undefined || typeof item === 'function' || typeof item === 'symbol'
                ? 'null'
                : stableStringify(item)
        )).join(',')}]`;
    }
    if (isPlainObject(value)) {
        const keys = Object.keys(value)
            .filter((key) => value[key] !== undefined
                && typeof value[key] !== 'function'
                && typeof value[key] !== 'symbol')
            .sort();
        return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
    }
    return 'null';
}

export function hashStructure(value) {
    return hashText(stableStringify(value));
}

function hashComponent(component) {
    return hashText(stableStringify(component));
}

function validateComponent(component, index, seenIds) {
    if (!isPlainObject(component)) return `component_${index}_invalid`;
    if (!isNonEmptyString(component.id)) return `component_${index}_invalid`;
    if (!isNonEmptyString(component.kind)) return `component_${index}_invalid`;
    if (typeof component.text !== 'string') return `component_${index}_invalid`;
    if (seenIds.has(component.id)) return 'component_duplicate';
    seenIds.add(component.id);
    return null;
}

export function isVisibleStoryMessage(message) {
    return message.is_system !== true
        && message.role !== 'tool'
        && !(message.extra && message.extra[IGNORE_SYMBOL]);
}

function validateMessages(messages) {
    if (!Array.isArray(messages)) return false;
    const seen = new Set();
    for (const message of messages) {
        if (!isPlainObject(message)) return false;
        if (!isNonNegativeInteger(message.messageid)) return false;
        if (seen.has(message.messageid)) return false;
        seen.add(message.messageid);
        if (typeof message.text !== 'string') return false;
        if (message.is_system !== undefined && typeof message.is_system !== 'boolean') return false;
        if (message.role !== undefined && typeof message.role !== 'string') return false;
        if (message.extra !== undefined && message.extra !== null && !isPlainObject(message.extra)) return false;
    }
    return true;
}

/**
 * Normalize the draft input. Empty draft reserves 512 tokens; non-empty drafts
 * are counted as one or more text pieces. Returns `{ok, reserve, texts}`.
 */
export function normalizeDraft(draft) {
    if (draft === null || draft === undefined || draft === '') {
        return { ok: true, reserve: true, texts: [] };
    }
    if (typeof draft === 'string') {
        return { ok: true, reserve: false, texts: [draft] };
    }
    if (Array.isArray(draft)) {
        if (draft.length === 0) return { ok: true, reserve: true, texts: [] };
        const texts = [];
        for (const item of draft) {
            if (typeof item === 'string') {
                texts.push(item);
                continue;
            }
            if (!isPlainObject(item) || typeof item.text !== 'string') {
                return { ok: false, reason: 'draft_invalid' };
            }
            if (item.messageid !== undefined && !isNonNegativeInteger(item.messageid)) {
                return { ok: false, reason: 'draft_invalid' };
            }
            if (item.is_system !== undefined && typeof item.is_system !== 'boolean') {
                return { ok: false, reason: 'draft_invalid' };
            }
            if (item.extra !== undefined && item.extra !== null && !isPlainObject(item.extra)) {
                return { ok: false, reason: 'draft_invalid' };
            }
            texts.push(item.text);
        }
        return { ok: true, reserve: false, texts };
    }
    return { ok: false, reason: 'draft_invalid' };
}

function normalizeFraming(framing) {
    if (framing === undefined) {
        return { ok: true, value: { base: FRAMING_RESERVE.base, perMessage: FRAMING_RESERVE.perMessage } };
    }
    if (!isPlainObject(framing)) return { ok: false, reason: 'framing_invalid' };
    const keys = Object.keys(framing);
    if (!keys.every((key) => key === 'base' || key === 'perMessage')) {
        return { ok: false, reason: 'framing_invalid' };
    }
    const base = framing.base === undefined ? FRAMING_RESERVE.base : framing.base;
    const perMessage = framing.perMessage === undefined ? FRAMING_RESERVE.perMessage : framing.perMessage;
    if (!isNonNegativeInteger(base) || !isNonNegativeInteger(perMessage)) {
        return { ok: false, reason: 'framing_invalid' };
    }
    return { ok: true, value: { base, perMessage } };
}

function buildStructure(input, components, visibleMessages) {
    const componentHashes = new Map();
    const componentDescriptors = [];
    for (const component of components) {
        const structureHash = hashComponent(component);
        componentHashes.set(component.id, structureHash);
        componentDescriptors.push({
            id: component.id,
            kind: component.kind,
            structureHash,
        });
    }
    const messageHashes = visibleMessages.map((message) => ({
        messageid: message.messageid,
        role: typeof message.role === 'string' ? message.role : null,
        is_system: message.is_system === true,
        hash: hashText(message.text),
    }));
    const structureHash = hashText(stableStringify({
        model: input.model,
        components: componentDescriptors,
        messages: messageHashes,
    }));
    return { structureHash, componentHashes };
}

/**
 * Compose local context components. Deps:
 * - `counter`: local engine/worker client (defaults to lazy Web Worker client)
 * - `cache`: shared message count cache (defaults to a new 2000-entry cache)
 * - `tokenizer`: fixed local tokenizer metadata
 * - `isModelConfirmed`: optional model mapping predicate
 */
export function createContextComposer(deps) {
    const rawDeps = deps && typeof deps === 'object' ? deps : {};
    const tokenizer = rawDeps.tokenizer === undefined ? LOCAL_TOKENIZER : rawDeps.tokenizer;
    if (!sameTokenizer(tokenizer, LOCAL_TOKENIZER)) {
        throw new TypeError('context-composer only supports the local o200k_base asset');
    }
    const counter = rawDeps.counter || rawDeps.localTokenizer || getDefaultTokenizerClient();
    const cache = rawDeps.cache || createMessageCountCache();
    const isModelConfirmed = typeof rawDeps.isModelConfirmed === 'function'
        ? rawDeps.isModelConfirmed
        : isConfirmedO200kModel;

    let lastModel = null;
    let lastScope = null;

    function resetCacheScope(model, chatId, catalogRevision) {
        const scope = JSON.stringify([
            typeof chatId === 'string' ? chatId : null,
            typeof catalogRevision === 'string' ? catalogRevision : null,
        ]);
        if (lastModel !== null && (model !== lastModel || scope !== lastScope)) {
            cache.clear();
        }
        lastModel = model;
        lastScope = scope;
    }

    async function compose(input) {
        if (!isPlainObject(input)) return { ok: false, reason: 'input_invalid' };
        if (!isNonEmptyString(input.model) || input.model.length > MODEL_MAX) {
            return { ok: false, reason: 'model_unavailable' };
        }
        const model = input.model;
        if (input.chatId !== undefined && input.chatId !== null && !isNonEmptyString(input.chatId)) {
            return { ok: false, reason: 'chat_id_invalid' };
        }
        if (input.catalogRevision !== undefined && input.catalogRevision !== null
            && !isNonEmptyString(input.catalogRevision)) {
            return { ok: false, reason: 'catalog_revision_invalid' };
        }
        const rawComponents = input.components === undefined ? [] : input.components;
        if (!Array.isArray(rawComponents)) return { ok: false, reason: 'components_invalid' };
        const seenIds = new Set();
        for (let index = 0; index < rawComponents.length; index += 1) {
            const error = validateComponent(rawComponents[index], index, seenIds);
            if (error) return { ok: false, reason: error };
        }
        const components = rawComponents.map((component) => ({ ...component }));
        const messages = input.messages === undefined ? [] : input.messages;
        if (!validateMessages(messages)) return { ok: false, reason: 'messages_invalid' };
        const visibleMessages = messages.filter(isVisibleStoryMessage);
        if (input.recallReserve !== undefined && !isNonNegativeInteger(input.recallReserve)) {
            return { ok: false, reason: 'recallReserve_invalid' };
        }
        const recallReserve = input.recallReserve === undefined ? 0 : input.recallReserve;
        const draft = normalizeDraft(input.draft);
        if (!draft.ok) return { ok: false, reason: draft.reason };
        const framing = normalizeFraming(input.framing);
        if (!framing.ok) return { ok: false, reason: framing.reason };

        resetCacheScope(model, input.chatId, input.catalogRevision);
        const confirmed = isModelConfirmed(model) === true;
        const textAccuracy = confirmed ? 'exact' : 'rough';
        const { structureHash, componentHashes } = buildStructure(input, components, visibleMessages);

        const pieces = [];
        for (let index = 0; index < components.length; index += 1) {
            const component = components[index];
            const keyInput = await buildComponentCountCacheKey({
                tokenizer,
                structureHash: componentHashes.get(component.id),
            });
            if (!keyInput.ok) return { ok: false, reason: keyInput.reason };
            pieces.push({
                group: 'component',
                index,
                key: keyInput.key,
                text: component.text,
            });
        }
        for (let index = 0; index < visibleMessages.length; index += 1) {
            const message = visibleMessages[index];
            const keyInput = await buildMessageCountCacheKey({
                tokenizer,
                text: message.text,
                scope: 'visible_story',
            });
            if (!keyInput.ok) return { ok: false, reason: keyInput.reason };
            pieces.push({
                group: 'message',
                index,
                key: keyInput.key,
                text: message.text,
            });
        }
        if (!draft.reserve) {
            for (let index = 0; index < draft.texts.length; index += 1) {
                const text = draft.texts[index];
                const keyInput = await buildMessageCountCacheKey({
                    tokenizer,
                    text,
                    scope: 'draft',
                });
                if (!keyInput.ok) return { ok: false, reason: keyInput.reason };
                pieces.push({
                    group: 'draft',
                    index,
                    key: keyInput.key,
                    text,
                });
            }
        }

        const counts = new Array(pieces.length).fill(null);
        const misses = new Map();
        for (let index = 0; index < pieces.length; index += 1) {
            const piece = pieces[index];
            const cached = cache.get(piece.key);
            if (cached && Number.isInteger(cached.count) && cached.count >= 0) {
                counts[index] = cached.count;
                continue;
            }
            const canonical = stripRecallTags(piece.text);
            if (!misses.has(canonical)) misses.set(canonical, []);
            misses.get(canonical).push(index);
        }
        if (misses.size > 0) {
            const texts = [...misses.keys()];
            const local = await countTextsWith(counter, texts);
            if (!local.ok) return { ok: false, reason: local.reason };
            for (let index = 0; index < texts.length; index += 1) {
                const count = local.counts[index];
                if (!Number.isInteger(count) || count < 0) {
                    return { ok: false, reason: 'token_count_invalid' };
                }
                if (texts[index].length > 0 && count === 0) {
                    return { ok: false, reason: 'token_count_invalid' };
                }
                for (const pieceIndex of misses.get(texts[index])) {
                    counts[pieceIndex] = count;
                    cache.set(pieces[pieceIndex].key, { count, accuracy: textAccuracy });
                }
            }
        }

        const componentTokens = new Array(components.length).fill(0);
        const messageTokens = new Array(visibleMessages.length).fill(0);
        for (let index = 0; index < pieces.length; index += 1) {
            const piece = pieces[index];
            if (piece.group === 'component') componentTokens[piece.index] = counts[index];
            else if (piece.group === 'message') messageTokens[piece.index] = counts[index];
        }
        const componentBreakdown = components.map((component, index) => ({
            id: component.id,
            kind: component.kind,
            tokens: componentTokens[index],
            accuracy: textAccuracy,
            structureHash: componentHashes.get(component.id),
        }));
        const fixedTokens = componentTokens.reduce((sum, value) => sum + value, 0);
        const historyTokens = messageTokens.reduce((sum, value) => sum + value, 0);
        let draftTokens = 0;
        if (draft.reserve) {
            draftTokens = DEFAULT_DRAFT_TOKENS;
        } else {
            for (let index = 0; index < pieces.length; index += 1) {
                if (pieces[index].group === 'draft') draftTokens += counts[index];
            }
        }
        const draftAccuracy = draft.reserve ? 'rough' : textAccuracy;

        const nonEmptyComponents = components.filter((component) => component.text.length > 0).length;
        const draftMessage = draft.reserve || !draft.texts.some((text) => text.length > 0) ? 0 : 1;
        const framingMessageCount = nonEmptyComponents + visibleMessages.length + draftMessage;
        const framingTokens = framing.value.base + framing.value.perMessage * framingMessageCount;

        const breakdown = {
            fixedTokens,
            historyTokens,
            recallReserve,
            draftTokens,
            framingTokens,
            totalTokens: fixedTokens + historyTokens + recallReserve + draftTokens + framingTokens,
        };

        return {
            ok: true,
            model,
            source: 'local',
            tokenizer,
            accuracy: 'rough',
            structureHash,
            components: componentBreakdown,
            history: {
                tokens: historyTokens,
                messageCount: visibleMessages.length,
                accuracy: textAccuracy,
            },
            draft: {
                tokens: draftTokens,
                reserved: draft.reserve,
                accuracy: draftAccuracy,
            },
            recallReserve,
            framing: {
                base: framing.value.base,
                perMessage: framing.value.perMessage,
                messageCount: framingMessageCount,
                tokens: framingTokens,
                accuracy: 'rough',
            },
            breakdown,
            componentAccuracy: {
                fixedTokens: textAccuracy,
                historyTokens: textAccuracy,
                draftTokens: draftAccuracy,
            },
        };
    }

    return {
        compose,
        clearCache() {
            cache.clear();
            lastModel = null;
            lastScope = null;
        },
    };
}
