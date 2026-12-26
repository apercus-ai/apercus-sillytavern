'use strict';

// server/gateway-client.js 查询面（v1.35 plugin/me）全分支锁定：字面 URL、
// Bearer 登录凭据、严格解析、401 → unauthorized 标记、512KB 上限、无重试、零日志。

const test = require('node:test');
const assert = require('node:assert/strict');

const { createGatewayClient } = require('../server/gateway-client.js');

const ME_URL = 'https://gateway.apercus.ai/api/plugin/me';
const KEYS_URL = 'https://gateway.apercus.ai/api/plugin/me/keys';
const MODELS_URL = 'https://gateway.apercus.ai/api/plugin/me/models';
const BALANCE_URL = 'https://gateway.apercus.ai/api/plugin/me/balance';
const MODEL_HEALTH_URL = 'https://gateway.apercus.ai/api/plugin/me/model-health';

const VALID_BALANCE = {
    permanent_balance: '1.000000',
    debt: '0.000000',
    weekly_quota: '5.000000',
    weekly_quota_used: '2.500000',
    weekly_quota_remaining: '2.500000',
    quota_date: '2026-11-12',
    needs_refresh: false,
    wallet_source: 'pass',
    wallet_stale: false,
    observed_at: '2026-11-12T00:00:00Z',
    penalty_input_threshold: '1000',
    penalty_multiplier: '1000',
};

function streamOf(text, chunkSize) {
    const bytes = Buffer.from(text, 'utf8');
    const size = chunkSize || bytes.length || 1;
    return new ReadableStream({
        start(controller) {
            for (let offset = 0; offset < bytes.length; offset += size) {
                controller.enqueue(new Uint8Array(bytes.subarray(offset, offset + size)));
            }
            controller.close();
        },
    });
}

function jsonResponse(payload, status) {
    return { status: status || 200, body: streamOf(JSON.stringify(payload)) };
}

function makeFetch(result) {
    const calls = [];
    async function fetchImpl(url, options) {
        calls.push({ url, options });
        return typeof result === 'function' ? result(url, options) : result;
    }
    fetchImpl.calls = calls;
    return fetchImpl;
}

function makeClient(fetchImpl, timeoutMs) {
    return createGatewayClient({ fetchImpl, timeoutMs });
}

async function assertRejectsFixed(promise, code) {
    await assert.rejects(promise, (error) => {
        assert.equal(error.code, code);
        if (code === 'plugin_me_fetch_failed') {
            assert.equal(error.message, '网关账户查询失败：网关不可用或响应无效。');
        }
        if (code === 'plugin_keys_fetch_failed') {
            assert.equal(error.message, '网关 key 列表查询失败：网关不可用或响应无效。');
        }
        if (code === 'plugin_models_fetch_failed') {
            assert.equal(error.message, '网关模型目录查询失败：网关不可用或响应无效。');
        }
        if (code === 'plugin_balance_fetch_failed') {
            assert.equal(error.message, '网关余额查询失败：网关不可用或响应无效。');
        }
        if (code === 'plugin_model_health_fetch_failed') {
            assert.equal(error.message, '网关模型表现查询失败：网关不可用或响应无效。');
        }
        return true;
    });
}

test('fetchMe GETs the literal URL with Bearer and validates username', async () => {
    const fetchImpl = makeFetch(jsonResponse({ username: 'alice' }));
    const client = makeClient(fetchImpl);
    assert.deepEqual(await client.fetchMe('cred_abc'), { username: 'alice' });
    assert.equal(fetchImpl.calls[0].url, ME_URL);
    assert.equal(fetchImpl.calls[0].options.method, 'GET');
    assert.deepEqual(fetchImpl.calls[0].options.headers, {
        accept: 'application/json',
        authorization: 'Bearer cred_abc',
    });
    for (const payload of [{}, { username: '' }, { username: 42 }, { username: 'a\nb' }, null]) {
        await assertRejectsFixed(makeClient(makeFetch(jsonResponse(payload))).fetchMe('cred_abc'), 'plugin_me_fetch_failed');
    }
});

test('fetchKeys returns only {id,name,masked,status} and rejects plaintext key fields', async () => {
    const payload = {
        keys: [{
            id: 'default',
            name: '默认 key',
            masked: '****7x2a',
            status: 'enabled',
            ignored: 'drop-me',
        }],
    };
    const fetchImpl = makeFetch(jsonResponse(payload));
    const client = makeClient(fetchImpl);
    const result = await client.fetchKeys('cred_abc');
    assert.deepEqual(result, {
        keys: [{ id: 'default', name: '默认 key', masked: '****7x2a', status: 'enabled' }],
    });
    assert.equal(fetchImpl.calls[0].url, KEYS_URL);
    assert.equal(fetchImpl.calls[0].options.method, 'GET');
    assert.equal(JSON.stringify(result).includes('drop-me'), false);

    for (const plaintext of ['key', 'secret', 'plaintext']) {
        await assertRejectsFixed(
            makeClient(makeFetch(jsonResponse({
                keys: [{ id: 'default', name: '默认 key', masked: '****', status: 'enabled', [plaintext]: 'agw_leak' }],
            }))).fetchKeys('cred_abc'),
            'plugin_keys_fetch_failed',
        );
    }

    for (const bad of [
        {},
        { keys: 'nope' },
        { keys: [null] },
        { keys: [{ id: '', name: 'n', masked: 'm', status: 'enabled' }] },
        { keys: [{ id: 'd', name: '', masked: 'm', status: 'enabled' }] },
        { keys: [{ id: 'd', name: 'n', masked: '', status: 'enabled' }] },
        { keys: [{ id: 'd', name: 'n', masked: 'm', status: '' }] },
        { keys: [{ id: 'd', name: 'n', masked: 'm', status: 'enabled\nx' }] },
        { keys: new Array(101).fill({ id: 'd', name: 'n', masked: 'm', status: 'enabled' }) },
    ]) {
        await assertRejectsFixed(makeClient(makeFetch(jsonResponse(bad))).fetchKeys('cred_abc'), 'plugin_keys_fetch_failed');
    }
});

test('fetchModels projects data[].id to name and keeps optional catalog fields', async () => {
    const payload = {
        object: 'list',
        data: [
            { id: 'model-a', object: 'model', protocol_faces: ['chat', 'anthropic'], modality: 'text', capabilities: '{"x":1}', classification_name: 'std' },
            { id: 'model-b', object: 'model', protocol_faces: ['image'], ignored: true },
        ],
    };
    const fetchImpl = makeFetch(jsonResponse(payload));
    const client = makeClient(fetchImpl);
    const result = await client.fetchModels('cred_abc');
    assert.deepEqual(result, {
        items: [
            { name: 'model-a', protocol_faces: ['chat', 'anthropic'], modality: 'text', capabilities: '{"x":1}', classification_name: 'std' },
            { name: 'model-b', protocol_faces: ['image'] },
        ],
    });
    assert.equal(fetchImpl.calls[0].url, MODELS_URL);
    assert.equal(fetchImpl.calls[0].options.method, 'GET');
    assert.equal(JSON.stringify(result).includes('ignored'), false);

    const bad = [
        { object: 'models', data: [] },
        { object: 'list', data: 'nope' },
        { object: 'list', data: [null] },
        { object: 'list', data: [{ id: '', protocol_faces: ['chat'] }] },
        { object: 'list', data: [{ id: 'x', protocol_faces: ['unknown'] }] },
        { object: 'list', data: [{ id: 'x', protocol_faces: ['chat'], modality: 'audio' }] },
        { object: 'list', data: [{ id: 'x', protocol_faces: ['chat'], capabilities: 42 }] },
        { object: 'list', data: [{ id: 'x', protocol_faces: ['chat'], classification_name: '' }] },
        { object: 'list', data: new Array(501).fill({ id: 'x', protocol_faces: ['chat'] }) },
    ];
    for (const payloadBad of bad) {
        await assertRejectsFixed(makeClient(makeFetch(jsonResponse(payloadBad))).fetchModels('cred_abc'), 'plugin_models_fetch_failed');
    }
});

test('gateway response decoding is strict UTF-8 and fails closed on invalid or truncated bytes', async () => {
    const invalid = new ReadableStream({
        start(controller) {
            controller.enqueue(new Uint8Array(Buffer.from([
                0x7b, 0x22, 0x64, 0x61, 0x74, 0x61, 0x22, 0x3a, 0x5b,
                0x7b, 0x22, 0x69, 0x64, 0x22, 0x3a, 0x22, 0xff, 0x22, 0x2c,
                0x22, 0x70, 0x72, 0x6f, 0x74, 0x6f, 0x63, 0x6f, 0x6c, 0x5f,
                0x66, 0x61, 0x63, 0x65, 0x73, 0x22, 0x3a, 0x5b, 0x22, 0x63,
                0x68, 0x61, 0x74, 0x22, 0x5d, 0x7d, 0x5d, 0x7d,
            ])));
            controller.close();
        },
    });
    await assertRejectsFixed(
        makeClient(makeFetch({ status: 200, body: invalid })).fetchModels('cred_abc'),
        'plugin_models_fetch_failed',
    );

    const truncated = new ReadableStream({
        start(controller) {
            const bytes = Buffer.from('{"object":"list","data":[{"id":"m","protocol_faces":["chat"]}]}', 'utf8');
            controller.enqueue(new Uint8Array(bytes));
            controller.enqueue(new Uint8Array([0xe4])); // 末尾截断的三字节 UTF-8 序列
            controller.close();
        },
    });
    await assertRejectsFixed(
        makeClient(makeFetch({ status: 200, body: truncated })).fetchModels('cred_abc'),
        'plugin_models_fetch_failed',
    );

    const validPayload = {
        object: 'list',
        data: [{ id: '模型-甲', protocol_faces: ['chat'] }],
    };
    const valid = await makeClient(makeFetch({
        status: 200,
        body: streamOf(JSON.stringify(validPayload), 1),
    })).fetchModels('cred_abc');
    assert.deepEqual(valid.items, [{ name: '模型-甲', protocol_faces: ['chat'] }]);
});

test('invalid UTF-8 gateway response is classified as invalid shape for query endpoints', async () => {
    const invalid = new ReadableStream({
        start(controller) {
            controller.enqueue(new Uint8Array(Buffer.from([
                0x7b, 0x22, 0x6f, 0x62, 0x6a, 0x65, 0x63, 0x74, 0x22, 0x3a, 0x22, 0x6c,
                0x69, 0x73, 0x74, 0x22, 0x2c, 0x22, 0x64, 0x61, 0x74, 0x61, 0x22, 0x3a,
                0x5b, 0x5d, 0x7d, 0xff,
            ])));
            controller.close();
        },
    });
    await assert.rejects(
        makeClient(makeFetch({ status: 200, body: invalid })).fetchModels('cred_abc'),
        (error) => {
            assert.equal(error.code, 'plugin_models_fetch_failed');
            assert.equal(error.invalidShape, true);
            return true;
        },
    );
});

test('fetchModels forwards the caller abort signal to the gateway request', async () => {
    let observedSignal = null;
    const fetchImpl = makeFetch((url, options) => {
        observedSignal = options.signal;
        return new Promise((resolve, reject) => {
            options.signal.addEventListener('abort', () => {
                reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
            });
        });
    });
    const client = makeClient(fetchImpl, 1000);
    const controller = new AbortController();
    const pending = client.fetchModels('cred_abc', { signal: controller.signal });
    await new Promise((resolve) => setImmediate(resolve));
    assert.ok(observedSignal, 'fetch must start');
    controller.abort();
    await assertRejectsFixed(pending, 'plugin_models_fetch_failed');
    assert.equal(observedSignal.aborted, true);
});

test('fetchModelHealth projects the six required keys and drops extra gateway fields', async () => {
    const payload = {
        items: [
            {
                name: 'model-a',
                success_rate: '0.98',
                sample_count: 420,
                ttft_ms_p50: 850,
                tps_p50: 42.5,
                last_observed_at: '2026-12-15T10:30:00Z',
                protocol_faces: ['chat'],
                status: 'healthy',
                success_buckets: [{ success_rate: '1.00', sample_count: 1 }],
                reason: 'ignored',
                window_seconds: 86400,
            },
            {
                name: 'model-b',
                success_rate: null,
                sample_count: 0,
                ttft_ms_p50: null,
                tps_p50: null,
                last_observed_at: null,
                status: 'unknown',
            },
        ],
    };
    const fetchImpl = makeFetch(jsonResponse(payload));
    const client = makeClient(fetchImpl);
    const result = await client.fetchModelHealth('cred_abc');
    assert.deepEqual(result, {
        items: [
            {
                name: 'model-a',
                success_rate: '0.98',
                sample_count: 420,
                ttft_ms_p50: 850,
                tps_p50: 42.5,
                last_observed_at: '2026-12-15T10:30:00Z',
            },
            {
                name: 'model-b',
                success_rate: null,
                sample_count: 0,
                ttft_ms_p50: null,
                tps_p50: null,
                last_observed_at: null,
            },
        ],
    });
    assert.equal(fetchImpl.calls[0].url, MODEL_HEALTH_URL);
    assert.equal(fetchImpl.calls[0].options.method, 'GET');
    assert.equal(JSON.stringify(result).includes('success_buckets'), false);
    assert.equal(JSON.stringify(result).includes('ignored'), false);

    const baseItem = {
        name: 'model-a',
        success_rate: '1.00',
        sample_count: 1,
        ttft_ms_p50: 0,
        tps_p50: 0,
        last_observed_at: '2026-12-15T10:30:00Z',
    };
    const bad = [
        {},
        { items: 'nope' },
        { items: [null] },
        { items: new Array(501).fill(baseItem) },
        ...['name', 'success_rate', 'sample_count', 'ttft_ms_p50', 'tps_p50', 'last_observed_at'].map((key) => {
            const item = { ...baseItem };
            delete item[key];
            return { items: [item] };
        }),
        { items: [{ ...baseItem, name: '' }] },
        { items: [{ ...baseItem, name: 'x'.repeat(513) }] },
        { items: [{ ...baseItem, name: 'bad\nname' }] },
        { items: [{ ...baseItem, name: 'bad\u0085name' }] },
        { items: [{ ...baseItem, success_rate: '1.0' }] },
        { items: [{ ...baseItem, success_rate: '0.5' }] },
        { items: [{ ...baseItem, success_rate: 0.98 }] },
        { items: [{ ...baseItem, sample_count: -1 }] },
        { items: [{ ...baseItem, sample_count: 1.5 }] },
        { items: [{ ...baseItem, sample_count: Number.MAX_SAFE_INTEGER + 1 }] },
        { items: [{ ...baseItem, sample_count: '1' }] },
        { items: [{ ...baseItem, ttft_ms_p50: -1 }] },
        { items: [{ ...baseItem, ttft_ms_p50: 185.5 }] },
        { items: [{ ...baseItem, ttft_ms_p50: Number.MAX_SAFE_INTEGER + 1 }] },
        { items: [{ ...baseItem, ttft_ms_p50: '850' }] },
        { items: [{ ...baseItem, tps_p50: -1 }] },
        { items: [{ ...baseItem, tps_p50: '1' }] },
        { items: [{ ...baseItem, last_observed_at: 'not-a-date' }] },
        { items: [{ ...baseItem, last_observed_at: '' }] },
        { items: [{ ...baseItem, last_observed_at: 'x'.repeat(65) }] },
    ];
    for (const payloadBad of bad) {
        await assert.rejects(
            makeClient(makeFetch(jsonResponse(payloadBad))).fetchModelHealth('cred_abc'),
            (error) => {
                assert.equal(error.code, 'plugin_model_health_fetch_failed');
                assert.equal(error.message, '网关模型表现查询失败：网关不可用或响应无效。');
                assert.equal(error.invalidShape, true);
                return true;
            },
        );
    }
    // 条数上限的边界：恰好 500 条通过（501 条在上面的 bad 里已覆盖拒绝）。
    const atLimit = await makeClient(makeFetch(jsonResponse({ items: new Array(500).fill(baseItem) })))
        .fetchModelHealth('cred_abc');
    assert.equal(atLimit.items.length, 500);
});

test('query response bodies allow exactly 512 KiB and reject one byte over', async () => {
    const padJson = (payload, size) => {
        const json = JSON.stringify(payload);
        return json + ' '.repeat(size - json.length);
    };
    const exact = padJson({ items: [] }, 524288);
    assert.equal(Buffer.byteLength(exact, 'utf8'), 524288);
    const ok = await makeClient(makeFetch({
        status: 200,
        body: streamOf(exact),
    })).fetchModelHealth('cred_abc');
    assert.deepEqual(ok, { items: [] });

    let cancelled = false;
    const overBytes = Buffer.from(padJson({ items: [] }, 524289), 'utf8');
    const body = {
        getReader() {
            let sent = false;
            return {
                read: async () => {
                    if (sent) return { done: true };
                    sent = true;
                    return { done: false, value: new Uint8Array(overBytes) };
                },
                cancel: async () => { cancelled = true; },
            };
        },
    };
    await assert.rejects(
        makeClient(makeFetch({ status: 200, body })).fetchModelHealth('cred_abc'),
        (error) => {
            assert.equal(error.code, 'plugin_model_health_fetch_failed');
            assert.equal(error.message, '网关模型表现查询失败：网关不可用或响应无效。');
            // 超限是有界读取失败，不是上游形态不符，路由层按 upstream_unavailable 折叠。
            assert.equal(error.invalidShape, false);
            return true;
        },
    );
    assert.equal(cancelled, true, '超 512 KiB 一字节也应取消正文流');
});

test('fetchBalance requires H/K to be strings but does not reject invalid values (S9 degradation)', async () => {
    const fetchImpl = makeFetch(jsonResponse(VALID_BALANCE));
    const client = makeClient(fetchImpl);
    const result = await client.fetchBalance('cred_abc');
    assert.deepEqual(result, VALID_BALANCE);
    assert.equal(fetchImpl.calls[0].url, BALANCE_URL);
    assert.equal(fetchImpl.calls[0].options.method, 'GET');

    // 非 let-gal 数值字段仍严格；H/K 只要“存在且为 string”就放行，非法值
    // 原样透传（UI parsePenaltyIntegerString → null → “未知”）。
    const strictCases = [
        { ...VALID_BALANCE, permanent_balance: 1 },
        { ...VALID_BALANCE, debt: '1' },
        { ...VALID_BALANCE, weekly_quota: '-1.000000' },
        { ...VALID_BALANCE, quota_date: '2026-02-30' },
        { ...VALID_BALANCE, needs_refresh: 'false' },
        { ...VALID_BALANCE, wallet_source: 'legacy' },
        { ...VALID_BALANCE, wallet_stale: 'false' },
        { ...VALID_BALANCE, observed_at: 'not-a-date' },
        { ...VALID_BALANCE, penalty_input_threshold: undefined },
        { ...VALID_BALANCE, penalty_multiplier: undefined },
        { ...VALID_BALANCE, penalty_input_threshold: 1000 },
        {},
    ];
    for (const payload of strictCases) {
        await assertRejectsFixed(makeClient(makeFetch(jsonResponse(payload))).fetchBalance('cred_abc'), 'plugin_balance_fetch_failed');
    }

    const degraded = {
        ...VALID_BALANCE,
        penalty_input_threshold: '1.5',
        penalty_multiplier: '-1',
    };
    const degradedResult = await makeClient(makeFetch(jsonResponse(degraded))).fetchBalance('cred_abc');
    assert.equal(degradedResult.penalty_input_threshold, '1.5');
    assert.equal(degradedResult.penalty_multiplier, '-1');
    assert.equal(degradedResult.permanent_balance, '1.000000');

    for (const value of ['', '1e3', '9223372036854775808']) {
        const resultValue = await makeClient(makeFetch(jsonResponse({
            ...VALID_BALANCE,
            penalty_input_threshold: value,
        }))).fetchBalance('cred_abc');
        assert.equal(resultValue.penalty_input_threshold, value);
    }
});

test('query 401 raises unauthorized (login invalid), other statuses stay unchecked', async () => {
    for (const method of ['fetchMe', 'fetchKeys', 'fetchModels', 'fetchBalance', 'fetchModelHealth']) {
        const client = makeClient(makeFetch({ status: 401, body: streamOf('{"error":"leak"}') }));
        await assert.rejects(client[method]('cred_abc'), (error) => {
            assert.equal(error.unauthorized, true);
            assert.equal(error.body, undefined);
            return true;
        });
    }
    for (const method of ['fetchMe', 'fetchKeys', 'fetchModels', 'fetchBalance', 'fetchModelHealth']) {
        for (const status of [403, 429, 500, 503]) {
            const client = makeClient(makeFetch({ status, body: streamOf('{"error":"leak"}') }));
            await assert.rejects(client[method]('cred_abc'), (error) => {
                assert.equal(error.unauthorized, false);
                assert.equal(error.invalidShape, false);
                return true;
            });
        }
    }
    for (const method of ['fetchMe', 'fetchKeys', 'fetchModels', 'fetchBalance', 'fetchModelHealth']) {
        await assertRejectsFixed(makeClient(makeFetch(jsonResponse({})))[method](''), method === 'fetchMe'
            ? 'plugin_me_fetch_failed'
            : method === 'fetchKeys'
                ? 'plugin_keys_fetch_failed'
                : method === 'fetchModels'
                    ? 'plugin_models_fetch_failed'
                    : method === 'fetchBalance'
                        ? 'plugin_balance_fetch_failed'
                        : 'plugin_model_health_fetch_failed');
    }
});

test('bad JSON and oversized bodies fail closed without reading the whole body', async () => {
    for (const method of ['fetchMe', 'fetchKeys', 'fetchModels', 'fetchBalance', 'fetchModelHealth']) {
        const client = makeClient(makeFetch({ status: 200, body: streamOf('{bad') }));
        await assert.rejects(client[method]('cred_abc'), (error) => {
            assert.equal(error.invalidShape, true);
            return true;
        });
    }

    let cancelled = false;
    const chunk = new Uint8Array(100 * 1024);
    const body = {
        getReader() {
            return {
                read: async () => ({ done: false, value: chunk }),
                cancel: async () => { cancelled = true; },
            };
        },
    };
    const client = makeClient(makeFetch({ status: 200, body }));
    for (const [method, code] of [
        ['fetchKeys', 'plugin_keys_fetch_failed'],
        ['fetchModelHealth', 'plugin_model_health_fetch_failed'],
    ]) {
        cancelled = false;
        await assertRejectsFixed(client[method]('cred_abc'), code);
        assert.equal(cancelled, true, `${method} 应取消超限正文流`);
    }
});

test('network failures and timeouts are fixed errors and never retried', async () => {
    for (const method of ['fetchMe', 'fetchKeys', 'fetchModels', 'fetchBalance', 'fetchModelHealth']) {
        const fetchImpl = makeFetch(async () => { throw new TypeError('fetch failed'); });
        const client = makeClient(fetchImpl);
        await assert.rejects(client[method]('cred_abc'), (error) => {
            assert.equal(error.invalidShape, false);
            assert.equal(error.unauthorized, false);
            return true;
        });
        assert.equal(fetchImpl.calls.length, 1);
    }

    const slow = makeFetch((url, options) => new Promise((resolve, reject) => {
        options.signal.addEventListener('abort', () => {
            reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
        });
    }));
    const client = makeClient(slow, 20);
    await assertRejectsFixed(client.fetchBalance('cred_abc'), 'plugin_balance_fetch_failed');
    assert.equal(slow.calls.length, 1);
});

test('the query client never logs URLs, bodies, or credential values', async () => {
    const recorded = [];
    const methods = ['log', 'info', 'warn', 'error', 'debug'];
    const originals = {};
    for (const method of methods) {
        originals[method] = console[method];
        console[method] = (...args) => recorded.push({ method, args });
    }
    try {
        const fetchImpl = makeFetch((url) => {
            if (url === ME_URL) return jsonResponse({ username: 'alice' });
            if (url === KEYS_URL) return jsonResponse({ keys: [{ id: 'd', name: 'n', masked: 'm', status: 'enabled' }] });
            if (url === MODELS_URL) return jsonResponse({ object: 'list', data: [{ id: 'm', protocol_faces: ['chat'] }] });
            if (url === BALANCE_URL) return jsonResponse(VALID_BALANCE);
            if (url === MODEL_HEALTH_URL) {
                return jsonResponse({
                    items: [{
                        name: 'm', success_rate: null, sample_count: 0,
                        ttft_ms_p50: null, tps_p50: null, last_observed_at: null,
                    }],
                });
            }
            return { status: 500 };
        });
        const client = makeClient(fetchImpl);
        await client.fetchMe('cred_abc');
        await client.fetchKeys('cred_abc');
        await client.fetchModels('cred_abc');
        await client.fetchBalance('cred_abc');
        await client.fetchModelHealth('cred_abc');

        const failing = makeClient(makeFetch({ status: 500, body: streamOf('leak') }));
        await assert.rejects(failing.fetchMe('cred_abc'));
        await assert.rejects(failing.fetchKeys('cred_abc'));
        await assert.rejects(failing.fetchModels('cred_abc'));
        await assert.rejects(failing.fetchBalance('cred_abc'));
        await assert.rejects(failing.fetchModelHealth('cred_abc'));
        assert.equal(recorded.length, 0);
    } finally {
        for (const method of methods) {
            console[method] = originals[method];
        }
    }
});

test('fetchMeKey 401 is marked unauthorized for the plan refresh distinction', async () => {
    const client = makeClient(makeFetch({ status: 401, body: streamOf('{"error":"leak"}') }));
    await assert.rejects(client.fetchMeKey('cred_abc'), (error) => {
        assert.equal(error.code, 'plugin_key_fetch_failed');
        assert.equal(error.unauthorized, true);
        assert.equal(error.body, undefined);
        return true;
    });
    const ok = makeClient(makeFetch(jsonResponse({ key: 'k', username: 'alice' })));
    assert.deepEqual(await ok.fetchMeKey('cred_abc'), { key: 'k', username: 'alice' });
});

// ── 账户摘要面（v1.79）：十三键严格解析 + (status, code) 二元组的原料 ──

const SUMMARY_URL = 'https://gateway.apercus.ai/api/plugin/me/account-summary';

function validSummary() {
    return {
        paid_balance: 0,
        project_free_balance: 1000000,
        reserved: 0,
        debt: 0,
        pending_topup: 0,
        issuable: 1000000,
        last_updated: 1764748800,
        total_remaining: 9000000,
        plan_total: null,
        plan_weekly_used: null,
        plan_weekly_remaining: null,
        plan_expires_at: null,
        observed_at: 1764748800,
    };
}

test('fetchAccountSummary parses the thirteen keys and rejects shape drift', async () => {
    const client = makeClient(makeFetch(jsonResponse(validSummary())));
    const summary = await client.fetchAccountSummary('cred_abc');
    assert.equal(summary.total_remaining, 9000000);
    assert.equal(summary.observed_at, 1764748800);
    assert.equal(summary.plan_total, null);

    const bad = [
        ['缺键', (s) => { delete s.total_remaining; }],
        ['字符串金额（余额面编码，本面非法）', (s) => { s.paid_balance = '1.000000'; }],
        ['负值', (s) => { s.debt = -1; }],
        ['小数', (s) => { s.reserved = 1.5; }],
        ['超 2^53-1', (s) => { s.issuable = Number.MAX_SAFE_INTEGER + 1; }],
        ['observed_at 为 0', (s) => { s.observed_at = 0; }],
        ['plan 三缺一', (s) => { s.plan_total = 100; }],
        ['plan_expires_at 为 0', (s) => {
            s.plan_total = 100; s.plan_weekly_used = 0;
            s.plan_weekly_remaining = 100; s.plan_expires_at = 0;
        }],
    ];
    for (const [name, mutate] of bad) {
        const payload = validSummary();
        mutate(payload);
        const c = makeClient(makeFetch(jsonResponse(payload)));
        await assert.rejects(c.fetchAccountSummary('cred_abc'), (error) => {
            assert.equal(error.invalidShape, true, name);
            return true;
        });
    }

    // plan_* 整组非 null 是合法形态。
    const withPlan = validSummary();
    withPlan.plan_total = 5000000;
    withPlan.plan_weekly_used = 1000000;
    withPlan.plan_weekly_remaining = 4000000;
    withPlan.plan_expires_at = 1767340800;
    const okPlan = makeClient(makeFetch(jsonResponse(withPlan)));
    assert.equal((await okPlan.fetchAccountSummary('cred_abc')).plan_total, 5000000);
});

test('fetchAccountSummary surfaces upstream status and error code for the whitelist', async () => {
    for (const [status, code] of [[403, 'quota_relation_invalid'], [503, 'quota_unavailable']]) {
        const client = makeClient(makeFetch(jsonResponse(
            { error: { code, message: '思考中的上游文案不应外泄' } }, status,
        )));
        await assert.rejects(client.fetchAccountSummary('cred_abc'), (error) => {
            assert.equal(error.code, 'plugin_summary_fetch_failed');
            assert.equal(error.upstreamStatus, status);
            assert.equal(error.upstreamCode, code);
            // 上游 message 不进错误对象。
            assert.equal(error.body, undefined);
            assert.ok(!String(error.message).includes('上游文案'));
            return true;
        });
    }

    // 无码/坏码/超限：状态码仍在，码为空串——调用方据此折叠成 502。
    for (const body of [streamOf('not json'), streamOf('{"error":"flat"}'), streamOf('{"error":{"code":"BAD CODE!"}}')]) {
        const client = makeClient(makeFetch({ status: 403, body }));
        await assert.rejects(client.fetchAccountSummary('cred_abc'), (error) => {
            assert.equal(error.upstreamStatus, 403);
            assert.equal(error.upstreamCode, '');
            return true;
        });
    }

    // 非 200 的体也走 512KB 上限：超限只算「没拿到码」，不读进内存。
    let cancelled = false;
    const chunk = new Uint8Array(100 * 1024);
    const oversized = {
        getReader() {
            return {
                read: async () => ({ done: false, value: chunk }),
                cancel: async () => { cancelled = true; },
            };
        },
    };
    const client = makeClient(makeFetch({ status: 503, body: oversized }));
    await assert.rejects(client.fetchAccountSummary('cred_abc'), (error) => {
        assert.equal(error.upstreamStatus, 503);
        assert.equal(error.upstreamCode, '');
        return true;
    });
    assert.equal(cancelled, true);

    // 401 仍是登录失效语义，不带上游码。
    const unauth = makeClient(makeFetch({ status: 401, body: streamOf('{"error":{"code":"unauthorized"}}') }));
    await assert.rejects(unauth.fetchAccountSummary('cred_abc'), (error) => {
        assert.equal(error.unauthorized, true);
        assert.equal(error.upstreamCode, '');
        return true;
    });
});

test('other query faces keep failing closed on non-200 without exposing the body', async () => {
    // 改动 requestJson 不得改变既有查询面的语义：非 200 仍是固定错误，
    // 只是内部多带了状态码字段；正文依旧不外泄。
    for (const method of ['fetchMe', 'fetchKeys', 'fetchModels', 'fetchBalance']) {
        const client = makeClient(makeFetch(jsonResponse(
            { error: { code: 'unauthorized', message: 'leak-me' } }, 500,
        )));
        await assert.rejects(client[method]('cred_abc'), (error) => {
            assert.equal(error.unauthorized, false);
            assert.equal(error.body, undefined);
            assert.ok(!String(error.message).includes('leak-me'));
            return true;
        });
    }
});
