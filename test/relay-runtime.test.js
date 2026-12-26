'use strict';

// 固定回环中继运行时：准入矩阵、固定上游目标/头、错误映射、流式提交门控、
// 模型列表、映射撤销与并发上限。使用临时回环端口 + stub fetch，不访问真实网关。

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');
const crypto = require('node:crypto');

const { createRelayRuntime } = require('../server/relay.js');

function sha256(value) {
    return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

async function freePort() {
    return new Promise((resolve, reject) => {
        const server = net.createServer();
        server.on('error', reject);
        server.listen(0, '127.0.0.1', () => {
            const port = server.address().port;
            server.close(() => resolve(port));
        });
    });
}

function httpRequest(port, options) {
    const opts = options || {};
    return new Promise((resolve, reject) => {
        const headers = { ...(opts.headers || {}) };
        let body = opts.body;
        if (body !== undefined && typeof body !== 'string' && !Buffer.isBuffer(body)) {
            body = JSON.stringify(body);
            if (!Object.keys(headers).some((key) => key.toLowerCase() === 'content-type')) {
                headers['Content-Type'] = 'application/json';
            }
        }
        if (body !== undefined && !Object.keys(headers).some((key) => key.toLowerCase() === 'content-length')) {
            headers['Content-Length'] = String(Buffer.byteLength(body));
        }
        const req = http.request({
            host: '127.0.0.1',
            port,
            method: opts.method || 'GET',
            path: opts.path || '/',
            headers,
        }, (res) => {
            const chunks = [];
            res.on('data', (chunk) => chunks.push(chunk));
            res.on('end', () => resolve({
                status: res.statusCode,
                headers: res.headers,
                body: Buffer.concat(chunks).toString('utf8'),
            }));
        });
        req.on('error', reject);
        if (body !== undefined) req.write(body);
        req.end();
    });
}

function jsonResponse(status, payload, headers) {
    return new Response(JSON.stringify(payload), {
        status,
        headers: { 'Content-Type': 'application/json', ...(headers || {}) },
    });
}

function sseResponse(text, headers) {
    const encoder = new TextEncoder();
    const body = new ReadableStream({
        start(controller) {
            controller.enqueue(encoder.encode(text));
            controller.close();
        },
    });
    return new Response(body, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream', ...(headers || {}) },
    });
}

function sseFromChunks(chunks) {
    const encoder = new TextEncoder();
    const body = new ReadableStream({
        start(controller) {
            for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
            controller.close();
        },
    });
    return new Response(body, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
    });
}

function errorCode(response) {
    try {
        return JSON.parse(response.body).error.code;
    } catch {
        return null;
    }
}

const ANTHROPIC_PAYLOAD = {
    id: 'msg_123',
    type: 'message',
    role: 'assistant',
    model: 'claude-x',
    content: [{ type: 'text', text: 'Hello' }],
    stop_reason: 'end_turn',
    stop_sequence: null,
    usage: { input_tokens: 4, output_tokens: 2 },
};

const RESPONSES_PAYLOAD = {
    id: 'resp_1',
    object: 'response',
    model: 'gpt-x',
    created_at: 1700000100,
    status: 'completed',
    output: [{
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'Hi' }],
    }],
    usage: { input_tokens: 3, output_tokens: 1, total_tokens: 4 },
};

function anthropicStreamText() {
    return [
        'event: message_start\n',
        `data: ${JSON.stringify({
            type: 'message_start',
            message: { id: 'msg_s1', model: 'claude-stream', created_at: 1700000200, usage: { input_tokens: 10, output_tokens: 1 } },
        })}\n\n`,
        'event: content_block_start\n',
        `data: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })}\n\n`,
        'event: content_block_delta\n',
        `data: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '你好' } })}\n\n`,
        'event: content_block_stop\n',
        `data: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n`,
        'event: message_delta\n',
        `data: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } })}\n\n`,
        'event: message_stop\n',
        `data: ${JSON.stringify({ type: 'message_stop' })}\n\n`,
    ].join('');
}

function responsesStreamText() {
    return [
        'event: response.created\n',
        `data: ${JSON.stringify({
            type: 'response.created',
            response: { id: 'resp_s1', model: 'gpt-stream', created_at: 1710000000, status: 'in_progress' },
        })}\n\n`,
        'event: response.output_text.delta\n',
        `data: ${JSON.stringify({ type: 'response.output_text.delta', delta: '你' })}\n\n`,
        'event: response.output_text.delta\n',
        `data: ${JSON.stringify({ type: 'response.output_text.delta', delta: '好' })}\n\n`,
        'event: response.completed\n',
        `data: ${JSON.stringify({
            type: 'response.completed',
            response: {
                id: 'resp_s1', model: 'gpt-stream', created_at: 1710000000, status: 'completed',
                usage: { input_tokens: 5, output_tokens: 2, total_tokens: 7 },
            },
        })}\n\n`,
    ].join('');
}

async function setup(options) {
    const opts = options || {};
    const port = await freePort();
    const credential = 'A'.repeat(43);
    const fingerprint = sha256(credential);
    const origin = `http://127.0.0.1:${port}`;
    const baseUrl = (face) => `${origin}/${face}/v1`;
    const record = {
        loginCredential: 'cred_login_1',
        key: 'agw_gateway_key_1',
        username: 'alice',
        customKeys: [],
        authGeneration: 'gen-1',
        relayOwnership: {
            baseUrl: baseUrl('anthropic'),
            face: 'anthropic',
            active: fingerprint,
            pending: null,
            history: [],
        },
    };
    const bindingState = { status: 'ok', record };
    const fetchCalls = [];
    const fetchImpl = opts.fetchImpl || (async (url, init) => {
        fetchCalls.push({ url, init });
        if (String(url).endsWith('/v1/messages')) {
            return jsonResponse(200, ANTHROPIC_PAYLOAD);
        }
        if (String(url).endsWith('/v1/responses')) {
            return jsonResponse(200, RESPONSES_PAYLOAD);
        }
        throw new Error(`unexpected fetch ${url}`);
    });
    const gatewayClient = opts.gatewayClient || {
        async fetchModels() {
            return {
                items: [
                    { name: 'claude-x', protocol_faces: ['anthropic'] },
                    { name: 'gpt-x', protocol_faces: ['responses'] },
                    { name: 'both-x', protocol_faces: ['anthropic', 'responses'] },
                ],
            };
        },
    };
    const runtimeOptions = {
        port,
        fetchImpl,
        gatewayClient,
        maxConcurrent: opts.maxConcurrent,
        maxRequestBytes: opts.maxRequestBytes,
        maxNonStreamBytes: opts.maxNonStreamBytes,
        requestBodyTimeoutMs: opts.requestBodyTimeoutMs,
        nonStreamTimeoutMs: opts.nonStreamTimeoutMs,
        streamIdleTimeoutMs: opts.streamIdleTimeoutMs,
        streamTotalTimeoutMs: opts.streamTotalTimeoutMs,
        readBindingState: opts.readBindingState || (async () => bindingState),
        readSettingsState: opts.readSettingsState,
        onUpstreamUnauthorized: opts.onUpstreamUnauthorized,
        onLoginUnauthorized: opts.onLoginUnauthorized,
    };
    if (opts.defaultGates !== true) {
        runtimeOptions.verifiedFaces = opts.verifiedFaces || ['anthropic', 'responses'];
        runtimeOptions.responsesMounted = opts.responsesMounted === undefined ? true : opts.responsesMounted;
    }
    const runtime = createRelayRuntime(runtimeOptions);
    const started = await runtime.start();
    assert.equal(started.ok, true);
    return {
        port,
        origin,
        credential,
        fingerprint,
        record,
        bindingState,
        fetchCalls,
        runtime,
        baseUrl,
        activate(face = 'anthropic') {
            const ok = runtime.activate({
                directories: { root: '/u/alice' },
                rawCredential: credential,
                face,
                baseUrl: baseUrl(face),
                loginCredential: record.loginCredential,
                authGeneration: record.authGeneration,
            });
            assert.equal(ok, true);
            record.relayOwnership.baseUrl = baseUrl(face);
            record.relayOwnership.face = face;
            record.relayOwnership.active = fingerprint;
        },
    };
}

test('relay admission rejects boundary violations, unknown routes and bad credentials before upstream', async () => {
    const ctx = await setup({ maxRequestBytes: 256 });
    ctx.activate('anthropic');
    try {
        const auth = { Authorization: `Bearer ${ctx.credential}` };
        const chatPath = '/anthropic/v1/chat/completions';
        const validBody = { model: 'claude-x', messages: [{ role: 'user', content: 'hi' }], max_tokens: 8 };

        let res = await httpRequest(ctx.port, { method: 'POST', path: chatPath, headers: { ...auth, Host: '127.0.0.1:9999' }, body: validBody });
        assert.equal(res.status, 403);
        assert.equal(errorCode(res), 'relay_forbidden');

        res = await httpRequest(ctx.port, { method: 'POST', path: chatPath, headers: { ...auth, Origin: 'https://evil.example' }, body: validBody });
        assert.equal(res.status, 403);
        res = await httpRequest(ctx.port, { method: 'POST', path: chatPath, headers: { ...auth, 'Sec-Fetch-Mode': 'cors' }, body: validBody });
        assert.equal(res.status, 403);
        res = await httpRequest(ctx.port, { method: 'POST', path: chatPath, headers: { ...auth, 'Sec-Fetch-Site': 'same-origin' }, body: validBody });
        assert.equal(res.status, 403);

        res = await httpRequest(ctx.port, { method: 'POST', path: '/chat/v1/chat/completions', headers: auth, body: validBody });
        assert.equal(res.status, 404);
        assert.equal(errorCode(res), 'relay_not_found');
        res = await httpRequest(ctx.port, { method: 'POST', path: `${chatPath}?x=1`, headers: auth, body: validBody });
        assert.equal(res.status, 404);
        res = await httpRequest(ctx.port, { method: 'GET', path: chatPath, headers: auth });
        assert.equal(res.status, 404);
        res = await httpRequest(ctx.port, { method: 'POST', path: '/anthropic/v1/models', headers: auth, body: validBody });
        assert.equal(res.status, 404);

        res = await httpRequest(ctx.port, { method: 'POST', path: chatPath, body: validBody });
        assert.equal(res.status, 401);
        assert.equal(errorCode(res), 'relay_unauthorized');
        res = await httpRequest(ctx.port, { method: 'POST', path: chatPath, headers: { Authorization: 'Bearer bad' }, body: validBody });
        assert.equal(res.status, 401);
        // 坏凭据即使 body 超过上限也必须先 401，不读体/不返回 413。
        res = await httpRequest(ctx.port, {
            method: 'POST', path: chatPath,
            headers: { Authorization: 'Bearer bad', 'Content-Type': 'application/json' },
            body: JSON.stringify({ ...validBody, pad: 'x'.repeat(64) }),
        });
        assert.equal(res.status, 401);
        res = await httpRequest(ctx.port, { method: 'GET', path: '/anthropic/v1/models' });
        assert.equal(res.status, 401);

        // 路径 face 与凭据归属 face 不一致：404 同形。
        res = await httpRequest(ctx.port, { method: 'POST', path: '/responses/v1/chat/completions', headers: auth, body: { model: 'gpt-x', messages: [{ role: 'user', content: 'hi' }] } });
        assert.equal(res.status, 404);

        res = await httpRequest(ctx.port, { method: 'POST', path: chatPath, headers: { ...auth, 'Content-Type': 'text/plain' }, body: validBody });
        assert.equal(res.status, 400);
        assert.equal(errorCode(res), 'relay_invalid_request');
        for (const contentType of [
            'application/json-patch+json',
            'application/json-evil',
            'application/jsonp',
        ]) {
            res = await httpRequest(ctx.port, {
                method: 'POST', path: chatPath,
                headers: { ...auth, 'Content-Type': contentType },
                body: validBody,
            });
            assert.equal(res.status, 400, contentType);
            assert.equal(errorCode(res), 'relay_invalid_request', contentType);
        }

        res = await httpRequest(ctx.port, { method: 'POST', path: chatPath, headers: auth, body: { ...validBody, pad: 'x'.repeat(400) } });
        assert.equal(res.status, 413);
        assert.equal(errorCode(res), 'relay_payload_too_large');

        res = await httpRequest(ctx.port, { method: 'POST', path: chatPath, headers: auth, body: '{bad' });
        assert.equal(res.status, 400);
        const invalidUtf8Body = Buffer.concat([
            Buffer.from('{"model":"claude-x","messages":[{"role":"user","content":"'),
            Buffer.from([0xff]),
            Buffer.from('"}],"max_tokens":8}'),
        ]);
        res = await httpRequest(ctx.port, {
            method: 'POST', path: chatPath,
            headers: { ...auth, 'Content-Type': 'application/json' },
            body: invalidUtf8Body,
        });
        assert.equal(res.status, 400);
        assert.equal(errorCode(res), 'relay_invalid_request');
        res = await httpRequest(ctx.port, { method: 'POST', path: chatPath, headers: auth, body: { ...validBody, seed: 42 } });
        assert.equal(res.status, 400);
        assert.equal(errorCode(res), 'relay_invalid_request');

        // GET models 无 body、无 Content-Type 也可用。
        res = await httpRequest(ctx.port, { method: 'GET', path: '/anthropic/v1/models', headers: auth });
        assert.equal(res.status, 200);
        const models = JSON.parse(res.body);
        assert.deepEqual(models, {
            object: 'list',
            data: [
                { object: 'model', id: 'claude-x' },
                { object: 'model', id: 'both-x' },
            ],
        });
        assert.equal(ctx.fetchCalls.length, 0, 'rejected requests must not reach upstream');
    } finally {
        await ctx.runtime.stop();
    }
});

test('unverified or unmounted face behaves like unknown route and GET models requires mapping', async () => {
    const ctx = await setup({ verifiedFaces: ['anthropic'], responsesMounted: false });
    ctx.activate('anthropic');
    try {
        const res = await httpRequest(ctx.port, {
            method: 'POST', path: '/responses/v1/chat/completions',
            headers: { Authorization: `Bearer ${ctx.credential}` },
            body: { model: 'gpt-x', messages: [{ role: 'user', content: 'hi' }] },
        });
        assert.equal(res.status, 404);
        assert.equal(errorCode(res), 'relay_not_found');
        assert.equal(ctx.fetchCalls.length, 0);
        assert.deepEqual(ctx.runtime.getUsableFaces(), ['anthropic']);
    } finally {
        await ctx.runtime.stop();
    }
});

test('valid requests use fixed upstream URL/headers and current binding key without leaking secrets', async () => {
    const ctx = await setup();
    ctx.activate('anthropic');
    try {
        let res = await httpRequest(ctx.port, {
            method: 'POST', path: '/anthropic/v1/chat/completions',
            headers: {
                Authorization: `Bearer ${ctx.credential}`,
                'Content-Type': 'application/json; charset=utf-8',
                Cookie: 'session=secret-cookie',
                'User-Agent': 'SillyTavern-test',
            },
            body: {
                model: 'claude-x',
                messages: [
                    { role: 'system', content: 'sys' },
                    { role: 'user', content: 'hi' },
                ],
                max_tokens: 16,
                temperature: 0.5,
                stream: false,
            },
        });
        assert.equal(res.status, 200);
        assert.equal(res.headers['cache-control'], 'no-store');
        assert.equal(res.headers['x-content-type-options'], 'nosniff');
        const payload = JSON.parse(res.body);
        assert.equal(payload.object, 'chat.completion');
        assert.equal(payload.choices[0].message.content, 'Hello');
        assert.equal(res.body.includes('agw_gateway_key_1'), false);
        assert.equal(res.body.includes(ctx.credential), false);
        assert.equal(res.body.includes('cred_login_1'), false);

        assert.equal(ctx.fetchCalls.length, 1);
        const call = ctx.fetchCalls[0];
        assert.equal(call.url, 'https://api.apercus.ai/v1/messages');
        assert.equal(call.init.method, 'POST');
        assert.equal(call.init.redirect, 'error');
        assert.equal(call.init.headers.Authorization, 'Bearer agw_gateway_key_1');
        assert.equal(call.init.headers['anthropic-version'], '2023-06-01');
        assert.equal(call.init.headers.Accept, 'application/json');
        assert.equal(call.init.headers.Cookie, undefined);
        assert.equal(call.init.headers['User-Agent'], undefined);
        const upstream = JSON.parse(call.init.body);
        assert.equal(upstream.model, 'claude-x');
        assert.equal(upstream.system, 'sys');
        assert.deepEqual(upstream.messages, [{ role: 'user', content: 'hi' }]);
        assert.equal(upstream.max_tokens, 16);

        // key 刷新后同一绑定/代际/归属下使用最新网关 key。
        ctx.record.key = 'agw_gateway_key_2';
        res = await httpRequest(ctx.port, {
            method: 'POST', path: '/anthropic/v1/chat/completions',
            headers: { Authorization: `Bearer ${ctx.credential}` },
            body: { model: 'claude-x', messages: [{ role: 'user', content: 'hi2' }], max_tokens: 8 },
        });
        assert.equal(res.status, 200);
        assert.equal(ctx.fetchCalls[1].init.headers.Authorization, 'Bearer agw_gateway_key_2');

        // 绑定身份/代际/归属变化后旧映射立即失效（401，不请求上游）。
        ctx.record.loginCredential = 'cred_login_2';
        res = await httpRequest(ctx.port, {
            method: 'POST', path: '/anthropic/v1/chat/completions',
            headers: { Authorization: `Bearer ${ctx.credential}` },
            body: { model: 'claude-x', messages: [{ role: 'user', content: 'hi3' }], max_tokens: 8 },
        });
        assert.equal(res.status, 401);
        assert.equal(errorCode(res), 'relay_unauthorized');
        assert.equal(ctx.fetchCalls.length, 2);

        // 撤销后旧凭据同样 401。
        ctx.record.loginCredential = 'cred_login_1';
        ctx.runtime.revokeRoot('/u/alice');
        res = await httpRequest(ctx.port, {
            method: 'GET', path: '/anthropic/v1/models',
            headers: { Authorization: `Bearer ${ctx.credential}` },
        });
        assert.equal(res.status, 401);
    } finally {
        await ctx.runtime.stop();
    }
});

test('default build keeps all non-chat faces disabled at runtime', async () => {
    const ctx = await setup({ defaultGates: true });
    try {
        assert.deepEqual(ctx.runtime.getUsableFaces(), []);
        const activated = ctx.runtime.activate({
            directories: { root: '/u/alice' },
            rawCredential: ctx.credential,
            face: 'anthropic',
            baseUrl: ctx.baseUrl('anthropic'),
            loginCredential: ctx.record.loginCredential,
            authGeneration: ctx.record.authGeneration,
        });
        assert.equal(activated, false);
        for (const face of ['anthropic', 'responses']) {
            const res = await httpRequest(ctx.port, {
                method: 'POST', path: `/${face}/v1/chat/completions`,
                headers: { Authorization: `Bearer ${ctx.credential}` },
                body: { model: 'claude-x', messages: [{ role: 'user', content: 'hi' }], max_tokens: 8 },
            });
            assert.equal(res.status, 404, face);
            assert.equal(errorCode(res), 'relay_not_found', face);
        }
        assert.equal(ctx.fetchCalls.length, 0);
    } finally {
        await ctx.runtime.stop();
    }
});

test('responses face uses fixed /v1/responses path and translates non-stream response', async () => {
    const ctx = await setup();
    ctx.activate('responses');
    try {
        const res = await httpRequest(ctx.port, {
            method: 'POST', path: '/responses/v1/chat/completions',
            headers: { Authorization: `Bearer ${ctx.credential}` },
            body: { model: 'gpt-x', messages: [{ role: 'user', content: 'hi' }], max_tokens: 8 },
        });
        assert.equal(res.status, 200);
        assert.equal(JSON.parse(res.body).choices[0].message.content, 'Hi');
        assert.equal(ctx.fetchCalls[0].url, 'https://api.apercus.ai/v1/responses');
        const upstream = JSON.parse(ctx.fetchCalls[0].init.body);
        assert.equal(upstream.store, false);
        assert.equal(upstream.model, 'gpt-x');
    } finally {
        await ctx.runtime.stop();
    }
});

test('responses streaming translates SSE to chat chunks and finishes with [DONE]', async () => {
    const ctx = await setup({
        fetchImpl: async (url, init) => {
            assert.equal(String(url), 'https://api.apercus.ai/v1/responses');
            const upstream = JSON.parse(init.body);
            assert.equal(upstream.stream, true);
            assert.equal(upstream.store, false);
            return sseFromChunks(responsesStreamText().match(/[\s\S]{1,13}/g) || []);
        },
    });
    ctx.activate('responses');
    try {
        const res = await httpRequest(ctx.port, {
            method: 'POST', path: '/responses/v1/chat/completions',
            headers: { Authorization: `Bearer ${ctx.credential}` },
            body: {
                model: 'gpt-x',
                messages: [{ role: 'user', content: 'hi' }],
                max_tokens: 8,
                stream: true,
            },
        });
        assert.equal(res.status, 200);
        assert.match(res.headers['content-type'], /^text\/event-stream/);
        assert.ok(res.body.includes('"content":"你"'));
        assert.ok(res.body.includes('"content":"好"'));
        assert.ok(res.body.includes('"finish_reason":"stop"'));
        assert.ok(res.body.includes('"prompt_tokens":5'));
        assert.ok(res.body.includes('"completion_tokens":2'));
        assert.ok(res.body.includes('data: [DONE]'));
        assert.equal(res.body.includes(ctx.credential), false);
    } finally {
        await ctx.runtime.stop();
    }
});

test('anthropic streaming tolerates keepalive ping after terminal event', async () => {
    const ctx = await setup({
        fetchImpl: async () => sseResponse(
            anthropicStreamText() + 'event: ping\ndata: {"type":"ping"}\n\n',
        ),
    });
    ctx.activate('anthropic');
    try {
        const res = await httpRequest(ctx.port, {
            method: 'POST', path: '/anthropic/v1/chat/completions',
            headers: { Authorization: `Bearer ${ctx.credential}` },
            body: {
                model: 'claude-x',
                messages: [{ role: 'user', content: 'hi' }],
                max_tokens: 8,
                stream: true,
            },
        });
        assert.equal(res.status, 200);
        assert.ok(res.body.includes('"content":"你好"'));
        assert.ok(res.body.includes('"finish_reason":"stop"'));
        assert.ok(res.body.includes('data: [DONE]'));
        assert.equal(res.body.includes('relay_stream_failed'), false);
    } finally {
        await ctx.runtime.stop();
    }
});

test('upstream non-2xx maps fixed errors, never echoes body, never retries, keeps safe Retry-After', async () => {
    const calls = [];
    const unauthorized = [];
    const statuses = [
        [400, 400, 'relay_upstream_rejected'],
        [401, 401, 'relay_upstream_unauthorized'],
        [403, 403, 'relay_upstream_forbidden'],
        [404, 404, 'relay_model_unavailable'],
        [408, 504, 'relay_upstream_timeout'],
        [413, 413, 'relay_upstream_too_large'],
        [422, 422, 'relay_upstream_invalid'],
        [429, 429, 'relay_rate_limited'],
        [500, 502, 'relay_upstream_unavailable'],
        [503, 502, 'relay_upstream_unavailable'],
    ];
    const ctx = await setup({
        fetchImpl: async (url, init) => {
            calls.push({ url, init });
            const next = statuses[calls.length - 1];
            return new Response(`SECRET_UPSTREAM_BODY agw_gateway_key_1 ${next[0]}`, {
                status: next[0],
                headers: {
                    'Content-Type': 'text/plain',
                    'Retry-After': next[0] === 429 ? '30' : 'not-a-number',
                    'X-Upstream-Secret': 'leak',
                },
            });
        },
        onUpstreamUnauthorized: async () => { unauthorized.push(Date.now()); },
    });
    ctx.activate('anthropic');
    try {
        for (const [upstreamStatus, expectedStatus, expectedCode] of statuses) {
            const res = await httpRequest(ctx.port, {
                method: 'POST', path: '/anthropic/v1/chat/completions',
                headers: { Authorization: `Bearer ${ctx.credential}` },
                body: { model: 'claude-x', messages: [{ role: 'user', content: 'hi' }], max_tokens: 8 },
            });
            assert.equal(res.status, expectedStatus, `upstream ${upstreamStatus}`);
            assert.equal(errorCode(res), expectedCode, `upstream ${upstreamStatus}`);
            assert.equal(res.body.includes('SECRET_UPSTREAM_BODY'), false);
            assert.equal(res.body.includes('agw_gateway_key_1'), false);
            assert.equal(res.body.includes(ctx.credential), false);
            assert.equal(res.headers['x-upstream-secret'], undefined);
            if (upstreamStatus === 429) assert.equal(res.headers['retry-after'], '30');
            else assert.equal(res.headers['retry-after'], undefined);
        }
        assert.equal(calls.length, statuses.length, 'one upstream call per request, no retry');
        assert.equal(unauthorized.length, 1);
    } finally {
        await ctx.runtime.stop();
    }
});

test('redirect error, invalid 2xx shape, content-type and size caps fail closed', async () => {
    const mode = { current: 'redirect' };
    const ctx = await setup({
        maxNonStreamBytes: 128,
        fetchImpl: async (url, init) => {
            if (mode.current === 'redirect') {
                assert.equal(init.redirect, 'error');
                throw new TypeError('redirect blocked');
            }
            if (mode.current === 'text') return new Response('not json', { status: 200, headers: { 'Content-Type': 'text/plain' } });
            if (mode.current === 'json-invalid') return new Response('{bad', { status: 200, headers: { 'Content-Type': 'application/json' } });
            if (mode.current === 'bad-utf8') {
                return new Response(new Uint8Array([0x7b, 0x22, 0xff, 0x22, 0x7d]), {
                    status: 200,
                    headers: { 'Content-Type': 'application/json' },
                });
            }
            if (mode.current === 'anthropic-error') {
                return jsonResponse(200, { ...ANTHROPIC_PAYLOAD, error: { type: 'overloaded_error', message: 'SECRET' } });
            }
            if (mode.current === 'too-large-header') {
                return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json', 'Content-Length': '999' } });
            }
            if (mode.current === 'too-large-stream') {
                return new Response(new ReadableStream({
                    start(controller) {
                        controller.enqueue(new TextEncoder().encode(JSON.stringify({ ...ANTHROPIC_PAYLOAD, content: [{ type: 'text', text: 'x'.repeat(500) }] })));
                        controller.close();
                    },
                }), { status: 200, headers: { 'Content-Type': 'application/json' } });
            }
            throw new Error('unexpected mode');
        },
    });
    ctx.activate('anthropic');
    try {
        const cases = [
            ['redirect', 502, 'relay_upstream_unavailable'],
            ['text', 502, 'relay_upstream_invalid_response'],
            ['json-invalid', 502, 'relay_upstream_invalid_response'],
            ['bad-utf8', 502, 'relay_upstream_invalid_response'],
            ['anthropic-error', 502, 'relay_upstream_invalid_response'],
            ['too-large-header', 502, 'relay_upstream_invalid_response'],
            ['too-large-stream', 502, 'relay_upstream_invalid_response'],
        ];
        for (const [name, status, code] of cases) {
            mode.current = name;
            const res = await httpRequest(ctx.port, {
                method: 'POST', path: '/anthropic/v1/chat/completions',
                headers: { Authorization: `Bearer ${ctx.credential}` },
                body: { model: 'claude-x', messages: [{ role: 'user', content: 'hi' }], max_tokens: 8 },
            });
            assert.equal(res.status, status, name);
            assert.equal(errorCode(res), code, name);
            assert.equal(res.body.includes('SECRET'), false, name);
        }
    } finally {
        await ctx.runtime.stop();
    }
});

test('streaming success translates SSE, pre-commit errors return non-2xx, post-commit errors end with fixed frame', async () => {
    const mode = { current: 'success' };
    const ctx = await setup({
        fetchImpl: async () => {
            if (mode.current === 'success') return sseFromChunks(anthropicStreamText().match(/[\s\S]{1,17}/g) || []);
            if (mode.current === 'pre-commit') {
                return sseResponse([
                    'event: error\n',
                    'data: {"type":"error","error":{"type":"overloaded_error","message":"SECRET_UPSTREAM"}}\n\n',
                ].join(''));
            }
            if (mode.current === 'post-commit') {
                return sseResponse([
                    'event: message_start\n',
                    `data: ${JSON.stringify({ type: 'message_start', message: { id: 'm', model: 'c', usage: { input_tokens: 1, output_tokens: 1 } } })}\n\n`,
                    'event: content_block_start\n',
                    `data: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })}\n\n`,
                    'event: content_block_delta\n',
                    `data: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'partial' } })}\n\n`,
                    'event: error\n',
                    'data: {"type":"error","error":{"type":"overloaded_error","message":"SECRET_UPSTREAM"}}\n\n',
                ].join(''));
            }
            if (mode.current === 'bad-content-type') {
                return jsonResponse(200, ANTHROPIC_PAYLOAD);
            }
            if (mode.current === 'bad-json') {
                return sseResponse('event: content_block_delta\ndata: {bad\n\n');
            }
            if (mode.current === 'bad-utf8-pre') {
                return new Response(new ReadableStream({
                    start(controller) {
                        controller.enqueue(new Uint8Array([0xff]));
                        controller.close();
                    },
                }), { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
            }
            if (mode.current === 'bad-utf8-post') {
                const nl = String.fromCharCode(10);
                const start = 'event: message_start' + nl
                    + 'data: ' + JSON.stringify({
                        type: 'message_start',
                        message: { id: 'm', model: 'c', usage: { input_tokens: 1, output_tokens: 1 } },
                    }) + nl + nl
                    + 'event: content_block_start' + nl
                    + 'data: ' + JSON.stringify({
                        type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' },
                    }) + nl + nl
                    + 'event: content_block_delta' + nl
                    + 'data: ' + JSON.stringify({
                        type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'partial' },
                    }) + nl + nl;
                return new Response(new ReadableStream({
                    start(controller) {
                        controller.enqueue(new TextEncoder().encode(start));
                        controller.enqueue(new Uint8Array([0xff]));
                        controller.close();
                    },
                }), { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
            }
            if (mode.current === 'trailing-terminal') {
                return sseResponse(anthropicStreamText()
                    + 'event: message_stop\n'
                    + `data: ${JSON.stringify({ type: 'message_stop' })}\n\n`);
            }
            throw new Error('unexpected');
        },
    });
    ctx.activate('anthropic');
    try {
        const body = { model: 'claude-x', messages: [{ role: 'user', content: 'hi' }], max_tokens: 8, stream: true };

        let res = await httpRequest(ctx.port, {
            method: 'POST', path: '/anthropic/v1/chat/completions',
            headers: { Authorization: `Bearer ${ctx.credential}` },
            body,
        });
        assert.equal(res.status, 200);
        assert.match(res.headers['content-type'], /^text\/event-stream/);
        assert.ok(res.body.includes('"content":"你好"'));
        assert.ok(res.body.includes('"finish_reason":"stop"'));
        assert.ok(res.body.includes('data: [DONE]'));
        assert.equal(res.body.includes('SECRET_UPSTREAM'), false);

        mode.current = 'pre-commit';
        res = await httpRequest(ctx.port, {
            method: 'POST', path: '/anthropic/v1/chat/completions',
            headers: { Authorization: `Bearer ${ctx.credential}` },
            body,
        });
        assert.equal(res.status, 502);
        assert.equal(errorCode(res), 'relay_upstream_invalid_response');
        assert.equal(res.body.includes('SECRET_UPSTREAM'), false);

        mode.current = 'post-commit';
        res = await httpRequest(ctx.port, {
            method: 'POST', path: '/anthropic/v1/chat/completions',
            headers: { Authorization: `Bearer ${ctx.credential}` },
            body,
        });
        assert.equal(res.status, 200);
        assert.ok(res.body.includes('partial'));
        assert.ok(res.body.includes('relay_stream_failed'));
        assert.equal(res.body.includes('[DONE]'), false);
        assert.equal(res.body.includes('SECRET_UPSTREAM'), false);

        mode.current = 'bad-content-type';
        res = await httpRequest(ctx.port, {
            method: 'POST', path: '/anthropic/v1/chat/completions',
            headers: { Authorization: `Bearer ${ctx.credential}` },
            body,
        });
        assert.equal(res.status, 502);
        assert.equal(errorCode(res), 'relay_upstream_invalid_response');

        mode.current = 'bad-json';
        res = await httpRequest(ctx.port, {
            method: 'POST', path: '/anthropic/v1/chat/completions',
            headers: { Authorization: `Bearer ${ctx.credential}` },
            body,
        });
        assert.equal(res.status, 502);
        assert.equal(errorCode(res), 'relay_upstream_invalid_response');

        mode.current = 'bad-utf8-pre';
        res = await httpRequest(ctx.port, {
            method: 'POST', path: '/anthropic/v1/chat/completions',
            headers: { Authorization: `Bearer ${ctx.credential}` },
            body,
        });
        assert.equal(res.status, 502);
        assert.equal(errorCode(res), 'relay_upstream_invalid_response');

        mode.current = 'bad-utf8-post';
        res = await httpRequest(ctx.port, {
            method: 'POST', path: '/anthropic/v1/chat/completions',
            headers: { Authorization: `Bearer ${ctx.credential}` },
            body,
        });
        assert.equal(res.status, 200);
        assert.ok(res.body.includes('partial'));
        assert.ok(res.body.includes('relay_stream_failed'));
        assert.equal(res.body.includes('[DONE]'), false);

        // 终止事件后尾随重复终止：已提交流按错误收口，不写成功终止/[DONE]。
        mode.current = 'trailing-terminal';
        res = await httpRequest(ctx.port, {
            method: 'POST', path: '/anthropic/v1/chat/completions',
            headers: { Authorization: `Bearer ${ctx.credential}` },
            body,
        });
        assert.equal(res.status, 200);
        assert.ok(res.body.includes('你好'));
        assert.ok(res.body.includes('relay_stream_failed'));
        assert.equal(res.body.includes('"finish_reason":"stop"'), false);
        assert.equal(res.body.includes('[DONE]'), false);
    } finally {
        await ctx.runtime.stop();
    }
});

test('stream pre-commit timeout/network errors map to 504/502 and non-stream body timeout maps to 504', async () => {
    const mode = { current: 'stream-timeout' };
    const ctx = await setup({
        streamIdleTimeoutMs: 30,
        streamTotalTimeoutMs: 500,
        nonStreamTimeoutMs: 30,
        fetchImpl: async () => {
            if (mode.current === 'stream-timeout') {
                const body = new ReadableStream({ start() { /* never emits */ } });
                return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
            }
            if (mode.current === 'stream-network') {
                const body = new ReadableStream({
                    start(controller) { controller.error(new Error('socket reset')); },
                });
                return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
            }
            if (mode.current === 'nonstream-timeout') {
                const body = new ReadableStream({ start() { /* never closes */ } });
                return new Response(body, { status: 200, headers: { 'Content-Type': 'application/json' } });
            }
            if (mode.current === 'nonstream-network') {
                const encoder = new TextEncoder();
                const body = new ReadableStream({
                    start(controller) {
                        controller.enqueue(encoder.encode('{"id":'));
                        controller.error(new Error('socket reset'));
                    },
                });
                return new Response(body, { status: 200, headers: { 'Content-Type': 'application/json' } });
            }
            throw new Error('unexpected');
        },
    });
    ctx.activate('anthropic');
    try {
        const base = {
            model: 'claude-x',
            messages: [{ role: 'user', content: 'hi' }],
            max_tokens: 8,
        };
        const request = (stream) => httpRequest(ctx.port, {
            method: 'POST', path: '/anthropic/v1/chat/completions',
            headers: { Authorization: `Bearer ${ctx.credential}` },
            body: { ...base, stream },
        });

        let res = await request(true);
        assert.equal(res.status, 504);
        assert.equal(errorCode(res), 'relay_upstream_timeout');

        mode.current = 'stream-network';
        res = await request(true);
        assert.equal(res.status, 502);
        assert.equal(errorCode(res), 'relay_upstream_unavailable');

        mode.current = 'nonstream-timeout';
        res = await request(false);
        assert.equal(res.status, 504);
        assert.equal(errorCode(res), 'relay_upstream_timeout');

        mode.current = 'nonstream-network';
        res = await request(false);
        assert.equal(res.status, 502);
        assert.equal(errorCode(res), 'relay_upstream_unavailable');
    } finally {
        await ctx.runtime.stop();
    }
});

test('stalled stream backpressure is aborted by timeout and releases concurrency slot', async () => {
    let upstreamStartedResolve;
    const upstreamStarted = new Promise((resolve) => { upstreamStartedResolve = resolve; });
    const encoder = new TextEncoder();
    const messageStart = 'event: message_start\n'
        + `data: ${JSON.stringify({ type: 'message_start', message: { id: 'm', model: 'c', usage: { input_tokens: 1, output_tokens: 1 } } })}\n\n`;
    const startEvent = 'event: content_block_start\n'
        + `data: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })}\n\n`;
    const deltaEvent = 'event: content_block_delta\n'
        + `data: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'x'.repeat(64 * 1024) } })}\n\n`;
    let cancelled = false;
    const ctx = await setup({
        maxConcurrent: 1,
        streamIdleTimeoutMs: 120,
        streamTotalTimeoutMs: 800,
        fetchImpl: async () => {
            upstreamStartedResolve();
            let stage = 0;
            const body = new ReadableStream({
                pull(controller) {
                    if (cancelled) return;
                    if (stage === 0) {
                        stage = 1;
                        controller.enqueue(encoder.encode(messageStart));
                        return;
                    }
                    if (stage === 1) {
                        stage = 2;
                        controller.enqueue(encoder.encode(startEvent));
                        return;
                    }
                    controller.enqueue(encoder.encode(deltaEvent));
                },
                cancel() { cancelled = true; },
            });
            return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
        },
    });
    ctx.activate('anthropic');
    const body = JSON.stringify({
        model: 'claude-x', messages: [{ role: 'user', content: 'hi' }], max_tokens: 8, stream: true,
    });
    let stalledReq = null;
    let stalledRes = null;
    try {
        await new Promise((resolve, reject) => {
            stalledReq = http.request({
                host: '127.0.0.1',
                port: ctx.port,
                method: 'POST',
                path: '/anthropic/v1/chat/completions',
                headers: {
                    Authorization: `Bearer ${ctx.credential}`,
                    'Content-Type': 'application/json',
                    'Content-Length': String(Buffer.byteLength(body)),
                },
            }, (res) => {
                stalledRes = res;
                res.pause();
                resolve();
            });
            stalledReq.on('error', () => {});
            stalledReq.end(body);
        });
        await upstreamStarted;
        await new Promise((resolve) => setTimeout(resolve, 20));
        // 客户端暂停读取 → 服务端写背压挂起，占满唯一并发槽。
        let probe = await httpRequest(ctx.port, {
            method: 'GET', path: '/anthropic/v1/models',
            headers: { Authorization: `Bearer ${ctx.credential}` },
        });
        assert.equal(probe.status, 503);
        assert.equal(errorCode(probe), 'relay_busy');

        await new Promise((resolve) => setTimeout(resolve, 260));
        probe = await httpRequest(ctx.port, {
            method: 'GET', path: '/anthropic/v1/models',
            headers: { Authorization: `Bearer ${ctx.credential}` },
        });
        assert.equal(probe.status, 200, 'timeout must unblock drain wait and release slot');
        assert.equal(cancelled, true);
    } finally {
        if (stalledRes) stalledRes.destroy();
        if (stalledReq) stalledReq.destroy();
        await ctx.runtime.stop();
    }
});

test('long stream resets idle timer without accumulating stale timer handles', async () => {
    const chunks = (anthropicStreamText().match(/[\s\S]{1,7}/g) || []);
    assert.ok(chunks.length > 20);
    const ctx = await setup({
        streamIdleTimeoutMs: 5000,
        streamTotalTimeoutMs: 10000,
        fetchImpl: async () => sseFromChunks(chunks),
    });
    ctx.activate('anthropic');
    const created = new Set();
    const clearCounts = new Map();
    const originalSetTimeout = global.setTimeout;
    const originalClearTimeout = global.clearTimeout;
    global.setTimeout = function patchedSetTimeout(fn, ms, ...args) {
        const handle = originalSetTimeout.call(this, fn, ms, ...args);
        created.add(handle);
        return handle;
    };
    global.clearTimeout = function patchedClearTimeout(handle) {
        if (created.has(handle)) {
            clearCounts.set(handle, (clearCounts.get(handle) || 0) + 1);
        }
        return originalClearTimeout.call(this, handle);
    };
    try {
        const res = await httpRequest(ctx.port, {
            method: 'POST',
            path: '/anthropic/v1/chat/completions',
            headers: { Authorization: `Bearer ${ctx.credential}` },
            body: {
                model: 'claude-x',
                messages: [{ role: 'user', content: 'hi' }],
                max_tokens: 8,
                stream: true,
            },
        });
        assert.equal(res.status, 200);
        assert.ok(res.body.includes('data: [DONE]'));
        assert.ok(created.size >= chunks.length, 'idle/total timers were armed');
        for (const [handle, count] of clearCounts) {
            assert.equal(count, 1, `timer ${String(handle)} must be cleared exactly once`);
        }
        assert.equal(clearCounts.size, created.size, 'every armed timer must be cleared');
    } finally {
        global.setTimeout = originalSetTimeout;
        global.clearTimeout = originalClearTimeout;
        await ctx.runtime.stop();
    }
});

test('GET models filters by mapped face, uses login credential and handles gateway unauthorized', async () => {
    const calls = [];
    let failUnauthorized = false;
    const loginUnauthorized = [];
    const ctx = await setup({
        gatewayClient: {
            async fetchModels(loginCredential) {
                calls.push(loginCredential);
                if (failUnauthorized) {
                    const error = new Error('unauthorized');
                    error.unauthorized = true;
                    throw error;
                }
                return {
                    items: [
                        { name: 'a', protocol_faces: ['anthropic'] },
                        { name: 'b', protocol_faces: ['responses'] },
                        { name: 'c', protocol_faces: ['anthropic', 'responses'] },
                    ],
                };
            },
        },
        onLoginUnauthorized: async (info) => { loginUnauthorized.push(info); },
    });
    ctx.activate('responses');
    try {
        const auth = { Authorization: `Bearer ${ctx.credential}` };
        let res = await httpRequest(ctx.port, { method: 'GET', path: '/responses/v1/models', headers: auth });
        assert.equal(res.status, 200);
        assert.equal(res.headers['cache-control'], 'no-store');
        assert.deepEqual(JSON.parse(res.body), {
            object: 'list',
            data: [
                { object: 'model', id: 'b' },
                { object: 'model', id: 'c' },
            ],
        });
        assert.deepEqual(calls, ['cred_login_1']);

        failUnauthorized = true;
        res = await httpRequest(ctx.port, { method: 'GET', path: '/responses/v1/models', headers: auth });
        assert.equal(res.status, 401);
        assert.equal(errorCode(res), 'relay_upstream_unauthorized');
        assert.equal(loginUnauthorized.length, 1);
        assert.equal(loginUnauthorized[0].loginCredential, 'cred_login_1');
    } finally {
        await ctx.runtime.stop();
    }
});

test('GET models uses the same concurrency slot as chat requests', async () => {
    let releaseModels;
    let startedResolve;
    const started = new Promise((resolve) => { startedResolve = resolve; });
    const ctx = await setup({
        maxConcurrent: 1,
        gatewayClient: {
            async fetchModels() {
                startedResolve();
                await new Promise((resolve) => { releaseModels = resolve; });
                return { items: [{ name: 'm', protocol_faces: ['responses'] }] };
            },
        },
    });
    ctx.activate('responses');
    try {
        const auth = { Authorization: `Bearer ${ctx.credential}` };
        const first = httpRequest(ctx.port, { method: 'GET', path: '/responses/v1/models', headers: auth });
        await started;
        const second = await httpRequest(ctx.port, { method: 'GET', path: '/responses/v1/models', headers: auth });
        assert.equal(second.status, 503);
        assert.equal(errorCode(second), 'relay_busy');
        releaseModels();
        const firstRes = await first;
        assert.equal(firstRes.status, 200);
    } finally {
        await ctx.runtime.stop();
    }
});

test('concurrency cap returns fixed 503 relay_busy without queueing', async () => {
    let releaseFirst;
    let startedResolve;
    const started = new Promise((resolve) => { startedResolve = resolve; });
    let count = 0;
    const ctx = await setup({
        maxConcurrent: 1,
        fetchImpl: async () => {
            count += 1;
            if (count === 1) {
                startedResolve();
                await new Promise((resolve) => { releaseFirst = resolve; });
                return jsonResponse(200, ANTHROPIC_PAYLOAD);
            }
            return jsonResponse(200, ANTHROPIC_PAYLOAD);
        },
    });
    ctx.activate('anthropic');
    try {
        const body = { model: 'claude-x', messages: [{ role: 'user', content: 'hi' }], max_tokens: 8 };
        const first = httpRequest(ctx.port, {
            method: 'POST', path: '/anthropic/v1/chat/completions',
            headers: { Authorization: `Bearer ${ctx.credential}` },
            body,
        });
        await started;
        const second = await httpRequest(ctx.port, {
            method: 'POST', path: '/anthropic/v1/chat/completions',
            headers: { Authorization: `Bearer ${ctx.credential}` },
            body,
        });
        assert.equal(second.status, 503);
        assert.equal(errorCode(second), 'relay_busy');
        releaseFirst();
        const firstRes = await first;
        assert.equal(firstRes.status, 200);
        const third = await httpRequest(ctx.port, {
            method: 'POST', path: '/anthropic/v1/chat/completions',
            headers: { Authorization: `Bearer ${ctx.credential}` },
            body,
        });
        assert.equal(third.status, 200);
    } finally {
        await ctx.runtime.stop();
    }
});

test('concurrency cap applies before verifyMapping reads binding and settings', async () => {
    let ctxRef = null;
    let releaseGate;
    const gate = new Promise((resolve) => { releaseGate = resolve; });
    let signalFirstRead;
    const firstReadStarted = new Promise((resolve) => { signalFirstRead = resolve; });
    let reads = 0;
    const ctx = await setup({
        maxConcurrent: 1,
        readBindingState: async () => {
            reads += 1;
            if (reads === 1) {
                signalFirstRead();
                await gate;
            }
            return ctxRef.bindingState;
        },
    });
    ctxRef = ctx;
    ctx.activate('anthropic');
    try {
        const body = { model: 'claude-x', messages: [{ role: 'user', content: 'hi' }], max_tokens: 8 };
        const first = httpRequest(ctx.port, {
            method: 'POST',
            path: '/anthropic/v1/chat/completions',
            headers: { Authorization: `Bearer ${ctx.credential}` },
            body,
        });
        await firstReadStarted;
        const second = await httpRequest(ctx.port, {
            method: 'POST',
            path: '/anthropic/v1/chat/completions',
            headers: { Authorization: `Bearer ${ctx.credential}` },
            body,
        });
        assert.equal(second.status, 503);
        assert.equal(errorCode(second), 'relay_busy');
        const models = await httpRequest(ctx.port, {
            method: 'GET',
            path: '/anthropic/v1/models',
            headers: { Authorization: `Bearer ${ctx.credential}` },
        });
        assert.equal(models.status, 503);
        assert.equal(errorCode(models), 'relay_busy');
        assert.equal(reads, 1, 'rejected requests must not perform binding/settings reads');
        releaseGate();
        const firstRes = await first;
        assert.equal(firstRes.status, 200);
    } finally {
        releaseGate();
        await ctx.runtime.stop();
    }
});

test('client disconnect aborts the in-flight upstream fetch', async () => {
    let startedResolve;
    let abortResolve;
    const started = new Promise((resolve) => { startedResolve = resolve; });
    const aborted = new Promise((resolve) => { abortResolve = resolve; });
    const ctx = await setup({
        fetchImpl: async (url, init) => new Promise((resolve, reject) => {
            startedResolve();
            init.signal.addEventListener('abort', () => {
                abortResolve();
                reject(new Error('aborted'));
            });
        }),
    });
    ctx.activate('anthropic');
    try {
        const body = JSON.stringify({ model: 'claude-x', messages: [{ role: 'user', content: 'hi' }], max_tokens: 8 });
        const req = http.request({
            host: '127.0.0.1',
            port: ctx.port,
            method: 'POST',
            path: '/anthropic/v1/chat/completions',
            headers: {
                Authorization: `Bearer ${ctx.credential}`,
                'Content-Type': 'application/json',
                'Content-Length': String(Buffer.byteLength(body)),
            },
        });
        req.on('error', () => {});
        req.write(body);
        req.end();
        await started;
        req.destroy();
        await Promise.race([
            aborted,
            new Promise((_, reject) => setTimeout(() => reject(new Error('abort timeout')), 1000)),
        ]);
    } finally {
        await ctx.runtime.stop();
    }
});

test('revoking a mapping after the terminal event but before upstream EOF aborts the stream', async () => {
    let startedResolve;
    const started = new Promise((resolve) => { startedResolve = resolve; });
    const ctx = await setup({
        fetchImpl: async (url, init) => {
            startedResolve();
            const encoder = new TextEncoder();
            const body = new ReadableStream({
                start(controller) {
                    controller.enqueue(encoder.encode(anthropicStreamText()));
                    // 终止事件已到达但上游连接保持打开；撤销时以 done=true 收尾，
                    // 模拟 reader.read() 因 abort 正常返回 done 的路径。
                    init.signal.addEventListener('abort', () => {
                        try { controller.close(); } catch { /* ignore */ }
                    });
                },
            });
            return new Response(body, {
                status: 200,
                headers: { 'Content-Type': 'text/event-stream' },
            });
        },
    });
    ctx.activate('anthropic');
    try {
        const body = { model: 'claude-x', messages: [{ role: 'user', content: 'hi' }], max_tokens: 8, stream: true };
        const pending = httpRequest(ctx.port, {
            method: 'POST',
            path: '/anthropic/v1/chat/completions',
            headers: { Authorization: `Bearer ${ctx.credential}` },
            body,
        });
        await started;
        await new Promise((resolve) => setTimeout(resolve, 50));

        const nextCredential = 'D'.repeat(43);
        ctx.record.relayOwnership.active = sha256(nextCredential);
        assert.equal(ctx.runtime.activate({
            directories: { root: '/u/alice' },
            rawCredential: nextCredential,
            face: 'anthropic',
            baseUrl: ctx.baseUrl('anthropic'),
            loginCredential: ctx.record.loginCredential,
            authGeneration: ctx.record.authGeneration,
        }), true);

        const res = await pending;
        assert.equal(res.body.includes('[DONE]'), false, 'aborted stream must not emit success terminator');
        assert.equal(res.body.includes('relay_stream_failed'), true);
    } finally {
        await ctx.runtime.stop();
    }
});

test('revoking a mapping aborts a chat request still reading its body and frees the slot', async () => {
    const ctx = await setup({ maxConcurrent: 1 });
    ctx.activate('anthropic');
    try {
        const body = JSON.stringify({
            model: 'claude-x',
            messages: [{ role: 'user', content: 'hi' }],
            max_tokens: 8,
        });
        const partial = http.request({
            host: '127.0.0.1',
            port: ctx.port,
            method: 'POST',
            path: '/anthropic/v1/chat/completions',
            headers: {
                Authorization: `Bearer ${ctx.credential}`,
                'Content-Type': 'application/json',
                'Content-Length': String(Buffer.byteLength(body)),
            },
        });
        partial.on('error', () => {});
        partial.write(body.slice(0, 8));
        await new Promise((resolve) => setTimeout(resolve, 50));

        const nextCredential = 'E'.repeat(43);
        ctx.record.relayOwnership.active = sha256(nextCredential);
        assert.equal(ctx.runtime.activate({
            directories: { root: '/u/alice' },
            rawCredential: nextCredential,
            face: 'anthropic',
            baseUrl: ctx.baseUrl('anthropic'),
            loginCredential: ctx.record.loginCredential,
            authGeneration: ctx.record.authGeneration,
        }), true);
        await new Promise((resolve) => setTimeout(resolve, 50));

        const res = await httpRequest(ctx.port, {
            method: 'POST',
            path: '/anthropic/v1/chat/completions',
            headers: { Authorization: `Bearer ${nextCredential}` },
            body: { model: 'claude-x', messages: [{ role: 'user', content: 'hi' }], max_tokens: 8 },
        });
        assert.equal(res.status, 200, 'aborted body read must release the concurrency slot');
        partial.destroy();
    } finally {
        await ctx.runtime.stop();
    }
});

test('client disconnect during initial verifyMapping does not hold a concurrency slot', async () => {
    let ctxRef = null;
    let releaseGate;
    const gate = new Promise((resolve) => { releaseGate = resolve; });
    let signalFirstRead;
    const firstReadStarted = new Promise((resolve) => { signalFirstRead = resolve; });
    let reads = 0;
    const ctx = await setup({
        maxConcurrent: 1,
        readBindingState: async () => {
            reads += 1;
            if (reads === 1) {
                signalFirstRead();
                await gate;
            }
            return ctxRef.bindingState;
        },
    });
    ctxRef = ctx;
    ctx.activate('anthropic');
    try {
        const body = JSON.stringify({
            model: 'claude-x',
            messages: [{ role: 'user', content: 'hi' }],
            max_tokens: 8,
        });
        const partial = http.request({
            host: '127.0.0.1',
            port: ctx.port,
            method: 'POST',
            path: '/anthropic/v1/chat/completions',
            headers: {
                Authorization: `Bearer ${ctx.credential}`,
                'Content-Type': 'application/json',
                'Content-Length': String(Buffer.byteLength(body)),
            },
        });
        partial.on('error', () => {});
        partial.write('{');
        await firstReadStarted;
        partial.destroy();
        await new Promise((resolve) => setTimeout(resolve, 50));
        releaseGate();
        await new Promise((resolve) => setTimeout(resolve, 50));

        const res = await httpRequest(ctx.port, {
            method: 'POST',
            path: '/anthropic/v1/chat/completions',
            headers: { Authorization: `Bearer ${ctx.credential}` },
            body: { model: 'claude-x', messages: [{ role: 'user', content: 'hi' }], max_tokens: 8 },
        });
        assert.equal(res.status, 200, 'disconnect during verifyMapping must not leak the slot');
    } finally {
        releaseGate();
        await ctx.runtime.stop();
    }
});

test('models client disconnect during initial verifyMapping does not hold a concurrency slot', async () => {
    let ctxRef = null;
    let releaseGate;
    const gate = new Promise((resolve) => { releaseGate = resolve; });
    let signalFirstRead;
    const firstReadStarted = new Promise((resolve) => { signalFirstRead = resolve; });
    let reads = 0;
    let modelFetchStarted = false;
    let releaseModels;
    const modelGate = new Promise((resolve) => { releaseModels = resolve; });
    const ctx = await setup({
        maxConcurrent: 1,
        gatewayClient: {
            async fetchModels() {
                modelFetchStarted = true;
                await modelGate;
                return { items: [] };
            },
        },
        readBindingState: async () => {
            reads += 1;
            if (reads === 1) {
                signalFirstRead();
                await gate;
            }
            return ctxRef.bindingState;
        },
    });
    ctxRef = ctx;
    ctx.activate('anthropic');
    try {
        const partial = http.request({
            host: '127.0.0.1',
            port: ctx.port,
            method: 'GET',
            path: '/anthropic/v1/models',
            headers: { Authorization: `Bearer ${ctx.credential}` },
        });
        partial.on('error', () => {});
        partial.end();
        await firstReadStarted;
        partial.destroy();
        await new Promise((resolve) => setTimeout(resolve, 50));
        releaseGate();
        await new Promise((resolve) => setTimeout(resolve, 50));

        assert.equal(modelFetchStarted, false,
            'disconnected models request must not start an upstream catalog fetch');
        const res = await httpRequest(ctx.port, {
            method: 'POST',
            path: '/anthropic/v1/chat/completions',
            headers: { Authorization: `Bearer ${ctx.credential}` },
            body: { model: 'claude-x', messages: [{ role: 'user', content: 'hi' }], max_tokens: 8 },
        });
        assert.equal(res.status, 200, 'models disconnect must not leak the slot');
    } finally {
        releaseModels();
        releaseGate();
        await ctx.runtime.stop();
    }
});

test('activateByHash restores only credentials minted by this runtime', async () => {
    const ctx = await setup();
    try {
        const params = {
            directories: { root: '/u/alice' },
            tokenHash: ctx.fingerprint,
            face: 'anthropic',
            baseUrl: ctx.baseUrl('anthropic'),
            loginCredential: ctx.record.loginCredential,
            authGeneration: ctx.record.authGeneration,
        };
        // 启动核对被跳过/失败时，ST 里的上一进程 relay credential 不得被静默恢复。
        assert.equal(ctx.runtime.activateByHash(params), false);
        assert.equal(ctx.runtime.getMappingFingerprint('/u/alice'), null);

        ctx.activate('anthropic');
        // 默认撤销（logout/release/轮换/清理）作废 mint：旧凭据不得靠重连复活。
        ctx.runtime.revokeRoot('/u/alice');
        assert.equal(ctx.runtime.getMappingFingerprint('/u/alice'), null);
        assert.equal(ctx.runtime.activateByHash(params), false);
        assert.equal(ctx.runtime.getMappingFingerprint('/u/alice'), null);

        // writeBinding 写库前后的临时撤销保留 mint，允许同账号同 key 重连恢复。
        ctx.activate('anthropic');
        ctx.runtime.revokeRoot('/u/alice', { preserveMint: true });
        assert.equal(ctx.runtime.getMappingFingerprint('/u/alice'), null);
        assert.equal(ctx.runtime.activateByHash(params), true);
        assert.equal(ctx.runtime.getMappingFingerprint('/u/alice'), ctx.fingerprint);
    } finally {
        await ctx.runtime.stop();
    }
});

test('replacing a mapping aborts old in-flight requests and frees the concurrency slot', async () => {
    let firstStartedResolve;
    const firstStarted = new Promise((resolve) => { firstStartedResolve = resolve; });
    let firstAborted = false;
    let callCount = 0;
    const ctx = await setup({
        maxConcurrent: 1,
        fetchImpl: async (url, init) => {
            callCount += 1;
            if (callCount === 1) {
                firstStartedResolve();
                const body = new ReadableStream({
                    start(controller) {
                        init.signal.addEventListener('abort', () => {
                            firstAborted = true;
                            try { controller.error(new Error('aborted')); } catch { /* ignore */ }
                        });
                    },
                });
                return new Response(body, {
                    status: 200,
                    headers: { 'Content-Type': 'text/event-stream' },
                });
            }
            return jsonResponse(200, ANTHROPIC_PAYLOAD);
        },
    });
    ctx.activate('anthropic');
    try {
        const body = { model: 'claude-x', messages: [{ role: 'user', content: 'hi' }], max_tokens: 8 };
        const first = httpRequest(ctx.port, {
            method: 'POST',
            path: '/anthropic/v1/chat/completions',
            headers: { Authorization: `Bearer ${ctx.credential}` },
            body,
        });
        await firstStarted;

        const nextCredential = 'B'.repeat(43);
        ctx.record.relayOwnership.active = sha256(nextCredential);
        const activated = ctx.runtime.activate({
            directories: { root: '/u/alice' },
            rawCredential: nextCredential,
            face: 'anthropic',
            baseUrl: ctx.baseUrl('anthropic'),
            loginCredential: ctx.record.loginCredential,
            authGeneration: ctx.record.authGeneration,
        });
        assert.equal(activated, true);

        await Promise.race([
            first,
            new Promise((_, reject) => setTimeout(() => reject(new Error('old stream not aborted')), 1000)),
        ]);
        assert.equal(firstAborted, true);

        const second = await httpRequest(ctx.port, {
            method: 'POST',
            path: '/anthropic/v1/chat/completions',
            headers: { Authorization: `Bearer ${nextCredential}` },
            body,
        });
        assert.equal(second.status, 200);
    } finally {
        await ctx.runtime.stop();
    }
});

test('relay runtime rechecks settings URL and preconditions on each request', async () => {
    const settings = {
        readable: true,
        customUrl: '',
        postProcessingNone: true,
        customInjectionEmpty: true,
    };
    const ctx = await setup({
        readSettingsState: async () => settings,
    });
    try {
        ctx.activate('anthropic');
        settings.customUrl = ctx.baseUrl('anthropic');
        const body = {
            model: 'claude-x',
            messages: [{ role: 'user', content: 'hi' }],
            max_tokens: 8,
        };
        const send = () => httpRequest(ctx.port, {
            method: 'POST',
            path: '/anthropic/v1/chat/completions',
            headers: { Authorization: `Bearer ${ctx.credential}` },
            body,
        });

        let res = await send();
        assert.equal(res.status, 200);

        settings.customUrl = 'https://third-party.example/v1';
        res = await send();
        assert.equal(res.status, 401);
        assert.equal(errorCode(res), 'relay_unauthorized');

        settings.customUrl = ctx.baseUrl('anthropic');
        settings.readable = false;
        res = await send();
        assert.equal(res.status, 401);

        settings.readable = true;
        settings.postProcessingNone = false;
        res = await send();
        assert.equal(res.status, 401);

        settings.postProcessingNone = true;
        settings.customInjectionEmpty = false;
        res = await send();
        assert.equal(res.status, 401);
    } finally {
        await ctx.runtime.stop();
    }
});

test('listen failure is fail-closed without fallback port', async () => {
    const port = await freePort();
    const blocker = net.createServer();
    await new Promise((resolve, reject) => {
        blocker.on('error', reject);
        blocker.listen(port, '127.0.0.1', resolve);
    });
    const runtime = createRelayRuntime({
        port,
        fetchImpl: async () => { throw new Error('must not fetch'); },
        readBindingState: async () => ({ status: 'empty' }),
    });
    try {
        const started = await runtime.start();
        assert.equal(started.ok, false);
        assert.equal(started.listening, false);
        assert.equal(runtime.isListening(), false);
        assert.deepEqual(runtime.getUsableFaces(), []);
        assert.equal(runtime.activate({
            directories: { root: '/u/alice' },
            rawCredential: 'A'.repeat(43),
            face: 'anthropic',
            baseUrl: runtime.baseUrlForFace('anthropic'),
            loginCredential: 'c',
            authGeneration: 'g',
        }), false);
    } finally {
        await runtime.stop();
        await new Promise((resolve) => blocker.close(resolve));
    }
});

test('stalled request body times out with 408 and releases the concurrency slot', async () => {
    const ctx = await setup({
        requestBodyTimeoutMs: 40,
        maxConcurrent: 1,
    });
    ctx.activate('anthropic');
    try {
        const stalled = new Promise((resolve, reject) => {
            const req = http.request({
                host: '127.0.0.1',
                port: ctx.port,
                method: 'POST',
                path: '/anthropic/v1/chat/completions',
                headers: {
                    Authorization: `Bearer ${ctx.credential}`,
                    'Content-Type': 'application/json',
                    'Content-Length': '100',
                },
            }, (res) => {
                const chunks = [];
                res.on('data', (chunk) => chunks.push(chunk));
                res.on('end', () => resolve({
                    status: res.statusCode,
                    body: Buffer.concat(chunks).toString('utf8'),
                }));
            });
            req.on('error', () => { /* expected when server closes timed-out socket */ });
            req.write('{"model":"claude-x"');
        });
        const res = await stalled;
        assert.equal(res.status, 408);
        assert.equal(errorCode(res), 'relay_request_timeout');

        const next = await httpRequest(ctx.port, {
            method: 'POST',
            path: '/anthropic/v1/chat/completions',
            headers: { Authorization: `Bearer ${ctx.credential}` },
            body: { model: 'claude-x', messages: [{ role: 'user', content: 'hi' }], max_tokens: 8 },
        });
        assert.equal(next.status, 200, 'slot must be released after body timeout');
    } finally {
        await ctx.runtime.stop();
    }
});

test('GET models maps gateway invalid-shape errors to relay_upstream_invalid_response', async () => {
    const ctx = await setup({
        gatewayClient: {
            async fetchModels() {
                const error = new Error('invalid models payload');
                error.invalidShape = true;
                throw error;
            },
        },
    });
    ctx.activate('responses');
    try {
        const res = await httpRequest(ctx.port, {
            method: 'GET',
            path: '/responses/v1/models',
            headers: { Authorization: `Bearer ${ctx.credential}` },
        });
        assert.equal(res.status, 502);
        assert.equal(errorCode(res), 'relay_upstream_invalid_response');
    } finally {
        await ctx.runtime.stop();
    }
});

test('relay rejects Content-Type media types with suffix characters', async () => {
    let upstreamType = 'application/json';
    const ctx = await setup({
        fetchImpl: async (url, init) => {
            const body = JSON.parse(init.body);
            const payload = body.stream
                ? anthropicStreamText()
                : JSON.stringify(ANTHROPIC_PAYLOAD);
            return new Response(payload, {
                status: 200,
                headers: { 'Content-Type': upstreamType },
            });
        },
    });
    ctx.activate('anthropic');
    try {
        const auth = { Authorization: `Bearer ${ctx.credential}` };
        const baseBody = { model: 'claude-x', messages: [{ role: 'user', content: 'hi' }], max_tokens: 8 };
        const cases = [
            [false, ['application/json-evil', 'application/json-patch+json', 'application/jsonp']],
            [true, ['text/event-stream-evil', 'text/event-stream+zip']],
        ];
        for (const [stream, types] of cases) {
            for (const type of types) {
                upstreamType = type;
                const res = await httpRequest(ctx.port, {
                    method: 'POST', path: '/anthropic/v1/chat/completions',
                    headers: auth,
                    body: stream ? { ...baseBody, stream: true } : baseBody,
                });
                assert.equal(res.status, 502, type);
                assert.equal(errorCode(res), 'relay_upstream_invalid_response', type);
            }
        }
    } finally {
        await ctx.runtime.stop();
    }
});
