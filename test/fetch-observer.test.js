'use strict';

const { before, test } = require('node:test');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const path = require('node:path');

let O;
let LOCAL;

before(async () => {
    O = await import(pathToFileURL(path.join(__dirname, '..', 'ui', 'token', 'fetch-observer.mjs')).href);
    const M = await import(pathToFileURL(path.join(__dirname, '..', 'ui', 'token', 'model-assets.mjs')).href);
    LOCAL = M.LOCAL_TOKENIZER;
});

const URL_PATH = '/api/backends/chat-completions/generate';
const CUSTOM_URL = 'https://api.apercus.ai/v1';

function identity(overrides) {
    return { chatId: 'chat-1', modelId: 'gpt-4o', epoch: 1, catalogRevision: 'cat-1', ...(overrides || {}) };
}

function generateData(overrides) {
    return {
        type: 'normal',
        chat_completion_source: 'custom',
        custom_url: CUSTOM_URL,
        model: 'gpt-4o',
        messages: [{ role: 'user', content: 'hello' }],
        ...(overrides || {}),
    };
}

function apercus(overrides) {
    return {
        usage: { input_tokens: 120, output_tokens: 30, cached_tokens: 5 },
        model: 'gpt-4o',
        source: 'actual',
        accuracy: 'exact',
        scope: 'request',
        tokenizer: { ...LOCAL },
        ...(overrides || {}),
    };
}

function jsonResponse(value, options = {}) {
    const body = typeof value === 'string' ? value : JSON.stringify(value);
    return new Response(body, {
        status: options.status || 200,
        headers: { 'content-type': options.contentType || 'application/json' },
    });
}

function sseResponse(frames, options = {}) {
    const encoder = new TextEncoder();
    const stream = new ReadableStream({
        start(controller) {
            for (const frame of frames) controller.enqueue(encoder.encode(frame));
            controller.close();
        },
    });
    return new Response(stream, {
        status: 200,
        headers: options.headers === undefined
            ? { 'content-type': 'text/event-stream; charset=utf-8' }
            : options.headers,
    });
}

async function settle() {
    for (let index = 0; index < 10; index += 1) await new Promise((resolve) => setImmediate(resolve));
}

function setup(options = {}) {
    const savedGlobalFetch = globalThis.fetch;
    const calls = [];
    const usages = [];
    const paired = [];
    const cloneCalls = { count: 0 };
    let currentIdentity = options.identity || identity();
    const responseFactory = options.responseFactory || (() => jsonResponse({ choices: [], apercus: apercus() }));
    const fetchImpl = (...args) => {
        calls.push(args);
        if (options.fetchImpl) return options.fetchImpl(...args);
        return Promise.resolve(responseFactory(...args));
    };
    const observer = O.createFetchObserver({
        fetchImpl,
        getIdentity: () => (typeof options.identityFn === 'function'
            ? options.identityFn(currentIdentity)
            : currentIdentity),
        onUsage: (event) => usages.push(event),
        onRequestPaired: (event) => paired.push(event),
    });
    observer.install();
    return {
        observer, calls, usages, paired, cloneCalls,
        setIdentity(next) { currentIdentity = next; },
        restore() {
            observer.uninstall();
            globalThis.fetch = savedGlobalFetch;
        },
    };
}

function arm(observer, settingsOverrides, type = 'normal', dryRun = false) {
    observer.onGenerationStarted(type, {}, dryRun);
    return observer.onSettingsReady(generateData(settingsOverrides));
}

function targetInit(bodyOverride, initOverride) {
    const body = bodyOverride === undefined ? JSON.stringify(generateData()) : bodyOverride;
    return { method: 'POST', body, ...(initOverride || {}) };
}

test('strict JSON parser rejects duplicate keys and trailing content', () => {
    assert.equal(O.parseStrictJson('{"a":1}').ok, true);
    const dup = O.parseStrictJson('{"a":1,"a":2}');
    assert.equal(dup.ok, false);
    assert.equal(dup.reason, 'json_duplicate_key');
    const nestedDup = O.parseStrictJson('{"x":{"a":1,"a":1}}');
    assert.equal(nestedDup.ok, false);
    assert.equal(O.parseStrictJson('{"a":1} trailing').ok, false);
});

test('generation type and dry-run gate arms and disarms the permit', () => {
    for (const type of O.GENERATION_TYPES) {
        const env = setup();
        try {
            assert.equal(arm(env.observer, { type }, type), true, type);
            assert.equal(env.observer.getState().permit.requestSeq, 1);
            assert.equal(arm(env.observer, { type }, type, true), false, `${type} dryRun`);
            assert.equal(env.observer.getState().permit, null);
            assert.equal(env.paired.length, 0);
            assert.equal(env.usages.length, 0);
        } finally {
            env.restore();
        }
    }
    const env = setup();
    try {
        const { observer } = env;
        observer.onGenerationStarted('normal', {}, false);
        assert.equal(observer.getState().armed.type, 'normal');
        observer.onGenerationStarted('quiet', {}, false);
        assert.equal(observer.getState().armed, null);
        assert.equal(observer.onSettingsReady(generateData()), false);
        // strict dryRun === false
        observer.onGenerationStarted('normal', {}, undefined);
        assert.equal(observer.getState().armed, null);
        // any invalid settings field disarms
        for (const overrides of [
            { type: 'continue' },
            { chat_completion_source: 'openai' },
            { custom_url: 'https://example.com/v1' },
            { custom_url: 'http://127.0.0.1:17861/responses/v1' },
            { model: 'gpt-4o-mini' },
        ]) {
            observer.onGenerationStarted('normal', {}, false);
            assert.equal(observer.onSettingsReady(generateData(overrides)), false, JSON.stringify(overrides));
            assert.equal(observer.getState().permit, null);
        }
    } finally {
        env.restore();
    }
});

test('settings checks current chat/model/epoch identity and disarms on mismatch', () => {
    const env = setup();
    try {
        const { observer, setIdentity } = env;
        assert.equal(arm(observer), true);
        observer.onGenerationStarted('normal', {}, false);
        setIdentity(identity({ chatId: 'chat-2' }));
        assert.equal(observer.onSettingsReady(generateData()), false);
        assert.equal(observer.getState().permit, null);

        observer.onGenerationStarted('normal', {}, false);
        setIdentity(identity({ epoch: 2 }));
        assert.equal(observer.onSettingsReady(generateData()), false);

        observer.onGenerationStarted('normal', {}, false);
        setIdentity(identity({ modelId: 'gpt-4o-mini' }));
        assert.equal(observer.onSettingsReady(generateData()), false);

        setIdentity(identity());
        observer.onGenerationStarted('normal', {}, false);
        assert.equal(observer.onSettingsReady(generateData()), true);
        observer.onGenerationStarted('quiet', {}, false);
        assert.equal(observer.getState().permit, null);
    } finally {
        env.restore();
    }
});

test('JSON response pairing uses original fetch, returns original response and emits unique apercus', async () => {
    const response = jsonResponse({ choices: [{ message: { content: 'hi' } }], usage: { total_tokens: 999 }, apercus: apercus() });
    let cloneCount = 0;
    const originalClone = response.clone.bind(response);
    response.clone = () => { cloneCount += 1; return originalClone(); };
    const env = setup({ responseFactory: () => response });
    try {
        assert.equal(arm(env.observer), true);
        const body = JSON.stringify(generateData());
        const p = globalThis.fetch(URL_PATH, { method: 'POST', body });
        const returned = await p;
        assert.equal(returned, response, 'original response returned untouched');
        await settle();
        assert.equal(env.calls.length, 1);
        assert.equal(env.calls[0][0], URL_PATH);
        assert.equal(env.calls[0][1].body, body);
        assert.equal(env.paired.length, 1);
        assert.equal(env.paired[0].requestSeq, 1);
        assert.equal(env.paired[0].model, 'gpt-4o');
        assert.equal(cloneCount, 1);
        assert.equal(env.usages.length, 1);
        assert.equal(env.usages[0].requestSeq, 1);
        assert.equal(env.usages[0].usage.input_tokens, 120);
        assert.equal(env.usages[0].usage.output_tokens, 30);
        assert.equal(env.usages[0].usage.cached_tokens, 5);
        assert.equal(env.usages[0].tokenizer.id, 'o200k_base');
        assert.equal(JSON.stringify(env.observer.getState()).includes('hello'), false);
        assert.equal(JSON.stringify(env.observer.getState()).includes(body), false);
        assert.equal((await response.json()).choices[0].message.content, 'hi');
    } finally {
        env.restore();
    }
});

test('fingerprint, method and URL mismatch disarm without cloning or parsing', async () => {
    for (const mutate of [
        (body) => targetInit(body.replace('hello', 'tampered')),
        (body) => targetInit(body, { method: 'GET' }),
        (body) => targetInit(`${body} `),
    ]) {
        const response = jsonResponse({ apercus: apercus() });
        let cloneCount = 0;
        response.clone = () => { cloneCount += 1; return response; };
        const env = setup({ responseFactory: () => response });
        try {
            assert.equal(arm(env.observer), true);
            const body = JSON.stringify(generateData());
            await globalThis.fetch(URL_PATH, mutate(body));
            await settle();
            assert.equal(cloneCount, 0);
            assert.equal(env.usages.length, 0);
            assert.equal(env.observer.getState().permit, null);
            await globalThis.fetch(URL_PATH, { method: 'POST', body });
            await settle();
            assert.equal(env.usages.length, 0);
        } finally {
            env.restore();
        }
    }

    const response = jsonResponse({ apercus: apercus() });
    let cloneCount = 0;
    response.clone = () => { cloneCount += 1; return response; };
    const env = setup({ responseFactory: () => response });
    try {
        assert.equal(arm(env.observer), true);
        await globalThis.fetch('/api/backends/chat-completions/other', {
            method: 'POST',
            body: JSON.stringify(generateData()),
        });
        await settle();
        assert.equal(cloneCount, 0);
        assert.equal(env.observer.getState().permit, null);
    } finally {
        env.restore();
    }
});

test('unrelated fetch while permit active clears the one-shot permit', async () => {
    const env = setup();
    try {
        assert.equal(arm(env.observer), true);
        await globalThis.fetch('/api/plugins/apercus-gateway/status', { method: 'GET' });
        await globalThis.fetch(URL_PATH, { method: 'POST', body: JSON.stringify(generateData()) });
        await settle();
        assert.equal(env.calls.length, 2);
        assert.equal(env.usages.length, 0);
    } finally {
        env.restore();
    }
});

test('native fetch reference bypasses observer and never clones', async () => {
    const response = jsonResponse({ apercus: apercus() });
    let cloneCount = 0;
    response.clone = () => { cloneCount += 1; return response; };
    const env = setup({ responseFactory: () => response });
    try {
        assert.equal(arm(env.observer), true);
        const native = env.observer.originalFetch;
        const result = await native(URL_PATH, { method: 'POST', body: JSON.stringify(generateData()) });
        await settle();
        assert.equal(result, response);
        assert.equal(env.calls.length, 1);
        assert.equal(cloneCount, 0);
        assert.equal(env.usages.length, 0);
        // permit remains for the real wrapped target fetch
        await globalThis.fetch(URL_PATH, { method: 'POST', body: JSON.stringify(generateData()) });
        await settle();
        assert.equal(cloneCount, 1);
        assert.equal(env.usages.length, 1);
    } finally {
        env.restore();
    }
});

test('JSON rejects bare usage, invalid apercus, duplicate keys and unexpected fields', async () => {
    const bodies = [
        JSON.stringify({ usage: { input_tokens: 10, output_tokens: 2, cached_tokens: 0 }, choices: [] }),
        JSON.stringify({ apercus: apercus({ accuracy: 'approx' }) }),
        JSON.stringify({ apercus: apercus({ tokenizer: { id: 'o200k_base', family: 'tiktoken', encoding: 'o200k_base', version: '2' } }) }),
        JSON.stringify({ apercus: apercus({ usage: { input_tokens: 1, output_tokens: 1, cached_tokens: 2 } }) }),
        '{"apercus":{"usage":{"input_tokens":1,"input_tokens":2,"output_tokens":0,"cached_tokens":0},"model":"gpt-4o","source":"actual","accuracy":"exact","scope":"request"}}',
        JSON.stringify({ apercus: apercus({ unexpected: true }) }),
    ];
    for (const body of bodies) {
        const response = new Response(body, { status: 200, headers: { 'content-type': 'application/json' } });
        const env = setup({ responseFactory: () => response });
        try {
            assert.equal(arm(env.observer), true);
            await globalThis.fetch(URL_PATH, { method: 'POST', body: JSON.stringify(generateData()) });
            await settle();
            assert.equal(env.usages.length, 0, body);
        } finally {
            env.restore();
        }
    }
});

test('JSON response without requestSeq is accepted and bound to internal requestSeq', async () => {
    const metadata = apercus();
    assert.equal(Object.prototype.hasOwnProperty.call(metadata, 'requestSeq'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(metadata, 'request_seq'), false);
    const response = jsonResponse({ apercus: metadata });
    const env = setup({ responseFactory: () => response });
    try {
        assert.equal(arm(env.observer), true);
        await globalThis.fetch(URL_PATH, { method: 'POST', body: JSON.stringify(generateData()) });
        await settle();
        assert.equal(env.paired.length, 1);
        assert.equal(env.paired[0].requestSeq, 1);
        assert.equal(env.usages.length, 1);
        assert.equal(env.usages[0].requestSeq, 1);
        assert.equal(env.usages[0].usage.input_tokens, 120);
    } finally {
        env.restore();
    }
});

test('SSE accepts one final apercus before [DONE]; original response stays readable', async () => {
    const response = sseResponse([
        'data: {"choices":[{"delta":{"content":"hi"}}]}\n\n',
        `data: {"choices":[],"apercus":${JSON.stringify(apercus())}}\n\n`,
        'data: [DONE]\n\n',
    ]);
    const env = setup({ responseFactory: () => response });
    try {
        assert.equal(arm(env.observer), true);
        const returned = await globalThis.fetch(URL_PATH, { method: 'POST', body: JSON.stringify(generateData()) });
        assert.equal(returned, response);
        const originalText = await returned.text();
        assert.ok(originalText.includes('[DONE]'));
        await settle();
        assert.equal(env.usages.length, 1);
        assert.equal(env.usages[0].stream, true);
        assert.equal(env.usages[0].usage.input_tokens, 120);
    } finally {
        env.restore();
    }
});

test('streaming request parses SSE when ST drops the upstream content-type', async () => {
    const response = sseResponse([
        'data: {"choices":[{"delta":{"content":"hi"}}]}\n\n',
        `data: {"choices":[],"apercus":${JSON.stringify(apercus())}}\n\n`,
        'data: [DONE]\n\n',
    ], { headers: {} });
    const env = setup({ responseFactory: () => response });
    try {
        const settings = { stream: true };
        assert.equal(arm(env.observer, settings), true);
        const returned = await globalThis.fetch(URL_PATH, {
            method: 'POST',
            body: JSON.stringify(generateData(settings)),
        });
        assert.equal(returned, response);
        await settle();
        assert.equal(env.usages.length, 1);
        assert.equal(env.usages[0].stream, true);
        assert.equal(env.usages[0].usage.input_tokens, 120);
    } finally {
        env.restore();
    }
});

test('SSE accepts EOF after a unique final apercus and ignores bare usage', async () => {
    const response = sseResponse([
        'data: {"choices":[{"delta":{"content":"hi"}}],"usage":{"total_tokens":88}}\n\n',
        `data: {"choices":[],"apercus":${JSON.stringify(apercus())}}\n\n`,
    ]);
    const env = setup({ responseFactory: () => response });
    try {
        assert.equal(arm(env.observer), true);
        await globalThis.fetch(URL_PATH, { method: 'POST', body: JSON.stringify(generateData()) });
        await settle();
        assert.equal(env.usages.length, 1);
    } finally {
        env.restore();
    }

    const bareResponse = sseResponse([
        'data: {"choices":[],"usage":{"total_tokens":88}}\n\n',
        'data: [DONE]\n\n',
    ]);
    const bareEnv = setup({ responseFactory: () => bareResponse });
    try {
        assert.equal(arm(bareEnv.observer), true);
        await globalThis.fetch(URL_PATH, { method: 'POST', body: JSON.stringify(generateData()) });
        await settle();
        assert.equal(bareEnv.usages.length, 0);
    } finally {
        bareEnv.restore();
    }
});

test('SSE duplicate, non-final, malformed and duplicate-key apercus frames are abandoned', async () => {
    const cases = [
        [
            `data: {"choices":[],"apercus":${JSON.stringify(apercus())}}\n\n`,
            `data: {"choices":[],"apercus":${JSON.stringify(apercus())}}\n\n`,
            'data: [DONE]\n\n',
        ],
        [
            `data: {"choices":[],"apercus":${JSON.stringify(apercus())}}\n\n`,
            'data: {"choices":[{"delta":{"content":"late"}}]}\n\n',
            'data: [DONE]\n\n',
        ],
        [
            'data: {"choices":[],"apercus":{"usage":{"input_tokens":1,"input_tokens":2},"model":"gpt-4o","source":"actual","accuracy":"exact","scope":"request"}}\n\n',
            'data: [DONE]\n\n',
        ],
        [
            `data: {"choices":[],"apercus":${JSON.stringify(apercus())}}\n\n`,
            'data: {not json}\n\n',
            'data: [DONE]\n\n',
        ],
        [
            // truncated frame without the terminating blank line
            `data: {"choices":[],"apercus":${JSON.stringify(apercus())}}\n`,
        ],
    ];
    for (const frames of cases) {
        const response = sseResponse(frames);
        const env = setup({ responseFactory: () => response });
        try {
            assert.equal(arm(env.observer), true);
            const returned = await globalThis.fetch(URL_PATH, { method: 'POST', body: JSON.stringify(generateData()) });
            await returned.text();
            await settle();
            assert.equal(env.usages.length, 0, JSON.stringify(frames));
        } finally {
            env.restore();
        }
    }
});

test('SSE ambiguity cancels the cloned response reader', async () => {
    const ambiguous = `data: {"choices":[],"apercus":${JSON.stringify(apercus())}}\n\n`
        + `data: {"choices":[],"apercus":${JSON.stringify(apercus())}}\n\n`;
    let cancelCount = 0;
    let readCount = 0;
    const reader = {
        async read() {
            readCount += 1;
            if (readCount === 1) return { done: false, value: ambiguous };
            return { done: false, value: 'data: tail\n\n' };
        },
        async cancel() {
            cancelCount += 1;
        },
    };
    const headers = new Headers({ 'content-type': 'text/event-stream' });
    const response = {
        ok: true,
        headers,
        clone() {
            return {
                headers,
                body: {
                    getReader() {
                        return reader;
                    },
                    pipeThrough() {
                        return { getReader: () => reader };
                    },
                },
            };
        },
    };
    const env = setup({ responseFactory: () => response });
    try {
        assert.equal(arm(env.observer), true);
        assert.equal(await globalThis.fetch(URL_PATH, {
            method: 'POST',
            body: JSON.stringify(generateData()),
        }), response);
        await settle();
        assert.equal(env.usages.length, 0);
        assert.equal(cancelCount, 1);
        assert.equal(readCount, 1);
    } finally {
        env.restore();
    }
});

test('non-2xx response is not cloned or parsed', async () => {
    let cloneCount = 0;
    const response = jsonResponse({ apercus: apercus() }, { status: 500 });
    response.clone = () => { cloneCount += 1; return response; };
    const env = setup({ responseFactory: () => response });
    try {
        assert.equal(arm(env.observer), true);
        const returned = await globalThis.fetch(URL_PATH, { method: 'POST', body: JSON.stringify(generateData()) });
        assert.equal(returned.ok, false);
        await settle();
        assert.equal(cloneCount, 0);
        assert.equal(env.usages.length, 0);
    } finally {
        env.restore();
    }
});
