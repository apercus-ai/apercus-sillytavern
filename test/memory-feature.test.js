'use strict';

const { after, before, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { pathToFileURL } = require('node:url');
const path = require('node:path');
const { createStMock } = require('./helpers/st-mock.js');

let Feature;
let MS;
let Identity;
let Hooks;
let TokenizerEngine;
let engine;
let MetadataWriter;

before(async () => {
    Feature = await import(pathToFileURL(path.join(__dirname, '..', 'ui', 'memory', 'feature.mjs')).href);
    MS = await import(pathToFileURL(path.join(__dirname, '..', 'ui', 'memory', 'memory-store.mjs')).href);
    Identity = await import(pathToFileURL(path.join(__dirname, '..', 'ui', 'memory', 'source-identity.mjs')).href);
    Hooks = await import(pathToFileURL(path.join(__dirname, '..', 'ui', 'memory', 'request-hooks.mjs')).href);
    MetadataWriter = await import(pathToFileURL(path.join(__dirname, '..', 'ui', 'memory', 'metadata-writer.mjs')).href);
    TokenizerEngine = await import(pathToFileURL(path.join(__dirname, '..', 'ui', 'token', 'tokenizer-engine.mjs')).href);
    const base = path.join(__dirname, '..', 'ui', 'token');
    engine = await TokenizerEngine.loadTokenizerEngine({
        loadAsset: async (relative) => fs.readFileSync(path.join(base, relative)),
    });
});

after(() => {
    if (engine) engine.dispose();
});

async function settle() {
    for (let index = 0; index < 20; index += 1) await new Promise((resolve) => setImmediate(resolve));
}

function deferred() {
    let resolve;
    const promise = new Promise((resolvePromise) => { resolve = resolvePromise; });
    return { promise, resolve };
}

async function waitFor(predicate, attempts = 200) {
    for (let index = 0; index < attempts; index += 1) {
        if (predicate()) return;
        await new Promise((resolve) => setImmediate(resolve));
    }
    throw new Error('waitFor_timeout');
}

function config() {
    return {
        schema: 1,
        rev: 1,
        enabled: true,
        prompt: '请压缩。',
        contextTokenBudget: 63000,
        requestTokenBudget: 70000,
        compressionTriggerRatio: 0.95,
        compressionTargetTokens: 40000,
        maxInjectMessages: 16,
        maxInjectTokens: 24000,
    };
}

function adapterFor(st) {
    return {
        get eventSource() { return st.eventSource; },
        get eventTypes() { return st.eventTypes; },
        getChat: () => st.chat,
        getChatId: () => st.chatId,
        getGroupId: () => st.groupId,
        setExtensionPrompt: (key, value, cfg) => st.setExtensionPrompt(key, value, cfg),
        syncMesToSwipe: (id) => st.syncMesToSwipe(id),
        saveChat: () => st.saveChat(),
        hideChatMessageRange: (start, end, unhide) => st.hideChatMessageRange(start, end, unhide),
    };
}

function makeWriter(st, getMetadata, options = {}) {
    const calls = [];
    let sequence = 0;
    const writer = MetadataWriter.createMetadataWriter({
        owner: {},
        getContext: () => ({
            chatMetadata: getMetadata(),
            chat: st.chat,
            chatId: st.chatId,
            groupId: st.groupId,
            characterId: 0,
            characters: [{ avatar: 'char-a.png' }],
        }),
        request: async (payload) => {
            calls.push(payload);
            if (typeof options.failAt === 'function' && options.failAt(calls.length, payload)) {
                const status = Number.isInteger(options.failStatus) ? options.failStatus : 500;
                const code = typeof options.failCode === 'string' && options.failCode.length > 0
                    ? options.failCode
                    : 'metadata_write_failed';
                return { ok: false, status, json: { error: { code } } };
            }
            sequence += 1;
            return {
                ok: true,
                status: 200,
                json: {
                    ok: true,
                    integrity: `00000000-0000-4000-8000-${String(sequence).padStart(12, '0')}`,
                },
            };
        },
    });
    return { metadataWriter: writer, calls };
}

function makeHooks(options = {}) {
    const calls = { count: [], chat: [] };
    const estimator = {
        countMessageTokens: async (messages, opts) => ({
            status: 'ok',
            model: opts.model,
            source: 'local',
            counts: new Map(messages.map((message) => [message.messageid, 10])),
            total: messages.length * 10,
            accuracy: options.messageAccuracy || 'exact',
            scope: 'message_text',
            tokenizer: { id: 't', family: 'f', encoding: 'e', version: 'v' },
        }),
        countRequestTokens: async (request, opts) => {
            calls.count.push({ request, opts });
            if (options.countUnavailable) return { status: 'unavailable', reason: 'count_unsupported' };
            return {
                status: 'ok',
                model: opts && opts.model ? opts.model : request.model,
                source: 'gateway',
                total: 100,
                accuracy: 'exact',
                scope: 'request',
                countedBy: 'gateway',
                tokenizer: { id: 't', family: 'f', encoding: 'e', version: 'v' },
            };
        },
        estimateVisibleStoryTokens: async (messages, opts) => {
            if (options.historyUnavailable) {
                return { status: 'unavailable', reason: 'scope_unavailable' };
            }
            const visible = messages.filter((message) => (
                message.is_system !== true
                && message.role !== 'tool'
                && !(message.extra && message.extra[Symbol.for('ignore')])
            ));
            return {
                status: 'ok',
                model: opts && opts.model ? opts.model : undefined,
                source: 'local',
                total: visible.length * 10,
                accuracy: options.historyAccuracy || 'exact',
                scope: 'visible_story',
                tokenizer: { id: 't', family: 'f', encoding: 'e', version: 'v' },
            };
        },
        estimateNextRequestTokens: async () => ({ status: 'unavailable', reason: 'scope_unavailable' }),
    };
    return {
        calls,
        estimator,
        countRequestTokens: (request, opts) => estimator.countRequestTokens(request, opts),
        requestChat: async (request, meta) => {
            calls.chat.push({ request, meta });
            return { ok: true, text: '[]' };
        },
        requestAnalysis: async () => ({ ok: true, text: '{}' }),
    };
}

function userMessage(text) {
    return { name: 'You', is_user: true, is_system: false, mes: text, extra: {}, send_date: 1 };
}

async function makeEntry(st, messageid, text, id = '1-1') {
    const identity = await Identity.buildSourceIdentity({ messageid, text, isUser: false });
    return {
        id,
        batchId: Number(id.split('-')[0]),
        sources: [{
            messageid,
            hash: identity.source.hash,
            role: 'assistant',
            hiddenByMemory: true,
        }],
        rev: 1,
        s: '旧事件摘要',
        entities: [{ name: 'Alice', type: 'character' }],
        status: 'ok',
    };
}

async function makeEntryFromMessages(st, messagePairs, id = '1-1') {
    const sources = [];
    for (const [messageid, text, hiddenByMemory = true] of messagePairs) {
        const identity = await Identity.buildSourceIdentity({ messageid, text, isUser: false });
        sources.push({
            messageid,
            hash: identity.source.hash,
            role: 'assistant',
            hiddenByMemory,
        });
    }
    return {
        id,
        batchId: Number(id.split('-')[0]),
        sources,
        rev: 1,
        s: '旧事件摘要',
        entities: [],
        status: 'ok',
    };
}

test('recall tag dispatches search through ST generate, settles ready, and builds injection', async () => {
    const hiddenText = '旧事件正文';
    const st = createStMock({ chatId: 'chat-1' });
    st.chat.push(st.makeAssistantMessage(hiddenText, { is_system: true }));
    const entry = await makeEntry(st, 0, hiddenText);
    const metadata = {
        apercus_memory: {
            schema: 1,
            epoch: 1,
            entries: [entry],
            config: config(),
            characters: [{ id: 'aaaaaaaa', name: 'Alice', aliases: [], alwaysInject: false }],
        },
    };
    st.chat.push(userMessage('然后呢？'));
    const hooks = makeHooks();
    const generateBodies = [];
    const feature = Feature.createMemoryFeature({
        st: adapterFor(st),
        getMetadata: () => metadata,
        getExtensionSettings: () => ({}),
        metadataWriter: makeWriter(st, () => metadata).metadataWriter,
        hooks,
        currentModel: () => 'model-a',
        searchTransportReady: () => true,
        getFixedTokens: () => ({ ok: true, tokens: 1000, accuracy: 'exact' }),
        getDraft: () => '',
        generate: async (body) => {
            generateBodies.push(body);
            if (generateBodies.length === 1) {
                return {
                    ok: true,
                    status: 200,
                    json: {
                        choices: [{
                            message: {
                                content: '',
                                tool_calls: [{
                                    id: 'call-1',
                                    type: 'function',
                                    function: { name: 'read_summaries', arguments: '{}' },
                                }],
                            },
                        }],
                    },
                };
            }
            return {
                ok: true,
                status: 200,
                json: { choices: [{ message: { content: '{"ids":["1-1"]}' } }] },
            };
        },
    });
    await feature.start();

    await feature.providers.onTagDetected({
        chatId: 'chat-1',
        epoch: 1,
        text: '<!--apercus-recall-->',
        chat: st.chat,
    });
    for (let attempt = 0; attempt < 5 && feature.pendingSearchCount() > 0; attempt += 1) {
        await settle();
    }
    await settle();

    const recall = MS.readRecall(metadata);
    assert.equal(recall.status, 'ready');
    assert.equal(recall.matches[0].id, '1-1');
    assert.equal(generateBodies.length, 2);
    assert.equal(generateBodies[0].chat_completion_source, 'custom');
    assert.equal(generateBodies[0].custom_url, 'https://api.apercus.ai/v1');
    assert.equal(generateBodies[0].tool_choice, 'required');
    assert.equal(generateBodies[0].stream, false);
    assert.equal(generateBodies[0].tools[0].function.name, 'read_summaries');
    assert.equal(generateBodies[1].tool_choice, 'auto');
    assert.ok(hooks.calls.count.length >= 1);
    assert.equal(hooks.calls.count[0].opts.source, 'gateway');

    const built = await feature.providers.buildRecallBlock({
        chat: st.chat,
        recall,
        epoch: 1,
    });
    assert.equal(typeof built.block, 'string');
    assert.match(built.block, /旧事件正文/);
    assert.match(built.block, /以下是更早剧情的参考内容/);
    assert.equal(built.reserveTokens, 10);

    // State blocks provider mounts alwaysInject characters.
    const stateBlocks = await feature.providers.getStateBlocks({ chat: st.chat });
    assert.deepEqual(stateBlocks, {});
});

test('recall search with unavailable count settles empty and consumed', async () => {
    const st = createStMock({ chatId: 'chat-2' });
    st.chat.push(userMessage('问题'));
    const metadata = {
        apercus_memory: { schema: 1, epoch: 2, entries: [], config: config() },
    };
    const hooks = makeHooks({ countUnavailable: true });
    const feature = Feature.createMemoryFeature({
        st: adapterFor(st),
        getMetadata: () => metadata,
        getExtensionSettings: () => ({}),
        metadataWriter: makeWriter(st, () => metadata).metadataWriter,
        hooks,
        currentModel: () => 'model-a',
        searchTransportReady: () => true,
        generate: async () => {
            throw new Error('must not send a model call when counting is unavailable');
        },
    });
    await feature.providers.onTagDetected({
        chatId: 'chat-2',
        epoch: 2,
        text: '<!--apercus-recall-->',
        chat: st.chat,
    });
    for (let attempt = 0; attempt < 5 && feature.pendingSearchCount() > 0; attempt += 1) {
        await settle();
    }
    await settle();
    const recall = MS.readRecall(metadata);
    assert.equal(recall.status, 'empty');
    assert.equal(recall.consumed, true);
    assert.equal(recall.matches.length, 0);
});

test('recall search stops before counting or generating when the transport is not gateway Custom', async () => {
    const st = createStMock({ chatId: 'chat-transport-guard' });
    st.chat.push(userMessage('问题'));
    const metadata = {
        apercus_memory: { schema: 1, epoch: 2, entries: [], config: config() },
    };
    const hooks = makeHooks();
    let generateCalls = 0;
    const feature = Feature.createMemoryFeature({
        st: adapterFor(st),
        getMetadata: () => metadata,
        getExtensionSettings: () => ({}),
        metadataWriter: makeWriter(st, () => metadata).metadataWriter,
        hooks,
        currentModel: () => 'model-a',
        searchTransportReady: () => false,
        generate: async () => {
            generateCalls += 1;
            throw new Error('must not send a model call when the transport is unavailable');
        },
    });
    await feature.providers.onTagDetected({
        chatId: 'chat-transport-guard',
        epoch: 2,
        text: '<!--apercus-recall-->',
        chat: st.chat,
    });
    for (let attempt = 0; attempt < 10 && feature.pendingSearchCount() > 0; attempt += 1) {
        await settle();
    }
    await settle();
    const recall = MS.readRecall(metadata);
    assert.equal(hooks.calls.count.length, 0, 'no /memory/count request is attempted');
    assert.equal(generateCalls, 0, 'no model request is attempted');
    assert.equal(recall.status, 'empty');
    assert.equal(recall.consumed, true);
    assert.deepEqual(recall.matches, []);
});

test('recall search retries a failed terminal write so recall does not stay searching', async () => {
    const st = createStMock({ chatId: 'chat-settle-retry' });
    st.chat.push(userMessage('问题'));
    const metadata = {
        apercus_memory: { schema: 1, epoch: 2, entries: [], config: config() },
    };
    const hooks = makeHooks({ countUnavailable: true });
    const writerBox = makeWriter(st, () => metadata, {
        failAt: (call) => call === 2,
    });
    const feature = Feature.createMemoryFeature({
        st: adapterFor(st),
        getMetadata: () => metadata,
        getExtensionSettings: () => ({}),
        metadataWriter: writerBox.metadataWriter,
        hooks,
        currentModel: () => 'model-a',
        searchTransportReady: () => true,
        generate: async () => {
            throw new Error('must not send a model call when counting is unavailable');
        },
    });
    await feature.providers.onTagDetected({
        chatId: 'chat-settle-retry',
        epoch: 2,
        text: '<!--apercus-recall-->',
        chat: st.chat,
    });
    for (let attempt = 0; attempt < 10 && feature.pendingSearchCount() > 0; attempt += 1) {
        await settle();
    }
    await settle();
    const recall = MS.readRecall(metadata);
    assert.equal(recall.status, 'empty');
    assert.equal(recall.consumed, true);
    assert.deepEqual(recall.matches, []);
    assert.equal(writerBox.calls.length, 3, 'failed settle write is retried once');
});

test('recall settlement stops immediately on 4xx without burning retries', async () => {
    for (const [status, code] of [[422, 'invalid_request'], [429, 'rate_limited'], [403, 'forbidden']]) {
        const st = createStMock({ chatId: `chat-settle-${status}` });
        st.chat.push(userMessage('问题'));
        const metadata = {
            apercus_memory: { schema: 1, epoch: 2, entries: [], config: config() },
        };
        const hooks = makeHooks({ countUnavailable: true });
        const writerBox = makeWriter(st, () => metadata, {
            failAt: (call) => call >= 2,
            failStatus: status,
            failCode: code,
        });
        const feature = Feature.createMemoryFeature({
            st: adapterFor(st),
            getMetadata: () => metadata,
            getExtensionSettings: () => ({}),
            metadataWriter: writerBox.metadataWriter,
            hooks,
            currentModel: () => 'model-a',
            searchTransportReady: () => true,
            generate: async () => {
                throw new Error('must not send a model call when counting is unavailable');
            },
        });
        await feature.providers.onTagDetected({
            chatId: `chat-settle-${status}`,
            epoch: 2,
            text: '<!--apercus-recall-->',
            chat: st.chat,
        });
        for (let attempt = 0; attempt < 10 && feature.pendingSearchCount() > 0; attempt += 1) {
            await settle();
        }
        await settle();
        assert.equal(writerBox.calls.length, 2, `${status} writes dispatch plus one settlement attempt`);
        const recall = MS.readRecall(metadata);
        assert.equal(recall.status, 'searching');
        assert.equal(recall.consumed, false);
    }
});

test('recall settlement that exhausts retries is retried before the next tag dispatch', async () => {
    const st = createStMock({ chatId: 'chat-settle-pending' });
    st.chat.push(userMessage('问题'));
    const metadata = {
        apercus_memory: { schema: 1, epoch: 2, entries: [], config: config() },
    };
    const hooks = makeHooks({ countUnavailable: true });
    const writerBox = makeWriter(st, () => metadata, {
        failAt: (call) => call >= 2 && call <= 4,
    });
    const feature = Feature.createMemoryFeature({
        st: adapterFor(st),
        getMetadata: () => metadata,
        getExtensionSettings: () => ({}),
        metadataWriter: writerBox.metadataWriter,
        hooks,
        currentModel: () => 'model-a',
        searchTransportReady: () => true,
        generate: async () => {
            throw new Error('must not send a model call when counting is unavailable');
        },
    });

    await feature.providers.onTagDetected({
        chatId: 'chat-settle-pending',
        epoch: 2,
        text: '<!--apercus-recall-->',
        chat: st.chat,
    });
    for (let attempt = 0; attempt < 200; attempt += 1) {
        if (writerBox.calls.length >= 4 && feature.pendingSearchCount() === 0) break;
        await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(writerBox.calls.length, 4, 'dispatch plus three failed settlement writes');
    assert.equal(feature.pendingSearchCount(), 0);
    let recall = MS.readRecall(metadata);
    assert.equal(recall.status, 'searching');
    assert.equal(recall.consumed, false);

    await feature.providers.onTagDetected({
        chatId: 'chat-settle-pending',
        epoch: 2,
        text: '<!--apercus-recall-->',
        chat: st.chat,
    });
    for (let attempt = 0; attempt < 200; attempt += 1) {
        if (writerBox.calls.length >= 7 && feature.pendingSearchCount() === 0) break;
        await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(writerBox.calls.length, 7, 'pending settlement write, new dispatch, new settlement');
    assert.equal(feature.pendingSearchCount(), 0);
    recall = MS.readRecall(metadata);
    assert.equal(recall.status, 'empty');
    assert.equal(recall.consumed, true);
    assert.deepEqual(recall.matches, []);
});

test('recall block uses real request hooks with exact local message counts', async () => {
    const hiddenText = '旧事件正文';
    const st = createStMock({ chatId: 'chat-real-hooks' });
    st.chat.push(st.makeAssistantMessage(hiddenText, { is_system: true }));
    const entry = await makeEntry(st, 0, hiddenText);
    const metadata = {
        apercus_memory: {
            schema: 1,
            epoch: 1,
            entries: [entry],
            config: config(),
        },
    };
    st.chat.push(userMessage('然后呢？'));
    let model = 'gpt-4o';
    let requestCalls = 0;
    const hooks = Hooks.createMemoryRequestHooks({
        request: async () => {
            requestCalls += 1;
            return { ok: false, status: 0, json: null, error: { code: 'network_error' } };
        },
        currentModel: () => model,
        localTokenizer: engine,
    });
    const feature = Feature.createMemoryFeature({
        st: adapterFor(st),
        getMetadata: () => metadata,
        getExtensionSettings: () => ({}),
        metadataWriter: makeWriter(st, () => metadata).metadataWriter,
        hooks,
        currentModel: () => model,
        getFixedTokens: () => ({ ok: true, tokens: 1000, accuracy: 'exact' }),
        getDraft: () => '',
        generate: async () => {
            throw new Error('recall block must not trigger a model call');
        },
    });
    const recall = {
        status: 'ready',
        requestId: 'r-1',
        epoch: 1,
        matches: [{ id: '1-1' }],
        consumed: false,
    };
    const built = await feature.providers.buildRecallBlock({ chat: st.chat, recall, epoch: 1 });
    assert.equal(typeof built.block, 'string');
    assert.match(built.block, /旧事件正文/);
    assert.ok(built.reserveTokens > 0);
    assert.equal(requestCalls, 0);

    model = 'unknown-model';
    const rough = await feature.providers.buildRecallBlock({ chat: st.chat, recall, epoch: 1 });
    assert.equal(rough.block, null);
    assert.equal(rough.reserveTokens, 0);
    assert.equal(requestCalls, 0);
});

test('recall neighbors exclude hidden floors of stale or edited entries', async () => {
    const st = createStMock({ chatId: 'chat-neighbor' });
    const recalledText = '召回来源原文';
    const editedText = '用户自行隐藏且已改写的楼层内容';
    st.chat.push(userMessage('问题'));
    st.chat.push(st.makeAssistantMessage(recalledText, { is_system: true }));
    st.chat.push(st.makeAssistantMessage(editedText, { is_system: true }));
    const entryA = await makeEntry(st, 1, recalledText, '1-1');
    const old = await Identity.buildSourceIdentity({
        messageid: 2,
        text: '改写前旧正文',
        isUser: false,
    });
    const entryB = {
        id: '2-1',
        batchId: 2,
        sources: [{
            messageid: 2,
            hash: old.source.hash,
            role: 'assistant',
            hiddenByMemory: true,
        }],
        rev: 1,
        s: '旧摘要',
        entities: [],
        status: 'ok',
    };
    const metadata = {
        apercus_memory: {
            schema: 1,
            epoch: 1,
            entries: [entryA, entryB],
            config: config(),
        },
    };
    const feature = Feature.createMemoryFeature({
        st: adapterFor(st),
        getMetadata: () => metadata,
        getExtensionSettings: () => ({}),
        metadataWriter: makeWriter(st, () => metadata).metadataWriter,
        hooks: makeHooks(),
        currentModel: () => 'model-a',
        getFixedTokens: () => ({ ok: true, tokens: 1000, accuracy: 'exact' }),
        getDraft: () => '',
    });
    const recall = {
        status: 'ready',
        requestId: 'r-1',
        epoch: 1,
        matches: [{ id: '1-1' }],
        consumed: false,
    };
    const built = await feature.providers.buildRecallBlock({
        chat: st.chat,
        chatId: 'chat-neighbor',
        recall,
        epoch: 1,
    });
    assert.equal(typeof built.block, 'string');
    assert.match(built.block, /召回来源原文/);
    assert.equal(built.block.includes(editedText), false);
});

test('recall reserve reads zero when consumed or non-ready; request snapshot survives until finish', async () => {
    const hiddenText = '旧事件正文';
    const st = createStMock({ chatId: 'chat-reserve' });
    st.chat.push(st.makeAssistantMessage(hiddenText, { is_system: true }));
    const entry = await makeEntry(st, 0, hiddenText);
    const ready = {
        status: 'ready',
        requestId: 'r-1',
        epoch: 1,
        matches: [{
            id: '1-1',
            sources: entry.sources.map((source) => ({
                messageid: source.messageid,
                hash: source.hash,
            })),
        }],
        consumed: false,
    };
    const metadata = {
        apercus_memory: {
            schema: 1,
            epoch: 1,
            entries: [entry],
            recall: ready,
            config: config(),
        },
    };
    st.chat.push(userMessage('然后呢？'));
    const feature = Feature.createMemoryFeature({
        st: adapterFor(st),
        getMetadata: () => metadata,
        getExtensionSettings: () => ({}),
        metadataWriter: makeWriter(st, () => metadata).metadataWriter,
        hooks: makeHooks(),
        currentModel: () => 'model-a',
        getFixedTokens: () => ({ ok: true, tokens: 1000, accuracy: 'exact' }),
        getDraft: () => '',
    });
    const built = await feature.providers.buildRecallBlock({
        chat: st.chat,
        chatId: 'chat-reserve',
        recall: ready,
        epoch: 1,
    });
    assert.equal(built.reserveTokens, 10);
    assert.equal(feature.getRecallReserve(), 10);
    assert.equal(feature.getRecallReserveSnapshot(), 10);

    MS.writeRecall(metadata, { ...ready, consumed: true });
    assert.equal(feature.getRecallReserve(), 0);
    assert.equal(feature.getRecallReserveSnapshot(), 10);

    MS.writeRecall(metadata, {
        status: 'searching',
        requestId: 'r-2',
        epoch: 1,
        matches: [],
        consumed: false,
    });
    assert.equal(feature.getRecallReserve(), 0);
    assert.equal(feature.getRecallReserveSnapshot(), 10);

    MS.writeRecall(metadata, { ...ready, consumed: false });
    assert.equal(feature.getRecallReserve(), 10);
    assert.equal(feature.getRecallReserveSnapshot(), 10);
    feature.providers.onGenerationFinished('ended', { dryRun: false });
    assert.equal(feature.getRecallReserveSnapshot(), 0);
    assert.equal(feature.getRecallReserve(), 10, 'ready unconsumed planned reserve stays live after finish');

    MS.writeRecall(metadata, { ...ready, consumed: true });
    feature.providers.onGenerationFinished('ended', { dryRun: false });
    assert.equal(feature.getRecallReserve(), 0, 'consumed recall resets the live reserve at finish');
    assert.equal(feature.getRecallReserveSnapshot(), 0);
});

test('recall reserve is bound to the recall requestId and a new ready recall does not reuse it', async () => {
    const hiddenText = '旧事件正文';
    const st = createStMock({ chatId: 'chat-reserve-identity' });
    st.chat.push(st.makeAssistantMessage(hiddenText, { is_system: true }));
    const entry = await makeEntry(st, 0, hiddenText);
    const match = {
        id: '1-1',
        sources: entry.sources.map((source) => ({
            messageid: source.messageid,
            hash: source.hash,
        })),
    };
    const recallA = {
        status: 'ready',
        requestId: 'r-A',
        epoch: 1,
        matches: [match],
        consumed: false,
    };
    const metadata = {
        apercus_memory: {
            schema: 1,
            epoch: 1,
            entries: [entry],
            recall: recallA,
            config: config(),
        },
    };
    st.chat.push(userMessage('然后呢？'));
    const feature = Feature.createMemoryFeature({
        st: adapterFor(st),
        getMetadata: () => metadata,
        getExtensionSettings: () => ({}),
        metadataWriter: makeWriter(st, () => metadata).metadataWriter,
        hooks: makeHooks(),
        currentModel: () => 'model-a',
        getFixedTokens: () => ({ ok: true, tokens: 1000, accuracy: 'exact' }),
        getDraft: () => '',
    });
    const builtA = await feature.providers.buildRecallBlock({
        chat: st.chat,
        chatId: 'chat-reserve-identity',
        recall: recallA,
        epoch: 1,
    });
    assert.equal(builtA.reserveTokens, 10);
    assert.equal(feature.getRecallReserve(), 10);

    // A new ready recall with a different requestId appears before its block
    // is built: the old reserve must not apply to it.
    const recallB = { ...recallA, requestId: 'r-B' };
    MS.writeRecall(metadata, recallB);
    assert.equal(feature.getRecallReserve(), 0, 'old reserve is not reused for ready recall B');

    const builtB = await feature.providers.buildRecallBlock({
        chat: st.chat,
        chatId: 'chat-reserve-identity',
        recall: recallB,
        epoch: 1,
    });
    assert.equal(builtB.reserveTokens, 10);
    assert.equal(feature.getRecallReserve(), 10, 'reserve matches the recall identity it was built for');

    MS.writeRecall(metadata, { ...recallA, requestId: 'r-C' });
    assert.equal(feature.getRecallReserve(), 0, 'ready recall C again invalidates the previous reserve');
    MS.writeRecall(metadata, { ...recallB, epoch: 2 });
    assert.equal(feature.getRecallReserve(), 0, 'same requestId with another epoch is a different recall identity');
});

test('backfill runs without fixed, draft or recall inputs and still requires gateway request count', async () => {
    const st = createStMock({ chatId: 'chat-3' });
    st.chat.push(st.makeAssistantMessage('回答一'), st.makeAssistantMessage('回答二'));
    const metadata = {
        apercus_memory: { schema: 1, epoch: 1, entries: [], config: config() },
    };
    const hooks = makeHooks();
    hooks.requestChat = async (request, meta) => {
        hooks.calls.chat.push({ request, meta });
        const payload = JSON.parse(request.messages[1].content);
        return {
            ok: true,
            text: JSON.stringify([{
                messageids: payload.messages.map((message) => message.messageid),
                s: '摘要',
                entities: [],
            }]),
        };
    };
    const feature = Feature.createMemoryFeature({
        st: adapterFor(st),
        getMetadata: () => metadata,
        getExtensionSettings: () => ({}),
        metadataWriter: makeWriter(st, () => metadata).metadataWriter,
        hooks,
        currentModel: () => 'model-a',
    });
    const result = await feature.runBackfill();
    assert.equal(result.ok, true);
    assert.equal(result.mode, 'backfill');
    assert.equal(result.batchesRun, 1, JSON.stringify(result));
    assert.equal(result.entriesAdded, 1);
    assert.equal(hooks.calls.chat.length, 1);
    assert.equal(metadata.apercus_memory.entries.length, 1);
});

test('feature surfaces unresolved false Entry pause reason to the UI callback', async () => {
    const st = createStMock({ chatId: 'chat-false-entry' });
    st.chat.push(st.makeAssistantMessage('回答一'), st.makeAssistantMessage('回答二'));
    const metadata = {
        apercus_memory: { schema: 1, epoch: 1, entries: [], config: config() },
    };
    const hooks = makeHooks();
    hooks.requestChat = async (request, meta) => {
        hooks.calls.chat.push({ request, meta });
        const payload = JSON.parse(request.messages[1].content);
        return {
            ok: true,
            text: JSON.stringify([{
                messageids: payload.messages.map((message) => message.messageid),
                s: '摘要',
                entities: [],
            }]),
        };
    };
    const notices = [];
    const writerBox = makeWriter(st, () => metadata, {
        failAt: (count) => count === 2,
    });
    const feature = Feature.createMemoryFeature({
        st: adapterFor(st),
        getMetadata: () => metadata,
        getExtensionSettings: () => ({}),
        metadataWriter: writerBox.metadataWriter,
        hooks,
        currentModel: () => 'model-a',
        onCompressionResult: (result, mode) => notices.push({ result, mode }),
    });
    const result = await feature.runBackfill();
    assert.equal(result.ok, false);
    assert.equal(result.kind, 'metadata_write_failed');
    assert.equal(result.reason, 'entry_true_persist_failed');
    assert.equal(result.pauseReason, 'unresolved_false_entry_visibility_repair');
    assert.equal(result.unresolvedEntries, 1);
    assert.equal(notices.length, 1);
    assert.equal(notices[0].result, result);
    assert.equal(notices[0].mode, 'backfill');
    assert.equal(writerBox.calls.length, 2);
    assert.equal(metadata.apercus_memory.entries.length, 1);
    assert.equal(metadata.apercus_memory.entries[0].status, 'ok');
    assert.equal(metadata.apercus_memory.entries[0].sources.every((source) => source.hiddenByMemory === false), true);
});

test('message deletion cleanup uses dropped source pairs and rollback range, not global hashes', async () => {
    const st = createStMock({ chatId: 'chat-delete' });
    const duplicate = '重复正文';
    const deletedText = '被删楼层';
    st.chat.push(
        st.makeAssistantMessage(duplicate),
        st.makeAssistantMessage('别的一'),
        st.makeAssistantMessage('别的二'),
        st.makeAssistantMessage('别的三'),
        st.makeAssistantMessage('别的四'),
        st.makeAssistantMessage(deletedText, { is_system: true }),
        st.makeAssistantMessage(duplicate, { is_system: true }),
        st.makeAssistantMessage('别的五'),
    );
    const entryD = await makeEntry(st, 5, deletedText, '1-1');
    const entryE = await makeEntry(st, 6, duplicate, '2-1');
    const duplicateHash = entryE.sources[0].hash;
    const otherIdentity = await Identity.buildSourceIdentity({
        messageid: 1,
        text: '别的一',
        isUser: false,
    });
    const otherHash = otherIdentity.source.hash;
    const editedIdentity = await Identity.buildSourceIdentity({
        messageid: 6,
        text: '改写后的不同正文',
        isUser: false,
    });
    const editedHash = editedIdentity.source.hash;
    const metadata = {
        apercus_memory: {
            schema: 1,
            epoch: 1,
            entries: [entryD, entryE],
            excluded: [
                { messageid: 0, hash: duplicateHash, batchId: 1, at: 1 },
                { messageid: 6, hash: duplicateHash, batchId: 2, at: 2 },
            ],
            failures: [
                {
                    id: 'f0',
                    at: 1,
                    kind: 'request_failed',
                    messageids: [0, 1],
                    hashes: [duplicateHash, otherHash],
                },
                {
                    id: 'f1',
                    at: 2,
                    kind: 'request_failed',
                    messageids: [6],
                    hashes: [duplicateHash],
                },
                {
                    id: 'f2',
                    at: 3,
                    kind: 'request_failed',
                    messageids: [6],
                    hashes: [editedHash],
                },
            ],
            config: config(),
        },
    };
    const feature = Feature.createMemoryFeature({
        st: adapterFor(st),
        getMetadata: () => metadata,
        getExtensionSettings: () => ({}),
        metadataWriter: makeWriter(st, () => metadata).metadataWriter,
        hooks: makeHooks(),
        currentModel: () => 'model-a',
    });
    assert.equal(await st.deleteMessage(5), true);
    await feature.providers.onMessagesDeleted();
    const memory = metadata.apercus_memory;
    assert.deepEqual(memory.entries, []);
    assert.deepEqual(memory.excluded.map((item) => item.messageid), [0]);
    assert.deepEqual(memory.failures.map((failure) => failure.id), ['f0']);
});

test('chat switch during backfill aborts without writes or persist', async () => {
    const metadata = {
        apercus_memory: { schema: 1, epoch: 1, entries: [], config: config() },
    };
    const st = createStMock({ chatId: 'chat-switch', chatMetadata: metadata });
    st.chat.push(st.makeAssistantMessage('回答一'), st.makeAssistantMessage('回答二'));
    const hooks = makeHooks();
    const gate = deferred();
    let chatCalls = 0;
    hooks.requestChat = async (request, meta) => {
        chatCalls += 1;
        hooks.calls.chat.push({ request, meta });
        await gate.promise;
        const payload = JSON.parse(request.messages[1].content);
        return {
            ok: true,
            text: JSON.stringify([{
                messageids: payload.messages.map((message) => message.messageid),
                s: '摘要',
                entities: [],
            }]),
        };
    };
    const writerBox = makeWriter(st, () => st.chatMetadata);
    const feature = Feature.createMemoryFeature({
        st: adapterFor(st),
        getMetadata: () => st.chatMetadata,
        getExtensionSettings: () => ({}),
        metadataWriter: writerBox.metadataWriter,
        hooks,
        currentModel: () => 'model-a',
    });
    const running = feature.runBackfill();
    await waitFor(() => chatCalls === 1);
    await st.switchChat({ chatId: 'chat-other', chat: [], chatMetadata: {} });
    gate.resolve();
    const result = await running;
    assert.equal(result.ok, false);
    assert.equal(result.kind, 'context_changed');
    assert.equal(writerBox.calls.length, 0);
    assert.equal(metadata.apercus_memory.entries.length, 0);
});

test('deletion lifecycle change during backfill aborts without writes or failures', async () => {
    const st = createStMock({ chatId: 'chat-delete-race' });
    st.chat.push(st.makeAssistantMessage('回答一'), st.makeAssistantMessage('回答二'));
    const metadata = {
        apercus_memory: { schema: 1, epoch: 1, entries: [], config: config() },
    };
    const hooks = makeHooks();
    const gate = deferred();
    let chatCalls = 0;
    hooks.requestChat = async (request, meta) => {
        chatCalls += 1;
        hooks.calls.chat.push({ request, meta });
        await gate.promise;
        const payload = JSON.parse(request.messages[1].content);
        return {
            ok: true,
            text: JSON.stringify([{
                messageids: payload.messages.map((message) => message.messageid),
                s: '摘要',
                entities: [],
            }]),
        };
    };
    const writerBox = makeWriter(st, () => metadata);
    const feature = Feature.createMemoryFeature({
        st: adapterFor(st),
        getMetadata: () => metadata,
        getExtensionSettings: () => ({}),
        metadataWriter: writerBox.metadataWriter,
        hooks,
        currentModel: () => 'model-a',
    });
    await feature.start();
    const running = feature.runBackfill();
    await waitFor(() => chatCalls === 1);
    assert.equal(await st.deleteMessage(1), true);
    gate.resolve();
    const result = await running;
    assert.equal(result.ok, false);
    assert.equal(result.kind, 'context_changed');
    assert.equal(writerBox.calls.length, 0);
    assert.equal(metadata.apercus_memory.entries.length, 0);
    assert.equal(metadata.apercus_memory.failures, undefined);
});

test('backfill and auto compression cannot overlap or overwrite each other', async () => {
    const st = createStMock({ chatId: 'chat-lock' });
    st.chat.push(st.makeAssistantMessage('回答一'), st.makeAssistantMessage('回答二'));
    const metadata = {
        apercus_memory: { schema: 1, epoch: 1, entries: [], config: config() },
    };
    const hooks = makeHooks();
    hooks.estimator.estimateNextRequestTokens = async () => ({
        status: 'ok',
        source: 'actual',
        total: 61000,
        accuracy: 'approx',
        scope: 'next_request_estimate',
        componentAccuracy: { fixedTokens: 'exact', historyTokens: 'exact' },
        componentSources: { fixedTokens: 'actual', historyTokens: 'local' },
        breakdown: {
            fixedTokens: 60000,
            historyTokens: 20,
            recallReserve: 0,
            draftTokens: 0,
        },
    });
    const gate = deferred();
    let chatCalls = 0;
    hooks.requestChat = async (request, meta) => {
        chatCalls += 1;
        hooks.calls.chat.push({ request, meta });
        await gate.promise;
        const payload = JSON.parse(request.messages[1].content);
        return {
            ok: true,
            text: JSON.stringify([{
                messageids: payload.messages.map((message) => message.messageid),
                s: '摘要',
                entities: [],
            }]),
        };
    };
    const writerBox = makeWriter(st, () => metadata);
    const feature = Feature.createMemoryFeature({
        st: adapterFor(st),
        getMetadata: () => metadata,
        getExtensionSettings: () => ({}),
        metadataWriter: writerBox.metadataWriter,
        hooks,
        currentModel: () => 'model-a',
        getFixedTokens: () => ({
            ok: true,
            tokens: 60000,
            accuracy: 'exact',
            meta: {
                source: 'actual',
                tokenizer: { id: 'o200k_base', family: 'tiktoken', encoding: 'o200k_base', version: '1' },
                chatId: 'chat-lock',
                modelId: 'model-a',
                requestSeq: 1,
                structureKey: 'struct-lock',
            },
        }),
        getRecallReserve: () => 0,
        getDraft: () => '',
    });

    // Backfill in flight blocks a second backfill and an auto run.
    const first = feature.runBackfill();
    await waitFor(() => chatCalls === 1);
    const second = await feature.runBackfill();
    assert.equal(second.ok, false);
    assert.equal(second.kind, 'busy');
    const autoWhileBackfill = await feature.providers.onStoryMessageFinal({ chat: st.chat });
    assert.equal(autoWhileBackfill, undefined);
    assert.equal(chatCalls, 1);
    gate.resolve();
    const completed = await first;
    assert.equal(completed.ok, true);
    assert.equal(completed.batchesRun, 1);
    assert.equal(writerBox.calls.length, 3);

    // Auto in flight blocks backfill.
    metadata.apercus_memory.entries = [];
    metadata.apercus_memory.failures = [];
    metadata.apercus_memory.excluded = [];
    metadata.apercus_memory.config = config();
    for (const message of st.chat) message.is_system = false;
    hooks.calls.chat.length = 0;
    chatCalls = 0;
    const gate2 = deferred();
    hooks.requestChat = async (request, meta) => {
        chatCalls += 1;
        hooks.calls.chat.push({ request, meta });
        await gate2.promise;
        const payload = JSON.parse(request.messages[1].content);
        return {
            ok: true,
            text: JSON.stringify([{
                messageids: payload.messages.map((message) => message.messageid),
                s: '摘要',
                entities: [],
            }]),
        };
    };
    const autoRunning = feature.providers.onStoryMessageFinal({ chat: st.chat });
    await waitFor(() => chatCalls === 1);
    const backfillBlocked = await feature.runBackfill();
    assert.equal(backfillBlocked.ok, false);
    assert.equal(backfillBlocked.kind, 'busy');
    gate2.resolve();
    const autoResult = await autoRunning;
    assert.ok(autoResult && autoResult.ok === true && autoResult.batchesRun === 1, JSON.stringify(autoResult));
});

test('auto compression passes fixedTokensMeta, raw draft and recall reserve into the estimator', async () => {
    const st = createStMock({ chatId: 'chat-4' });
    st.chat.push(userMessage('问题'), st.makeAssistantMessage('回答'));
    const metadata = {
        apercus_memory: { schema: 1, epoch: 1, entries: [], config: config() },
    };
    const estimates = [];
    const chatCalls = [];
    const fixedMeta = {
        source: 'actual',
        tokenizer: { id: 'o200k_base', family: 'tiktoken', encoding: 'o200k_base', version: '1' },
        chatId: 'chat-4',
        modelId: 'model-a',
        requestSeq: 7,
        structureKey: 'struct-1',
    };
    const hooks = {
        estimator: {
            countMessageTokens: async (messages) => ({
                status: 'ok',
                model: 'model-a',
                source: 'local',
                scope: 'message_text',
                accuracy: 'exact',
                counts: new Map(messages.map((message) => [
                    message.messageid,
                    message.text === 'hello draft' ? 7 : 10,
                ])),
                total: messages.reduce((sum, message) => sum + (message.text === 'hello draft' ? 7 : 10), 0),
            }),
            estimateNextRequestTokens: async (input) => {
                estimates.push(input);
                return { status: 'unavailable', reason: 'scope_unavailable' };
            },
        },
        countRequestTokens: async () => ({ status: 'unavailable', reason: 'count_failed' }),
        requestChat: async (request) => {
            chatCalls.push(request);
            return { ok: false, kind: 'request_failed' };
        },
        requestAnalysis: async () => ({ ok: false, kind: 'request_failed' }),
    };
    const feature = Feature.createMemoryFeature({
        st: adapterFor(st),
        getMetadata: () => metadata,
        getExtensionSettings: () => ({}),
        metadataWriter: makeWriter(st, () => metadata).metadataWriter,
        hooks,
        currentModel: () => 'model-a',
        getFixedTokens: () => ({ ok: true, tokens: 500, accuracy: 'exact', meta: fixedMeta }),
        getRecallReserve: () => 30,
        getDraft: () => 'hello draft',
    });
    await feature.providers.onStoryMessageFinal({ chat: st.chat });
    assert.equal(estimates.length, 1);
    assert.equal(estimates[0].fixedTokens, 500);
    assert.equal(estimates[0].fixedTokensMeta, fixedMeta);
    assert.equal(estimates[0].recallReserve, 30);
    assert.equal(estimates[0].draft, 'hello draft');
    assert.equal(estimates[0].draftTokens, 7);
    assert.equal(estimates[0].fixedTokensAccuracy, 'exact');
    assert.equal(chatCalls.length, 0);
});

async function makeStaleScanWorld(chatId) {
    const st = createStMock({ chatId });
    st.chat.push(
        st.makeAssistantMessage('一'),
        st.makeAssistantMessage('二', { is_system: true }),
    );
    const entry = await makeEntryFromMessages(st, [[0, '一'], [1, '二']]);
    st.chatMetadata.apercus_memory = {
        schema: 1,
        epoch: 1,
        entries: [entry],
        config: config(),
    };
    return { st, entry };
}

test('scanVisibility metadata write failure leaves floors, chat file and metadata untouched', async () => {
    const { st } = await makeStaleScanWorld('chat-scan-fail');
    const events = [];
    let hideCalls = 0;
    const writer = MetadataWriter.createMetadataWriter({
        owner: {},
        getContext: () => ({
            chatMetadata: st.chatMetadata,
            chat: st.chat,
            chatId: st.chatId,
            groupId: null,
            characterId: 0,
            characters: [{ avatar: 'char-a.png' }],
        }),
        request: async () => {
            events.push('metadata');
            return { ok: false, status: 500, json: { error: { code: 'metadata_write_failed' } } };
        },
    });
    const feature = Feature.createMemoryFeature({
        st: adapterFor(st),
        getMetadata: () => st.chatMetadata,
        getExtensionSettings: () => ({}),
        metadataWriter: writer,
        hooks: makeHooks(),
        currentModel: () => 'model-a',
        hideRange: async () => {
            hideCalls += 1;
            events.push('hide');
        },
        saveChat: async () => {
            events.push('save');
            await st.saveChat();
        },
    });
    const result = await feature.scanVisibility();
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'metadata_write_failed');
    assert.deepEqual(events, ['metadata']);
    assert.equal(hideCalls, 0);
    assert.equal(st.saveCount, 0);
    assert.equal(st.chatMetadata.apercus_memory.entries[0].status, 'ok');
    assert.equal(st.chat[1].is_system, true);
});

test('scanVisibility commits metadata before hideRange and saves the chat only after success', async () => {
    const { st } = await makeStaleScanWorld('chat-scan-ok');
    const events = [];
    let hideCalls = 0;
    const writer = MetadataWriter.createMetadataWriter({
        owner: {},
        getContext: () => ({
            chatMetadata: st.chatMetadata,
            chat: st.chat,
            chatId: st.chatId,
            groupId: null,
            characterId: 0,
            characters: [{ avatar: 'char-a.png' }],
        }),
        request: async () => {
            events.push('metadata');
            return { ok: true, status: 200, json: { ok: true, integrity: 'uuid-scan' } };
        },
    });
    const feature = Feature.createMemoryFeature({
        st: adapterFor(st),
        getMetadata: () => st.chatMetadata,
        getExtensionSettings: () => ({}),
        metadataWriter: writer,
        hooks: makeHooks(),
        currentModel: () => 'model-a',
        hideRange: async (start, end, unhide) => {
            hideCalls += 1;
            events.push(`hide:${start}:${end}:${unhide}`);
            for (let messageid = start; messageid <= end; messageid += 1) {
                if (st.chat[messageid]) st.chat[messageid].is_system = !unhide;
            }
        },
        saveChat: async () => {
            events.push('save');
            await st.saveChat();
        },
    });
    const result = await feature.scanVisibility();
    assert.equal(result.ok, true);
    assert.equal(result.changed, true);
    assert.deepEqual(result.staleEntryIds, ['1-1']);
    assert.deepEqual(result.unhiddenIds, [1]);
    assert.deepEqual(events, ['metadata', 'hide:1:1:true', 'save']);
    assert.equal(hideCalls, 1);
    assert.equal(st.saveCount, 1);
    assert.equal(st.chatMetadata.apercus_memory.entries[0].status, 'stale');
    assert.equal(st.chatMetadata.apercus_memory.excluded.length, 2);
    assert.equal(st.chat[1].is_system, false);
});

test('scanBeforeCompression failure aborts auto and backfill without model, hide or saveChat', async () => {
    const { st } = await makeStaleScanWorld('chat-scan-prep');
    let hideCalls = 0;
    const hooks = makeHooks();
    const writerBox = makeWriter(st, () => st.chatMetadata, {
        failAt: () => true,
    });
    const feature = Feature.createMemoryFeature({
        st: adapterFor(st),
        getMetadata: () => st.chatMetadata,
        getExtensionSettings: () => ({}),
        metadataWriter: writerBox.metadataWriter,
        hooks,
        currentModel: () => 'model-a',
        hideRange: async () => { hideCalls += 1; },
        saveChat: async () => { await st.saveChat(); },
        getFixedTokens: () => ({ ok: true, tokens: 500, accuracy: 'exact', meta: null }),
        getRecallReserve: () => 0,
        getDraft: () => '',
    });
    const auto = await feature.providers.onStoryMessageFinal({ chat: st.chat });
    assert.equal(auto.ok, false);
    assert.equal(auto.kind, 'metadata_write_failed');
    assert.equal(hooks.calls.chat.length, 0);
    assert.equal(hideCalls, 0);
    assert.equal(st.saveCount, 0);
    assert.equal(st.chatMetadata.apercus_memory.entries[0].status, 'ok');
    assert.equal(st.chat[1].is_system, true);

    const backfill = await feature.runBackfill();
    assert.equal(backfill.ok, false);
    assert.equal(backfill.kind, 'metadata_write_failed');
    assert.equal(hooks.calls.chat.length, 0);
    assert.equal(hideCalls, 0);
    assert.equal(st.saveCount, 0);
});

test('onMessagesDeleted captures context at entry and aborts after a chat switch before reconciliation', async () => {
    const st = createStMock({ chatId: 'chat-delete-entry' });
    st.chat.push(
        st.makeAssistantMessage('甲'),
        st.makeAssistantMessage('乙'),
        st.makeAssistantMessage('被删', { is_system: true }),
    );
    const entry = await makeEntry(st, 2, '被删', '1-1');
    const metadata = st.chatMetadata;
    metadata.apercus_memory = {
        schema: 1,
        epoch: 1,
        entries: [entry],
        config: config(),
    };
    let hideCalls = 0;
    const writerBox = makeWriter(st, () => st.chatMetadata);
    const feature = Feature.createMemoryFeature({
        st: adapterFor(st),
        getMetadata: () => st.chatMetadata,
        getExtensionSettings: () => ({}),
        metadataWriter: writerBox.metadataWriter,
        hooks: makeHooks(),
        currentModel: () => 'model-a',
        hideRange: async () => { hideCalls += 1; },
    });
    await st.deleteMessage(2);
    const pending = feature.providers.onMessagesDeleted();
    await st.switchChat({ chatId: 'chat-other', chat: [], chatMetadata: {} });
    const result = await pending;
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'context_changed');
    assert.equal(hideCalls, 0);
    assert.equal(writerBox.calls.length, 0);
    assert.equal(metadata.apercus_memory.entries.length, 1);
});

test('deletion rollback re-checks context before every hideRange and aborts after a switch', async () => {
    const st = createStMock({ chatId: 'chat-delete-hide' });
    st.chat.push(
        st.makeAssistantMessage('甲', { is_system: true }),
        st.makeAssistantMessage('乙'),
        st.makeAssistantMessage('丙', { is_system: true }),
        st.makeAssistantMessage('丁'),
        st.makeAssistantMessage('被删', { is_system: true }),
    );
    const entry = await makeEntryFromMessages(st, [[0, '甲'], [2, '丙'], [4, '被删']]);
    const metadata = st.chatMetadata;
    metadata.apercus_memory = {
        schema: 1,
        epoch: 1,
        entries: [entry],
        config: config(),
    };
    const hideCalls = [];
    const writerBox = makeWriter(st, () => st.chatMetadata);
    const feature = Feature.createMemoryFeature({
        st: adapterFor(st),
        getMetadata: () => st.chatMetadata,
        getExtensionSettings: () => ({}),
        metadataWriter: writerBox.metadataWriter,
        hooks: makeHooks(),
        currentModel: () => 'model-a',
        hideRange: async (start, end, unhide) => {
            hideCalls.push({ start, end, unhide });
            await st.switchChat({ chatId: 'chat-other', chat: [], chatMetadata: {} });
        },
    });
    await st.deleteMessage(4);
    const result = await feature.providers.onMessagesDeleted();
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'context_changed');
    assert.deepEqual(hideCalls, [{ start: 0, end: 0, unhide: true }]);
    assert.equal(writerBox.calls.length, 0);
    assert.equal(metadata.apercus_memory.entries.length, 1);
});

test('onMessagesDeleted write apply re-checks context and never sends after a switch', async () => {
    const st = createStMock({ chatId: 'chat-delete-apply' });
    st.chat.push(
        st.makeAssistantMessage('甲'),
        st.makeAssistantMessage('乙'),
        st.makeAssistantMessage('被删'),
    );
    const entry = await makeEntryFromMessages(st, [[2, '被删', false]]);
    const metadata = st.chatMetadata;
    metadata.apercus_memory = {
        schema: 1,
        epoch: 1,
        entries: [entry],
        config: config(),
    };
    let applyCalls = 0;
    const writerBox = makeWriter(st, () => st.chatMetadata);
    const wrappedWriter = {
        async update(operation) {
            applyCalls += 1;
            const pending = writerBox.metadataWriter.update(operation);
            await st.switchChat({ chatId: 'chat-other', chat: [], chatMetadata: {} });
            return pending;
        },
    };
    const feature = Feature.createMemoryFeature({
        st: adapterFor(st),
        getMetadata: () => st.chatMetadata,
        getExtensionSettings: () => ({}),
        metadataWriter: wrappedWriter,
        hooks: makeHooks(),
        currentModel: () => 'model-a',
    });
    await st.deleteMessage(2);
    const result = await feature.providers.onMessagesDeleted();
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'context_changed');
    assert.equal(applyCalls, 1);
    assert.equal(writerBox.calls.length, 0);
    assert.equal(metadata.apercus_memory.entries.length, 1);
});

test('same-chat onMessagesDeleted handling is serialized and only the latest lifecycle reconciles', async () => {
    const st = createStMock({ chatId: 'chat-delete-serial' });
    st.chat.push(
        st.makeAssistantMessage('甲', { is_system: true }),
        st.makeAssistantMessage('乙'),
        st.makeAssistantMessage('丙', { is_system: true }),
        st.makeAssistantMessage('丁'),
        st.makeAssistantMessage('被删', { is_system: true }),
    );
    const entry = await makeEntryFromMessages(st, [[0, '甲'], [2, '丙'], [4, '被删']]);
    const metadata = st.chatMetadata;
    metadata.apercus_memory = {
        schema: 1,
        epoch: 1,
        entries: [entry],
        config: config(),
    };
    const gate = deferred();
    const hideCalls = [];
    const writerBox = makeWriter(st, () => st.chatMetadata);
    const feature = Feature.createMemoryFeature({
        st: adapterFor(st),
        getMetadata: () => st.chatMetadata,
        getExtensionSettings: () => ({}),
        metadataWriter: writerBox.metadataWriter,
        hooks: makeHooks(),
        currentModel: () => 'model-a',
        hideRange: async (start, end, unhide) => {
            hideCalls.push({ start, end, unhide });
            if (hideCalls.length === 1) await gate.promise;
        },
    });
    await st.deleteMessage(4);
    const first = feature.providers.onMessagesDeleted();
    await waitFor(() => hideCalls.length === 1);
    const second = feature.providers.onMessagesDeleted();
    await settle();
    assert.equal(hideCalls.length, 1, 'second deletion waits for the first handler');
    assert.equal(writerBox.calls.length, 0);
    gate.resolve();
    const [firstResult, secondResult] = await Promise.all([first, second]);
    assert.equal(firstResult.ok, false);
    assert.equal(firstResult.reason, 'context_changed');
    assert.equal(secondResult.ok, true);
    assert.equal(secondResult.applied, true);
    assert.equal(hideCalls.length, 3);
    assert.equal(writerBox.calls.length, 1);
    assert.deepEqual(metadata.apercus_memory.entries, []);
    assert.ok(metadata.apercus_memory.epoch >= 2);
});

test('buildRecallBlock captures chat context and aborts before hideRange when the chat switches', async () => {
    const { st } = await makeStaleScanWorld('chat-recall-scan');
    const metadata = st.chatMetadata;
    const chat = st.chat;
    const box = makeWriter(st, () => st.chatMetadata);
    let hideCalls = 0;
    const wrappedWriter = {
        async update(operation) {
            const result = await box.metadataWriter.update(operation);
            if (result.ok === true && result.applied === true) {
                await st.switchChat({ chatId: 'chat-other', chat: [], chatMetadata: {} });
            }
            return result;
        },
    };
    const feature = Feature.createMemoryFeature({
        st: adapterFor(st),
        getMetadata: () => st.chatMetadata,
        getExtensionSettings: () => ({}),
        metadataWriter: wrappedWriter,
        hooks: makeHooks(),
        currentModel: () => 'model-a',
        hideRange: async () => { hideCalls += 1; },
        saveChat: async () => { await st.saveChat(); },
    });
    const recall = {
        status: 'ready',
        requestId: 'r-1',
        epoch: 1,
        matches: [{ id: '1-1' }],
        consumed: false,
    };
    const built = await feature.providers.buildRecallBlock({
        chat,
        chatId: 'chat-recall-scan',
        recall,
        epoch: 1,
    });
    assert.deepEqual(built, { block: null, reserveTokens: 0, stale: true, reason: 'context_changed' });
    assert.equal(hideCalls, 0);
    assert.equal(st.saveCount, 0);
    assert.equal(metadata.apercus_memory.entries[0].status, 'stale');
});

test('scanVisibility aborts between stale-entry ranges after the chat switches during the first hideRange', async () => {
    const st = createStMock({ chatId: 'chat-scan-ranges' });
    st.chat.push(
        st.makeAssistantMessage('一'),
        st.makeAssistantMessage('二', { is_system: true }),
        st.makeAssistantMessage('三'),
        st.makeAssistantMessage('四', { is_system: true }),
    );
    const entryA = await makeEntryFromMessages(st, [[0, '一'], [1, '二']], '1-1');
    const entryB = await makeEntryFromMessages(st, [[2, '三'], [3, '四']], '2-1');
    st.chatMetadata.apercus_memory = {
        schema: 1,
        epoch: 1,
        entries: [entryA, entryB],
        config: config(),
    };
    const hideCalls = [];
    const writerBox = makeWriter(st, () => st.chatMetadata);
    const feature = Feature.createMemoryFeature({
        st: adapterFor(st),
        getMetadata: () => st.chatMetadata,
        getExtensionSettings: () => ({}),
        metadataWriter: writerBox.metadataWriter,
        hooks: makeHooks(),
        currentModel: () => 'model-a',
        hideRange: async (start, end, unhide) => {
            hideCalls.push({ start, end, unhide });
            await st.switchChat({ chatId: 'chat-other', chat: [], chatMetadata: {} });
        },
        saveChat: async () => { await st.saveChat(); },
    });
    const result = await feature.scanVisibility();
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'context_changed');
    assert.deepEqual(hideCalls, [{ start: 1, end: 1, unhide: true }]);
    assert.equal(writerBox.calls.length, 1);
    assert.equal(st.saveCount, 0);
});

test('scanAndCommit apply callback re-checks context before writing the metadata patch', async () => {
    const { st } = await makeStaleScanWorld('chat-scan-apply-race');
    const metadata = st.chatMetadata;
    let switched = false;
    Object.defineProperty(st.chat[1], 'mes', {
        configurable: true,
        get() {
            if (!switched) {
                switched = true;
                void st.switchChat({ chatId: 'chat-other', chat: [], chatMetadata: {} });
            }
            return '二';
        },
    });
    let hideCalls = 0;
    const writerBox = makeWriter(st, () => st.chatMetadata);
    const feature = Feature.createMemoryFeature({
        st: adapterFor(st),
        getMetadata: () => st.chatMetadata,
        getExtensionSettings: () => ({}),
        metadataWriter: writerBox.metadataWriter,
        hooks: makeHooks(),
        currentModel: () => 'model-a',
        hideRange: async () => { hideCalls += 1; },
        saveChat: async () => { await st.saveChat(); },
    });
    const result = await feature.scanVisibility();
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'context_changed');
    assert.equal(writerBox.calls.length, 0);
    assert.equal(hideCalls, 0);
    assert.equal(st.saveCount, 0);
    assert.equal(metadata.apercus_memory.entries[0].status, 'ok');
});

test('a concurrent metadata commit during deletion makes the rollback write conflict locally without overwriting the newer Entry', async () => {
    const st = createStMock({ chatId: 'chat-delete-race' });
    st.chat.push(
        st.makeAssistantMessage('甲'),
        st.makeAssistantMessage('被删'),
    );
    const oldEntry = await makeEntryFromMessages(st, [[1, '被删', false]], '1-1');
    const metadata = st.chatMetadata;
    metadata.apercus_memory = {
        schema: 1,
        epoch: 1,
        entries: [oldEntry],
        config: config(),
    };
    const gate = deferred();
    const entered = deferred();
    const writerBox = makeWriter(st, () => st.chatMetadata);
    let deletionWriteStarted = false;
    const wrappedWriter = {
        async update(operation) {
            if (!deletionWriteStarted) {
                deletionWriteStarted = true;
                entered.resolve();
                await gate.promise;
            }
            return writerBox.metadataWriter.update(operation);
        },
    };
    const feature = Feature.createMemoryFeature({
        st: adapterFor(st),
        getMetadata: () => st.chatMetadata,
        getExtensionSettings: () => ({}),
        metadataWriter: wrappedWriter,
        hooks: makeHooks(),
        currentModel: () => 'model-a',
    });
    await st.deleteMessage(1);
    const deletion = feature.providers.onMessagesDeleted();
    await entered.promise;
    // A concurrent scan/compression commit writes a newer Entry while the
    // deletion handler already holds its expectedBase.
    const newerEntry = await makeEntryFromMessages(st, [[0, '甲', false]], '2-1');
    const external = await writerBox.metadataWriter.update({
        namespaces: ['apercus_memory'],
        apply(draft) {
            draft.apercus_memory.entries = [newerEntry];
            draft.apercus_memory.epoch = 1;
            return { ok: true };
        },
    });
    assert.equal(external.ok, true);
    assert.equal(writerBox.calls.length, 1);
    gate.resolve();
    const result = await deletion;
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'metadata_conflict');
    assert.equal(result.localConflict, true);
    assert.equal(writerBox.calls.length, 1, 'the stale deletion write never POSTs');
    assert.deepEqual(metadata.apercus_memory.entries.map((entry) => entry.id), ['2-1']);
    assert.equal(metadata.apercus_memory.epoch, 1);
});

test('buildRecallBlock rechecks the chat after awaiting local token counts and returns stale/context_changed', async () => {
    const st = createStMock({ chatId: 'chat-recall-A' });
    st.chat.push(st.makeAssistantMessage('旧事件正文', { is_system: true }));
    const entry = await makeEntryFromMessages(st, [[0, '旧事件正文']], '1-1');
    const recallA = {
        status: 'ready',
        requestId: 'r-A',
        epoch: 1,
        matches: [{ id: '1-1' }],
        consumed: false,
    };
    const metadata = st.chatMetadata;
    metadata.apercus_memory = {
        schema: 1,
        epoch: 1,
        entries: [entry],
        recall: recallA,
        config: config(),
    };
    st.chat.push(userMessage('问题 A'));
    const hooks = makeHooks();
    const originalCount = hooks.estimator.countMessageTokens;
    const countStarted = deferred();
    const countGate = deferred();
    hooks.estimator.countMessageTokens = async (messages, opts) => {
        if (opts && opts.source === 'local') {
            countStarted.resolve();
            await countGate.promise;
        }
        return originalCount(messages, opts);
    };
    const feature = Feature.createMemoryFeature({
        st: adapterFor(st),
        getMetadata: () => st.chatMetadata,
        getExtensionSettings: () => ({}),
        metadataWriter: makeWriter(st, () => st.chatMetadata).metadataWriter,
        hooks,
        currentModel: () => 'model-a',
        getFixedTokens: () => ({ ok: true, tokens: 1000, accuracy: 'exact' }),
        getDraft: () => '',
    });
    const pending = feature.providers.buildRecallBlock({
        chat: st.chat,
        chatId: 'chat-recall-A',
        recall: recallA,
        epoch: 1,
    });
    await countStarted.promise;
    const recallB = {
        status: 'ready',
        requestId: 'r-B',
        epoch: 1,
        matches: [],
        consumed: false,
    };
    const chatB = [st.makeAssistantMessage('聊天 B')];
    await st.switchChat({
        chatId: 'chat-recall-B',
        chat: chatB,
        chatMetadata: {
            apercus_memory: {
                schema: 1,
                epoch: 1,
                entries: [],
                recall: recallB,
                config: config(),
            },
        },
    });
    countGate.resolve();
    const built = await pending;
    assert.deepEqual(built, { block: null, reserveTokens: 0, stale: true, reason: 'context_changed' });
    assert.equal(feature.getRecallReserve(), 0);
    assert.deepEqual(st.chatMetadata.apercus_memory.recall, recallB);
    assert.equal(st.chatMetadata.apercus_memory.recall.consumed, false);
    assert.equal(metadata.apercus_memory.recall.consumed, false);
});

function makeBudgetHooks(options = {}) {
    const calls = { message: [], history: [] };
    const tokenizer = { id: 't', family: 'f', encoding: 'e', version: 'v' };
    const estimator = {
        countMessageTokens: async (messages, opts) => {
            calls.message.push({ messages, opts });
            if (options.countUnavailable) {
                return { status: 'unavailable', reason: 'tokenizer_unavailable' };
            }
            const draftCall = messages.every((message) => message.is_system !== true);
            const accuracy = draftCall
                ? (options.draftAccuracy || options.messageAccuracy || 'exact')
                : (options.sourceAccuracy || options.messageAccuracy || 'exact');
            const source = draftCall ? (options.draftSource || 'local') : 'local';
            const counts = new Map();
            let total = 0;
            for (const message of messages) {
                let count;
                if (draftCall) {
                    count = typeof options.draftTokens === 'function'
                        ? options.draftTokens(message.text)
                        : (options.draftTokens ?? 50);
                } else if (message.messageid >= 100000000) {
                    count = options.summaryTokens ?? 20;
                } else {
                    count = options.sourceTokens ?? 100;
                }
                counts.set(message.messageid, count);
                total += count;
            }
            return {
                status: 'ok',
                model: opts && opts.model,
                source,
                scope: 'message_text',
                accuracy,
                counts,
                total,
                tokenizer,
            };
        },
        countRequestTokens: async () => ({ status: 'unavailable', reason: 'count_unavailable' }),
        estimateVisibleStoryTokens: async (messages, opts) => {
            calls.history.push({ messages, opts });
            if (options.historyUnavailable) {
                return { status: 'unavailable', reason: 'scope_unavailable' };
            }
            return {
                status: 'ok',
                model: opts && opts.model,
                source: options.historySource || 'local',
                scope: options.historyScope || 'visible_story',
                accuracy: options.historyAccuracy || 'exact',
                total: options.historyTokens ?? 100,
                tokenizer,
            };
        },
        estimateNextRequestTokens: async () => ({ status: 'unavailable', reason: 'scope_unavailable' }),
    };
    return {
        calls,
        estimator,
        countRequestTokens: async () => ({ status: 'unavailable', reason: 'count_unavailable' }),
        requestChat: async () => ({ ok: false, kind: 'request_failed' }),
        requestAnalysis: async () => ({ ok: false, kind: 'request_failed' }),
    };
}

function recallBudgetConfig(overrides = {}) {
    return {
        contextTokenBudget: 2000,
        maxInjectTokens: 1000,
        maxInjectMessages: 16,
        ...overrides,
    };
}

async function makeRecallBudgetWorld(options = {}) {
    const st = createStMock({ chatId: options.chatId || 'chat-budget' });
    const sourceTexts = options.sourceTexts || ['旧事件正文'];
    for (const text of sourceTexts) {
        st.chat.push(st.makeAssistantMessage(text, { is_system: true }));
    }
    const entry = await makeEntryFromMessages(
        st,
        sourceTexts.map((text, messageid) => [messageid, text]),
        '1-1',
    );
    const recall = {
        status: 'ready',
        requestId: 'r-1',
        epoch: 1,
        matches: [{ id: '1-1' }],
        consumed: false,
    };
    const metadata = {
        apercus_memory: {
            schema: 1,
            epoch: 1,
            entries: [entry],
            recall,
            config: { ...config(), ...(options.config || {}) },
        },
    };
    st.chat.push(userMessage(options.userText || '然后呢？'));
    const hooks = options.hooks || makeBudgetHooks(options);
    const hasOwn = (key) => Object.prototype.hasOwnProperty.call(options, key);
    const getFixedTokens = hasOwn('getFixedTokens')
        ? options.getFixedTokens
        : () => ({
            ok: true,
            tokens: options.fixedTokens ?? 400,
            accuracy: options.fixedAccuracy || 'exact',
        });
    const getDraft = hasOwn('getDraft')
        ? options.getDraft
        : () => options.draftText || '';
    const writer = makeWriter(st, () => metadata);
    const feature = Feature.createMemoryFeature({
        st: adapterFor(st),
        getMetadata: () => metadata,
        getExtensionSettings: () => ({}),
        metadataWriter: writer.metadataWriter,
        hooks,
        currentModel: () => options.model || 'model-a',
        getFixedTokens,
        getDraft,
    });
    return { st, entry, metadata, recall, hooks, writer, feature };
}

test('buildRecallBlock enforces effective recall token ceiling at budget boundaries', async () => {
    const base = {
        config: recallBudgetConfig(),
        fixedTokens: 400,
        historyTokens: 100,
        draftTokens: 512,
        sourceTokens: 420,
        summaryTokens: 50,
    };
    const call = (world) => world.feature.providers.buildRecallBlock({
        chat: world.st.chat,
        recall: world.recall,
        epoch: 1,
    });

    // Remaining = 2000 - 400 - 100 - 512 - 512 = 476: source fits, not capped.
    const spacious = await makeRecallBudgetWorld(base);
    const spaciousBuilt = await call(spacious);
    assert.match(spaciousBuilt.block, /旧事件正文/);
    assert.equal(spaciousBuilt.block.includes('旧事件摘要'), false);
    assert.equal(spaciousBuilt.reserveTokens, 420);

    // Zero headroom: 1524 - 400 - 100 - 512 - 512 = 0, no injection attempt.
    const zero = await makeRecallBudgetWorld({
        ...base,
        config: recallBudgetConfig({ contextTokenBudget: 1524 }),
    });
    assert.deepEqual(await call(zero), { block: null, reserveTokens: 0 });
    assert.equal(zero.hooks.calls.message.length, 0);

    // Insufficient for both source and summary: 1564 leaves only 40 tokens.
    const insufficient = await makeRecallBudgetWorld({
        ...base,
        config: recallBudgetConfig({ contextTokenBudget: 1564 }),
    });
    assert.deepEqual(await call(insufficient), { block: null, reserveTokens: 0 });

    // Exactly enough for the source: 1724 leaves exactly 200 tokens.
    const exact = await makeRecallBudgetWorld({
        ...base,
        config: recallBudgetConfig({ contextTokenBudget: 1724 }),
        sourceTokens: 200,
    });
    const exactBuilt = await call(exact);
    assert.match(exactBuilt.block, /旧事件正文/);
    assert.equal(exactBuilt.reserveTokens, 200);

    // Headroom above maxInjectTokens (1500 > 1000) is capped at 1000, so a
    // 1100-token source is dropped even though the raw remainder would fit.
    const capped = await makeRecallBudgetWorld({
        ...base,
        config: recallBudgetConfig({ contextTokenBudget: 3024 }),
        sourceTokens: 1100,
        summaryTokens: 50,
    });
    const cappedBuilt = await call(capped);
    assert.match(cappedBuilt.block, /旧事件摘要/);
    assert.equal(cappedBuilt.block.includes('旧事件正文'), false);
    assert.equal(cappedBuilt.reserveTokens, 50);

    // Draft change: 2000 budget leaves 388 tokens when the draft costs 600, so
    // the 420-token source no longer fits and falls back to the summary.
    const draftWorld = await makeRecallBudgetWorld({
        ...base,
        draftText: '草稿内容',
        draftTokens: 600,
    });
    const draftBuilt = await call(draftWorld);
    assert.match(draftBuilt.block, /旧事件摘要/);
    assert.equal(draftBuilt.block.includes('旧事件正文'), false);
    assert.equal(draftBuilt.reserveTokens, 50);
    assert.equal(
        draftWorld.hooks.calls.message.some((entry) => (
            entry.messages.every((message) => message.is_system !== true)
        )),
        true,
    );
});

test('buildRecallBlock combines the effective token ceiling with maxInjectMessages', async () => {
    const world = await makeRecallBudgetWorld({
        sourceTexts: ['源一', '源二'],
        sourceTokens: 100,
        summaryTokens: 50,
        config: recallBudgetConfig({ maxInjectMessages: 1 }),
    });
    const built = await world.feature.providers.buildRecallBlock({
        chat: world.st.chat,
        recall: world.recall,
        epoch: 1,
    });
    assert.match(built.block, /旧事件摘要/);
    assert.equal(built.block.includes('源一'), false);
    assert.equal(built.block.includes('源二'), false);
    assert.equal(built.reserveTokens, 50);
});

test('buildRecallBlock fails closed when budget components are unavailable or not exact local', async () => {
    const base = { config: recallBudgetConfig() };
    const scenarios = [
        ['fixed missing', { ...base, getFixedTokens: undefined }],
        ['fixed unavailable', { ...base, getFixedTokens: () => ({ ok: false, reason: 'fixed_unavailable' }) }],
        ['fixed rough', { ...base, getFixedTokens: () => ({ ok: true, tokens: 400, accuracy: 'rough' }) }],
        ['history unavailable', { ...base, historyUnavailable: true }],
        ['history rough', { ...base, historyAccuracy: 'rough' }],
        ['history not local', { ...base, historySource: 'gateway' }],
        ['history wrong scope', { ...base, historyScope: 'message_text' }],
        ['draft missing', { ...base, draftText: '有草稿', getDraft: undefined }],
        ['draft throws', { ...base, getDraft: () => { throw new Error('draft_unavailable'); } }],
        ['draft count rough', { ...base, draftText: '有草稿', draftTokens: 600, draftAccuracy: 'rough' }],
        ['draft count not local', { ...base, draftText: '有草稿', draftTokens: 600, draftSource: 'gateway' }],
    ];
    for (const [label, options] of scenarios) {
        const world = await makeRecallBudgetWorld(options);
        const built = await world.feature.providers.buildRecallBlock({
            chat: world.st.chat,
            recall: world.recall,
            epoch: 1,
        });
        assert.deepEqual(built, { block: null, reserveTokens: 0 }, label);
        assert.equal(world.feature.getRecallReserve(), 0, label);
    }
});

async function sourceHash(text) {
    const identity = await Identity.buildSourceIdentity({ messageid: 0, text, isUser: false });
    return identity.source.hash;
}

function deletionFeature(st, metadata, writerBox) {
    const writer = writerBox || makeWriter(st, () => metadata);
    const feature = Feature.createMemoryFeature({
        st: adapterFor(st),
        getMetadata: () => metadata,
        getExtensionSettings: () => ({}),
        metadataWriter: writer.metadataWriter,
        hooks: makeHooks(),
        currentModel: () => 'model-a',
    });
    return { feature, writer };
}

test('deletion rebinds surviving entries, excluded, failures and lastCompression on a unique shift', async () => {
    const st = createStMock({ chatId: 'chat-deletion-shift' });
    st.chat.push(
        userMessage('开头'),
        st.makeAssistantMessage('甲', { is_system: true }),
        st.makeAssistantMessage('乙', { is_system: true }),
        userMessage('丙'),
    );
    const entry = await makeEntryFromMessages(st, [[1, '甲'], [2, '乙']], '1-1');
    const h2 = entry.sources[1].hash;
    const h3 = await sourceHash('丙');
    const metadata = {
        apercus_memory: {
            schema: 1,
            epoch: 1,
            entries: [entry],
            excluded: [{ messageid: 3, hash: h3, batchId: 2, at: 1 }],
            failures: [{
                id: 'f1',
                at: 2,
                kind: 'request_failed',
                messageids: [2, 3],
                hashes: [h2, h3],
            }],
            lastCompression: {
                fromMessageid: 1,
                toMessageid: 2,
                batchId: 1,
                endBoundaryHash: h2,
            },
            config: config(),
        },
    };
    const { feature, writer } = deletionFeature(st, metadata);
    assert.equal(await st.deleteMessage(0), true);
    const outcome = await feature.providers.onMessagesDeleted();
    assert.equal(outcome.ok, true);
    assert.equal(outcome.applied, true);
    assert.equal('unavailableRecords' in outcome, false);
    const memory = metadata.apercus_memory;
    assert.equal(memory.epoch, 1);
    assert.deepEqual(memory.entries[0].sources.map((source) => source.messageid), [0, 1]);
    assert.deepEqual(memory.excluded.map((item) => item.messageid), [2]);
    assert.deepEqual(memory.failures[0].messageids, [1, 2]);
    assert.deepEqual(memory.lastCompression, {
        fromMessageid: 0,
        toMessageid: 1,
        batchId: 1,
        endBoundaryHash: h2,
    });
    assert.equal(writer.calls.length, 1);
    assert.equal(typeof writer.calls[0].expectedIntegrity, 'string');
    assert.ok(writer.calls[0].patch.apercus_memory);
});

test('deletion interval ambiguity from duplicate floors preserves records as unavailable', async () => {
    const st = createStMock({ chatId: 'chat-deletion-ambiguous' });
    st.chat.push(
        userMessage('开头'),
        st.makeAssistantMessage('甲', { is_system: true }),
        st.makeAssistantMessage('重复'),
        st.makeAssistantMessage('重复'),
        userMessage('尾部'),
    );
    const entry = await makeEntryFromMessages(st, [[1, '甲']], '1-1');
    const duplicateHash = await sourceHash('重复');
    const tailHash = await sourceHash('尾部');
    const originalExcluded = [
        { messageid: 3, hash: duplicateHash, batchId: 2, at: 1 },
        { messageid: 4, hash: tailHash, batchId: 2, at: 2 },
    ];
    const originalFailure = {
        id: 'f-dup',
        at: 3,
        kind: 'request_failed',
        messageids: [4],
        hashes: [tailHash],
    };
    const originalLast = {
        fromMessageid: 1,
        toMessageid: 1,
        batchId: 1,
        endBoundaryHash: entry.sources[0].hash,
    };
    const metadata = {
        apercus_memory: {
            schema: 1,
            epoch: 1,
            entries: [entry],
            excluded: originalExcluded,
            failures: [originalFailure],
            lastCompression: originalLast,
            config: config(),
        },
    };
    const { feature, writer } = deletionFeature(st, metadata);
    // Deleting either duplicate yields the same remaining identity sequence:
    // two possible deleted intervals, so no record may be guessed.
    st.chat.splice(2, 1);
    const outcome = await feature.providers.onMessagesDeleted();
    assert.equal(outcome.ok, true);
    const memory = metadata.apercus_memory;
    assert.equal(memory.epoch, 1);
    assert.deepEqual(memory.entries, [entry]);
    assert.deepEqual(memory.excluded, originalExcluded);
    assert.deepEqual(memory.failures, [originalFailure]);
    assert.deepEqual(memory.lastCompression, originalLast);
    assert.equal(outcome.unavailableRecords.excluded[0].reason, 'deletion_interval_unavailable');
    assert.equal(outcome.unavailableRecords.failures[0].reason, 'deletion_interval_unavailable');
    assert.equal(outcome.unavailableRecords.lastCompression, true);
    assert.equal(writer.calls.length, 0);
});

test('deletion maps duplicate floors by interval position without hash searching', async () => {
    const st = createStMock({ chatId: 'chat-deletion-duplicates' });
    st.chat.push(
        userMessage('开头'),
        st.makeAssistantMessage('重复'),
        st.makeAssistantMessage('重复'),
        userMessage('尾部'),
    );
    const duplicateHash = await sourceHash('重复');
    const metadata = {
        apercus_memory: {
            schema: 1,
            epoch: 1,
            entries: [],
            excluded: [
                { messageid: 1, hash: duplicateHash, batchId: 1, at: 1 },
                { messageid: 2, hash: duplicateHash, batchId: 1, at: 2 },
            ],
            failures: [{
                id: 'f-dup',
                at: 3,
                kind: 'request_failed',
                messageids: [1, 2],
                hashes: [duplicateHash, duplicateHash],
            }],
            config: config(),
        },
    };
    const { feature } = deletionFeature(st, metadata);
    st.chat.splice(0, 1);
    const outcome = await feature.providers.onMessagesDeleted();
    assert.equal(outcome.ok, true);
    assert.equal(outcome.applied, true);
    assert.equal('unavailableRecords' in outcome, false);
    const memory = metadata.apercus_memory;
    assert.equal(memory.epoch, 1);
    assert.deepEqual(memory.excluded.map((item) => item.messageid), [0, 1]);
    assert.deepEqual(memory.failures[0].messageids, [0, 1]);
});

test('deletion rebinds records across shifts larger than five from the actual interval', async () => {
    const st = createStMock({ chatId: 'chat-deletion-large-shift' });
    for (let index = 0; index < 6; index += 1) {
        st.chat.push(userMessage(`开头 ${index}`));
    }
    st.chat.push(
        st.makeAssistantMessage('目标甲', { is_system: true }),
        st.makeAssistantMessage('目标乙', { is_system: true }),
        userMessage('尾部'),
    );
    const entry = await makeEntryFromMessages(st, [[6, '目标甲'], [7, '目标乙']], '1-1');
    const h1 = entry.sources[0].hash;
    const h2 = entry.sources[1].hash;
    const metadata = {
        apercus_memory: {
            schema: 1,
            epoch: 1,
            entries: [entry],
            excluded: [{ messageid: 7, hash: h2, batchId: 2, at: 1 }],
            failures: [{
                id: 'f-far',
                at: 2,
                kind: 'request_failed',
                messageids: [6, 7],
                hashes: [h1, h2],
            }],
            lastCompression: {
                fromMessageid: 6,
                toMessageid: 7,
                batchId: 1,
                endBoundaryHash: h2,
            },
            config: config(),
        },
    };
    const { feature, writer } = deletionFeature(st, metadata);
    st.chat.splice(0, 6);
    const outcome = await feature.providers.onMessagesDeleted();
    assert.equal(outcome.ok, true);
    assert.equal(outcome.applied, true);
    assert.equal('unavailableRecords' in outcome, false);
    const memory = metadata.apercus_memory;
    assert.equal(memory.epoch, 1);
    assert.deepEqual(memory.entries[0].sources.map((source) => source.messageid), [0, 1]);
    assert.deepEqual(memory.excluded.map((item) => item.messageid), [1]);
    assert.deepEqual(memory.failures[0].messageids, [0, 1]);
    assert.deepEqual(memory.lastCompression, {
        fromMessageid: 0,
        toMessageid: 1,
        batchId: 1,
        endBoundaryHash: h2,
    });
    assert.equal(writer.calls.length, 1);
});

test('deletion keeps lastCompression unchanged unless the full batch and boundary prove it', async () => {
    async function runBoundaryCase(chatId, options = {}) {
        const st = createStMock({ chatId });
        st.chat.push(
            userMessage('开头'),
            st.makeAssistantMessage('甲', { is_system: true }),
            st.makeAssistantMessage('乙', { is_system: true }),
            userMessage('尾部'),
        );
        const entry = await makeEntryFromMessages(st, [[1, '甲'], [2, '乙']], '1-1');
        if (options.entryStatus) entry.status = options.entryStatus;
        const h2 = entry.sources[1].hash;
        const originalLast = {
            fromMessageid: 1,
            toMessageid: 2,
            batchId: 1,
            endBoundaryHash: options.boundaryHash || h2,
        };
        const metadata = {
            apercus_memory: {
                schema: 1,
                epoch: 1,
                entries: options.omitBatch ? [] : [entry],
                lastCompression: originalLast,
                config: config(),
            },
        };
        const { feature } = deletionFeature(st, metadata);
        st.chat.splice(0, 1);
        const outcome = await feature.providers.onMessagesDeleted();
        assert.equal(outcome.ok, true, chatId);
        assert.deepEqual(metadata.apercus_memory.lastCompression, originalLast, chatId);
        assert.equal(outcome.unavailableRecords.lastCompression, true, chatId);
    }

    await runBoundaryCase('chat-last-stale', { entryStatus: 'stale' });
    await runBoundaryCase('chat-last-boundary-mismatch', { boundaryHash: 'different-boundary' });
    await runBoundaryCase('chat-last-no-batch', { omitBatch: true });
});

test('recall search settles into the latest draft across unrelated concurrent writes', async () => {
    const hiddenText = '旧事件正文';
    const st = createStMock({ chatId: 'chat-search-race' });
    st.chat.push(st.makeAssistantMessage(hiddenText, { is_system: true }));
    const entry = await makeEntry(st, 0, hiddenText);
    const metadata = {
        apercus_memory: {
            schema: 1,
            epoch: 1,
            entries: [entry],
            config: config(),
        },
    };
    st.chat.push(userMessage('然后呢？'));
    const writerBox = makeWriter(st, () => metadata);
    const firstGenerate = deferred();
    const releaseGenerate = deferred();
    let generateCalls = 0;
    const feature = Feature.createMemoryFeature({
        st: adapterFor(st),
        getMetadata: () => metadata,
        getExtensionSettings: () => ({}),
        metadataWriter: writerBox.metadataWriter,
        hooks: makeHooks(),
        currentModel: () => 'model-a',
        searchTransportReady: () => true,
        getFixedTokens: () => ({ ok: true, tokens: 1000, accuracy: 'exact' }),
        getDraft: () => '',
        generate: async () => {
            generateCalls += 1;
            if (generateCalls === 1) {
                firstGenerate.resolve();
                await releaseGenerate.promise;
                return {
                    ok: true,
                    status: 200,
                    json: {
                        choices: [{
                            message: {
                                content: '',
                                tool_calls: [{
                                    id: 'call-1',
                                    type: 'function',
                                    function: { name: 'read_summaries', arguments: '{}' },
                                }],
                            },
                        }],
                    },
                };
            }
            return {
                ok: true,
                status: 200,
                json: { choices: [{ message: { content: '{"ids":["1-1"]}' } }] },
            };
        },
    });
    await feature.start();
    const dispatched = feature.providers.onTagDetected({
        chatId: 'chat-search-race',
        epoch: 1,
        text: '<!--apercus-recall-->',
        chat: st.chat,
    });
    await firstGenerate.promise;
    // An unrelated write commits into the same namespace while search is in flight.
    const external = await writerBox.metadataWriter.update({
        namespaces: ['apercus_memory'],
        apply(draft) {
            draft.apercus_memory.marker = 'unrelated';
            return { ok: true };
        },
    });
    assert.equal(external.ok, true);
    assert.equal(metadata.apercus_memory.marker, 'unrelated');
    releaseGenerate.resolve();
    await dispatched;
    for (let attempt = 0; attempt < 10 && feature.pendingSearchCount() > 0; attempt += 1) {
        await settle();
    }
    await settle();
    const recall = MS.readRecall(metadata);
    assert.equal(recall.status, 'ready');
    assert.equal(recall.matches[0].id, '1-1');
    assert.equal(metadata.apercus_memory.marker, 'unrelated');
    assert.equal(writerBox.calls.length, 3);
});

test('recall search does not settle into a chat after the chat id changes', async () => {
    const st = createStMock({ chatId: 'chat-search-a' });
    st.chat.push(
        st.makeAssistantMessage('旧事件正文', { is_system: true }),
        userMessage('然后呢？'),
    );
    const entry = await makeEntry(st, 0, '旧事件正文');
    st.chatMetadata.apercus_memory = {
        schema: 1,
        epoch: 1,
        entries: [entry],
        config: config(),
    };
    const writerBox = makeWriter(st, () => st.chatMetadata);
    const firstGenerate = deferred();
    const releaseGenerate = deferred();
    let generateCalls = 0;
    const feature = Feature.createMemoryFeature({
        st: adapterFor(st),
        getMetadata: () => st.chatMetadata,
        getExtensionSettings: () => ({}),
        metadataWriter: writerBox.metadataWriter,
        hooks: makeHooks(),
        currentModel: () => 'model-a',
        searchTransportReady: () => true,
        getFixedTokens: () => ({ ok: true, tokens: 1000, accuracy: 'exact' }),
        getDraft: () => '',
        generate: async () => {
            generateCalls += 1;
            if (generateCalls === 1) {
                firstGenerate.resolve();
                await releaseGenerate.promise;
                return {
                    ok: true,
                    status: 200,
                    json: {
                        choices: [{
                            message: {
                                content: '',
                                tool_calls: [{
                                    id: 'call-1',
                                    type: 'function',
                                    function: { name: 'read_summaries', arguments: '{}' },
                                }],
                            },
                        }],
                    },
                };
            }
            return {
                ok: true,
                status: 200,
                json: { choices: [{ message: { content: '{"ids":["1-1"]}' } }] },
            };
        },
    });
    const dispatched = feature.providers.onTagDetected({
        chatId: 'chat-search-a',
        epoch: 1,
        text: '<!--apercus-recall-->',
        chat: st.chat,
    });
    await firstGenerate.promise;
    const otherRecall = {
        status: 'searching',
        requestId: 'r-other',
        epoch: 1,
        matches: [],
        consumed: false,
    };
    await st.switchChat({
        chatId: 'chat-search-b',
        chat: [userMessage('另一个聊天')],
        chatMetadata: {
            apercus_memory: {
                schema: 1,
                epoch: 1,
                entries: [],
                recall: otherRecall,
                config: config(),
            },
        },
    });
    releaseGenerate.resolve();
    await dispatched;
    for (let attempt = 0; attempt < 10 && feature.pendingSearchCount() > 0; attempt += 1) {
        await settle();
    }
    await settle();
    assert.deepEqual(st.chatMetadata.apercus_memory.recall, otherRecall);
    assert.equal(writerBox.calls.length, 1);
});

test('panel edit validates s/entities and rev before writing, then persists through the metadata writer', async () => {
    const st = createStMock({ chatId: 'chat-edit' });
    st.chat.push(st.makeAssistantMessage('旧事件正文', { is_system: true }));
    const entry = await makeEntry(st, 0, '旧事件正文', '1-1');
    const metadata = { apercus_memory: { schema: 1, epoch: 1, entries: [entry], config: config() } };
    const writerBox = makeWriter(st, () => metadata);
    const feature = Feature.createMemoryFeature({
        st: adapterFor(st),
        getMetadata: () => metadata,
        getExtensionSettings: () => ({}),
        metadataWriter: writerBox.metadataWriter,
        hooks: makeHooks(),
        currentModel: () => 'model-a',
    });

    const badJson = await feature.patchEntry({
        id: '1-1',
        expectedRev: 1,
        s: '新摘要',
        entitiesText: '[{bad',
    });
    assert.equal(badJson.ok, false);
    assert.equal(writerBox.calls.length, 0);
    assert.equal(metadata.apercus_memory.entries[0].s, '旧事件摘要');

    const emptySummary = await feature.patchEntry({
        id: '1-1',
        expectedRev: 1,
        s: '',
        entitiesText: '[]',
    });
    assert.equal(emptySummary.ok, false);
    assert.equal(writerBox.calls.length, 0);

    const staleRev = await feature.patchEntry({
        id: '1-1',
        expectedRev: 9,
        s: '新摘要',
        entitiesText: '[]',
    });
    assert.equal(staleRev.ok, false);
    assert.equal(staleRev.errors[0].reason, 'rev_conflict');
    assert.equal(writerBox.calls.length, 0);

    const saved = await feature.patchEntry({
        id: '1-1',
        expectedRev: 1,
        s: '编辑后的摘要',
        entitiesText: '[{"name":"Alice","type":"character"},{"name":"Bob","type":"character"}]',
    });
    assert.equal(saved.ok, true);
    assert.equal(writerBox.calls.length, 1);
    assert.equal(metadata.apercus_memory.entries[0].s, '编辑后的摘要');
    assert.equal(metadata.apercus_memory.entries[0].entities.length, 2);
    assert.equal(metadata.apercus_memory.entries[0].rev, 2);
});

test('entry source view returns all recorded source text read-only, including manually hidden floors', async () => {
    const st = createStMock({ chatId: 'chat-source-view' });
    st.chat.push(
        st.makeAssistantMessage('被摘要隐藏的原文', { is_system: true }),
        st.makeAssistantMessage('用户手动隐藏的原文', { is_system: true }),
    );
    const entry = await makeEntryFromMessages(st, [[0, '被摘要隐藏的原文', true]], '1-1');
    const identity = await Identity.buildSourceIdentity({
        messageid: 1,
        text: '用户手动隐藏的原文',
        isUser: false,
    });
    entry.sources.push({
        messageid: 1,
        hash: identity.source.hash,
        role: 'assistant',
        hiddenByMemory: false,
    });
    const metadata = { apercus_memory: { schema: 1, epoch: 1, entries: [entry], config: config() } };
    const writerBox = makeWriter(st, () => metadata);
    const feature = Feature.createMemoryFeature({
        st: adapterFor(st),
        getMetadata: () => metadata,
        getExtensionSettings: () => ({}),
        metadataWriter: writerBox.metadataWriter,
        hooks: makeHooks(),
        currentModel: () => 'model-a',
    });
    const viewed = await feature.getEntrySources('1-1');
    assert.equal(viewed.ok, true);
    assert.equal(viewed.sources.length, 2);
    assert.equal(viewed.sources[0].text, '被摘要隐藏的原文');
    assert.equal(viewed.sources[0].hiddenByMemory, true);
    assert.equal(viewed.sources[1].text, '用户手动隐藏的原文');
    assert.equal(viewed.sources[1].manuallyHidden, true);
    assert.equal(writerBox.calls.length, 0);
    assert.equal(metadata.apercus_memory.entries[0].status, 'ok');
});

test('resummarize by batchId reuses the summary request, hides first, replaces old entries, clears tombstones and prunes recall', async () => {
    const st = createStMock({ chatId: 'chat-resummarize' });
    st.chat.push(
        st.makeAssistantMessage('第一段原文', { is_system: true }),
        st.makeAssistantMessage('第二段原文', { is_system: true }),
    );
    const entry = await makeEntryFromMessages(st, [
        [0, '第一段原文', true],
        [1, '第二段原文', true],
    ], '1-1');
    const hash0 = entry.sources[0].hash;
    const metadata = {
        apercus_memory: {
            schema: 1,
            epoch: 1,
            entries: [entry],
            excluded: [
                { messageid: 0, hash: hash0, batchId: 1, at: 1 },
                { messageid: 9, hash: 'other-hash', batchId: 1, at: 2 },
            ],
            recall: {
                status: 'ready',
                requestId: 'r-1',
                epoch: 1,
                matches: [{
                    id: '1-1',
                    sources: [{ messageid: 0, hash: hash0 }],
                }],
                consumed: false,
            },
            lastCompression: {
                batchId: 1,
                fromMessageid: 0,
                toMessageid: 1,
                endBoundaryHash: entry.sources[1].hash,
            },
            config: config(),
        },
    };
    const hooks = makeHooks();
    const requests = [];
    hooks.requestChat = async (request, meta) => {
        requests.push({ request, meta });
        const payload = JSON.parse(request.messages[1].content);
        return {
            ok: true,
            text: JSON.stringify([{
                messageids: payload.messages.map((message) => message.messageid),
                s: '重摘后的新摘要',
                entities: [{ name: 'Bob', type: 'character' }],
            }]),
        };
    };
    const writerBox = makeWriter(st, () => metadata);
    const feature = Feature.createMemoryFeature({
        st: adapterFor(st),
        getMetadata: () => metadata,
        getExtensionSettings: () => ({}),
        metadataWriter: writerBox.metadataWriter,
        hooks,
        currentModel: () => 'model-a',
    });

    const result = await feature.resummarizeBatch(1);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(requests.length, 1);
    assert.equal(requests[0].meta.task, 'summary');
    assert.ok(requests[0].request.response_format, 'reuses first summary structured request form');
    assert.equal(requests[0].request.messages[0].content, config().prompt);
    const payload = JSON.parse(requests[0].request.messages[1].content);
    assert.deepEqual(payload.messages.map((message) => message.messageid), [0, 1]);
    assert.equal(st.chat[0].is_system, true);
    assert.equal(st.chat[1].is_system, true);
    const stored = metadata.apercus_memory;
    assert.equal(stored.entries.length, 1);
    assert.equal(stored.entries[0].batchId, 2);
    assert.equal(stored.entries[0].s, '重摘后的新摘要');
    assert.equal(stored.entries[0].sources.every((source) => source.hiddenByMemory === true), true);
    assert.deepEqual(stored.excluded.map((item) => item.messageid), [9]);
    assert.equal(stored.recall.status, 'empty');
    assert.equal(stored.recall.consumed, true);
    assert.equal(stored.recall.matches.length, 0);
    assert.equal(stored.lastCompression.batchId, 2);
    assert.equal(stored.lastCompression.fromMessageid, 0);
    assert.equal(stored.lastCompression.toMessageid, 1);
    assert.ok(writerBox.calls.length >= 2, 'false entry persisted before hide, then true entry persisted');
});

test('unhide writes excluded tombstones, keeps the summary stale, and only unhides exact source ranges', async () => {
    const st = createStMock({ chatId: 'chat-unhide' });
    st.chat.push(
        st.makeAssistantMessage('来源零', { is_system: true }),
        st.makeAssistantMessage('中间别的隐藏楼', { is_system: true }),
        st.makeAssistantMessage('来源二', { is_system: true }),
    );
    const entry = await makeEntryFromMessages(st, [
        [0, '来源零', true],
        [2, '来源二', true],
    ], '1-1');
    const metadata = {
        apercus_memory: { schema: 1, epoch: 1, entries: [entry], excluded: [], config: config() },
    };
    const writerBox = makeWriter(st, () => metadata);
    const feature = Feature.createMemoryFeature({
        st: adapterFor(st),
        getMetadata: () => metadata,
        getExtensionSettings: () => ({}),
        metadataWriter: writerBox.metadataWriter,
        hooks: makeHooks(),
        currentModel: () => 'model-a',
    });

    const result = await feature.unhideEntry('1-1');
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(st.chat[0].is_system, false);
    assert.equal(st.chat[2].is_system, false);
    assert.equal(st.chat[1].is_system, true, 'gap floor stays hidden');
    const stored = metadata.apercus_memory;
    assert.equal(stored.entries.length, 1, 'entry is never deleted');
    assert.equal(stored.entries[0].status, 'stale');
    assert.equal(stored.entries[0].s, '旧事件摘要');
    assert.equal(stored.entries[0].sources.every((source) => source.hiddenByMemory === false), true, 'success clears stale hidden flags');
    assert.equal(stored.excluded.length, 2);
    assert.deepEqual(stored.excluded.map((item) => item.messageid).sort(), [0, 2]);
    assert.equal(writerBox.calls.length, 2, 'metadata-first stale then hidden-flag reset');
    assert.ok(st.saveCount >= 1);
});

test('unhide with no hidden floors still clears stale hidden flags after metadata-first commit', async () => {
    const st = createStMock({ chatId: 'chat-unhide-zero' });
    st.chat.push(st.makeAssistantMessage('已被用户解除隐藏', { is_system: false }));
    const entry = await makeEntryFromMessages(st, [
        [0, '已被用户解除隐藏', true],
    ], '1-1');
    const metadata = {
        apercus_memory: { schema: 1, epoch: 1, entries: [entry], excluded: [], config: config() },
    };
    const writerBox = makeWriter(st, () => metadata);
    const feature = Feature.createMemoryFeature({
        st: adapterFor(st),
        getMetadata: () => metadata,
        getExtensionSettings: () => ({}),
        metadataWriter: writerBox.metadataWriter,
        hooks: makeHooks(),
        currentModel: () => 'model-a',
    });

    const result = await feature.unhideEntry('1-1');
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.deepEqual(result.unhiddenIds, []);
    assert.equal(st.chat[0].is_system, false);
    assert.equal(metadata.apercus_memory.entries[0].status, 'stale');
    assert.equal(
        metadata.apercus_memory.entries[0].sources.every((source) => source.hiddenByMemory === false),
        true,
        'zero-source success branch also clears stale hidden flags',
    );
    assert.equal(metadata.apercus_memory.excluded.length, 1);
    assert.equal(writerBox.calls.length, 2);
});

test('successful unhide then manual hide is not undone by later deletion rollback', async () => {
    const st = createStMock({ chatId: 'chat-unhide-success-manual-delete' });
    st.chat.push(
        st.makeAssistantMessage('保留来源', { is_system: true }),
        st.makeAssistantMessage('中间可见楼层', { is_system: false }),
        st.makeAssistantMessage('触发删除回滚的来源', { is_system: true }),
    );
    const entry = await makeEntryFromMessages(st, [
        [0, '保留来源', true],
        [2, '触发删除回滚的来源', true],
    ], '1-1');
    const metadata = {
        apercus_memory: { schema: 1, epoch: 1, entries: [entry], excluded: [], config: config() },
    };
    const writerBox = makeWriter(st, () => metadata);
    const feature = Feature.createMemoryFeature({
        st: adapterFor(st),
        getMetadata: () => metadata,
        getExtensionSettings: () => ({}),
        metadataWriter: writerBox.metadataWriter,
        hooks: makeHooks(),
        currentModel: () => 'model-a',
    });

    const unhide = await feature.unhideEntry('1-1');
    assert.equal(unhide.ok, true, JSON.stringify(unhide));
    assert.equal(st.chat[0].is_system, false);
    assert.equal(st.chat[2].is_system, false);
    assert.equal(
        metadata.apercus_memory.entries[0].sources.every((source) => source.hiddenByMemory === false),
        true,
    );

    st.chat[0].is_system = true;
    const originalHide = st.hideChatMessageRange;
    let unhideCalls = 0;
    st.hideChatMessageRange = async (start, end, flag) => {
        if (flag === true) unhideCalls += 1;
        return originalHide(start, end, flag);
    };
    assert.equal(await st.deleteMessage(2), true);
    const deletion = await feature.providers.onMessagesDeleted();
    assert.equal(deletion.ok, true, JSON.stringify(deletion));
    assert.equal(unhideCalls, 0, 'deletion rollback does not touch the manually hidden floor');
    assert.equal(st.chat[0].is_system, true);
    assert.deepEqual(metadata.apercus_memory.entries, []);
});

test('unhide flag-reset write failure reports unresolved and deletion rollback skips tombstoned manual hide', async () => {
    const st = createStMock({ chatId: 'chat-unhide-flag-fail' });
    st.chat.push(
        st.makeAssistantMessage('保留来源', { is_system: true }),
        st.makeAssistantMessage('中间可见楼层', { is_system: false }),
        st.makeAssistantMessage('触发删除回滚的来源', { is_system: true }),
    );
    const entry = await makeEntryFromMessages(st, [
        [0, '保留来源', true],
        [2, '触发删除回滚的来源', true],
    ], '1-1');
    const metadata = {
        apercus_memory: { schema: 1, epoch: 1, entries: [entry], excluded: [], config: config() },
    };
    const writerBox = makeWriter(st, () => metadata, {
        failAt: (count) => count === 2,
    });
    const originalHide = st.hideChatMessageRange;
    const feature = Feature.createMemoryFeature({
        st: adapterFor(st),
        getMetadata: () => metadata,
        getExtensionSettings: () => ({}),
        metadataWriter: writerBox.metadataWriter,
        hooks: makeHooks(),
        currentModel: () => 'model-a',
    });

    const unhide = await feature.unhideEntry('1-1');
    assert.equal(unhide.ok, false);
    assert.equal(unhide.kind, 'metadata_write_failed');
    assert.equal(unhide.committed, true);
    assert.equal(unhide.unresolved, true);
    assert.equal(unhide.flagResetFailed, true);
    assert.deepEqual(unhide.unhiddenIds, [0, 2]);
    assert.equal(st.chat[0].is_system, false);
    assert.equal(st.chat[2].is_system, false);
    assert.equal(metadata.apercus_memory.entries[0].status, 'stale');
    assert.equal(
        metadata.apercus_memory.entries[0].sources.every((source) => source.hiddenByMemory === true),
        true,
        'failed hidden-flag reset keeps true flags',
    );
    assert.equal(metadata.apercus_memory.excluded.length, 2);
    assert.equal(writerBox.calls.length, 2);

    st.chat[0].is_system = true;
    let unhideCalls = 0;
    st.hideChatMessageRange = async (start, end, flag) => {
        if (flag === true) unhideCalls += 1;
        return originalHide(start, end, flag);
    };
    assert.equal(await st.deleteMessage(2), true);
    const deletion = await feature.providers.onMessagesDeleted();
    assert.equal(deletion.ok, true, JSON.stringify(deletion));
    assert.equal(unhideCalls, 0, 'matching excluded tombstone skips rollback unhide');
    assert.equal(st.chat[0].is_system, true);
    assert.deepEqual(metadata.apercus_memory.entries, []);
    assert.equal(writerBox.calls.length, 3);
});

test('unhide re-hides the failed current range when hideRange throws after changing floors', async () => {
    const st = createStMock({ chatId: 'chat-unhide-current-range-fail' });
    st.chat.push(st.makeAssistantMessage('当前区间来源', { is_system: true }));
    const entry = await makeEntryFromMessages(st, [[0, '当前区间来源', true]], '1-1');
    const metadata = {
        apercus_memory: { schema: 1, epoch: 1, entries: [entry], excluded: [], config: config() },
    };
    const writerBox = makeWriter(st, () => metadata);
    const originalHide = st.hideChatMessageRange;
    const hideCalls = [];
    let failedOnce = false;
    st.hideChatMessageRange = async (start, end, unhide) => {
        hideCalls.push({ start, end, unhide });
        if (unhide === true && !failedOnce) {
            failedOnce = true;
            for (let id = start; id <= end; id += 1) {
                if (st.chat[id]) st.chat[id].is_system = false;
            }
            throw new Error('saveChat_failed');
        }
        return originalHide(start, end, unhide);
    };
    const feature = Feature.createMemoryFeature({
        st: adapterFor(st),
        getMetadata: () => metadata,
        getExtensionSettings: () => ({}),
        metadataWriter: writerBox.metadataWriter,
        hooks: makeHooks(),
        currentModel: () => 'model-a',
    });

    const result = await feature.unhideEntry('1-1');
    assert.equal(result.ok, false);
    assert.equal(result.kind, 'unhide_failed');
    assert.equal(result.restored, true);
    assert.equal(result.unresolved, false);
    assert.deepEqual(result.unhideFailedIds, [0]);
    assert.deepEqual(result.rolledBackIds, [0], 'failed current range is included in rollback');
    assert.deepEqual(hideCalls, [
        { start: 0, end: 0, unhide: true },
        { start: 0, end: 0, unhide: false },
    ]);
    assert.equal(st.chat[0].is_system, true);
    assert.equal(metadata.apercus_memory.entries[0].status, 'ok');
    assert.equal(metadata.apercus_memory.entries[0].sources[0].hiddenByMemory, true);
    assert.deepEqual(metadata.apercus_memory.excluded, []);
    assert.equal(writerBox.calls.length, 2);
});

test('unhide keeps stale metadata unresolved when re-hiding the failed current range also fails', async () => {
    const st = createStMock({ chatId: 'chat-unhide-current-range-rollback-fail' });
    st.chat.push(st.makeAssistantMessage('当前区间来源', { is_system: true }));
    const entry = await makeEntryFromMessages(st, [[0, '当前区间来源', true]], '1-1');
    const metadata = {
        apercus_memory: { schema: 1, epoch: 1, entries: [entry], excluded: [], config: config() },
    };
    const writerBox = makeWriter(st, () => metadata);
    st.hideChatMessageRange = async (start, end, unhide) => {
        if (unhide === true) {
            for (let id = start; id <= end; id += 1) {
                if (st.chat[id]) st.chat[id].is_system = false;
            }
            throw new Error('saveChat_failed');
        }
        throw new Error('rollback_hide_failed');
    };
    const feature = Feature.createMemoryFeature({
        st: adapterFor(st),
        getMetadata: () => metadata,
        getExtensionSettings: () => ({}),
        metadataWriter: writerBox.metadataWriter,
        hooks: makeHooks(),
        currentModel: () => 'model-a',
    });

    const result = await feature.unhideEntry('1-1');
    assert.equal(result.ok, false);
    assert.equal(result.kind, 'unhide_failed');
    assert.equal(result.committed, true);
    assert.equal(result.unresolved, true);
    assert.deepEqual(result.unresolvedIds, [0]);
    assert.deepEqual(result.unhideFailedIds, [0]);
    assert.deepEqual(result.rolledBackIds, []);
    assert.deepEqual(result.rollbackFailedIds, [0]);
    assert.equal(result.restored, undefined);
    assert.equal(st.chat[0].is_system, false);
    assert.equal(metadata.apercus_memory.entries[0].status, 'stale');
    assert.equal(metadata.apercus_memory.entries[0].sources[0].hiddenByMemory, true);
    assert.equal(metadata.apercus_memory.excluded.length, 1);
    assert.equal(writerBox.calls.length, 1);
});

test('unhide keeps stale metadata unresolved when restoring the ok entry write fails', async () => {
    const st = createStMock({ chatId: 'chat-unhide-restore-write-fail' });
    st.chat.push(st.makeAssistantMessage('当前区间来源', { is_system: true }));
    const entry = await makeEntryFromMessages(st, [[0, '当前区间来源', true]], '1-1');
    const metadata = {
        apercus_memory: { schema: 1, epoch: 1, entries: [entry], excluded: [], config: config() },
    };
    const writerBox = makeWriter(st, () => metadata, {
        failAt: (count) => count === 2,
    });
    const originalHide = st.hideChatMessageRange;
    st.hideChatMessageRange = async (start, end, unhide) => {
        if (unhide === true) {
            for (let id = start; id <= end; id += 1) {
                if (st.chat[id]) st.chat[id].is_system = false;
            }
            throw new Error('saveChat_failed');
        }
        return originalHide(start, end, unhide);
    };
    const feature = Feature.createMemoryFeature({
        st: adapterFor(st),
        getMetadata: () => metadata,
        getExtensionSettings: () => ({}),
        metadataWriter: writerBox.metadataWriter,
        hooks: makeHooks(),
        currentModel: () => 'model-a',
    });

    const result = await feature.unhideEntry('1-1');
    assert.equal(result.ok, false);
    assert.equal(result.kind, 'unhide_failed');
    assert.equal(result.committed, true);
    assert.equal(result.unresolved, true);
    assert.equal(result.restoreFailed, true);
    assert.equal(result.restoreError, 'metadata_write_failed');
    assert.deepEqual(result.rolledBackIds, [0]);
    assert.deepEqual(result.rollbackFailedIds, []);
    assert.equal(st.chat[0].is_system, true);
    assert.equal(metadata.apercus_memory.entries[0].status, 'stale');
    assert.equal(metadata.apercus_memory.entries[0].sources[0].hiddenByMemory, true);
    assert.equal(metadata.apercus_memory.excluded.length, 1);
    assert.equal(writerBox.calls.length, 2);
});

test('unhide does not restore the ok entry while any original hidden source remains visible', async () => {
    const st = createStMock({ chatId: 'chat-unhide-still-visible' });
    st.chat.push(st.makeAssistantMessage('当前区间来源', { is_system: true }));
    const entry = await makeEntryFromMessages(st, [[0, '当前区间来源', true]], '1-1');
    const metadata = {
        apercus_memory: { schema: 1, epoch: 1, entries: [entry], excluded: [], config: config() },
    };
    const writerBox = makeWriter(st, () => metadata);
    st.hideChatMessageRange = async (start, end, unhide) => {
        if (unhide === true) {
            for (let id = start; id <= end; id += 1) {
                if (st.chat[id]) st.chat[id].is_system = false;
            }
            throw new Error('saveChat_failed');
        }
        // Rollback resolves without actually re-hiding the floor.
    };
    const feature = Feature.createMemoryFeature({
        st: adapterFor(st),
        getMetadata: () => metadata,
        getExtensionSettings: () => ({}),
        metadataWriter: writerBox.metadataWriter,
        hooks: makeHooks(),
        currentModel: () => 'model-a',
    });

    const result = await feature.unhideEntry('1-1');
    assert.equal(result.ok, false);
    assert.equal(result.kind, 'unhide_failed');
    assert.equal(result.committed, true);
    assert.equal(result.unresolved, true);
    assert.equal(result.restoreSkipped, true);
    assert.deepEqual(result.unresolvedIds, [0]);
    assert.deepEqual(result.rolledBackIds, [0]);
    assert.equal(st.chat[0].is_system, false);
    assert.equal(metadata.apercus_memory.entries[0].status, 'stale');
    assert.equal(metadata.apercus_memory.entries[0].sources[0].hiddenByMemory, true);
    assert.equal(metadata.apercus_memory.excluded.length, 1);
    assert.equal(writerBox.calls.length, 1);
});

test('unhide keeps the entry and reports conflict when another valid entry covers a source', async () => {
    const st = createStMock({ chatId: 'chat-unhide-conflict' });
    st.chat.push(st.makeAssistantMessage('共享来源', { is_system: true }));
    const first = await makeEntryFromMessages(st, [[0, '共享来源', true]], '1-1');
    const second = await makeEntryFromMessages(st, [[0, '共享来源', true]], '2-1');
    const metadata = {
        apercus_memory: { schema: 1, epoch: 1, entries: [first, second], excluded: [], config: config() },
    };
    const writerBox = makeWriter(st, () => metadata);
    const feature = Feature.createMemoryFeature({
        st: adapterFor(st),
        getMetadata: () => metadata,
        getExtensionSettings: () => ({}),
        metadataWriter: writerBox.metadataWriter,
        hooks: makeHooks(),
        currentModel: () => 'model-a',
    });
    const result = await feature.unhideEntry('1-1');
    assert.equal(result.ok, false);
    assert.equal(result.kind, 'source_conflict');
    assert.equal(st.chat[0].is_system, true);
    assert.equal(writerBox.calls.length, 0);
    assert.equal(metadata.apercus_memory.entries.length, 2);
});

test('failure retry reruns the recorded failures, verifies hashes, and does not auto-resend after failure', async () => {
    const st = createStMock({ chatId: 'chat-retry-failure' });
    st.chat.push(st.makeAssistantMessage('失败楼层', { is_system: false }));
    const identity = await Identity.buildSourceIdentity({
        messageid: 0,
        text: '失败楼层',
        isUser: false,
    });
    const hash = identity.source.hash;
    const staleEntry = {
        id: '1-1',
        batchId: 1,
        sources: [{ messageid: 0, hash, role: 'assistant', hiddenByMemory: false }],
        rev: 1,
        s: '待重摘旧摘要',
        entities: [],
        status: 'stale',
    };
    const metadata = {
        apercus_memory: {
            schema: 1,
            epoch: 1,
            entries: [staleEntry],
            failures: [{
                id: 'auto-1-100',
                kind: 'request_failed',
                messageids: [0],
                hashes: [hash],
                at: 100,
            }],
            config: config(),
        },
    };
    const hooks = makeHooks();
    hooks.requestChat = async (request) => {
        hooks.calls.chat.push({ request });
        const payload = JSON.parse(request.messages[1].content);
        return {
            ok: true,
            text: JSON.stringify([{
                messageids: payload.messages.map((message) => message.messageid),
                s: '失败重试成功摘要',
                entities: [],
            }]),
        };
    };
    const writerBox = makeWriter(st, () => metadata);
    const feature = Feature.createMemoryFeature({
        st: adapterFor(st),
        getMetadata: () => metadata,
        getExtensionSettings: () => ({}),
        metadataWriter: writerBox.metadataWriter,
        hooks,
        currentModel: () => 'model-a',
    });

    const ok = await feature.retryFailure('auto-1-100');
    assert.equal(ok.ok, true, JSON.stringify(ok));
    assert.equal(hooks.calls.chat.length, 1);
    assert.equal(metadata.apercus_memory.failures.length, 0);
    assert.equal(metadata.apercus_memory.entries.length, 1);
    assert.equal(metadata.apercus_memory.entries[0].status, 'ok');
    assert.equal(metadata.apercus_memory.entries[0].s, '失败重试成功摘要');
    assert.equal(metadata.apercus_memory.entries[0].sources.every((source) => source.hiddenByMemory === true), true);
    assert.equal(st.chat[0].is_system, true);

    // Changed source hash: discard the record and report without calling the model.
    metadata.apercus_memory.entries = [staleEntry];
    metadata.apercus_memory.failures = [{
        id: 'auto-1-200',
        kind: 'request_failed',
        messageids: [0],
        hashes: ['stale-hash'],
        at: 200,
    }];
    const beforeChatCalls = hooks.calls.chat.length;
    const changed = await feature.retryFailure('auto-1-200');
    assert.equal(changed.ok, false);
    assert.equal(changed.kind, 'failure_source_changed');
    assert.equal(changed.discarded, true);
    assert.equal(hooks.calls.chat.length, beforeChatCalls);
    assert.equal(metadata.apercus_memory.failures.length, 0);

    // Failing retry keeps the failure record and never schedules another resend.
    st.chat[0].is_system = false;
    metadata.apercus_memory.failures = [{
        id: 'auto-1-300',
        kind: 'request_failed',
        messageids: [0],
        hashes: [hash],
        at: 300,
    }];
    hooks.requestChat = async (request) => {
        hooks.calls.chat.push({ request });
        return { ok: false, kind: 'request_failed' };
    };
    const beforeFailCalls = hooks.calls.chat.length;
    const failed = await feature.retryFailure('auto-1-300');
    assert.equal(failed.ok, false);
    assert.equal(failed.kind, 'request_failed');
    assert.equal(failed.recorded, true);
    assert.equal(failed.autoResend, false);
    assert.equal(hooks.calls.chat.length, beforeFailCalls + 2, 'one request plus the single in-batch automatic retry');
    await settle();
    assert.equal(hooks.calls.chat.length, beforeFailCalls + 2, 'no automatic resend after the failure is recorded');
    assert.equal(metadata.apercus_memory.failures.length, 1);
    assert.equal(metadata.apercus_memory.failures[0].id, 'auto-1-300');
});

test('retry hide persists the false entry first, hides visible sources, then writes true without calling the model', async () => {
    const st = createStMock({ chatId: 'chat-retry-hide' });
    st.chat.push(st.makeAssistantMessage('待隐藏楼层', { is_system: false }));
    const entry = await makeEntryFromMessages(st, [[0, '待隐藏楼层', false]], '1-1');
    const metadata = { apercus_memory: { schema: 1, epoch: 1, entries: [entry], config: config() } };
    const hooks = makeHooks();
    const writerBox = makeWriter(st, () => metadata);
    const feature = Feature.createMemoryFeature({
        st: adapterFor(st),
        getMetadata: () => metadata,
        getExtensionSettings: () => ({}),
        metadataWriter: writerBox.metadataWriter,
        hooks,
        currentModel: () => 'model-a',
    });
    const result = await feature.retryHideEntry('1-1');
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(writerBox.calls.length, 2);
    assert.equal(hooks.calls.chat.length, 0, 'retry hide never calls the summary model');
    assert.equal(st.chat[0].is_system, true);
    assert.equal(metadata.apercus_memory.entries[0].sources[0].hiddenByMemory, true);
    assert.equal(metadata.apercus_memory.entries[0].status, 'ok');
    assert.ok(st.saveCount >= 1);
});

test('retry hide failure keeps the persisted false entry and reports a clear failure', async () => {
    const st = createStMock({ chatId: 'chat-retry-hide-fail' });
    st.chat.push(st.makeAssistantMessage('隐藏失败楼层', { is_system: false }));
    const entry = await makeEntryFromMessages(st, [[0, '隐藏失败楼层', false]], '1-1');
    const metadata = { apercus_memory: { schema: 1, epoch: 1, entries: [entry], config: config() } };
    const hooks = makeHooks();
    const writerBox = makeWriter(st, () => metadata);
    st.hideChatMessageRange = async () => { throw new Error('hide_failed'); };
    const feature = Feature.createMemoryFeature({
        st: adapterFor(st),
        getMetadata: () => metadata,
        getExtensionSettings: () => ({}),
        metadataWriter: writerBox.metadataWriter,
        hooks,
        currentModel: () => 'model-a',
    });
    const result = await feature.retryHideEntry('1-1');
    assert.equal(result.ok, false);
    assert.equal(result.kind, 'hide_failed');
    assert.equal(result.persisted, true);
    assert.deepEqual(result.unresolvedSources, [0]);
    assert.equal(writerBox.calls.length, 1, 'false entry was persisted before the attempted hide');
    assert.equal(hooks.calls.chat.length, 0);
    assert.equal(st.chat[0].is_system, false);
    assert.equal(metadata.apercus_memory.entries[0].sources[0].hiddenByMemory, false);
    assert.equal(metadata.apercus_memory.entries[0].status, 'ok');
});

test('reload and CHAT_LOADED use the ±5 rebind rule for entries and coordinates without rewriting entry coordinates', async () => {
    const st = createStMock({ chatId: 'chat-reload' });
    st.chat.push(
        st.makeAssistantMessage('别的楼层', { is_system: false }),
        st.makeAssistantMessage('坐标楼层', { is_system: false }),
        st.makeAssistantMessage('位移后的摘要来源', { is_system: true }),
    );
    const movedSource = await Identity.buildSourceIdentity({
        messageid: 0,
        text: '位移后的摘要来源',
        isUser: false,
    });
    const movedCoordinate = await Identity.buildSourceIdentity({
        messageid: 0,
        text: '坐标楼层',
        isUser: false,
    });
    const entry = {
        id: '1-1',
        batchId: 1,
        sources: [{
            messageid: 0,
            hash: movedSource.source.hash,
            role: 'assistant',
            hiddenByMemory: true,
        }],
        rev: 1,
        s: '来源发生位移的摘要',
        entities: [],
        status: 'ok',
    };
    const metadata = {
        apercus_memory: {
            schema: 1,
            epoch: 1,
            entries: [entry],
            excluded: [{
                messageid: 0,
                hash: movedCoordinate.source.hash,
                batchId: 1,
                at: 1,
            }],
            failures: [{
                id: 'auto-1-1',
                kind: 'request_failed',
                messageids: [0],
                hashes: [movedCoordinate.source.hash],
                at: 2,
            }],
            lastCompression: {
                batchId: 1,
                fromMessageid: 0,
                toMessageid: 0,
                endBoundaryHash: movedCoordinate.source.hash,
            },
            config: config(),
        },
    };
    const writerBox = makeWriter(st, () => metadata);
    const feature = Feature.createMemoryFeature({
        st: adapterFor(st),
        getMetadata: () => metadata,
        getExtensionSettings: () => ({}),
        metadataWriter: writerBox.metadataWriter,
        hooks: makeHooks(),
        currentModel: () => 'model-a',
    });
    await feature.start();
    await st.emit('chatLoaded');
    await settle();
    const stored = metadata.apercus_memory;
    assert.equal(stored.entries[0].status, 'stale');
    assert.equal(stored.entries[0].rev, 2);
    assert.equal(stored.entries[0].sources[0].messageid, 0, 'reload marks stale but does not auto-rewrite coordinates');
    assert.equal(stored.excluded[0].messageid, 1);
    assert.deepEqual(stored.failures[0].messageids, [1]);
    assert.equal(stored.lastCompression.fromMessageid, 1);
    assert.equal(stored.lastCompression.toMessageid, 1);
    assert.equal(st.chat[2].is_system, true, 'rebind pass does not unhide or hide source floors');

    // Positioned stale entries never become ok just because position matches again.
    const stable = await Identity.buildSourceIdentity({
        messageid: 0,
        text: '别的楼层',
        isUser: false,
    });
    metadata.apercus_memory.entries = [{
        id: '2-1',
        batchId: 2,
        sources: [{
            messageid: 0,
            hash: stable.source.hash,
            role: 'assistant',
            hiddenByMemory: false,
        }],
        rev: 3,
        s: '已失效摘要',
        entities: [],
        status: 'stale',
    }];
    metadata.apercus_memory.excluded = [];
    metadata.apercus_memory.failures = [];
    metadata.apercus_memory.lastCompression = null;
    const beforeCalls = writerBox.calls.length;
    const plan = await feature.reconcileReload();
    assert.equal(plan.ok, true);
    assert.equal(plan.changed, false);
    assert.equal(metadata.apercus_memory.entries[0].status, 'stale');
    assert.equal(metadata.apercus_memory.entries[0].rev, 3);
    assert.equal(writerBox.calls.length, beforeCalls);
});

test('unhide writes metadata first and leaves floors untouched when the metadata write fails', async () => {
    const st = createStMock({ chatId: 'chat-unhide-write-fail' });
    st.chat.push(
        st.makeAssistantMessage('来源零', { is_system: true }),
        st.makeAssistantMessage('来源二', { is_system: true }),
    );
    const entry = await makeEntryFromMessages(st, [
        [0, '来源零', true],
        [1, '来源二', true],
    ], '1-1');
    const metadata = {
        apercus_memory: { schema: 1, epoch: 1, entries: [entry], excluded: [], config: config() },
    };
    const writerBox = makeWriter(st, () => metadata, { failAt: () => true });
    const hideCalls = [];
    const originalHide = st.hideChatMessageRange;
    st.hideChatMessageRange = async (start, end, unhide) => {
        hideCalls.push({ start, end, unhide });
        return originalHide(start, end, unhide);
    };
    const feature = Feature.createMemoryFeature({
        st: adapterFor(st),
        getMetadata: () => metadata,
        getExtensionSettings: () => ({}),
        metadataWriter: writerBox.metadataWriter,
        hooks: makeHooks(),
        currentModel: () => 'model-a',
    });

    const result = await feature.unhideEntry('1-1');
    assert.equal(result.ok, false);
    assert.equal(result.kind, 'metadata_write_failed');
    assert.equal(writerBox.calls.length, 1);
    assert.deepEqual(hideCalls, [], 'no floor side effect before metadata commits');
    assert.equal(st.chat[0].is_system, true);
    assert.equal(st.chat[1].is_system, true);
    assert.equal(metadata.apercus_memory.entries[0].status, 'ok');
    assert.equal(metadata.apercus_memory.entries[0].sources.every((source) => source.hiddenByMemory === true), true);
    assert.deepEqual(metadata.apercus_memory.excluded, []);
});

test('unhide commits stale and tombstones first, then stops without touching the new chat when the chat switches', async () => {
    const st = createStMock({ chatId: 'chat-unhide-switch' });
    st.chat.push(
        st.makeAssistantMessage('来源零', { is_system: true }),
        st.makeAssistantMessage('中间隐藏楼', { is_system: true }),
        st.makeAssistantMessage('来源二', { is_system: true }),
    );
    const entry = await makeEntryFromMessages(st, [
        [0, '来源零', true],
        [2, '来源二', true],
    ], '1-1');
    const metadata = {
        apercus_memory: { schema: 1, epoch: 1, entries: [entry], excluded: [], config: config() },
    };
    const writerBox = makeWriter(st, () => metadata);
    const hideCalls = [];
    let committedBeforeFirstHide = false;
    const originalHide = st.hideChatMessageRange;
    st.hideChatMessageRange = async (start, end, unhide) => {
        hideCalls.push({ start, end, unhide });
        committedBeforeFirstHide = metadata.apercus_memory.entries[0].status === 'stale'
            && metadata.apercus_memory.excluded.length === 2
            && metadata.apercus_memory.excluded.every((item) => item.messageid === 0 || item.messageid === 2);
        await originalHide(start, end, unhide);
        if (unhide === true && start === 0) {
            await st.switchChat({
                chatId: 'chat-unhide-switch-other',
                chat: [{ name: 'Assistant', role: 'assistant', is_user: false, is_system: true, mes: '新聊天楼层', extra: {} }],
                chatMetadata: { apercus_memory: { schema: 1, epoch: 1, entries: [], config: config() } },
            });
        }
    };
    const feature = Feature.createMemoryFeature({
        st: adapterFor(st),
        getMetadata: () => metadata,
        getExtensionSettings: () => ({}),
        metadataWriter: writerBox.metadataWriter,
        hooks: makeHooks(),
        currentModel: () => 'model-a',
    });
    const oldChat = st.chat;

    const result = await feature.unhideEntry('1-1');
    assert.equal(committedBeforeFirstHide, true, 'metadata is committed before the first hideRange');
    assert.equal(result.ok, false);
    assert.equal(result.kind, 'context_changed');
    assert.equal(result.committed, true);
    assert.equal(result.unresolved, true);
    assert.deepEqual(result.unresolvedIds, [0, 2], 'the in-flight range and remaining range stay unresolved');
    assert.deepEqual(hideCalls, [{ start: 0, end: 0, unhide: true }]);
    assert.equal(oldChat[0].is_system, false, 'completed old-chat range stays unhidden');
    assert.equal(oldChat[2].is_system, true, 'remaining old-chat range is untouched');
    assert.equal(st.chat[0].is_system, true, 'new chat floor is never touched');
    assert.equal(st.chatId, 'chat-unhide-switch-other');
    assert.equal(metadata.apercus_memory.entries[0].status, 'stale');
});

test('unhide rollback stops on a chat switch before the next rollback range or saveChat', async () => {
    const st = createStMock({ chatId: 'chat-unhide-rollback-switch' });
    st.chat.push(
        st.makeAssistantMessage('来源零', { is_system: true }),
        st.makeAssistantMessage('中间隐藏楼一', { is_system: true }),
        st.makeAssistantMessage('来源二', { is_system: true }),
        st.makeAssistantMessage('中间隐藏楼二', { is_system: true }),
        st.makeAssistantMessage('来源四', { is_system: true }),
    );
    const entry = await makeEntryFromMessages(st, [
        [0, '来源零', true],
        [2, '来源二', true],
        [4, '来源四', true],
    ], '1-1');
    const metadata = {
        apercus_memory: { schema: 1, epoch: 1, entries: [entry], excluded: [], config: config() },
    };
    const writerBox = makeWriter(st, () => metadata);
    const hideCalls = [];
    let switched = false;
    const originalHide = st.hideChatMessageRange;
    st.hideChatMessageRange = async (start, end, unhide) => {
        hideCalls.push({ start, end, unhide });
        if (unhide === true && start === 4) throw new Error('unhide_failed');
        await originalHide(start, end, unhide);
        if (unhide === false && start === 2 && !switched) {
            switched = true;
            await st.switchChat({
                chatId: 'chat-unhide-rollback-other',
                chat: [{ name: 'Assistant', role: 'assistant', is_user: false, is_system: true, mes: '新聊天楼层', extra: {} }],
                chatMetadata: { apercus_memory: { schema: 1, epoch: 1, entries: [], config: config() } },
            });
        }
    };
    const feature = Feature.createMemoryFeature({
        st: adapterFor(st),
        getMetadata: () => metadata,
        getExtensionSettings: () => ({}),
        metadataWriter: writerBox.metadataWriter,
        hooks: makeHooks(),
        currentModel: () => 'model-a',
    });
    const oldChat = st.chat;

    const result = await feature.unhideEntry('1-1');
    assert.equal(result.ok, false);
    assert.equal(result.kind, 'context_changed');
    assert.equal(result.committed, true);
    assert.equal(result.unresolved, true);
    assert.equal(result.stopped, true);
    assert.deepEqual(result.unhideFailedIds, [4]);
    assert.deepEqual(result.rolledBackIds, [2]);
    assert.deepEqual(result.rollbackFailedIds, [0]);
    assert.equal(
        hideCalls.some((call) => call.unhide === false && call.start === 0),
        false,
        'no further rollback range is attempted on the old chat after the switch',
    );
    assert.equal(oldChat[0].is_system, false, 'first completed range stayed unhidden');
    assert.equal(oldChat[2].is_system, true, 'rollback range completed before the switch');
    assert.equal(oldChat[4].is_system, true, 'failed range stays hidden');
    assert.equal(st.chat[0].is_system, true, 'new chat floor is never touched');
    assert.equal(st.chatId, 'chat-unhide-rollback-other');
    assert.equal(st.saveCount, 3, 'only the three original hideRange calls saved, no post-switch saveChat');
    assert.equal(metadata.apercus_memory.entries[0].status, 'stale');
    assert.equal(metadata.apercus_memory.excluded.length, 3);
    assert.equal(writerBox.calls.length, 1);
});

test('unhide rolls back completed ranges and restores the ok entry when a later range fails', async () => {
    const st = createStMock({ chatId: 'chat-unhide-partial-fail' });
    st.chat.push(
        st.makeAssistantMessage('来源零', { is_system: true }),
        st.makeAssistantMessage('中间隐藏楼', { is_system: true }),
        st.makeAssistantMessage('来源二', { is_system: true }),
    );
    const entry = await makeEntryFromMessages(st, [
        [0, '来源零', true],
        [2, '来源二', true],
    ], '1-1');
    const metadata = {
        apercus_memory: { schema: 1, epoch: 1, entries: [entry], excluded: [], config: config() },
    };
    const writerBox = makeWriter(st, () => metadata);
    const originalHide = st.hideChatMessageRange;
    st.hideChatMessageRange = async (start, end, unhide) => {
        if (unhide === true && start === 2) throw new Error('unhide_failed');
        await originalHide(start, end, unhide);
    };
    const feature = Feature.createMemoryFeature({
        st: adapterFor(st),
        getMetadata: () => metadata,
        getExtensionSettings: () => ({}),
        metadataWriter: writerBox.metadataWriter,
        hooks: makeHooks(),
        currentModel: () => 'model-a',
    });

    const result = await feature.unhideEntry('1-1');
    assert.equal(result.ok, false);
    assert.equal(result.kind, 'unhide_failed');
    assert.equal(result.committed, true);
    assert.equal(result.unresolved, false);
    assert.equal(result.restored, true);
    assert.deepEqual(result.unhideFailedIds, [2]);
    assert.deepEqual(result.rolledBackIds, [0]);
    assert.deepEqual(result.rollbackFailedIds, []);
    assert.equal(st.chat[0].is_system, true);
    assert.equal(st.chat[2].is_system, true);
    assert.equal(writerBox.calls.length, 2, 'stale+tombstone then restore original ok entry');
    assert.equal(metadata.apercus_memory.entries[0].status, 'ok');
    assert.equal(metadata.apercus_memory.entries[0].sources.every((source) => source.hiddenByMemory === true), true, 'restored entry keeps true flags');
    assert.deepEqual(metadata.apercus_memory.excluded, []);
});

test('reconcile reload classifies ±5 moved entries using the verified mapping coordinates', async () => {
    const st = createStMock({ chatId: 'chat-reload-moved-visible' });
    st.chat.push(
        st.makeAssistantMessage('旧坐标别的楼层', { is_system: false }),
        st.makeAssistantMessage('插件隐藏来源', { is_system: true }),
        st.makeAssistantMessage('中间占位', { is_system: false }),
        st.makeAssistantMessage('用户解隐来源', { is_system: false }),
    );
    const hiddenSource = await Identity.buildSourceIdentity({
        messageid: 0,
        text: '插件隐藏来源',
        isUser: false,
    });
    const userSource = await Identity.buildSourceIdentity({
        messageid: 0,
        text: '用户解隐来源',
        isUser: false,
    });
    const entry = {
        id: '1-1',
        batchId: 1,
        sources: [
            {
                messageid: 1,
                hash: hiddenSource.source.hash,
                role: 'assistant',
                hiddenByMemory: true,
            },
            {
                messageid: 0,
                hash: userSource.source.hash,
                role: 'assistant',
                hiddenByMemory: true,
            },
        ],
        rev: 1,
        s: '位移摘要',
        entities: [],
        status: 'ok',
    };
    const metadata = {
        apercus_memory: { schema: 1, epoch: 1, entries: [entry], excluded: [], config: config() },
    };
    const writerBox = makeWriter(st, () => metadata);
    const feature = Feature.createMemoryFeature({
        st: adapterFor(st),
        getMetadata: () => metadata,
        getExtensionSettings: () => ({}),
        metadataWriter: writerBox.metadataWriter,
        hooks: makeHooks(),
        currentModel: () => 'model-a',
    });

    const result = await feature.reconcileReload();
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.staleEntryIds.includes('1-1'), true);
    const stored = metadata.apercus_memory;
    assert.equal(stored.entries[0].status, 'stale');
    assert.equal(stored.entries[0].rev, 2);
    assert.deepEqual(stored.entries[0].sources.map((source) => source.messageid), [1, 0]);
    assert.equal(stored.entries[0].sources.every((source) => source.hiddenByMemory === false), true);
    assert.deepEqual(stored.excluded.map((item) => item.messageid).sort((a, b) => a - b), [1, 3]);
    assert.equal(
        stored.excluded.some((item) => item.messageid === 0),
        false,
        'tombstones use the moved mapping, not the recorded old coordinate',
    );
    assert.equal(st.chat[1].is_system, false, 'remaining plugin-hidden mapped floor is unhidden');
    assert.equal(st.chat[3].is_system, false, 'user-unhidden mapped floor stays visible');
    assert.equal(st.chat[0].is_system, false, 'old coordinate is never touched');
    assert.deepEqual(result.unhiddenIds, [1]);
    assert.equal(writerBox.calls.length, 1, 'metadata is committed once before unmapping side effects');
});

test('reconcile reload skips ±5 proposal visibility for stale entries and leaves manually hidden floors hidden', async () => {
    const st = createStMock({ chatId: 'chat-reload-stale-proposal' });
    st.chat.push(
        st.makeAssistantMessage('插入楼层一', { is_system: false }),
        st.makeAssistantMessage('插入楼层二', { is_system: false }),
        st.makeAssistantMessage('可见旧来源', { is_system: false }),
        st.makeAssistantMessage('用户手动隐藏旧来源', { is_system: true }),
    );
    const sourceA = await Identity.buildSourceIdentity({
        messageid: 0,
        text: '可见旧来源',
        isUser: false,
    });
    const sourceB = await Identity.buildSourceIdentity({
        messageid: 0,
        text: '用户手动隐藏旧来源',
        isUser: false,
    });
    const entry = {
        id: '1-1',
        batchId: 1,
        sources: [
            {
                messageid: 0,
                hash: sourceA.source.hash,
                role: 'assistant',
                hiddenByMemory: true,
            },
            {
                messageid: 1,
                hash: sourceB.source.hash,
                role: 'assistant',
                hiddenByMemory: true,
            },
        ],
        rev: 2,
        s: '已失效摘要',
        entities: [],
        status: 'stale',
    };
    const metadata = {
        apercus_memory: { schema: 1, epoch: 1, entries: [entry], excluded: [], config: config() },
    };
    const writerBox = makeWriter(st, () => metadata);
    const feature = Feature.createMemoryFeature({
        st: adapterFor(st),
        getMetadata: () => metadata,
        getExtensionSettings: () => ({}),
        metadataWriter: writerBox.metadataWriter,
        hooks: makeHooks(),
        currentModel: () => 'model-a',
    });

    const result = await feature.reconcileReload();
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.changed, false);
    assert.equal(st.chat[2].is_system, false, 'already-visible mapped floor is untouched');
    assert.equal(st.chat[3].is_system, true, 'user manually hidden mapped floor stays hidden');
    assert.equal(writerBox.calls.length, 0, 'stale proposal triggers no metadata write');
    const stored = metadata.apercus_memory;
    assert.equal(stored.entries[0].status, 'stale');
    assert.equal(stored.entries[0].rev, 2);
    assert.deepEqual(stored.entries[0].sources.map((source) => source.messageid), [0, 1]);
    assert.equal(
        stored.entries[0].sources.every((source) => source.hiddenByMemory === true),
        true,
    );
    assert.deepEqual(stored.excluded, []);
});

test('deletion rollback respects a reload-rebound tombstone when stale entry coordinates stay old', async () => {
    const st = createStMock({ chatId: 'chat-delete-rebound-tombstone' });
    st.chat.push(
        st.makeAssistantMessage('插入楼层一', { is_system: false }),
        st.makeAssistantMessage('插入楼层二', { is_system: false }),
        st.makeAssistantMessage('保留隐藏来源', { is_system: true }),
        st.makeAssistantMessage('触发删除回滚的来源', { is_system: true }),
    );
    const sourceA = await Identity.buildSourceIdentity({
        messageid: 0,
        text: '保留隐藏来源',
        isUser: false,
    });
    const sourceB = await Identity.buildSourceIdentity({
        messageid: 0,
        text: '触发删除回滚的来源',
        isUser: false,
    });
    const entry = {
        id: '1-1',
        batchId: 1,
        sources: [
            {
                messageid: 0,
                hash: sourceA.source.hash,
                role: 'assistant',
                hiddenByMemory: true,
            },
            {
                messageid: 1,
                hash: sourceB.source.hash,
                role: 'assistant',
                hiddenByMemory: true,
            },
        ],
        rev: 2,
        s: '旧摘要',
        entities: [],
        status: 'stale',
    };
    const metadata = {
        apercus_memory: {
            schema: 1,
            epoch: 1,
            entries: [entry],
            excluded: [
                { messageid: 0, hash: sourceA.source.hash, batchId: 1, at: 1 },
                { messageid: 1, hash: sourceB.source.hash, batchId: 1, at: 1 },
            ],
            config: config(),
        },
    };
    const writerBox = makeWriter(st, () => metadata);
    const feature = Feature.createMemoryFeature({
        st: adapterFor(st),
        getMetadata: () => metadata,
        getExtensionSettings: () => ({}),
        metadataWriter: writerBox.metadataWriter,
        hooks: makeHooks(),
        currentModel: () => 'model-a',
    });

    const reload = await feature.reconcileReload();
    assert.equal(reload.ok, true, JSON.stringify(reload));
    assert.deepEqual(
        metadata.apercus_memory.entries[0].sources.map((source) => source.messageid),
        [0, 1],
        'stale entry coordinates are not rewritten',
    );
    assert.deepEqual(
        metadata.apercus_memory.excluded.map((item) => item.messageid).sort((a, b) => a - b),
        [2, 3],
        'reload rebinds excluded tombstones to the shifted floors',
    );
    assert.equal(writerBox.calls.length, 1);

    const unhideCalls = [];
    const originalHide = st.hideChatMessageRange;
    st.hideChatMessageRange = async (start, end, unhide) => {
        if (unhide === true) unhideCalls.push({ start, end });
        return originalHide(start, end, unhide);
    };
    assert.equal(await st.deleteMessage(3), true);
    const deletion = await feature.providers.onMessagesDeleted();
    assert.equal(deletion.ok, true, JSON.stringify(deletion));
    assert.deepEqual(unhideCalls, [], 'rebound tombstone match skips rollback unhide');
    assert.equal(st.chat[2].is_system, true, 'surviving hidden floor is not unhidden');
    assert.deepEqual(metadata.apercus_memory.entries, []);
});

test('deletion rollback maps a pre-deletion tombstone when an earlier source is deleted', async () => {
    const st = createStMock({ chatId: 'chat-delete-map-tombstone' });
    st.chat.push(
        st.makeAssistantMessage('插入楼层一', { is_system: false }),
        st.makeAssistantMessage('插入楼层二', { is_system: false }),
        st.makeAssistantMessage('被删较早来源', { is_system: true }),
        st.makeAssistantMessage('幸存来源', { is_system: true }),
    );
    const sourceA = await Identity.buildSourceIdentity({
        messageid: 0,
        text: '被删较早来源',
        isUser: false,
    });
    const sourceB = await Identity.buildSourceIdentity({
        messageid: 0,
        text: '幸存来源',
        isUser: false,
    });
    const entry = {
        id: '1-1',
        batchId: 1,
        sources: [
            {
                messageid: 0,
                hash: sourceA.source.hash,
                role: 'assistant',
                hiddenByMemory: true,
            },
            {
                messageid: 1,
                hash: sourceB.source.hash,
                role: 'assistant',
                hiddenByMemory: true,
            },
        ],
        rev: 2,
        s: '旧摘要',
        entities: [],
        status: 'stale',
    };
    const metadata = {
        apercus_memory: {
            schema: 1,
            epoch: 1,
            entries: [entry],
            excluded: [
                { messageid: 0, hash: sourceA.source.hash, batchId: 1, at: 1 },
                { messageid: 1, hash: sourceB.source.hash, batchId: 1, at: 1 },
            ],
            config: config(),
        },
    };
    const writerBox = makeWriter(st, () => metadata);
    const feature = Feature.createMemoryFeature({
        st: adapterFor(st),
        getMetadata: () => metadata,
        getExtensionSettings: () => ({}),
        metadataWriter: writerBox.metadataWriter,
        hooks: makeHooks(),
        currentModel: () => 'model-a',
    });

    const reload = await feature.reconcileReload();
    assert.equal(reload.ok, true, JSON.stringify(reload));
    assert.deepEqual(
        metadata.apercus_memory.entries[0].sources.map((source) => source.messageid),
        [0, 1],
        'stale entry coordinates stay old after reload',
    );
    assert.deepEqual(
        metadata.apercus_memory.excluded.map((item) => item.messageid).sort((a, b) => a - b),
        [2, 3],
        'tombstones are rebound to the pre-deletion mapped coordinates',
    );

    const unhideCalls = [];
    const originalHide = st.hideChatMessageRange;
    st.hideChatMessageRange = async (start, end, unhide) => {
        if (unhide === true) unhideCalls.push({ start, end });
        return originalHide(start, end, unhide);
    };
    assert.equal(await st.deleteMessage(2), true);
    const deletion = await feature.providers.onMessagesDeleted();
    assert.equal(deletion.ok, true, JSON.stringify(deletion));
    assert.deepEqual(
        unhideCalls,
        [],
        'tombstone at pre-deletion 3 maps to post-deletion surviving floor 2',
    );
    assert.equal(st.chat[2].is_system, true, 'surviving hidden floor remains hidden');
    assert.deepEqual(metadata.apercus_memory.entries, []);
});

test('resummarize relocates stale old entry coordinates and never unhides the old coordinate', async () => {
    const st = createStMock({ chatId: 'chat-resummarize-moved' });
    st.chat.push(
        st.makeAssistantMessage('旧坐标现在的隐藏楼', { is_system: true }),
        st.makeAssistantMessage('中间占位', { is_system: false }),
        st.makeAssistantMessage('位移后的旧来源', { is_system: true }),
    );
    const oldSource = await Identity.buildSourceIdentity({
        messageid: 0,
        text: '位移后的旧来源',
        isUser: false,
    });
    const entry = {
        id: '1-1',
        batchId: 1,
        sources: [{
            messageid: 0,
            hash: oldSource.source.hash,
            role: 'assistant',
            hiddenByMemory: true,
        }],
        rev: 2,
        s: '旧摘要',
        entities: [],
        status: 'stale',
    };
    const metadata = {
        apercus_memory: { schema: 1, epoch: 1, entries: [entry], excluded: [], config: config() },
    };
    const hooks = makeHooks();
    const requestIds = [];
    hooks.requestChat = async (request) => {
        hooks.calls.chat.push({ request });
        const payload = JSON.parse(request.messages[1].content);
        requestIds.push(payload.messages.map((message) => message.messageid));
        return {
            ok: true,
            text: JSON.stringify([{
                messageids: payload.messages.map((message) => message.messageid),
                s: '位移重摘摘要',
                entities: [],
            }]),
        };
    };
    const writerBox = makeWriter(st, () => metadata);
    const feature = Feature.createMemoryFeature({
        st: adapterFor(st),
        getMetadata: () => metadata,
        getExtensionSettings: () => ({}),
        metadataWriter: writerBox.metadataWriter,
        hooks,
        currentModel: () => 'model-a',
    });

    const result = await feature.resummarizeBatch(1);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.deepEqual(requestIds, [[2]]);
    assert.equal(metadata.apercus_memory.entries.length, 1);
    assert.deepEqual(metadata.apercus_memory.entries[0].sources.map((source) => source.messageid), [2]);
    assert.equal(metadata.apercus_memory.entries[0].sources[0].hiddenByMemory, true);
    assert.equal(st.chat[0].is_system, true, 'old messageid is not unhidden');
    assert.equal(st.chat[2].is_system, true);
});

test('resummarize aborts and preserves old entries when stale coordinates cannot be uniquely relocated', async () => {
    const st = createStMock({ chatId: 'chat-resummarize-unlocatable' });
    for (let index = 0; index <= 6; index += 1) {
        const text = index === 6 ? '远处来源' : `占位楼层${index}`;
        st.chat.push(st.makeAssistantMessage(text, { is_system: index === 0 || index === 6 }));
    }
    const farSource = await Identity.buildSourceIdentity({
        messageid: 0,
        text: '远处来源',
        isUser: false,
    });
    const entry = {
        id: '1-1',
        batchId: 1,
        sources: [{
            messageid: 0,
            hash: farSource.source.hash,
            role: 'assistant',
            hiddenByMemory: true,
        }],
        rev: 2,
        s: '旧摘要',
        entities: [],
        status: 'stale',
    };
    const metadata = {
        apercus_memory: { schema: 1, epoch: 1, entries: [entry], excluded: [], config: config() },
    };
    const hooks = makeHooks();
    const writerBox = makeWriter(st, () => metadata);
    const feature = Feature.createMemoryFeature({
        st: adapterFor(st),
        getMetadata: () => metadata,
        getExtensionSettings: () => ({}),
        metadataWriter: writerBox.metadataWriter,
        hooks,
        currentModel: () => 'model-a',
    });

    const result = await feature.resummarizeBatch(1);
    assert.equal(result.ok, false);
    assert.equal(result.kind, 'coordinate_mismatch');
    assert.equal(hooks.calls.chat.length, 0, 'no model request when old coordinates cannot be relocated');
    assert.equal(writerBox.calls.length, 0);
    assert.equal(metadata.apercus_memory.entries.length, 1);
    assert.equal(metadata.apercus_memory.entries[0].status, 'stale');
    assert.equal(st.chat[6].is_system, true);
});

test('resummarize final write conflicts after the false entry is persisted and preserves concurrent edits', async () => {
    const st = createStMock({ chatId: 'chat-resummarize-conflict' });
    st.chat.push(st.makeAssistantMessage('原摘要来源', { is_system: true }));
    const entry = await makeEntryFromMessages(st, [[0, '原摘要来源', true]], '1-1');
    const metadata = {
        apercus_memory: { schema: 1, epoch: 1, entries: [entry], excluded: [], config: config() },
    };
    const hooks = makeHooks();
    hooks.requestChat = async (request) => {
        hooks.calls.chat.push({ request });
        const payload = JSON.parse(request.messages[1].content);
        return {
            ok: true,
            text: JSON.stringify([{
                messageids: payload.messages.map((message) => message.messageid),
                s: '新摘要',
                entities: [],
            }]),
        };
    };
    const writerBox = makeWriter(st, () => metadata);
    const originalHide = st.hideChatMessageRange;
    st.hideChatMessageRange = async (start, end, unhide) => {
        await originalHide(start, end, unhide);
        const oldLive = metadata.apercus_memory.entries.find((item) => item.id === '1-1');
        if (oldLive) oldLive.s = '重摘期间并发编辑';
    };
    const feature = Feature.createMemoryFeature({
        st: adapterFor(st),
        getMetadata: () => metadata,
        getExtensionSettings: () => ({}),
        metadataWriter: writerBox.metadataWriter,
        hooks,
        currentModel: () => 'model-a',
    });

    const result = await feature.resummarizeBatch(1);
    assert.equal(result.ok, false);
    assert.equal(result.kind, 'metadata_conflict');
    assert.equal(result.conflict, true);
    assert.equal(writerBox.calls.length, 1, 'only the false entry prepersist was sent');
    const oldAfter = metadata.apercus_memory.entries.find((item) => item.id === '1-1');
    assert.ok(oldAfter, 'old entry is retained after final conflict');
    assert.equal(oldAfter.s, '重摘期间并发编辑');
    assert.equal(oldAfter.status, 'ok');
    const falseEntry = metadata.apercus_memory.entries.find((item) => item.batchId === 2);
    assert.ok(falseEntry, 'persisted false entry remains');
    assert.equal(falseEntry.sources.every((source) => source.hiddenByMemory === false), true);
    assert.equal(st.chat[0].is_system, true);
});

test('failure retry final write conflicts after the false entry is persisted and keeps the concurrent edit', async () => {
    const st = createStMock({ chatId: 'chat-retry-failure-conflict' });
    st.chat.push(st.makeAssistantMessage('失败楼层', { is_system: false }));
    const identity = await Identity.buildSourceIdentity({
        messageid: 0,
        text: '失败楼层',
        isUser: false,
    });
    const hash = identity.source.hash;
    const staleEntry = {
        id: '1-1',
        batchId: 1,
        sources: [{ messageid: 0, hash, role: 'assistant', hiddenByMemory: false }],
        rev: 1,
        s: '待重摘旧摘要',
        entities: [],
        status: 'stale',
    };
    const metadata = {
        apercus_memory: {
            schema: 1,
            epoch: 1,
            entries: [staleEntry],
            failures: [{
                id: 'auto-1-100',
                kind: 'request_failed',
                messageids: [0],
                hashes: [hash],
                at: 100,
            }],
            config: config(),
        },
    };
    const hooks = makeHooks();
    hooks.requestChat = async (request) => {
        hooks.calls.chat.push({ request });
        const payload = JSON.parse(request.messages[1].content);
        return {
            ok: true,
            text: JSON.stringify([{
                messageids: payload.messages.map((message) => message.messageid),
                s: '失败重试摘要',
                entities: [],
            }]),
        };
    };
    const writerBox = makeWriter(st, () => metadata);
    const originalHide = st.hideChatMessageRange;
    st.hideChatMessageRange = async (start, end, unhide) => {
        await originalHide(start, end, unhide);
        const live = metadata.apercus_memory.entries.find((item) => item.id === '1-1');
        if (live) live.s = '重试期间并发编辑';
    };
    const feature = Feature.createMemoryFeature({
        st: adapterFor(st),
        getMetadata: () => metadata,
        getExtensionSettings: () => ({}),
        metadataWriter: writerBox.metadataWriter,
        hooks,
        currentModel: () => 'model-a',
    });

    const result = await feature.retryFailure('auto-1-100');
    assert.equal(result.ok, false);
    assert.equal(result.kind, 'metadata_conflict');
    assert.equal(result.conflict, true);
    assert.equal(writerBox.calls.length, 1, 'only the false entry prepersist was sent');
    const live = metadata.apercus_memory.entries.find((item) => item.id === '1-1');
    assert.equal(live.s, '重试期间并发编辑');
    assert.equal(live.status, 'ok');
    assert.equal(live.sources[0].hiddenByMemory, false);
    assert.equal(metadata.apercus_memory.failures.length, 0);
    assert.equal(st.chat[0].is_system, true);
});

test('retry hide mixed entry hides only false visible sources, preserves true flags, and clears matching tombstones', async () => {
    const st = createStMock({ chatId: 'chat-retry-hide-mixed' });
    st.chat.push(
        st.makeAssistantMessage('已插件隐藏来源', { is_system: true }),
        st.makeAssistantMessage('待重试隐藏来源', { is_system: false }),
    );
    const entry = await makeEntryFromMessages(st, [
        [0, '已插件隐藏来源', true],
        [1, '待重试隐藏来源', false],
    ], '1-1');
    entry.s = '原摘要';
    entry.entities = [{ name: 'Alice', type: 'character' }];
    const metadata = {
        apercus_memory: {
            schema: 1,
            epoch: 1,
            entries: [entry],
            excluded: [
                { messageid: 1, hash: entry.sources[1].hash, batchId: 1, at: 1 },
                { messageid: 9, hash: 'unrelated-hash', batchId: 1, at: 2 },
            ],
            config: config(),
        },
    };
    const hooks = makeHooks();
    const writerBox = makeWriter(st, () => metadata);
    const hideCalls = [];
    const originalHide = st.hideChatMessageRange;
    st.hideChatMessageRange = async (start, end, unhide) => {
        hideCalls.push({ start, end, unhide });
        return originalHide(start, end, unhide);
    };
    const feature = Feature.createMemoryFeature({
        st: adapterFor(st),
        getMetadata: () => metadata,
        getExtensionSettings: () => ({}),
        metadataWriter: writerBox.metadataWriter,
        hooks,
        currentModel: () => 'model-a',
    });

    const result = await feature.retryHideEntry('1-1');
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(writerBox.calls.length, 2);
    assert.equal(hooks.calls.chat.length, 0, 'retry hide never calls the summary model');
    assert.deepEqual(hideCalls, [{ start: 1, end: 1, unhide: false }]);
    assert.equal(st.chat[0].is_system, true, 'existing true source is not hidden again');
    assert.equal(st.chat[1].is_system, true);
    const stored = metadata.apercus_memory.entries[0];
    assert.equal(stored.sources[0].hiddenByMemory, true, 'existing true flag is preserved');
    assert.equal(stored.sources[1].hiddenByMemory, true);
    assert.equal(stored.rev, 1);
    assert.equal(stored.s, '原摘要');
    assert.deepEqual(stored.entities, [{ name: 'Alice', type: 'character' }]);
    assert.deepEqual(metadata.apercus_memory.excluded.map((item) => item.messageid), [9]);
});

test('retry hide mixed failure retains the persisted mixed entry and true flags', async () => {
    const st = createStMock({ chatId: 'chat-retry-hide-mixed-fail' });
    st.chat.push(
        st.makeAssistantMessage('已插件隐藏来源', { is_system: true }),
        st.makeAssistantMessage('待重试隐藏来源', { is_system: false }),
    );
    const entry = await makeEntryFromMessages(st, [
        [0, '已插件隐藏来源', true],
        [1, '待重试隐藏来源', false],
    ], '1-1');
    const metadata = {
        apercus_memory: { schema: 1, epoch: 1, entries: [entry], excluded: [], config: config() },
    };
    const hooks = makeHooks();
    const writerBox = makeWriter(st, () => metadata);
    st.hideChatMessageRange = async () => { throw new Error('hide_failed'); };
    const feature = Feature.createMemoryFeature({
        st: adapterFor(st),
        getMetadata: () => metadata,
        getExtensionSettings: () => ({}),
        metadataWriter: writerBox.metadataWriter,
        hooks,
        currentModel: () => 'model-a',
    });

    const result = await feature.retryHideEntry('1-1');
    assert.equal(result.ok, false);
    assert.equal(result.kind, 'hide_failed');
    assert.equal(result.persisted, true);
    assert.deepEqual(result.unresolvedSources, [1]);
    assert.equal(writerBox.calls.length, 1, 'mixed entry was persisted before the attempted hide');
    assert.equal(hooks.calls.chat.length, 0);
    assert.equal(st.chat[0].is_system, true);
    assert.equal(st.chat[1].is_system, false);
    const stored = metadata.apercus_memory.entries[0];
    assert.equal(stored.sources[0].hiddenByMemory, true);
    assert.equal(stored.sources[1].hiddenByMemory, false);
    assert.equal(stored.status, 'ok');
});

test('retry hide final write merges concurrent s/entities when the entry rev is unchanged', async () => {
    const st = createStMock({ chatId: 'chat-retry-hide-merge' });
    st.chat.push(st.makeAssistantMessage('待隐藏楼层', { is_system: false }));
    const entry = await makeEntryFromMessages(st, [[0, '待隐藏楼层', false]], '1-1');
    const metadata = {
        apercus_memory: { schema: 1, epoch: 1, entries: [entry], excluded: [], config: config() },
    };
    let writerCalls = 0;
    const metadataWriter = async (operation) => {
        writerCalls += 1;
        const draft = { apercus_memory: structuredClone(metadata.apercus_memory) };
        const result = await operation.apply(draft, {});
        if (!result || result.ok === false) {
            return {
                ok: false,
                applied: false,
                reason: result && result.reason ? result.reason : 'apply_failed',
                value: result,
            };
        }
        metadata.apercus_memory = structuredClone(draft.apercus_memory);
        return { ok: true, applied: true, value: result };
    };
    const originalHide = st.hideChatMessageRange;
    st.hideChatMessageRange = async (start, end, unhide) => {
        await originalHide(start, end, unhide);
        metadata.apercus_memory.entries[0].s = '并发编辑摘要';
        metadata.apercus_memory.entries[0].entities = [{ name: 'Concurrent', type: 'character' }];
    };
    const feature = Feature.createMemoryFeature({
        st: adapterFor(st),
        getMetadata: () => metadata,
        getExtensionSettings: () => ({}),
        metadataWriter,
        hooks: makeHooks(),
        currentModel: () => 'model-a',
    });

    const result = await feature.retryHideEntry('1-1');
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(writerCalls, 2);
    const stored = metadata.apercus_memory.entries[0];
    assert.equal(stored.s, '并发编辑摘要');
    assert.deepEqual(stored.entities, [{ name: 'Concurrent', type: 'character' }]);
    assert.equal(stored.sources[0].hiddenByMemory, true);
    assert.equal(stored.rev, 1);
});

test('retry hide rejects a mixed entry when a hiddenByMemory:true source is visible', async () => {
    const st = createStMock({ chatId: 'chat-retry-hide-true-visible' });
    st.chat.push(
        st.makeAssistantMessage('被原生解隐的 true 来源', { is_system: false }),
        st.makeAssistantMessage('仍可见 false 来源', { is_system: false }),
    );
    const entry = await makeEntryFromMessages(st, [
        [0, '被原生解隐的 true 来源', true],
        [1, '仍可见 false 来源', false],
    ], '1-1');
    const metadata = {
        apercus_memory: { schema: 1, epoch: 1, entries: [entry], excluded: [], config: config() },
    };
    const hooks = makeHooks();
    const writerBox = makeWriter(st, () => metadata);
    const hideCalls = [];
    const originalHide = st.hideChatMessageRange;
    st.hideChatMessageRange = async (start, end, unhide) => {
        hideCalls.push({ start, end, unhide });
        return originalHide(start, end, unhide);
    };
    const feature = Feature.createMemoryFeature({
        st: adapterFor(st),
        getMetadata: () => metadata,
        getExtensionSettings: () => ({}),
        metadataWriter: writerBox.metadataWriter,
        hooks,
        currentModel: () => 'model-a',
    });

    const result = await feature.retryHideEntry('1-1');
    assert.equal(result.ok, false);
    assert.equal(result.kind, 'not_eligible');
    assert.equal(result.reason, 'hidden_flag_mismatch');
    assert.equal(result.persisted, false);
    assert.equal(writerBox.calls.length, 0, 'no metadata write before eligibility fails closed');
    assert.equal(hooks.calls.chat.length, 0);
    assert.deepEqual(hideCalls, [], 'no floor is hidden when a true-flag source is visible');
    assert.equal(st.chat[0].is_system, false);
    assert.equal(st.chat[1].is_system, false);
    const stored = metadata.apercus_memory.entries[0];
    assert.equal(stored.sources[0].hiddenByMemory, true);
    assert.equal(stored.sources[1].hiddenByMemory, false);
    assert.equal(stored.status, 'ok');
});

test('retry hide fails closed if a true-flag source becomes visible during the hide pass', async () => {
    const st = createStMock({ chatId: 'chat-retry-hide-true-race' });
    st.chat.push(
        st.makeAssistantMessage('被原生解隐的 true 来源', { is_system: true }),
        st.makeAssistantMessage('仍可见 false 来源', { is_system: false }),
    );
    const entry = await makeEntryFromMessages(st, [
        [0, '被原生解隐的 true 来源', true],
        [1, '仍可见 false 来源', false],
    ], '1-1');
    const metadata = {
        apercus_memory: { schema: 1, epoch: 1, entries: [entry], excluded: [], config: config() },
    };
    const writerBox = makeWriter(st, () => metadata);
    const originalHide = st.hideChatMessageRange;
    st.hideChatMessageRange = async (start, end, unhide) => {
        await originalHide(start, end, unhide);
        if (unhide === false && start === 1) st.chat[0].is_system = false;
    };
    const feature = Feature.createMemoryFeature({
        st: adapterFor(st),
        getMetadata: () => metadata,
        getExtensionSettings: () => ({}),
        metadataWriter: writerBox.metadataWriter,
        hooks: makeHooks(),
        currentModel: () => 'model-a',
    });

    const result = await feature.retryHideEntry('1-1');
    assert.equal(result.ok, false);
    assert.equal(result.kind, 'not_eligible');
    assert.equal(result.reason, 'hidden_flag_mismatch');
    assert.equal(result.persisted, true);
    assert.equal(writerBox.calls.length, 1);
    assert.equal(metadata.apercus_memory.entries[0].sources[0].hiddenByMemory, true);
    assert.equal(metadata.apercus_memory.entries[0].sources[1].hiddenByMemory, false);
});

test('retry hide final apply rejects a changed entry rev and does not overwrite the edit', async () => {
    const st = createStMock({ chatId: 'chat-retry-hide-rev-conflict' });
    st.chat.push(st.makeAssistantMessage('待隐藏楼层', { is_system: false }));
    const entry = await makeEntryFromMessages(st, [[0, '待隐藏楼层', false]], '1-1');
    const metadata = {
        apercus_memory: { schema: 1, epoch: 1, entries: [entry], excluded: [], config: config() },
    };
    let writerCalls = 0;
    const metadataWriter = async (operation) => {
        writerCalls += 1;
        const draft = { apercus_memory: structuredClone(metadata.apercus_memory) };
        const result = await operation.apply(draft, {});
        if (!result || result.ok === false) {
            return {
                ok: false,
                applied: false,
                reason: result && result.reason ? result.reason : 'apply_failed',
                value: result,
            };
        }
        metadata.apercus_memory = structuredClone(draft.apercus_memory);
        return { ok: true, applied: true, value: result };
    };
    const originalHide = st.hideChatMessageRange;
    st.hideChatMessageRange = async (start, end, unhide) => {
        await originalHide(start, end, unhide);
        metadata.apercus_memory.entries[0].s = '并发编辑摘要';
        metadata.apercus_memory.entries[0].rev = 2;
    };
    const feature = Feature.createMemoryFeature({
        st: adapterFor(st),
        getMetadata: () => metadata,
        getExtensionSettings: () => ({}),
        metadataWriter,
        hooks: makeHooks(),
        currentModel: () => 'model-a',
    });

    const result = await feature.retryHideEntry('1-1');
    assert.equal(result.ok, false);
    assert.equal(result.kind, 'metadata_conflict');
    assert.equal(result.conflict, true);
    assert.equal(result.persisted, true);
    assert.equal(writerCalls, 2, 'prepersist succeeded, final apply was rejected before commit');
    const stored = metadata.apercus_memory.entries[0];
    assert.equal(stored.s, '并发编辑摘要');
    assert.equal(stored.rev, 2);
    assert.equal(stored.sources[0].hiddenByMemory, false);
    assert.equal(st.chat[0].is_system, true, 'the floor was hidden before the metadata conflict was reported');
});

test('invalidateSearchingRecall converts a persisted searching recall to empty+consumed through the writer', async () => {
    const st = createStMock({ chatId: 'chat-recall-refresh' });
    st.chat.push(st.makeAssistantMessage('楼层', { is_system: false }));
    const metadata = {
        apercus_memory: {
            schema: 1,
            epoch: 3,
            entries: [],
            recall: {
                status: 'searching',
                requestId: 'r-refresh',
                epoch: 3,
                matches: [],
                consumed: false,
            },
            config: config(),
        },
    };
    const writerBox = makeWriter(st, () => metadata);
    const feature = Feature.createMemoryFeature({
        st: adapterFor(st),
        getMetadata: () => metadata,
        getExtensionSettings: () => ({}),
        metadataWriter: writerBox.metadataWriter,
        hooks: makeHooks(),
        currentModel: () => 'model-a',
    });

    const result = await feature.invalidateSearchingRecall();
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.changed, true);
    assert.equal(writerBox.calls.length, 1);
    const stored = metadata.apercus_memory;
    assert.equal(stored.epoch, 3, 'refresh recovery does not bump the epoch');
    assert.equal(stored.recall.status, 'empty');
    assert.equal(stored.recall.consumed, true);
    assert.deepEqual(stored.recall.matches, []);
    assert.equal(stored.recall.requestId, 'r-refresh');

    const second = await feature.invalidateSearchingRecall();
    assert.equal(second.ok, true);
    assert.equal(second.changed, false);
    assert.equal(writerBox.calls.length, 1, 'the recovery pass is idempotent');
});

test('failed unhide restores the ok entry so deletion rollback still unhides the surviving hidden floor', async () => {
    const st = createStMock({ chatId: 'chat-unhide-delete-rollback' });
    st.chat.push(
        st.makeAssistantMessage('保留隐藏来源', { is_system: true }),
        st.makeAssistantMessage('中间可见楼层', { is_system: false }),
        st.makeAssistantMessage('触发删除回滚的来源', { is_system: true }),
    );
    const entry = await makeEntryFromMessages(st, [
        [0, '保留隐藏来源', true],
        [2, '触发删除回滚的来源', true],
    ], '1-1');
    const metadata = {
        apercus_memory: { schema: 1, epoch: 1, entries: [entry], excluded: [], config: config() },
    };
    const writerBox = makeWriter(st, () => metadata);
    const originalHide = st.hideChatMessageRange;
    st.hideChatMessageRange = async (start, end, unhide) => {
        if (unhide === true && start === 2) throw new Error('unhide_failed');
        await originalHide(start, end, unhide);
    };
    const feature = Feature.createMemoryFeature({
        st: adapterFor(st),
        getMetadata: () => metadata,
        getExtensionSettings: () => ({}),
        metadataWriter: writerBox.metadataWriter,
        hooks: makeHooks(),
        currentModel: () => 'model-a',
    });

    const unhide = await feature.unhideEntry('1-1');
    assert.equal(unhide.ok, false);
    assert.equal(unhide.kind, 'unhide_failed');
    assert.equal(unhide.restored, true);
    assert.equal(st.chat[0].is_system, true);
    assert.equal(st.chat[2].is_system, true);
    assert.equal(metadata.apercus_memory.entries[0].status, 'ok');
    assert.equal(
        metadata.apercus_memory.entries[0].sources.every((source) => source.hiddenByMemory === true),
        true,
        'failed unhide must not clear recorded hidden flags',
    );
    assert.deepEqual(metadata.apercus_memory.excluded, []);

    st.hideChatMessageRange = originalHide;
    assert.equal(await st.deleteMessage(2), true);
    const deletion = await feature.providers.onMessagesDeleted();
    assert.equal(deletion.ok, true, JSON.stringify(deletion));
    assert.equal(st.chat.length, 2);
    assert.equal(
        st.chat[0].is_system,
        false,
        'deletion rollback finds and unhides the surviving floor via its preserved true flag',
    );
    assert.deepEqual(metadata.apercus_memory.entries, []);
});
