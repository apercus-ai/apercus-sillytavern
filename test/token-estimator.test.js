'use strict';

const { before, test } = require('node:test');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const path = require('node:path');

let E;

before(async () => {
    E = await import(pathToFileURL(path.join(__dirname, '..', 'ui', 'token', 'estimator.mjs')).href);
});

const MODEL = 'model-a';
const TOKENIZER = { id: 'tok', family: 'fam', encoding: 'enc', version: 'v1' };
const REQUEST = {
    messages: [
        { role: 'system', content: '系统提示' },
        { role: 'user', content: '第 1 楼' },
    ],
};

function okCount(overrides) {
    return {
        status: 'ok',
        total: 123,
        accuracy: 'exact',
        scope: 'request',
        countedBy: 'official_count',
        tokenizer: { ...TOKENIZER },
        ...overrides,
    };
}

test('constants and bytesTokenCount follow the bytes-3.35 contract', () => {
    assert.deepEqual(E.BYTES_TOKENIZER, {
        id: 'bytes-3.35',
        family: 'bytes',
        encoding: 'utf-8',
        version: '1',
    });
    assert.equal(Object.isFrozen(E.BYTES_TOKENIZER), true);
    assert.equal(E.BYTES_PER_TOKEN, 3.35);
    assert.equal(E.DEFAULT_DRAFT_TOKENS, 512);

    assert.equal(E.bytesTokenCount(''), 0);
    assert.equal(E.bytesTokenCount('abc'), 1);
    assert.equal(E.bytesTokenCount('abcd'), 2);
    assert.equal(E.bytesTokenCount('汉'), 1);
    assert.equal(E.bytesTokenCount('汉字'), 2);
    assert.equal(E.bytesTokenCount('a'.repeat(335)), 100);
    // Recall tags (and a trailing unclosed prefix) are stripped before counting.
    assert.equal(E.bytesTokenCount('abcd<!--apercus-recall-->'), 2);
    assert.equal(E.bytesTokenCount('<!--apercus-recall-->'), 0);
    assert.equal(E.bytesTokenCount('abc<!--apercus'), 1);
    assert.throws(() => E.bytesTokenCount(5), TypeError);
});

test('countRequestTokens with source bytes never calls the gateway and reports rough', async () => {
    let called = 0;
    const est = E.createTokenEstimator({ countGateway: async () => { called += 1; return okCount(); } });
    const result = await est.countRequestTokens(REQUEST, { model: MODEL, source: 'bytes' });
    assert.deepEqual(result, {
        status: 'ok',
        model: MODEL,
        total: Math.ceil((Buffer.byteLength('系统提示', 'utf8') + Buffer.byteLength('第 1 楼', 'utf8')) / 3.35),
        accuracy: 'rough',
        tokenizer: E.BYTES_TOKENIZER,
        countedBy: 'bytes',
        scope: 'request',
    });
    assert.equal(called, 0);
});

test('countRequestTokens without a countGateway: auto falls back to bytes, gateway is unavailable', async () => {
    const est = E.createTokenEstimator();
    const auto = await est.countRequestTokens(REQUEST, { model: MODEL });
    assert.equal(auto.status, 'ok');
    assert.equal(auto.accuracy, 'rough');
    assert.equal(auto.countedBy, 'bytes');
    assert.equal(auto.scope, 'request');
    assert.equal(auto.tokenizer, E.BYTES_TOKENIZER);

    const gateway = await est.countRequestTokens(REQUEST, { model: MODEL, source: 'gateway' });
    assert.deepEqual(gateway, { status: 'unavailable', model: MODEL, reason: 'gateway_unavailable' });
});

test('countRequestTokens validates model, source and the request view before calling the gateway', async () => {
    const calls = [];
    const est = E.createTokenEstimator({
        countGateway: async (request) => { calls.push(request); return okCount(); },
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
        { messages: Array.from({ length: 65 }, () => ({ role: 'user', content: 'x' })) },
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
});

test('countRequestTokens accepts a request view carrying its own model', async () => {
    const calls = [];
    const est = E.createTokenEstimator({
        countGateway: async (body) => {
            calls.push(body);
            return okCount({ total: 9 });
        },
    });
    const view = {
        model: 'view-model',
        messages: [{ role: 'user', content: 'abcd' }],
        tools: [{ type: 'function', function: { name: 'f', parameters: { type: 'object' } } }],
        tool_choice: 'required',
        response_format: { type: 'json_object' },
    };
    const result = await est.countRequestTokens(view, { model: 'option-model' });
    assert.equal(result.status, 'ok');
    assert.equal(result.model, 'view-model');
    assert.equal(result.total, 9);
    assert.deepEqual(calls, [{
        model: 'view-model',
        messages: view.messages,
        tools: view.tools,
        tool_choice: view.tool_choice,
        response_format: view.response_format,
    }]);

    // The request-view model wins for bytes estimation too.
    const bytes = await est.countRequestTokens(view, { model: 'option-model', source: 'bytes' });
    assert.equal(bytes.status, 'ok');
    assert.equal(bytes.model, 'view-model');

    // Without a request-view model the option model is used.
    const fromOption = await est.countRequestTokens({ messages: view.messages }, { model: 'option-model' });
    assert.equal(fromOption.status, 'ok');
    assert.equal(fromOption.model, 'option-model');
    assert.deepEqual(calls[1], { model: 'option-model', messages: view.messages });

    // A present but invalid request-view model fails closed instead of falling back.
    for (const model of ['', 5, 'm'.repeat(513)]) {
        assert.deepEqual(
            await est.countRequestTokens({ ...view, model }, { model: 'option-model' }),
            { status: 'unavailable', model: typeof model === 'string' ? model : '', reason: 'model_unavailable' },
        );
    }
    assert.equal(calls.length, 2);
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
    });
    const result = await est.countRequestTokens(request, { model: MODEL });
    assert.deepEqual(calls, [{ model: MODEL, ...request }]);
    assert.deepEqual(result, {
        status: 'ok',
        model: MODEL,
        total: 18342,
        accuracy: 'approx',
        tokenizer: { id: 't', family: 'f', encoding: '', version: 'v' },
        countedBy: 'hosted_tokenizer',
        scope: 'request',
        bound: 'upper',
        converted: true,
    });

    // bound is only ever 'upper'; converted only when true.
    const sideways = E.createTokenEstimator({
        countGateway: async () => okCount({ bound: 'lower', converted: 'yes' }),
    });
    const projected = await sideways.countRequestTokens(REQUEST, { model: MODEL });
    assert.equal(Object.hasOwn(projected, 'bound'), false);
    assert.equal(Object.hasOwn(projected, 'converted'), false);
});

test('countRequestTokens gateway failures and wrong scope: gateway stays unavailable, auto falls back to bytes', async () => {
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
        const est = E.createTokenEstimator({ countGateway: async () => reply });
        const gateway = await est.countRequestTokens(REQUEST, { model: MODEL, source: 'gateway' });
        assert.deepEqual(gateway, { status: 'unavailable', model: MODEL, reason }, JSON.stringify(reply));

        const auto = await est.countRequestTokens(REQUEST, { model: MODEL });
        assert.equal(auto.status, 'ok', JSON.stringify(reply));
        assert.equal(auto.accuracy, 'rough');
        assert.equal(auto.countedBy, 'bytes');
        assert.equal(auto.scope, 'request');
        assert.equal(auto.model, MODEL);
    }

    const throwing = E.createTokenEstimator({ countGateway: async () => { throw new Error('boom'); } });
    assert.deepEqual(
        await throwing.countRequestTokens(REQUEST, { model: MODEL, source: 'gateway' }),
        { status: 'unavailable', model: MODEL, reason: 'gateway_unavailable' },
    );
    assert.equal((await throwing.countRequestTokens(REQUEST, { model: MODEL })).accuracy, 'rough');
});

test('countRequestTokens bytes fallback counts content, tool calls and serialized request fields', async () => {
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
    const est = E.createTokenEstimator({ countGateway: async () => ({ status: 'unavailable', reason: 'count_failed' }) });
    const auto = await est.countRequestTokens(request, { model: MODEL });
    const bytesOnly = await est.countRequestTokens(request, { model: MODEL, source: 'bytes' });
    assert.equal(auto.status, 'ok');
    assert.equal(auto.total, Math.ceil(bytes / 3.35));
    assert.deepEqual(auto, bytesOnly);
});

test('countMessageTokens counts canonical text per message and returns a Map keyed by messageid', () => {
    const est = E.createTokenEstimator();
    const messages = [
        { messageid: 0, text: 'abc' },
        { messageid: 1, text: '' },
        { messageid: 2, text: '汉' },
        { messageid: 3, text: '<!--apercus-recall-->' },
        { messageid: 4, text: 'abcd<!--apercus-recall-->', is_system: true, extra: {} },
    ];
    for (const source of ['bytes', 'auto']) {
        const result = est.countMessageTokens(messages, { model: MODEL, source });
        assert.equal(result.status, 'ok');
        assert.equal(result.model, MODEL);
        assert.equal(result.counts instanceof Map, true);
        assert.deepEqual([...result.counts.entries()], [[0, 1], [1, 0], [2, 1], [3, 0], [4, 2]]);
        assert.equal(result.total, 4);
        assert.equal(result.accuracy, 'rough');
        assert.equal(result.tokenizer, E.BYTES_TOKENIZER);
        assert.equal(result.countedBy, 'bytes');
        assert.equal(result.scope, 'message_text');
    }

    const empty = est.countMessageTokens([], { model: MODEL });
    assert.equal(empty.status, 'ok');
    assert.equal(empty.total, 0);
    assert.equal(empty.counts.size, 0);

    // Current Gateway precheck has no text scope: gateway fails, auto does not
    // need the gateway at all.
    let called = 0;
    const withGateway = E.createTokenEstimator({ countGateway: async () => { called += 1; return okCount(); } });
    assert.deepEqual(
        withGateway.countMessageTokens(messages, { model: MODEL, source: 'gateway' }),
        { status: 'unavailable', model: MODEL, reason: 'scope_unavailable' },
    );
    assert.equal(withGateway.countMessageTokens(messages, { model: MODEL }).status, 'ok');
    assert.equal(called, 0);
});

test('countMessageTokens rejects malformed message views, models and sources', () => {
    const est = E.createTokenEstimator();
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
            est.countMessageTokens(messages, { model: MODEL }),
            { status: 'unavailable', model: MODEL, reason: 'messages_invalid' },
            JSON.stringify(messages),
        );
    }
    assert.deepEqual(
        est.countMessageTokens([], { model: '' }),
        { status: 'unavailable', model: '', reason: 'model_unavailable' },
    );
    assert.deepEqual(
        est.countMessageTokens([], { model: MODEL, source: 'weird' }),
        { status: 'unavailable', model: MODEL, reason: 'source_invalid' },
    );
});

test('estimateVisibleStoryTokens filters system, tool and ignored messages and sums per-message counts', () => {
    const est = E.createTokenEstimator();
    const messages = [
        { messageid: 0, text: 'ab', is_system: false },
        { messageid: 1, text: 'hidden', is_system: true },
        { messageid: 2, text: 'tool result', role: 'tool' },
        { messageid: 3, text: 'ignored', extra: { [Symbol.for('ignore')]: true } },
        { messageid: 4, text: '汉' },
        { messageid: 5, text: 'flagfalse', extra: { [Symbol.for('ignore')]: false } },
        { messageid: 6, text: 'a' },
        { messageid: 7, text: 'b' },
    ];
    for (const source of ['auto', 'bytes']) {
        const result = est.estimateVisibleStoryTokens(messages, { model: MODEL, source });
        // 'ab'=1, '汉'=1, 'flagfalse'=3, 'a'=1, 'b'=1 (per-message ceil then sum).
        assert.deepEqual(result, {
            status: 'ok',
            model: MODEL,
            total: 7,
            accuracy: 'rough',
            tokenizer: E.BYTES_TOKENIZER,
            countedBy: 'bytes',
            scope: 'visible_story',
        });
    }

    assert.equal(est.estimateVisibleStoryTokens([], { model: MODEL }).total, 0);
    const hiddenOnly = [
        { messageid: 0, text: 'x', is_system: true },
        { messageid: 1, text: 'y', role: 'tool' },
        { messageid: 2, text: 'z', extra: { [Symbol.for('ignore')]: 1 } },
    ];
    assert.equal(est.estimateVisibleStoryTokens(hiddenOnly, { model: MODEL }).total, 0);

    let called = 0;
    const withGateway = E.createTokenEstimator({ countGateway: async () => { called += 1; return okCount(); } });
    assert.deepEqual(
        withGateway.estimateVisibleStoryTokens(messages, { model: MODEL, source: 'gateway' }),
        { status: 'unavailable', model: MODEL, reason: 'scope_unavailable' },
    );
    assert.equal(withGateway.estimateVisibleStoryTokens(messages, { model: MODEL }).status, 'ok');
    assert.equal(called, 0);

    assert.deepEqual(
        est.estimateVisibleStoryTokens(null, { model: MODEL }),
        { status: 'unavailable', model: MODEL, reason: 'messages_invalid' },
    );
    assert.deepEqual(
        est.estimateVisibleStoryTokens([], { model: MODEL, source: 'weird' }),
        { status: 'unavailable', model: MODEL, reason: 'source_invalid' },
    );
});

test('estimateNextRequestTokens sums the breakdown, reserves 512 for an empty draft and marks the total rough', () => {
    const est = E.createTokenEstimator();
    const messages = [{ messageid: 0, text: 'abc' }]; // 1 token
    for (const draft of [null, undefined, '', []]) {
        const result = est.estimateNextRequestTokens({
            fixedTokens: 1000,
            messages,
            draft,
            recallReserve: 200,
            model: MODEL,
        });
        assert.deepEqual(result, {
            status: 'ok',
            model: MODEL,
            total: 1000 + 1 + 200 + 512,
            breakdown: { fixedTokens: 1000, historyTokens: 1, recallReserve: 200, draftTokens: 512 },
            accuracy: 'rough',
            componentAccuracy: { fixedTokens: 'rough', historyTokens: 'rough' },
            countedBy: 'bytes',
            scope: 'next_request_estimate',
        });
    }

    const withDraft = est.estimateNextRequestTokens({
        fixedTokens: 10,
        messages: [{ messageid: 0, text: '汉' }],
        draft: 'abcd',
        recallReserve: 5,
        model: MODEL,
    });
    assert.equal(withDraft.breakdown.draftTokens, 2);
    assert.equal(withDraft.breakdown.historyTokens, 1);
    assert.equal(withDraft.total, 18);

    // Array of strings / message views: sum bytes, then divide and round up.
    const arrayDraft = est.estimateNextRequestTokens({
        fixedTokens: 0,
        messages: [],
        draft: ['abc', { messageid: 1, text: 'def' }],
        recallReserve: 0,
        model: MODEL,
    });
    assert.equal(arrayDraft.breakdown.draftTokens, Math.ceil(6 / 3.35));
    assert.equal(arrayDraft.breakdown.historyTokens, 0);

    // A non-empty array holding only empty text is not the empty-draft case.
    const emptyText = est.estimateNextRequestTokens({
        fixedTokens: 0,
        messages: [],
        draft: [''],
        recallReserve: 0,
        model: MODEL,
    });
    assert.equal(emptyText.breakdown.draftTokens, 0);

    const exactFixed = est.estimateNextRequestTokens({
        fixedTokens: 100,
        messages: [{ messageid: 0, text: 'abc' }],
        draft: null,
        recallReserve: 0,
        model: MODEL,
        fixedTokensAccuracy: 'exact',
    });
    assert.equal(exactFixed.accuracy, 'rough');
    assert.deepEqual(exactFixed.componentAccuracy, { fixedTokens: 'exact', historyTokens: 'rough' });
    assert.equal(exactFixed.countedBy, 'bytes');
});

test('estimateNextRequestTokens validates inputs and propagates history unavailability', () => {
    const est = E.createTokenEstimator();
    const base = { fixedTokens: 1, messages: [], draft: '', recallReserve: 2, model: MODEL };

    assert.deepEqual(
        est.estimateNextRequestTokens({ ...base, fixedTokens: -1 }),
        { status: 'unavailable', model: MODEL, reason: 'fixedTokens_invalid' },
    );
    assert.deepEqual(
        est.estimateNextRequestTokens({ ...base, fixedTokens: 1.5 }),
        { status: 'unavailable', model: MODEL, reason: 'fixedTokens_invalid' },
    );
    assert.deepEqual(
        est.estimateNextRequestTokens({ ...base, fixedTokens: '1' }),
        { status: 'unavailable', model: MODEL, reason: 'fixedTokens_invalid' },
    );
    assert.deepEqual(
        est.estimateNextRequestTokens({ ...base, recallReserve: -1 }),
        { status: 'unavailable', model: MODEL, reason: 'recallReserve_invalid' },
    );
    assert.deepEqual(
        est.estimateNextRequestTokens({ ...base, recallReserve: 0.5 }),
        { status: 'unavailable', model: MODEL, reason: 'recallReserve_invalid' },
    );
    assert.deepEqual(
        est.estimateNextRequestTokens({ ...base, fixedTokensAccuracy: 'wild' }),
        { status: 'unavailable', model: MODEL, reason: 'accuracy_invalid' },
    );
    for (const draft of [5, {}, true, [5], [{ text: 5 }], [{ text: 'x', messageid: -1 }], [{ text: 'x', is_system: 1 }], [{ text: 'x', extra: 'x' }]]) {
        assert.deepEqual(
            est.estimateNextRequestTokens({ ...base, draft }),
            { status: 'unavailable', model: MODEL, reason: 'draft_invalid' },
            JSON.stringify(draft),
        );
    }
    assert.deepEqual(
        est.estimateNextRequestTokens({ ...base, model: '' }),
        { status: 'unavailable', model: '', reason: 'model_unavailable' },
    );
    assert.deepEqual(
        est.estimateNextRequestTokens({ ...base, source: 'weird' }),
        { status: 'unavailable', model: MODEL, reason: 'source_invalid' },
    );
    assert.deepEqual(
        est.estimateNextRequestTokens({ ...base, source: 'gateway' }),
        { status: 'unavailable', model: MODEL, reason: 'scope_unavailable' },
    );
    assert.deepEqual(
        est.estimateNextRequestTokens({ ...base, messages: 'nope' }),
        { status: 'unavailable', model: MODEL, reason: 'messages_invalid' },
    );
    assert.deepEqual(
        est.estimateNextRequestTokens(null),
        { status: 'unavailable', model: '', reason: 'model_unavailable' },
    );
});
