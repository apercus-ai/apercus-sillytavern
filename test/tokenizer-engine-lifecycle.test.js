'use strict';

const { after, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { pathToFileURL } = require('node:url');
const path = require('node:path');

const TOKEN_DIR = path.join(__dirname, '..', 'ui', 'token');

let engine = null;

after(() => {
    if (engine) engine.dispose();
});

test('a failed first load is retried and the first successful engine is reused in the same realm', async () => {
    const E = await import(pathToFileURL(path.join(TOKEN_DIR, 'tokenizer-engine.mjs')).href);

    let failedLoaderCalls = 0;
    const missing = Object.assign(new Error('missing asset'), {
        code: 'tokenizer_asset_unavailable',
    });
    await assert.rejects(
        () => E.loadTokenizerEngine({
            loadAsset: async () => {
                failedLoaderCalls += 1;
                throw missing;
            },
        }),
        (error) => error === missing || error.code === 'tokenizer_asset_unavailable',
    );
    assert.equal(failedLoaderCalls, 1);

    const loadedPaths = [];
    const loadAsset = async (relative) => {
        loadedPaths.push(relative);
        return fs.readFileSync(path.join(TOKEN_DIR, relative));
    };
    const [first, second] = await Promise.all([
        E.loadTokenizerEngine({ loadAsset }),
        E.loadTokenizerEngine({
            loadAsset: async () => {
                throw new Error('the second load must reuse the shared engine');
            },
        }),
    ]);
    assert.strictEqual(first, second);
    assert.strictEqual(await E.loadTokenizerEngine(), first);
    assert.deepEqual(loadedPaths, [
        './vendor/tiktoken/tiktoken_bg.wasm',
        './vendor/tiktoken/o200k_base.json',
    ]);
    assert.equal(first.countText('hello world'), 2);
    assert.equal(first.countText('汉'), 1);
    engine = first;
});
