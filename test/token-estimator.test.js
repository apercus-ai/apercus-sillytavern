'use strict';

const { after, before, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { pathToFileURL } = require('node:url');
const path = require('node:path');

let E;
let M;
let T;
let L;
let B;
let C;
let engine;
let LOCAL;

before(async () => {
    const url = (name) => pathToFileURL(path.join(__dirname, '..', 'ui', 'token', name)).href;
    E = await import(url('estimator.mjs'));
    M = await import(url('model-assets.mjs'));
    T = await import(url('tokenizer-engine.mjs'));
    L = await import(url('last-request.mjs'));
    B = await import(url('budget.mjs'));
    C = await import(url('count-cache.mjs'));
    LOCAL = M.LOCAL_TOKENIZER;
    const base = path.join(__dirname, '..', 'ui', 'token');
    engine = await T.loadTokenizerEngine({
        loadAsset: async (relative) => fs.readFileSync(path.join(base, relative)),
    });
});

after(() => {
    if (engine) engine.dispose();
});

const MODEL = 'gpt-4o';
const UNKNOWN_MODEL = 'model-a';
const REQUEST = {
    messages: [
        { role: 'system', content: 'hello world' },
        { role: 'user', content: '汉' },
    ],
};

function okCount(overrides) {
    return {
        status: 'ok',
        total: 123,
        accuracy: 'exact',
        scope: 'request',
        countedBy: 'official_count',
        tokenizer: { id: 'tok', family: 'fam', encoding: 'enc', version: 'v1' },
        ...overrides,
    };
}

function makeMeta(model, overrides) {
    return {
        source: 'local',
        tokenizer: LOCAL,
        chatId: 'chat-1',
        modelId: model,
        requestSeq: 'req-1',
        structureKey: 'struct-1',
        ...overrides,
    };
}

function snapshotInput(overrides) {
    return {
        chatId: 'chat-1',
        modelId: MODEL,
        catalogRevision: 'catalog-1',
        epoch: 7,
        requestSeq: 'req-9',
        structureKey: 'struct-9',
        source: 'actual',
        totalInputTokens: 5000,
        historyTokens: 2000,
        recallTokens: 500,
        accuracy: 'exact',
        countedBy: 'gateway',
        tokenizer: { ...LOCAL },
        ...overrides,
    };
}

test('constants and bytesTokenCount follow the contract', () => {
    assert.deepEqual(E.BYTES_TOKENIZER, {
        id: 'bytes-3.35',
        family: 'bytes',
        encoding: 'utf-8',
        version: '1',
    });
    assert.equal(Object.isFrozen(E.BYTES_TOKENIZER), true);
    assert.equal(E.BYTES_PER_TOKEN, 3.35);
    assert.equal(E.DEFAULT_DRAFT_TOKENS, 512);
    assert.deepEqual(E.LOCAL_TOKENIZER, LOCAL);
    assert.equal(Object.isFrozen(LOCAL), true);

    assert.equal(E.bytesTokenCount(''), 0);
    assert.equal(E.bytesTokenCount('abc'), 1);
    assert.equal(E.bytesTokenCount('abcd'), 2);
    assert.equal(E.bytesTokenCount('汉'), 1);
    assert.equal(E.bytesTokenCount('汉字'), 2);
    assert.equal(E.bytesTokenCount('a'.repeat(335)), 100);
    assert.equal(E.bytesTokenCount('abcd<!--apercus-recall-->'), 2);
    assert.equal(E.bytesTokenCount('<!--apercus-recall-->'), 0);
    assert.equal(E.bytesTokenCount('abc<!--apercus'), 1);
    assert.throws(() => E.bytesTokenCount(5), TypeError);
});

test('countRequestTokens with source bytes is explicit, rough and never calls the gateway', async () => {
    let called = 0;
    const est = E.createTokenEstimator({
        countGateway: async () => { called += 1; return okCount(); },
        localTokenizer: engine,
    });
    const result = await est.countRequestTokens(REQUEST, { model: MODEL, source: 'bytes' });
    assert.deepEqual(result, {
        status: 'ok',
        model: MODEL,
        source: 'bytes',
        total: Math.ceil((Buffer.byteLength('hello world', 'utf8') + Buffer.byteLength('汉', 'utf8')) / 3.35),
        accuracy: 'rough',
        tokenizer: E.BYTES_TOKENIZER,
        scope: 'request',
    });
    assert.equal(Object.hasOwn(result, 'countedBy'), false);
    assert.equal(called, 0);
});

test('countRequestTokens auto and local use the local tokenizer only and stay rough for full requests', async () => {
    let called = 0;
    const est = E.createTokenEstimator({
        countGateway: async () => { called += 1; return okCount(); },
        localTokenizer: engine,
    });
    for (const source of ['auto', 'local']) {
        const result = await est.countRequestTokens(REQUEST, { model: MODEL, source });
        assert.deepEqual(result, {
            status: 'ok',
            model: MODEL,
            source: 'local',
            total: 3, // 'hello world'=2 + '汉'=1
            accuracy: 'rough', // full request lacks Chat Completions wrapper
            tokenizer: LOCAL,
            scope: 'request',
        });
        assert.equal(Object.hasOwn(result, 'countedBy'), false);
    }
    const unknown = await est.countRequestTokens(REQUEST, { model: UNKNOWN_MODEL });
    assert.equal(unknown.status, 'ok');
    assert.equal(unknown.source, 'local');
    assert.equal(unknown.accuracy, 'rough');
    assert.equal(called, 0);
});

test('countRequestTokens auto returns unavailable when no local tokenizer is available (no bytes/gateway fallback)', async () => {
    let called = 0;
    const est = E.createTokenEstimator({
        countGateway: async () => { called += 1; return okCount(); },
    });
    const result = await est.countRequestTokens(REQUEST, { model: MODEL });
    assert.deepEqual(result, { status: 'unavailable', model: MODEL, reason: 'tokenizer_unavailable' });
    assert.equal(called, 0);
});

test('countRequestTokens validates model, source and the request view before counting', async () => {
    const calls = [];
    const est = E.createTokenEstimator({
        countGateway: async (request) => { calls.push(request); return okCount(); },
        localTokenizer: engine,
    });

    for (const model of [undefined, null, '', 7, 'm'.repeat(513)]) {
        const result = await est.countRequestTokens(REQUEST, { model });
        assert.deepEqual(result, { status: 'unavailable', model: typeof model === 'string' ? model : '', reason: 'model_unavailable' });
    }
    const badSource = await est.countRequestTokens(REQUEST, { model: MODEL, source: 'weird' });
    assert.deepEqual(badSource, { status: 'unavailable', model: MODEL, reason: 'source_invalid' });

    const call0 = { id: 'c1', type: 'function', function: { name: 'f', arguments: '{}' } };
    const validTool = { type: 'function', function: { name: 'f', parameters: { type: 'object' } } };
    const badRequests = [
        null,
        {},
        { ...REQUEST, temperature: 0.2 },
        { messages: [] },
        { messages: 'x' },
        { messages: [{ role: 'tool', content: 'r' }] },
        { messages: [{ role: 'user', content: '' }] },
        { messages: [{ role: 'user', content: 'x', name: 'n' }] },
        { messages: [{ role: 'assistant', content: '' }] },
        { messages: [{ role: 'assistant', content: 'x', tool_calls: [] }] },
        { messages: [{ role: 'assistant', content: 'x', tool_calls: [{ ...call0, extra: 1 }] }] },
        { messages: [{ role: 'user', content: 'x', tool_calls: [call0] }] },
        { messages: [{ role: 'user', content: 'x'.repeat(1000001) }] },
        { messages: [{ role: 'user', content: 'x'.repeat(700000) }, { role: 'user', content: 'x'.repeat(700000) }, { role: 'user', content: 'x'.repeat(700000) }] },
        { ...REQUEST, tools: [] },
        { ...REQUEST, tools: Array.from({ length: 9 }, () => validTool) },
        { ...REQUEST, tools: [null] },
        { ...REQUEST, tools: [{ type: 'function', function: { name: 'f', description: 'x'.repeat(32768) } }] },
        { ...REQUEST, tool_choice: 'auto' },
        { ...REQUEST, tools: [validTool], tool_choice: 'any' },
        { ...REQUEST, tools: [validTool], tool_choice: { type: 'function', function: { name: '' } } },
        { ...REQUEST, tools: [validTool], tool_choice: { type: 'function', function: { name: 'f', extra: 1 } } },
        { ...REQUEST, response_format: [] },
        { ...REQUEST, response_format: { type: 'json_schema', schema: { x: 'x'.repeat(65536) } } },
    ];
    for (const request of badRequests) {
        const result = await est.countRequestTokens(request, { model: MODEL });
        assert.deepEqual(result, { status: 'unavailable', model: MODEL, reason: 'request_invalid' }, JSON.stringify(request).slice(0, 80));
    }
    assert.equal(calls.length, 0);

    // The v0.7 `/memory/count` contract has no fixed message-count cap; many
    // small messages remain valid.
    const many = await est.countRequestTokens(
        { messages: Array.from({ length: 65 }, () => ({ role: 'user', content: 'x' })) },
        { model: MODEL, source: 'bytes' },
    );
    assert.equal(many.status, 'ok');
});

test('countRequestTokens accepts a request view carrying its own model', async () => {
    const calls = [];
    const est = E.createTokenEstimator({
        countGateway: async (body) => {
            calls.push(body);
            return okCount({ total: 9 });
        },
        localTokenizer: engine,
    });
    const view = {
        model: 'view-model',
        messages: [{ role: 'user', content: 'hello world' }],
        tools: [{ type: 'function', function: { name: 'f', parameters: { type: 'object' } } }],
        tool_choice: 'required',
        response_format: { type: 'json_object' },
    };
    const result = await est.countRequestTokens(view, { model: 'option-model', source: 'gateway' });
    assert.equal(result.status, 'ok');
    assert.equal(result.model, 'view-model');
    assert.equal(result.source, 'gateway');
    assert.equal(result.total, 9);
    assert.deepEqual(calls, [{
        model: 'view-model',
        messages: view.messages,
        tools: view.tools,
        tool_choice: view.tool_choice,
        response_format: view.response_format,
    }]);

    const local = await est.countRequestTokens(view, { model: 'option-model', source: 'local' });
    assert.equal(local.status, 'ok');
    assert.equal(local.model, 'view-model');
    assert.equal(local.source, 'local');
    assert.equal(local.accuracy, 'rough');

    const fromOption = await est.countRequestTokens({ messages: view.messages }, { model: 'option-model' });
    assert.equal(fromOption.status, 'ok');
    assert.equal(fromOption.model, 'option-model');
    assert.equal(fromOption.source, 'local');

    for (const model of ['', 5, 'm'.repeat(513)]) {
        assert.deepEqual(
            await est.countRequestTokens({ ...view, model }, { model: 'option-model' }),
            { status: 'unavailable', model: typeof model === 'string' ? model : '', reason: 'model_unavailable' },
        );
    }
});

test('countRequestTokens forwards {model, ...request} and normalizes the gateway answer', async () => {
    const calls = [];
    const request = {
        messages: [
            { role: 'system', content: '系统提示' },
            { role: 'user', content: '查' },
            { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read_summaries', arguments: '{}' } }] },
            { role: 'tool', tool_call_id: 'c1', content: '{"items":[]}' },
        ],
        tools: [{ type: 'function', function: { name: 'read_summaries', parameters: { type: 'object' } } }],
        tool_choice: 'required',
        response_format: { type: 'json_schema', json_schema: { name: 'x', schema: { type: 'object' } } },
    };
    const est = E.createTokenEstimator({
        countGateway: async (body) => {
            calls.push(body);
            return okCount({
                total: 18342,
                accuracy: 'approx',
                countedBy: 'hosted_tokenizer',
                tokenizer: { id: 't', family: 'f', encoding: 7, version: 'v', extra: 'dropped' },
                bound: 'upper',
                converted: true,
            });
        },
        localTokenizer: engine,
    });
    const result = await est.countRequestTokens(request, { model: MODEL, source: 'gateway' });
    assert.deepEqual(calls, [{ model: MODEL, ...request }]);
    assert.deepEqual(result, {
        status: 'ok',
        model: MODEL,
        source: 'gateway',
        total: 18342,
        accuracy: 'approx',
        tokenizer: { id: 't', family: 'f', encoding: '', version: 'v' },
        countedBy: 'hosted_tokenizer',
        scope: 'request',
        bound: 'upper',
        converted: true,
    });

    const sideways = E.createTokenEstimator({
        countGateway: async () => okCount({ bound: 'lower', converted: 'yes' }),
        localTokenizer: engine,
    });
    const projected = await sideways.countRequestTokens(REQUEST, { model: MODEL, source: 'gateway' });
    assert.equal(Object.hasOwn(projected, 'bound'), false);
    assert.equal(Object.hasOwn(projected, 'converted'), false);

    // countedBy is optional on the estimator's gateway channel; only real
    // Gateway-provided mechanisms are passed through.
    const withoutCountedBy = E.createTokenEstimator({
        countGateway: async () => {
            const reply = okCount();
            delete reply.countedBy;
            return reply;
        },
        localTokenizer: engine,
    });
    const bare = await withoutCountedBy.countRequestTokens(REQUEST, { model: MODEL, source: 'gateway' });
    assert.equal(bare.status, 'ok');
    assert.equal(bare.source, 'gateway');
    assert.equal(Object.hasOwn(bare, 'countedBy'), false);
});

test('countRequestTokens gateway failures stay unavailable for gateway; local sources never touch Gateway', async () => {
    const failures = [
        [okCount({ total: -1 }), 'count_invalid_response'],
        [okCount({ total: 1.5 }), 'count_invalid_response'],
        [okCount({ total: '5' }), 'count_invalid_response'],
        [okCount({ accuracy: 'wild' }), 'count_invalid_response'],
        [okCount({ countedBy: 7 }), 'count_invalid_response'],
        [okCount({ tokenizer: null }), 'count_invalid_response'],
        [okCount({ tokenizer: [] }), 'count_invalid_response'],
        [okCount({ scope: 'text' }), 'scope_unavailable'],
        [okCount({ scope: 'message_text' }), 'scope_unavailable'],
        [{ status: 'unavailable', model: MODEL, reason: 'count_unsupported' }, 'count_unsupported'],
        [{ status: 'unavailable', model: MODEL }, 'count_invalid_response'],
        [null, 'count_invalid_response'],
        ['garbage', 'count_invalid_response'],
    ];
    for (const [reply, reason] of failures) {
        let called = 0;
        const est = E.createTokenEstimator({
            countGateway: async () => { called += 1; return reply; },
            localTokenizer: engine,
        });
        const gateway = await est.countRequestTokens(REQUEST, { model: MODEL, source: 'gateway' });
        assert.deepEqual(gateway, { status: 'unavailable', model: MODEL, reason }, JSON.stringify(reply));
        assert.equal(called, 1);

        const auto = await est.countRequestTokens(REQUEST, { model: MODEL });
        assert.equal(auto.status, 'ok', JSON.stringify(reply));
        assert.equal(auto.source, 'local');
        assert.equal(auto.accuracy, 'rough');
        assert.equal(auto.scope, 'request');
        assert.equal(auto.model, MODEL);
        assert.equal(called, 1); // auto never called Gateway
    }

    const throwing = E.createTokenEstimator({
        countGateway: async () => { throw new Error('boom'); },
        localTokenizer: engine,
    });
    assert.deepEqual(
        await throwing.countRequestTokens(REQUEST, { model: MODEL, source: 'gateway' }),
        { status: 'unavailable', model: MODEL, reason: 'gateway_unavailable' },
    );
    assert.equal((await throwing.countRequestTokens(REQUEST, { model: MODEL })).source, 'local');
});

test('countRequestTokens source actual only consumes a trusted in-memory snapshot', async () => {
    const store = L.createLastRequestStore();
    const est = E.createTokenEstimator({ localTokenizer: engine, lastRequestStore: store });
    const request = { messages: [{ role: 'user', content: 'hello world' }] };

    assert.deepEqual(
        await est.countRequestTokens(request, { model: MODEL, source: 'actual' }),
        { status: 'unavailable', model: MODEL, reason: 'actual_unavailable' },
    );

    assert.equal(store.set(snapshotInput()).ok, true);
    const actual = await est.countRequestTokens(request, { model: MODEL, source: 'actual' });
    assert.deepEqual(actual, {
        status: 'ok',
        model: MODEL,
        source: 'actual',
        total: 5000,
        accuracy: 'exact',
        tokenizer: { ...LOCAL },
        scope: 'request',
    });
    assert.equal(Object.hasOwn(actual, 'countedBy'), false);

    assert.deepEqual(
        await est.countRequestTokens(request, { model: UNKNOWN_MODEL, source: 'actual' }),
        { status: 'unavailable', model: UNKNOWN_MODEL, reason: 'actual_unavailable' },
    );
});

test('countRequestTokens bytes fallback counts content, tool calls and serialized request fields without countedBy', async () => {
    const request = {
        messages: [
            { role: 'system', content: 'abcd<!--apercus-recall-->' },
            { role: 'user', content: '汉' },
            { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'fn', arguments: '{"a":1}' } }] },
            { role: 'tool', tool_call_id: 'c1', content: 'ok' },
        ],
        tools: [{ type: 'function', function: { name: 'fn', parameters: { type: 'object' } } }],
        tool_choice: { type: 'function', function: { name: 'fn' } },
        response_format: { type: 'json_object' },
    };
    const bytes = Buffer.byteLength('abcd', 'utf8')
        + Buffer.byteLength('汉', 'utf8')
        + Buffer.byteLength('fn', 'utf8')
        + Buffer.byteLength('{"a":1}', 'utf8')
        + Buffer.byteLength('ok', 'utf8')
        + Buffer.byteLength(JSON.stringify(request.tools), 'utf8')
        + Buffer.byteLength(JSON.stringify(request.tool_choice), 'utf8')
        + Buffer.byteLength(JSON.stringify(request.response_format), 'utf8');
    const est = E.createTokenEstimator({
        countGateway: async () => ({ status: 'unavailable', reason: 'count_failed' }),
        localTokenizer: engine,
    });
    const bytesOnly = await est.countRequestTokens(request, { model: MODEL, source: 'bytes' });
    assert.equal(bytesOnly.status, 'ok');
    assert.equal(bytesOnly.total, Math.ceil(bytes / 3.35));
    assert.equal(bytesOnly.source, 'bytes');
    assert.equal(Object.hasOwn(bytesOnly, 'countedBy'), false);
});

test('countMessageTokens: local exact for confirmed models, rough for unknown, bytes explicit, gateway/actual unavailable', async () => {
    const est = E.createTokenEstimator({ localTokenizer: engine });
    const messages = [
        { messageid: 0, text: 'hello world' }, // 2
        { messageid: 1, text: '' }, // 0
        { messageid: 2, text: '汉' }, // 1
        { messageid: 3, text: '<!--apercus-recall-->' }, // 0
        { messageid: 4, text: 'hello world<!--apercus-recall-->', is_system: true, extra: {} }, // 2
    ];

    const exact = await est.countMessageTokens(messages, { model: MODEL });
    assert.equal(exact.status, 'ok');
    assert.equal(exact.source, 'local');
    assert.equal(exact.accuracy, 'exact');
    assert.equal(exact.model, MODEL);
    assert.equal(exact.counts instanceof Map, true);
    assert.deepEqual([...exact.counts.entries()], [[0, 2], [1, 0], [2, 1], [3, 0], [4, 2]]);
    assert.equal(exact.total, 5);
    assert.deepEqual(exact.tokenizer, LOCAL);
    assert.equal(Object.hasOwn(exact, 'countedBy'), false);
    assert.equal(exact.scope, 'message_text');

    const unknown = await est.countMessageTokens(messages, { model: UNKNOWN_MODEL });
    assert.equal(unknown.status, 'ok');
    assert.equal(unknown.source, 'local');
    assert.equal(unknown.accuracy, 'rough');
    assert.equal(unknown.total, 5);

    const bytes = await est.countMessageTokens(messages, { model: MODEL, source: 'bytes' });
    assert.equal(bytes.status, 'ok');
    assert.equal(bytes.source, 'bytes');
    assert.equal(bytes.accuracy, 'rough');
    assert.deepEqual(bytes.tokenizer, E.BYTES_TOKENIZER);
    assert.equal(Object.hasOwn(bytes, 'countedBy'), false);
    assert.equal(bytes.total, 9); // 4 + 0 + 1 + 0 + 4 per-message bytes

    const empty = await est.countMessageTokens([], { model: MODEL });
    assert.equal(empty.status, 'ok');
    assert.equal(empty.total, 0);
    assert.equal(empty.counts.size, 0);

    let called = 0;
    const withGateway = E.createTokenEstimator({
        localTokenizer: engine,
        countGateway: async () => { called += 1; return okCount(); },
    });
    assert.deepEqual(
        await withGateway.countMessageTokens(messages, { model: MODEL, source: 'gateway' }),
        { status: 'unavailable', model: MODEL, reason: 'scope_unavailable' },
    );
    assert.deepEqual(
        await withGateway.countMessageTokens(messages, { model: MODEL, source: 'actual' }),
        { status: 'unavailable', model: MODEL, reason: 'scope_unavailable' },
    );
    assert.equal(called, 0);
});

test('countMessageTokens rejects malformed message views, models and sources', async () => {
    const est = E.createTokenEstimator({ localTokenizer: engine });
    const badMessages = [
        null,
        'x',
        [{ messageid: -1, text: 'x' }],
        [{ messageid: 1.5, text: 'x' }],
        [{ messageid: '1', text: 'x' }],
        [{ text: 'x' }],
        [{ messageid: 1, text: 5 }],
        [{ messageid: 1 }],
        [{ messageid: 1, text: 'x' }, { messageid: 1, text: 'y' }],
        [{ messageid: 1, text: 'x', is_system: 'yes' }],
        [{ messageid: 1, text: 'x', role: 5 }],
        [{ messageid: 1, text: 'x', extra: 'nope' }],
        [null],
    ];
    for (const messages of badMessages) {
        assert.deepEqual(
            await est.countMessageTokens(messages, { model: MODEL }),
            { status: 'unavailable', model: MODEL, reason: 'messages_invalid' },
            JSON.stringify(messages),
        );
    }
    assert.deepEqual(
        await est.countMessageTokens([], { model: '' }),
        { status: 'unavailable', model: '', reason: 'model_unavailable' },
    );
    assert.deepEqual(
        await est.countMessageTokens([], { model: MODEL, source: 'weird' }),
        { status: 'unavailable', model: MODEL, reason: 'source_invalid' },
    );
});

test('countMessageTokens reuses the shared cache and clears it on model change or explicit clear', async () => {
    const cache = C.createMessageCountCache();
    let calls = 0;
    const counting = {
        tokenizer: LOCAL,
        countTexts: async (texts) => {
            calls += 1;
            return engine.countTexts(texts);
        },
    };
    const est = E.createTokenEstimator({ localTokenizer: counting, cache });
    const messages = [{ messageid: 0, text: 'hello world' }];

    const first = await est.countMessageTokens(messages, { model: MODEL });
    assert.equal(first.total, 2);
    assert.equal(first.accuracy, 'exact');
    assert.equal(calls, 1);
    assert.equal(cache.size, 1);

    const second = await est.countMessageTokens(messages, { model: MODEL });
    assert.equal(second.total, 2);
    assert.equal(calls, 1); // cache hit
    assert.equal(cache.size, 1);

    // Different scope keeps a separate entry.
    const visible = await est.estimateVisibleStoryTokens(messages, { model: MODEL });
    assert.equal(visible.total, 2);
    assert.equal(calls, 2);
    assert.equal(cache.size, 2);

    // Model switch clears the whole cache and recomputes with new accuracy.
    const unknown = await est.countMessageTokens(messages, { model: UNKNOWN_MODEL });
    assert.equal(unknown.accuracy, 'rough');
    assert.equal(calls, 3);
    assert.equal(cache.size, 1);

    est.clearCache();
    assert.equal(cache.size, 0);
    await est.countMessageTokens(messages, { model: UNKNOWN_MODEL });
    assert.equal(calls, 4);
});

test('non-empty text counting to zero and tokenizer failures fail closed', async () => {
    const zeroCounter = {
        tokenizer: LOCAL,
        countTexts: async (texts) => texts.map(() => 0),
    };
    const est = E.createTokenEstimator({ localTokenizer: zeroCounter });
    assert.deepEqual(
        await est.countMessageTokens([{ messageid: 0, text: 'hello' }], { model: MODEL }),
        { status: 'unavailable', model: MODEL, reason: 'token_count_invalid' },
    );
    assert.deepEqual(
        await est.countRequestTokens(REQUEST, { model: MODEL }),
        { status: 'unavailable', model: MODEL, reason: 'token_count_invalid' },
    );

    const missing = E.createTokenEstimator({
        localTokenizer: { countTexts: async () => ({ ok: false, reason: 'tokenizer_unavailable' }) },
    });
    assert.deepEqual(
        await missing.estimateVisibleStoryTokens([{ messageid: 0, text: 'x' }], { model: MODEL }),
        { status: 'unavailable', model: MODEL, reason: 'tokenizer_unavailable' },
    );

    const wrongTokenizer = E.createTokenEstimator({
        localTokenizer: {
            tokenizer: { ...LOCAL, version: '2' },
            countTexts: async (texts) => texts.map(() => 1),
        },
    });
    for (const call of [
        () => wrongTokenizer.countMessageTokens([{ messageid: 0, text: 'x' }], { model: MODEL }),
        () => wrongTokenizer.countRequestTokens(REQUEST, { model: MODEL }),
        () => wrongTokenizer.estimateVisibleStoryTokens([{ messageid: 0, text: 'x' }], { model: MODEL }),
    ]) {
        assert.deepEqual(
            await call(),
            { status: 'unavailable', model: MODEL, reason: 'tokenizer_invalid' },
        );
    }
});

test('estimateVisibleStoryTokens filters system, tool and ignored messages', async () => {
    const est = E.createTokenEstimator({ localTokenizer: engine });
    const messages = [
        { messageid: 0, text: 'hello world', is_system: false }, // 2
        { messageid: 1, text: 'hidden', is_system: true },
        { messageid: 2, text: 'tool result', role: 'tool' },
        { messageid: 3, text: 'ignored', extra: { [Symbol.for('ignore')]: true } },
        { messageid: 4, text: '汉' }, // 1
        { messageid: 5, text: 'a', extra: { [Symbol.for('ignore')]: false } }, // 1
    ];
    const exact = await est.estimateVisibleStoryTokens(messages, { model: MODEL });
    assert.deepEqual(exact, {
        status: 'ok',
        model: MODEL,
        source: 'local',
        total: 4,
        accuracy: 'exact',
        tokenizer: LOCAL,
        scope: 'visible_story',
    });
    const unknown = await est.estimateVisibleStoryTokens(messages, { model: UNKNOWN_MODEL });
    assert.equal(unknown.accuracy, 'rough');
    assert.equal(unknown.source, 'local');
    const bytes = await est.estimateVisibleStoryTokens(messages, { model: MODEL, source: 'bytes' });
    assert.equal(bytes.source, 'bytes');
    assert.equal(bytes.accuracy, 'rough');
    assert.deepEqual(bytes.tokenizer, E.BYTES_TOKENIZER);
    assert.equal(Object.hasOwn(bytes, 'countedBy'), false);

    assert.equal((await est.estimateVisibleStoryTokens([], { model: MODEL })).total, 0);
    const hiddenOnly = [
        { messageid: 0, text: 'x', is_system: true },
        { messageid: 1, text: 'y', role: 'tool' },
        { messageid: 2, text: 'z', extra: { [Symbol.for('ignore')]: 1 } },
    ];
    assert.equal((await est.estimateVisibleStoryTokens(hiddenOnly, { model: MODEL })).total, 0);

    let called = 0;
    const withGateway = E.createTokenEstimator({
        localTokenizer: engine,
        countGateway: async () => { called += 1; return okCount(); },
    });
    for (const source of ['gateway', 'actual']) {
        assert.deepEqual(
            await withGateway.estimateVisibleStoryTokens(messages, { model: MODEL, source }),
            { status: 'unavailable', model: MODEL, reason: 'scope_unavailable' },
        );
    }
    assert.equal(called, 0);
    assert.deepEqual(
        await est.estimateVisibleStoryTokens(null, { model: MODEL }),
        { status: 'unavailable', model: MODEL, reason: 'messages_invalid' },
    );
    assert.deepEqual(
        await est.estimateVisibleStoryTokens([], { model: MODEL, source: 'weird' }),
        { status: 'unavailable', model: MODEL, reason: 'source_invalid' },
    );
});

test('estimateNextRequestTokens local×local preview is approx only for confirmed models and stays rough otherwise', async () => {
    const est = E.createTokenEstimator({ localTokenizer: engine });
    const messages = [{ messageid: 0, text: 'hello world' }]; // 2 local tokens
    for (const draft of [null, undefined, '', []]) {
        const result = await est.estimateNextRequestTokens({
            fixedTokens: 1000,
            fixedTokensMeta: makeMeta(MODEL),
            messages,
            draft,
            recallReserve: 200,
            model: MODEL,
        });
        assert.deepEqual(result, {
            status: 'ok',
            model: MODEL,
            source: 'local',
            total: 1000 + 2 + 200 + 512,
            breakdown: { fixedTokens: 1000, historyTokens: 2, recallReserve: 200, draftTokens: 512 },
            accuracy: 'approx',
            componentAccuracy: { fixedTokens: 'exact', historyTokens: 'exact' },
            componentSources: { fixedTokens: 'local', historyTokens: 'local' },
            tokenizer: LOCAL,
            scope: 'next_request_estimate',
        });
        assert.equal(Object.hasOwn(result, 'countedBy'), false);
    }

    const unknown = await est.estimateNextRequestTokens({
        fixedTokens: 10,
        fixedTokensMeta: makeMeta(UNKNOWN_MODEL),
        messages,
        draft: 'hello world',
        recallReserve: 0,
        model: UNKNOWN_MODEL,
    });
    assert.equal(unknown.status, 'ok');
    assert.equal(unknown.source, 'local');
    assert.equal(unknown.accuracy, 'rough');
    assert.deepEqual(unknown.componentAccuracy, { fixedTokens: 'rough', historyTokens: 'rough' });
    assert.equal(unknown.breakdown.draftTokens, 2);

    const arrayDraft = await est.estimateNextRequestTokens({
        fixedTokens: 0,
        fixedTokensMeta: makeMeta(MODEL),
        messages: [],
        draft: ['hello world', { messageid: 1, text: 'a' }],
        recallReserve: 0,
        model: MODEL,
    });
    assert.equal(arrayDraft.breakdown.draftTokens, 3); // 2 + 1
    assert.equal(arrayDraft.breakdown.historyTokens, 0);

    const emptyText = await est.estimateNextRequestTokens({
        fixedTokens: 0,
        fixedTokensMeta: makeMeta(MODEL),
        messages: [],
        draft: [''],
        recallReserve: 0,
        model: MODEL,
    });
    assert.equal(emptyText.breakdown.draftTokens, 0);
});

test('estimateNextRequestTokens bytes×bytes is an explicit rough diagnostic pair', async () => {
    const est = E.createTokenEstimator({ localTokenizer: engine });
    const result = await est.estimateNextRequestTokens({
        fixedTokens: 10,
        fixedTokensMeta: makeMeta(MODEL, { source: 'bytes', tokenizer: E.BYTES_TOKENIZER }),
        messages: [{ messageid: 0, text: 'hello world' }],
        draft: null,
        recallReserve: 0,
        model: MODEL,
        source: 'bytes',
    });
    assert.equal(result.status, 'ok');
    assert.equal(result.source, 'bytes');
    assert.equal(result.accuracy, 'rough');
    assert.deepEqual(result.componentAccuracy, { fixedTokens: 'rough', historyTokens: 'rough' });
    assert.deepEqual(result.componentSources, { fixedTokens: 'bytes', historyTokens: 'bytes' });
    assert.equal(result.tokenizer, E.BYTES_TOKENIZER);
    const history = E.bytesTokenCount('hello world');
    assert.equal(result.breakdown.historyTokens, history);
    assert.equal(result.total, 10 + history + 512);
    assert.equal(Object.hasOwn(result, 'countedBy'), false);
});

test('estimateNextRequestTokens allows only the actual anchor × local history pair with matching snapshot', async () => {
    const store = L.createLastRequestStore();
    assert.equal(store.set(snapshotInput()).ok, true);
    const est = E.createTokenEstimator({ localTokenizer: engine, lastRequestStore: store });
    const meta = {
        source: 'actual',
        tokenizer: LOCAL,
        chatId: 'chat-1',
        modelId: MODEL,
        requestSeq: 'req-9',
        structureKey: 'struct-9',
    };
    for (const source of ['local', 'auto']) {
        const result = await est.estimateNextRequestTokens({
            fixedTokens: 2500, // 5000 - 2000 - 500 derived by snapshot
            fixedTokensMeta: meta,
            messages: [{ messageid: 0, text: 'hello world' }],
            draft: null,
            recallReserve: 100,
            model: MODEL,
            source,
            fixedTokensAccuracy: 'exact',
        });
        assert.deepEqual(result, {
            status: 'ok',
            model: MODEL,
            source: 'actual',
            total: 2500 + 2 + 100 + 512,
            breakdown: { fixedTokens: 2500, historyTokens: 2, recallReserve: 100, draftTokens: 512 },
            accuracy: 'approx',
            componentAccuracy: { fixedTokens: 'exact', historyTokens: 'exact' },
            componentSources: { fixedTokens: 'actual', historyTokens: 'local' },
            tokenizer: LOCAL,
            scope: 'next_request_estimate',
        });
        assert.equal(Object.hasOwn(result, 'countedBy'), false);
    }
});

test('estimateNextRequestTokens rejects missing/mixed sources, tokenizer mismatches and snapshot mismatches', async () => {
    const store = L.createLastRequestStore();
    store.set(snapshotInput());
    const est = E.createTokenEstimator({ localTokenizer: engine, lastRequestStore: store });
    const messages = [{ messageid: 0, text: 'hello world' }];
    const baseInput = {
        fixedTokens: 2500,
        fixedTokensMeta: {
            source: 'actual',
            tokenizer: LOCAL,
            chatId: 'chat-1',
            modelId: MODEL,
            requestSeq: 'req-9',
            structureKey: 'struct-9',
        },
        messages,
        draft: null,
        recallReserve: 0,
        model: MODEL,
        source: 'local',
    };

    const missingMeta = { ...baseInput };
    delete missingMeta.fixedTokensMeta;
    // Omitting fixedTokensMeta fails closed before per-field validation.
    assert.deepEqual(
        await est.estimateNextRequestTokens({ model: MODEL, source: 'local' }),
        { status: 'unavailable', model: MODEL, reason: 'mixed_count_source' },
    );
    for (const input of [
        missingMeta,
        { ...baseInput, fixedTokensMeta: { ...baseInput.fixedTokensMeta, extra: 1 } },
        { ...baseInput, fixedTokensMeta: { ...baseInput.fixedTokensMeta, source: 'gateway' } },
        { ...baseInput, fixedTokensMeta: { ...baseInput.fixedTokensMeta, tokenizer: E.BYTES_TOKENIZER } },
        { ...baseInput, fixedTokensMeta: { ...baseInput.fixedTokensMeta, chatId: 'chat-2' } },
        { ...baseInput, fixedTokensMeta: { ...baseInput.fixedTokensMeta, modelId: UNKNOWN_MODEL } },
        { ...baseInput, fixedTokensMeta: { ...baseInput.fixedTokensMeta, requestSeq: 'req-10' } },
        { ...baseInput, fixedTokensMeta: { ...baseInput.fixedTokensMeta, structureKey: 'struct-10' } },
        { ...baseInput, fixedTokens: 2499 },
        { ...baseInput, model: UNKNOWN_MODEL },
        { ...baseInput, source: 'bytes' },
        { ...baseInput, fixedTokensAccuracy: 'rough' },
    ]) {
        const result = await est.estimateNextRequestTokens(input);
        assert.deepEqual(
            result,
            { status: 'unavailable', model: input.model, reason: 'mixed_count_source' },
            JSON.stringify(input.fixedTokensMeta),
        );
    }

    // Missing snapshot, wrong snapshot tokenizer/source, no configured store.
    const noStore = E.createTokenEstimator({ localTokenizer: engine });
    assert.deepEqual(
        await noStore.estimateNextRequestTokens(baseInput),
        { status: 'unavailable', model: MODEL, reason: 'mixed_count_source' },
    );
    const fakeMissing = E.createTokenEstimator({
        localTokenizer: engine,
        getLastRequestSnapshot: () => null,
    });
    assert.equal((await fakeMissing.estimateNextRequestTokens(baseInput)).reason, 'mixed_count_source');
    const fakeWrongSource = E.createTokenEstimator({
        localTokenizer: engine,
        getLastRequestSnapshot: () => ({ ...store.getCurrent(), source: 'gateway' }),
    });
    assert.equal((await fakeWrongSource.estimateNextRequestTokens(baseInput)).reason, 'mixed_count_source');
    const fakeWrongTokenizer = E.createTokenEstimator({
        localTokenizer: engine,
        getLastRequestSnapshot: () => ({ ...store.getCurrent(), tokenizer: E.BYTES_TOKENIZER }),
    });
    assert.equal((await fakeWrongTokenizer.estimateNextRequestTokens(baseInput)).reason, 'mixed_count_source');

    // Local/bytes mixed pair is rejected.
    const estNoAnchor = E.createTokenEstimator({ localTokenizer: engine });
    assert.deepEqual(
        await estNoAnchor.estimateNextRequestTokens({
            fixedTokens: 10,
            fixedTokensMeta: makeMeta(MODEL),
            messages,
            draft: null,
            recallReserve: 0,
            model: MODEL,
            source: 'bytes',
        }),
        { status: 'unavailable', model: MODEL, reason: 'mixed_count_source' },
    );
});

test('estimateNextRequestTokens validates inputs and propagates history unavailability', async () => {
    const est = E.createTokenEstimator({ localTokenizer: engine });
    const base = {
        fixedTokens: 1,
        fixedTokensMeta: makeMeta(MODEL),
        messages: [],
        draft: '',
        recallReserve: 2,
        model: MODEL,
    };

    assert.deepEqual(
        await est.estimateNextRequestTokens({ ...base, fixedTokens: -1 }),
        { status: 'unavailable', model: MODEL, reason: 'fixedTokens_invalid' },
    );
    assert.deepEqual(
        await est.estimateNextRequestTokens({ ...base, fixedTokens: 1.5 }),
        { status: 'unavailable', model: MODEL, reason: 'fixedTokens_invalid' },
    );
    assert.deepEqual(
        await est.estimateNextRequestTokens({ ...base, fixedTokens: '1' }),
        { status: 'unavailable', model: MODEL, reason: 'fixedTokens_invalid' },
    );
    assert.deepEqual(
        await est.estimateNextRequestTokens({ ...base, recallReserve: -1 }),
        { status: 'unavailable', model: MODEL, reason: 'recallReserve_invalid' },
    );
    assert.deepEqual(
        await est.estimateNextRequestTokens({ ...base, recallReserve: 0.5 }),
        { status: 'unavailable', model: MODEL, reason: 'recallReserve_invalid' },
    );
    assert.deepEqual(
        await est.estimateNextRequestTokens({ ...base, fixedTokensAccuracy: 'wild' }),
        { status: 'unavailable', model: MODEL, reason: 'accuracy_invalid' },
    );
    for (const draft of [5, {}, true, [5], [{ text: 5 }], [{ text: 'x', messageid: -1 }], [{ text: 'x', is_system: 1 }], [{ text: 'x', extra: 'x' }]]) {
        assert.deepEqual(
            await est.estimateNextRequestTokens({ ...base, draft }),
            { status: 'unavailable', model: MODEL, reason: 'draft_invalid' },
            JSON.stringify(draft),
        );
    }
    assert.deepEqual(
        await est.estimateNextRequestTokens({ ...base, model: '' }),
        { status: 'unavailable', model: '', reason: 'model_unavailable' },
    );
    assert.deepEqual(
        await est.estimateNextRequestTokens({ ...base, source: 'weird' }),
        { status: 'unavailable', model: MODEL, reason: 'source_invalid' },
    );
    assert.deepEqual(
        await est.estimateNextRequestTokens({ ...base, source: 'gateway' }),
        { status: 'unavailable', model: MODEL, reason: 'scope_unavailable' },
    );
    assert.deepEqual(
        await est.estimateNextRequestTokens({
            ...base,
            fixedTokensMeta: makeMeta(MODEL, { source: 'actual', chatId: 'chat-1', requestSeq: 'req-9', structureKey: 'struct-9' }),
            source: 'actual',
        }),
        { status: 'unavailable', model: MODEL, reason: 'scope_unavailable' },
    );
    assert.deepEqual(
        await est.estimateNextRequestTokens({ ...base, messages: 'nope' }),
        { status: 'unavailable', model: MODEL, reason: 'messages_invalid' },
    );
    assert.deepEqual(
        await est.estimateNextRequestTokens(null),
        { status: 'unavailable', model: '', reason: 'model_unavailable' },
    );
});

test('estimateNextRequestTokens matching fixedTokensAccuracy is accepted and bytes pair requires bytes tokenizer', async () => {
    const est = E.createTokenEstimator({ localTokenizer: engine });
    const accepted = await est.estimateNextRequestTokens({
        fixedTokens: 100,
        fixedTokensMeta: makeMeta(MODEL),
        messages: [{ messageid: 0, text: 'hello world' }],
        draft: null,
        recallReserve: 0,
        model: MODEL,
        fixedTokensAccuracy: 'exact',
    });
    assert.equal(accepted.status, 'ok');
    assert.equal(accepted.accuracy, 'approx');

    const bytesWrong = await est.estimateNextRequestTokens({
        fixedTokens: 100,
        fixedTokensMeta: makeMeta(MODEL, { source: 'bytes' }), // tokenizer still local
        messages: [],
        draft: null,
        recallReserve: 0,
        model: MODEL,
        source: 'bytes',
    });
    assert.deepEqual(bytesWrong, { status: 'unavailable', model: MODEL, reason: 'mixed_count_source' });

    // DeriveFixedTokens pairing checks are covered in token-budget.test.js.
    assert.equal(typeof B.deriveFixedTokens, 'function');
});
