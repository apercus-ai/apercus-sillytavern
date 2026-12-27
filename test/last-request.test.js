'use strict';

const { before, test } = require('node:test');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const path = require('node:path');

let B;
let L;

before(async () => {
    B = await import(pathToFileURL(path.join(__dirname, '..', 'ui', 'token', 'budget.mjs')).href);
    L = await import(pathToFileURL(path.join(__dirname, '..', 'ui', 'token', 'last-request.mjs')).href);
});

const base = {
    chatId: 'chat-1',
    modelId: 'gpt-x',
    catalogRevision: 'catalog-7',
    structureKey: 'chat-normal-v1',
    totalInputTokens: 42000,
    historyTokens: 25000,
    recallTokens: 3000,
    accuracy: 'exact',
    countedBy: 'gateway',
    tokenizer: { id: 'o200k', family: 'openai', encoding: 'o200k_base', version: '2025-01' },
};

const identity = {
    chatId: 'chat-1',
    modelId: 'gpt-x',
    catalogRevision: 'catalog-7',
    structureKey: 'chat-normal-v1',
};

test('deriveFixedTokens subtracts history and recall and fails closed when negative', () => {
    assert.deepEqual(
        B.deriveFixedTokens({ totalInputTokens: 42000, historyTokens: 25000, recallTokens: 3000 }),
        { ok: true, fixedTokens: 14000 },
    );
    assert.equal(B.deriveFixedTokens({
        totalInputTokens: 100,
        historyTokens: 90,
        recallTokens: 20,
    }).reason, 'fixed_negative');
    assert.equal(B.deriveFixedTokens({
        totalInputTokens: 100,
        historyTokens: -1,
        recallTokens: 0,
    }).ok, false);
});

test('createLastRequestSnapshot derives fixed tokens and stores metadata only', () => {
    const created = L.createLastRequestSnapshot(base);
    assert.equal(created.ok, true);
    assert.equal(created.snapshot.fixedTokens, 14000);
    assert.equal(created.snapshot.chatId, 'chat-1');
    assert.equal(Object.isFrozen(created.snapshot), true);
    assert.equal(Object.isFrozen(created.snapshot.tokenizer), true);
    assert.equal(JSON.stringify(created.snapshot).includes('totalInputTokens'), true);
});

test('createLastRequestSnapshot rejects raw request fields and invalid metadata', () => {
    assert.equal(L.createLastRequestSnapshot({ ...base, request: { messages: [] } }).reason, 'unexpected_fields');
    assert.equal(L.createLastRequestSnapshot({ ...base, fixedTokens: 14000 }).reason, 'unexpected_fields');
    assert.equal(L.createLastRequestSnapshot({ ...base, chatId: '' }).ok, false);
    assert.equal(L.createLastRequestSnapshot({
        ...base,
        tokenizer: { ...base.tokenizer, extra: 1 },
    }).ok, false);
    assert.equal(L.createLastRequestSnapshot({ ...base, accuracy: 'guessed' }).ok, false);
    assert.equal(L.createLastRequestSnapshot({ ...base, countedBy: 'local' }).ok, false);
    assert.equal(L.createLastRequestSnapshot({
        ...base,
        totalInputTokens: 100,
        historyTokens: 90,
        recallTokens: 20,
    }).ok, false);
});

test('last request snapshot invalidation detects chat, model, catalog and structure changes', () => {
    const snapshot = L.createLastRequestSnapshot(base).snapshot;
    assert.deepEqual(L.isLastRequestSnapshotValid(snapshot, identity), { ok: true });
    assert.equal(L.isLastRequestSnapshotValid(snapshot, { ...identity, chatId: 'chat-2' }).reason, 'chat_changed');
    assert.equal(L.isLastRequestSnapshotValid(snapshot, { ...identity, modelId: 'other' }).reason, 'model_changed');
    assert.equal(L.isLastRequestSnapshotValid(snapshot, { ...identity, catalogRevision: 'catalog-8' }).reason, 'catalog_changed');
    assert.equal(L.isLastRequestSnapshotValid(snapshot, { ...identity, structureKey: 'swipe-v1' }).reason, 'structure_changed');
    assert.equal(L.isLastRequestSnapshotValid(snapshot, { ...identity, chatId: 1 }).ok, false);
});

test('last request store returns null and clears after identity change', () => {
    const store = L.createLastRequestStore();
    assert.equal(store.get(identity), null);
    assert.equal(store.set(base).ok, true);
    assert.equal(store.get(identity).fixedTokens, 14000);

    assert.equal(store.get({ ...identity, modelId: 'other' }), null);
    assert.equal(store.get(identity), null);

    store.set(base);
    store.clear();
    assert.equal(store.get(identity), null);
    assert.equal(store.set({ ...base, accuracy: 'bad' }).ok, false);
});
