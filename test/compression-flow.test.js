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
            scope: options.countScope ?? 'visible_story',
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
            componentAccuracy: { fixedTokens: 'exact', historyTokens: 'exact' },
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
    const persist = async () => {
        calls.persist += 1;
        if (customPersist) return customPersist();
    };
    const input = {
        metadata,
        chat,
        config,
        model: options.model ?? MODEL,
        profileText: options.profileText ?? '',
        fixedTokens: options.fixedTokens ?? 500,
        fixedTokensAccuracy: options.fixedTokensAccuracy ?? 'exact',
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
    return { input, chat, metadata, config, calls };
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

    const wrongScope = createHarness({ countScope: 'message_text' });
    assert.equal((await CF.runCompressionFlow(wrongScope.input)).skipped, 'count_unavailable');
    assert.equal(wrongScope.calls.chats.length, 0);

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
    assert.equal(world.calls.persist, 1);
});

test('partial hide failure still writes the entry but does not update lastCompression', async () => {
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

    const stored = world.metadata.apercus_memory;
    assert.equal(stored.entries.length, 1);
    assert.equal(stored.entries[0].status, 'ok');
    assert.deepEqual(
        stored.entries[0].sources.map((source) => source.hiddenByMemory),
        [true, false],
    );
    assert.equal(stored.lastCompression, undefined);
    assert.equal(world.chat[0].is_system, true);
    assert.equal(world.chat[1].is_system, false);
    assert.equal(world.chat[2].is_system, false);
    assert.equal(world.calls.persist, 1);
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
    assert.equal(world.calls.persist, 1);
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
    assert.equal(world.calls.persist, 1);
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
    assert.equal(world.calls.persist, 1);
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
