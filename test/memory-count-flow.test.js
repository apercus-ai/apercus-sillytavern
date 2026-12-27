'use strict';

// 穿到底的联调（隔离 stub，不代表真实网关或真实酒馆验收）：状态分析运行器 →
// 界面钩子 → 插件服务端两条路由 → 本地 mock 网关（按 Gateway 已落地的预检计数
// 契约 data-8 回应）→ 写回 chat_metadata。各段自己的行为测试在 state-analysis /
// request-hooks / server-memory 里；这里只证明接缝对得上：数的就是发的，
// 网关数不了就不发，数得出来（精确或估算）就写回。

const { after, before, test } = require('node:test');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const path = require('node:path');

const MODULE_URL = pathToFileURL(path.join(__dirname, '..', 'tools', 'mock-gateway', 'server.mjs')).href;
const ui = (name) => pathToFileURL(path.join(__dirname, '..', 'ui', 'memory', name)).href;
// 断言字面域名：插件只认编译期固定的数据面目标，测试把它改写到本地 mock 网关。
const GATEWAY_HOST = 'https://api.apercus.ai';
const ROUTE = '/api/plugins/apercus-gateway';

let Gateway;
let Core;
let A;
let F;
let H;
let S;

// 每个用例一套：mock 网关 + 指向它的插件核心 + 45 楼的聊天。默认每 20 楼分析一次，
// 所以一次运行连着跑两窗（0–19、20–39），剩 5 楼不够一次。
let fixture = null;

before(async () => {
    Gateway = await import(MODULE_URL);
    Core = require('../server/core.js');
    A = await import(ui('state-analysis.mjs'));
    F = await import(ui('state-floors.mjs'));
    H = await import(ui('request-hooks.mjs'));
    S = await import(ui('state-store.mjs'));
});

after(() => {
    if (fixture) fixture.gateway.close();
    fixture = null;
});

async function postJson(url, init = {}) {
    const response = await fetch(url, init);
    const text = await response.text();
    let payload = null;
    try {
        payload = text ? JSON.parse(text) : null;
    } catch {
        payload = text;
    }
    return { status: response.status, payload };
}

// mock 网关的「发起 → 网页批准 → 领取」：拿回一把数据面 key。
async function approve(base) {
    const started = await postJson(`${base}/api/connect/requests`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
    });
    assert.equal(started.status, 200);
    const approved = await fetch(started.payload.authorize_url.replace(
        `${base}/portal/authorize`,
        `${base}/portal/authorize/approve`,
    ), {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ request_ref: started.payload.request_ref }),
    });
    assert.equal(approved.status, 200);
    const claimed = await postJson(`${base}/api/connect/requests/poll`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ polling_secret: started.payload.polling_secret }),
    });
    assert.equal(claimed.payload.status, 'approved');
    return claimed.payload.connect;
}

function makeRes() {
    return {
        statusCode: 200,
        headers: {},
        body: '',
        setHeader(name, value) {
            this.headers[name.toLowerCase()] = value;
        },
        end(value) {
            this.body = value || '';
        },
    };
}

// 没有摘要配置就没有请求预算；给了预算就是 70000（文档默认值）。
function metadataOf(withBudget) {
    return withBudget
        ? {
            apercus_memory: {
                config: {
                    schema: 1,
                    rev: 1,
                    enabled: false,
                    prompt: '摘要提示词',
                    contextTokenBudget: 63000,
                    requestTokenBudget: 70000,
                    compressionTriggerRatio: 0.95,
                    compressionTargetTokens: 40000,
                    maxInjectMessages: 16,
                    maxInjectTokens: 24000,
                },
            },
        }
        : {};
}

async function start(model, options = {}) {
    if (fixture) fixture.gateway.close();
    const gateway = Gateway.createMockGateway({ port: 0 });
    const { port } = await gateway.start();
    const base = `http://127.0.0.1:${port}`;
    const connect = await approve(base);
    const core = Core.createCore({
        readBinding: async () => ({
            key: connect.key,
            loginCredential: connect.login_credential,
            username: connect.username,
        }),
        fetchImpl: (url, init) => fetch(String(url).replace(GATEWAY_HOST, base), init),
    });

    // 界面钩子 → 插件路由：浏览器同源 POST 的形状，用户目录固定。
    const sent = [];
    async function request(route, init) {
        const res = makeRes();
        const handler = route === '/memory/count' ? core.handlers.memoryCount : core.handlers.memoryChat;
        await handler({
            method: 'POST',
            url: `${ROUTE}${route}`,
            headers: { host: 'localhost:8000', origin: 'http://localhost:8000' },
            user: { directories: { root: '/u/alice' } },
            body: JSON.parse(init.body),
        }, res);
        sent.push({ route, body: init.body, status: res.statusCode });
        let json = null;
        try {
            json = JSON.parse(res.body);
        } catch {
            json = null;
        }
        return { ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, json, text: res.body };
    }

    const chat = Array.from({ length: 45 }, (_, index) => ({
        mes: `第${index}楼的内容`,
        is_user: index % 2 === 1,
        name: index % 2 === 1 ? '用户' : '角色',
    }));
    const floors = F.buildStateFloors({ chat, entries: [] }).floors;
    const metadata = metadataOf(options.withBudget !== false);
    const hooks = H.createMemoryRequestHooks({ request, currentModel: () => model });
    const context = () => S.readAnalysisContext(metadata, {
        requestTokenBudget: S.readRequestTokenBudget(metadata),
        analysisProfile: '',
    }).context;
    const runner = A.createStateAnalysisRunner({
        getFloors: async () => floors,
        getState: async () => context(),
        ...hooks,
        // 与面板同一套写回：带楼层视图供写回前核对来源。
        commitState: ({ base, next }) => S.commitAnalysis(metadata, {
            base,
            next,
            floors,
            editing: false,
            at: Date.now(),
        }),
        generateId: S.createStateId,
    });
    fixture = {
        gateway,
        base,
        metadata,
        sent,
        hooks,
        context,
        runner,
        counts: () => sent.filter((call) => call.route === '/memory/count').length,
        chats: () => sent.filter((call) => call.route === '/memory/chat').length,
    };
    return fixture;
}

test('count through the plugin route comes back as the plugin projection of the gateway answer', async () => {
    const world = await start('mock-chat-a');
    const request = { messages: [{ role: 'user', content: '甲'.repeat(600) }] };
    assert.deepEqual(await world.hooks.countRequestTokens(request), {
        status: 'ok',
        model: 'mock-chat-a',
        source: 'gateway',
        total: 300,
        accuracy: 'exact',
        scope: 'request',
        countedBy: 'hosted_tokenizer',
        tokenizer: { id: 'mock-tokenizer', family: 'mock', encoding: '', version: 'mock@1' },
    });
    assert.equal(world.sent.length, 1);
    assert.equal(world.sent[0].status, 200);
    assert.deepEqual(JSON.parse(world.sent[0].body), { model: 'mock-chat-a', messages: request.messages });
});

test('a run counts, sends the very same request, and writes the state back window by window', async () => {
    const world = await start('mock-chat-a');
    const result = await world.runner.run();

    assert.equal(result.ran, 2);
    assert.equal(result.stop, null);
    assert.equal(result.error, false);
    assert.equal(result.end, 39);
    assert.equal(world.counts(), 2);
    assert.equal(world.chats(), 2);

    // 每一窗都是「先数、后发」：计数的请求视图与发送的 model/messages 一致，
    // 发送时只多带固定 task。
    assert.deepEqual(world.sent.map((call) => call.route), [
        '/memory/count', '/memory/chat', '/memory/count', '/memory/chat',
    ]);
    const firstCount = JSON.parse(world.sent[0].body);
    const firstChat = JSON.parse(world.sent[1].body);
    assert.deepEqual(firstChat, { ...firstCount, task: 'state' });
    const secondCount = JSON.parse(world.sent[2].body);
    const secondChat = JSON.parse(world.sent[3].body);
    assert.deepEqual(secondChat, { ...secondCount, task: 'state' });
    assert.notEqual(world.sent[0].body, world.sent[2].body);
    assert.ok(world.sent.every((call) => call.status === 200));
    const secondWindow = secondChat;
    assert.equal(secondWindow.model, 'mock-chat-a');
    assert.ok(secondWindow.messages[1].content.includes('第 20 到第 39 楼'));

    const state = world.metadata.apercus_state;
    assert.equal(state.progress.messageid, 39);
    assert.deepEqual(state.history.map((item) => item.kind), ['analyze', 'analyze']);
    const roster = world.metadata.apercus_memory.characters;
    assert.equal(roster.length, 1);
    assert.deepEqual(
        { name: roster[0].name, aliases: roster[0].aliases },
        { name: '周伯', aliases: ['周老头'] },
    );
    // 第二窗的输出改了 whyFrom，所以状态块走到了 rev 2。
    assert.deepEqual(
        { rev: state.blocks[roster[0].id].rev, whyFrom: state.blocks[roster[0].id].whyFrom },
        { rev: 2, whyFrom: [20] },
    );

    // 剩下的 5 楼不够一次：再触发也不数、不发。
    const again = await world.runner.run();
    assert.equal(again.stop, 'nothing_pending');
    assert.equal(world.counts(), 2);
    assert.equal(world.chats(), 2);
});

test('a model the gateway cannot count stays unavailable for gateway, while explicit bytes is diagnostic', async () => {
    const world = await start('mock-uncountable');
    // 后台默认来源是 gateway，网关答不支持就不发，不回退字节粗估。
    const gateway = await world.hooks.countRequestTokens({ messages: [{ role: 'user', content: '甲' }] });
    assert.deepEqual(gateway, { status: 'unavailable', reason: 'count_unsupported' });
    assert.equal(world.counts(), 1);

    const bytes = await world.hooks.countRequestTokens(
        { messages: [{ role: 'user', content: '甲' }] },
        { source: 'bytes' },
    );
    assert.equal(bytes.status, 'ok');
    assert.equal(bytes.source, 'bytes');
    assert.equal(bytes.accuracy, 'rough');
    assert.equal(bytes.scope, 'request');
    assert.equal(bytes.countedBy, undefined);
    assert.equal(world.counts(), 1);

    const forced = await world.hooks.countRequestTokens(
        { messages: [{ role: 'user', content: '甲' }] },
        { source: 'gateway' },
    );
    assert.deepEqual(forced, { status: 'unavailable', reason: 'count_unsupported' });
    assert.equal(world.counts(), 2);
    world.sent.length = 0;

    const result = await world.runner.run();
    assert.equal(result.stop, 'unavailable');
    assert.equal(result.kind, 'count_unavailable');
    assert.equal(result.error, false);
    assert.equal(result.consecutiveFailures, 0);
    assert.equal(world.counts(), 1);
    assert.equal(world.chats(), 0);
    assert.equal(world.metadata.apercus_state, undefined);
    assert.deepEqual(world.metadata.apercus_memory.characters, undefined);
});

test('an official estimate without an upper bound is used as it is: counted, sent and written back', async () => {
    const world = await start('mock-approx');
    const count = await world.hooks.countRequestTokens({ messages: [{ role: 'user', content: '甲' }] });
    assert.deepEqual(count, {
        status: 'ok',
        model: 'mock-approx',
        source: 'gateway',
        total: 1,
        accuracy: 'approx',
        scope: 'request',
        countedBy: 'official_count',
        tokenizer: { id: 'gemini-mock', family: 'google', encoding: '', version: 'countTokens' },
        converted: true,
    });
    world.sent.length = 0;

    const result = await world.runner.run();
    assert.equal(result.ran, 2);
    assert.equal(result.stop, null);
    assert.equal(result.error, false);
    // The run says the count was an estimate; the number itself was not scaled.
    assert.equal(result.estimated, true);
    assert.deepEqual(world.sent.map((call) => call.route), [
        '/memory/count', '/memory/chat', '/memory/count', '/memory/chat',
    ]);
    assert.deepEqual(JSON.parse(world.sent[1].body), { ...JSON.parse(world.sent[0].body), task: 'state' });
    assert.deepEqual(JSON.parse(world.sent[3].body), { ...JSON.parse(world.sent[2].body), task: 'state' });
    assert.ok(world.sent.every((call) => call.status === 200));
    assert.equal(world.metadata.apercus_state.progress.messageid, 39);
    assert.equal(world.metadata.apercus_memory.characters.length, 1);
});

test('summary and profile tasks through the plugin route carry task and summary response_format', async () => {
    const world = await start('mock-chat-a');
    const responseFormat = {
        type: 'json_schema',
        json_schema: { name: 'summary_events', schema: { type: 'array', items: { type: 'object' } } },
    };
    const messages = [
        { role: 'system', content: '摘要提示词' },
        { role: 'user', content: '{"messages":[]}' },
    ];
    const summary = await world.hooks.requestChat({ messages }, { task: 'summary', responseFormat });
    assert.equal(summary.ok, true);
    const profile = await world.hooks.requestChat({ messages }, { task: 'profile' });
    assert.equal(profile.ok, true);
    assert.deepEqual(world.sent.map((call) => call.route), ['/memory/chat', '/memory/chat']);
    assert.deepEqual(JSON.parse(world.sent[0].body), {
        model: 'mock-chat-a',
        messages,
        task: 'summary',
        response_format: responseFormat,
    });
    assert.deepEqual(JSON.parse(world.sent[1].body), {
        model: 'mock-chat-a',
        messages,
        task: 'profile',
    });
    assert.ok(world.sent.every((call) => call.status === 200));
});

test('a request view carrying model works through the plugin route', async () => {
    const world = await start('mock-chat-a');
    const request = { model: 'mock-chat-a', messages: [{ role: 'user', content: '甲'.repeat(600) }] };
    const count = await world.hooks.countRequestTokens(request);
    assert.equal(count.status, 'ok');
    assert.equal(count.model, 'mock-chat-a');
    assert.equal(count.total, 300);
    assert.deepEqual(JSON.parse(world.sent[0].body), { model: 'mock-chat-a', messages: request.messages });
});

test('without a request budget the counter is not even asked', async () => {
    const world = await start('mock-chat-a', { withBudget: false });
    assert.equal(S.readRequestTokenBudget(world.metadata), undefined);
    const result = await world.runner.run();
    assert.equal(result.stop, 'unavailable');
    assert.equal(result.kind, 'count_unavailable');
    assert.equal(world.sent.length, 0);
});
