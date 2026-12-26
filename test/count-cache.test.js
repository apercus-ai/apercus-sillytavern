'use strict';

const { before, test } = require('node:test');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const path = require('node:path');

let C;

before(async () => {
    C = await import(pathToFileURL(path.join(__dirname, '..', 'ui', 'token', 'count-cache.mjs')).href);
});

const base = {
    modelId: 'gpt-x',
    tokenizer: { id: 'o200k', family: 'openai', encoding: 'o200k_base', version: '2025-01' },
    text: '正文<!--apercus-recall-->',
    scope: 'visible_story',
};

test('cache key is stable and strips recall tags before hashing', async () => {
    const first = await C.buildMessageCountCacheKey(base);
    const second = await C.buildMessageCountCacheKey({
        ...base,
        text: '正文',
    });
    assert.equal(first.ok, true);
    assert.equal(first.key, second.key);
    assert.equal(first.key.includes('正文'), false);
});

test('cache key changes when model, tokenizer, family, encoding, version or scope changes', async () => {
    const baseKey = (await C.buildMessageCountCacheKey(base)).key;
    const variants = [
        { ...base, modelId: 'other-model' },
        { ...base, tokenizer: { ...base.tokenizer, id: 'other-tokenizer' } },
        { ...base, tokenizer: { ...base.tokenizer, family: 'other-family' } },
        { ...base, tokenizer: { ...base.tokenizer, encoding: 'other-encoding' } },
        { ...base, tokenizer: { ...base.tokenizer, version: '2025-02' } },
        { ...base, scope: 'injected' },
        { ...base, text: '另一段正文' },
    ];
    for (const variant of variants) {
        const result = await C.buildMessageCountCacheKey(variant);
        assert.equal(result.ok, true);
        assert.notEqual(result.key, baseKey);
    }
});

test('cache key rejects unknown tokenizer version and invalid inputs', async () => {
    assert.equal((await C.buildMessageCountCacheKey({
        ...base,
        tokenizer: { ...base.tokenizer, version: '' },
    })).reason, 'tokenizer_version_unknown');
    assert.equal((await C.buildMessageCountCacheKey({
        ...base,
        tokenizer: { ...base.tokenizer, version: undefined },
    })).reason, 'tokenizer_version_unknown');
    assert.equal((await C.buildMessageCountCacheKey({ ...base, modelId: '' })).ok, false);
    assert.equal((await C.buildMessageCountCacheKey({ ...base, tokenizer: null })).ok, false);
    assert.equal((await C.buildMessageCountCacheKey({ ...base, text: 1 })).ok, false);
});

test('cache stores metadata-only counts and rejects extra content fields', async () => {
    const cache = C.createMessageCountCache();
    const key = (await C.buildMessageCountCacheKey(base)).key;
    assert.equal(cache.size, 0);
    assert.equal(cache.get(key), null);

    assert.deepEqual(cache.set(key, { count: 12, accuracy: 'exact' }), { ok: true });
    assert.deepEqual(cache.get(key), { count: 12, accuracy: 'exact' });
    assert.equal(cache.size, 1);

    assert.equal(cache.set(key, { count: 12, text: '正文' }).ok, false);
    assert.equal(cache.set(key, { count: -1 }).ok, false);
    assert.equal(cache.set(key, { count: 1.5 }).ok, false);
    assert.equal(cache.set(key, { count: 1, accuracy: 'guess' }).ok, false);
    assert.equal(cache.set('', { count: 1 }).ok, false);

    const got = cache.get(key);
    got.count = 999;
    assert.equal(cache.get(key).count, 12);

    cache.clear();
    assert.equal(cache.size, 0);
    assert.equal(cache.get(key), null);
});

test('cache evicts the oldest entry once the entry cap is reached', async () => {
    const cache = C.createMessageCountCache();
    for (let index = 0; index <= 2000; index += 1) {
        assert.equal(cache.set(`k${index}`, { count: index }).ok, true);
    }
    assert.equal(cache.size, 2000);
    assert.equal(cache.get('k0'), null);
    assert.deepEqual(cache.get('k2000'), { count: 2000 });
});
