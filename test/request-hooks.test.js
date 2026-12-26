'use strict';

const { before, test } = require('node:test');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const path = require('node:path');

let H;
let E;

before(async () => {
    H = await import(pathToFileURL(path.join(__dirname, '..', 'ui', 'memory', 'request-hooks.mjs')).href);
    E = await import(pathToFileURL(path.join(__dirname, '..', 'ui', 'token', 'estimator.mjs')).href);
});

const REQUEST = { messages: [{ role: 'system', content: '系统提示' }, { role: 'user', content: '第 1 楼' }] };
const BODY = { model: 'model-a', messages: REQUEST.messages };
const CHAT_BODY = { model: 'model-a', messages: REQUEST.messages, task: 'state' };

const OK_COUNT = {
    ok: true,
    status: 200,
    json: {
        status: 'ok',
        model: 'model-a',
        source: 'gateway',
        total: 18342,
        accuracy: 'exact',
        scope: 'request',
        countedBy: 'official_count',
        tokenizer: { id: 't', family: 'f', version: 'v' },
    },
};

const OK_CHAT = { ok: true, status: 200, json: { text: '{"blocks":{}}' } };

// 录制型假传输：按路由给出结果。值为函数时按调用序号求值，值为 Error 时抛出。
function transport(replies) {
    const calls = [];
    async function request(route, options) {
        calls.push({ route, options });
        const reply = replies[route];
        if (reply instanceof Error) throw reply;
        return typeof reply === 'function' ? reply(calls.length) : reply;
    }
    request.calls = calls;
    return request;
}

function hooks(request, extra) {
    return H.createMemoryRequestHooks({
        request,
        currentModel: () => 'model-a',
        ...(extra || {}),
    });
}

test('request hooks: deps are validated and the estimator is exposed', () => {
    assert.throws(() => H.createMemoryRequestHooks(null), TypeError);
    assert.throws(() => H.createMemoryRequestHooks({ currentModel: () => 'm' }), TypeError);
    assert.throws(() => H.createMemoryRequestHooks({ request: async () => ({}) }), TypeError);
    const hook = hooks(transport({}));
    for (const key of ['countMessageTokens', 'countRequestTokens', 'estimateVisibleStoryTokens', 'estimateNextRequestTokens']) {
        assert.equal(typeof hook.estimator[key], 'function', key);
    }
    assert.equal(typeof hook.requestChat, 'function');
});

test('count: posts {model, messages} to /memory/count and projects the ok answer', async () => {
    const request = transport({ '/memory/count': OK_COUNT });
    const count = await hooks(request).countRequestTokens(REQUEST);
    assert.deepEqual(count, {
        status: 'ok',
        model: 'model-a',
        source: 'gateway',
        total: 18342,
        accuracy: 'exact',
        scope: 'request',
        countedBy: 'official_count',
        tokenizer: { id: 't', family: 'f', encoding: '', version: 'v' },
    });
    assert.equal(request.calls.length, 1);
    assert.equal(request.calls[0].route, '/memory/count');
    assert.equal(request.calls[0].options.method, 'POST');
    assert.deepEqual(JSON.parse(request.calls[0].options.body), BODY);
    assert.equal(request.calls[0].options.timeoutMs, Infinity);
});

test('count: forwards a request view with tools, tool_choice and response_format', async () => {
    const requestView = {
        messages: [
            { role: 'user', content: '查一下' },
            { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read_summaries', arguments: '{}' } }] },
            { role: 'tool', tool_call_id: 'c1', content: '{"items":[]}' },
        ],
        tools: [{ type: 'function', function: { name: 'read_summaries', parameters: { type: 'object' } } }],
        tool_choice: 'required',
        response_format: { type: 'json_schema', json_schema: { name: 'summary_events', schema: { type: 'array' } } },
    };
    const transportMock = transport({ '/memory/count': OK_COUNT });
    const count = await hooks(transportMock).countRequestTokens(requestView);
    assert.equal(count.status, 'ok');
    assert.equal(transportMock.calls.length, 1);
    assert.deepEqual(JSON.parse(transportMock.calls[0].options.body), { model: 'model-a', ...requestView });
});

test('count: a request view carrying model uses it and sends only the final body', async () => {
    const view = {
        model: 'view-model',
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
    const transportMock = transport({ '/memory/count': OK_COUNT });
    const count = await hooks(transportMock).countRequestTokens(view);
    assert.equal(count.status, 'ok');
    assert.equal(count.model, 'view-model');
    const { model: _model, ...rest } = view;
    assert.deepEqual(JSON.parse(transportMock.calls[0].options.body), { model: 'view-model', ...rest });

    // It also works when currentModel is unavailable; options.model loses to request.model.
    const noCurrent = H.createMemoryRequestHooks({
        request: transport({ '/memory/count': OK_COUNT }),
        currentModel: () => null,
    });
    const fromView = await noCurrent.countRequestTokens({ model: 'view-model', messages: REQUEST.messages });
    assert.equal(fromView.status, 'ok');
    assert.equal(fromView.model, 'view-model');
    const fromOption = await hooks(transport({ '/memory/count': OK_COUNT }))
        .countRequestTokens(REQUEST, { model: 'option-model' });
    assert.equal(fromOption.model, 'option-model');
    const viewWins = await hooks(transport({ '/memory/count': OK_COUNT }))
        .countRequestTokens({ model: 'view-model', messages: REQUEST.messages }, { model: 'option-model' });
    assert.equal(viewWins.model, 'view-model');

    // An invalid model in the request view fails closed without sending.
    const invalidTransport = transport({ '/memory/count': OK_COUNT });
    assert.deepEqual(
        await hooks(invalidTransport).countRequestTokens({ model: '', messages: REQUEST.messages }),
        { status: 'unavailable', reason: 'request_unavailable' },
    );
    assert.equal(invalidTransport.calls.length, 0);
});

test('count: keeps bound and converted only when the server gives them', async () => {
    const request = transport({
        '/memory/count': {
            ok: true,
            status: 200,
            json: {
                status: 'ok', total: 7, accuracy: 'approx', scope: 'request',
                countedBy: 'official_count', tokenizer: {}, bound: 'upper', converted: true,
            },
        },
    });
    const count = await hooks(request).countRequestTokens(REQUEST);
    assert.equal(count.status, 'ok');
    assert.equal(count.model, 'model-a');
    assert.equal(count.bound, 'upper');
    assert.equal(count.converted, true);
    assert.equal(count.accuracy, 'approx');
    assert.deepEqual(count.tokenizer, { id: '', family: '', encoding: '', version: '' });
});

test('count: unknown or missing accuracy and non-request scope fail as count_invalid_response', async () => {
    const invalidPayloads = [
        { status: 'ok', total: 7, accuracy: 'perfect', scope: 'request' },
        { status: 'ok', total: 7, scope: 'request' },
        { status: 'ok', total: 7, accuracy: 'exact', scope: 'text' },
        { status: 'ok', total: 7, accuracy: 'exact' },
        { status: 'ok', total: 7, accuracy: 'wild', scope: 'whole', countedBy: 7, bound: 'sideways', converted: 'yes' },
    ];
    for (const json of invalidPayloads) {
        const result = await hooks(transport({
            '/memory/count': { ok: true, status: 200, json },
        })).countRequestTokens(REQUEST);
        assert.deepEqual(result, { status: 'unavailable', reason: 'count_invalid_response' }, JSON.stringify(json));
    }
});

test('count: countedBy is omitted when missing or invalid instead of forging unknown', async () => {
    for (const extra of [{}, { countedBy: 7 }, { countedBy: '' }]) {
        const request = transport({
            '/memory/count': {
                ok: true,
                status: 200,
                json: {
                    status: 'ok',
                    total: 7,
                    accuracy: 'exact',
                    scope: 'request',
                    tokenizer: {},
                    ...extra,
                },
            },
        });
        const count = await hooks(request).countRequestTokens(REQUEST);
        assert.equal(count.status, 'ok', JSON.stringify(extra));
        assert.equal(count.source, 'gateway');
        assert.equal(Object.hasOwn(count, 'countedBy'), false, JSON.stringify(extra));
    }
});

test('count: a text-only count is not a request count; explicit bytes stays diagnostic and never calls the gateway', async () => {
    const textOnly = {
        ok: true,
        status: 200,
        json: { status: 'ok', total: 7, accuracy: 'exact', scope: 'text', countedBy: 'official_count' },
    };
    const gateway = await hooks(transport({ '/memory/count': textOnly })).countRequestTokens(REQUEST);
    assert.deepEqual(gateway, { status: 'unavailable', reason: 'count_invalid_response' });

    const bytesTransport = transport({ '/memory/count': textOnly });
    const bytes = await hooks(bytesTransport).countRequestTokens(REQUEST, { source: 'bytes' });
    assert.equal(bytes.status, 'ok');
    assert.equal(bytes.source, 'bytes');
    assert.equal(bytes.accuracy, 'rough');
    assert.equal(bytes.scope, 'request');
    assert.equal(bytes.tokenizer, E.BYTES_TOKENIZER);
    assert.equal(Object.hasOwn(bytes, 'countedBy'), false);
    assert.equal(bytesTransport.calls.length, 0);
});

test('count: a failed gateway stays unavailable; explicit bytes is diagnostic and never calls the gateway', async () => {
    const failure = {
        ok: true,
        status: 200,
        json: { status: 'unavailable', model: 'model-a', reason: 'count_unsupported' },
    };
    const defaultSource = await hooks(transport({ '/memory/count': failure })).countRequestTokens(REQUEST);
    assert.deepEqual(defaultSource, { status: 'unavailable', reason: 'count_unsupported' });

    const forced = await hooks(transport({ '/memory/count': failure }))
        .countRequestTokens(REQUEST, { source: 'gateway' });
    assert.deepEqual(forced, { status: 'unavailable', reason: 'count_unsupported' });

    const bytesOnly = transport({ '/memory/count': OK_COUNT });
    const result = await hooks(bytesOnly).countRequestTokens(REQUEST, { source: 'bytes' });
    assert.equal(result.status, 'ok');
    assert.equal(result.source, 'bytes');
    assert.equal(result.accuracy, 'rough');
    assert.equal(result.tokenizer, E.BYTES_TOKENIZER);
    assert.equal(Object.hasOwn(result, 'countedBy'), false);
    assert.equal(bytesOnly.calls.length, 0);
});

test('count: no model or no messages means unavailable and nothing is sent', async () => {
    const request = transport({ '/memory/count': OK_COUNT });
    const noModel = H.createMemoryRequestHooks({ request, currentModel: () => null });
    assert.deepEqual(await noModel.countRequestTokens(REQUEST), { status: 'unavailable', reason: 'request_unavailable' });
    assert.deepEqual(await noModel.requestAnalysis(REQUEST), { ok: false, kind: 'request_unavailable' });

    const blank = H.createMemoryRequestHooks({ request, currentModel: () => '' });
    assert.deepEqual(await blank.countRequestTokens(REQUEST), { status: 'unavailable', reason: 'request_unavailable' });

    assert.deepEqual(
        await hooks(request).countRequestTokens({ messages: 'not an array' }),
        { status: 'unavailable', reason: 'request_unavailable' },
    );
    assert.deepEqual(await hooks(request).countRequestTokens(null), { status: 'unavailable', reason: 'request_unavailable' });
    assert.deepEqual(
        await hooks(request).countRequestTokens({ ...REQUEST, temperature: 0.2 }),
        { status: 'unavailable', reason: 'request_unavailable' },
    );
    assert.equal(request.calls.length, 0);
});

test('count: unavailable answers, HTTP errors, timeouts and malformed ok answers are all unavailable for source gateway', async () => {
    const unavailable = await hooks(transport({
        '/memory/count': { ok: true, status: 200, json: { status: 'unavailable', model: 'model-a', reason: 'count_unsupported' } },
    })).countRequestTokens(REQUEST, { source: 'gateway' });
    assert.deepEqual(unavailable, { status: 'unavailable', reason: 'count_unsupported' });

    const withoutReason = await hooks(transport({
        '/memory/count': { ok: true, status: 200, json: { status: 'unavailable', model: 'model-a' } },
    })).countRequestTokens(REQUEST, { source: 'gateway' });
    assert.deepEqual(withoutReason, { status: 'unavailable', reason: 'count_invalid_response' });

    for (const reply of [
        { ok: false, status: 409, json: { error: { code: 'not_connected', message: '尚未完成 Apercus 网关账户绑定。' } } },
        { ok: false, status: 429, json: { error: { code: 'rate_limited', message: '请求过于频繁' } } },
        { ok: false, status: 502, json: { error: { code: 'binding_invalidated', message: 'key 失效' } } },
        { ok: false, status: 0, json: null, error: { code: 'timeout', message: '请求超时' } },
        { ok: false, status: 0, json: null, error: { code: 'network_error', message: '网络请求失败' } },
        { ok: false, status: 502, json: null, text: '<html>bad gateway</html>' },
        null,
        'garbage',
    ]) {
        const result = await hooks(transport({ '/memory/count': reply }))
            .countRequestTokens(REQUEST, { source: 'gateway' });
        assert.equal(result.status, 'unavailable', JSON.stringify(reply));
        assert.equal(Object.keys(result).length, 2);
    }

    for (const json of [
        { status: 'ok', total: -1 },
        { status: 'ok', total: '18' },
        { status: 'ok', total: 1.5 },
        { status: 'ok' },
        { status: 'counted', total: 5 },
        [],
    ]) {
        const result = await hooks(transport({ '/memory/count': { ok: true, status: 200, json } }))
            .countRequestTokens(REQUEST, { source: 'gateway' });
        assert.deepEqual(result, { status: 'unavailable', reason: 'count_invalid_response' }, JSON.stringify(json));
    }

    const thrown = await hooks(transport({ '/memory/count': new TypeError('fetch failed') }))
        .countRequestTokens(REQUEST, { source: 'gateway' });
    assert.deepEqual(thrown, { status: 'unavailable', reason: 'network_error' });
});

test('chat: posts the body with task to /memory/chat and returns the text', async () => {
    const request = transport({ '/memory/count': OK_COUNT, '/memory/chat': OK_CHAT });
    const hook = hooks(request);
    await hook.countRequestTokens(REQUEST);
    const analysis = await hook.requestAnalysis(REQUEST);
    assert.deepEqual(analysis, { ok: true, text: '{"blocks":{}}' });
    assert.equal(request.calls.length, 2);
    assert.equal(request.calls[1].route, '/memory/chat');
    assert.deepEqual(JSON.parse(request.calls[0].options.body), BODY);
    assert.deepEqual(JSON.parse(request.calls[1].options.body), CHAT_BODY);
    assert.equal(request.calls[1].options.timeoutMs, Infinity);
});

test('chat: requestChat sends summary/profile tasks and summary response_format', async () => {
    const responseFormat = {
        type: 'json_schema',
        json_schema: { name: 'summary_events', schema: { type: 'array', items: { type: 'object' } } },
    };
    const request = transport({ '/memory/chat': OK_CHAT });
    const hook = hooks(request);
    const summary = await hook.requestChat(REQUEST, { task: 'summary', responseFormat });
    assert.deepEqual(summary, { ok: true, text: '{"blocks":{}}' });
    assert.deepEqual(JSON.parse(request.calls[0].options.body), {
        model: 'model-a',
        messages: REQUEST.messages,
        task: 'summary',
        response_format: responseFormat,
    });

    const profile = await hook.requestChat(REQUEST, { task: 'profile' });
    assert.deepEqual(profile, { ok: true, text: '{"blocks":{}}' });
    assert.deepEqual(JSON.parse(request.calls[1].options.body), {
        model: 'model-a',
        messages: REQUEST.messages,
        task: 'profile',
    });

    const summaryPlain = await hook.requestChat(REQUEST, { task: 'summary' });
    assert.equal(summaryPlain.ok, true);
    assert.deepEqual(JSON.parse(request.calls[2].options.body), {
        model: 'model-a',
        messages: REQUEST.messages,
        task: 'summary',
    });
    assert.equal(request.calls.length, 3);

    for (const options of [
        { task: 'analysis' },
        { task: '' },
        { task: null },
        { task: 5 },
        { task: 'state', responseFormat },
        { task: 'profile', responseFormat },
        { task: 'summary', responseFormat: 'bad' },
        { task: 'summary', responseFormat: [] },
    ]) {
        assert.deepEqual(
            await hook.requestChat(REQUEST, options),
            { ok: false, kind: 'request_unavailable' },
            JSON.stringify(options),
        );
    }
    assert.equal(request.calls.length, 3);
});

test('chat: requestChat uses request.model when present and falls back to currentModel', async () => {
    const request = transport({ '/memory/chat': OK_CHAT });
    const noCurrent = H.createMemoryRequestHooks({ request, currentModel: () => null });
    const summary = await noCurrent.requestChat({ model: 'view-model', messages: REQUEST.messages }, { task: 'summary' });
    assert.equal(summary.ok, true);
    assert.deepEqual(JSON.parse(request.calls[0].options.body), {
        model: 'view-model',
        messages: REQUEST.messages,
        task: 'summary',
    });

    const fromCurrent = await hooks(transport({ '/memory/chat': OK_CHAT })).requestChat(REQUEST, { task: 'state' });
    assert.equal(fromCurrent.ok, true);

    const invalid = await hooks(transport({ '/memory/chat': OK_CHAT }))
        .requestChat({ model: '', messages: REQUEST.messages });
    assert.deepEqual(invalid, { ok: false, kind: 'request_unavailable' });
});

test('no plugin timeout: both routes ask for an unbounded request and never pass a signal', async () => {
    const request = transport({ '/memory/count': OK_COUNT, '/memory/chat': OK_CHAT });
    const hook = hooks(request);
    await hook.countRequestTokens(REQUEST);
    await hook.requestAnalysis(REQUEST);
    await hook.requestChat(REQUEST, { task: 'summary' });
    assert.deepEqual(request.calls.map((call) => call.options.timeoutMs), [Infinity, Infinity, Infinity]);
    assert.deepEqual(request.calls.map((call) => call.options.signal), [undefined, undefined, undefined]);
    // 旧版 timeouts 注入不再生效：即使传了也还是 Infinity。
    const ignored = transport({ '/memory/count': OK_COUNT, '/memory/chat': OK_CHAT });
    const withTimeouts = hooks(ignored, { timeouts: { count: 20, chat: 20 } });
    await withTimeouts.countRequestTokens(REQUEST);
    await withTimeouts.requestAnalysis(REQUEST);
    assert.deepEqual(ignored.calls.map((call) => call.options.timeoutMs), [Infinity, Infinity]);
});

test('chat: failures are reported by kind and never reject', async () => {
    const request = transport({ '/memory/chat': OK_CHAT });
    assert.deepEqual(await hooks(request).requestAnalysis(null), { ok: false, kind: 'request_unavailable' });

    const failed = await hooks(transport({
        '/memory/chat': { ok: false, status: 502, json: { error: { code: 'upstream_unavailable', message: '网关暂时不可用，请稍后重试。' } } },
    })).requestAnalysis(REQUEST);
    assert.deepEqual(failed, { ok: false, kind: 'request_failed', reason: 'upstream_unavailable' });

    const thrown = await hooks(transport({ '/memory/chat': new TypeError('fetch failed') })).requestAnalysis(REQUEST);
    assert.deepEqual(thrown, { ok: false, kind: 'request_failed', reason: 'network_error' });

    // 传输层交回的不是结果对象：按请求失败处理，带上通用原因。
    for (const reply of [null, 'garbage', undefined]) {
        const odd = await hooks(transport({ '/memory/chat': reply })).requestAnalysis(REQUEST);
        assert.deepEqual(odd, { ok: false, kind: 'request_failed', reason: 'request_failed' }, JSON.stringify(reply) ?? String(reply));
    }

    for (const reply of [{ ok: true, status: 200, json: {} }, { ok: true, status: 200, json: { text: 5 } }, { ok: true, status: 200, json: null }, { ok: true, status: 200, json: [] }]) {
        const invalid = await hooks(transport({ '/memory/chat': reply })).requestAnalysis(REQUEST);
        assert.deepEqual(invalid, { ok: false, kind: 'response_invalid' }, JSON.stringify(reply));
    }
});

test('count: the login-invalid handler runs only for failed requests, and its own failure changes nothing', async () => {
    const seen = [];
    const onLoginInvalid = async (result) => { seen.push(result); };
    const ok = await hooks(transport({ '/memory/count': OK_COUNT }), { onLoginInvalid }).countRequestTokens(REQUEST);
    assert.equal(ok.status, 'ok');
    assert.deepEqual(seen, []);

    const conflict = { ok: false, status: 409, json: { error: { code: 'not_connected', message: '登录已失效或已撤销，请重新连接 Apercus 网关。' } } };
    const failed = await hooks(transport({ '/memory/count': conflict }), { onLoginInvalid })
        .countRequestTokens(REQUEST, { source: 'gateway' });
    assert.deepEqual(failed, { status: 'unavailable', reason: 'not_connected' });
    assert.equal(seen.length, 1);
    assert.equal(seen[0], conflict);

    // The default background source is still gateway, so the failure is reported.
    const defaultFailure = await hooks(transport({ '/memory/count': conflict }), { onLoginInvalid }).countRequestTokens(REQUEST);
    assert.deepEqual(defaultFailure, { status: 'unavailable', reason: 'not_connected' });
    assert.equal(seen.length, 2);

    const exploding = await hooks(transport({ '/memory/count': conflict }), {
        onLoginInvalid: async () => { throw new Error('cleanup failed'); },
    }).countRequestTokens(REQUEST, { source: 'gateway' });
    assert.deepEqual(exploding, { status: 'unavailable', reason: 'not_connected' });
});

test('chat: the login-invalid handler runs only for failed requests, and its own failure changes nothing', async () => {
    const seen = [];
    const onLoginInvalid = async (result) => { seen.push(result.status); };
    const ok = await hooks(transport({ '/memory/chat': OK_CHAT }), { onLoginInvalid }).requestAnalysis(REQUEST);
    assert.equal(ok.ok, true);
    assert.deepEqual(seen, []);

    const conflict = { ok: false, status: 409, json: { error: { code: 'not_connected', message: '登录已失效或已撤销，请重新连接 Apercus 网关。' } } };
    const failed = await hooks(transport({ '/memory/chat': conflict }), { onLoginInvalid }).requestAnalysis(REQUEST);
    assert.equal(failed.ok, false);
    assert.deepEqual(seen, [409]);

    const exploding = await hooks(transport({ '/memory/chat': conflict }), {
        onLoginInvalid: async () => { throw new Error('cleanup failed'); },
    }).requestAnalysis(REQUEST);
    assert.deepEqual(exploding, { ok: false, kind: 'request_failed', reason: 'not_connected' });
});
