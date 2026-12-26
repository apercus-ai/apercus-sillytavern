'use strict';

// 账户摘要面（v1.79）的服务端不变量：代际配对、降级白名单、logout 窗口、
// 惰性回填并发、401 不自锁。这些是「跨账号数据展示」的唯一防线，不能用
// 「状态码对了」代替——每条断言都指向一个具体的数据泄漏或挂起路径。

const test = require('node:test');
const assert = require('node:assert/strict');
const { ReadableStream } = require('node:stream/web');

const { createCore } = require('../server/core.js');
const { createSecretBindingAdapter } = require('../server/secrets-binding.js');
const { RELAY_BASE_BY_FACE } = require('../server/relay-config.js');

const GEN_A = 'a'.repeat(32);
const GEN_B = 'b'.repeat(32);

function streamOf(text) {
    const bytes = Buffer.from(text, 'utf8');
    return new ReadableStream({
        start(controller) {
            if (bytes.length > 0) controller.enqueue(new Uint8Array(bytes));
            controller.close();
        },
    });
}

function jsonResponse(payload, status) {
    return { status: status || 200, body: streamOf(JSON.stringify(payload)) };
}

function statusResponse(status) {
    return { status, body: streamOf('') };
}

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

function makeReq(directories, extra) {
    const opts = extra || {};
    return {
        method: 'GET',
        ...opts,
        headers: { host: 'localhost', ...(opts.headers || {}) },
        user: { directories },
    };
}

function summaryReq() {
    return makeReq({ root: '/u/alice' }, { url: '/api/plugins/apercus-gateway/account-summary' });
}

function connectStatusReq() {
    // /connect/status 要求严格同源（sec-fetch-site 存在时必须是 same-origin）。
    return makeReq({ root: '/u/alice' }, {
        url: '/api/plugins/apercus-gateway/connect/status',
        headers: { host: 'localhost', 'sec-fetch-site': 'same-origin' },
    });
}

function postReq(url) {
    return makeReq({ root: '/u/alice' }, {
        method: 'POST',
        url,
        headers: { host: 'localhost', 'sec-fetch-site': 'same-origin' },
    });
}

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

// 可变绑定替身：测试可在请求进行中「重绑」，模拟另一个标签完成同名重绑。
function mutableBinding(initial) {
    const state = { ...initial };
    const readBinding = async () => (state.loginCredential ? { ...state } : null);
    readBinding.state = state;
    return readBinding;
}

function tick() {
    return new Promise((resolve) => { setImmediate(resolve); });
}

test('summary carries the generation that produced it', async () => {
    const binding = mutableBinding({
        loginCredential: 'cred_a', key: 'k', username: 'alice', authGeneration: GEN_A,
    });
    const core = createCore({
        readBinding: binding,
        fetchImpl: async () => jsonResponse(validSummary()),
    });
    const result = await call(core.handlers.accountSummary, summaryReq());
    assert.equal(result.statusCode, 200);
    assert.equal(result.json().generation, GEN_A);
    assert.equal(result.json().summary.total_remaining, 9000000);
    assert.equal(result.headers['cache-control'], 'no-store');
});

test('summary is dropped when the binding changed while the request was in flight', async () => {
    const binding = mutableBinding({
        loginCredential: 'cred_a', key: 'k', username: 'alice', authGeneration: GEN_A,
    });
    const core = createCore({
        readBinding: binding,
        // 网关 I/O 期间另一个标签完成重绑（换号，代际随之换掉）。
        fetchImpl: async () => {
            binding.state.loginCredential = 'cred_b';
            binding.state.authGeneration = GEN_B;
            return jsonResponse(validSummary());
        },
    });
    const result = await call(core.handlers.accountSummary, summaryReq());
    assert.equal(result.statusCode, 409);
    assert.equal(result.json().error.code, 'binding_changed');
    assert.equal(result.json().generation, undefined);
    assert.equal(result.json().summary, undefined);
});

test('only the two whitelisted (status, code) pairs pass through; everything else folds', async () => {
    const cases = [
        [403, 'quota_relation_invalid', 403, 'quota_relation_invalid'],
        [503, 'quota_unavailable', 503, 'quota_unavailable'],
        // 交叉配对必须折叠：白名单是两对 (status, code)，不是两个集合的笛卡尔积。
        // 若实现按集合判，这两行会原样透出契约里不存在的组合。
        [403, 'quota_unavailable', 502, 'upstream_unavailable'],
        [503, 'quota_relation_invalid', 502, 'upstream_unavailable'],
        // 码对不上（含拿不到码）→ 折叠成笼统的上游不可用，不透上游状态码。
        [403, 'something_else', 502, 'upstream_unavailable'],
        [503, '', 502, 'upstream_unavailable'],
        [500, 'internal_error', 502, 'upstream_unavailable'],
    ];
    for (const [upstreamStatus, upstreamCode, wantStatus, wantCode] of cases) {
        const binding = mutableBinding({
            loginCredential: 'cred_a', key: 'k', username: 'alice', authGeneration: GEN_A,
        });
        const payload = upstreamCode ? { error: { code: upstreamCode, message: 'upstream detail' } } : {};
        const core = createCore({
            readBinding: binding,
            fetchImpl: async () => jsonResponse(payload, upstreamStatus),
        });
        const result = await call(core.handlers.accountSummary, summaryReq());
        const label = upstreamStatus + '/' + upstreamCode;
        assert.equal(result.statusCode, wantStatus, label);
        assert.equal(result.json().error.code, wantCode, label);
        assert.ok(!result.body.includes('upstream detail'), label + ' 不得外泄上游文案');
        assert.equal(result.headers['cache-control'], 'no-store', label);
    }
});

test('a pending logout blocks new summaries and never calls the gateway summary face', async () => {
    const binding = mutableBinding({
        loginCredential: 'cred_a', key: 'k', username: 'alice', authGeneration: GEN_A,
    });
    let releaseLogout;
    const logoutGate = new Promise((resolve) => { releaseLogout = resolve; });
    const summaryCalls = [];
    const core = createCore({
        readBinding: binding,
        clearBinding: async () => ({ envelope: true, custom: true }),
        fetchImpl: async (url) => {
            if (url.endsWith('/logout')) {
                await logoutGate;
                return statusResponse(200);
            }
            summaryCalls.push(url);
            return jsonResponse(validSummary());
        },
    });
    const logoutPromise = call(core.handlers.logout, postReq('/api/plugins/apercus-gateway/logout'));
    await tick();

    const during = await call(core.handlers.accountSummary, summaryReq());
    assert.equal(during.statusCode, 409);
    // 不能用 not_connected + 「登录已失效」文案：UI 会把它当登录失效去清理并
    // 重新拉取，恰好在退出过程中再发起一批查询。
    assert.equal(during.json().error.code, 'logout_in_flight');
    assert.equal(summaryCalls.length, 0, 'logout 期间不得调用网关摘要面');

    releaseLogout();
    await logoutPromise;

    binding.state.authGeneration = GEN_B;
    const after = await call(core.handlers.accountSummary, summaryReq());
    assert.equal(after.statusCode, 200);
    assert.equal(after.json().generation, GEN_B);
});

test('a logout starting mid-flight blocks the summary at the locked recheck', async () => {
    // 前置检查在取数**之前**跑过（那时没有 logout），所以这条只能由锁内复核
    // 拦住。去掉锁内那段检查，本用例必然变红——这是它存在的唯一理由。
    const binding = mutableBinding({
        loginCredential: 'cred_a', key: 'k', username: 'alice', authGeneration: GEN_A,
    });
    let releaseSummary;
    const summaryGate = new Promise((resolve) => { releaseSummary = resolve; });
    let releaseLogout;
    const logoutGate = new Promise((resolve) => { releaseLogout = resolve; });
    const core = createCore({
        readBinding: binding,
        clearBinding: async () => ({ envelope: true, custom: true }),
        fetchImpl: async (url) => {
            if (url.endsWith('/logout')) {
                await logoutGate;
                return statusResponse(200);
            }
            // 摘要请求挂起，等测试在它回来之前启动 logout。
            await summaryGate;
            return jsonResponse(validSummary());
        },
    });
    const summaryPromise = call(core.handlers.accountSummary, summaryReq());
    await tick();
    const logoutPromise = call(core.handlers.logout, postReq('/api/plugins/apercus-gateway/logout'));
    await tick();
    // 现在摘要取数返回，锁内复核应当看到 logout 进行中。
    releaseSummary();
    const result = await summaryPromise;
    assert.equal(result.statusCode, 409, '取数期间开始的 logout 必须挡住响应');
    assert.equal(result.json().error.code, 'logout_in_flight');
    assert.equal(result.json().summary, undefined);
    releaseLogout();
    await logoutPromise;
});

test('a logout starting during the locked binding re-read reports logout_in_flight', async () => {
    // 锁内复核早于这次 logout 进入（锁入口的 isLogoutInFlight 当时为假），
    // 只有发送前那一道复核能拦住它。这里必须报 logout_in_flight 而不是
    // binding_changed：logout 已 bump 世代但清盘还排在本锁后面，期间 /status
    // 仍可能返回同一代际的 authorized；报 binding_changed 会让 UI 把冲突交给
    // /status 解除，旧绑定的钱包数字随后又能回退展示。
    const binding = mutableBinding({
        loginCredential: 'cred_a', key: 'k', username: 'alice', authGeneration: GEN_A,
    });
    let readCalls = 0;
    let lockedReadStarted;
    const lockedReadStartedPromise = new Promise((resolve) => { lockedReadStarted = resolve; });
    let releaseLockedRead;
    const lockedReadGate = new Promise((resolve) => { releaseLockedRead = resolve; });
    const readBinding = async () => {
        readCalls += 1;
        if (readCalls === 2) {
            // 第二次读发生在摘要 handler 的 root lock 内：挂住它，让测试在这个
            // 窗口里启动 logout。
            lockedReadStarted();
            await lockedReadGate;
        }
        return binding.state.loginCredential ? { ...binding.state } : null;
    };
    let releaseLogout;
    const logoutGate = new Promise((resolve) => { releaseLogout = resolve; });
    const core = createCore({
        readBinding,
        clearBinding: async () => ({ envelope: true, custom: true }),
        fetchImpl: async (url) => {
            if (url.endsWith('/logout')) {
                await logoutGate;
                return statusResponse(200);
            }
            return jsonResponse(validSummary());
        },
    });
    const summaryPromise = call(core.handlers.accountSummary, summaryReq());
    await lockedReadStartedPromise;
    const logoutPromise = call(core.handlers.logout, postReq('/api/plugins/apercus-gateway/logout'));
    await tick();
    releaseLockedRead();
    const result = await summaryPromise;
    assert.equal(result.statusCode, 409, '发送前复核必须挡住读盘期间开始的 logout');
    assert.equal(result.json().error.code, 'logout_in_flight');
    assert.equal(result.json().summary, undefined);
    releaseLogout();
    await logoutPromise;
});

test('two overlapping logouts keep the window closed until the last one finishes', async () => {
    const binding = mutableBinding({
        loginCredential: 'cred_a', key: 'k', username: 'alice', authGeneration: GEN_A,
    });
    let releaseFirst;
    const firstGate = new Promise((resolve) => { releaseFirst = resolve; });
    let logoutCalls = 0;
    const summaryCalls = [];
    const core = createCore({
        readBinding: binding,
        clearBinding: async () => ({ envelope: true, custom: true }),
        fetchImpl: async (url) => {
            if (url.endsWith('/logout')) {
                logoutCalls += 1;
                if (logoutCalls === 1) await firstGate;
                return statusResponse(200);
            }
            summaryCalls.push(url);
            return jsonResponse(validSummary());
        },
    });
    const path = '/api/plugins/apercus-gateway/logout';
    const first = call(core.handlers.logout, postReq(path));
    await tick();
    const second = call(core.handlers.logout, postReq(path));
    await second;
    await tick();

    // 第二次已完成，第一次仍在等远端：窗口必须仍然关着。
    const during = await call(core.handlers.accountSummary, summaryReq());
    assert.equal(during.statusCode, 409);
    assert.equal(summaryCalls.length, 0, '仍有 logout 在途时不得调用网关摘要面');

    releaseFirst();
    await first;
    binding.state.authGeneration = GEN_B;
    const after = await call(core.handlers.accountSummary, summaryReq());
    assert.equal(after.statusCode, 200);
    assert.equal(after.json().generation, GEN_B);
});

test('a legacy binding is backfilled once even under concurrent first requests', async () => {
    const state = {
        loginCredential: 'cred_a', key: 'k', username: 'alice', authGeneration: '',
    };
    let writes = 0;
    let active = 0;
    let maxActive = 0;
    let releaseBackfill = null;
    const backfillGate = new Promise((resolve) => { releaseBackfill = resolve; });
    let fetchEntered = 0;
    let releaseFetch = null;
    const fetchGate = new Promise((resolve) => { releaseFetch = resolve; });
    const core = createCore({
        readBinding: async () => ({ ...state }),
        // 适配器语义：锁内重读仍缺才铸；写入后状态可见。用 gate 把第一次回填
        // 挂住：第二个请求若没被 core 的 root lock 挡住，就会并发进入这里。
        backfillAuthGeneration: async () => {
            active += 1;
            maxActive = Math.max(maxActive, active);
            try {
                if (state.authGeneration !== '') return state.authGeneration;
                await backfillGate;
                writes += 1;
                state.authGeneration = GEN_A;
                return GEN_A;
            } finally {
                active -= 1;
            }
        },
        fetchImpl: async () => {
            fetchEntered += 1;
            await fetchGate;
            return jsonResponse(validSummary());
        },
    });
    const first = call(core.handlers.accountSummary, summaryReq());
    const second = call(core.handlers.accountSummary, summaryReq());
    // 两个请求都到网关取数点后再放行：不依赖「fetch 是同步微任务」这一巧合，
    // 真实 I/O 延迟下两条请求也确定会在锁/回填点相撞。
    for (let index = 0; index < 20 && fetchEntered < 2; index += 1) {
        await new Promise((resolve) => setImmediate(resolve));
    }
    releaseFetch();
    assert.equal(fetchEntered, 2, '两个请求必须都到达取数点');
    for (let index = 0; index < 20 && active === 0; index += 1) {
        await new Promise((resolve) => setImmediate(resolve));
    }
    releaseBackfill();
    const [one, two] = await Promise.all([first, second]);
    assert.equal(one.statusCode, 200);
    assert.equal(two.statusCode, 200);
    assert.equal(one.json().generation, GEN_A);
    assert.equal(two.json().generation, GEN_A);
    assert.equal(maxActive, 1, '回填不得并发进入两次');
    assert.equal(writes, 1, '并发首次只应铸一个代际');
});

test('a binding without a generation is never served', async () => {
    const binding = mutableBinding({
        loginCredential: 'cred_a', key: 'k', username: 'alice', authGeneration: '',
    });
    const core = createCore({
        readBinding: binding,
        // 没有回填能力（旧适配器/测试替身）：只能拒绝，不能凭空造一个。
        fetchImpl: async () => jsonResponse(validSummary()),
    });
    const result = await call(core.handlers.accountSummary, summaryReq());
    assert.equal(result.statusCode, 409);
    assert.equal(result.json().error.code, 'binding_changed');
    assert.equal(result.json().summary, undefined);
});

test('the 401 arm clears login without deadlocking on the root lock', async () => {
    const binding = mutableBinding({
        loginCredential: 'cred_a', key: 'k', username: 'alice', authGeneration: GEN_A,
    });
    let cleared = 0;
    const core = createCore({
        readBinding: binding,
        clearBinding: async () => { cleared += 1; return { envelope: true, custom: true }; },
        fetchImpl: async () => jsonResponse({ error: { code: 'unauthorized' } }, 401),
    });
    const result = await Promise.race([
        call(core.handlers.accountSummary, summaryReq()),
        new Promise((_, reject) => {
            // 锁内误调 invalidateLogin 会永久排队；2 秒足够暴露。
            setTimeout(() => reject(new Error('account summary 401 路径挂起（锁自锁）')), 2000);
        }),
    ]);
    assert.equal(result.statusCode, 409);
    assert.equal(result.json().error.code, 'not_connected');
    assert.equal(cleared, 1);
});

test('status exposes the generation only for a live authorized binding', async () => {
    const withGen = mutableBinding({
        loginCredential: 'cred_a', key: 'k', username: 'alice', authGeneration: GEN_A,
    });
    const core = createCore({ readBinding: withGen, fetchImpl: async () => jsonResponse({}) });
    const authorized = await call(core.handlers.status, makeReq({ root: '/u/alice' }));
    assert.equal(authorized.json().state, 'authorized');
    assert.equal(authorized.json().auth_generation, GEN_A);

    const legacy = mutableBinding({
        loginCredential: 'cred_a', key: 'k', username: 'alice', authGeneration: '',
    });
    const core2 = createCore({ readBinding: legacy, fetchImpl: async () => jsonResponse({}) });
    const without = await call(core2.handlers.status, makeReq({ root: '/u/alice' }));
    assert.equal(without.json().auth_generation, undefined, '空代际不外发');

    const none = createCore({ readBinding: async () => null, fetchImpl: async () => jsonResponse({}) });
    const notConnected = await call(none.handlers.status, makeReq({ root: '/u/alice' }));
    assert.equal(notConnected.json().auth_generation, undefined);
});

test('a summary 401 arriving while logout is in flight must not clean the binding', async () => {
    // 时序：摘要**先**发出去并进入网关 I/O → logout 才开始（bump 世代 + 打标）
    // → 摘要的 401 在这之后返回。旧实现会在锁内现取 epoch，等于拿 logout 已经
    // bump 过的新世代去比，那次 bump 白检；然后它抢先清掉信封，logout 再清时
    // 只剩用户自有的 Custom 凭据，报 custom_cleared=false，UI 随即强删用户配的
    // Custom URL/模型。这里钉住：401 臂必须看到 logout 在飞，改报冲突。
    const RECORD = {
        loginCredential: 'cred_a', key: 'k', username: 'alice',
        customKeys: [], authGeneration: GEN_A,
    };
    let releaseSummary;
    const summaryGate = new Promise((resolve) => { releaseSummary = resolve; });
    let releaseLogout;
    const logoutGate = new Promise((resolve) => { releaseLogout = resolve; });
    let cleared = 0;
    const core = createCore({
        readBinding: async () => RECORD,
        clearBinding: async () => { cleared += 1; return { envelope: true, custom: true }; },
        fetchImpl: async (url) => {
            if (url.endsWith('/logout')) {
                await logoutGate;
                return statusResponse(200);
            }
            await summaryGate;
            return jsonResponse({ error: { code: 'unauthorized', message: 'x' } }, 401);
        },
    });
    const summaryPromise = call(core.handlers.accountSummary, summaryReq());
    await tick();
    // logout 在摘要已经进入网关 I/O 之后才开始。
    const logoutPromise = call(core.handlers.logout, postReq('/api/plugins/apercus-gateway/logout'));
    await tick();
    // 现在让那条 401 返回。
    releaseSummary();
    const result = await summaryPromise;
    assert.notEqual(result.statusCode, 401, 'logout 在飞时的迟到 401 不得改报登录失效');
    assert.notEqual(result.json().error.code, 'login_invalid');
    const clearsBeforeLogout = cleared;
    releaseLogout();
    await logoutPromise;
    // 401 臂不得抢先清信封：清理只应由 logout 自己做一次。
    assert.equal(clearsBeforeLogout, 0, '401 臂不得在 logout 之前在飞时清理绑定');
    assert.equal(cleared, 1, '清理应恰好由 logout 完成一次');
});

test('a summary 401 for an already-rebound credential reports conflict, not login_invalid', async () => {
    // 重绑后旧凭据失效：这条 401 与当前绑定无关，报「登录已失效」会让 UI 清掉
    // 用户刚刚建立的新绑定。适配器在网关 I/O 期间把记录换掉来模拟重绑。
    const RECORD_A = {
        loginCredential: 'cred_a', key: 'k', username: 'alice',
        customKeys: [], authGeneration: GEN_A,
    };
    const RECORD_B = {
        loginCredential: 'cred_b', key: 'k2', username: 'alice',
        customKeys: [], authGeneration: GEN_B,
    };
    let rebound = false;
    const core = createCore({
        readBinding: async () => (rebound ? RECORD_B : RECORD_A),
        fetchImpl: async () => {
            rebound = true;
            return jsonResponse({ error: { code: 'unauthorized', message: 'x' } }, 401);
        },
    });
    const result = await call(core.handlers.accountSummary, summaryReq());
    assert.equal(result.statusCode, 409);
    assert.equal(result.json().error.code, 'binding_changed');
});

test('a stale 401 for a rebound credential never reports login_invalid', async () => {
    // 重绑完成后旧凭据才回来报 401：它与当前绑定无关。报 login_invalid 会让
    // UI 清掉用户刚建立的新绑定；正确行为是 409 binding_changed。
    const RECORD_A = {
        loginCredential: 'cred_a', key: 'k', username: 'alice',
        customKeys: [], authGeneration: GEN_A,
    };
    const RECORD_B = {
        loginCredential: 'cred_b', key: 'k2', username: 'alice',
        customKeys: [], authGeneration: GEN_B,
    };
    let rebound = false;
    const core = createCore({
        readBinding: async () => (rebound ? RECORD_B : RECORD_A),
        fetchImpl: async () => {
            rebound = true;
            return jsonResponse({ error: { code: 'unauthorized', message: 'x' } }, 401);
        },
    });
    const result = await call(core.handlers.accountSummary, summaryReq());
    assert.equal(result.statusCode, 409);
    assert.equal(result.json().error.code, 'binding_changed');
});

test('late-returning error body never downgrades a known 401 or poll 404', async () => {
    // 已收到状态码之后才去读错误体。体挂住时不得把 401/404 改写成超时错误：
    // 调用方对这两条只看 status。这里用一个永不 resolve 的体验证。
    const { createGatewayClient } = require('../server/gateway-client.js');
    const hangStream = new ReadableStream({ start() { /* 永不 close */ } });
    const client = createGatewayClient({
        fetchImpl: async () => ({ status: 401, body: hangStream }),
        portalOrigin: 'https://api.example.test',
        timeoutMs: 50,
    });
    let caught = null;
    try {
        await client.fetchMe('cred_a');
    } catch (error) {
        caught = error;
    }
    assert.ok(caught, '应抛出');
    assert.equal(caught.unauthorized, true, '401 语义必须在读体超时后仍然保留');
});

test('a late 401 from a settled failed logout must not kill the new connection', async () => {
    // 摘要 A 在途 → logout 跑完但本地清理失败（残封信封仍是 A，失效标记留下，
    // logout 计数归零）→ A 的迟到 401 才回来。若 401 臂在错误返回时现取 epoch，
    // 就会匹配上残封的凭据 A，再走一次 invalidateLoginLocked，把用户刚建的新
    // 连接会话摘掉。必须用取数前采样的 epoch：logout 已经 bump 过，比对应失败。
    const RECORD_A = {
        loginCredential: 'cred_a', key: 'k', username: 'alice',
        customKeys: [], authGeneration: GEN_A,
    };
    let releaseSummary;
    const summaryGate = new Promise((resolve) => { releaseSummary = resolve; });
    let clears = 0;
    const core = createCore({
        readBinding: async () => RECORD_A,
        clearBinding: async () => { clears += 1; return { envelope: false, custom: false }; },
        fetchImpl: async (url) => {
            if (url.endsWith('/logout')) return statusResponse(200);
            await summaryGate;
            return jsonResponse({ error: { code: 'unauthorized', message: 'x' } }, 401);
        },
    });
    const summaryPromise = call(core.handlers.accountSummary, summaryReq());
    await tick();
    await call(core.handlers.logout, postReq('/api/plugins/apercus-gateway/logout'));
    const clearsAfterLogout = clears;
    releaseSummary();
    const result = await summaryPromise;
    assert.equal(result.statusCode, 409, '迟到 401 不得被当成当前绑定的失效');
    // loginInvalid() 也是 409（码是 not_connected），只看状态码抓不住这条回归，
    // 必须钉到具体错误码。
    assert.equal(result.json().error.code, 'binding_changed');
    assert.equal(clears, clearsAfterLogout, '不得再触发一次清理');
});

test('a re-authorization in progress is not cancelled by a stale 401 (approval cached)', async () => {
    // 同账号重新授权：网关在签发新凭据的同一步撤销旧凭据，所以旧凭据的 401 是
    // 预期内的。若它触发失效清理，世代被推进，已缓存的 approved 会在下一次
    // /connect/status 因 startEpoch 不符被丢弃——网关侧新凭据已发出、无法再来。
    // 这里钉住：有连接在途时，401 不做失效清理，approved 仍能写库。
    const RECORD_A = {
        loginCredential: 'cred_a', key: 'k', username: 'alice',
        customKeys: [], authGeneration: GEN_A,
    };
    let clock = 1000000;
    let releaseSummary;
    const summaryGate = new Promise((resolve) => { releaseSummary = resolve; });
    let pollCount = 0;
    let writeCount = 0;
    let failFirstWrite = true;
    // 写库要真的改存储：writeApprovedFor 写完会回读比对，替身恒返回 A 会被
    // 判成 conflict（与本次要验的事无关）。
    let stored = RECORD_A;
    const core = createCore({
        now: () => clock,
        readBinding: async () => stored,
        writeBinding: async () => {
            writeCount += 1;
            if (failFirstWrite) { failFirstWrite = false; return false; }
            stored = {
                loginCredential: 'cred_b', key: 'k2', username: 'alice',
                customKeys: [], authGeneration: GEN_B,
            };
            return true;
        },
        fetchImpl: async (url) => {
            const path = new URL(url).pathname;
            if (path === '/api/connect/requests') {
                return jsonResponse({
                    request_ref: 'req_1',
                    polling_secret: 'ps_1',
                    authorize_url: 'https://gateway.apercus.ai/authorize?request=req_1',
                    expires_at: '2030-01-01T00:00:00Z',
                });
            }
            if (path === '/api/connect/requests/poll') {
                pollCount += 1;
                return jsonResponse({
                    status: 'approved',
                    connect: {
                        login_credential: 'cred_b',
                        key: 'k2',
                        username: 'alice',
                    },
                });
            }
            if (path === '/api/plugin/me/account-summary') {
                await summaryGate;
                return jsonResponse({ error: { code: 'unauthorized', message: 'x' } }, 401);
            }
            throw new Error('unexpected upstream ' + path);
        },
    });
    // A 的摘要在途挂住。
    const summaryPromise = call(core.handlers.accountSummary, summaryReq());
    await tick();
    // 发起重新授权，然后推进时钟让 poll 真的发生。
    await call(core.handlers.connect, postReq('/api/plugins/apercus-gateway/connect'));
    clock += 5500;
    // 第一次 status：轮询拿到 B，首次写库失败 → 缓存 B 并回 pending。
    const first = await call(core.handlers.connectStatus, connectStatusReq());
    assert.equal(first.json().status, 'pending');
    assert.equal((first.json().write_retry || {}).attempt, 1);
    // 现在旧凭据的 401 才回来。
    releaseSummary();
    const summaryResult = await summaryPromise;
    assert.notEqual(summaryResult.json().error.code, 'login_invalid');
    // 第二次 status：B 必须仍能写库。
    const second = await call(core.handlers.connectStatus, connectStatusReq());
    assert.equal(second.json().status, 'authorized', '已缓存的 approved 必须仍能落地');
    assert.equal(writeCount, 2, '一次失败 + 一次成功');
    assert.equal(pollCount, 1, '网关 poll 只应发生一次');
});

test('a stale 401 does not abort a connect whose approval is still in flight', async () => {
    // 第二种时序：网关已签发 B，但 poll 响应还在路上（session.approved 仍空）。
    // 若这时旧凭据 A 的 401 触发失效清理，会话被摘，随后到达的 B 会被丢弃。
    // 注意不能先 await 摘要响应——正确的实现可能选择等 poll 收尾再判定。
    const RECORD_A = {
        loginCredential: 'cred_a', key: 'k', username: 'alice',
        customKeys: [], authGeneration: GEN_A,
    };
    let clock = 1000000;
    let releaseSummary;
    const summaryGate = new Promise((resolve) => { releaseSummary = resolve; });
    let releasePoll;
    const pollGate = new Promise((resolve) => { releasePoll = resolve; });
    let pollEntered;
    const pollEnteredGate = new Promise((resolve) => { pollEntered = resolve; });
    let pollCount = 0;
    let stored = RECORD_A;
    const core = createCore({
        now: () => clock,
        readBinding: async () => stored,
        writeBinding: async () => {
            stored = {
                loginCredential: 'cred_b', key: 'k2', username: 'alice',
                customKeys: [], authGeneration: GEN_B,
            };
            return true;
        },
        fetchImpl: async (url) => {
            const path = new URL(url).pathname;
            if (path === '/api/connect/requests') {
                return jsonResponse({
                    request_ref: 'req_1',
                    polling_secret: 'ps_1',
                    authorize_url: 'https://gateway.apercus.ai/authorize?request=req_1',
                    expires_at: '2030-01-01T00:00:00Z',
                });
            }
            if (path === '/api/connect/requests/poll') {
                pollCount += 1;
                pollEntered();
                await pollGate;
                return jsonResponse({
                    status: 'approved',
                    connect: {
                        login_credential: 'cred_b',
                        key: 'k2',
                        username: 'alice',
                    },
                });
            }
            if (path === '/api/plugin/me/account-summary') {
                await summaryGate;
                return jsonResponse({ error: { code: 'unauthorized', message: 'x' } }, 401);
            }
            throw new Error('unexpected upstream ' + path);
        },
    });
    const summaryPromise = call(core.handlers.accountSummary, summaryReq());
    await tick();
    await call(core.handlers.connect, postReq('/api/plugins/apercus-gateway/connect'));
    clock += 5500;
    // 让 poll 进入替身并挂住（B 尚未到达）。
    const statusPromise = call(core.handlers.connectStatus, connectStatusReq());
    await pollEnteredGate;
    // 旧凭据的 401 现在返回；不要 await 它，正确实现可能在等 poll。
    releaseSummary();
    // 需要时多让一个 tick 让 401 落地，但 poll 仍挂着。
    await tick();
    // 放行 B。
    releasePoll();
    const [statusResult, summaryResult] = await Promise.all([statusPromise, summaryPromise]);
    assert.equal(statusResult.json().status, 'authorized', '在途的授权必须仍能落地');
    assert.equal(stored.loginCredential, 'cred_b');
    assert.notEqual(summaryResult.json().error.code, 'login_invalid');
    assert.equal(pollCount, 1, '网关 poll 只应发生一次');
});

test('a stale 401 deferred during connect is settled once the connect fails', async () => {
    // 真正的失效不能被「连接在途」这条守卫吞掉。场景：A 仍有效 → 发起一笔
    // 授权但用户最终没批准（poll 404）→ 期间 A 其实已被门户撤销、摘要收到
    // 401（延迟登记）→ 连接收尾时必须补判，/status 不能继续把 A 报成 authorized。
    const RECORD_A = {
        loginCredential: 'cred_a', key: 'k', username: 'alice',
        customKeys: [], authGeneration: GEN_A,
    };
    let clock = 1000000;
    let releaseSummary;
    const summaryGate = new Promise((resolve) => { releaseSummary = resolve; });
    let pollCount = 0;
    let cleared = 0;
    let stored = RECORD_A;
    const core = createCore({
        now: () => clock,
        readBinding: async () => stored,
        clearBinding: async () => {
            cleared += 1;
            stored = null;
            return { envelope: true, custom: true };
        },
        fetchImpl: async (url) => {
            const path = new URL(url).pathname;
            if (path === '/api/connect/requests') {
                return jsonResponse({
                    request_ref: 'req_1',
                    polling_secret: 'ps_1',
                    authorize_url: 'https://gateway.apercus.ai/authorize?request=req_1',
                    expires_at: '2030-01-01T00:00:00Z',
                });
            }
            if (path === '/api/connect/requests/poll') {
                pollCount += 1;
                // 用户取消：网关回 404（不存在/已取消，不可区分）。
                return { status: 404, body: streamOf('') };
            }
            if (path === '/api/plugin/me/account-summary') {
                await summaryGate;
                return jsonResponse({ error: { code: 'unauthorized', message: 'x' } }, 401);
            }
            throw new Error('unexpected upstream ' + path);
        },
    });
    const summaryPromise = call(core.handlers.accountSummary, summaryReq());
    await tick();
    await call(core.handlers.connect, postReq('/api/plugins/apercus-gateway/connect'));
    clock += 5500;
    // 连接在途时，摘要的 401 只能被延迟登记。
    releaseSummary();
    const summaryResult = await summaryPromise;
    assert.notEqual(summaryResult.json().error.code, 'login_invalid');
    assert.equal(cleared, 0, '连接在途时不得当场清理');
    // 这次 status 让 poll 回 404 → 连接失败收尾 → 必须补判那条延迟失效。
    const statusResult = await call(core.handlers.connectStatus, connectStatusReq());
    assert.equal(statusResult.json().status, 'invalid');
    assert.equal(cleared, 1, '连接失败后必须补判被延迟的失效');
    assert.equal(pollCount, 1);
});

test('the login probe must not cancel a pending re-authorization', async () => {
    // 授权弹窗关闭、窗口重新获得焦点时会打一次 /status，进而在探活到期时用
    // 旧凭据 A 打 /me/key。若此时网关已撤销 A、而 B 的 poll 响应还没回来，
    // 这条 401 走探活路径也会摘掉会话，把 B 丢掉。与摘要面同一条纪律：延迟。
    const RECORD_A = {
        loginCredential: 'cred_a', key: 'k', username: 'alice',
        customKeys: [], authGeneration: GEN_A,
    };
    let clock = 1000000;
    let releaseProbe;
    const probeGate = new Promise((resolve) => { releaseProbe = resolve; });
    let probeEntered;
    const probeEnteredGate = new Promise((resolve) => { probeEntered = resolve; });
    let releasePoll;
    const pollGate = new Promise((resolve) => { releasePoll = resolve; });
    let pollEntered;
    const pollEnteredGate = new Promise((resolve) => { pollEntered = resolve; });
    let cleared = 0;
    let stored = RECORD_A;
    const core = createCore({
        now: () => clock,
        // 探活阈值设小，保证本次 /status 一定会探活。
        loginProbeIntervalMs: 1,
        readBinding: async () => stored,
        writeBinding: async () => {
            stored = {
                loginCredential: 'cred_b', key: 'k2', username: 'alice',
                customKeys: [], authGeneration: GEN_B,
            };
            return true;
        },
        clearBinding: async () => {
            cleared += 1;
            stored = null;
            return { envelope: true, custom: true };
        },
        fetchImpl: async (url) => {
            const path = new URL(url).pathname;
            if (path === '/api/connect/requests') {
                return jsonResponse({
                    request_ref: 'req_1',
                    polling_secret: 'ps_1',
                    authorize_url: 'https://gateway.apercus.ai/authorize?request=req_1',
                    expires_at: '2030-01-01T00:00:00Z',
                });
            }
            if (path === '/api/connect/requests/poll') {
                pollEntered();
                await pollGate;
                return jsonResponse({
                    status: 'approved',
                    connect: {
                        login_credential: 'cred_b',
                        key: 'k2',
                        username: 'alice',
                    },
                });
            }
            if (path === '/api/plugin/me/key') {
                probeEntered();
                await probeGate;
                return jsonResponse({ error: { code: 'unauthorized', message: 'x' } }, 401);
            }
            throw new Error('unexpected upstream ' + path);
        },
    });
    await call(core.handlers.connect, postReq('/api/plugins/apercus-gateway/connect'));
    clock += 5500;
    // 让 poll 进入替身并挂住。
    const statusPromise = call(core.handlers.connectStatus, connectStatusReq());
    await pollEnteredGate;
    // 弹窗关闭后的 /status：探活会打 /me/key 并挂住。
    const statusProbe = call(core.handlers.status, makeReq({ root: '/u/alice' }));
    await probeEnteredGate;
    // 探活返回 401（A 已被授权事务撤销）。
    releaseProbe();
    await tick();
    // 放行 B。
    releasePoll();
    const [pollResult] = await Promise.all([statusPromise, statusProbe]);
    assert.equal(pollResult.json().status, 'authorized', '探活的 401 不得取消在途授权');
    assert.equal(stored.loginCredential, 'cred_b');
    assert.equal(cleared, 0);
});

test('logout discards a deferred invalidation instead of replaying it later', async () => {
    // 连接在途时登记的延迟失效，若不过 logout 这条线作废，会在之后某次
    // /connect/status 收尾时被拿出来重放。为了把「重放」与「凭据比对自然挡住」
    // 区分开，logout 之后让存储里仍是同一条凭据（模拟 logout 本地清理失败、
    // 残封信封留下的形态）——这时只有 deferred 记录真的被删掉，才不会有第二次清理。
    const RECORD_A = {
        loginCredential: 'cred_a', key: 'k', username: 'alice',
        customKeys: [], authGeneration: GEN_A,
    };
    let clock = 1000000;
    let releaseSummary;
    const summaryGate = new Promise((resolve) => { releaseSummary = resolve; });
    let clearCount = 0;
    const core = createCore({
        now: () => clock,
        // 存储恒为 A：logout 的清理失败、残封信封仍在。
        readBinding: async () => RECORD_A,
        clearBinding: async () => {
            clearCount += 1;
            return { envelope: false, custom: false };
        },
        fetchImpl: async (url) => {
            const path = new URL(url).pathname;
            if (path === '/api/connect/requests') {
                return jsonResponse({
                    request_ref: 'req_1',
                    polling_secret: 'ps_1',
                    authorize_url: 'https://gateway.apercus.ai/authorize?request=req_1',
                    expires_at: '2030-01-01T00:00:00Z',
                });
            }
            if (path === '/api/connect/requests/poll') {
                return jsonResponse({ status: 'pending' });
            }
            if (path === '/api/plugin/logout') {
                return statusResponse(204);
            }
            if (path === '/api/plugin/me/account-summary') {
                await summaryGate;
                return jsonResponse({ error: { code: 'unauthorized', message: 'x' } }, 401);
            }
            throw new Error('unexpected upstream ' + path);
        },
    });
    const summaryPromise = call(core.handlers.accountSummary, summaryReq());
    await tick();
    await call(core.handlers.connect, postReq('/api/plugins/apercus-gateway/connect'));
    clock += 5500;
    releaseSummary();
    await summaryPromise;
    assert.equal(clearCount, 0, '连接在途时只登记，不清理');
    await call(core.handlers.logout, postReq('/api/plugins/apercus-gateway/logout'));
    const clearsAfterLogout = clearCount;
    // 再跑一次 status 收尾：不得把那条作废记录拿出来重放。
    await call(core.handlers.connectStatus, connectStatusReq());
    assert.equal(clearCount, clearsAfterLogout, 'logout 后的延迟失效不得被重放');
});

test('a deferred invalidation is settled when the unused session expires and a new connect starts', async () => {
    // 用户点了授权就关掉弹窗，不再打 /connect/status：延迟失效不能永远不落地。
    // 结算挂在「下一次 /connect 的最前面」——先清旧账、再采样 epoch，避免过期
    // 清理与结算抢跑把新连接判成 409。
    const RECORD_A = {
        loginCredential: 'cred_a', key: 'k', username: 'alice',
        customKeys: [], authGeneration: GEN_A,
    };
    let clock = 1000000;
    let releaseSummary;
    const summaryGate = new Promise((resolve) => { releaseSummary = resolve; });
    let clearCount = 0;
    let stored = RECORD_A;
    let startConnectCalls = 0;
    const core = createCore({
        now: () => clock,
        readBinding: async () => stored,
        clearBinding: async () => {
            clearCount += 1;
            stored = null;
            return { envelope: true, custom: true };
        },
        fetchImpl: async (url) => {
            const path = new URL(url).pathname;
            if (path === '/api/connect/requests') {
                startConnectCalls += 1;
                return jsonResponse({
                    request_ref: 'req_' + startConnectCalls,
                    polling_secret: 'ps_' + startConnectCalls,
                    authorize_url: 'https://gateway.apercus.ai/authorize?request=r' + startConnectCalls,
                    expires_at: '2030-01-01T00:00:00Z',
                });
            }
            if (path === '/api/plugin/me/account-summary') {
                await summaryGate;
                return jsonResponse({ error: { code: 'unauthorized', message: 'x' } }, 401);
            }
            throw new Error('unexpected upstream ' + path);
        },
    });
    const summaryPromise = call(core.handlers.accountSummary, summaryReq());
    await tick();
    await call(core.handlers.connect, postReq('/api/plugins/apercus-gateway/connect'));
    releaseSummary();
    await summaryPromise;
    assert.equal(clearCount, 0, '连接在途时只登记');
    // 把时钟推过会话 TTL，然后发起**下一次**连接：它应当先结算旧账。
    clock += 16 * 60 * 1000;
    const next = await call(core.handlers.connect, postReq('/api/plugins/apercus-gateway/connect'));
    await tick();
    assert.equal(clearCount, 1, '下一次连接发起时必须补判被延迟的失效');
    assert.equal(next.statusCode, 200, '补判不得把新连接判失败');
});

test('a 401 registered while a connect is in flight is settled when that connect fails', async () => {
    // 入口结算只能处理「发起之前」就存在的旧账。网关在签发新凭据的同一步撤销
    // 旧凭据，旧凭据那条 401 往往是**本次发起在途期间**才到的——它落在入口
    // 结算之后，若没有失败收尾，就只能等用户下一次点连接才落地，而用户可能
    // 再也不点。本用例钉住这条收尾路径本身：入口处无旧账，只有发起失败的
    // finally 能兑现这条登记。
    const RECORD_A = {
        loginCredential: 'cred_a', key: 'k', username: 'alice',
        customKeys: [], authGeneration: GEN_A,
    };
    let releaseStart;
    const startGate = new Promise((resolve) => { releaseStart = resolve; });
    let startEntered;
    const startEnteredGate = new Promise((resolve) => { startEntered = resolve; });
    let clearCount = 0;
    let stored = RECORD_A;
    const core = createCore({
        now: () => 1000000,
        readBinding: async () => stored,
        clearBinding: async () => {
            clearCount += 1;
            stored = null;
            return { envelope: true, custom: true };
        },
        fetchImpl: async (url) => {
            const path = new URL(url).pathname;
            if (path === '/api/connect/requests') {
                startEntered();
                await startGate;
                // 发起失败：不建会话，也就没有 /connect/status 轮询会来收尾。
                return statusResponse(503);
            }
            if (path === '/api/plugin/me/account-summary') {
                return jsonResponse({ error: { code: 'unauthorized', message: 'x' } }, 401);
            }
            throw new Error('unexpected upstream ' + path);
        },
    });
    const connectPromise = call(core.handlers.connect, postReq('/api/plugins/apercus-gateway/connect'));
    await startEnteredGate;
    // 发起已进入上游等待：此刻到达的 401 只登记，不得当场清理。
    const summary = await call(core.handlers.accountSummary, summaryReq());
    assert.equal(summary.statusCode, 409, '在途期间的 401 报冲突而非登录失效 (' + summary.statusCode + ')');
    assert.equal(clearCount, 0, '连接在途时只登记，不清理');
    releaseStart();
    const failed = await connectPromise;
    assert.notEqual(failed.statusCode, 200, '这笔 connect 确实失败了 (' + failed.statusCode + ')');
    assert.equal(clearCount, 1, '发起失败必须补判在途期间登记的失效');
    assert.equal(stored, null);
});

test('a concurrent connect does not issue an upstream start before the in-flight settle finishes', async () => {
    // 待结算记录在进锁前就被删除，第二笔 /connect 只看「有没有记录」会以为无事
    // 可做——而它**不取那把 root 锁**，所以锁的串行化保护不到它：它会立刻采旧
    // epoch 并发上游请求。结算随后推进世代，那笔上游的合法成功就被判 409，
    // 而网关侧新凭据已经签发、无法重来。两笔并发是常态（连点、两个标签页）。
    //
    // 断言下在「上游请求何时发出」上，而不是只看最终码：只看最终码时，两笔都
    // 走同一份 connectStarting 也能凑出 200，掩盖了竞态本身。
    const RECORD_A = {
        loginCredential: 'cred_a', key: 'k', username: 'alice',
        customKeys: [], authGeneration: GEN_A,
    };
    let clock = 1000000;
    let stored = RECORD_A;
    let holdRead = false;
    let releaseRead;
    const readGate = new Promise((resolve) => { releaseRead = resolve; });
    let readEntered;
    const readEnteredGate = new Promise((resolve) => { readEntered = resolve; });
    let startCalls = 0;
    let settleFinished = false;
    // 只在结算开始之后追踪上游调用——第一次 connect 的上游在结算之前，不算违规。
    let settleStarted = false;
    const startsBeforeSettle = [];
    const core = createCore({
        now: () => clock,
        readBinding: async () => {
            if (holdRead) {
                holdRead = false;
                settleStarted = true;
                readEntered();
                await readGate;
            }
            return stored;
        },
        clearBinding: async () => {
            stored = null;
            settleFinished = true;
            return { envelope: true, custom: true };
        },
        fetchImpl: async (url) => {
            const path = new URL(url).pathname;
            if (path === '/api/connect/requests') {
                startCalls += 1;
                if (settleStarted && !settleFinished) startsBeforeSettle.push(startCalls);
                return jsonResponse({
                    request_ref: 'req_' + startCalls,
                    polling_secret: 'ps_' + startCalls,
                    authorize_url: 'https://gateway.apercus.ai/authorize?request=r' + startCalls,
                    expires_at: '2030-01-01T00:00:00Z',
                });
            }
            if (path === '/api/plugin/me/account-summary') {
                return jsonResponse({ error: { code: 'unauthorized', message: 'x' } }, 401);
            }
            throw new Error('unexpected upstream ' + path);
        },
    });
    // 建会话，让摘要 401 走「在途则登记」分支。
    await call(core.handlers.connect, postReq('/api/plugins/apercus-gateway/connect'));
    const summary = await call(core.handlers.accountSummary, summaryReq());
    assert.equal(summary.statusCode, 409, '在途期间的 401 只登记');
    const startsAfterFirstConnect = startCalls;
    // 会话过期；下一笔 /connect 触发入口结算，把它的读盘卡住。
    clock += 16 * 60 * 1000;
    holdRead = true;
    const settling = call(core.handlers.connect, postReq('/api/plugins/apercus-gateway/connect'));
    await readEnteredGate;
    // 此刻结算已开始、世代尚未推进。并发一笔：它不得在这之前发上游请求。
    const concurrent = call(core.handlers.connect, postReq('/api/plugins/apercus-gateway/connect'));
    await tick();
    releaseRead();
    const [a, b] = await Promise.all([settling, concurrent]);
    assert.deepEqual(
        startsBeforeSettle,
        [],
        '并发连接在结算完成前就发了上游请求，世代随后被推进，它会被误判 409（实得 '
        + JSON.stringify(startsBeforeSettle) + '）',
    );
    assert.deepEqual([a.statusCode, b.statusCode], [200, 200],
        '两笔并发连接都必须被受理（实得 ' + a.statusCode + '/' + b.statusCode + '）');
    assert.ok(startCalls > startsAfterFirstConnect, '上游确实被调用过');
});

test('the status call that first notices an expired session must not report authorized', async () => {
    // 过期会话由 connectSessionFor 顺手清掉，结算若留在 finally，本次响应就会
    // 用尚未清理的信封回 authorized——已打开的面板据此保留旧摘要与授权态，而
    // 收起态 /status 周期是一小时，纠正要等很久。
    const RECORD_A = {
        loginCredential: 'cred_a', key: 'k', username: 'alice',
        customKeys: [], authGeneration: GEN_A,
    };
    let clock = 1000000;
    let stored = RECORD_A;
    let clearCount = 0;
    let holdSummary;
    const summaryGate = new Promise((resolve) => { holdSummary = resolve; });
    let summaryEntered;
    const summaryEnteredGate = new Promise((resolve) => { summaryEntered = resolve; });
    const core = createCore({
        now: () => clock,
        readBinding: async () => stored,
        clearBinding: async () => {
            clearCount += 1;
            stored = null;
            return { envelope: true, custom: true };
        },
        fetchImpl: async (url) => {
            const path = new URL(url).pathname;
            if (path === '/api/connect/requests') {
                return jsonResponse({
                    request_ref: 'req_1',
                    polling_secret: 'ps_1',
                    authorize_url: 'https://gateway.apercus.ai/authorize?request=req_1',
                    expires_at: '2030-01-01T00:00:00Z',
                });
            }
            if (path === '/api/plugin/me/account-summary') {
                summaryEntered();
                await summaryGate;
                return jsonResponse({ error: { code: 'unauthorized', message: 'x' } }, 401);
            }
            throw new Error('unexpected upstream ' + path);
        },
    });
    // 建会话 → 摘要 401 被登记（连接在途）。
    await call(core.handlers.connect, postReq('/api/plugins/apercus-gateway/connect'));
    const summaryPromise = call(core.handlers.accountSummary, summaryReq());
    await summaryEnteredGate;
    holdSummary();
    await summaryPromise;
    assert.equal(clearCount, 0, '连接在途时只登记');
    // 推过连接会话 TTL，然后**只**调用一次 /status。
    clock += 16 * 60 * 1000;
    const status = await call(core.handlers.status, makeReq({ root: '/u/alice' }, {
        url: '/api/plugins/apercus-gateway/status',
    }));
    assert.equal(status.statusCode, 200);
    const body = status.json();
    assert.equal(body.state, 'invalid',
        '首次发现会话过期的那次 /status 必须如实报 invalid（实得 '
        + JSON.stringify(body.state) + '）');
    assert.equal(clearCount, 1, '这次调用内必须完成清理，不能留到下一次');
});

test('a transient read failure during settle must not drop the known invalidation', async () => {
    // 结算先删记录、再复核信封。若那次读盘暂时失败，readBindingRecordFor 返回
    // null，invalidateLoginLocked 判「没有记录」直接返回 false——既不清理，也
    // 不设失效标记。若记录就此丢掉，之后读盘恢复、继续请求 /status，仍会把
    // 这条已知收到过 401 的绑定报成 authorized，直到另一次上游校验碰巧再收到
    // 401（探活有成功缓存期，可能很久）。
    const RECORD_A = {
        loginCredential: 'cred_a', key: 'k', username: 'alice',
        customKeys: [], authGeneration: GEN_A,
    };
    let clock = 1000000;
    let stored = RECORD_A;
    let clearCount = 0;
    let failReads = false;
    let holdSummary;
    const summaryGate = new Promise((resolve) => { holdSummary = resolve; });
    let summaryEntered;
    const summaryEnteredGate = new Promise((resolve) => { summaryEntered = resolve; });
    const core = createCore({
        now: () => clock,
        readBinding: async () => {
            if (failReads) throw new Error('transient read failure');
            return stored;
        },
        clearBinding: async () => {
            clearCount += 1;
            stored = null;
            return { envelope: true, custom: true };
        },
        fetchImpl: async (url) => {
            const path = new URL(url).pathname;
            if (path === '/api/connect/requests') {
                return jsonResponse({
                    request_ref: 'req_1',
                    polling_secret: 'ps_1',
                    authorize_url: 'https://gateway.apercus.ai/authorize?request=req_1',
                    expires_at: '2030-01-01T00:00:00Z',
                });
            }
            if (path === '/api/plugin/me/account-summary') {
                summaryEntered();
                await summaryGate;
                return jsonResponse({ error: { code: 'unauthorized', message: 'x' } }, 401);
            }
            throw new Error('unexpected upstream ' + path);
        },
    });
    // 建会话 → 摘要 401 登记。
    await call(core.handlers.connect, postReq('/api/plugins/apercus-gateway/connect'));
    const summaryPromise = call(core.handlers.accountSummary, summaryReq());
    await summaryEnteredGate;
    holdSummary();
    await summaryPromise;
    assert.equal(clearCount, 0, '连接在途时只登记');
    // 会话过期；这次 /status 的结算读盘失败。
    clock += 16 * 60 * 1000;
    failReads = true;
    const broken = await call(core.handlers.status, makeReq({ root: '/u/alice' }, {
        url: '/api/plugins/apercus-gateway/status',
    }));
    assert.equal(broken.statusCode, 200);
    assert.equal(clearCount, 0, '读盘失败时清不掉，这是预期的');
    // 读盘恢复，再请求一次 /status：已知失效必须仍在，并在这里兑现。
    failReads = false;
    const recovered = await call(core.handlers.status, makeReq({ root: '/u/alice' }, {
        url: '/api/plugins/apercus-gateway/status',
    }));
    assert.equal(recovered.statusCode, 200);
    assert.equal(recovered.json().state, 'invalid',
        '读盘恢复后必须仍报 invalid，而不是把已撤销的凭据报成 authorized（实得 '
        + JSON.stringify(recovered.json().state) + '）');
    assert.equal(clearCount, 1, '恢复后必须完成清理');
});

test('a settle whose check read failed must not resurrect a record that logout then discarded', async () => {
    // 清不掉时要决定是否把记录放回去。判据必须分清两种「读不到」：
    //   - 读盘失败：状态未知，放回去让下次再判。
    //   - 确实没有信封：记录已被 logout 之类的路径作废，放回去会让**后续每次
    //     收尾**都重试一条不该存在的记录，直到重绑或重启。
    // 而且 logout 可能正好落在复读的 await 里，进锁前那次检查看不穿它。
    //
    // 症状不在 clearBinding 的次数上（重试时清库根本没被调到——没有信封可清），
    // 而在「之后那笔 /status 会不会多读两次盘」：放回记录 → 收尾重跑一遍
    // （复核读 + 复读）＝ 多两次；不放回 → 收尾在 has() 处直接返回。
    const RECORD_A = {
        loginCredential: 'cred_a', key: 'k', username: 'alice',
        customKeys: [], authGeneration: GEN_A,
    };
    let clock = 1000000;
    let stored = RECORD_A;
    let phase = 'idle';
    let settleReads = 0;
    let releaseRestore;
    const restoreGate = new Promise((resolve) => { releaseRestore = resolve; });
    let restoreEntered;
    const restoreEnteredGate = new Promise((resolve) => { restoreEntered = resolve; });
    let readCount = 0;
    let holdSummary;
    const summaryGate = new Promise((resolve) => { holdSummary = resolve; });
    let summaryEntered;
    const summaryEnteredGate = new Promise((resolve) => { summaryEntered = resolve; });
    const core = createCore({
        now: () => clock,
        readBinding: async () => {
            readCount += 1;
            if (phase === 'settle') {
                settleReads += 1;
                // 第一次复核读盘失败 → invalidateLoginLocked 判「没有记录」返回
                // false → 进入放回判据，复读被挂住。
                if (settleReads === 1) throw new Error('transient read failure');
                if (settleReads === 2) {
                    restoreEntered();
                    await restoreGate;
                }
            }
            return stored;
        },
        clearBinding: async () => {
            stored = null;
            return { envelope: true, custom: true };
        },
        fetchImpl: async (url) => {
            const path = new URL(url).pathname;
            if (path === '/api/connect/requests') {
                return jsonResponse({
                    request_ref: 'req_1',
                    polling_secret: 'ps_1',
                    authorize_url: 'https://gateway.apercus.ai/authorize?request=req_1',
                    expires_at: '2030-01-01T00:00:00Z',
                });
            }
            if (path === '/api/plugin/me/account-summary') {
                summaryEntered();
                await summaryGate;
                return jsonResponse({ error: { code: 'unauthorized', message: 'x' } }, 401);
            }
            if (path === '/api/plugin/logout') {
                return statusResponse(204);
            }
            throw new Error('unexpected upstream ' + path);
        },
    });
    // 建会话 → 摘要 401 登记。
    await call(core.handlers.connect, postReq('/api/plugins/apercus-gateway/connect'));
    const summaryPromise = call(core.handlers.accountSummary, summaryReq());
    await summaryEnteredGate;
    holdSummary();
    await summaryPromise;
    // 会话过期；这次 /status 触发结算：复核读盘失败，复读被挂住。
    clock += 16 * 60 * 1000;
    phase = 'settle';
    const statusPromise = call(core.handlers.status, makeReq({ root: '/u/alice' }, {
        url: '/api/plugins/apercus-gateway/status',
    }));
    await restoreEnteredGate;
    // 复读挂住期间 logout 完成，信封被真正清空。
    phase = 'idle';
    await call(core.handlers.logout, postReq('/api/plugins/apercus-gateway/logout'));
    assert.equal(stored, null, 'logout 已清空信封');
    releaseRestore();
    await statusPromise;
    // 之后的 /status 不得为重放这条已作废的凭据而多读盘。
    const readsBefore = readCount;
    await call(core.handlers.status, makeReq({ root: '/u/alice' }, {
        url: '/api/plugins/apercus-gateway/status',
    }));
    const extra = readCount - readsBefore;
    assert.equal(extra, 1,
        'logout 之后的那笔 /status 只该做它自己那一次读盘；多的部分就是在重放'
        + '一条已作废的延迟失效（实得 ' + extra + ' 次）');
});
test('the status call whose settle read failed once must not answer authorized', async () => {
    // 结算的复核读盘只失败一次、随后恢复：记录被放回去了，但 handler 紧接着
    // 读到的还是旧信封。若照旧报 authorized，浏览器继续显示已授权，直到下次
    // 刷新——而收起态周期是一小时。
    const RECORD_A = {
        loginCredential: 'cred_a', key: 'k', username: 'alice',
        customKeys: [], authGeneration: GEN_A,
    };
    let clock = 1000000;
    let stored = RECORD_A;
    let failNextSettleRead = false;
    let settleReadGuard = false;
    let holdSummary;
    const summaryGate = new Promise((resolve) => { holdSummary = resolve; });
    let summaryEntered;
    const summaryEnteredGate = new Promise((resolve) => { summaryEntered = resolve; });
    const core = createCore({
        now: () => clock,
        readBinding: async () => {
            if (failNextSettleRead) {
                failNextSettleRead = false;
                throw new Error('transient read failure');
            }
            return stored;
        },
        clearBinding: async () => {
            stored = null;
            return { envelope: true, custom: true };
        },
        fetchImpl: async (url) => {
            const path = new URL(url).pathname;
            if (path === '/api/connect/requests') {
                return jsonResponse({
                    request_ref: 'req_1',
                    polling_secret: 'ps_1',
                    authorize_url: 'https://gateway.apercus.ai/authorize?request=req_1',
                    expires_at: '2030-01-01T00:00:00Z',
                });
            }
            if (path === '/api/plugin/me/account-summary') {
                summaryEntered();
                await summaryGate;
                return jsonResponse({ error: { code: 'unauthorized', message: 'x' } }, 401);
            }
            throw new Error('unexpected upstream ' + path);
        },
    });
    // 建会话 → 摘要 401 登记（连接在途）。
    await call(core.handlers.connect, postReq('/api/plugins/apercus-gateway/connect'));
    const summaryPromise = call(core.handlers.accountSummary, summaryReq());
    await summaryEnteredGate;
    holdSummary();
    await summaryPromise;
    assert.equal(stored && stored.loginCredential, 'cred_a', '仍沿用旧绑定');
    // 会话过期；这次 /status 的结算复核读盘失败一次（之后都成功）。
    clock += 16 * 60 * 1000;
    failNextSettleRead = true;
    const status = await call(core.handlers.status, makeReq({ root: '/u/alice' }, {
        url: '/api/plugins/apercus-gateway/status',
    }));
    assert.equal(status.statusCode, 200);
    assert.notEqual(status.json().state, 'authorized',
        '结算没兑现的同一笔 /status 不得报 authorized（实得 '
        + JSON.stringify(status.json().state) + '）');
    // 这一笔是**暂态**：失效已知但收尾没完成。报成终态 login_invalidated 会让
    // UI 立刻强清用户自配的第三方 Custom URL/模型（清理旗标此刻必然是 false），
    // 也会提前放出「退出登录（重试清理）」。
    assert.equal(status.json().state, 'invalid');
    assert.equal(status.json().reason, 'login_invalid_pending',
        '未收尾的失效必须是暂态 reason（实得 ' + JSON.stringify(status.json().reason) + '）');
    assert.equal(status.json().local_cleared, undefined,
        '暂态不得带终态的清理旗标（实得 ' + JSON.stringify(status.json().local_cleared) + '）');
    assert.equal(status.json().custom_cleared, undefined,
        '暂态不得带终态的清理旗标（实得 ' + JSON.stringify(status.json().custom_cleared) + '）');
    // 再打一次：读盘已恢复，结算这回落定，给出终态与清理结果。
    const settled = await call(core.handlers.status, makeReq({ root: '/u/alice' }, {
        url: '/api/plugins/apercus-gateway/status',
    }));
    assert.equal(settled.statusCode, 200);
    assert.equal(settled.json().state, 'invalid');
    assert.equal(settled.json().reason, 'login_invalidated',
        '收尾落定后必须给出终态 reason（实得 ' + JSON.stringify(settled.json().reason) + '）');
    assert.equal(settled.json().local_cleared, true);
    assert.equal(settled.json().custom_cleared, true);
    void settleReadGuard;
});
test('connect/status must not answer authorized when an invalidation is still unsettled', async () => {
    // 过期会话由 connectSessionFor 顺手清掉。结算若留在 finally，本端点会在无
    // 会话分支用旧信封回 authorized——客户端把它当授权成功，UI 重新显示退出
    // 按钮并覆盖「登录失效」提示。让 /connect/status 成为过期后的第一个请求。
    const RECORD_A = {
        loginCredential: 'cred_a', key: 'k', username: 'alice',
        customKeys: [], authGeneration: GEN_A,
    };
    let clock = 1000000;
    let stored = RECORD_A;
    let failNextRead = false;
    let holdSummary;
    const summaryGate = new Promise((resolve) => { holdSummary = resolve; });
    let summaryEntered;
    const summaryEnteredGate = new Promise((resolve) => { summaryEntered = resolve; });
    const core = createCore({
        now: () => clock,
        readBinding: async () => {
            if (failNextRead) {
                failNextRead = false;
                throw new Error('transient read failure');
            }
            return stored;
        },
        clearBinding: async () => {
            stored = null;
            return { envelope: true, custom: true };
        },
        fetchImpl: async (url) => {
            const path = new URL(url).pathname;
            if (path === '/api/connect/requests') {
                return jsonResponse({
                    request_ref: 'req_1',
                    polling_secret: 'ps_1',
                    authorize_url: 'https://gateway.apercus.ai/authorize?request=req_1',
                    expires_at: '2030-01-01T00:00:00Z',
                });
            }
            if (path === '/api/plugin/me/account-summary') {
                summaryEntered();
                await summaryGate;
                return jsonResponse({ error: { code: 'unauthorized', message: 'x' } }, 401);
            }
            throw new Error('unexpected upstream ' + path);
        },
    });
    // 建会话 → 摘要 401 登记。
    await call(core.handlers.connect, postReq('/api/plugins/apercus-gateway/connect'));
    const summaryPromise = call(core.handlers.accountSummary, summaryReq());
    await summaryEnteredGate;
    holdSummary();
    await summaryPromise;
    // 会话过期；让 /connect/status 成为过期后的第一个请求，且它的结算复核
    // 读盘失败一次（记录会被放回，因此仍处于未兑现）。
    clock += 16 * 60 * 1000;
    failNextRead = true;
    const status = await call(core.handlers.connectStatus, connectStatusReq());
    assert.equal(status.statusCode, 200);
    assert.notEqual(status.json().status, 'authorized',
        '/connect/status 不得在失效未兑现时报 authorized（实得 '
        + JSON.stringify(status.json().status) + '）');
});

test('a logout starting during an in-flight invalidation clear reuses its result', async () => {
    // 失效清理在锁内清信封。若 logout 在这段异步清理期间开始，光等它结束还不够：
    // logout 会自己再清一次已经空了的信封，判不出 Custom 归属，报
    // custom_cleared=false，UI 随即强清用户自配的第三方 URL/模型。
    // 正确行为：沿用那次成功清理的结论，不再对空信封重判。
    const RECORD_A = {
        loginCredential: 'cred_a', key: 'k', username: 'alice',
        customKeys: [], authGeneration: GEN_A,
    };
    let clock = 1000000;
    let stored = RECORD_A;
    let holdClear;
    const clearGate = new Promise((resolve) => { holdClear = resolve; });
    let clearEntered;
    const clearEnteredGate = new Promise((resolve) => { clearEntered = resolve; });
    let clearCalls = 0;
    let releaseRemote;
    const remoteGate = new Promise((resolve) => { releaseRemote = resolve; });
    let remoteEntered;
    const remoteEnteredGate = new Promise((resolve) => { remoteEntered = resolve; });
    let holdSummary;
    const summaryGate = new Promise((resolve) => { holdSummary = resolve; });
    let summaryEntered;
    const summaryEnteredGate = new Promise((resolve) => { summaryEntered = resolve; });
    const core = createCore({
        now: () => clock,
        readBinding: async () => stored,
        readBindingState: async () => (stored
            ? { status: 'ok', record: stored }
            : { status: 'empty' }),
        clearBinding: async () => {
            clearCalls += 1;
            if (clearCalls === 1) {
                clearEntered();
                await clearGate;
                stored = null;
                return { envelope: true, custom: true };
            }
            // 第二次清：信封已空且 Custom 命名空间仍有条目 → 生产适配器报
            // customUncertain。这正是「对空信封重判」的后果。
            stored = null;
            return { envelope: true, custom: true, customUncertain: true };
        },
        fetchImpl: async (url) => {
            const path = new URL(url).pathname;
            if (path === '/api/connect/requests') {
                return jsonResponse({
                    request_ref: 'req_1',
                    polling_secret: 'ps_1',
                    authorize_url: 'https://gateway.apercus.ai/authorize?request=req_1',
                    expires_at: '2030-01-01T00:00:00Z',
                });
            }
            if (path === '/api/plugin/me/account-summary') {
                summaryEntered();
                await summaryGate;
                return jsonResponse({ error: { code: 'unauthorized', message: 'x' } }, 401);
            }
            if (path === '/api/plugin/logout') {
                // 远端撤销挂住：logout 会在这一处 await 让出，期间失效清理
                // 可能跑完并把 Map 条目删掉——这正是「等完再读 Map」漏掉它的
                // 时序。
                remoteEntered();
                await remoteGate;
                return statusResponse(204);
            }
            throw new Error('unexpected upstream ' + path);
        },
    });
    // 建会话 → 摘要 401 登记。
    await call(core.handlers.connect, postReq('/api/plugins/apercus-gateway/connect'));
    const summaryPromise = call(core.handlers.accountSummary, summaryReq());
    await summaryEnteredGate;
    holdSummary();
    await summaryPromise;
    // 会话过期，触发结算；它的 clearBinding 被挂住。
    clock += 16 * 60 * 1000;
    const statusPromise = call(core.handlers.status, makeReq({ root: '/u/alice' }, {
        url: '/api/plugins/apercus-gateway/status',
    }));
    await clearEnteredGate;
    // 清理进行中，logout 开始；它会先卡在远端撤销上。
    const logoutPromise = call(core.handlers.logout, postReq('/api/plugins/apercus-gateway/logout'));
    await remoteEnteredGate;
    // 先放行清理并等结算整条落定（此时 invalidationClearing 已被删除）。
    holdClear();
    await statusPromise;
    assert.equal(clearCalls, 1, '失效清理已完成');
    // 再放远端：logout 若在此时才去读 Map，就什么都看不到。
    releaseRemote();
    const logout = await logoutPromise;
    assert.equal(logout.statusCode, 200, 'logout 必须成功（实得 ' + logout.statusCode + '）');
    assert.equal(logout.json().custom_cleared, true,
        'logout 必须沿用成功清理的结论（实得 ' + JSON.stringify(logout.json()) + '）');
    assert.equal(clearCalls, 1, '不得对已空的信封再清一次（实得 ' + clearCalls + ' 次）');
});

test('a connect approved while logout is in flight must not write the new binding', async () => {
    // logout 一进来就同步 bump 世代。此刻才开始的新连接会话带的是**新**世代，
    // 写库时 epoch 比对自然通过——于是 logout 还在等远端撤销，新绑定的凭据
    // 已经落库。logout 随后照常报「已清」，用户以为退出成功，而 gateway 侧
    // 新凭据可用。
    const RECORD_A = {
        loginCredential: 'cred_a', key: 'k', username: 'alice',
        customKeys: [], authGeneration: GEN_A,
    };
    let clock = 1000000;
    let stored = RECORD_A;
    let writeCalls = 0;
    let releaseRemote;
    const remoteGate = new Promise((resolve) => { releaseRemote = resolve; });
    let remoteEntered;
    const remoteEnteredGate = new Promise((resolve) => { remoteEntered = resolve; });
    const core = createCore({
        now: () => clock,
        readBinding: async () => stored,
        readBindingState: async () => (stored
            ? { status: 'ok', record: stored }
            : { status: 'empty' }),
        clearBinding: async () => {
            stored = null;
            return { envelope: true, custom: true };
        },
        writeBinding: async () => {
            writeCalls += 1;
            stored = {
                loginCredential: 'cred_b', key: 'k2', username: 'bob',
                customKeys: [], authGeneration: GEN_B,
            };
            return true;
        },
        fetchImpl: async (url) => {
            const path = new URL(url).pathname;
            if (path === '/api/connect/requests') {
                return jsonResponse({
                    request_ref: 'req_1',
                    polling_secret: 'ps_1',
                    authorize_url: 'https://gateway.apercus.ai/authorize?request=req_1',
                    expires_at: '2030-01-01T00:00:00Z',
                });
            }
            if (path === '/api/connect/requests/poll') {
                return jsonResponse({
                    status: 'approved',
                    connect: { login_credential: 'cred_b', key: 'k2', username: 'bob' },
                });
            }
            if (path === '/api/plugin/logout') {
                remoteEntered();
                await remoteGate;
                return statusResponse(204);
            }
            throw new Error('unexpected upstream ' + path);
        },
    });
    // logout 开始并卡在远端撤销上。
    const logoutPromise = call(core.handlers.logout, postReq('/api/plugins/apercus-gateway/logout'));
    await remoteEnteredGate;
    // logout 在途期间发起一笔新连接。
    const started = await call(core.handlers.connect, postReq('/api/plugins/apercus-gateway/connect'));
    assert.equal(started.statusCode, 200);
    clock += 10000;
    const status = await call(core.handlers.connectStatus, connectStatusReq());
    assert.notEqual(status.json().status, 'authorized',
        'logout 在途期间不得把它报成 authorized（实得 '
        + JSON.stringify(status.json().status) + '）');
    assert.equal(writeCalls, 0,
        'logout 在途期间不得写入新绑定（实得 ' + writeCalls + ' 次）');
    releaseRemote();
    const logout = await logoutPromise;
    assert.equal(logout.statusCode, 200);
});

test('a connect must not place a session while a direct 401 clear is still running', async () => {
    // 摘要的**直接** 401（无在途连接，不进 deferred 表）会在锁内 bump 世代并
    // 清信封。若此刻 POST /connect 不等它，采到的是 bump 后的 epoch：所有检查
    // 都过，于是 200 pending 且会话落 Map；清理随后恢复执行，在锁内无条件删掉
    // 刚返回成功的那笔会话，下一次 /connect/status 不去网关就回 invalid，
    // 用户看到一个永远完不成的连接。
    const RECORD_A = {
        loginCredential: 'cred_a', key: 'k', username: 'alice',
        customKeys: [], authGeneration: GEN_A,
    };
    let stored = RECORD_A;
    let clearEntered;
    const clearEnteredGate = new Promise((resolve) => { clearEntered = resolve; });
    let releaseClear;
    const clearGate = new Promise((resolve) => { releaseClear = resolve; });
    let clearCalls = 0;
    let startCalls = 0;
    const core = createCore({
        now: () => 1000000,
        readBinding: async () => stored,
        readBindingState: async () => (stored
            ? { status: 'ok', record: stored }
            : { status: 'empty' }),
        clearBinding: async () => {
            clearCalls += 1;
            clearEntered();
            await clearGate;
            stored = null;
            return { envelope: true, custom: true };
        },
        fetchImpl: async (url) => {
            const path = new URL(url).pathname;
            if (path === '/api/plugin/me/account-summary') {
                return jsonResponse({ error: { code: 'unauthorized', message: 'x' } }, 401);
            }
            if (path === '/api/connect/requests') {
                startCalls += 1;
                return jsonResponse({
                    request_ref: 'req_1',
                    polling_secret: 'ps_1',
                    authorize_url: 'https://gateway.apercus.ai/authorize?request=req_1',
                    expires_at: '2030-01-01T00:00:00Z',
                });
            }
            throw new Error('unexpected upstream ' + path);
        },
    });
    // 摘要直接 401：无会话，所以走锁内清理，清信封这一步被挂住。
    const summaryPromise = call(core.handlers.accountSummary, summaryReq());
    await clearEnteredGate;
    // 清理进行中发起连接：它不得在上游 start 之后把会话放进 Map（清理会在
    // 恢复执行时把它删掉）。
    const connectPromise = call(core.handlers.connect, postReq('/api/plugins/apercus-gateway/connect'));
    // 让 connect 跑到锁前（或已经排在锁后）。
    await new Promise((resolve) => { setImmediate(resolve); });
    releaseClear();
    const [summary, connect] = await Promise.all([summaryPromise, connectPromise]);
    assert.equal(summary.statusCode, 409, '摘要仍按登录失效回答 (' + summary.statusCode + ')');
    assert.equal(clearCalls, 1, '只该清一次 (实得 ' + clearCalls + ')');
    assert.equal(startCalls, 1, '上游 start 只发一次 (实得 ' + startCalls + ')');
    // 无论 connect 回 200 还是 409，落库的会话都不许被随后的清理吞掉——
    // 这是本条的核心：报 200 就必须真有一个可轮询的会话。
    if (connect.statusCode === 200) {
        const polled = await call(core.handlers.connectStatus, connectStatusReq());
        assert.notEqual(polled.json().status, 'invalid',
            '返回过 200 的连接不得在下一次轮询就变成 invalid（实得 '
            + JSON.stringify(polled.json()) + '）');
    } else {
        assert.equal(connect.statusCode, 409,
            '未发起成功时按连接未完成回答 (实得 ' + connect.statusCode + ')');
    }
});

test('a settle owner must wait for the round a waiter started before sampling the epoch', async () => {
    // 首轮结算的发起者（owner）复核读盘失败 → 记录被放回。与它共用同一份
    // promise 的等待者醒来看到那条记录，接手第二轮并同步删掉它。owner 从
    // await 返回后若直接往下走，两笔 /connect 采到的 epoch 相差一轮清理的
    // bump：后落锁的那笔被判 epoch_changed → 409。网关侧那笔连接已经签发，
    // 用户却被告知连接失败。
    // 判据不需要猜唤醒顺序：只要门 2 挂住第二轮，就断言 owner 没走到上游。
    const RECORD_A = {
        loginCredential: 'cred_a', key: 'k', username: 'alice',
        customKeys: [], authGeneration: GEN_A,
    };
    let clock = 1000000;
    let stored = RECORD_A;
    let startCalls = 0;
    const gates = [];
    const core = createCore({
        now: () => clock,
        readBinding: async () => {
            if (gates.length === 0) return stored;
            const gate = gates.shift();
            gate.entered();
            await gate.wait;
            if (gate.fail) throw new Error('transient read failure');
            return stored;
        },
        clearBinding: async () => {
            stored = null;
            return { envelope: true, custom: true };
        },
        fetchImpl: async (url) => {
            const path = new URL(url).pathname;
            if (path === '/api/connect/requests') {
                startCalls += 1;
                return jsonResponse({
                    request_ref: 'req_' + startCalls,
                    polling_secret: 'ps_' + startCalls,
                    authorize_url: 'https://gateway.apercus.ai/authorize?request=req_' + startCalls,
                    expires_at: '2030-01-01T00:00:00Z',
                });
            }
            if (path === '/api/plugin/me/account-summary') {
                return jsonResponse({ error: { code: 'unauthorized', message: 'x' } }, 401);
            }
            throw new Error('unexpected upstream ' + path);
        },
    });
    // 建会话 → 摘要 401 在途登记（有会话时只登记，不清理）。
    await call(core.handlers.connect, postReq('/api/plugins/apercus-gateway/connect'));
    assert.equal(startCalls, 1);
    const summary = await call(core.handlers.accountSummary, summaryReq());
    assert.equal(summary.statusCode, 409, '在途 401 只登记 (' + summary.statusCode + ')');
    // 会话过期，让下一笔 /connect 的入口结算接手这条登记。
    clock += 16 * 60 * 1000;

    let enterA1; const a1 = new Promise((r) => { enterA1 = r; });
    let releaseA1; const waitA1 = new Promise((r) => { releaseA1 = r; });
    let enterB1; const b1 = new Promise((r) => { enterB1 = r; });
    let releaseB1; const waitB1 = new Promise((r) => { releaseB1 = r; });
    // 首轮：清理复核读失败（记录放回）——这一版只在锁内读一次，失败即返回
    // 'read_failed'，不再有第二次读。
    gates.push({ entered: enterA1, wait: waitA1, fail: true });
    // 第二轮（等待者接手）：它的清理复核读被门 2 挂住。
    gates.push({ entered: enterB1, wait: waitB1, fail: false });

    const aPromise = call(core.handlers.connect, postReq('/api/plugins/apercus-gateway/connect'));
    await a1;
    // owner 卡在首轮复核读上时，第二笔 /connect 进来等同一份 promise。
    const bPromise = call(core.handlers.connect, postReq('/api/plugins/apercus-gateway/connect'));
    releaseA1();
    // 等等待者接手第二轮并卡在门 2。
    await b1;
    // 门 2 期间：第二轮尚未 bump，owner 不得已经发出上游 start。
    assert.equal(startCalls, 1,
        '第二轮清理未落定前 owner 不得发上游 start（实得 ' + startCalls + ' 次）');
    releaseB1();
    const [aRes, bRes] = await Promise.all([aPromise, bPromise]);
    assert.equal(aRes.statusCode, 200,
        'owner 的连接不得因等待者接手的第二轮被判失败（实得 ' + aRes.statusCode
        + ' ' + aRes.body + '）');
    assert.equal(bRes.statusCode, 200,
        '等待者的连接必须成功（实得 ' + bRes.statusCode + ' ' + bRes.body + '）');
});

test('logout reuse tolerates a synchronously injected binding reader', async () => {
    // readBindingState 的注入面允许同步返回（生产适配器是 async，但适配器
    // 抽象没强制）。旧代码直接对返回值调 .catch：同步值没有 .catch，抛出的
    // TypeError 被外层 catch 吞成 {envelope:false,custom:false}，logout 于是
    // 既没复用成功清理的结论、也没走兜底清理，最终回 502 并把一次干净的
    // 退出报成失败。
    const RECORD_A = {
        loginCredential: 'cred_a', key: 'k', username: 'alice',
        customKeys: [], authGeneration: GEN_A,
    };
    let clock = 1000000;
    let stored = RECORD_A;
    let clearCalls = 0;
    let holdClear;
    const clearGate = new Promise((resolve) => { holdClear = resolve; });
    let clearEntered;
    const clearEnteredGate = new Promise((resolve) => { clearEntered = resolve; });
    let releaseRemote;
    const remoteGate = new Promise((resolve) => { releaseRemote = resolve; });
    let remoteEntered;
    const remoteEnteredGate = new Promise((resolve) => { remoteEntered = resolve; });
    let holdSummary;
    const summaryGate = new Promise((resolve) => { holdSummary = resolve; });
    let summaryEntered;
    const summaryEnteredGate = new Promise((resolve) => { summaryEntered = resolve; });
    const core = createCore({
        now: () => clock,
        readBinding: async () => stored,
        // 同步注入：不带 async，也不返回 Promise。
        readBindingState: () => (stored
            ? { status: 'ok', record: stored }
            : { status: 'empty' }),
        clearBinding: async () => {
            clearCalls += 1;
            if (clearCalls === 1) {
                clearEntered();
                await clearGate;
                stored = null;
                return { envelope: true, custom: true };
            }
            stored = null;
            return { envelope: true, custom: true, customUncertain: true };
        },
        fetchImpl: async (url) => {
            const path = new URL(url).pathname;
            if (path === '/api/connect/requests') {
                return jsonResponse({
                    request_ref: 'req_1',
                    polling_secret: 'ps_1',
                    authorize_url: 'https://gateway.apercus.ai/authorize?request=req_1',
                    expires_at: '2030-01-01T00:00:00Z',
                });
            }
            if (path === '/api/plugin/me/account-summary') {
                summaryEntered();
                await summaryGate;
                return jsonResponse({ error: { code: 'unauthorized', message: 'x' } }, 401);
            }
            if (path === '/api/plugin/logout') {
                remoteEntered();
                await remoteGate;
                return statusResponse(204);
            }
            throw new Error('unexpected upstream ' + path);
        },
    });
    await call(core.handlers.connect, postReq('/api/plugins/apercus-gateway/connect'));
    const summaryPromise = call(core.handlers.accountSummary, summaryReq());
    await summaryEnteredGate;
    holdSummary();
    await summaryPromise;
    clock += 16 * 60 * 1000;
    const statusPromise = call(core.handlers.status, makeReq({ root: '/u/alice' }, {
        url: '/api/plugins/apercus-gateway/status',
    }));
    await clearEnteredGate;
    const logoutPromise = call(core.handlers.logout, postReq('/api/plugins/apercus-gateway/logout'));
    await remoteEnteredGate;
    holdClear();
    await statusPromise;
    releaseRemote();
    const logout = await logoutPromise;
    assert.equal(logout.statusCode, 200,
        '同步读取器不得让 logout 变成失败（实得 ' + logout.statusCode + ' ' + logout.body + ')');
    assert.equal(logout.json().custom_cleared, true,
        '必须复用那次成功清理的结论（实得 ' + JSON.stringify(logout.json()) + '）');
    assert.equal(clearCalls, 1, '不得对已空信封再清（实得 ' + clearCalls + ' 次）');
});

test('persistent settle read failures must not hand the round back and forth forever', async () => {
    // 每轮结算失败都会把延迟失效放回。若两笔并发请求各自在等待对方轮次时
    // 无限接力，谁都返回不了——一次读盘持续失败就把两个请求永久挂住。
    // 判据：给足轮数后本次结算必须返回（不兑现），且两笔 /connect 都得到
    // 明确的失败回答，而不是挂起。
    const RECORD_A = {
        loginCredential: 'cred_a', key: 'k', username: 'alice',
        customKeys: [], authGeneration: GEN_A,
    };
    let clock = 1000000;
    let stored = RECORD_A;
    let readCalls = 0;
    let failing = false;
    const core = createCore({
        now: () => clock,
        // 建会话与登记阶段正常；进入结算后持续失败。
        readBinding: async () => {
            readCalls += 1;
            if (failing) throw new Error('read failure ' + readCalls);
            return stored;
        },
        readBindingState: async () => {
            readCalls += 1;
            if (failing) throw new Error('read failure ' + readCalls);
            return { status: 'ok', record: stored };
        },
        clearBinding: async () => ({ envelope: false, custom: false }),
        fetchImpl: async (url) => {
            const path = new URL(url).pathname;
            if (path === '/api/connect/requests') {
                return jsonResponse({
                    request_ref: 'req_1',
                    polling_secret: 'ps_1',
                    authorize_url: 'https://gateway.apercus.ai/authorize?request=req_1',
                    expires_at: '2030-01-01T00:00:00Z',
                });
            }
            if (path === '/api/plugin/me/account-summary') {
                return jsonResponse({ error: { code: 'unauthorized', message: 'x' } }, 401);
            }
            throw new Error('unexpected upstream ' + path);
        },
    });
    await call(core.handlers.connect, postReq('/api/plugins/apercus-gateway/connect'));
    await call(core.handlers.accountSummary, summaryReq());
    clock += 16 * 60 * 1000;
    // 从这一刻起读盘持续失败。
    failing = true;
    // 两笔并发：它们会互相接手对方的轮次。必须在有限步内返回。
    const [a, b] = await Promise.all([
        call(core.handlers.connect, postReq('/api/plugins/apercus-gateway/connect')),
        call(core.handlers.connect, postReq('/api/plugins/apercus-gateway/connect')),
    ]);
    assert.ok(a.statusCode >= 400, '读盘持续失败时必须明确失败而非挂起 (A ' + a.statusCode + ')');
    assert.ok(b.statusCode >= 400, '读盘持续失败时必须明确失败而非挂起 (B ' + b.statusCode + ')');
    // 接力轮数有上限：不封顶时两笔请求互相接手，读次数会一路涨上去。
    assert.ok(readCalls < 40, '接力轮数必须有上限（实得 ' + readCalls + ' 次读取）');
    // 读盘恢复后失效仍能被兑现（记录没被接力过程丢掉）。
    failing = false;
    const recovered = await call(core.handlers.status, makeReq({ root: '/u/alice' }, {
        url: '/api/plugins/apercus-gateway/status',
    }));
    assert.notEqual(recovered.json().state, 'authorized',
        '恢复后不得又把已撤销的凭据报成 authorized（实得 '
        + JSON.stringify(recovered.json().state) + '）');
});

test('a direct 401 whose locked re-read failed must be kept, not reported as binding_changed', async () => {
    // 摘要收到 401 之后，锁内复读暂时失败。旧代码把它当成「已重绑」，既不
    // 登记待结算也不设标记——读盘恢复后 /status 又把这条刚收到 401 的绑定
    // 报成 authorized，用户看到「已授权」而凭据早已作废。
    const RECORD_A = {
        loginCredential: 'cred_a', key: 'k', username: 'alice',
        customKeys: [], authGeneration: GEN_A,
    };
    let stored = RECORD_A;
    let failLockedRead = false;
    let readCalls = 0;
    const core = createCore({
        now: () => 1000000,
        readBinding: async () => {
            readCalls += 1;
            // 只让「锁内那次」失败：401 处理路径是第 2 次读（第 1 次是取凭据）。
            if (failLockedRead && readCalls >= 2) {
                failLockedRead = false;
                throw new Error('transient read failure');
            }
            return stored;
        },
        readBindingState: async () => {
            readCalls += 1;
            if (failLockedRead && readCalls >= 2) {
                failLockedRead = false;
                throw new Error('transient read failure');
            }
            return { status: 'ok', record: stored };
        },
        clearBinding: async () => {
            stored = null;
            return { envelope: true, custom: true };
        },
        fetchImpl: async (url) => {
            const path = new URL(url).pathname;
            if (path === '/api/plugin/me/account-summary') {
                return jsonResponse({ error: { code: 'unauthorized', message: 'x' } }, 401);
            }
            throw new Error('unexpected upstream ' + path);
        },
    });
    // 没有在途连接，所以 401 走锁内直接清理；只让那次复读失败。
    failLockedRead = true;
    const summary = await call(core.handlers.accountSummary, summaryReq());
    assert.equal(summary.statusCode, 409, '复读失败时按冲突回答 (' + summary.statusCode + ')');
    // 恢复读盘后 /status 不得报 authorized——这条 401 必须被保留下来。
    const status = await call(core.handlers.status, makeReq({ root: '/u/alice' }, {
        url: '/api/plugins/apercus-gateway/status',
    }));
    assert.equal(status.statusCode, 200);
    assert.notEqual(status.json().state, 'authorized',
        '锁内复读失败过的 401 不得在读盘恢复后消失（实得 '
        + JSON.stringify(status.json().state) + '）');
});

test('the connect in-flight marker must outlive the upstream start until the session is placed', async () => {
    // 上游 start 已返回 200（authorize_url 到手），会话还在等 root 锁放进去。
    // 这个空档里 connectStarting 若已被撤掉，401 会认为没有在途连接，直接走
    // 清理并排在占位之后：/connect 先回 200 pending，清理随后摘掉刚放的会话，
    // 首次轮询就回 invalid；同一空档里第二笔 /connect 还会重复发上游 start。
    // 构造：让一次直接 401 清理持住 root 锁（它的 clearBinding 挂住），此时发
    // /connect——它的上游 start 已完成，占位排在清理之后。
    const RECORD_A = {
        loginCredential: 'cred_a', key: 'k', username: 'alice',
        customKeys: [], authGeneration: GEN_A,
    };
    let stored = RECORD_A;
    let startCalls = 0;
    let clearEntered;
    const clearEnteredGate = new Promise((resolve) => { clearEntered = resolve; });
    let releaseClear;
    const clearGate = new Promise((resolve) => { releaseClear = resolve; });
    let clearCalls = 0;
    const core = createCore({
        now: () => 1000000,
        readBinding: async () => stored,
        readBindingState: async () => (stored
            ? { status: 'ok', record: stored }
            : { status: 'empty' }),
        clearBinding: async () => {
            clearCalls += 1;
            clearEntered();
            await clearGate;
            stored = null;
            return { envelope: true, custom: true };
        },
        fetchImpl: async (url) => {
            const path = new URL(url).pathname;
            if (path === '/api/plugin/me/account-summary') {
                return jsonResponse({ error: { code: 'unauthorized', message: 'x' } }, 401);
            }
            if (path === '/api/connect/requests') {
                startCalls += 1;
                return jsonResponse({
                    request_ref: 'req_' + startCalls,
                    polling_secret: 'ps_' + startCalls,
                    authorize_url: 'https://gateway.apercus.ai/authorize?request=req_' + startCalls,
                    expires_at: '2030-01-01T00:00:00Z',
                });
            }
            throw new Error('unexpected upstream ' + path);
        },
    });
    // 摘要直接 401：它的清理持住 root 锁。
    const summaryPromise = call(core.handlers.accountSummary, summaryReq());
    await clearEnteredGate;
    // 此刻发 /connect：上游 start 会完成，占位排在被占住的锁后面。
    const connectPromise = call(core.handlers.connect, postReq('/api/plugins/apercus-gateway/connect'));
    for (let i = 0; i < 100 && startCalls === 0; i += 1) {
        await new Promise((resolve) => { setImmediate(resolve); });
    }
    assert.equal(startCalls, 1, '上游 start 应已发出（实得 ' + startCalls + '）');
    // 让 start 之后的微任务都跑完：这正是旧代码撤掉 connectStarting 的时刻。
    for (let i = 0; i < 5; i += 1) await new Promise((resolve) => { setImmediate(resolve); });
    // 空档里再来一笔 /connect：必须看到在途 start，不得重复打上游。
    const secondConnect = call(core.handlers.connect, postReq('/api/plugins/apercus-gateway/connect'));
    for (let i = 0; i < 5; i += 1) await new Promise((resolve) => { setImmediate(resolve); });
    assert.equal(startCalls, 1,
        '占位未落定时第二笔 /connect 不得重复发上游 start（实得 ' + startCalls + ' 次）');
    releaseClear();
    const [summary, connect, second] = await Promise.all([summaryPromise, connectPromise, secondConnect]);
    assert.equal(summary.statusCode, 409, '摘要按冲突/失效回答 (' + summary.statusCode + ')');
    assert.equal(startCalls, 1, '全程只该发一次上游 start（实得 ' + startCalls + ' 次）');
    // 核心：报过 200 的会话不得在首次轮询就变 invalid。
    if (connect.statusCode === 200) {
        const polled = await call(core.handlers.connectStatus, connectStatusReq());
        assert.notEqual(polled.json().status, 'invalid',
            '返回过 200 的连接不得在下一次轮询就变成 invalid（实得 '
            + JSON.stringify(polled.json()) + '）');
    }
    assert.ok(second.statusCode === 200 || second.statusCode === 409,
        '第二笔 /connect 只能复用或明确失败 (' + second.statusCode + ')');
    void clearCalls;
});

test('a query-face 401 whose locked re-read failed must be kept, not silently dropped', async () => {
    // makeQueryHandler 是所有查询面（keys/models/balance/summary）的 401 入口。
    // invalidateLoginLocked 改成三态返回后，若这里仍按布尔用，'read_failed'
    // 是真值：既不登记待结算、也不报失效，这条 401 直接消失——读盘恢复后
    // /status 又把已废凭据报成 authorized。
    const RECORD_A = {
        loginCredential: 'cred_a', key: 'k', username: 'alice',
        customKeys: [], authGeneration: GEN_A,
    };
    let stored = RECORD_A;
    // 只让「锁内那次」失败：取凭据是第 1 次读，401 之后的锁内复读是第 2 次。
    let failOnCall = 0;
    let reads = 0;
    const readOnce = async () => {
        reads += 1;
        if (reads === failOnCall) throw new Error('transient read failure');
        return stored;
    };
    const core = createCore({
        now: () => 1000000,
        readBinding: readOnce,
        readBindingState: async () => {
            reads += 1;
            if (reads === failOnCall) throw new Error('transient read failure');
            return { status: 'ok', record: stored };
        },
        clearBinding: async () => {
            stored = null;
            return { envelope: true, custom: true };
        },
        fetchImpl: async (url) => {
            const path = new URL(url).pathname;
            if (path === '/api/plugin/me/keys') {
                return jsonResponse({ error: { code: 'unauthorized', message: 'x' } }, 401);
            }
            throw new Error('unexpected upstream ' + path);
        },
    });
    // 让 401 之后锁内那次复读失败。
    failOnCall = 2;
    const keys = await call(core.handlers.keys, makeReq({ root: '/u/alice' }, {
        url: '/api/plugins/apercus-gateway/keys',
    }));
    assert.equal(keys.statusCode, 409,
        '复读失败时按冲突回答（实得 ' + keys.statusCode + '）');
    // 读盘恢复后不得报 authorized：这条 401 必须被保留下来。
    const status = await call(core.handlers.status, makeReq({ root: '/u/alice' }, {
        url: '/api/plugins/apercus-gateway/status',
    }));
    assert.notEqual(status.json().state, 'authorized',
        '查询面 401 不得因一次复读失败而消失（实得 '
        + JSON.stringify(status.json().state) + '）');
});

test('a duplicate connect during an unreconciled invalidation reuses the live session', async () => {
    // 用户在授权页停留时又点了一次「连接 Apercus」。既有会话正是他要的那一个；
    // 此时若有一条旧绑定的失效待结算（因「有连接在途」无法兑现），入口把
    // 「未兑现」当致命错误，重复点击就会得到 409——一次假失败，而页面其实
    // 已经打开。入口必须先复用会话，再判未兑现。
    const RECORD_A = {
        loginCredential: 'cred_a', key: 'k', username: 'alice',
        customKeys: [], authGeneration: GEN_A,
    };
    let clock = 1000000;
    let stored = RECORD_A;
    let startCalls = 0;
    let summaryEntered;
    const summaryEnteredGate = new Promise((resolve) => { summaryEntered = resolve; });
    let holdSummary;
    const summaryGate = new Promise((resolve) => { holdSummary = resolve; });
    const core = createCore({
        now: () => clock,
        readBinding: async () => stored,
        readBindingState: async () => (stored
            ? { status: 'ok', record: stored }
            : { status: 'empty' }),
        clearBinding: async () => {
            stored = null;
            return { envelope: true, custom: true };
        },
        fetchImpl: async (url) => {
            const path = new URL(url).pathname;
            if (path === '/api/connect/requests') {
                startCalls += 1;
                return jsonResponse({
                    request_ref: 'req_' + startCalls,
                    polling_secret: 'ps_' + startCalls,
                    authorize_url: 'https://gateway.apercus.ai/authorize?request=req_' + startCalls,
                    expires_at: '2030-01-01T00:00:00Z',
                });
            }
            if (path === '/api/plugin/me/account-summary') {
                summaryEntered();
                await summaryGate;
                return jsonResponse({ error: { code: 'unauthorized', message: 'x' } }, 401);
            }
            throw new Error('unexpected upstream ' + path);
        },
    });
    // 先建一笔在途连接。
    const first = await call(core.handlers.connect, postReq('/api/plugins/apercus-gateway/connect'));
    assert.equal(first.statusCode, 200);
    const firstUrl = first.json().authorize_url;
    // 在途期间到达的摘要 401：只登记为待结算（不清理）。
    const summaryPromise = call(core.handlers.accountSummary, summaryReq());
    await summaryEnteredGate;
    holdSummary();
    const summary = await summaryPromise;
    assert.equal(summary.statusCode, 409, '在途 401 只登记（实得 ' + summary.statusCode + '）');
    assert.equal(stored && stored.loginCredential, 'cred_a', '登记期间不清理');
    // 用户重复点击「连接 Apercus」。会话还在，必须复用而不是 409。
    const dup = await call(core.handlers.connect, postReq('/api/plugins/apercus-gateway/connect'));
    assert.equal(dup.statusCode, 200,
        '重复点击应复用同一会话，实得 ' + dup.statusCode + ' ' + dup.body);
    assert.equal(dup.json().authorize_url, firstUrl, '必须复用同一 authorize_url');
    assert.equal(startCalls, 1, '不得重复发上游 start（实得 ' + startCalls + ' 次）');
});

test('a logout pending at /status time never answers authorized', async () => {
    // 退出流程已开始（epoch 已 bump），但清盘还排在 root 锁后面：此刻信封
    // 还在，/status 若按信封回答会把旧账号报成 authorized，UI 随即停止刷新
    // 并重新拉一遍查询面。必须按暂态 invalid 回答。
    const RECORD = {
        loginCredential: 'cred_a', key: 'k', username: 'alice',
        customKeys: [], authGeneration: GEN_A,
    };
    let releaseRemote;
    const remoteGate = new Promise((resolve) => { releaseRemote = resolve; });
    const core = createCore({
        readBinding: async () => RECORD,
        clearBinding: async () => ({ envelope: true, custom: true }),
        fetchImpl: async (url) => {
            if (url.endsWith('/logout')) {
                await remoteGate;
                return statusResponse(204);
            }
            return jsonResponse(validSummary());
        },
    });
    const logoutPromise = call(core.handlers.logout, postReq('/api/plugins/apercus-gateway/logout'));
    await tick();
    const status = await call(core.handlers.status, makeReq({ root: '/u/alice' }));
    assert.equal(status.json().state, 'invalid');
    assert.equal(status.json().reason, 'login_invalid_pending');
    assert.equal(Object.hasOwn(status.json(), 'username'), false);
    releaseRemote();
    await logoutPromise;
});

test('an empty envelope logout with uncertain custom ownership leaves no permanent marker', async () => {
    // 没登录可退 + Custom 归属未知：不能落永久 invalid（UI 会反复强清用户
    // 配置）。响应仍如实报 custom_cleared=false。
    const core = createCore({
        readBinding: async () => null,
        clearBinding: async () => ({ envelope: true, custom: true, customUncertain: true }),
        fetchImpl: async () => statusResponse(204),
    });
    const logout = await call(core.handlers.logout, postReq('/api/plugins/apercus-gateway/logout'));
    assert.equal(logout.statusCode, 200);
    assert.equal(logout.json().custom_cleared, false);
    const status = await call(core.handlers.status, makeReq({ root: '/u/alice' }));
    assert.equal(status.json().state, 'not_connected');
});

// 真实 secrets-binding 适配器 + 简化 ST SecretManager：logout 回归用。
// 条目数组模拟真实行为：delete(name,id) 删指定条目，删空后删命名空间，
// 无 active 时重新激活第一条；getAllSecrets 返回全部条目（含 inactive）。
function realBindingAdapter(store) {
    let nextCustomId = 100;
    class Manager {
        async readSecret(name) {
            const current = store[name];
            if (Array.isArray(current)) {
                const active = current.find((entry) => entry.active);
                return active ? active.value : '';
            }
            return Object.hasOwn(store, name) ? store[name] : null;
        }
        async writeSecret(name, value, label) {
            if (Array.isArray(store[name])) {
                for (const entry of store[name]) entry.active = false;
                nextCustomId += 1;
                store[name].push({ id: nextCustomId, value, label, active: true });
                return nextCustomId;
            }
            store[name] = value;
            return 1;
        }
        deleteSecret(name, id) {
            if (Array.isArray(store[name])) {
                const list = store[name];
                const index = id === undefined
                    ? list.findIndex((entry) => entry.active)
                    : list.findIndex((entry) => entry.id === id);
                if (index !== -1) list.splice(index, 1);
                if (list.length > 0 && !list.some((entry) => entry.active)) list[0].active = true;
                if (list.length === 0) delete store[name];
                return;
            }
            if (id === undefined || id === 'legacy') delete store[name];
        }
        getAllSecrets() {
            const snapshot = {};
            for (const [name, value] of Object.entries(store)) {
                snapshot[name] = Array.isArray(value)
                    ? value.map((entry) => ({ ...entry }))
                    : [{ id: 'legacy', value, label: 'legacy', active: true }];
            }
            return snapshot;
        }
    }
    return createSecretBindingAdapter({
        stRoot: 'irrelevant',
        secretManagerLoader: async () => Manager,
        settingsStateReader: async () => ({
            readable: true,
            customUrl: 'https://api.apercus.ai/v1',
            customModel: '',
            customPromptPostProcessing: 'NONE',
            postProcessingNone: true,
            customInjectionEmpty: true,
        }),
        settingsUrlClearer: async () => ({
            ok: true, changed: false, matched: false, readable: true,
        }),
    });
}

test('concurrent logouts with a user-owned Custom entry both report custom_cleared', async () => {
    // 两笔 logout 并发：先完成的那笔已清掉信封与插件自有 key，后进锁的那笔
    // 面对空信封 + 用户自己的 api_key_custom 条目。适配器对此保守报 uncertain，
    // 但同一 root 刚刚确认清干净，结论可复用；否则 UI 会强清用户的 URL/模型。
    const store = {
        apercus_gateway: JSON.stringify({
            version: 1, login_credential: 'cred', key: 'agw_key', username: 'alice',
        }),
        api_key_custom: [
            { id: 1, value: 'agw_key', label: 'Apercus', active: true },
            { id: 2, value: 'user-own-key', label: 'mine', active: false },
        ],
    };
    const adapter = realBindingAdapter(store);
    const core = createCore({
        readBinding: adapter.readBinding,
        readBindingState: adapter.readBindingState,
        clearBinding: adapter.clearBinding,
        fetchImpl: async (url) => (url.endsWith('/logout')
            ? statusResponse(204)
            : jsonResponse(validSummary())),
    });
    const path = '/api/plugins/apercus-gateway/logout';
    const [first, second] = await Promise.all([
        call(core.handlers.logout, postReq(path)),
        call(core.handlers.logout, postReq(path)),
    ]);
    for (const result of [first, second]) {
        assert.equal(result.statusCode, 200);
        assert.equal(result.json().custom_cleared, true,
            '并发 logout 不得让界面误清用户自己的 Custom 配置');
    }
    // 用户自己的条目必须保留。
    assert.deepEqual(store.api_key_custom.map((entry) => entry.value), ['user-own-key']);
});

test('a lone logout with an empty envelope and remaining Custom entries stays uncertain', async () => {
    // 没有任何在途/刚完成的清理可复用：空信封判不出 Custom 归属，必须保守
    // 报 custom_cleared=false，也不删用户条目。
    const store = {
        api_key_custom: [{ id: 1, value: 'user-own-key', label: 'mine', active: true }],
    };
    const adapter = realBindingAdapter(store);
    const core = createCore({
        readBinding: adapter.readBinding,
        readBindingState: adapter.readBindingState,
        clearBinding: adapter.clearBinding,
        fetchImpl: async () => statusResponse(204),
    });
    const logout = await call(core.handlers.logout, postReq('/api/plugins/apercus-gateway/logout'));
    assert.equal(logout.statusCode, 200);
    assert.equal(logout.json().custom_cleared, false);
    assert.equal(store.api_key_custom.length, 1);
});

test('a logout after a completed clean logout reuses the confirmed result', async () => {
    // 顺序两笔（不并发）：第一笔已清干净，信封为空、只剩用户自有 Custom 条目。
    // 第二笔若重新判归属同样会误报 custom_cleared=false，故复用已确认的结论。
    const store = {
        apercus_gateway: JSON.stringify({
            version: 1, login_credential: 'cred', key: 'agw_key', username: 'alice',
        }),
        api_key_custom: [
            { id: 1, value: 'agw_key', label: 'Apercus', active: true },
            { id: 2, value: 'user-own-key', label: 'mine', active: false },
        ],
    };
    const adapter = realBindingAdapter(store);
    const core = createCore({
        readBinding: adapter.readBinding,
        readBindingState: adapter.readBindingState,
        clearBinding: adapter.clearBinding,
        fetchImpl: async () => statusResponse(204),
    });
    const path = '/api/plugins/apercus-gateway/logout';
    const first = await call(core.handlers.logout, postReq(path));
    assert.equal(first.json().custom_cleared, true);
    const second = await call(core.handlers.logout, postReq(path));
    assert.equal(second.statusCode, 200);
    assert.equal(second.json().custom_cleared, true,
        '已完成一次干净清理后再退出，不得误报 custom_cleared=false');
    assert.deepEqual(store.api_key_custom.map((entry) => entry.value), ['user-own-key']);
});

test('a binding rewrite invalidates the confirmed clean conclusion', async () => {
    // 干净 logout 记下结论后，重新登录写入信封：旧结论不再代表当前绑定。
    // 之后信封被外部删除、Custom 源仍留条目时，必须回到保守判定，不能借旧
    // 结论报 custom_cleared=true（UI 会因此保留残留的插件 key）。
    const dirs = { root: '/u/alice' };
    const store = {
        apercus_gateway: JSON.stringify({
            version: 1, login_credential: 'cred', key: 'agw_key', username: 'alice',
            auth_generation: 'g1',
        }),
        api_key_custom: [
            { id: 1, value: 'agw_key', label: 'Apercus', active: true },
            { id: 2, value: 'user-own-key', label: 'mine', active: false },
        ],
    };
    const adapter = realBindingAdapter(store);
    const core = createCore({
        readBinding: adapter.readBinding,
        readBindingState: adapter.readBindingState,
        clearBinding: adapter.clearBinding,
        refreshKey: adapter.refreshKey,
        fetchImpl: async (url) => {
            if (url.endsWith('/logout')) return statusResponse(204);
            if (url.endsWith('/api/plugin/me/key')) {
                return jsonResponse({ key: 'agw_key_next', username: 'alice' });
            }
            return jsonResponse(validSummary());
        },
    });
    const logoutPath = '/api/plugins/apercus-gateway/logout';
    const first = await call(core.handlers.logout, postReq(logoutPath));
    assert.equal(first.json().custom_cleared, true);

    // 模拟另一客户端已写入的新绑定（这里只直接改存储；真实登录走 writeBinding，
    // 由后面的 /connect 用例覆盖）。
    store.apercus_gateway = JSON.stringify({
        version: 1, login_credential: 'cred2', key: 'agw_key2', username: 'alice',
        auth_generation: 'g2',
    });
    // /status 的机会式探活发现 key 变了 → refreshKey 重写信封（core 的信封写路径）。
    await call(core.handlers.status, makeReq(dirs));
    for (let index = 0; index < 10; index += 1) await tick();
    assert.equal(JSON.parse(store.apercus_gateway).key, 'agw_key_next', '探活必须已重写信封');

    // 信封被外部删除，Custom 源仍留条目。
    delete store.apercus_gateway;
    const second = await call(core.handlers.logout, postReq(logoutPath));
    assert.equal(second.statusCode, 200);
    assert.equal(second.json().custom_cleared, false,
        '重新写入绑定后不得复用旧的「已清干净」结论');
    assert.equal(store.api_key_custom.some((entry) => entry.value === 'user-own-key'), true);
});

test('a Custom-key write that rewrites the envelope invalidates the confirmed clean conclusion', async () => {
    // apply-model 会把 key 写进信封 custom_keys：这也是一次绑定写入，旧的
    // 「已确认清干净」结论必须作废，否则之后信封被删除时会误报 custom_cleared。
    const store = {
        apercus_gateway: JSON.stringify({
            version: 1, login_credential: 'cred', key: 'agw_key', username: 'alice',
            auth_generation: 'g1',
        }),
        api_key_custom: [
            { id: 1, value: 'agw_key', label: 'Apercus', active: true },
            { id: 2, value: 'user-own-key', label: 'mine', active: false },
        ],
    };
    const adapter = realBindingAdapter(store);
    const core = createCore({
        readBinding: adapter.readBinding,
        readBindingState: adapter.readBindingState,
        clearBinding: adapter.clearBinding,
        writeCustomSourceKey: adapter.writeCustomSourceKey,
        gatewayClient: {
            async startConnect() { return {}; },
            async pollConnect() { return {}; },
            async logout() { return {}; },
            async fetchKeys() { return { keys: [] }; },
            async fetchMeKey() { return { key: 'agw_key', username: 'alice' }; },
            async fetchModels() { return { items: [{ name: 'model-a', protocol_faces: ['chat'] }] }; },
            async fetchBalance() { return {}; },
        },
        fetchImpl: async () => statusResponse(204),
    });
    const logoutPath = '/api/plugins/apercus-gateway/logout';
    const first = await call(core.handlers.logout, postReq(logoutPath));
    assert.equal(first.json().custom_cleared, true);

    // 重新登录后的信封；Custom 源只剩用户自己的条目。
    store.apercus_gateway = JSON.stringify({
        version: 1, login_credential: 'cred2', key: 'agw_key2', username: 'alice',
        auth_generation: 'g2',
    });
    const applied = await call(core.handlers.applyModel, makeReq({ root: '/u/alice' }, {
        method: 'POST',
        url: '/api/plugins/apercus-gateway/apply-model',
        headers: { host: 'localhost', 'sec-fetch-site': 'same-origin' },
        body: JSON.stringify({ model: 'model-a', switchSource: true }),
    }));
    assert.equal(applied.statusCode, 200);
    assert.ok(JSON.parse(store.apercus_gateway).custom_keys.includes('agw_key2'),
        'apply-model 必须已把归属写进信封');

    delete store.apercus_gateway;
    const second = await call(core.handlers.logout, postReq(logoutPath));
    assert.equal(second.statusCode, 200);
    assert.equal(second.json().custom_cleared, false,
        'apply-model 重写信封后不得复用旧的「已清干净」结论');
    assert.equal(store.api_key_custom.some((entry) => entry.value === 'user-own-key'), true);
});

test('a connect approval that writes the binding invalidates the confirmed clean conclusion', async () => {
    // 真实登录走 writeBinding（/connect → /connect/status 领取），不是 refreshKey。
    const store = {
        apercus_gateway: JSON.stringify({
            version: 1, login_credential: 'cred', key: 'agw_key', username: 'alice',
            auth_generation: 'g1',
        }),
        api_key_custom: [
            { id: 1, value: 'agw_key', label: 'Apercus', active: true },
            { id: 2, value: 'user-own-key', label: 'mine', active: false },
        ],
    };
    const adapter = realBindingAdapter(store);
    let clock = 1000;
    const core = createCore({
        readBinding: adapter.readBinding,
        readBindingState: adapter.readBindingState,
        clearBinding: adapter.clearBinding,
        writeBinding: adapter.writeBinding,
        gatewayClient: {
            async startConnect() {
                return {
                    requestRef: 'ref-1',
                    pollingSecret: 'secret-1',
                    authorizeUrl: 'https://gateway.apercus.ai/portal/connect?request_ref=ref-1',
                    expiresAt: '2026-11-23T00:15:00Z',
                };
            },
            async pollConnect() {
                return {
                    status: 'approved',
                    connect: { loginCredential: 'cred2', key: 'agw_key2', username: 'alice' },
                };
            },
            async logout() { return { status: 'logged_out' }; },
            async fetchMeKey() { return { key: 'agw_key2', username: 'alice' }; },
            async fetchKeys() { return { keys: [] }; },
            async fetchModels() { return { items: [] }; },
            async fetchBalance() { return {}; },
        },
        now: () => clock,
        fetchImpl: async () => statusResponse(204),
    });
    const logoutPath = '/api/plugins/apercus-gateway/logout';
    const first = await call(core.handlers.logout, postReq(logoutPath));
    assert.equal(first.json().custom_cleared, true);

    const connect = await call(core.handlers.connect, postReq('/api/plugins/apercus-gateway/connect'));
    assert.equal(connect.statusCode, 200);
    clock += 5500;
    const polled = await call(core.handlers.connectStatus, makeReq({ root: '/u/alice' }, {
        url: '/api/plugins/apercus-gateway/connect/status',
        headers: { host: 'localhost', 'sec-fetch-site': 'same-origin' },
    }));
    assert.equal(polled.json().status, 'authorized');
    assert.equal(JSON.parse(store.apercus_gateway).key, 'agw_key2');

    delete store.apercus_gateway;
    const second = await call(core.handlers.logout, postReq(logoutPath));
    assert.equal(second.statusCode, 200);
    assert.equal(second.json().custom_cleared, false,
        '领取写库重写信封后不得复用旧的「已清干净」结论');
    assert.equal(store.api_key_custom.some((entry) => entry.value === 'user-own-key'), true);
});

test('a generation backfill that rewrites the envelope invalidates the confirmed clean conclusion', async () => {
    const store = {
        apercus_gateway: JSON.stringify({
            version: 1, login_credential: 'cred', key: 'agw_key', username: 'alice',
            auth_generation: 'g1',
        }),
        api_key_custom: [
            { id: 1, value: 'agw_key', label: 'Apercus', active: true },
            { id: 2, value: 'user-own-key', label: 'mine', active: false },
        ],
    };
    const adapter = realBindingAdapter(store);
    const core = createCore({
        readBinding: adapter.readBinding,
        readBindingState: adapter.readBindingState,
        clearBinding: adapter.clearBinding,
        backfillAuthGeneration: adapter.backfillAuthGeneration,
        fetchImpl: async (url) => (url.endsWith('/api/plugin/me/key')
            ? jsonResponse({ key: 'agw_key2', username: 'alice' })
            : statusResponse(204)),
    });
    const logoutPath = '/api/plugins/apercus-gateway/logout';
    const first = await call(core.handlers.logout, postReq(logoutPath));
    assert.equal(first.json().custom_cleared, true);

    // 另一个客户端写下的老信封：没有 auth_generation。
    store.apercus_gateway = JSON.stringify({
        version: 1, login_credential: 'cred2', key: 'agw_key2', username: 'alice',
    });
    await call(core.handlers.status, makeReq({ root: '/u/alice' }));
    for (let index = 0; index < 20; index += 1) await tick();
    assert.ok(JSON.parse(store.apercus_gateway).auth_generation,
        '/status 必须已回填代际并重写信封');

    delete store.apercus_gateway;
    const second = await call(core.handlers.logout, postReq(logoutPath));
    assert.equal(second.statusCode, 200);
    assert.equal(second.json().custom_cleared, false,
        '回填代际重写信封后不得复用旧的「已清干净」结论');
    assert.equal(store.api_key_custom.some((entry) => entry.value === 'user-own-key'), true);
});

test('logging out after a clean login invalidation answers not_connected', async () => {
    // 登录失效已把信封与插件自有 key 清干净（/status 为 invalid/login_invalidated）；
    // 用户随后主动点退出：复用清理结论，删除失效标记，/status 回到 not_connected，
    // 与普通干净退出同一结果。这是有意为之，不是回退。
    const store = {
        apercus_gateway: JSON.stringify({
            version: 1, login_credential: 'cred', key: 'agw_key', username: 'alice',
            auth_generation: 'g1',
        }),
        api_key_custom: [
            { id: 1, value: 'agw_key', label: 'Apercus', active: true },
            { id: 2, value: 'user-own-key', label: 'mine', active: false },
        ],
    };
    const adapter = realBindingAdapter(store);
    const core = createCore({
        readBinding: adapter.readBinding,
        readBindingState: adapter.readBindingState,
        clearBinding: adapter.clearBinding,
        fetchImpl: async (url) => {
            if (url.endsWith('/api/plugin/me/key')) return statusResponse(401);
            if (url.endsWith('/logout')) return statusResponse(204);
            return jsonResponse(validSummary());
        },
    });
    // /status 的探活拿到 401 → 登录失效清理。
    await call(core.handlers.status, makeReq({ root: '/u/alice' }));
    for (let index = 0; index < 20; index += 1) await tick();
    const invalid = await call(core.handlers.status, makeReq({ root: '/u/alice' }));
    assert.equal(invalid.json().state, 'invalid');
    assert.equal(invalid.json().reason, 'login_invalidated');

    const logout = await call(core.handlers.logout, postReq('/api/plugins/apercus-gateway/logout'));
    assert.equal(logout.statusCode, 200);
    assert.equal(logout.json().custom_cleared, true);

    const after = await call(core.handlers.status, makeReq({ root: '/u/alice' }));
    assert.equal(after.json().state, 'not_connected');
});

test('account-summary backfill refreshes an active relay mapping generation like /status', async () => {
    const active = 'a'.repeat(64);
    const baseUrl = RELAY_BASE_BY_FACE.responses;
    let record = {
        loginCredential: 'cred_a',
        key: 'agw_key_1',
        username: 'alice',
        customKeys: [],
        authGeneration: '',
        relayOwnership: {
            baseUrl,
            face: 'responses',
            active,
            pending: null,
            history: [],
        },
    };
    let mapping = {
        tokenHash: active,
        face: 'responses',
        baseUrl,
        loginCredential: 'cred_a',
        authGeneration: '',
    };
    const calls = { activateByHash: [], revoke: 0 };
    const core = createCore({
        readBinding: async () => (record ? { ...record } : null),
        backfillAuthGeneration: async () => {
            record = { ...record, authGeneration: GEN_A };
            return GEN_A;
        },
        readSettingsState: async () => ({
            readable: true,
            customUrl: baseUrl,
            customModel: 'gpt-x',
            postProcessingNone: true,
            customInjectionEmpty: true,
        }),
        inspectRelayActive: async () => ({ ok: true, consistent: true }),
        relayRuntime: {
            isListening: () => true,
            getUsableFaces: () => ['responses'],
            getOrigin: () => 'http://127.0.0.1:17861',
            baseUrlForFace: () => baseUrl,
            activate: () => false,
            getMappingInfo: () => mapping,
            activateByHash: (params) => {
                calls.activateByHash.push(params);
                mapping = { ...mapping, authGeneration: params.authGeneration };
                return true;
            },
            revokeRoot: () => { calls.revoke += 1; mapping = null; },
        },
        fetchImpl: async () => jsonResponse(validSummary()),
    });
    const result = await call(core.handlers.accountSummary, summaryReq());
    assert.equal(result.statusCode, 200);
    assert.equal(calls.activateByHash.length, 1);
    assert.equal(calls.activateByHash[0].tokenHash, active);
    assert.equal(calls.activateByHash[0].authGeneration, GEN_A);
    assert.equal(mapping && mapping.authGeneration, GEN_A);
    assert.equal(calls.revoke, 0);
});
