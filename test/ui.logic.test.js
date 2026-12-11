'use strict';

const { before, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

let L;

const PLUGIN_STATUS = {
    authAvailable: false,
    connected: false,
    code: 'pass_binding_unavailable',
    message: 'Pass 绑定接口尚未接通',
    protocols: { chat: false, anthropic: false, responses: false },
    state: 'not_connected',
    st_connection: { state: 'unknown' },
};

const BALANCE = {
    permanent_balance: '12.345678',
    debt: '0.000000',
    weekly_quota: '3.000000',
    weekly_quota_used: '0.500000',
    weekly_quota_remaining: '2.500000',
    quota_date: '2026-11-12',
    needs_refresh: false,
    wallet_source: 'pass',
    wallet_stale: false,
    observed_at: '2026-11-12T03:04:05Z',
};

function model(overrides = {}) {
    return {
        name: 'model-a',
        protocol_faces: ['chat'],
        modality: 'text',
        capabilities: '{"streaming":true}',
        ...overrides,
    };
}

before(async () => {
    L = await import(pathToFileURL(path.join(__dirname, '..', 'ui', 'logic.mjs')));
});

test('protocol selection: chat wins when both faces are present', () => {
    const item = L.normalizeModelItem(model({ protocol_faces: ['anthropic', 'chat'] }));
    assert.deepEqual(L.faceForModel(item), { face: 'chat', disabled: false, reason: null });
});

test('protocol selection: anthropic is disabled because no verified adapter exists', () => {
    const withCaps = L.faceForModel(model({ protocol_faces: ['anthropic'], capabilities: '{"tools":true}' }));
    assert.deepEqual(withCaps, { face: 'anthropic', disabled: true, reason: 'anthropic_adapter_unavailable' });

    const withoutCaps = L.faceForModel(model({ protocol_faces: ['anthropic'], capabilities: '' }));
    assert.deepEqual(withoutCaps, { face: 'anthropic', disabled: true, reason: 'anthropic_adapter_unavailable' });
});

test('protocol selection: responses-only, unknown, and malformed faces stay disabled', () => {
    const responses = L.faceForModel(model({ protocol_faces: ['responses'] }));
    assert.equal(responses.disabled, true);
    assert.equal(responses.reason, 'responses_not_enabled');

    const none = L.faceForModel(model({ protocol_faces: [] }));
    assert.equal(none.reason, 'face_not_enabled');

    const image = L.faceForModel(model({ protocol_faces: ['image'] }));
    assert.equal(image.reason, 'face_not_enabled');

    const unknownFace = L.classifyCatalog({ items: [model({ protocol_faces: ['unknown_face'] })] });
    assert.equal(unknownFace.items.length, 0);
    assert.equal(unknownFace.invalidCount, 1);

    assert.equal(L.faceForModel(null).reason, 'invalid_entry');
});

test('catalog: invalid envelopes and invalid entries are not invented', () => {
    assert.equal(L.classifyCatalog(null).ok, false);
    assert.equal(L.classifyCatalog({}).ok, false);
    assert.equal(L.classifyCatalog({ items: 'nope' }).ok, false);

    const catalog = L.classifyCatalog({
        items: [
            model(),
            model({ name: '' }),
            model({ name: 42 }),
            model({ modality: 'audio' }),
            model({ capabilities: null }),
            'not-an-object',
        ],
    });
    assert.equal(catalog.ok, true);
    assert.equal(catalog.items.length, 1);
    assert.equal(catalog.invalidCount, 5);
    assert.equal(catalog.items[0].name, 'model-a');
});

test('catalog: unknown fields are dropped and optional classification stays optional', () => {
    const catalog = L.classifyCatalog({
        items: [
            model({ classification_name: 'gallery', extra: 'must-not-survive' }),
            model({ name: 'model-b' }),
        ],
    });
    assert.equal(catalog.items[0].classification_name, 'gallery');
    assert.equal(Object.hasOwn(catalog.items[0], 'extra'), false);
    assert.equal(L.rowView(catalog.items[1], { ok: true, value: PLUGIN_STATUS }).classification, null);
});

test('remote strings remain data: HTML-looking model names are preserved unchanged', () => {
    const markup = '<b>model</b>';
    const normalized = L.normalizeModelItem(model({ name: markup }));
    assert.equal(normalized.name, markup);
    const view = L.rowView(normalized, { ok: true, value: PLUGIN_STATUS });
    assert.equal(view.name, markup);

    const withSpaces = L.normalizeModelItem(model({ name: '<img src=x onerror=alert(1)>' }));
    assert.equal(withSpaces.name, '<img src=x onerror=alert(1)>');
});

test('catalog: names follow the server limit, including spaces and 256-512 lengths', () => {
    const spaced = 'model with spaces';
    assert.equal(L.normalizeModelItem(model({ name: spaced })).name, spaced);

    for (const length of [256, 300, 512]) {
        const name = 'm'.repeat(length);
        assert.equal(L.normalizeModelItem(model({ name })).name, name);
    }
    assert.equal(L.normalizeModelItem(model({ name: 'm'.repeat(513) })), null);
});

test('status: contract booleans are strict and disconnected protocols are unusable', () => {
    const parsed = L.parseStatus(PLUGIN_STATUS);
    assert.equal(parsed.ok, true);
    assert.equal(L.canUseProtocol(parsed, 'chat'), false);
    assert.equal(L.canUseProtocol(parsed, 'anthropic'), false);
    assert.equal(L.canUseProtocol(parsed, 'responses'), false);
    assert.equal(L.canUseProtocol(parsed, null), false);

    assert.equal(L.parseStatus({ ...PLUGIN_STATUS, protocols: { chat: false, anthropic: false } }).ok, false);
    assert.equal(L.parseStatus({ ...PLUGIN_STATUS, connected: 'false' }).ok, false);
    assert.equal(L.parseStatus({ ...PLUGIN_STATUS, authAvailable: null }).ok, false);
});

test('status v3: four states, optional username, and st_connection are strict', () => {
    const authorized = L.parseStatus({
        ...PLUGIN_STATUS,
        state: 'authorized',
        username: 'alice',
        st_connection: { state: 'unknown' },
    });
    assert.equal(authorized.ok, true);
    assert.equal(authorized.value.state, 'authorized');
    assert.equal(authorized.value.username, 'alice');
    assert.equal(L.isAuthorized(authorized), true);

    for (const state of ['not_connected', 'pending', 'invalid']) {
        const parsed = L.parseStatus({ ...PLUGIN_STATUS, state });
        assert.equal(parsed.ok, true, state);
        assert.equal(L.isAuthorized(parsed), false, state);
    }

    assert.equal(L.parseStatus({ ...PLUGIN_STATUS, state: 'connected' }).ok, false);
    assert.equal(L.parseStatus({ ...PLUGIN_STATUS, state: undefined }).ok, false);
    assert.equal(L.parseStatus({ ...PLUGIN_STATUS, state: 'authorized', username: 42 }).ok, false);
    assert.equal(L.parseStatus({ ...PLUGIN_STATUS, state: 'invalid', reason: '' }).ok, false);
    assert.equal(L.parseStatus({ ...PLUGIN_STATUS, st_connection: null }).ok, false);
    assert.equal(L.parseStatus({ ...PLUGIN_STATUS, st_connection: { state: 'yes' } }).ok, false);
    // W1：connect_pending 可缺省（旧服务端=false），存在时必须是布尔。
    assert.equal(L.parseStatus({ ...PLUGIN_STATUS }).value.connect_pending, false);
    assert.equal(L.parseStatus({ ...PLUGIN_STATUS, state: 'authorized', connect_pending: true }).value.connect_pending, true);
    assert.equal(L.parseStatus({ ...PLUGIN_STATUS, connect_pending: 'true' }).ok, false);
    // W10：local_cleared 同口径，可缺省；只在 invalid/login_invalidated 时有意义。
    assert.equal(L.parseStatus({ ...PLUGIN_STATUS }).value.local_cleared, false);
    assert.equal(L.parseStatus({ ...PLUGIN_STATUS, state: 'invalid', local_cleared: true }).value.local_cleared, true);
    assert.equal(L.parseStatus({ ...PLUGIN_STATUS, local_cleared: 'yes' }).ok, false);
    assert.equal(L.parseStatus({ ...PLUGIN_STATUS }).value.custom_cleared, false);
    assert.equal(L.parseStatus({ ...PLUGIN_STATUS, state: 'invalid', custom_cleared: true }).value.custom_cleared, true);
    assert.equal(L.parseStatus({ ...PLUGIN_STATUS, custom_cleared: 'yes' }).ok, false);
    assert.equal(L.parseStatus({ ...PLUGIN_STATUS, connected: false, authAvailable: false }).ok, true);
    assert.equal(L.isAuthorized({ ok: false }), false);
});

test('connect status parser accepts exactly four states and a valid username', () => {
    for (const status of ['connecting', 'pending', 'authorized', 'invalid']) {
        const parsed = L.parseConnectStatus({ status });
        assert.equal(parsed.ok, true, status);
        assert.equal(parsed.value.status, status);
        assert.equal(parsed.value.username, null);
    }
    const withName = L.parseConnectStatus({ status: 'authorized', username: 'alice' });
    assert.equal(withName.ok, true);
    assert.equal(withName.value.username, 'alice');

    assert.equal(L.parseConnectStatus({ status: 'bound' }).ok, false);
    assert.equal(L.parseConnectStatus({ status: 'authorized', username: '' }).ok, false);
    assert.equal(L.parseConnectStatus({ status: 'authorized', username: 7 }).ok, false);
    assert.equal(L.parseConnectStatus(null).ok, false);
});

test('gateway authorize URLs require https, the fixed host, no credentials, and the default port', () => {
    assert.equal(L.isGatewayAuthorizeUrl('https://gateway.apercus.ai/portal/connect?request_ref=x'), true);
    assert.equal(L.isGatewayAuthorizeUrl('https://gateway.apercus.ai:443/authorize'), true);
    for (const url of [
        'http://gateway.apercus.ai/authorize',
        'https://api.apercus.ai/authorize',
        'https://gateway.apercus.ai.evil.example/authorize',
        'https://evil.example/gateway.apercus.ai',
        'https://user:pass@gateway.apercus.ai/authorize',
        'https://gateway.apercus.ai:8443/authorize',
        'not a url',
        '',
    ]) {
        assert.equal(L.isGatewayAuthorizeUrl(url), false, url);
    }
});

test('balance: needs_refresh is highlighted and never merged into a single usable number', () => {
    const parsed = L.parseBalance({ ...BALANCE, needs_refresh: true });
    assert.equal(parsed.ok, true);
    const view = L.balanceRows(parsed.value);
    assert.equal(view.warning !== null, true);
    assert.deepEqual(view.rows.map(row => row.key), ['weekly_quota_remaining', 'permanent_balance', 'debt']);
    assert.equal(view.rows[0].value, '2.500000');
    assert.equal(view.rows[1].value, '12.345678');
    assert.equal(view.rows[2].value, '0.000000');
    assert.equal(view.rows.some(row => row.label.includes('合计') || row.label.includes('总')), false);

    const fresh = L.balanceRows(L.parseBalance(BALANCE).value);
    assert.equal(fresh.warning, null);
    assert.equal(fresh.rows[0].value, BALANCE.weekly_quota_remaining);
});

test('balance: invalid or non-fixed decimals are rejected instead of coerced', () => {
    assert.equal(L.isBalanceDecimal('1'), false);
    assert.equal(L.isBalanceDecimal('-1.000000'), false);
    assert.equal(L.isBalanceDecimal('1.2'), false);
    assert.equal(L.isBalanceDecimal(1.2), false);
    assert.equal(L.isBalanceDecimal('1.000000'), true);

    assert.equal(L.parseBalance({ ...BALANCE, debt: '1' }).ok, false);
    assert.equal(L.parseBalance({ ...BALANCE, weekly_quota_remaining: undefined }).ok, false);
    assert.equal(L.parseBalance({ ...BALANCE, needs_refresh: 'false' }).ok, false);
    assert.equal(L.parseBalance({ ...BALANCE, wallet_source: 'legacy' }).ok, false);
    assert.equal(L.parseBalance({ ...BALANCE, wallet_stale: 'false' }).ok, false);
    assert.equal(L.parseBalance({ ...BALANCE, observed_at: '2026-11-12 03:04:05' }).ok, false);
    assert.equal(L.parseBalance({ ...BALANCE, quota_date: '2026-13-40' }).ok, false);
});

test('balance: wallet_stale shows the live quota tier and defers remaining to the portal', () => {
    const parsed = L.parseBalance({ ...BALANCE, wallet_stale: true });
    assert.equal(parsed.ok, true);
    const view = L.balanceRows(parsed.value);
    // 档位（生效权益）是实时值，可以展示；剩余/余额/欠额不推算。
    assert.deepEqual(view.rows.map(row => row.key), ['weekly_quota', 'wallet_detail']);
    assert.equal(view.rows[0].value, BALANCE.weekly_quota);
    assert.equal(view.rows[1].value, '请到门户查看');
    assert.equal(view.quotaDate, '未知');
    assert.equal(view.portalLink, L.PORTAL_BILLING_URL);
    assert.match(view.warning, /门户/);

    // stale 优先于 needs_refresh：两个标志同时为真时仍按 pass 账权处理。
    const both = L.parseBalance({ ...BALANCE, wallet_stale: true, needs_refresh: true });
    assert.equal(both.ok, true);
    const bothView = L.balanceRows(both.value);
    assert.equal(bothView.rows[0].key, 'weekly_quota');
    assert.equal(bothView.quotaDate, '未知');
    assert.equal(bothView.portalLink, L.PORTAL_BILLING_URL);

    // 非 stale 快照不出现门户入口，也不出现档位行。
    const fresh = L.balanceRows(L.parseBalance(BALANCE).value);
    assert.equal(fresh.portalLink, null);
    assert.equal(fresh.rows.some(row => row.key === 'weekly_quota'), false);
});

test('balance: null quota_date is accepted and rendered as unset', () => {
    const parsed = L.parseBalance({ ...BALANCE, quota_date: null });
    assert.equal(parsed.ok, true);
    const view = L.balanceRows(parsed.value);
    assert.equal(view.quotaDate, null);
});

test('row view: current server state (all protocols false) disables every row', () => {
    const offline = L.parseStatus(PLUGIN_STATUS);
    const chat = L.rowView(model(), offline);
    assert.equal(chat.disabled, true);
    assert.equal(chat.reason, 'protocol_not_connected');

    const anthropic = L.rowView(model({ protocol_faces: ['anthropic'] }), offline);
    assert.equal(anthropic.disabled, true);
    assert.equal(anthropic.reason, 'anthropic_adapter_unavailable');

    const responses = L.rowView(model({ protocol_faces: ['responses'] }), offline);
    assert.equal(responses.disabled, true);
    assert.equal(responses.reason, 'responses_not_enabled');
});

test('row view: a live chat protocol still reports no adapter, not a fake connection', () => {
    const live = L.parseStatus({
        ...PLUGIN_STATUS,
        connected: true,
        protocols: { chat: true, anthropic: true, responses: true },
    });
    const chat = L.rowView(model(), live);
    assert.equal(chat.disabled, true);
    assert.equal(chat.reason, 'adapter_unavailable');

    const both = L.rowView(model({ protocol_faces: ['anthropic', 'chat'] }), live);
    assert.equal(both.face, 'chat');
    assert.equal(both.disabled, true);
    assert.equal(both.reason, 'adapter_unavailable');

    const anthropic = L.rowView(model({ protocol_faces: ['anthropic'] }), live);
    assert.equal(anthropic.disabled, true);
    assert.equal(anthropic.reason, 'anthropic_adapter_unavailable');
});

test('row view: unusable status wins and no catalog row can become enabled', () => {
    const view = L.rowView(model(), { ok: false, reason: 'status_invalid' });
    assert.equal(view.disabled, true);
    assert.equal(view.reason, 'status_unavailable');

    const catalog = L.classifyCatalog({
        items: [
            model(),
            model({ name: 'model-anthropic', protocol_faces: ['anthropic'] }),
            model({ name: 'model-responses', protocol_faces: ['responses'] }),
        ],
    });
    for (const item of catalog.items) {
        assert.equal(L.rowView(item, { ok: true, value: PLUGIN_STATUS }).disabled, true);
    }
});

test('UI source keeps remote data as text and persists no credentials', () => {
    const uiSource = fs.readFileSync(path.join(__dirname, '..', 'ui', 'index.js'), 'utf8');
    assert.equal(/innerHTML|insertAdjacentHTML|outerHTML/.test(uiSource), false);
    assert.equal(/localStorage|sessionStorage/.test(uiSource), false);
    assert.match(uiSource, /\.textContent/);
    assert.match(uiSource, /ctx\.getRequestHeaders/);
    assert.equal(/Authorization|Bearer/.test(uiSource), false);
    assert.equal(/credentials\s*:/.test(uiSource), false);
    // B3 文案可以提到服务端写入 api_key_custom，但 UI 自身绝不写 secret 或 key。
    assert.equal(/api_key_custom\s*=/.test(uiSource), false);
    assert.equal(/settings\.api_key/.test(uiSource), false);
    assert.equal(/writeSecret|readSecret/.test(uiSource), false);
});

test('version declarations only claim source-checked SillyTavern 1.17.0 (U9)', () => {
    for (const file of ['index.js', 'logic.mjs']) {
        const source = fs.readFileSync(path.join(__dirname, '..', 'ui', file), 'utf8');
        assert.equal(source.includes('1.16.0'), false, file);
        assert.match(source, /1\.17\.0/, file);
        assert.equal(/已验收|验收通过|supports 1\.19|支持 1\.19/.test(source), false, file);
    }
});

// ---------- 账户摘要（v1.79）：解析、格式化、代际判据 ----------

const SUMMARY = {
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

const GEN = 'a'.repeat(32);

test('parseAccountSummaryEnvelope accepts the thirteen-key shape', () => {
    const parsed = L.parseAccountSummaryEnvelope({ generation: GEN, summary: SUMMARY });
    assert.equal(parsed.ok, true);
    assert.equal(parsed.value.generation, GEN);
    assert.equal(parsed.value.summary.total_remaining, 9000000);
    assert.equal(parsed.value.summary.plan_total, null);
});

test('parseAccountSummaryEnvelope rejects each contract violation', () => {
    const bad = [
        ['空代际', { generation: '', summary: SUMMARY }, 'summary_generation_invalid'],
        ['缺代际', { summary: SUMMARY }, 'summary_generation_invalid'],
        ['非对象', 'nope', 'summary_envelope_invalid'],
        ['缺 summary', { generation: GEN }, 'summary_invalid'],
        ['字符串金额', { generation: GEN, summary: { ...SUMMARY, paid_balance: '1.000000' } }, 'summary_paid_balance_invalid'],
        ['负值', { generation: GEN, summary: { ...SUMMARY, debt: -1 } }, 'summary_debt_invalid'],
        ['小数', { generation: GEN, summary: { ...SUMMARY, reserved: 1.5 } }, 'summary_reserved_invalid'],
        ['超安全整数', { generation: GEN, summary: { ...SUMMARY, issuable: Number.MAX_SAFE_INTEGER + 1 } }, 'summary_issuable_invalid'],
        ['plan 缺一项', { generation: GEN, summary: { ...SUMMARY, plan_total: 100 } }, 'summary_plan_partial'],
        ['plan_expires_at 为 0', {
            generation: GEN,
            summary: {
                ...SUMMARY,
                plan_total: 100, plan_weekly_used: 0,
                plan_weekly_remaining: 100, plan_expires_at: 0,
            },
        }, 'summary_plan_expires_at_invalid'],
        ['observed_at 为 0', { generation: GEN, summary: { ...SUMMARY, observed_at: 0 } }, 'summary_observed_at_invalid'],
    ];
    for (const [name, payload, reason] of bad) {
        const parsed = L.parseAccountSummaryEnvelope(payload);
        assert.equal(parsed.ok, false, name);
        assert.equal(parsed.reason, reason, name);
    }
});

test('formatMicroAmount is exact six-decimal integer division', () => {
    assert.equal(L.formatMicroAmount(0), '0.000000');
    assert.equal(L.formatMicroAmount(1), '0.000001');
    assert.equal(L.formatMicroAmount(9000000), '9.000000');
    assert.equal(L.formatMicroAmount(123456789), '123.456789');
    // 大数不经浮点：取安全整数上限，仍逐位精确（超过 2^53-1 的输入必须拒绝，
    // 因为那时 JS 已经丢精度，格式化只是把错误数字印得更整齐）。
    assert.equal(L.formatMicroAmount(Number.MAX_SAFE_INTEGER), '9007199254.740991');
    assert.equal(L.formatMicroAmount(Number.MAX_SAFE_INTEGER + 1), null);
    assert.equal(L.formatMicroAmount(-1), null);
    assert.equal(L.formatMicroAmount(1.5), null);
    assert.equal(L.formatMicroAmount('1'), null);
});

test('accountSummaryRows shows debt zero explicitly and handles the no-plan case', () => {
    const noPlan = L.accountSummaryRows({ ...SUMMARY });
    assert.equal(noPlan.hasPlan, false);
    const debtRow = noPlan.rows.find((row) => row.key === 'debt');
    assert.equal(debtRow.value, '0.000000', 'debt=0 显式显示 0，不隐藏');
    assert.ok(noPlan.rows.some((row) => row.key === 'plan' && row.value === '无套餐'));

    const withPlan = L.accountSummaryRows({
        ...SUMMARY,
        plan_total: 5000000,
        plan_weekly_used: 1000000,
        plan_weekly_remaining: 4000000,
        plan_expires_at: 1767340800,
    });
    assert.equal(withPlan.hasPlan, true);
    const weekly = withPlan.rows.find((row) => row.key === 'plan_weekly');
    assert.equal(weekly.value, '4.000000 / 5.000000');
    const expires = withPlan.rows.find((row) => row.key === 'plan_expires_at');
    assert.equal(expires.value, '2026-01-02');
});

test('summaryGenerationMatches requires all three to be the same non-empty value', () => {
    const GEN_B = 'b'.repeat(32);
    assert.equal(L.summaryGenerationMatches(GEN, GEN, GEN), true);
    // 任一为空 → 不匹配（空值只用于兼容解析，绝不参与渲染）。
    assert.equal(L.summaryGenerationMatches('', GEN, GEN), false);
    assert.equal(L.summaryGenerationMatches(GEN, '', GEN), false);
    assert.equal(L.summaryGenerationMatches(GEN, GEN, ''), false);
    // 三路两两不等的三种组合必须各自被测到，否则「只比两路」的退化会溜过去
    // （实测过：只比 response/status 时，旧版这组断言全绿）。
    // ① 响应 == 状态，但发起时记录的不是同一个：响应晚于重绑到达，(B, B, A)。
    assert.equal(L.summaryGenerationMatches(GEN_B, GEN_B, GEN), false);
    // ② 响应 == 发起时，但期间 /status 已换代：(A, B, A)。
    assert.equal(L.summaryGenerationMatches(GEN, GEN_B, GEN), false);
    // ③ 状态 == 发起时，但响应来自另一次绑定：(B, A, A)。
    assert.equal(L.summaryGenerationMatches(GEN_B, GEN, GEN), false);
});

test('parseStatus carries auth_generation and tolerates its absence', () => {
    const withGen = L.parseStatus({ ...PLUGIN_STATUS, auth_generation: GEN });
    assert.equal(withGen.ok, true);
    assert.equal(withGen.value.auth_generation, GEN);

    const legacy = L.parseStatus({ ...PLUGIN_STATUS });
    assert.equal(legacy.ok, true);
    assert.equal(legacy.value.auth_generation, '', '老网关缺该字段 → 空串');

    const bad = L.parseStatus({ ...PLUGIN_STATUS, auth_generation: 42 });
    assert.equal(bad.ok, false);
    assert.equal(bad.reason, 'status_generation_invalid');
});
