'use strict';

const { before, test } = require('node:test');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const path = require('node:path');
const { createStMock } = require('./helpers/st-mock.js');

let Feature;
let MS;
let Identity;

before(async () => {
    Feature = await import(pathToFileURL(path.join(__dirname, '..', 'ui', 'memory', 'feature.mjs')).href);
    MS = await import(pathToFileURL(path.join(__dirname, '..', 'ui', 'memory', 'memory-store.mjs')).href);
    Identity = await import(pathToFileURL(path.join(__dirname, '..', 'ui', 'memory', 'source-identity.mjs')).href);
});

async function settle() {
    for (let index = 0; index < 20; index += 1) await new Promise((resolve) => setImmediate(resolve));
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

function makeHooks(options = {}) {
    const calls = { count: [], chat: [] };
    const estimator = {
        countMessageTokens: async (messages, opts) => ({
            status: 'ok',
            model: opts.model,
            counts: new Map(messages.map((message) => [message.messageid, 10])),
            total: messages.length * 10,
            accuracy: options.messageAccuracy || 'exact',
            scope: 'message_text',
            countedBy: 'gateway',
            tokenizer: { id: 't', family: 'f', encoding: 'e', version: 'v' },
        }),
        countRequestTokens: async (request, opts) => {
            calls.count.push({ request, opts });
            if (options.countUnavailable) return { status: 'unavailable', reason: 'count_unsupported' };
            return {
                status: 'ok',
                model: opts.model,
                total: 100,
                accuracy: 'exact',
                scope: 'request',
                countedBy: 'gateway',
                tokenizer: { id: 't', family: 'f', encoding: 'e', version: 'v' },
            };
        },
        estimateVisibleStoryTokens: async () => ({ status: 'unavailable', reason: 'scope_unavailable' }),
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
        saveMetadata: async () => {},
        hooks,
        currentModel: () => 'model-a',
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

    const built = await feature.providers.buildRecallBlock({
        chat: st.chat,
        recall,
        epoch: 1,
    });
    assert.equal(typeof built.block, 'string');
    assert.match(built.block, /旧事件正文/);
    assert.match(built.block, /以下是更早剧情的参考内容/);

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
        saveMetadata: async () => {},
        hooks,
        currentModel: () => 'model-a',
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
