'use strict';

const { after, before, test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const { pathToFileURL } = require('node:url');
const path = require('node:path');

const TOKEN_DIR = path.join(__dirname, '..', 'ui', 'token');
const VENDOR_DIR = path.join(TOKEN_DIR, 'vendor', 'tiktoken');

let M;
let E;
let W;
let engine;

before(async () => {
    M = await import(pathToFileURL(path.join(TOKEN_DIR, 'model-assets.mjs')).href);
    E = await import(pathToFileURL(path.join(TOKEN_DIR, 'tokenizer-engine.mjs')).href);
    W = await import(pathToFileURL(path.join(TOKEN_DIR, 'tokenizer-worker.mjs')).href);
    engine = await E.loadTokenizerEngine({
        loadAsset: async (relative) => fs.readFileSync(path.join(TOKEN_DIR, relative)),
    });
});

after(() => {
    if (engine) engine.dispose();
});

function sha256(bytes) {
    return crypto.createHash('sha256').update(bytes).digest('hex');
}

test('vendored asset manifest matches files, sizes, checksums and the MIT license', () => {
    const manifestPath = path.join(VENDOR_DIR, 'ASSETS.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    assert.equal(manifest.package, '@dqbd/tiktoken');
    assert.equal(manifest.version, '1.0.22');
    assert.equal(manifest.license, 'MIT');
    assert.equal(manifest.encoding, 'o200k_base');
    assert.equal(manifest.licenseFile, 'LICENSE');

    for (const [name, entry] of Object.entries(manifest.files)) {
        const bytes = fs.readFileSync(path.join(VENDOR_DIR, name));
        assert.equal(bytes.length, entry.bytes, name);
        assert.equal(sha256(bytes), entry.sha256, name);
    }
    assert.equal(manifest.files['tiktoken_bg.wasm'].sha256, M.TOKENIZER_ASSET_SHA256.wasm);
    assert.equal(manifest.files['tiktoken_bg.mjs'].sha256, M.TOKENIZER_ASSET_SHA256.glue);
    assert.equal(manifest.files['o200k_base.json'].sha256, M.TOKENIZER_ASSET_SHA256.encoder);
    assert.equal(manifest.files['model_to_encoding.json'].sha256, M.TOKENIZER_ASSET_SHA256.modelMap);

    const license = fs.readFileSync(path.join(VENDOR_DIR, 'LICENSE'), 'utf8');
    assert.match(license, /^MIT License/);
    assert.match(license, /Permission is hereby granted/);
    assert.match(license, /Copyright \(c\) 2022 OpenAI, Shantanu Jain/);
    assert.equal(fs.existsSync(path.join(TOKEN_DIR, 'vendor', 'tiktoken', 'tiktoken_bg.wasm')), true);
    for (const file of ['tiktoken_bg.mjs', 'o200k_base.json', 'model_to_encoding.json']) {
        assert.equal(fs.existsSync(path.join(VENDOR_DIR, file)), true, file);
    }
});

test('model assets pin one four-key encoding and mirror the official model_to_encoding map', () => {
    assert.deepEqual(M.LOCAL_TOKENIZER, {
        id: 'o200k_base',
        family: 'tiktoken',
        encoding: 'o200k_base',
        version: '1',
    });
    assert.equal(Object.isFrozen(M.LOCAL_TOKENIZER), true);
    assert.equal(M.TOKENIZER_ASSET_FILES.encoder, './vendor/tiktoken/o200k_base.json');

    const modelMap = JSON.parse(fs.readFileSync(path.join(VENDOR_DIR, 'model_to_encoding.json'), 'utf8'));
    const expectedO200k = Object.entries(modelMap)
        .filter(([, encoding]) => encoding === 'o200k_base')
        .map(([model]) => model)
        .sort();
    assert.deepEqual([...M.OFFICIAL_O200K_MODELS].sort(), expectedO200k);
    assert.equal(new Set(M.OFFICIAL_O200K_MODELS).size, M.OFFICIAL_O200K_MODELS.length);

    for (const model of ['gpt-4o', 'gpt-4o-mini', 'o1', 'o3-mini', 'gpt-4.1']) {
        assert.equal(M.isConfirmedO200kModel(model), true, model);
        const resolved = M.resolveModelTokenizer(model);
        assert.equal(resolved.confirmed, true);
        assert.deepEqual(resolved.tokenizer, M.LOCAL_TOKENIZER);
    }
    // cl100k_base / non-o200k models are not confirmed for this asset.
    for (const model of ['gpt-4', 'gpt-3.5-turbo', 'text-embedding-3-small', 'unknown-model', '', null, 7]) {
        assert.equal(M.isConfirmedO200kModel(model), false, String(model));
        const resolved = M.resolveModelTokenizer(model);
        assert.equal(resolved.confirmed, false);
        assert.deepEqual(resolved.tokenizer, M.LOCAL_TOKENIZER);
    }
    assert.equal(M.sameTokenizer({ ...M.LOCAL_TOKENIZER }, M.LOCAL_TOKENIZER), true);
    assert.equal(M.sameTokenizer({ ...M.LOCAL_TOKENIZER, version: '2' }, M.LOCAL_TOKENIZER), false);
    assert.equal(M.isLocalTokenizer({ ...M.LOCAL_TOKENIZER }), true);
    assert.equal(M.isLocalTokenizer({ ...M.LOCAL_TOKENIZER, extra: 1 }), false);
    assert.equal(M.tokenizerHasExactKeys({ ...M.LOCAL_TOKENIZER }), true);
    assert.equal(M.tokenizerHasExactKeys({ ...M.LOCAL_TOKENIZER, extra: 1 }), false);
});

test('tokenizer engine loads the vendored wasm/ranks and produces o200k_base fixtures', () => {
    assert.equal(engine.tokenizer, M.LOCAL_TOKENIZER);
    assert.equal(engine.countText(''), 0);
    assert.equal(engine.countText('hello world'), 2);
    assert.equal(engine.countText('汉'), 1);
    assert.equal(engine.countText('The quick brown fox jumps over the lazy dog.'), 10);
    assert.deepEqual(engine.encode('hello world'), [24912, 2375]);
    assert.deepEqual(engine.countTexts(['hello world', '', 'a']), [2, 0, 1]);
    assert.throws(() => engine.countText(5), TypeError);
    assert.throws(() => engine.countTexts('x'), TypeError);
});

test('tokenizer engine fails closed on corrupt assets or checksum mismatch', async () => {
    // Use a fresh engine module realm: the shared engine in this process is
    // already loaded, and these failures all fail before wasm instantiation.
    const FreshE = await import(
        `${pathToFileURL(path.join(TOKEN_DIR, 'tokenizer-engine.mjs')).href}?corrupt=${Date.now()}`
    );
    await assert.rejects(
        () => FreshE.loadTokenizerEngine({
            verifyChecksums: false,
            loadAsset: async (relative) => {
                if (relative.endsWith('.json')) return Buffer.from('{"pat_str":1}');
                return fs.readFileSync(path.join(TOKEN_DIR, relative));
            },
        }),
        (error) => error.code === 'tokenizer_asset_invalid',
    );

    await assert.rejects(
        () => FreshE.loadTokenizerEngine({
            loadAsset: async (relative) => {
                const bytes = fs.readFileSync(path.join(TOKEN_DIR, relative));
                if (relative.endsWith('.json')) {
                    const copy = Buffer.from(bytes);
                    copy[0] = copy[0] === 0x7b ? 0x5b : 0x7b;
                    return copy;
                }
                return bytes;
            },
        }),
        (error) => error.code === 'tokenizer_asset_checksum_mismatch',
    );

    await assert.rejects(
        () => FreshE.loadTokenizerEngine({
            loadAsset: async () => {
                throw new Error('missing asset');
            },
        }),
    );
    assert.equal(engine.countText('hello world'), 2);
});

test('repeated load in the same realm returns the shared engine without reloading assets', async () => {
    let loaderCalls = 0;
    const again = await E.loadTokenizerEngine({
        verifyChecksums: false,
        loadAsset: async () => {
            loaderCalls += 1;
            throw new Error('assets must not be reloaded');
        },
    });
    assert.strictEqual(again, engine);
    assert.equal(loaderCalls, 0);
    assert.equal(again.countText('hello world'), 2);
});

test('tokenizer worker handler serves count messages without leaking text', async () => {
    const handler = W.createTokenizerWorkerHandler({
        createEngine: async () => ({
            countTexts: (texts) => texts.map((text) => text.length),
            dispose: () => {},
        }),
    });
    assert.deepEqual(
        await handler.handleMessage({ id: 1, type: 'count', texts: ['abc', ''] }),
        { id: 1, ok: true, counts: [3, 0] },
    );
    assert.deepEqual(
        await handler.handleMessage({ id: 2, type: 'other', texts: [] }),
        { id: 2, ok: false, reason: 'input_invalid' },
    );
    assert.deepEqual(
        await handler.handleMessage({ id: 3, type: 'count', texts: [1] }),
        { id: 3, ok: false, reason: 'input_invalid' },
    );

    const failing = W.createTokenizerWorkerHandler({
        createEngine: async () => {
            const error = new Error('broken');
            error.code = 'tokenizer_wasm_failed';
            throw error;
        },
    });
    assert.deepEqual(
        await failing.handleMessage({ id: 4, type: 'count', texts: ['x'] }),
        { id: 4, ok: false, reason: 'tokenizer_wasm_failed' },
    );
    assert.deepEqual(
        await failing.handleMessage({ id: 5, type: 'count', texts: ['x'] }),
        { id: 5, ok: false, reason: 'tokenizer_wasm_failed' },
    );
    handler.dispose();
    failing.dispose();
});

test('worker tokenizer client speaks the count protocol and fails closed on error', async () => {
    const listeners = new Map();
    let terminated = false;
    const fakeWorker = {
        addEventListener(type, handler) {
            if (!listeners.has(type)) listeners.set(type, []);
            listeners.get(type).push(handler);
        },
        postMessage(message) {
            const reply = message.texts.includes('fail')
                ? { id: message.id, ok: false, reason: 'tokenizer_unavailable' }
                : { id: message.id, ok: true, counts: message.texts.map((text) => text.length) };
            setImmediate(() => {
                for (const handler of listeners.get('message') || []) handler({ data: reply });
            });
        },
        terminate() {
            terminated = true;
        },
    };
    let factoryCalls = 0;
    const client = E.createWorkerTokenizer({
        workerFactory: () => {
            factoryCalls += 1;
            return fakeWorker;
        },
    });
    assert.equal(client.tokenizer, M.LOCAL_TOKENIZER);
    assert.deepEqual(await client.countTexts(['abc', '']), { ok: true, counts: [3, 0] });
    assert.deepEqual(await client.countTexts(['fail']), { ok: false, reason: 'tokenizer_unavailable' });
    // Non-initialization failures keep the existing worker alive.
    assert.deepEqual(await client.countTexts(['x']), { ok: true, counts: [1] });
    assert.equal(factoryCalls, 1);
    assert.equal(terminated, false);
    assert.deepEqual(await client.countTexts('not-array'), { ok: false, reason: 'input_invalid' });
    client.dispose();
    assert.equal(terminated, true);

    const noWorker = E.createWorkerTokenizer();
    const unavailable = await noWorker.countTexts(['x']);
    assert.equal(unavailable.ok, false);
    assert.equal(unavailable.reason, 'tokenizer_unavailable');
});

test('worker tokenizer client terminates and rebuilds after fatal initialization failures', async () => {
    for (const initReason of ['tokenizer_init_failed', 'tokenizer_wasm_failed']) {
        const workers = [];
        const factory = () => {
            const index = workers.length;
            const listeners = new Map();
            const worker = {
                terminated: false,
                addEventListener(type, handler) {
                    if (!listeners.has(type)) listeners.set(type, []);
                    listeners.get(type).push(handler);
                },
                postMessage(message) {
                    const reply = index === 0
                        ? { id: message.id, ok: false, reason: initReason }
                        : { id: message.id, ok: true, counts: message.texts.map((text) => text.length) };
                    setImmediate(() => {
                        for (const handler of listeners.get('message') || []) handler({ data: reply });
                    });
                },
                terminate() {
                    worker.terminated = true;
                },
            };
            workers.push(worker);
            return worker;
        };
        const client = E.createWorkerTokenizer({ workerFactory: factory });
        assert.deepEqual(
            await client.countTexts(['a']),
            { ok: false, reason: initReason },
            initReason,
        );
        assert.equal(workers.length, 1, initReason);
        assert.equal(workers[0].terminated, true, initReason);

        // The next call creates a fresh worker realm instead of reusing the
        // initializer-failed worker.
        assert.deepEqual(
            await client.countTexts(['ab']),
            { ok: true, counts: [2] },
            initReason,
        );
        assert.equal(workers.length, 2, initReason);
        assert.equal(workers[1].terminated, false, initReason);
        client.dispose();
        assert.equal(workers[1].terminated, true, initReason);
    }
});
