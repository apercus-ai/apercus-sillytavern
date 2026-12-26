'use strict';

const { before, test } = require('node:test');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const path = require('node:path');

let CF;
let T;
let E;

before(async () => {
    CF = await import(pathToFileURL(path.join(__dirname, '..', 'ui', 'memory', 'compression-flow.mjs')).href);
    T = await import(pathToFileURL(path.join(__dirname, '..', 'ui', 'memory', 'tag-codec.mjs')).href);
    E = await import(pathToFileURL(path.join(__dirname, '..', 'ui', 'memory', 'entry-schema.mjs')).href);
});

const MODEL = 'deepseek-v4.1-flash';

function hashOf(text) {
    return T.hashText(text);
}

function makeChat(texts, options = {}) {
    const hidden = new Set(options.hidden ?? []);
    const users = new Set(options.users ?? []);
    return texts.map((text, messageid) => ({
        mes: text,
        is_user: users.has(messageid),
        is_system: hidden.has(messageid),
    }));
}

function makeConfig(overrides = {}) {
    return {
        enabled: true,
        prompt: '摘要提示词',
        contextTokenBudget: 1000,
        compressionTriggerRatio: 0.95,
        compressionTargetTokens: 400,
        requestTokenBudget: 70000,
        ...overrides,
    };
}

function requestPayload(request) {
    return JSON.parse(request.messages[1].content);
}

function replyFor(request, options = {}) {
    const payload = requestPayload(request);
    const event = {
        messageids: payload.messages.map((message) => message.messageid),
        s: options.s ?? '摘要',
        entities: options.entities ?? [],
    };
    if (options.roster) event.roster = options.roster;
    return { ok: true, text: JSON.stringify([event]) };
}

function entry(overrides = {}) {
    return {
        id: '1-1',
        batchId: 1,
        sources: [{
            messageid: 0,
            hash: hashOf('m0'),
            role: 'assistant',
            hiddenByMemory: true,
        }],
        rev: 1,
        s: '摘要',
        entities: [],
        status: 'ok',
        ...overrides,
    };
}

function memory(overrides = {}) {
    return {
        schema: 1,
        epoch: 0,
        nextBatchId: 1,
        entries: [],
        excluded: [],
        failures: [],
        recall: null,
        characters: [],
        lastCompression: null,
        ...overrides,
    };
}

function sameBaseValue(left, right) {
    if (left === right) return true;
    if (typeof left === 'number' && typeof right === 'number'
        && Number.isNaN(left) && Number.isNaN(right)) return true;
    if (Array.isArray(left) || Array.isArray(right)) {
        if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
        return left.every((item, index) => sameBaseValue(item, right[index]));
    }
    if (!left || typeof left !== 'object' || !right || typeof right !== 'object') return false;
    const leftKeys = Object.keys(left);
    const rightKeys = Object.keys(right);
    if (leftKeys.length !== rightKeys.length) return false;
    return leftKeys.every((key) => Object.prototype.hasOwnProperty.call(right, key)
        && sameBaseValue(left[key], right[key]));
}

function expectedBaseMatches(operation, metadata) {
    if (!operation || operation.expectedBase === undefined) return true;
    const expected = operation.expectedBase;
    if (!expected || typeof expected !== 'object' || Array.isArray(expected)) return false;
    for (const namespace of ['apercus_memory', 'apercus_state']) {
        const had = Object.prototype.hasOwnProperty.call(metadata, namespace);
        const expectedHad = Object.prototype.hasOwnProperty.call(expected, namespace);
        if (had !== expectedHad) return false;
        if (had && !sameBaseValue(metadata[namespace], expected[namespace])) return false;
    }
    return true;
}

function applyMetadataOperation(operation, metadata) {
    const namespaces = typeof operation.namespaces === 'string'
        ? [operation.namespaces]
        : operation.namespaces;
    if (!expectedBaseMatches(operation, metadata)) {
        return {
            ok: false,
            applied: false,
            status: 409,
            conflict: true,
            localConflict: true,
            reason: 'metadata_conflict',
            value: { ok: false, reason: 'metadata_conflict' },
        };
    }
    let draft;
    try {
        draft = structuredClone(metadata);
    } catch {
        return { ok: false, applied: false, reason: 'metadata_invalid' };
    }
    let value;
    try {
        value = operation.apply(draft);
    } catch {
        return { ok: false, applied: false, reason: 'apply_failed' };
    }
    if (value && typeof value === 'object') {
        if (value.ok === false) {
            return {
                ok: false,
                applied: false,
                reason: typeof value.reason === 'string' ? value.reason : 'apply_failed',
                value,
            };
        }
        if (value.skipWrite === true) {
            return { ok: true, applied: false, skipped: true, value };
        }
    }
    for (const namespace of namespaces) {
        if (!draft[namespace] || typeof draft[namespace] !== 'object' || Array.isArray(draft[namespace])) {
            return { ok: false, applied: false, reason: 'patch_invalid' };
        }
    }
    for (const namespace of namespaces) {
        metadata[namespace] = structuredClone(draft[namespace]);
    }
    return { ok: true, applied: true, value };
}

function previewOperation(operation, metadata) {
    const namespaces = typeof operation.namespaces === 'string'
        ? [operation.namespaces]
        : operation.namespaces;
    const draft = structuredClone(metadata);
    const value = operation.apply(draft);
    return { namespaces, draft, value };
}

function createHarness(options = {}) {
    const chat = options.chat ?? makeChat(['m0', 'm1', 'm2', 'm3', 'm4']);
    const metadata = options.metadata ?? {};
    const config = options.config ?? makeConfig();
    const tokenFor = options.tokenFor ?? (() => 100);
    const failIds = new Set(options.hideFailIds ?? []);
    const calls = {
        countMessages: [],
        countRequests: [],
        chats: [],
        estimates: [],
        hides: [],
        persist: 0,
    };
    const customCountMessages = options.countMessageTokens;
    const countMessageTokens = async (messages, opts) => {
        calls.countMessages.push({ messages, opts });
        if (customCountMessages) return customCountMessages(messages, opts);
        if (options.countUnavailable) return { status: 'unavailable', reason: 'scope_unavailable' };
        const counts = new Map();
        for (const message of messages) counts.set(message.messageid, tokenFor(message));
        return {
            status: 'ok',
            scope: options.countScope ?? 'message_text',
            source: options.countSource ?? 'local',
            accuracy: options.countAccuracy ?? 'exact',
            counts,
        };
    };
    const customCountRequest = options.countRequestTokens;
    const countRequestTokens = async (request) => {
        calls.countRequests.push(request);
        if (customCountRequest) return customCountRequest(request);
        return {
            status: 'ok',
            scope: 'request',
            source: 'gateway',
            accuracy: 'exact',
            total: options.requestTotal ?? 100,
        };
    };
    const customEstimate = options.estimateNextRequestTokens;
    const estimateNextRequestTokens = async (input) => {
        calls.estimates.push(input);
        if (customEstimate) return customEstimate(input);
        return options.estimateResult ?? {
            status: 'ok',
            source: 'actual',
            componentAccuracy: { fixedTokens: 'exact', historyTokens: 'exact' },
            componentSources: { fixedTokens: 'actual', historyTokens: 'local' },
            total: options.estimateTotal ?? 1000,
        };
    };
    const customChat = options.requestChat;
    const requestChat = async (request, meta) => {
        calls.chats.push({ request, meta });
        if (customChat) return customChat(request, meta, calls.chats.length);
        return replyFor(request, options.replyOptions);
    };
    const customHide = options.hideRange;
    const hideRange = async (start, end, unhide) => {
        calls.hides.push({ start, end, unhide });
        if (customHide) return customHide(start, end, unhide);
        for (let messageid = start; messageid <= end; messageid += 1) {
            if (failIds.has(messageid)) continue;
            if (chat[messageid]) chat[messageid].is_system = !unhide;
        }
    };
    const customPersist = options.persist;
    const persist = async (operation) => {
        calls.persist += 1;
        if (customPersist) {
            const customResult = await customPersist(operation);
            if (customResult === false) {
                return { ok: false, applied: false, reason: 'metadata_write_failed' };
            }
            if (customResult !== undefined) return customResult;
        }
        return applyMetadataOperation(operation, metadata);
    };
    const input = {
        metadata,
        chat,
        config,
        model: options.model ?? MODEL,
        profileText: options.profileText ?? '',
        fixedTokens: options.fixedTokens ?? 500,
        fixedTokensAccuracy: options.fixedTokensAccuracy ?? 'exact',
        fixedTokensMeta: options.fixedTokensMeta === undefined ? {
            source: 'actual',
            tokenizer: { id: 'o200k_base', family: 'tiktoken', encoding: 'o200k_base', version: '1' },
            chatId: 'chat-1',
            modelId: options.model ?? MODEL,
            requestSeq: 'req-1',
            structureKey: 'struct-1',
        } : options.fixedTokensMeta,
        draft: options.draft === undefined ? '' : options.draft,
        recallReserve: options.recallReserve ?? 0,
        draftTokens: options.draftTokens ?? 0,
        now: options.now ?? 1700000000000,
        mode: options.mode ?? 'auto',
        structuredCapability: options.structuredCapability,
        countMessageTokens,
        countRequestTokens,
        estimateNextRequestTokens,
        requestChat,
        hideRange,
        persist,
        maxBatches: options.maxBatches,
    };
    return { input, chat, metadata, config, calls, previewOperation };
}

test('auto below threshold skips without calling the model', async () => {
    const world = createHarness({
        chat: makeChat(['a', 'b', 'c']),
        fixedTokens: 100,
        tokenFor: () => 50,
        estimateTotal: 200,
    });
    const result = await CF.runCompressionFlow(world.input);
    assert.equal(result.ok, true);
    assert.equal(result.skipped, 'below_threshold');
    assert.equal(result.mode, 'auto');
    assert.equal(result.batchesRun, 0);
    assert.equal(world.calls.countMessages.length, 1);
    assert.equal(world.calls.estimates.length, 1);
    assert.equal(world.calls.chats.length, 0);
    assert.equal(world.calls.countRequests.length, 0);
    assert.equal(world.calls.persist, 0);
    assert.equal(world.metadata.apercus_memory, undefined);
});

test('auto disabled and count-unavailable paths do not call the model', async () => {
    const disabled = createHarness({ config: makeConfig({ enabled: false }) });
    const disabledResult = await CF.runCompressionFlow(disabled.input);
    assert.equal(disabledResult.ok, true);
    assert.equal(disabledResult.skipped, 'disabled');
    assert.equal(disabled.calls.countMessages.length, 0);
    assert.equal(disabled.calls.chats.length, 0);

    const countUnavailable = createHarness({ countUnavailable: true });
    const unavailableResult = await CF.runCompressionFlow(countUnavailable.input);
    assert.equal(unavailableResult.ok, true);
    assert.equal(unavailableResult.skipped, 'count_unavailable');
    assert.equal(countUnavailable.calls.estimates.length, 0);
    assert.equal(countUnavailable.calls.chats.length, 0);

    const wrongScope = createHarness({ countScope: 'visible_story' });
    assert.equal((await CF.runCompressionFlow(wrongScope.input)).skipped, 'count_unavailable');
    assert.equal(wrongScope.calls.chats.length, 0);

    const wrongSource = createHarness({ countSource: 'gateway' });
    assert.equal((await CF.runCompressionFlow(wrongSource.input)).skipped, 'count_unavailable');
    assert.equal(wrongSource.calls.chats.length, 0);

    const roughAccuracy = createHarness({ countAccuracy: 'rough' });
    assert.equal((await CF.runCompressionFlow(roughAccuracy.input)).skipped, 'count_unavailable');
    assert.equal(roughAccuracy.calls.chats.length, 0);

    const estimatorUnavailable = createHarness({
        estimateResult: { status: 'unavailable', reason: 'scope_unavailable' },
    });
    const estimatorResult = await CF.runCompressionFlow(estimatorUnavailable.input);
    assert.equal(estimatorResult.ok, true);
    assert.equal(estimatorResult.skipped, 'count_unavailable');
    assert.equal(estimatorUnavailable.calls.estimates.length, 1);
    assert.equal(estimatorUnavailable.calls.chats.length, 0);

    const roughComponents = createHarness({
        estimateResult: {
            status: 'ok',
            componentAccuracy: { fixedTokens: 'exact', historyTokens: 'rough' },
            total: 1000,
        },
    });
    assert.equal((await CF.runCompressionFlow(roughComponents.input)).skipped, 'count_unavailable');
    assert.equal(roughComponents.calls.chats.length, 0);
});

test('one successful auto batch writes entry, hides and reads back, updates lastCompression and roster', async () => {
    const world = createHarness({
        replyOptions: {
            s: '事件摘要',
            roster: [{ op: 'new', name: 'Seraphina', aliases: ['塞拉菲娜'] }],
        },
    });
    const result = await CF.runCompressionFlow(world.input);
    assert.equal(result.ok, true);
    assert.equal(result.mode, 'auto');
    assert.equal(result.batchesRun, 1);
    assert.equal(result.batchesFailed, 0);
    assert.equal(result.failuresAdded, 0);
    assert.equal(result.entriesAdded, 1);
    assert.equal(result.entriesReplaced, 0);
    assert.equal(result.hiddenFailed, 0);
    assert.equal(result.remainingUnits, 0);
    assert.equal(result.structuredUnsupported, false);

    const stored = world.metadata.apercus_memory;
    assert.equal(stored.entries.length, 1);
    const written = stored.entries[0];
    assert.equal(written.id, '1-1');
    assert.equal(written.batchId, 1);
    assert.equal(written.rev, 1);
    assert.equal(written.s, '事件摘要');
    assert.equal(written.status, 'ok');
    assert.deepEqual(written.sources, [
        { messageid: 0, hash: hashOf('m0'), role: 'assistant', hiddenByMemory: true },
        { messageid: 1, hash: hashOf('m1'), role: 'assistant', hiddenByMemory: true },
        { messageid: 2, hash: hashOf('m2'), role: 'assistant', hiddenByMemory: true },
        { messageid: 3, hash: hashOf('m3'), role: 'assistant', hiddenByMemory: true },
    ]);
    assert.deepEqual(E.validateEntry(written), { ok: true });
    assert.deepEqual(stored.lastCompression, {
        batchId: 1,
        fromMessageid: 0,
        toMessageid: 3,
        endBoundaryHash: hashOf('m3'),
    });
    assert.equal(stored.characters.length, 1);
    assert.equal(stored.characters[0].name, 'Seraphina');
    assert.deepEqual(stored.characters[0].aliases, ['塞拉菲娜']);
    assert.equal(stored.nextBatchId, 2);

    assert.deepEqual(world.calls.hides, [{ start: 0, end: 3, unhide: false }]);
    assert.equal(world.chat[0].is_system, true);
    assert.equal(world.chat[1].is_system, true);
    assert.equal(world.chat[2].is_system, true);
    assert.equal(world.chat[3].is_system, true);
    assert.equal(world.chat[4].is_system, false);
    assert.equal(world.calls.chats.length, 1);
    assert.equal(world.calls.chats[0].meta.task, 'summary');
    assert.equal(world.calls.countRequests.length, 2);
    assert.equal(world.calls.persist, 3);
    assert.equal(result.pauseReason, undefined);
    assert.equal(result.unresolvedEntries, 0);
});

test('partial hide failure retains the false Entry without unhide, stale or lastCompression', async () => {
    const world = createHarness({
        chat: makeChat(['a', 'b', 'c']),
        fixedTokens: 700,
        hideFailIds: [1],
    });
    const result = await CF.runCompressionFlow(world.input);
    assert.equal(result.ok, true);
    assert.equal(result.batchesRun, 1);
    assert.equal(result.entriesAdded, 1);
    assert.equal(result.hiddenFailed, 1);
    assert.equal(result.pauseReason, 'unresolved_false_entry_retry_hide');
    assert.equal(result.unresolvedEntries, 1);
    assert.deepEqual(world.calls.hides, [{ start: 0, end: 1, unhide: false }]);
    assert.equal(world.calls.persist, 1);

    const stored = world.metadata.apercus_memory;
    assert.equal(stored.entries.length, 1);
    assert.equal(stored.entries[0].status, 'ok');
    assert.equal(stored.entries[0].rev, 1);
    assert.deepEqual(
        stored.entries[0].sources.map((source) => source.hiddenByMemory),
        [false, false],
    );
    assert.deepEqual(stored.entries[0].sources.map((source) => source.messageid), [0, 1]);
    assert.equal(stored.lastCompression, undefined);
    assert.equal(stored.failures, undefined);
    assert.equal(world.chat[0].is_system, true, 'already hidden floor stays hidden for retry-hide');
    assert.equal(world.chat[1].is_system, false);
    assert.equal(world.chat[2].is_system, false);

    // The retained ok false Entry covers these floors, so the next round does
    // not call the model again to re-extract the same sources.
    const secondWorld = createHarness({
        chat: world.chat,
        metadata: world.metadata,
        fixedTokens: 700,
    });
    const second = await CF.runCompressionFlow(secondWorld.input);
    assert.equal(second.ok, true);
    assert.equal(secondWorld.calls.chats.length, 0);
    assert.equal(secondWorld.calls.hides.length, 0);
    assert.equal(world.metadata.apercus_memory.entries[0].status, 'ok');
});

test('complete hide failure retains the false Entry and never unhides or marks stale', async () => {
    const world = createHarness({
        hideRange: async () => { throw new Error('hide_failed'); },
    });
    const result = await CF.runCompressionFlow(world.input);
    assert.equal(result.ok, true);
    assert.equal(result.batchesRun, 1);
    assert.equal(result.hiddenFailed, 1);
    assert.equal(result.pauseReason, 'unresolved_false_entry_retry_hide');
    assert.equal(result.unresolvedEntries, 1);
    assert.equal(world.calls.hides.length, 1);
    assert.equal(world.calls.hides[0].unhide, false);
    assert.equal(world.calls.persist, 1);
    const stored = world.metadata.apercus_memory;
    assert.equal(stored.entries.length, 1);
    assert.equal(stored.entries[0].status, 'ok');
    assert.equal(stored.entries[0].rev, 1);
    assert.deepEqual(stored.entries[0].sources.map((source) => source.hiddenByMemory), [false, false, false, false]);
    assert.equal(stored.lastCompression, undefined);
    assert.equal(world.chat.every((message) => message.is_system !== true), true);
});

test('partial hide failure never performs the removed stale-persist step', async () => {
    let world;
    world = createHarness({
        chat: makeChat(['a', 'b', 'c']),
        fixedTokens: 700,
        hideFailIds: [1],
        persist: async () => {
            if (world.calls.persist === 2) throw new Error('must_not_persist_stale');
        },
    });
    const result = await CF.runCompressionFlow(world.input);
    assert.equal(result.ok, true);
    assert.equal(result.pauseReason, 'unresolved_false_entry_retry_hide');
    assert.equal(result.unresolvedEntries, 1);
    assert.equal(world.calls.persist, 1);
    assert.deepEqual(world.calls.hides, [{ start: 0, end: 1, unhide: false }]);
    const stored = world.metadata.apercus_memory;
    assert.equal(stored.entries[0].status, 'ok');
    assert.equal(stored.entries[0].rev, 1);
    assert.deepEqual(stored.entries[0].sources.map((source) => source.hiddenByMemory), [false, false]);
    assert.equal(stored.lastCompression, undefined);
});

test('chat switch during hide aborts and keeps the persisted false Entry', async () => {
    const live = { chatId: 'chat-1', epoch: 0, generation: 0 };
    const newChat = makeChat(['new chat']);
    let world;
    world = createHarness({
        chat: makeChat(['a', 'b', 'c']),
        fixedTokens: 700,
        hideRange: async (start, end, unhide) => {
            for (let messageid = start; messageid <= end; messageid += 1) {
                if (!world.chat[messageid]) continue;
                world.chat[messageid].is_system = !unhide ? messageid !== 1 : false;
            }
            live.chatId = 'chat-2';
            live.generation = 1;
            live.chat = newChat;
        },
    });
    world.input.chatId = 'chat-1';
    world.input.epoch = 0;
    world.input.chatGeneration = 0;
    world.input.getLiveState = () => ({ ...live });
    const result = await CF.runCompressionFlow(world.input);
    assert.equal(result.ok, false);
    assert.equal(result.kind, 'context_changed');
    assert.equal(result.pauseReason, 'unresolved_false_entry_context_changed');
    assert.equal(result.unresolvedEntries, 1);
    assert.equal(world.calls.hides.length, 1);
    assert.equal(world.calls.hides[0].unhide, false);
    assert.equal(world.calls.persist, 1);
    const stored = world.metadata.apercus_memory;
    assert.equal(stored.entries.length, 1);
    assert.equal(stored.entries[0].status, 'ok');
    assert.equal(stored.entries[0].rev, 1);
    assert.deepEqual(stored.entries[0].sources.map((source) => source.hiddenByMemory), [false, false]);
    assert.equal(newChat[0].is_system, false);
});

test('two successful batches write two entries and the later batch wins lastCompression', async () => {
    const world = createHarness({
        config: makeConfig({ requestTokenBudget: 2400 }),
    });
    const result = await CF.runCompressionFlow(world.input);
    assert.equal(result.ok, true);
    assert.equal(result.batchesRun, 2);
    assert.equal(result.batchesFailed, 0);
    assert.equal(result.entriesAdded, 2);
    assert.equal(result.hiddenFailed, 0);
    assert.equal(result.remainingUnits, 0);

    const stored = world.metadata.apercus_memory;
    assert.deepEqual(stored.entries.map((item) => item.id), ['1-1', '2-1']);
    assert.deepEqual(stored.entries[0].sources.map((source) => source.messageid), [0, 1]);
    assert.deepEqual(stored.entries[1].sources.map((source) => source.messageid), [2, 3]);
    assert.deepEqual(stored.lastCompression, {
        batchId: 2,
        fromMessageid: 2,
        toMessageid: 3,
        endBoundaryHash: hashOf('m3'),
    });
    assert.equal(world.calls.chats.length, 2);
    assert.equal(world.calls.hides.length, 2);
    assert.equal(world.calls.persist, 6);
    assert.equal(world.chat[4].is_system, false);
});

test('a round runs at most five batches and reports remaining units', async () => {
    const texts = Array.from({ length: 13 }, (_, index) => `m${index}`);
    const world = createHarness({
        chat: makeChat(texts),
        config: makeConfig({ requestTokenBudget: 2400 }),
    });
    const result = await CF.runCompressionFlow(world.input);
    assert.equal(result.ok, true);
    assert.equal(result.batchesPlanned, 5);
    assert.equal(result.batchesRun, 5);
    assert.equal(result.entriesAdded, 5);
    assert.equal(result.remainingUnits, 2);
    assert.equal(world.calls.chats.length, 5);
    assert.equal(world.metadata.apercus_memory.entries.length, 5);
    assert.equal(world.metadata.apercus_memory.entries[4].id, '5-1');
    assert.deepEqual(world.metadata.apercus_memory.lastCompression, {
        batchId: 5,
        fromMessageid: 8,
        toMessageid: 9,
        endBoundaryHash: hashOf('m9'),
    });
    assert.equal(world.chat[9].is_system, true);
    assert.equal(world.chat[10].is_system, false);
    assert.equal(world.chat[12].is_system, false);
});

test('auto failure records one failure and pauses subsequent runs', async () => {
    const world = createHarness({
        chat: makeChat(['a', 'b', 'c']),
        fixedTokens: 700,
        requestChat: async () => ({ ok: false, kind: 'request_failed' }),
    });
    const result = await CF.runCompressionFlow(world.input);
    assert.equal(result.ok, false);
    assert.equal(result.kind, 'request_failed');
    assert.equal(result.mode, 'auto');
    assert.equal(result.batchesRun, 0);
    assert.equal(result.batchesFailed, 1);
    assert.equal(result.failuresAdded, 1);
    assert.equal(result.entriesAdded, 0);
    assert.equal(world.calls.chats.length, 2);
    assert.equal(world.calls.persist, 1);
    assert.equal(world.calls.hides.length, 0);

    const stored = world.metadata.apercus_memory;
    assert.equal(stored.entries, undefined);
    assert.equal(stored.failures.length, 1);
    const failure = stored.failures[0];
    assert.equal(failure.id, `auto-1-${world.input.now}`);
    assert.equal(failure.at, world.input.now);
    assert.equal(failure.kind, 'request_failed');
    assert.deepEqual(failure.messageids, [0, 1]);
    assert.deepEqual(failure.hashes, [hashOf('a'), hashOf('b')]);

    const paused = createHarness({
        metadata: world.metadata,
        chat: makeChat(['a', 'b', 'c']),
        fixedTokens: 700,
    });
    const pausedResult = await CF.runCompressionFlow(paused.input);
    assert.equal(pausedResult.ok, true);
    assert.equal(pausedResult.skipped, 'paused');
    assert.equal(paused.calls.chats.length, 0);
    assert.equal(paused.calls.persist, 0);
});

test('invalid output failure is recorded with kind invalid_output', async () => {
    const world = createHarness({
        chat: makeChat(['a', 'b', 'c']),
        fixedTokens: 700,
        requestChat: async () => ({ ok: true, text: 'not json' }),
    });
    const result = await CF.runCompressionFlow(world.input);
    assert.equal(result.ok, false);
    assert.equal(result.kind, 'invalid_output');
    assert.equal(result.failuresAdded, 1);
    assert.equal(world.calls.chats.length, 2);
    const failure = world.metadata.apercus_memory.failures[0];
    assert.equal(failure.kind, 'invalid_output');
    assert.deepEqual(failure.messageids, [0, 1]);
    assert.deepEqual(failure.hashes, [hashOf('a'), hashOf('b')]);
});

test('backfill ignores the trigger threshold, skips excluded floors and protects the newest floor', async () => {
    const chat = makeChat(['a', 'b', 'c', 'd']);
    const metadata = {
        apercus_memory: memory({
            excluded: [{ messageid: 0, hash: hashOf('a'), batchId: 1, at: 5 }],
        }),
    };
    const world = createHarness({
        chat,
        metadata,
        mode: 'backfill',
        config: makeConfig({ enabled: false }),
        fixedTokens: 0,
    });
    const result = await CF.runCompressionFlow(world.input);
    assert.equal(result.ok, true);
    assert.equal(result.mode, 'backfill');
    assert.equal(result.batchesRun, 1);
    assert.equal(result.entriesAdded, 1);
    assert.equal(world.calls.estimates.length, 0);
    assert.equal(world.calls.chats.length, 1);

    const stored = metadata.apercus_memory;
    assert.equal(stored.entries.length, 1);
    assert.deepEqual(stored.entries[0].sources.map((source) => source.messageid), [1, 2]);
    assert.deepEqual(stored.lastCompression, {
        batchId: 2,
        fromMessageid: 1,
        toMessageid: 2,
        endBoundaryHash: hashOf('c'),
    });
    assert.equal(chat[0].is_system, false);
    assert.equal(chat[1].is_system, true);
    assert.equal(chat[2].is_system, true);
    assert.equal(chat[3].is_system, false);
    assert.equal(stored.excluded.length, 1);
    assert.equal(world.calls.persist, 3);
});

test('backfill does not require fixed, recall or draft token inputs', async () => {
    const world = createHarness({
        chat: makeChat(['a', 'b']),
        mode: 'backfill',
        fixedTokens: undefined,
        recallReserve: undefined,
        draftTokens: undefined,
        fixedTokensMeta: null,
        draft: undefined,
    });
    delete world.input.fixedTokens;
    delete world.input.recallReserve;
    delete world.input.draftTokens;
    delete world.input.fixedTokensMeta;
    delete world.input.draft;
    const result = await CF.runCompressionFlow(world.input);
    assert.equal(result.ok, true);
    assert.equal(result.mode, 'backfill');
    assert.equal(result.batchesRun, 1);
    assert.equal(result.entriesAdded, 1);
    assert.equal(world.calls.estimates.length, 0);
    assert.equal(world.calls.countRequests.length, 2);
    assert.equal(world.calls.chats.length, 1);
});

test('backfill still rejects invalid provided fixed/recall/draft token values', async () => {
    for (const key of ['fixedTokens', 'recallReserve', 'draftTokens']) {
        const world = createHarness({
            chat: makeChat(['a', 'b']),
            mode: 'backfill',
            [key]: -1,
        });
        const result = await CF.runCompressionFlow(world.input);
        assert.equal(result.ok, false, key);
        assert.equal(result.kind, 'input_invalid', key);
        assert.equal(world.calls.chats.length, 0, key);
    }
});

test('backfill pauses while failures exist', async () => {
    const metadata = {
        apercus_memory: memory({
            failures: [{
                id: 'f1',
                at: 1,
                kind: 'request_failed',
                messageids: [0],
                hashes: [hashOf('a')],
            }],
        }),
    };
    const world = createHarness({
        chat: makeChat(['a', 'b']),
        metadata,
        mode: 'backfill',
    });
    const result = await CF.runCompressionFlow(world.input);
    assert.equal(result.ok, true);
    assert.equal(result.skipped, 'paused');
    assert.equal(world.calls.chats.length, 0);
    assert.equal(world.calls.persist, 0);
});

test('a stale unchanged event gets its own batch and keeps id/batchId with rev+1', async () => {
    const chat = makeChat(['旧一', '旧二']);
    const staleEntry = {
        id: '2-1',
        batchId: 2,
        sources: [
            { messageid: 0, hash: hashOf('旧一'), role: 'assistant', hiddenByMemory: false },
            { messageid: 1, hash: hashOf('旧二'), role: 'assistant', hiddenByMemory: false },
        ],
        rev: 3,
        s: '旧摘要',
        entities: [],
        status: 'stale',
    };
    const metadata = {
        apercus_memory: memory({
            nextBatchId: 3,
            entries: [staleEntry],
            recall: {
                status: 'ready',
                requestId: 'r1',
                epoch: 0,
                matches: [{ id: '2-1', sources: [{ messageid: 0, hash: hashOf('旧一') }] }],
                consumed: false,
            },
        }),
    };
    const world = createHarness({
        chat,
        metadata,
        fixedTokens: 800,
        replyOptions: { s: '新摘要' },
    });
    const result = await CF.runCompressionFlow(world.input);
    assert.equal(result.ok, true);
    assert.equal(result.batchesRun, 1);
    assert.equal(result.entriesAdded, 0);
    assert.equal(result.entriesReplaced, 1);
    assert.equal(result.hiddenFailed, 0);

    const stored = metadata.apercus_memory;
    assert.equal(stored.entries.length, 1);
    const replaced = stored.entries[0];
    assert.equal(replaced.id, '2-1');
    assert.equal(replaced.batchId, 2);
    assert.equal(replaced.rev, 4);
    assert.equal(replaced.s, '新摘要');
    assert.equal(replaced.status, 'ok');
    assert.deepEqual(replaced.sources.map((source) => source.messageid), [0, 1]);
    assert.deepEqual(replaced.sources.map((source) => source.hiddenByMemory), [true, true]);
    assert.deepEqual(E.validateEntry(replaced), { ok: true });
    assert.deepEqual(stored.lastCompression, {
        batchId: 2,
        fromMessageid: 0,
        toMessageid: 1,
        endBoundaryHash: hashOf('旧二'),
    });
    assert.equal(stored.recall.matches.length, 1);
    assert.equal(stored.recall.matches[0].id, '2-1');
    assert.equal(chat[0].is_system, true);
    assert.equal(chat[1].is_system, true);
    assert.equal(world.calls.persist, 3);
});

test('a source change before writeback discards the event without a failure', async () => {
    const chat = makeChat(['a', 'b', 'c']);
    const world = createHarness({
        chat,
        fixedTokens: 700,
        requestChat: async (request) => {
            chat[1].mes = '被改写';
            return replyFor(request);
        },
    });
    const result = await CF.runCompressionFlow(world.input);
    assert.equal(result.ok, true);
    assert.equal(result.batchesRun, 0);
    assert.equal(result.batchesFailed, 0);
    assert.equal(result.batchesDiscarded, 1);
    assert.equal(result.entriesAdded, 0);
    assert.equal(result.failuresAdded, 0);
    assert.equal(world.calls.chats.length, 1);
    assert.equal(world.calls.hides.length, 0);
    assert.equal(world.calls.persist, 0);
    assert.equal(world.metadata.apercus_memory, undefined);
});

test('structured fallback marks the connection capability unsupported', async () => {
    const capability = { unsupported: false };
    const world = createHarness({
        chat: makeChat(['a', 'b', 'c']),
        fixedTokens: 700,
        structuredCapability: capability,
        requestChat: async (request, meta, call) => {
            if (call === 1) return { ok: false, kind: 'request_failed' };
            return replyFor(request);
        },
    });
    const result = await CF.runCompressionFlow(world.input);
    assert.equal(result.ok, true);
    assert.equal(result.structuredUnsupported, true);
    assert.equal(result.batchesRun, 1);
    assert.equal(capability.unsupported, true);
    assert.equal(world.calls.chats.length, 2);
    assert.equal(world.calls.chats[1].meta.responseFormat, undefined);
    assert.equal(world.metadata.apercus_memory.entries.length, 1);
});

test('visibility scan marks user-unhidden entry stale, adds tombstones and unhides remaining sources', async () => {
    const chat = makeChat(['零', '一', '二'], { hidden: [2] });
    const metadata = {
        apercus_memory: memory({
            entries: [{
                id: '1-1',
                batchId: 1,
                sources: [
                    { messageid: 1, hash: hashOf('一'), role: 'assistant', hiddenByMemory: true },
                    { messageid: 2, hash: hashOf('二'), role: 'assistant', hiddenByMemory: true },
                ],
                rev: 1,
                s: '摘要',
                entities: [],
                status: 'ok',
            }],
        }),
    };
    const hideCalls = [];
    const hideRange = async (start, end, unhide) => {
        hideCalls.push({ start, end, unhide });
        for (let messageid = start; messageid <= end; messageid += 1) {
            chat[messageid].is_system = !unhide;
        }
    };
    const result = await CF.scanMemoryVisibility({
        metadata,
        chat,
        hideRange,
        now: 555,
    });
    assert.equal(result.ok, true);
    assert.equal(result.changed, true);
    assert.deepEqual(result.staleEntryIds, ['1-1']);
    assert.deepEqual(result.unhiddenIds, [2]);
    assert.equal(result.excludedAdded, 2);
    assert.deepEqual(hideCalls, [{ start: 2, end: 2, unhide: true }]);

    const stored = metadata.apercus_memory;
    assert.equal(stored.entries[0].status, 'stale');
    assert.equal(stored.entries[0].rev, 2);
    assert.deepEqual(stored.entries[0].sources.map((source) => source.hiddenByMemory), [false, false]);
    assert.deepEqual(stored.excluded, [
        { messageid: 1, hash: hashOf('一'), batchId: 1, at: 555 },
        { messageid: 2, hash: hashOf('二'), batchId: 1, at: 555 },
    ]);
    assert.equal(chat[1].is_system, false);
    assert.equal(chat[2].is_system, false);
});

test('planMemoryVisibility is pure and separate apply/execute controls metadata then hides', async () => {
    const chat = makeChat(['零', '一', '二'], { hidden: [2] });
    const metadata = {
        apercus_memory: memory({
            entries: [{
                id: '1-1',
                batchId: 1,
                sources: [
                    { messageid: 1, hash: hashOf('一'), role: 'assistant', hiddenByMemory: true },
                    { messageid: 2, hash: hashOf('二'), role: 'assistant', hiddenByMemory: true },
                ],
                rev: 1,
                s: '摘要',
                entities: [],
                status: 'ok',
            }],
        }),
    };
    const before = structuredClone(metadata);
    const hideCalls = [];
    const plan = await CF.planMemoryVisibility({ metadata, chat, now: 555 });
    assert.equal(plan.ok, true);
    assert.equal(plan.changed, true);
    assert.deepEqual(plan.staleEntryIds, ['1-1']);
    assert.deepEqual(plan.staleEntries, [{ entryId: '1-1', unhideMessageIds: [2] }]);
    assert.deepEqual(metadata, before, 'planning must not mutate metadata');
    assert.equal(hideCalls.length, 0, 'planning must not call hideRange');

    const applied = CF.applyMemoryVisibilityPlan(metadata, plan);
    assert.equal(applied.ok, true);
    assert.equal(metadata.apercus_memory.entries[0].status, 'stale');
    assert.deepEqual(metadata.apercus_memory.entries[0].sources.map((source) => source.hiddenByMemory), [false, false]);
    assert.equal(chat[2].is_system, true, 'metadata apply alone does not change floors');

    const effects = await CF.executeMemoryVisibilityPlan(plan, async (start, end, unhide) => {
        hideCalls.push({ start, end, unhide });
        chat[2].is_system = false;
    });
    assert.equal(effects.ok, true);
    assert.deepEqual(effects.unhiddenIds, [2]);
    assert.deepEqual(hideCalls, [{ start: 2, end: 2, unhide: true }]);
    assert.equal(chat[2].is_system, false);
});

test('visibility scan relocates a shifted source and repairs hiddenByMemory', async () => {
    const chat = makeChat(['甲', '乙'], { hidden: [0] });
    const metadata = {
        apercus_memory: memory({
            entries: [{
                id: '1-1',
                batchId: 1,
                sources: [{ messageid: 1, hash: hashOf('甲'), role: 'assistant', hiddenByMemory: false }],
                rev: 1,
                s: '摘要',
                entities: [],
                status: 'ok',
            }],
        }),
    };
    const hideCalls = [];
    const result = await CF.scanMemoryVisibility({
        metadata,
        chat,
        hideRange: async (...args) => { hideCalls.push(args); },
        now: 777,
    });
    assert.equal(result.ok, true);
    assert.equal(result.changed, true);
    assert.deepEqual(result.relocatedEntryIds, ['1-1']);
    assert.deepEqual(result.markedHiddenIds, [0]);
    assert.deepEqual(result.staleEntryIds, []);
    assert.deepEqual(result.unhiddenIds, []);
    assert.equal(hideCalls.length, 0);

    const stored = metadata.apercus_memory;
    assert.equal(stored.entries[0].sources[0].messageid, 0);
    assert.equal(stored.entries[0].sources[0].hiddenByMemory, true);
    assert.equal(stored.entries[0].status, 'ok');
    assert.equal(stored.excluded.length, 0);
});

test('context change during summary aborts before writes, failures or persist', async () => {
    const live = { chatId: 'chat-1', epoch: 0, generation: 0 };
    let attempts = 0;
    const world = createHarness({
        requestChat: async (request) => {
            attempts += 1;
            if (attempts === 1) {
                live.chatId = 'chat-2';
                live.generation = 1;
            }
            const payload = requestPayload(request);
            return {
                ok: true,
                text: JSON.stringify([{
                    messageids: payload.messages.map((message) => message.messageid),
                    s: '摘要',
                    entities: [],
                }]),
            };
        },
    });
    world.input.chatId = 'chat-1';
    world.input.epoch = 0;
    world.input.chatGeneration = 0;
    world.input.getLiveState = () => ({ ...live });
    const result = await CF.runCompressionFlow(world.input);
    assert.equal(result.ok, false);
    assert.equal(result.kind, 'context_changed');
    assert.equal(result.failuresAdded, 0);
    assert.equal(result.entriesAdded, 0);
    assert.equal(world.calls.chats.length, 1);
    assert.equal(world.calls.hides.length, 0);
    assert.equal(world.calls.persist, 0);
    assert.equal(world.metadata.apercus_memory, undefined);
});

test('context change during a failing summary aborts without recording a failure', async () => {
    const live = { chatId: 'chat-1', epoch: 0, generation: 0 };
    const world = createHarness({
        requestChat: async () => {
            live.chatId = 'chat-2';
            live.generation = 1;
            return { ok: false, kind: 'request_failed' };
        },
    });
    world.input.chatId = 'chat-1';
    world.input.epoch = 0;
    world.input.chatGeneration = 0;
    world.input.getLiveState = () => ({ ...live });
    const result = await CF.runCompressionFlow(world.input);
    assert.equal(result.ok, false);
    assert.equal(result.kind, 'context_changed');
    assert.equal(result.failuresAdded, 0);
    assert.equal(world.calls.hides.length, 0);
    assert.equal(world.calls.persist, 0);
    assert.equal(world.metadata.apercus_memory, undefined);
});

test('false Entry persists before hide and true flags persist after readback', async () => {
    const events = [];
    let world = null;
    world = createHarness({
        persist: async (operation) => {
            const preview = previewOperation(operation, world.metadata).draft;
            const sources = preview.apercus_memory?.entries?.[0]?.sources ?? [];
            events.push({
                type: 'persist',
                hidden: sources.map((source) => source.hiddenByMemory),
            });
            return undefined;
        },
        hideRange: async (start, end, unhide) => {
            const sources = world.metadata.apercus_memory?.entries?.[0]?.sources ?? [];
            events.push({
                type: 'hide',
                unhide,
                hiddenAtCall: sources.map((source) => source.hiddenByMemory),
            });
            for (let messageid = start; messageid <= end; messageid += 1) {
                if (world.chat[messageid]) world.chat[messageid].is_system = !unhide;
            }
        },
    });
    const result = await CF.runCompressionFlow(world.input);
    assert.equal(result.ok, true);
    assert.equal(result.pauseReason, undefined);
    assert.equal(events[0].type, 'persist');
    assert.deepEqual(events[0].hidden, [false, false, false, false]);
    assert.equal(events[1].type, 'hide');
    assert.equal(events[1].unhide, false);
    assert.deepEqual(events[1].hiddenAtCall, [false, false, false, false]);
    assert.equal(events[2].type, 'persist');
    assert.deepEqual(events[2].hidden, [true, true, true, true]);
    assert.equal(world.calls.persist, 3);
});

test('message deletion before false Entry persist aborts without hide or persist', async () => {
    const live = { chatId: 'chat-1', epoch: 0, generation: 0 };
    const world = createHarness({
        requestChat: async (request) => {
            world.chat.splice(0, 1);
            live.generation = 1;
            const payload = requestPayload(request);
            return {
                ok: true,
                text: JSON.stringify([{
                    messageids: payload.messages.map((message) => message.messageid),
                    s: '摘要',
                    entities: [],
                }]),
            };
        },
    });
    world.input.chatId = 'chat-1';
    world.input.epoch = 0;
    world.input.chatGeneration = 0;
    world.input.getLiveState = () => ({ ...live });
    const result = await CF.runCompressionFlow(world.input);
    assert.equal(result.ok, false);
    assert.equal(result.kind, 'context_changed');
    assert.equal(world.calls.hides.length, 0);
    assert.equal(world.calls.persist, 0);
    assert.equal(world.metadata.apercus_memory, undefined);
});

test('chat switch after false Entry persist skips hideRange and keeps the false Entry', async () => {
    const live = { chatId: 'chat-1', epoch: 0, generation: 0 };
    const newChat = makeChat(['new chat']);
    let persistedFalse = null;
    const world = createHarness({
        persist: async (operation) => {
            const preview = previewOperation(operation, world.metadata).draft;
            const entryValue = preview.apercus_memory?.entries?.[0];
            persistedFalse = entryValue
                ? entryValue.sources.map((source) => source.hiddenByMemory)
                : null;
            live.chatId = 'chat-2';
            live.generation = 1;
            live.chat = newChat;
            return undefined;
        },
    });
    world.input.chatId = 'chat-1';
    world.input.epoch = 0;
    world.input.chatGeneration = 0;
    world.input.getLiveState = () => ({ ...live });
    const result = await CF.runCompressionFlow(world.input);
    assert.equal(result.ok, false);
    assert.equal(result.kind, 'context_changed');
    assert.deepEqual(persistedFalse, [false, false, false, false]);
    assert.equal(world.calls.hides.length, 0, 'hideRange never runs after the target moved');
    assert.equal(world.calls.persist, 1);
    const stored = world.metadata.apercus_memory.entries;
    assert.equal(stored.length, 1);
    assert.equal(stored[0].status, 'ok');
    assert.deepEqual(stored[0].sources.map((source) => source.hiddenByMemory), [false, false, false, false]);
    assert.equal(newChat[0].is_system, false);
    assert.equal(result.pauseReason, 'unresolved_false_entry_context_changed');
    assert.equal(result.unresolvedEntries, 1);
    assert.equal(world.metadata.apercus_memory.failures, undefined);
});

test('chat switch during hideRange keeps the persisted false Entry and never unhides old ranges', async () => {
    const live = { chatId: 'chat-1', epoch: 0, generation: 0 };
    const newChat = makeChat(['new chat']);
    const world = createHarness({
        hideRange: async (start, end, unhide) => {
            assert.equal(unhide, false);
            for (let messageid = start; messageid <= end; messageid += 1) {
                if (world.chat[messageid]) world.chat[messageid].is_system = true;
            }
            live.chatId = 'chat-2';
            live.generation = 1;
            live.chat = newChat;
        },
    });
    world.input.chatId = 'chat-1';
    world.input.epoch = 0;
    world.input.chatGeneration = 0;
    world.input.getLiveState = () => ({ ...live });
    const result = await CF.runCompressionFlow(world.input);
    assert.equal(result.ok, false);
    assert.equal(result.kind, 'context_changed');
    assert.equal(world.calls.hides.length, 1);
    assert.equal(world.calls.hides.every((call) => call.unhide === false), true);
    assert.equal(world.calls.persist, 1);
    assert.equal(world.chat[0].is_system, true, 'hidden old floor stays untouched');
    assert.equal(newChat[0].is_system, false);
    const stored = world.metadata.apercus_memory.entries;
    assert.equal(stored.length, 1);
    assert.equal(stored[0].status, 'ok');
    assert.deepEqual(stored[0].sources.map((source) => source.hiddenByMemory), [false, false, false, false]);
    assert.equal(result.pauseReason, 'unresolved_false_entry_context_changed');
    assert.equal(result.unresolvedEntries, 1);
});

test('chat switch after hide during true-flag write leaves the persisted candidate without restoring old entries', async () => {
    const live = { chatId: 'chat-1', epoch: 0, generation: 0 };
    const newChat = makeChat(['new chat']);
    let persistCalls = 0;
    const world = createHarness({
        persist: async () => {
            persistCalls += 1;
            if (persistCalls === 2) {
                live.chatId = 'chat-2';
                live.generation = 1;
                live.chat = newChat;
            }
        },
    });
    world.input.chatId = 'chat-1';
    world.input.epoch = 0;
    world.input.chatGeneration = 0;
    world.input.getLiveState = () => ({ ...live });
    const result = await CF.runCompressionFlow(world.input);
    assert.equal(result.ok, false);
    assert.equal(result.kind, 'context_changed');
    assert.equal(world.calls.hides.length, 1);
    assert.equal(world.calls.persist, 2);
    const stored = world.metadata.apercus_memory.entries;
    assert.equal(stored.length, 1);
    assert.equal(stored[0].status, 'ok');
    assert.deepEqual(stored[0].sources.map((source) => source.hiddenByMemory), [true, true, true, true]);
    assert.equal(world.metadata.apercus_memory.lastCompression, undefined);
    assert.equal(result.pauseReason, 'compression_write_context_changed');
    assert.equal(result.unresolvedEntries, 1);
});

test('message deletion during hideRange keeps false Entry without numeric-range rollback', async () => {
    const live = { chatId: 'chat-1', epoch: 0, generation: 0 };
    const world = createHarness({
        hideRange: async (start, end, unhide) => {
            assert.equal(unhide, false);
            for (let messageid = start; messageid <= end; messageid += 1) {
                if (world.chat[messageid]) world.chat[messageid].is_system = true;
            }
            world.chat.splice(0, 1);
            live.generation = 1;
        },
    });
    world.input.chatId = 'chat-1';
    world.input.epoch = 0;
    world.input.chatGeneration = 0;
    world.input.getLiveState = () => ({ ...live });
    const result = await CF.runCompressionFlow(world.input);
    assert.equal(result.ok, false);
    assert.equal(result.kind, 'context_changed');
    assert.equal(world.calls.hides.length, 1);
    assert.equal(world.calls.hides.every((call) => call.unhide === false), true);
    assert.equal(world.calls.persist, 1);
    const stored = world.metadata.apercus_memory.entries;
    assert.equal(stored.length, 1);
    assert.equal(stored[0].status, 'ok');
    assert.deepEqual(stored[0].sources.map((source) => source.hiddenByMemory), [false, false, false, false]);
    assert.equal(result.pauseReason, 'unresolved_false_entry_context_changed');
    assert.equal(result.unresolvedEntries, 1);
});

test('false Entry persist failure never calls hideRange and keeps the old entry set', async () => {
    const chat = makeChat(['old', 'a', 'b', 'c'], { hidden: [0] });
    const existing = entry({
        id: '1-1',
        batchId: 1,
        sources: [{
            messageid: 0,
            hash: hashOf('old'),
            role: 'assistant',
            hiddenByMemory: true,
        }],
    });
    const metadata = {
        apercus_memory: memory({
            entries: [existing],
            nextBatchId: 2,
        }),
    };
    const world = createHarness({
        chat,
        metadata,
        fixedTokens: 700,
        persist: async () => { throw new Error('metadata_write_failed'); },
    });
    const result = await CF.runCompressionFlow(world.input);
    assert.equal(result.ok, false);
    assert.equal(result.kind, 'metadata_write_failed');
    assert.equal(result.reason, 'entry_false_persist_failed');
    assert.equal(result.pauseReason, 'entry_false_write_failed');
    assert.equal(result.persistFailed, true);
    assert.equal(world.calls.hides.length, 0);
    assert.equal(world.calls.persist, 1);
    const stored = metadata.apercus_memory.entries;
    assert.equal(stored.length, 1);
    assert.equal(stored[0].id, '1-1');
    assert.deepEqual(stored[0].sources.map((source) => source.hiddenByMemory), [true]);
    assert.equal(chat[0].is_system, true);
    assert.equal(chat[1].is_system, false);
    assert.equal(chat[2].is_system, false);
    assert.equal(metadata.apercus_memory.lastCompression, null);
    assert.equal(metadata.apercus_memory.failures.length, 0);
});

test('false Entry persist failure during deletion does not overwrite the rollback metadata', async () => {
    const live = { chatId: 'chat-1', epoch: 0, generation: 0 };
    const world = createHarness({
        persist: async () => {
            world.metadata.apercus_memory = {
                schema: 1,
                epoch: 0,
                nextBatchId: 1,
                entries: [],
                excluded: [{
                    messageid: 0,
                    hash: hashOf('m0'),
                    batchId: 1,
                    at: 999,
                }],
            };
            world.chat.splice(0, 1);
            live.generation = 1;
            throw new Error('metadata_write_failed');
        },
    });
    world.input.chatId = 'chat-1';
    world.input.epoch = 0;
    world.input.chatGeneration = 0;
    world.input.getLiveState = () => ({ ...live });
    const result = await CF.runCompressionFlow(world.input);
    assert.equal(result.ok, false);
    assert.equal(result.kind, 'context_changed');
    assert.equal(result.pauseReason, 'unresolved_false_entry_context_changed');
    assert.equal(world.calls.hides.length, 0);
    assert.equal(world.calls.persist, 1);
    const stored = world.metadata.apercus_memory;
    assert.deepEqual(stored.entries, [], 'the MESSAGE_DELETED rollback must not be replaced with old entries');
    assert.equal(stored.excluded.length, 1);
    assert.equal(stored.excluded[0].batchId, 1);
});

test('true-flag persist failure keeps the false Entry and visibility scan repairs hidden floors later', async () => {
    let persistCalls = 0;
    const world = createHarness({
        persist: async () => {
            persistCalls += 1;
            if (persistCalls === 2) throw new Error('metadata_write_failed');
        },
    });
    const result = await CF.runCompressionFlow(world.input);
    assert.equal(result.ok, false);
    assert.equal(result.kind, 'metadata_write_failed');
    assert.equal(result.reason, 'entry_true_persist_failed');
    assert.equal(result.pauseReason, 'unresolved_false_entry_visibility_repair');
    assert.equal(result.unresolvedEntries, 1);
    assert.equal(result.persistFailed, true);
    assert.equal(world.calls.hides.length, 1);
    assert.equal(world.calls.persist, 2);
    const stored = world.metadata.apercus_memory;
    assert.equal(stored.entries.length, 1);
    assert.equal(stored.entries[0].status, 'ok');
    assert.deepEqual(stored.entries[0].sources.map((source) => source.hiddenByMemory), [false, false, false, false]);
    assert.equal(stored.lastCompression, undefined);
    assert.equal(stored.failures, undefined);
    assert.equal(world.chat.every((message, index) => index === 4 ? !message.is_system : message.is_system), true);

    const scanned = await CF.scanMemoryVisibility({
        metadata: world.metadata,
        chat: world.chat,
        hideRange: async () => {},
    });
    assert.equal(scanned.ok, true);
    assert.equal(scanned.changed, true);
    assert.deepEqual(scanned.markedHiddenIds, [0, 1, 2, 3]);
    assert.deepEqual(stored.entries[0].sources.map((source) => source.hiddenByMemory), [true, true, true, true]);
    assert.equal(stored.lastCompression, undefined);
});

test('true-flag persist failure during deletion does not restore the false Entry over rollback metadata', async () => {
    const live = { chatId: 'chat-1', epoch: 0, generation: 0 };
    let persistCalls = 0;
    const world = createHarness({
        persist: async () => {
            persistCalls += 1;
            if (persistCalls === 2) {
                world.metadata.apercus_memory.entries = [];
                world.metadata.apercus_memory.excluded = [{
                    messageid: 0,
                    hash: hashOf('m0'),
                    batchId: 1,
                    at: 999,
                }];
                world.chat.splice(0, 1);
                live.generation = 1;
                throw new Error('metadata_write_failed');
            }
        },
    });
    world.input.chatId = 'chat-1';
    world.input.epoch = 0;
    world.input.chatGeneration = 0;
    world.input.getLiveState = () => ({ ...live });
    const result = await CF.runCompressionFlow(world.input);
    assert.equal(result.ok, false);
    assert.equal(result.kind, 'context_changed');
    assert.equal(result.pauseReason, 'compression_write_context_changed');
    assert.equal(world.calls.hides.length, 1);
    assert.equal(world.calls.persist, 2);
    const stored = world.metadata.apercus_memory;
    assert.deepEqual(stored.entries, [], 'the MESSAGE_DELETED rollback must not be replaced with the false Entry');
    assert.equal(stored.excluded.length, 1);
    assert.equal(stored.excluded[0].batchId, 1);
});

test('message deletion after hide during true-flag write does not overwrite rollback metadata', async () => {
    const live = { chatId: 'chat-1', epoch: 0, generation: 0 };
    let persistCalls = 0;
    const world = createHarness({
        persist: async () => {
            persistCalls += 1;
            if (persistCalls === 2) {
                world.metadata.apercus_memory.entries = [];
                world.metadata.apercus_memory.excluded = [{
                    messageid: 0,
                    hash: hashOf('m0'),
                    batchId: 1,
                    at: 999,
                }];
                world.chat.splice(0, 1);
                live.generation = 1;
                return { ok: false, reason: 'context_changed' };
            }
            return undefined;
        },
    });
    world.input.chatId = 'chat-1';
    world.input.epoch = 0;
    world.input.chatGeneration = 0;
    world.input.getLiveState = () => ({ ...live });
    const result = await CF.runCompressionFlow(world.input);
    assert.equal(result.ok, false);
    assert.equal(result.kind, 'context_changed');
    assert.equal(world.calls.hides.length, 1);
    assert.equal(world.calls.hides.every((call) => call.unhide === false), true);
    assert.equal(world.calls.persist, 2);
    const stored = world.metadata.apercus_memory;
    assert.deepEqual(stored.entries, [], 'the MESSAGE_DELETED rollback must not be replaced with old entries');
    assert.equal(stored.excluded.length, 1);
    assert.equal(stored.excluded[0].batchId, 1);
    assert.equal(stored.lastCompression, undefined);
    assert.equal(result.pauseReason, 'compression_write_context_changed');
    assert.equal(result.unresolvedEntries, 1);
});

test('a stale frozen context aborts before any counting or model call', async () => {
    const world = createHarness();
    world.input.chatId = 'chat-1';
    world.input.epoch = 0;
    world.input.chatGeneration = 0;
    world.input.getLiveState = () => ({ chatId: 'chat-2', epoch: 0, generation: 0 });
    const result = await CF.runCompressionFlow(world.input);
    assert.equal(result.ok, false);
    assert.equal(result.kind, 'context_changed');
    assert.equal(world.calls.countMessages.length, 0);
    assert.equal(world.calls.countRequests.length, 0);
    assert.equal(world.calls.chats.length, 0);
    assert.equal(world.calls.persist, 0);
    assert.equal(world.metadata.apercus_memory, undefined);
});

test('auto passes draft and fixedTokensMeta to the estimator and excludes role tool from visible history', async () => {
    const chat = makeChat(['m0', 'm1', 'm2', 'm3', 'm4']);
    chat[2].role = 'tool';
    chat[2].is_user = false;
    const world = createHarness({
        chat,
        fixedTokens: 600,
        recallReserve: 0,
        draft: 'draft text',
        draftTokens: 20,
        estimateTotal: 1020,
        estimateNextRequestTokens: async (input) => {
            return {
                status: 'ok',
                source: 'actual',
                componentAccuracy: { fixedTokens: 'exact', historyTokens: 'exact' },
                componentSources: { fixedTokens: 'actual', historyTokens: 'local' },
                breakdown: {
                    fixedTokens: 600,
                    historyTokens: 400,
                    recallReserve: 0,
                    draftTokens: 20,
                },
                total: 1020,
            };
        },
    });
    const result = await CF.runCompressionFlow(world.input);
    assert.equal(result.ok, true);
    assert.equal(world.calls.estimates.length, 1);
    const seen = world.calls.estimates[0];
    assert.equal(seen.draft, 'draft text');
    assert.equal(seen.fixedTokensMeta.source, 'actual');
    assert.equal(seen.fixedTokensMeta.chatId, 'chat-1');
    assert.equal(seen.fixedTokens, 600);
    assert.equal(seen.recallReserve, 0);
    const visibleIds = seen.messages.map((message) => message.messageid);
    assert.deepEqual(visibleIds, [0, 1, 3, 4]);
    assert.ok(!visibleIds.includes(2), 'role tool is not part of visible history');
});

test('auto without fixedTokensMeta and backfill without gateway request count both fail closed', async () => {
    const noMeta = createHarness({ fixedTokensMeta: null });
    const autoResult = await CF.runCompressionFlow(noMeta.input);
    assert.equal(autoResult.ok, true);
    assert.equal(autoResult.skipped, 'count_unavailable');
    assert.equal(noMeta.calls.estimates.length, 0);
    assert.equal(noMeta.calls.chats.length, 0);

    const backfill = createHarness({
        mode: 'backfill',
        countRequestTokens: async () => ({ status: 'unavailable', reason: 'count_failed' }),
    });
    const result = await CF.runCompressionFlow(backfill.input);
    assert.equal(result.ok, true);
    assert.equal(result.skipped, 'count_unavailable');
    assert.equal(backfill.calls.countRequests.length, 1);
    assert.equal(backfill.calls.chats.length, 0);
    assert.equal(backfill.calls.hides.length, 0);
});

test('roster change during summary conflicts locally on the flow-start expectedBase', async () => {
    const alice = { id: 'alice001', name: 'Alice', aliases: [], alwaysInject: false };
    const bob = { id: 'bob00001', name: 'Bob', aliases: [], alwaysInject: false };
    const seenBases = [];
    let world = null;
    world = createHarness({
        metadata: { apercus_memory: memory({ characters: [alice], nextBatchId: 1 }) },
        fixedTokens: 700,
        replyOptions: {
            s: '摘要',
            roster: [{ op: 'new', name: 'Seraphina', aliases: [] }],
            entities: [],
        },
        requestChat: async (request) => {
            // Another committed writer adds Bob while the summary request is
            // pending. The flow must not write its stale draft over this.
            world.metadata.apercus_memory.characters.push(bob);
            return replyFor(request, {
                s: '摘要',
                roster: [{ op: 'new', name: 'Seraphina', aliases: [] }],
                entities: [],
            });
        },
        persist: async (operation) => {
            seenBases.push(structuredClone(operation.expectedBase));
            return undefined;
        },
    });
    const result = await CF.runCompressionFlow(world.input);
    assert.equal(result.ok, false);
    assert.equal(result.kind, 'metadata_write_failed');
    assert.equal(result.reason, 'entry_false_persist_failed');
    assert.equal(result.pauseReason, 'entry_false_write_failed');
    assert.equal(world.calls.persist, 1);
    assert.equal(world.calls.hides.length, 0);
    assert.deepEqual(seenBases[0].apercus_memory.characters.map((character) => character.name), ['Alice']);
    const stored = world.metadata.apercus_memory;
    assert.deepEqual(stored.characters.map((character) => character.name), ['Alice', 'Bob']);
    assert.deepEqual(stored.entries, []);
});

test('roster operations apply to the latest accepted draft without replacing newer characters', async () => {
    const alice = { id: 'alice001', name: 'Alice', aliases: [], alwaysInject: false };
    const bob = { id: 'bob00001', name: 'Bob', aliases: [], alwaysInject: false };
    const world = createHarness({
        metadata: { apercus_memory: memory({ characters: [alice] }) },
        fixedTokens: 700,
        replyOptions: {
            s: '摘要',
            roster: [{ op: 'new', name: 'Seraphina', aliases: ['塞拉菲娜'] }],
            entities: [],
        },
    });
    let persistCalls = 0;
    world.input.persist = async (operation) => {
        persistCalls += 1;
        if (persistCalls < 3) return applyMetadataOperation(operation, world.metadata);
        // At the roster-ops write, the latest draft already has a newer
        // character. The operation must append Seraphina to that roster, not
        // replace the whole characters field with the flow-start copy.
        const draft = structuredClone(world.metadata);
        draft.apercus_memory.characters.push(bob);
        const value = operation.apply(draft);
        if (value && typeof value === 'object' && value.ok === false) {
            return { ok: false, applied: false, reason: value.reason, value };
        }
        world.metadata.apercus_memory = structuredClone(draft.apercus_memory);
        return { ok: true, applied: true, value };
    };
    const result = await CF.runCompressionFlow(world.input);
    assert.equal(result.ok, true);
    assert.equal(persistCalls, 3);
    const names = world.metadata.apercus_memory.characters.map((character) => character.name);
    assert.deepEqual(names, ['Alice', 'Bob', 'Seraphina']);
});
