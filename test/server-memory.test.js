'use strict';

// POST /memory/count 与 POST /memory/chat 的行为锁定：身份、同源写闸、绑定、严格
// 请求体、固定上游目标、失败映射与 key 刷新语义。helper 与 server-plan.test.js 同款
// （假 req/res、录制型假 fetch），保持各文件独立、无共享运行时。

const test = require('node:test');
const assert = require('node:assert/strict');

const { createCore } = require('../server/core.js');

// 断言字面域名，不从被测模块导出的常量推导：常量被改动时测试必须先红。
const CHAT_URL = 'https://api.apercus.ai/v1/chat/completions';
const COUNT_URL = 'https://api.apercus.ai/v1/chat/completions/count';
const BINDING = 'agw_memory_binding';
const LOGIN_CREDENTIAL = 'login_credential_should_never_leave';
const MODEL = 'model-a';
const CONTENT = [{ role: 'system', content: '系统提示' }, { role: 'user', content: '第 1 楼：……' }];

const MESSAGES = {
    forbidden: '未登录或会话无效。',
    origin: '跨源写请求被拒绝。',
    notConnected: '尚未完成 Apercus 网关账户绑定。',
    loginInvalid: '登录已失效或已撤销，请重新连接 Apercus 网关。',
    conflict: '登录状态已变更，本次操作已取消，请重试。',
    upstream: '网关暂时不可用，请稍后重试。',
};

const GATEWAY_COUNT = {
    object: 'chat.completions.count',
    model: 'upstream-echoed-model',
    input_tokens: 18342,
    accuracy: 'exact',
    scope: 'request',
    counted_by: 'official_count',
    converted: true,
    accuracy_basis: 'measured:2026-12-24:n=5',
    tokenizer: { id: 'DeepSeek-V4.1-Flash-1214', family: 'deepseek', encoding: '', version: 'hf:rev-1' },
    usage_note: 'dropped by the projection',
};

const ROUTES = {
    count: { handler: 'memoryCount', path: '/api/plugins/apercus-gateway/memory/count', url: COUNT_URL },
    chat: { handler: 'memoryChat', path: '/api/plugins/apercus-gateway/memory/chat', url: CHAT_URL },
};

function makeRes() {
    const headers = {};
    return {
        statusCode: 200,
        headers,
        body: '',
        setHeader(name, value) {
            headers[name.toLowerCase()] = value;
        },
        end(value) {
            this.body = value || '';
        },
    };
}

async function call(handler, req) {
    const res = makeRes();
    await handler(req, res);
    return {
        statusCode: res.statusCode,
        headers: res.headers,
        body: res.body,
        json: () => JSON.parse(res.body),
    };
}

function streamOf(text) {
    const bytes = Buffer.from(text, 'utf8');
    return new ReadableStream({
        start(controller) {
            controller.enqueue(new Uint8Array(bytes));
            controller.close();
        },
    });
}

function completionBody(text) {
    return JSON.stringify({ choices: [{ message: { role: 'assistant', content: text } }] });
}

function makeFetch(result) {
    const calls = [];
    async function fetchImpl(url, options) {
        calls.push({ url, options });
        return typeof result === 'function' ? result(url, options, calls.length) : result;
    }
    fetchImpl.calls = calls;
    return fetchImpl;
}

// 永不返回的上游：用来确认插件不设超时、不带 signal。
function hangingFetch() {
    const calls = [];
    function fetchImpl(url, options) {
        calls.push({ url, options });
        return new Promise(() => {});
    }
    fetchImpl.calls = calls;
    return fetchImpl;
}

function gatewayClientOf(options) {
    const config = options || {};
    const meKey = [];
    return {
        meKey,
        client: {
            async startConnect() { throw new Error('not used'); },
            async pollConnect() { throw new Error('not used'); },
            async logout() { return { status: 'logged_out' }; },
            async fetchMeKey(credential) {
                meKey.push(credential);
                if (config.meKeyGate) await config.meKeyGate.promise;
                if (config.meKeyUnauthorized) {
                    const error = new Error('me/key unauthorized');
                    error.unauthorized = true;
                    throw error;
                }
                if (config.meKeyError) throw new Error('me/key failed');
                return { key: 'agw_key_after_reset', username: 'alice' };
            },
            async fetchKeys() { return { keys: [] }; },
            async fetchModels() { return { items: [] }; },
            async fetchBalance() { return {}; },
        },
    };
}

function buildCore(overrides) {
    const options = overrides || {};
    const gateway = options.gateway || gatewayClientOf(options);
    const refreshCalls = [];
    // 可变的绑定记录：刷新 key 之后 readBinding 必须回新 key（刷新流程写后会复读核对）。
    const binding = { record: options.record === undefined ? BINDING : options.record };
    let clock = 1000;
    // 默认假上游每次调用都给一个新的流：同一个响应对象不能被读两次。
    const fetchImpl = options.fetchImpl
        || makeFetch(() => ({ status: 200, body: streamOf(completionBody('{"ok":1}')) }));
    const core = createCore({
        readBinding: options.readBinding || (async () => binding.record),
        clearBinding: options.clearBinding || (async () => {
            binding.record = null;
            return true;
        }),
        refreshKey: options.noRefreshKey
            ? null
            : async (directories, key, username) => {
                refreshCalls.push({ directories, key });
                if (options.failRefresh) return false;
                binding.record = typeof binding.record === 'string'
                    ? key
                    : { ...binding.record, key, username };
                return true;
            },
        gatewayClient: gateway.client,
        fetchImpl,
        now: options.now || (() => clock),
        maxBytes: options.maxBytes,
        memoryChatRateLimitPerMinute: options.memoryChatRateLimitPerMinute,
        memoryCountRateLimitPerMinute: options.memoryCountRateLimitPerMinute,
        relayRuntime: options.relayRuntime,
    });
    return { core, gateway, refreshCalls, fetchImpl, binding, tick: (ms) => { clock += ms; } };
}

function memoryReq(route, overrides) {
    const extra = overrides || {};
    return {
        method: 'POST',
        url: ROUTES[route].path,
        headers: { host: 'localhost:8000', origin: 'http://localhost:8000', ...(extra.headers || {}) },
        user: 'user' in extra ? extra.user : { directories: { root: '/u/alice' } },
        body: 'body' in extra ? extra.body : { model: MODEL, messages: CONTENT },
    };
}

function assertNoStore(result) {
    assert.equal(result.headers['cache-control'], 'no-store');
}

for (const [route, spec] of Object.entries(ROUTES)) {
    const invoke = (core, overrides) => call(core.handlers[spec.handler], memoryReq(route, overrides));

    test(`memory ${route}: missing req.user is 401; cross-origin is 403; no binding is 409 not_connected`, async () => {
        const missing = await invoke(buildCore().core, { user: undefined });
        assert.equal(missing.statusCode, 401);
        assert.equal(missing.json().error.code, 'unauthorized');
        assert.equal(missing.json().error.message, MESSAGES.forbidden);
        assertNoStore(missing);

        const cross = await invoke(buildCore().core, { headers: { origin: 'https://evil.example' } });
        assert.equal(cross.statusCode, 403);
        assert.equal(cross.json().error.code, 'origin_forbidden');
        assert.equal(cross.json().error.message, MESSAGES.origin);

        const unbound = buildCore({ readBinding: async () => null });
        const result = await invoke(unbound.core);
        assert.equal(result.statusCode, 409);
        assert.equal(result.json().error.code, 'not_connected');
        assert.equal(result.json().error.message, MESSAGES.notConnected);
        assert.equal(unbound.gateway.meKey.length, 0);
    });

    test(`memory ${route}: reconciles relay mapping before the upstream call`, async () => {
        const order = [];
        const relayRuntime = {
            isListening: () => true,
            getUsableFaces: () => [],
            getOrigin: () => 'http://127.0.0.1:17861',
            baseUrlForFace: () => null,
            activate: () => false,
            revokeRoot: (root) => { order.push(`revoke:${root}`); },
        };
        const built = buildCore({
            relayRuntime,
            fetchImpl: async () => {
                order.push('fetch');
                return { status: 200, body: streamOf(completionBody('{"ok":1}')) };
            },
        });
        const result = await invoke(built.core);
        assert.equal(result.statusCode, 200, result.body.slice(0, 120));
        assert.deepEqual(order, ['revoke:/u/alice', 'fetch'],
            'memory routes must reconcile the relay mapping before resolving the binding and calling upstream');
    });

    test(`memory ${route}: strict body whitelist rejects unknown fields and malformed messages`, async () => {
        const bad = [
            {},
            { model: MODEL },
            { messages: CONTENT },
            { model: MODEL, messages: CONTENT, temperature: 0.9 },
            { model: MODEL, messages: CONTENT, max_tokens: 10 },
            { model: '', messages: CONTENT },
            { model: 'm'.repeat(513), messages: CONTENT },
            { model: 7, messages: CONTENT },
            { model: MODEL, messages: [] },
            { model: MODEL, messages: 'hello' },
            { model: MODEL, messages: [{ role: 'user' }] },
            { model: MODEL, messages: [{ role: 'user', content: 'hi', name: 'narrator' }] },
            { model: MODEL, messages: [{ role: 'tool', content: 'hi' }] },
            { model: MODEL, messages: [{ role: 'user', content: '' }] },
            { model: MODEL, messages: [{ role: 'user', content: 42 }] },
            { model: MODEL, messages: [{ role: 'assistant', content: '' }] },
            { model: MODEL, messages: [{ role: 'assistant' }] },
            { model: MODEL, messages: [{ role: 'bogus', content: 'x' }] },
            ...(route === 'chat'
                ? [{ model: MODEL, messages: Array.from({ length: 65 }, () => ({ role: 'user', content: 'x' })) }]
                : []),
            'not json',
            null,
        ];
        for (const body of bad) {
            const built = buildCore();
            const result = await invoke(built.core, { body });
            assert.equal(result.statusCode, 422, JSON.stringify(body).slice(0, 80));
            assert.equal(result.json().error.code, 'invalid_request');
            // 被拒的请求体不得到达上游，也不得出现在响应里。
            assert.ok(!result.body.includes('system'));
            assert.equal(built.fetchImpl.calls.length, 0, `upstream called for ${JSON.stringify(body).slice(0, 60)}`);
        }
    });

    test(`memory ${route}: exact bounds pass and the 4 MiB body limit gates before the upstream call`, async () => {
        const exact = { model: 'm'.repeat(512), messages: Array.from({ length: 64 }, () => ({ role: 'user', content: 'x'.repeat(4096) })) };
        const built = buildCore();
        const result = await invoke(built.core, { body: exact });
        assert.equal(result.statusCode, 200, result.body.slice(0, 120));
        assert.equal(built.fetchImpl.calls.length, 1);
        const sent = built.fetchImpl.calls[0];
        assert.equal(sent.url, spec.url);
        assert.deepEqual(JSON.parse(sent.options.body).messages.length, 64);

        if (route === 'count') {
            // /memory/count 不设固定条数上限（/memory/chat 的 64 条限制不适用于它）。
            const long = {
                model: MODEL,
                messages: Array.from({ length: 128 }, () => ({ role: 'user', content: 'x' })),
            };
            const longBuilt = buildCore();
            const longResult = await invoke(longBuilt.core, { body: long });
            assert.equal(longResult.statusCode, 200, longResult.body.slice(0, 120));
            assert.equal(longBuilt.fetchImpl.calls.length, 1);
            assert.equal(JSON.parse(longBuilt.fetchImpl.calls[0].options.body).messages.length, 128);
        }

        // 单条 1,000,000 字符与合计 2,000,000 字符（ASCII，约 2 MiB 体）都要能到达上游。
        const single = { model: MODEL, messages: [{ role: 'user', content: 'x'.repeat(1000000) }] };
        const one = buildCore();
        const singleResult = await invoke(one.core, { body: single });
        assert.equal(singleResult.statusCode, 200, singleResult.body.slice(0, 120));
        assert.equal(one.fetchImpl.calls.length, 1);

        const total = { model: MODEL, messages: [
            { role: 'user', content: 'x'.repeat(1000000) },
            { role: 'assistant', content: 'y'.repeat(1000000) },
        ] };
        const both = buildCore();
        const totalResult = await invoke(both.core, { body: total });
        assert.equal(totalResult.statusCode, 200, totalResult.body.slice(0, 120));
        assert.equal(both.fetchImpl.calls.length, 1);

        // 1,000,000 CJK 字符约 3 MiB，仍在 4 MiB 体上限内。
        const cjk = { model: MODEL, messages: [{ role: 'user', content: '汉'.repeat(1000000) }] };
        const wide = buildCore();
        const passed = await invoke(wide.core, { body: cjk });
        assert.equal(passed.statusCode, 200, passed.body.slice(0, 120));
        assert.equal(wide.fetchImpl.calls.length, 1);

        const allowedLength = buildCore();
        const allowed = await invoke(allowedLength.core, {
            headers: { 'content-length': String(4 * 1024 * 1024) },
        });
        assert.equal(allowed.statusCode, 200, allowed.body.slice(0, 120));

        const oversized = buildCore();
        const rejected = await invoke(oversized.core, {
            headers: { 'content-length': String(4 * 1024 * 1024 + 1) },
        });
        assert.equal(rejected.statusCode, 422);
        assert.equal(oversized.fetchImpl.calls.length, 0);
    });

    test(`memory ${route}: a query-plane 401 during key refresh clears the login and answers 409 login invalid`, async () => {
        const fetchImpl = makeFetch({ status: 401, body: streamOf('') });
        const built = buildCore({
            fetchImpl,
            record: { key: BINDING, loginCredential: LOGIN_CREDENTIAL, username: 'alice' },
            gateway: gatewayClientOf({ meKeyUnauthorized: true }),
        });
        const result = await invoke(built.core);
        assert.equal(result.statusCode, 409);
        assert.equal(result.json().error.code, 'not_connected');
        assert.equal(result.json().error.message, MESSAGES.loginInvalid);
        assert.equal(fetchImpl.calls.length, 1, 'no resend after a failed refresh');
        assert.deepEqual(built.gateway.meKey, [LOGIN_CREDENTIAL]);
        assert.equal(built.refreshCalls.length, 0);
        assert.equal(built.binding.record, null);
        assertNoStore(result);
    });

    test(`memory ${route}: a refresh that cannot write the envelope stays 502 binding_invalidated without a resend`, async () => {
        const fetchImpl = makeFetch({ status: 401, body: streamOf('') });
        const original = { key: BINDING, loginCredential: LOGIN_CREDENTIAL, username: 'alice' };
        const built = buildCore({
            fetchImpl,
            record: original,
            failRefresh: true,
        });
        const result = await invoke(built.core);
        assert.equal(result.statusCode, 502);
        assert.equal(result.json().error.code, 'binding_invalidated');
        assert.equal(fetchImpl.calls.length, 1, 'no resend after a failed refresh');
        assert.deepEqual(built.gateway.meKey, [LOGIN_CREDENTIAL]);
        assert.deepEqual(built.refreshCalls, [{ directories: { root: '/u/alice' }, key: 'agw_key_after_reset' }]);
        assert.deepEqual(built.binding.record, original);
        assertNoStore(result);

        // A failing me/key fetch is the same: no resend, no refresh write.
        const meKeyFails = buildCore({
            fetchImpl: makeFetch({ status: 401, body: streamOf('') }),
            record: { key: BINDING, loginCredential: LOGIN_CREDENTIAL, username: 'alice' },
            gateway: gatewayClientOf({ meKeyError: true }),
        });
        const failed = await invoke(meKeyFails.core);
        assert.equal(failed.statusCode, 502);
        assert.equal(failed.json().error.code, 'binding_invalidated');
        assert.equal(meKeyFails.fetchImpl.calls.length, 1, 'no resend after a failed me/key');
        assert.deepEqual(meKeyFails.gateway.meKey, [LOGIN_CREDENTIAL]);
        assert.equal(meKeyFails.refreshCalls.length, 0);
    });

    test(`memory ${route}: a logout racing the me/key fetch answers 409 conflict and writes no envelope`, async () => {
        let release;
        const gate = new Promise((resolve) => { release = resolve; });
        const gateway = gatewayClientOf({ meKeyGate: { promise: gate } });
        const fetchImpl = makeFetch({ status: 401, body: streamOf('') });
        const built = buildCore({
            fetchImpl,
            gateway,
            record: { key: BINDING, loginCredential: LOGIN_CREDENTIAL, username: 'alice' },
        });
        const pending = invoke(built.core);
        for (let attempt = 0; attempt < 20 && gateway.meKey.length === 0; attempt += 1) {
            await new Promise((resolve) => setImmediate(resolve));
        }
        assert.deepEqual(gateway.meKey, [LOGIN_CREDENTIAL]);
        const logout = await call(built.core.handlers.logout, memoryReq(route));
        assert.equal(logout.statusCode, 200);
        release();
        const result = await pending;
        assert.equal(result.statusCode, 409);
        assert.equal(result.json().error.code, 'not_connected');
        assert.equal(result.json().error.message, MESSAGES.conflict);
        assert.equal(fetchImpl.calls.length, 1, 'no resend after the cancelled refresh');
        assert.equal(built.refreshCalls.length, 0);
        assert.equal(built.binding.record, null);
        assertNoStore(result);
    });
}

test('count: forwards tools, tool_choice and response_format and rebuilds tool messages', async () => {
    const toolCall = (id, args) => ({
        id,
        type: 'function',
        function: { name: 'read_summaries', arguments: args },
    });
    const tools = [{
        type: 'function',
        function: {
            name: 'read_summaries',
            description: '检索摘要',
            parameters: { type: 'object', properties: { q: { type: 'array' } } },
        },
    }];
    const responseFormat = {
        type: 'json_schema',
        json_schema: { name: 'summary_events', schema: { type: 'array', items: { type: 'object' } } },
    };
    const body = {
        model: MODEL,
        messages: [
            { role: 'system', content: '系统提示' },
            { role: 'user', content: '查一下旧钥匙' },
            { role: 'assistant', content: '', tool_calls: [toolCall('call_1', '{"q":["钥匙"]}')] },
            { role: 'assistant', tool_calls: [toolCall('call_2', '{}')] },
            { role: 'tool', tool_call_id: 'call_1', content: '{"items":[]}' },
        ],
        tools,
        tool_choice: 'required',
        response_format: responseFormat,
    };
    const fetchImpl = makeFetch({ status: 200, body: streamOf(JSON.stringify(GATEWAY_COUNT)) });
    const built = buildCore({ fetchImpl });
    const result = await call(built.core.handlers.memoryCount, memoryReq('count', { body }));
    assert.equal(result.statusCode, 200, result.body);
    assert.equal(fetchImpl.calls.length, 1);
    assert.equal(fetchImpl.calls[0].url, COUNT_URL);
    assert.deepEqual(JSON.parse(fetchImpl.calls[0].options.body), {
        model: MODEL,
        messages: [
            { role: 'system', content: '系统提示' },
            { role: 'user', content: '查一下旧钥匙' },
            { role: 'assistant', content: '', tool_calls: [toolCall('call_1', '{"q":["钥匙"]}')] },
            { role: 'assistant', tool_calls: [toolCall('call_2', '{}')] },
            { role: 'tool', content: '{"items":[]}', tool_call_id: 'call_1' },
        ],
        tools,
        tool_choice: 'required',
        response_format: responseFormat,
    });

    // tool_choice 也接受 function 对象形式；没有 tools 时不能出现。
    const objectChoice = {
        model: MODEL,
        messages: [{ role: 'user', content: 'hi' }],
        tools,
        tool_choice: { type: 'function', function: { name: 'read_summaries' } },
    };
    const second = buildCore({ fetchImpl: makeFetch({ status: 200, body: streamOf(JSON.stringify(GATEWAY_COUNT)) }) });
    const accepted = await call(second.core.handlers.memoryCount, memoryReq('count', { body: objectChoice }));
    assert.equal(accepted.statusCode, 200, accepted.body);
    assert.deepEqual(
        JSON.parse(second.fetchImpl.calls[0].options.body).tool_choice,
        { type: 'function', function: { name: 'read_summaries' } },
    );
});

test('count: rejects malformed messages, tool calls, tools, tool_choice and response_format', async () => {
    const call0 = { id: 'c1', type: 'function', function: { name: 'f', arguments: '{}' } };
    const validTool = { type: 'function', function: { name: 'f', parameters: { type: 'object' } } };
    const bad = [
        { model: MODEL, messages: CONTENT, tools: [] },
        { model: MODEL, messages: CONTENT, tools: 'x' },
        { model: MODEL, messages: CONTENT, tools: [null] },
        { model: MODEL, messages: CONTENT, tools: ['x'] },
        { model: MODEL, messages: CONTENT, tools: Array.from({ length: 9 }, () => validTool) },
        { model: MODEL, messages: CONTENT, tools: [{ type: 'function', function: { name: 'f', description: 'x'.repeat(32768) } }] },
        { model: MODEL, messages: CONTENT, tool_choice: 'auto' },
        { model: MODEL, messages: CONTENT, tool_choice: 'any' },
        { model: MODEL, messages: CONTENT, tools: [validTool], tool_choice: null },
        { model: MODEL, messages: CONTENT, tools: [validTool], tool_choice: 7 },
        { model: MODEL, messages: CONTENT, tools: [validTool], tool_choice: { type: 'function', function: { name: '' } } },
        { model: MODEL, messages: CONTENT, tools: [validTool], tool_choice: { type: 'function', function: { name: 'n'.repeat(129) } } },
        { model: MODEL, messages: CONTENT, tools: [validTool], tool_choice: { type: 'function', function: { name: 'f', extra: 1 } } },
        { model: MODEL, messages: CONTENT, tools: [validTool], tool_choice: { type: 'other', function: { name: 'f' } } },
        { model: MODEL, messages: CONTENT, tools: [validTool], tool_choice: { type: 'function', function: { name: 'f' }, extra: 1 } },
        { model: MODEL, messages: CONTENT, response_format: [] },
        { model: MODEL, messages: CONTENT, response_format: 'json' },
        { model: MODEL, messages: CONTENT, response_format: { type: 'json_schema', schema: { x: 'x'.repeat(65536) } } },
        { model: MODEL, messages: [{ role: 'system', content: '' }] },
        { model: MODEL, messages: [{ role: 'system' }] },
        { model: MODEL, messages: [{ role: 'tool', content: 'r' }] },
        { model: MODEL, messages: [{ role: 'tool', tool_call_id: 'c1' }] },
        { model: MODEL, messages: [{ role: 'tool', tool_call_id: '', content: 'r' }] },
        { model: MODEL, messages: [{ role: 'tool', tool_call_id: 'c'.repeat(129), content: 'r' }] },
        { model: MODEL, messages: [{ role: 'tool', tool_call_id: 7, content: 'r' }] },
        { model: MODEL, messages: [{ role: 'tool', tool_call_id: 'c1', content: '', }] },
        { model: MODEL, messages: [{ role: 'user', content: 'x', tool_call_id: 'c1' }] },
        { model: MODEL, messages: [{ role: 'assistant', content: 'x', tool_call_id: 'c1' }] },
        { model: MODEL, messages: [{ role: 'assistant', content: 'x', tool_calls: [] }] },
        { model: MODEL, messages: [{ role: 'assistant', content: 'x', tool_calls: 'x' }] },
        { model: MODEL, messages: [{ role: 'assistant', content: 'x', tool_calls: Array.from({ length: 17 }, (_, i) => ({ ...call0, id: `c${i}` })) }] },
        { model: MODEL, messages: [{ role: 'assistant', content: 'x', tool_calls: [{ ...call0, extra: 1 }] }] },
        { model: MODEL, messages: [{ role: 'assistant', content: 'x', tool_calls: [{ ...call0, type: 'other' }] }] },
        { model: MODEL, messages: [{ role: 'assistant', content: 'x', tool_calls: [{ ...call0, id: '' }] }] },
        { model: MODEL, messages: [{ role: 'assistant', content: 'x', tool_calls: [{ ...call0, id: 'c'.repeat(129) }] }] },
        { model: MODEL, messages: [{ role: 'assistant', content: 'x', tool_calls: [{ ...call0, function: { name: '', arguments: '{}' } }] }] },
        { model: MODEL, messages: [{ role: 'assistant', content: 'x', tool_calls: [{ ...call0, function: { name: 'f', arguments: 5 } }] }] },
        { model: MODEL, messages: [{ role: 'assistant', content: 'x', tool_calls: [{ ...call0, function: { name: 'f', arguments: 'x'.repeat(131073) } }] }] },
        { model: MODEL, messages: [{ role: 'assistant', content: 'x', tool_calls: [{ ...call0, function: { name: 'f', arguments: '{}', extra: 1 } }] }] },
        { model: MODEL, messages: [{ role: 'assistant', content: 'x', tool_calls: [{ ...call0, function: { name: 'f' } }] }] },
        { model: MODEL, messages: [{ role: 'assistant', content: 'x', tool_calls: [{ ...call0, function: null }] }] },
        { model: MODEL, messages: [{ role: 'assistant', content: 'x', tool_calls: [{ ...call0, function: [] }] }] },
        { model: MODEL, messages: [{ role: 'user', content: 'x', tool_calls: [call0] }] },
        { model: MODEL, messages: [{ role: 'system', content: 'x', tool_calls: [call0] }] },
        { model: MODEL, messages: [{ role: 'tool', content: 'r', tool_call_id: 'c1', tool_calls: [call0] }] },
        { model: MODEL, messages: [{ role: 'assistant', content: 'x'.repeat(1000001), tool_calls: [call0] }] },
        { model: MODEL, messages: [{ role: 'user', content: 'x'.repeat(1000001) }] },
        { model: MODEL, messages: Array.from({ length: 3 }, () => ({ role: 'user', content: 'x'.repeat(700000) })) },
        { model: MODEL, messages: [{ role: 'user', content: '汉'.repeat(1000000) }, { role: 'user', content: '汉'.repeat(1000000) }] },
    ];
    for (const body of bad) {
        const built = buildCore();
        const result = await call(built.core.handlers.memoryCount, memoryReq('count', { body }));
        assert.equal(result.statusCode, 422, JSON.stringify(body).slice(0, 100));
        assert.equal(result.json().error.code, 'invalid_request');
        assert.equal(built.fetchImpl.calls.length, 0);
    }
});

test('chat: task selects max_tokens and summary forwards response_format', async () => {
    const responseFormat = {
        type: 'json_schema',
        json_schema: { name: 'summary_events', schema: { type: 'array', items: { type: 'object' } } },
    };
    const cases = [
        { body: { model: MODEL, messages: CONTENT, task: 'state' }, expected: { model: MODEL, messages: CONTENT, temperature: 0.2, max_tokens: 2048 } },
        { body: { model: MODEL, messages: CONTENT, task: 'summary' }, expected: { model: MODEL, messages: CONTENT, temperature: 0.2, max_tokens: 2048 } },
        { body: { model: MODEL, messages: CONTENT, task: 'summary', response_format: responseFormat }, expected: { model: MODEL, messages: CONTENT, temperature: 0.2, max_tokens: 2048, response_format: responseFormat } },
        { body: { model: MODEL, messages: CONTENT, task: 'profile' }, expected: { model: MODEL, messages: CONTENT, temperature: 0.2, max_tokens: 16384 } },
    ];
    for (const item of cases) {
        const fetchImpl = makeFetch({ status: 200, body: streamOf(completionBody('ok')) });
        const built = buildCore({ fetchImpl });
        const result = await call(built.core.handlers.memoryChat, memoryReq('chat', { body: item.body }));
        assert.equal(result.statusCode, 200, result.body);
        assert.deepEqual(result.json(), { text: 'ok' });
        assert.equal(fetchImpl.calls.length, 1);
        assert.equal(fetchImpl.calls[0].url, CHAT_URL);
        assert.deepEqual(JSON.parse(fetchImpl.calls[0].options.body), item.expected);
    }
});

test('chat: rejects invalid task, response_format and message shapes', async () => {
    const bad = [
        { model: MODEL, messages: CONTENT, temperature: 0.2 },
        { model: MODEL, messages: CONTENT, task: 'analysis' },
        { model: MODEL, messages: CONTENT, task: '' },
        { model: MODEL, messages: CONTENT, task: null },
        { model: MODEL, messages: CONTENT, task: 5 },
        { model: MODEL, messages: CONTENT, response_format: { type: 'json_object' } },
        { model: MODEL, messages: CONTENT, task: 'state', response_format: { type: 'json_object' } },
        { model: MODEL, messages: CONTENT, task: 'profile', response_format: { type: 'json_object' } },
        { model: MODEL, messages: CONTENT, task: 'summary', response_format: null },
        { model: MODEL, messages: CONTENT, task: 'summary', response_format: [] },
        { model: MODEL, messages: CONTENT, task: 'summary', response_format: 'json' },
        { model: MODEL, messages: CONTENT, task: 'summary', response_format: { type: 'json_schema', schema: { x: 'x'.repeat(65536) } } },
        { model: MODEL, messages: [{ role: 'tool', content: 'r' }] },
        { model: MODEL, messages: [{ role: 'user', content: 'x', name: 'narrator' }] },
        { model: MODEL, messages: [{ role: 'user', content: '' }] },
        { model: MODEL, messages: [{ role: 'system' }] },
        { model: MODEL, messages: [{ role: 'assistant', content: '' }] },
        { model: MODEL, messages: [{ role: 'assistant', content: 5 }] },
        { model: MODEL, messages: [{ role: 'user', content: 'x'.repeat(1000001) }] },
        { model: MODEL, messages: Array.from({ length: 65 }, () => ({ role: 'user', content: 'x' })) },
        { model: MODEL, messages: Array.from({ length: 3 }, () => ({ role: 'user', content: 'x'.repeat(700000) })) },
        { model: MODEL, messages: [{ role: 'user', content: '汉'.repeat(1000000) }, { role: 'user', content: '汉'.repeat(1000000) }] },
        { model: '', messages: CONTENT },
        { model: 'm'.repeat(513), messages: CONTENT },
    ];
    for (const body of bad) {
        const built = buildCore();
        const result = await call(built.core.handlers.memoryChat, memoryReq('chat', { body }));
        assert.equal(result.statusCode, 422, JSON.stringify(body).slice(0, 100));
        assert.equal(result.json().error.code, 'invalid_request');
        assert.equal(built.fetchImpl.calls.length, 0);
    }
});

test('count: success projects the gateway answer and forwards {model, messages} to the fixed count URL', async () => {
    const fetchImpl = makeFetch({ status: 200, body: streamOf(JSON.stringify(GATEWAY_COUNT)) });
    const built = buildCore({ fetchImpl });
    const result = await call(built.core.handlers.memoryCount, memoryReq('count'));
    assert.equal(result.statusCode, 200, result.body);
    assertNoStore(result);
    assert.deepEqual(result.json(), {
        status: 'ok',
        model: MODEL,
        total: 18342,
        accuracy: 'exact',
        scope: 'request',
        countedBy: 'official_count',
        tokenizer: { id: 'DeepSeek-V4.1-Flash-1214', family: 'deepseek', encoding: '', version: 'hf:rev-1' },
        converted: true,
    });
    assert.equal(fetchImpl.calls.length, 1);
    const sent = fetchImpl.calls[0];
    assert.equal(sent.url, COUNT_URL);
    assert.equal(sent.options.method, 'POST');
    assert.equal(sent.options.redirect, 'error');
    assert.equal(sent.options.headers.authorization, `Bearer ${BINDING}`);
    assert.deepEqual(JSON.parse(sent.options.body), { model: MODEL, messages: CONTENT });
    assert.ok(!sent.options.body.includes('temperature'));
    assert.ok(!sent.options.body.includes('max_tokens'));
});

test('count: unknown or missing accuracy and non-request scope fail as count_invalid_response', async () => {
    const without = (key) => {
        const copy = { ...GATEWAY_COUNT };
        delete copy[key];
        return copy;
    };
    const invalidPayloads = [
        { ...GATEWAY_COUNT, accuracy: 'wild' },
        without('accuracy'),
        { ...GATEWAY_COUNT, scope: 'whole' },
        { ...GATEWAY_COUNT, scope: 'text' },
        without('scope'),
        {
            object: 'chat.completions.count',
            input_tokens: 5,
            accuracy: 'wild',
            scope: 'whole',
            counted_by: 'x'.repeat(100),
            bound: 'upper',
            tokenizer: 'not an object',
        },
    ];
    for (const payload of invalidPayloads) {
        const fetchImpl = makeFetch({ status: 200, body: streamOf(JSON.stringify(payload)) });
        const result = await call(buildCore({ fetchImpl }).core.handlers.memoryCount, memoryReq('count'));
        assert.deepEqual(result.json(), {
            status: 'unavailable',
            model: MODEL,
            reason: 'count_invalid_response',
        }, JSON.stringify(payload));
        assert.equal(fetchImpl.calls.length, 1);
    }
});

test('count: countedBy is omitted when missing or invalid; bound and converted only when valid', async () => {
    // 网关只会给 upper：别的值丢掉，不往下传。counted_by 不是非空字符串时省略。
    const sideways = {
        object: 'chat.completions.count',
        input_tokens: 5,
        accuracy: 'exact',
        scope: 'request',
        bound: 'lower',
        converted: 'yes',
        counted_by: 7,
    };
    const second = await call(
        buildCore({ fetchImpl: makeFetch({ status: 200, body: streamOf(JSON.stringify(sideways)) }) }).core.handlers.memoryCount,
        memoryReq('count'),
    );
    assert.deepEqual(second.json(), {
        status: 'ok',
        model: MODEL,
        total: 5,
        accuracy: 'exact',
        scope: 'request',
        tokenizer: { id: '', family: '', encoding: '', version: '' },
    });
    assert.equal(Object.hasOwn(second.json(), 'countedBy'), false);

    const missing = {
        object: 'chat.completions.count',
        input_tokens: 5,
        accuracy: 'approx',
        scope: 'request',
    };
    const third = await call(
        buildCore({ fetchImpl: makeFetch({ status: 200, body: streamOf(JSON.stringify(missing)) }) }).core.handlers.memoryCount,
        memoryReq('count'),
    );
    assert.deepEqual(third.json(), {
        status: 'ok',
        model: MODEL,
        total: 5,
        accuracy: 'approx',
        scope: 'request',
        tokenizer: { id: '', family: '', encoding: '', version: '' },
    });
    assert.equal(Object.hasOwn(third.json(), 'countedBy'), false);

    const exact64 = { ...missing, counted_by: 'x'.repeat(64) };
    const fourth = await call(
        buildCore({ fetchImpl: makeFetch({ status: 200, body: streamOf(JSON.stringify(exact64)) }) }).core.handlers.memoryCount,
        memoryReq('count'),
    );
    assert.equal(fourth.json().countedBy, 'x'.repeat(64));

    const tooLong = { ...missing, counted_by: 'x'.repeat(65) };
    const fifth = await call(
        buildCore({ fetchImpl: makeFetch({ status: 200, body: streamOf(JSON.stringify(tooLong)) }) }).core.handlers.memoryCount,
        memoryReq('count'),
    );
    assert.equal(Object.hasOwn(fifth.json(), 'countedBy'), false, 'overlong countedBy is omitted, not truncated');
});

test('count: gateway status codes map to fixed unavailable reasons without retry; the body is never echoed', async () => {
    const table = [
        [404, 'count_unsupported'],
        [400, 'count_unsupported'],
        [413, 'count_unsupported'],
        [422, 'count_unsupported'],
        [403, 'count_failed'],
        [429, 'count_rate_limited'],
        [418, 'count_failed'],
        // 网关等计数来源超时：上游回 504，插件自己不设超时，也不重试。
        [504, 'count_timeout'],
    ];
    for (const [status, reason] of table) {
        const fetchImpl = makeFetch({ status, body: streamOf('{"error":{"code":"secret_upstream_code","message":"leak"}}') });
        const result = await call(buildCore({ fetchImpl }).core.handlers.memoryCount, memoryReq('count'));
        assert.equal(result.statusCode, 200, `status ${status}`);
        assertNoStore(result);
        assert.deepEqual(result.json(), { status: 'unavailable', model: MODEL, reason }, `status ${status}`);
        assert.equal(fetchImpl.calls.length, 1, `status ${status}`);
        assert.ok(!result.body.includes('secret_upstream_code'));
        assert.ok(!result.body.includes('leak'));
    }
});

test('count: upstream 5xx is sent exactly once and reports count_failed', async () => {
    const down = makeFetch(() => ({ status: 502, body: streamOf('{"error":"down"}') }));
    const result = await call(buildCore({ fetchImpl: down }).core.handlers.memoryCount, memoryReq('count'));
    assert.deepEqual(result.json(), { status: 'unavailable', model: MODEL, reason: 'count_failed' });
    assert.equal(down.calls.length, 1);
});

test('count: network errors and runtime timeouts are sent exactly once and report count_failed', async () => {
    const broken = makeFetch(() => { throw new TypeError('fetch failed'); });
    const failed = await call(buildCore({ fetchImpl: broken }).core.handlers.memoryCount, memoryReq('count'));
    assert.deepEqual(failed.json(), { status: 'unavailable', model: MODEL, reason: 'count_failed' });
    assert.equal(broken.calls.length, 1);

    for (const name of ['TimeoutError', 'AbortError']) {
        const fetchImpl = makeFetch(async () => {
            throw Object.assign(new Error('timed out'), { name });
        });
        const result = await call(buildCore({ fetchImpl }).core.handlers.memoryCount, memoryReq('count'));
        assert.equal(result.statusCode, 200, name);
        assert.deepEqual(result.json(), { status: 'unavailable', model: MODEL, reason: 'count_failed' }, name);
        assert.equal(fetchImpl.calls.length, 1, name);
    }
});

test('count: a 200 that is not a valid count answer is count_invalid_response without retry', async () => {
    const malformed = [
        'not json',
        '[]',
        JSON.stringify({ ...GATEWAY_COUNT, input_tokens: -1 }),
        JSON.stringify({ ...GATEWAY_COUNT, input_tokens: '18342' }),
        JSON.stringify({ ...GATEWAY_COUNT, input_tokens: 1.5 }),
        JSON.stringify({ ...GATEWAY_COUNT, input_tokens: 2147483648 }),
        // 网关的 200 必须是 chat.completions.count：别的对象即使带 input_tokens 也不收。
        JSON.stringify({ ...GATEWAY_COUNT, object: 'response' }),
        // 对了对象、缺 input_tokens 也不收。
        JSON.stringify({ object: 'chat.completions.count', accuracy: 'exact' }),
    ];
    for (const body of malformed) {
        const fetchImpl = makeFetch({ status: 200, body: streamOf(body) });
        const result = await call(buildCore({ fetchImpl }).core.handlers.memoryCount, memoryReq('count'));
        assert.equal(result.statusCode, 200, body);
        assert.deepEqual(result.json(), { status: 'unavailable', model: MODEL, reason: 'count_invalid_response' }, body.slice(0, 60));
        assert.equal(fetchImpl.calls.length, 1, 'invalid answers are not retried');
    }

    const oversize = makeFetch({ status: 200, body: streamOf(JSON.stringify({ ...GATEWAY_COUNT, pad: 'x'.repeat(4096) })) });
    const big = await call(buildCore({ fetchImpl: oversize, maxBytes: 1024 }).core.handlers.memoryCount, memoryReq('count'));
    assert.deepEqual(big.json(), { status: 'unavailable', model: MODEL, reason: 'count_invalid_response' });
});

test('count: data-plane 401 is 502 binding_invalidated when the key cannot be refreshed', async () => {
    const fetchImpl = makeFetch({ status: 401, body: streamOf('{"error":"leak"}') });
    const built = buildCore({
        fetchImpl,
        record: { key: BINDING, loginCredential: LOGIN_CREDENTIAL, username: 'alice' },
        noRefreshKey: true,
    });
    const result = await call(built.core.handlers.memoryCount, memoryReq('count'));
    assert.equal(result.statusCode, 502);
    assert.equal(result.json().error.code, 'binding_invalidated');
    assert.equal(fetchImpl.calls.length, 1);
    assert.ok(!result.body.includes('leak'));
});

test('count: data-plane 401 with a login credential refreshes the key once and resends once with it', async () => {
    const fetchImpl = makeFetch((url, options, n) => (n === 1
        ? { status: 401, body: streamOf('') }
        : { status: 200, body: streamOf(JSON.stringify(GATEWAY_COUNT)) }));
    const built = buildCore({
        fetchImpl,
        record: { key: BINDING, loginCredential: LOGIN_CREDENTIAL, username: 'alice' },
    });
    const result = await call(built.core.handlers.memoryCount, memoryReq('count'));
    assert.equal(result.statusCode, 200, result.body);
    assert.equal(result.json().status, 'ok');
    assert.equal(fetchImpl.calls.length, 2);
    assert.equal(fetchImpl.calls[1].options.headers.authorization, 'Bearer agw_key_after_reset');
    assert.deepEqual(built.gateway.meKey, [LOGIN_CREDENTIAL]);
    assert.deepEqual(built.refreshCalls, [{ directories: { root: '/u/alice' }, key: 'agw_key_after_reset' }]);
});

test('count: a resend that is still 401 is 502 binding_invalidated without another refresh', async () => {
    const fetchImpl = makeFetch({ status: 401, body: streamOf('') });
    const built = buildCore({
        fetchImpl,
        record: { key: BINDING, loginCredential: LOGIN_CREDENTIAL, username: 'alice' },
    });
    const result = await call(built.core.handlers.memoryCount, memoryReq('count'));
    assert.equal(result.statusCode, 502);
    assert.equal(result.json().error.code, 'binding_invalidated');
    assert.equal(fetchImpl.calls.length, 2);
    assert.equal(built.gateway.meKey.length, 1);
    assert.equal(built.refreshCalls.length, 1);
});

test('chat: success posts the fixed shape to the fixed data-plane URL and returns only {text}', async () => {
    const fetchImpl = makeFetch({ status: 200, body: streamOf(completionBody('{"blocks":{}}')) });
    const built = buildCore({ fetchImpl });
    const result = await call(built.core.handlers.memoryChat, memoryReq('chat'));
    assert.equal(result.statusCode, 200, result.body);
    assertNoStore(result);
    assert.deepEqual(result.json(), { text: '{"blocks":{}}' });
    assert.equal(fetchImpl.calls.length, 1);
    const sent = fetchImpl.calls[0];
    assert.equal(sent.url, CHAT_URL);
    assert.equal(sent.options.headers.authorization, `Bearer ${BINDING}`);
    assert.deepEqual(JSON.parse(sent.options.body), {
        model: MODEL,
        messages: CONTENT,
        temperature: 0.2,
        max_tokens: 2048,
    });
});

test('chat: upstream 5xx is sent exactly once and maps to 502 upstream_unavailable', async () => {
    const fetchImpl = makeFetch({ status: 500, body: streamOf('{"error":"down"}') });
    const built = buildCore({ fetchImpl });
    const result = await call(built.core.handlers.memoryChat, memoryReq('chat'));
    assert.equal(result.statusCode, 502);
    assert.equal(result.json().error.code, 'upstream_unavailable');
    assert.equal(result.json().error.message, MESSAGES.upstream);
    assert.equal(fetchImpl.calls.length, 1);
    assert.ok(!result.body.includes('down'));
});

test('chat: upstream semantics match /plan', async () => {
    const forbidden = makeFetch({ status: 403, body: streamOf('{"error":"quota_insufficient"}') });
    const denied = await call(buildCore({ fetchImpl: forbidden }).core.handlers.memoryChat, memoryReq('chat'));
    assert.equal(denied.statusCode, 502);
    assert.equal(denied.json().error.code, 'upstream_unavailable');
    assert.equal(forbidden.calls.length, 1);
    assert.ok(!denied.body.includes('quota_insufficient'));

    for (const name of ['TimeoutError', 'AbortError']) {
        const fetchImpl = makeFetch(async () => {
            throw Object.assign(new Error('timed out'), { name });
        });
        const timedOut = await call(buildCore({ fetchImpl }).core.handlers.memoryChat, memoryReq('chat'));
        assert.equal(timedOut.statusCode, 502, name);
        assert.equal(timedOut.json().error.code, 'upstream_unavailable', name);
        assert.equal(fetchImpl.calls.length, 1, name);
    }

    for (const body of ['not json', '{}', '{"choices":[]}', '{"choices":[{"message":{"content":5}}]}']) {
        const fetchImpl = makeFetch({ status: 200, body: streamOf(body) });
        const invalid = await call(buildCore({ fetchImpl }).core.handlers.memoryChat, memoryReq('chat'));
        assert.equal(invalid.statusCode, 502, body);
        assert.equal(invalid.json().error.code, 'upstream_invalid_response');
        assert.equal(fetchImpl.calls.length, 1);
    }
});

test('chat: data-plane 401 refreshes the key once and resends once with it; without a refresher it is 502', async () => {
    const fetchImpl = makeFetch((url, options, n) => (n === 1
        ? { status: 401, body: streamOf('') }
        : { status: 200, body: streamOf(completionBody('done')) }));
    const built = buildCore({
        fetchImpl,
        record: { key: BINDING, loginCredential: LOGIN_CREDENTIAL, username: 'alice' },
    });
    const result = await call(built.core.handlers.memoryChat, memoryReq('chat'));
    assert.equal(result.statusCode, 200, result.body);
    assert.deepEqual(result.json(), { text: 'done' });
    assert.equal(fetchImpl.calls.length, 2);
    assert.equal(fetchImpl.calls[1].options.headers.authorization, 'Bearer agw_key_after_reset');
    assert.deepEqual(built.gateway.meKey, [LOGIN_CREDENTIAL]);
    assert.deepEqual(built.refreshCalls, [{ directories: { root: '/u/alice' }, key: 'agw_key_after_reset' }]);

    const stale = buildCore({
        fetchImpl: makeFetch({ status: 401, body: streamOf('') }),
        record: { key: BINDING, loginCredential: LOGIN_CREDENTIAL, username: 'alice' },
        noRefreshKey: true,
    });
    const failed = await call(stale.core.handlers.memoryChat, memoryReq('chat'));
    assert.equal(failed.statusCode, 502);
    assert.equal(failed.json().error.code, 'binding_invalidated');
});

test('chat: a resend that is still 401 is 502 binding_invalidated without another refresh', async () => {
    const fetchImpl = makeFetch({ status: 401, body: streamOf('') });
    const built = buildCore({
        fetchImpl,
        record: { key: BINDING, loginCredential: LOGIN_CREDENTIAL, username: 'alice' },
    });
    const result = await call(built.core.handlers.memoryChat, memoryReq('chat'));
    assert.equal(result.statusCode, 502);
    assert.equal(result.json().error.code, 'binding_invalidated');
    assert.equal(fetchImpl.calls.length, 2);
    assert.equal(built.gateway.meKey.length, 1);
    assert.equal(built.refreshCalls.length, 1);
});

test('memory: a hanging upstream is never aborted by a plugin timer and fetch gets no signal', async (t) => {
    // 与 server-plan.test.js 同款：直接盯着全局计时器——两条记忆路由上一个都不该设。
    const armed = [];
    const realSetTimeout = globalThis.setTimeout;
    const realSetInterval = globalThis.setInterval;
    globalThis.setTimeout = function (handler, ms, ...args) {
        armed.push(ms);
        return realSetTimeout.call(this, handler, ms, ...args);
    };
    globalThis.setInterval = function (handler, ms, ...args) {
        armed.push(ms);
        return realSetInterval.call(this, handler, ms, ...args);
    };
    t.after(() => {
        globalThis.setTimeout = realSetTimeout;
        globalThis.setInterval = realSetInterval;
    });
    for (const [route, spec] of Object.entries(ROUTES)) {
        const fetchImpl = hangingFetch();
        const core = buildCore({ fetchImpl }).core;
        let settled = null;
        const pending = call(core.handlers[spec.handler], memoryReq(route)).then((value) => { settled = value; });
        for (let index = 0; index < 5; index += 1) await new Promise((resolve) => setImmediate(resolve));
        assert.equal(fetchImpl.calls.length, 1, route);
        const sent = fetchImpl.calls[0].options;
        assert.deepEqual(armed, [], route);
        assert.equal(settled, null, route);
        assert.equal(sent.signal, undefined, route);
        assert.equal(Object.hasOwn(sent, 'signal'), false, route);
        void pending;
    }
});

test('memory: count and chat have separate per-user fixed-window limits that reset after the window', async () => {
    const built = buildCore({ memoryCountRateLimitPerMinute: 2, memoryChatRateLimitPerMinute: 1 });
    for (let n = 1; n <= 2; n += 1) {
        const counted = await call(built.core.handlers.memoryCount, memoryReq('count'));
        assert.equal(counted.statusCode, 200, `count #${n}`);
    }
    // 限流在读取请求体之前生效：第 3 次带着坏请求体也是 429，不是 422。
    const limited = await call(built.core.handlers.memoryCount, memoryReq('count', { body: 'not json' }));
    assert.equal(limited.statusCode, 429);
    assert.equal(limited.json().error.code, 'rate_limited');
    assertNoStore(limited);

    // 计数用完不影响对话；对话自己的桶独立计满。
    const chatted = await call(built.core.handlers.memoryChat, memoryReq('chat'));
    assert.equal(chatted.statusCode, 200, chatted.body);
    const chatLimited = await call(built.core.handlers.memoryChat, memoryReq('chat'));
    assert.equal(chatLimited.statusCode, 429);

    // 限流按用户分桶。
    const other = await call(built.core.handlers.memoryCount, memoryReq('count', {
        user: { directories: { root: '/u/bob' } },
    }));
    assert.equal(other.statusCode, 200);
    assert.equal(built.fetchImpl.calls.length, 4);

    built.tick(60 * 1000);
    const again = await call(built.core.handlers.memoryCount, memoryReq('count'));
    assert.equal(again.statusCode, 200);
});
