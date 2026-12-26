'use strict';

const { before, test } = require('node:test');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const path = require('node:path');

let B;
let L;
let M;

before(async () => {
    const url = (name) => pathToFileURL(path.join(__dirname, '..', 'ui', 'token', name)).href;
    B = await import(url('budget.mjs'));
    L = await import(url('last-request.mjs'));
    M = await import(url('model-assets.mjs'));
});

const LOCAL = Object.freeze({
    id: 'o200k_base',
    family: 'tiktoken',
    encoding: 'o200k_base',
    version: '1',
});

const base = {
    chatId: 'chat-1',
    modelId: 'gpt-4o',
    catalogRevision: 'catalog-7',
    epoch: 3,
    requestSeq: 'req-12',
    structureKey: 'chat-normal-v1',
    source: 'actual',
    totalInputTokens: 42000,
    historyTokens: 25000,
    recallTokens: 3000,
    accuracy: 'exact',
    countedBy: 'gateway',
    tokenizer: { ...LOCAL },
};

const identity = {
    chatId: 'chat-1',
    modelId: 'gpt-4o',
    catalogRevision: 'catalog-7',
    epoch: 3,
    requestSeq: 'req-12',
    structureKey: 'chat-normal-v1',
};

test('deriveFixedTokens accepts only the legal actual×local pairing', () => {
    assert.deepEqual(
        B.deriveFixedTokens({
            totalInputTokens: 42000,
            historyTokens: 25000,
            recallTokens: 3000,
            source: 'actual',
            historySource: 'local',
            tokenizer: { ...LOCAL },
            modelId: 'gpt-4o',
        }),
        { ok: true, fixedTokens: 14000 },
    );
    assert.equal(B.deriveFixedTokens({
        totalInputTokens: 100,
        historyTokens: 90,
        recallTokens: 20,
        source: 'actual',
        historySource: 'local',
        tokenizer: { ...LOCAL },
        modelId: 'gpt-4o',
    }).reason, 'fixed_negative');
    assert.equal(B.deriveFixedTokens({
        totalInputTokens: 100,
        historyTokens: -1,
        recallTokens: 0,
        source: 'actual',
        historySource: 'local',
        tokenizer: { ...LOCAL },
        modelId: 'gpt-4o',
    }).ok, false);

    const legal = {
        totalInputTokens: 100,
        historyTokens: 10,
        recallTokens: 5,
        source: 'actual',
        historySource: 'local',
        tokenizer: { ...LOCAL },
        modelId: 'gpt-4o',
    };
    for (const [override, reason] of [
        [{ source: 'gateway' }, 'source_invalid'],
        [{ source: 'local' }, 'source_invalid'],
        [{ historySource: 'gateway' }, 'history_source_invalid'],
        [{ historySource: undefined }, 'history_source_invalid'],
        [{ tokenizer: { ...LOCAL, version: '2' } }, 'tokenizer_invalid'],
        [{ tokenizer: null }, 'tokenizer_invalid'],
        [{ modelId: 'model-a' }, 'model_unverified'],
        [{ modelId: '' }, 'model_unverified'],
    ]) {
        assert.deepEqual(
            B.deriveFixedTokens({ ...legal, ...override }),
            { ok: false, reason },
            JSON.stringify(override),
        );
    }
});

test('createLastRequestSnapshot derives fixed tokens and stores metadata only', () => {
    const created = L.createLastRequestSnapshot(base);
    assert.equal(created.ok, true);
    assert.equal(created.snapshot.fixedTokens, 14000);
    assert.equal(created.snapshot.chatId, 'chat-1');
    assert.equal(created.snapshot.epoch, 3);
    assert.equal(created.snapshot.requestSeq, 'req-12');
    assert.equal(created.snapshot.source, 'actual');
    assert.equal(created.snapshot.accuracy, 'exact');
    assert.equal(Object.isFrozen(created.snapshot), true);
    assert.equal(Object.isFrozen(created.snapshot.tokenizer), true);
    assert.deepEqual(created.snapshot.tokenizer, LOCAL);
    assert.equal(JSON.stringify(created.snapshot).includes('totalInputTokens'), true);
    assert.equal(JSON.stringify(created.snapshot).includes('request text'), false);

    // countedBy is optional for an actual usage anchor.
    const noCountedBy = { ...base };
    delete noCountedBy.countedBy;
    const created2 = L.createLastRequestSnapshot(noCountedBy);
    assert.equal(created2.ok, true);
    assert.equal(Object.hasOwn(created2.snapshot, 'countedBy'), false);
});

test('createLastRequestSnapshot rejects raw request fields and invalid metadata fail-closed', () => {
    assert.equal(L.createLastRequestSnapshot({ ...base, request: { messages: [] } }).reason, 'unexpected_fields');
    assert.equal(L.createLastRequestSnapshot({ ...base, fixedTokens: 14000 }).reason, 'unexpected_fields');
    assert.equal(L.createLastRequestSnapshot({ ...base, chatId: '' }).ok, false);
    assert.equal(L.createLastRequestSnapshot({ ...base, epoch: undefined }).reason, 'epoch_invalid');
    assert.equal(L.createLastRequestSnapshot({ ...base, epoch: -1 }).reason, 'epoch_invalid');
    assert.equal(L.createLastRequestSnapshot({ ...base, requestSeq: undefined }).reason, 'requestSeq_invalid');
    assert.equal(L.createLastRequestSnapshot({ ...base, requestSeq: '' }).reason, 'requestSeq_invalid');
    assert.equal(L.createLastRequestSnapshot({ ...base, source: undefined }).reason, 'source_invalid');
    assert.equal(L.createLastRequestSnapshot({ ...base, source: 'gateway' }).reason, 'source_invalid');
    assert.equal(L.createLastRequestSnapshot({ ...base, accuracy: 'approx' }).reason, 'accuracy_invalid');
    assert.equal(L.createLastRequestSnapshot({ ...base, countedBy: 'local' }).reason, 'countedBy_invalid');
    assert.equal(L.createLastRequestSnapshot({ ...base, historySource: 'gateway' }).reason, 'history_source_invalid');
    assert.equal(L.createLastRequestSnapshot({
        ...base,
        tokenizer: { ...LOCAL, extra: 1 },
    }).reason, 'tokenizer_invalid');
    assert.equal(L.createLastRequestSnapshot({
        ...base,
        tokenizer: { ...LOCAL, version: '2' },
    }).reason, 'tokenizer_invalid');
    assert.equal(L.createLastRequestSnapshot({
        ...base,
        modelId: 'model-a',
    }).reason, 'model_unverified');
    assert.equal(L.createLastRequestSnapshot({
        ...base,
        totalInputTokens: 100,
        historyTokens: 90,
        recallTokens: 20,
    }).reason, 'fixed_negative');
});

test('last request snapshot invalidation detects chat, model, catalog, epoch, requestSeq and structure changes', () => {
    const snapshot = L.createLastRequestSnapshot(base).snapshot;
    assert.deepEqual(L.isLastRequestSnapshotValid(snapshot, identity), { ok: true });
    assert.equal(L.isLastRequestSnapshotValid(snapshot, { ...identity, chatId: 'chat-2' }).reason, 'chat_changed');
    assert.equal(L.isLastRequestSnapshotValid(snapshot, { ...identity, modelId: 'other' }).reason, 'model_changed');
    assert.equal(L.isLastRequestSnapshotValid(snapshot, { ...identity, catalogRevision: 'catalog-8' }).reason, 'catalog_changed');
    assert.equal(L.isLastRequestSnapshotValid(snapshot, { ...identity, epoch: 4 }).reason, 'epoch_changed');
    assert.equal(L.isLastRequestSnapshotValid(snapshot, { ...identity, requestSeq: 'req-13' }).reason, 'request_seq_changed');
    assert.equal(L.isLastRequestSnapshotValid(snapshot, { ...identity, structureKey: 'swipe-v1' }).reason, 'structure_changed');
    assert.equal(L.isLastRequestSnapshotValid(snapshot, { ...identity, source: 'gateway' }).reason, 'source_changed');
    assert.equal(L.isLastRequestSnapshotValid(snapshot, {
        ...identity,
        tokenizer: { ...LOCAL, version: '2' },
    }).reason, 'tokenizer_changed');
    assert.equal(L.isLastRequestSnapshotValid(snapshot, { ...identity, chatId: 1 }).ok, false);
    assert.equal(L.isLastRequestSnapshotValid(snapshot, { ...identity, epoch: undefined }).reason, 'identity_invalid');
    assert.equal(L.isLastRequestSnapshotValid(snapshot, { ...identity, requestSeq: undefined }).reason, 'identity_invalid');
});

test('last request store returns null and clears after identity change', () => {
    const store = L.createLastRequestStore();
    assert.equal(store.get(identity), null);
    assert.equal(store.getCurrent(), null);
    assert.equal(store.set(base).ok, true);
    assert.equal(store.get(identity).fixedTokens, 14000);
    assert.equal(store.getCurrent().fixedTokens, 14000);

    assert.equal(store.get({ ...identity, epoch: 4 }), null);
    assert.equal(store.get(identity), null);
    assert.equal(store.getCurrent(), null);

    store.set(base);
    store.clear();
    assert.equal(store.get(identity), null);
    assert.equal(store.set({ ...base, accuracy: 'bad' }).ok, false);
});
