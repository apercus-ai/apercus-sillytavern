'use strict';

// POST /memory/count 与 POST /memory/chat 的行为锁定：身份、同源写闸、绑定、严格
// 请求体、固定上游目标、重试与 key 刷新语义。helper 与 server-plan.test.js 同款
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

// 永不返回的上游：只在被 abort 时拒绝，用来驱动超时路径。
function hangingFetch() {
    const calls = [];
    function fetchImpl(url, options) {
        calls.push({ url, options });
        return new Promise((_, reject) => {
            options.signal.addEventListener('abort', () => {
                reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
            });
        });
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
            async logout() { throw new Error('not used'); },
            async fetchMeKey(credential) {
                meKey.push(credential);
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
    const gateway = options.gateway || gatewayClientOf();
    const refreshCalls = [];
    // 可变的绑定记录：刷新 key 之后 readBinding 必须回新 key（刷新流程写后会复读核对）。
    const binding = { record: options.record === undefined ? BINDING : options.record };
    let clock = 1000;
    // 默认假上游每次调用都给一个新的流：同一个响应对象不能被读两次。
    const fetchImpl = options.fetchImpl
        || makeFetch(() => ({ status: 200, body: streamOf(completionBody('{"ok":1}')) }));
    const core = createCore({
        readBinding: options.readBinding || (async () => binding.record),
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
        memoryTimeoutMs: options.memoryTimeoutMs,
        memoryCountTimeoutMs: options.memoryCountTimeoutMs,
        maxBytes: options.maxBytes,
        memoryChatRateLimitPerMinute: options.memoryChatRateLimitPerMinute,
        memoryCountRateLimitPerMinute: options.memoryCountRateLimitPerMinute,
    });
    return { core, gateway, refreshCalls, fetchImpl, tick: (ms) => { clock += ms; } };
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

    test(`memory ${route}: strict body whitelist rejects anything but {model, messages[{role, content}]}`, async () => {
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
            { model: MODEL, messages: [{ role: 'user', content: 'x'.repeat(131073) }] },
            { model: MODEL, messages: Array.from({ length: 65 }, () => ({ role: 'user', content: 'x' })) },
            { model: MODEL, messages: Array.from({ length: 3 }, () => ({ role: 'user', content: 'x'.repeat(100000) })) },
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

    test(`memory ${route}: exact bounds pass and the body limit gates before the upstream call`, async () => {
        const exact = { model: 'm'.repeat(512), messages: Array.from({ length: 64 }, () => ({ role: 'user', content: 'x'.repeat(4096) })) };
        const built = buildCore();
        const result = await invoke(built.core, { body: exact });
        assert.equal(result.statusCode, 200, result.body.slice(0, 120));
        assert.equal(built.fetchImpl.calls.length, 1);
        const sent = built.fetchImpl.calls[0];
        assert.equal(sent.url, spec.url);
        assert.deepEqual(JSON.parse(sent.options.body).messages.length, 64);

        // 合计上限正好用满的 CJK 请求体（约 768 KiB）也要能到达上游。
        const cjk = { model: MODEL, messages: [
            { role: 'system', content: '汉'.repeat(131072) },
            { role: 'user', content: '汉'.repeat(131072) },
        ] };
        const wide = buildCore();
        const passed = await invoke(wide.core, { body: cjk });
        assert.equal(passed.statusCode, 200, passed.body.slice(0, 120));
        assert.equal(wide.fetchImpl.calls.length, 1);

        const oversized = buildCore();
        const rejected = await invoke(oversized.core, {
            headers: { 'content-length': String(1024 * 1024 + 1) },
        });
        assert.equal(rejected.statusCode, 422);
        assert.equal(oversized.fetchImpl.calls.length, 0);
    });
}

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

test('count: unknown accuracy or scope fall to the conservative side; bound and converted only when valid', async () => {
    const wild = {
        object: 'chat.completions.count',
        input_tokens: 5,
        accuracy: 'wild',
        scope: 'whole',
        counted_by: 'x'.repeat(100),
        bound: 'upper',
        tokenizer: 'not an object',
    };
    const first = await call(buildCore({ fetchImpl: makeFetch({ status: 200, body: streamOf(JSON.stringify(wild)) }) }).core.handlers.memoryCount, memoryReq('count'));
    assert.deepEqual(first.json(), {
        status: 'ok',
        model: MODEL,
        total: 5,
        accuracy: 'rough',
        scope: 'text',
        countedBy: 'x'.repeat(64),
        tokenizer: { id: '', family: '', encoding: '', version: '' },
        bound: 'upper',
    });

    // 网关只会给 upper：别的值丢掉，不往下传。
    const sideways = { object: 'chat.completions.count', input_tokens: 5, bound: 'lower', converted: 'yes', counted_by: 7 };
    const second = await call(buildCore({ fetchImpl: makeFetch({ status: 200, body: streamOf(JSON.stringify(sideways)) }) }).core.handlers.memoryCount, memoryReq('count'));
    assert.deepEqual(second.json(), {
        status: 'ok',
        model: MODEL,
        total: 5,
        accuracy: 'rough',
        scope: 'text',
        countedBy: 'unknown',
        tokenizer: { id: '', family: '', encoding: '', version: '' },
    });
});

test('count: gateway status codes map to fixed unavailable reasons; only 5xx retries; the body is never echoed', async () => {
    const table = [
        [404, 'count_unsupported', 1],
        [400, 'count_unsupported', 1],
        [413, 'count_unsupported', 1],
        [422, 'count_unsupported', 1],
        [403, 'count_forbidden', 1],
        [429, 'count_rate_limited', 1],
        [418, 'count_failed', 1],
        // 网关等计数来源超时：按 5xx 重试一次，仍超时才报超时。
        [504, 'count_timeout', 2],
    ];
    for (const [status, reason, attempts] of table) {
        const fetchImpl = makeFetch({ status, body: streamOf('{"error":{"code":"secret_upstream_code","message":"leak"}}') });
        const result = await call(buildCore({ fetchImpl }).core.handlers.memoryCount, memoryReq('count'));
        assert.equal(result.statusCode, 200, `status ${status}`);
        assertNoStore(result);
        assert.deepEqual(result.json(), { status: 'unavailable', model: MODEL, reason }, `status ${status}`);
        assert.equal(fetchImpl.calls.length, attempts, `status ${status}`);
        assert.ok(!result.body.includes('secret_upstream_code'));
        assert.ok(!result.body.includes('leak'));
    }
});

test('count: 5xx retries exactly once then reports count_failed; 5xx then 200 recovers', async () => {
    const alwaysDown = makeFetch(() => ({ status: 502, body: streamOf('{"error":"down"}') }));
    const down = await call(buildCore({ fetchImpl: alwaysDown }).core.handlers.memoryCount, memoryReq('count'));
    assert.deepEqual(down.json(), { status: 'unavailable', model: MODEL, reason: 'count_failed' });
    assert.equal(alwaysDown.calls.length, 2);

    const recovers = makeFetch((url, options, n) => (n === 1
        ? { status: 503, body: streamOf('') }
        : { status: 200, body: streamOf(JSON.stringify(GATEWAY_COUNT)) }));
    const up = await call(buildCore({ fetchImpl: recovers }).core.handlers.memoryCount, memoryReq('count'));
    assert.equal(up.json().status, 'ok');
    assert.equal(recovers.calls.length, 2);
});

test('count: timeouts and network errors retry once and report count_timeout / count_failed', async () => {
    const hanging = hangingFetch();
    const slow = await call(buildCore({ fetchImpl: hanging, memoryCountTimeoutMs: 20 }).core.handlers.memoryCount, memoryReq('count'));
    assert.deepEqual(slow.json(), { status: 'unavailable', model: MODEL, reason: 'count_timeout' });
    assert.equal(hanging.calls.length, 2);

    const broken = makeFetch(() => { throw new TypeError('fetch failed'); });
    const failed = await call(buildCore({ fetchImpl: broken }).core.handlers.memoryCount, memoryReq('count'));
    assert.deepEqual(failed.json(), { status: 'unavailable', model: MODEL, reason: 'count_failed' });
    assert.equal(broken.calls.length, 2);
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

test('count: data-plane 401 with a login credential refreshes the key and retries once with it', async () => {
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

test('chat: upstream semantics match /plan', async () => {
    const down = makeFetch(() => ({ status: 500, body: streamOf('{"error":"down"}') }));
    const retried = await call(buildCore({ fetchImpl: down }).core.handlers.memoryChat, memoryReq('chat'));
    assert.equal(retried.statusCode, 502);
    assert.equal(retried.json().error.code, 'upstream_unavailable');
    assert.equal(retried.json().error.message, MESSAGES.upstream);
    assert.equal(down.calls.length, 2);

    const forbidden = makeFetch({ status: 403, body: streamOf('{"error":"quota_insufficient"}') });
    const denied = await call(buildCore({ fetchImpl: forbidden }).core.handlers.memoryChat, memoryReq('chat'));
    assert.equal(denied.statusCode, 502);
    assert.equal(denied.json().error.code, 'upstream_unavailable');
    assert.equal(forbidden.calls.length, 1);
    assert.ok(!denied.body.includes('quota_insufficient'));

    const hanging = hangingFetch();
    const slow = await call(buildCore({ fetchImpl: hanging, memoryTimeoutMs: 20 }).core.handlers.memoryChat, memoryReq('chat'));
    assert.equal(slow.statusCode, 504);
    assert.equal(slow.json().error.code, 'upstream_timeout');
    assert.equal(hanging.calls.length, 2);

    for (const body of ['not json', '{}', '{"choices":[]}', '{"choices":[{"message":{"content":5}}]}']) {
        const fetchImpl = makeFetch({ status: 200, body: streamOf(body) });
        const invalid = await call(buildCore({ fetchImpl }).core.handlers.memoryChat, memoryReq('chat'));
        assert.equal(invalid.statusCode, 502, body);
        assert.equal(invalid.json().error.code, 'upstream_invalid_response');
        assert.equal(fetchImpl.calls.length, 1);
    }
});

test('chat: data-plane 401 refreshes the key once and retries with it; without a refresher it is 502', async () => {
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

    const stale = buildCore({
        fetchImpl: makeFetch({ status: 401, body: streamOf('') }),
        record: { key: BINDING, loginCredential: LOGIN_CREDENTIAL, username: 'alice' },
        noRefreshKey: true,
    });
    const failed = await call(stale.core.handlers.memoryChat, memoryReq('chat'));
    assert.equal(failed.statusCode, 502);
    assert.equal(failed.json().error.code, 'binding_invalidated');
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
