'use strict';

const { before, test } = require('node:test');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const path = require('node:path');
const { createStMock } = require('./helpers/st-mock.js');

let B;
let Cache;
let Last;
let V;
let Tags;

before(async () => {
    B = await import(pathToFileURL(path.join(__dirname, '..', 'ui', 'token', 'budget.mjs')).href);
    Cache = await import(pathToFileURL(path.join(__dirname, '..', 'ui', 'token', 'count-cache.mjs')).href);
    Last = await import(pathToFileURL(path.join(__dirname, '..', 'ui', 'token', 'last-request.mjs')).href);
    V = await import(pathToFileURL(path.join(__dirname, '..', 'ui', 'memory', 'visibility.mjs')).href);
    Tags = await import(pathToFileURL(path.join(__dirname, '..', 'ui', 'memory', 'tag-codec.mjs')).href);
});

const modelId = 'gpt-4o';
const tokenizer = {
    id: 'o200k_base',
    family: 'tiktoken',
    encoding: 'o200k_base',
    version: '1',
};
const identity = {
    chatId: 'chat-token',
    modelId,
    catalogRevision: 'catalog-1',
    epoch: 1,
    requestSeq: 'req-1',
    structureKey: 'chat-normal-v1',
};

function countCanonicalText(text) {
    return Array.from(Tags.stripRecallTags(text)).length;
}

test('prompt-ready snapshot uses cached exact message counts and derives fixedTokens', async () => {
    const st = createStMock({ chatId: 'chat-token' });
    const cache = Cache.createMessageCountCache();
    const store = Last.createLastRequestStore();
    const observed = [];
    let cacheHits = 0;

    async function countMessage(message) {
        const keyResult = await Cache.buildMessageCountCacheKey({
            modelId,
            tokenizer,
            text: message.mes,
            scope: 'visible_story',
        });
        assert.equal(keyResult.ok, true);
        const cached = cache.get(keyResult.key);
        if (cached) {
            cacheHits += 1;
            return cached.count;
        }
        const count = countCanonicalText(message.mes);
        assert.deepEqual(cache.set(keyResult.key, { count, accuracy: 'exact' }), { ok: true });
        return count;
    }

    st.eventSource.on(st.eventTypes.CHAT_COMPLETION_PROMPT_READY, async () => {
        const visible = V.filterVisibleStoryMessages(st.chat).messages;
        let historyTokens = 0;
        for (const message of visible) historyTokens += await countMessage(message);

        const recallTokens = 1200;
        const fixedTokens = 14000;
        const saved = store.set({
            chatId: 'chat-token',
            modelId,
            catalogRevision: 'catalog-1',
            epoch: 1,
            requestSeq: 'req-1',
            structureKey: 'chat-normal-v1',
            source: 'actual',
            totalInputTokens: fixedTokens + historyTokens + recallTokens,
            historyTokens,
            recallTokens,
            accuracy: 'exact',
            countedBy: 'gateway',
            tokenizer,
        });
        assert.equal(saved.ok, true);
        observed.push({ historyTokens, snapshot: saved.snapshot });
    });

    await st.generate({ type: 'normal', userText: '你好', replyText: '回复' });

    assert.equal(observed.length, 1);
    assert.equal(observed[0].historyTokens, 2);
    assert.equal(observed[0].snapshot.fixedTokens, 14000);
    assert.equal(store.get(identity).historyTokens, 2);
    assert.equal(store.get(identity).fixedTokens, 14000);

    // Next request estimate adds current visible history, reserve and draft.
    const nextHistory = countCanonicalText('你好') + countCanonicalText('回复');
    const estimate = B.estimateNextRequest({
        fixedTokens: store.get(identity).fixedTokens,
        historyTokens: nextHistory,
        recallReserve: 3000,
        draftTokens: 512,
    });
    assert.equal(estimate.ok, true);
    assert.equal(estimate.total, 17516);
    assert.equal(estimate.roundedTotal, 17408);
    assert.equal(estimate.breakdown.fixedTokens, 14000);
    assert.equal(cache.size, 1); // prompt-ready counted only the user message
    assert.equal(cacheHits, 0);

    // A new generation reuses the cached user message count and counts the reply.
    await st.generate({ type: 'normal', userText: '你好', replyText: '回复' });
    assert.equal(observed.length, 2);
    assert.equal(observed[1].historyTokens, 6);
    assert.equal(cacheHits, 2);
    assert.equal(cache.size, 2);
});

test('message count cache reuses keys across recall tags and invalidates with encoding or scope', async () => {
    const plainKey = await Cache.buildMessageCountCacheKey({
        modelId,
        tokenizer,
        text: '同一段正文',
        scope: 'visible_story',
    });
    const taggedKey = await Cache.buildMessageCountCacheKey({
        modelId,
        tokenizer,
        text: '同一段正文<!--apercus-recall-->',
        scope: 'visible_story',
    });
    assert.equal(plainKey.key, taggedKey.key);

    const otherEncoding = await Cache.buildMessageCountCacheKey({
        modelId,
        tokenizer: { ...tokenizer, encoding: 'cl100k_base' },
        text: '同一段正文',
        scope: 'visible_story',
    });
    assert.notEqual(plainKey.key, otherEncoding.key);

    // Model and tokenizer identity fields stay out of the key; callers clear
    // the whole cache when model/tokenizer changes.
    const otherVersion = await Cache.buildMessageCountCacheKey({
        modelId: 'other-model',
        tokenizer: { ...tokenizer, version: '2027-01' },
        text: '同一段正文',
        scope: 'visible_story',
    });
    assert.equal(plainKey.key, otherVersion.key);

    const cache = Cache.createMessageCountCache();
    cache.set(plainKey.key, { count: 5, accuracy: 'exact' });
    assert.deepEqual(cache.get(taggedKey.key), { count: 5, accuracy: 'exact' });
    assert.equal(cache.get(otherEncoding.key), null);
});

test('last request snapshot invalidates on chat switch, model, catalog and request shape', async () => {
    const store = Last.createLastRequestStore();
    assert.equal(store.set({
        chatId: 'chat-token',
        modelId,
        catalogRevision: 'catalog-1',
        epoch: 1,
        requestSeq: 'req-1',
        structureKey: 'chat-normal-v1',
        source: 'actual',
        totalInputTokens: 5000,
        historyTokens: 1000,
        recallTokens: 500,
        accuracy: 'exact',
        countedBy: 'gateway',
        tokenizer,
    }).ok, true);
    assert.equal(store.get(identity).fixedTokens, 3500);

    assert.equal(store.get({ ...identity, chatId: 'chat-2' }), null);
    assert.equal(store.get(identity), null);

    store.set({
        chatId: 'chat-token',
        modelId,
        catalogRevision: 'catalog-1',
        epoch: 1,
        requestSeq: 'req-1',
        structureKey: 'chat-normal-v1',
        source: 'actual',
        totalInputTokens: 5000,
        historyTokens: 1000,
        recallTokens: 500,
        accuracy: 'exact',
        countedBy: 'gateway',
        tokenizer,
    });
    assert.equal(Last.isLastRequestSnapshotValid(store.get(identity), {
        ...identity,
        modelId: 'other-model',
    }).reason, 'model_changed');
    assert.equal(Last.isLastRequestSnapshotValid(store.get(identity), {
        ...identity,
        catalogRevision: 'catalog-2',
    }).reason, 'catalog_changed');
    assert.equal(Last.isLastRequestSnapshotValid(store.get(identity), {
        ...identity,
        structureKey: 'swipe-v1',
    }).reason, 'structure_changed');
});
