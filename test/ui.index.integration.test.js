'use strict';

// ui/index.js 的轻量集成测试（评审 J）：不引入 jsdom，用纯对象 DOM/ctx/fetch
// stub 驱动真实模块。ui/index.js 是 ESM 且依赖 ST 的 extensions.js，测试在
// 导入前把两处 import 替换为：全局 stub getContext + 绝对路径 logic.mjs，
// 再通过 data: URL 动态导入；模块末尾追加内部函数导出（仅测试用）。
//
// 覆盖：活动设置优先级、两次调用顺序、F1 自动重分层、三道闸与旧键清理、
// 守卫首次 toast、max_tokens 一键应用、生成失败无回退名单。

const { after, before, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const ROUTE = '/api/plugins/apercus-gateway';
const PLAN_TEXT = '{"sections":["开场","收束"],"layers":{"0":"structural","1":"content","2":"structural"}}';
// 尾部两个条目都标内容层：往它们中间插一个启用中的新条目，新条目按位置拿到
// content，结构层指纹（只哈希启用中的结构层条目）不变。
const PLAN_TEXT_CONTENT_TAIL = '{"sections":["开场","收束"],"layers":{"0":"structural","1":"content","2":"content"}}';

// 在 chatHistory 前面插一个启用中的新条目。
function insertEnabledNoteEntry() {
    ctx.chatCompletionSettings.prompts.push({
        identifier: 'note', name: 'Note', role: 'system', content: 'note-content',
    });
    const order = ctx.chatCompletionSettings.prompt_order[0].order;
    order.splice(2, 0, { identifier: 'note', enabled: true });
}

// 「插入之后结构层指纹不变」要满足：插入点后面的条目要么已关闭、要么被标成
// 内容层——否则它们被顶到没有标注的位置上，按默认的 structural 入指纹，指纹
// 就变了，旧逻辑也拦得住。这里关掉末尾的 chatHistory，配合上面两条都标内容层
// 的 PLAN_TEXT_CONTENT_TAIL，新条目插进来指纹恰好不变。
function makeInsertionInvisibleToFingerprint() {
    ctx.chatCompletionSettings.prompt_order[0].order[2].enabled = false;
}

let mod = null;
let ctx = null;
let toastr = null;
let planCalls = [];
let planQueue = [];
let planSignals = [];
let memoryCalls = [];
let memoryQueue = [];
let metadataCalls = [];
let applyCalls = [];
let relaySyncCalls = [];
let releaseCalls = [];
let queryFixtures = null;
// 宿主窗口的监听器：focus 回调需要能被测试主动触发（真实浏览器由用户切窗触发）。
let windowListeners = { focus: [] };
let saveCount = 0;
let saveEvents = [];
let saveFail = false;
let statusCalls = 0;
let keysCalls = 0;
let modelsCalls = 0;
let modelHealthCalls = 0;
let balanceCalls = 0;
let summaryCalls = 0;
let connectStatusCalls = 0;
let connectStatusQueue = [];
let fetchEvents = [];
let chatFetchCalls = [];
let chatFetchHandler = null;
let openCalls = [];
let orderLog = [];
let logoutCalls = 0;
let selectedName = 'Preset A';
let savedPreset = null;
globalThis.__AG_TEST_SYNC_MES__ = () => {};
globalThis.__AG_TEST_PROMPT_TYPES__ = { IN_CHAT: 0, BEFORE_AFTER: 1, NONE: -1 };
globalThis.__AG_TEST_PROMPT_ROLES__ = { SYSTEM: 0, USER: 1, ASSISTANT: 2 };
globalThis.__AG_TEST_HIDE_RANGE__ = async () => {};
let defaultNativeSave = null;
let LOCAL_TOKENIZER = null;
let testTokenizerEngine = null;

// ---------- 最小 DOM stub ----------

function makeClassList(el) {
    return {
        add(...names) { for (const name of names) el._classes.add(name); },
        remove(...names) { for (const name of names) el._classes.delete(name); },
        contains(name) { return el._classes.has(name); },
        toggle(name, force) {
            const next = force === undefined ? !el._classes.has(name) : !!force;
            if (next) el._classes.add(name); else el._classes.delete(name);
            return next;
        },
    };
}

function makeElement(tag) {
    const el = {
        tagName: String(tag).toUpperCase(),
        _classes: new Set(),
        children: [],
        listeners: Object.create(null),
        attributes: Object.create(null),
        parentElement: null,
        className: '',
        textContent: '',
        id: '',
        title: '',
        type: '',
        value: '',
        checked: false,
        hidden: false,
        disabled: false,
        open: false,
        style: {},
        setAttribute(name, value) { this.attributes[name] = String(value); },
        getAttribute(name) { return Object.hasOwn(this.attributes, name) ? this.attributes[name] : null; },
        append(...nodes) { for (const node of nodes) this.appendChild(node); },
        appendChild(node) { this.children.push(node); node.parentElement = this; return node; },
        removeChild(node) {
            const index = this.children.indexOf(node);
            if (index >= 0) this.children.splice(index, 1);
            node.parentElement = null;
            return node;
        },
        insertBefore(node, reference) {
            const index = reference ? this.children.indexOf(reference) : -1;
            this.children.splice(index < 0 ? this.children.length : index, 0, node);
            node.parentElement = this;
            return node;
        },
        get firstChild() { return this.children[0] || null; },
        contains(node) {
            let current = node;
            while (current) {
                if (current === this) return true;
                current = current.parentElement;
            }
            return false;
        },
        addEventListener(type, handler) {
            if (!this.listeners[type]) this.listeners[type] = [];
            this.listeners[type].push(handler);
        },
        removeEventListener() {},
        click() {
            const event = {
                target: this,
                defaultPrevented: false,
                propagationStopped: false,
                preventDefault() { this.defaultPrevented = true; },
                stopPropagation() { this.propagationStopped = true; },
            };
            for (const handler of this.listeners.click || []) handler(event);
            return event;
        },
        querySelector() { return null; },
        scrollIntoView() {},
        focus() {},
        showModal() { this.open = true; },
        close() { this.open = false; },
    };
    el.classList = makeClassList(el);
    return el;
}

function installDom() {
    const body = makeElement('body');
    const settingsRoot = makeElement('div');
    const outerDrawer = makeElement('div');
    outerDrawer.id = 'rm_extensions_block';
    const mutationObservers = [];
    globalThis.MutationObserver = class {
        constructor(callback) {
            this.callback = callback;
            this.target = null;
            this.options = null;
            mutationObservers.push(this);
        }
        observe(target, options) {
            this.target = target;
            this.options = options;
        }
        disconnect() {}
    };
    // ST 原生 Custom 面板的两个展示控件（W5 同步目标）。
    const nativeInputs = {
        custom_api_url_text: makeElement('input'),
        custom_model_id: makeElement('input'),
        send_textarea: makeElement('textarea'),
    };
    const documentStub = {
        readyState: 'loading',
        body,
        nativeInputs,
        outerDrawer,
        mutationObservers,
        listeners: Object.create(null),
        createElement(tag) { return makeElement(tag); },
        getElementById(id) {
            if (id === 'extensions_settings' || id === 'extensions_settings2') return settingsRoot;
            if (id === 'rm_extensions_block') return outerDrawer;
            if (Object.hasOwn(nativeInputs, id)) return nativeInputs[id];
            return null;
        },
        querySelector() { return null; },
        addEventListener(type, handler, capture) {
            if (!this.listeners[type]) this.listeners[type] = [];
            this.listeners[type].push({ handler, capture: !!capture });
        },
        removeEventListener(type, handler, capture) {
            const list = this.listeners[type];
            if (!Array.isArray(list)) return;
            const index = list.findIndex((entry) => entry.handler === handler && entry.capture === !!capture);
            if (index >= 0) list.splice(index, 1);
        },
    };
    globalThis.document = documentStub;
    return documentStub;
}

function installWindow() {
    windowListeners = { focus: [] };
    toastr = {
        info(message, title, options) { toastr.messages.push({ kind: 'info', message, title, options }); },
        success(message, title, options) { toastr.messages.push({ kind: 'success', message, title, options }); },
        warning(message, title, options) { toastr.messages.push({ kind: 'warning', message, title, options }); },
        error(message, title, options) { toastr.messages.push({ kind: 'error', message, title, options }); },
        messages: [],
    };
    globalThis.window = {
        innerHeight: 720,
        setTimeout: globalThis.setTimeout,
        clearTimeout: globalThis.clearTimeout,
        setInterval: (handler, ms) => {
            const id = setInterval(handler, ms);
            if (typeof id.unref === 'function') id.unref();
            return id;
        },
        clearInterval: globalThis.clearInterval,
        addEventListener(type, handler, capture) {
            if (type === 'focus' && typeof handler === 'function') {
                windowListeners.focus.push(handler);
                return;
            }
            if (!windowListeners[type]) windowListeners[type] = [];
            windowListeners[type].push({ handler, capture: !!capture });
        },
        removeEventListener(type, handler, capture) {
            const list = windowListeners[type];
            if (!Array.isArray(list)) return;
            const index = list.findIndex((entry) => entry.handler === handler && entry.capture === !!capture);
            if (index >= 0) list.splice(index, 1);
        },
        open(url) {
            openCalls.push(url);
            return {
                opener: null,
                location: { href: '' },
                close() { this.closed = true; },
            };
        },
        toastr,
    };
}

// ---------- fetch / ctx stubs ----------

function jsonResponse(status, payload) {
    return {
        ok: status >= 200 && status < 300,
        status,
        text: async () => JSON.stringify(payload),
    };
}

function statusPayload() {
    return {
        authAvailable: false,
        connected: false,
        code: 'authorized',
        message: '已授权（已授权不等于已连接）。',
        protocols: { chat: false, anthropic: false, responses: false },
        state: 'authorized',
        username: 'alice',
        // 账号代际：默认给一个非空值，让摘要路径可走通；需要测「无代际」的用例
        // 自己覆盖 status fixture。
        auth_generation: TEST_GENERATION_A,
        connect_pending: false,
        st_connection: { state: 'unknown' },
    };
}

function relayStatus(faces, listening = true) {
    return {
        ...statusPayload(),
        relay: { base_url: 'http://127.0.0.1:17861', faces, listening },
    };
}

function withPreparedSettingsSnapshot(body) {
    if (!body || typeof body !== 'object' || body.status !== 'prepared') return body;
    if (Object.hasOwn(body, 'settings_snapshot')) return body;
    if (queryFixtures.applySettingsSnapshot) {
        return { ...body, settings_snapshot: queryFixtures.applySettingsSnapshot };
    }
    const settings = ctx && ctx.chatCompletionSettings ? ctx.chatCompletionSettings : {};
    return {
        ...body,
        settings_snapshot: {
            custom_url: typeof settings.custom_url === 'string' ? settings.custom_url : '',
            custom_model: typeof settings.custom_model === 'string' ? settings.custom_model : '',
        },
    };
}

const RESPONSES_RELAY_BASE = 'http://127.0.0.1:17861/responses/v1';
const ANTHROPIC_RELAY_BASE = 'http://127.0.0.1:17861/anthropic/v1';

// 摘要面的两个代际常量：A 是默认绑定，B 模拟「另一个标签用同名账号重绑」。
const TEST_GENERATION_A = 'a'.repeat(32);
const TEST_GENERATION_B = 'b'.repeat(32);

function summaryPayload(generation) {
    return {
        generation: generation || TEST_GENERATION_A,
        summary: {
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
        },
    };
}

function defaultQueryFixtures() {
    return {
        status: statusPayload(),
        keys: {
            keys: [{ id: 'default', name: '默认 key', masked: '****7x2a', status: 'enabled' }],
        },
        models: {
            items: [
                { name: 'model-a', protocol_faces: ['chat'] },
                { name: 'model-b', protocol_faces: ['responses'] },
            ],
        },
        modelHealth: {
            items: [
                {
                    name: 'model-a',
                    success_rate: '0.98',
                    sample_count: 42,
                    ttft_ms_p50: 850,
                    tps_p50: 42.5,
                    last_observed_at: '2026-12-15T08:09:10Z',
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
        },
        balance: {
            permanent_balance: '1.000000',
            debt: '0.000000',
            weekly_quota: '5.000000',
            weekly_quota_used: '2.500000',
            weekly_quota_remaining: '2.500000',
            quota_date: '2026-11-23',
            needs_refresh: false,
            wallet_source: 'pass',
            wallet_stale: false,
            observed_at: '2026-11-23T00:00:00Z',
            penalty_input_threshold: '1000',
            penalty_multiplier: '1000',
        },
        summary: summaryPayload(),
        summaryStatus: 200,
        apply: { status: 'applied', model: 'model-a' },
        applyStatus: 200,
        logout: { status: 'logged_out', remote_revoked: true, local_cleared: true },
        logoutStatus: 200,
        connect: { status: 'pending', authorize_url: 'https://gateway.apercus.ai/portal/connect' },
        connectStatusValue: { status: 'pending' },
    };
}

function jsonError(status, code, message) {
    return jsonResponse(status, { error: { code, message } });
}

async function fetchImpl(url, options) {
    const target = String(url);
    if (target === `${ROUTE}/status`) {
        statusCalls += 1;
        fetchEvents.push('/status');
        if (queryFixtures.statusFail) {
            return jsonError(queryFixtures.statusFail, 'upstream_unavailable', 'status failed');
        }
        if (queryFixtures.statusDeferred) {
            const deferred = queryFixtures.statusDeferred.shift();
            if (deferred) {
                await deferred.promise;
                return jsonResponse(200, deferred.value || queryFixtures.status || statusPayload());
            }
        }
        return jsonResponse(200, queryFixtures.status || statusPayload());
    }
    if (target === `${ROUTE}/connect`) {
        orderLog.push('/connect');
        fetchEvents.push('/connect');
        return jsonResponse(queryFixtures.connectStatus === undefined ? 200 : queryFixtures.connectStatus,
            queryFixtures.connect || { status: 'pending', authorize_url: 'https://gateway.apercus.ai/portal/connect' });
    }
    if (target === `${ROUTE}/connect/status`) {
        connectStatusCalls += 1;
        fetchEvents.push('/connect/status');
        if (queryFixtures.connectStatusMaxCalls
            && connectStatusCalls > queryFixtures.connectStatusMaxCalls) {
            throw new Error('connect_status_runaway');
        }
        if (queryFixtures.connectStatusDeferred) {
            const deferred = queryFixtures.connectStatusDeferred.shift();
            if (deferred) {
                await deferred.promise;
                return jsonResponse(200, deferred.value || { status: 'pending' });
            }
        }
        if (queryFixtures.connectStatusStatus) {
            return jsonError(queryFixtures.connectStatusStatus, 'unknown_connector_state', 'unauthorized');
        }
        const next = connectStatusQueue.shift();
        if (next) return jsonResponse(200, next);
        return jsonResponse(200, queryFixtures.connectStatusValue || { status: 'pending' });
    }
    if (target === `${ROUTE}/keys`) {
        keysCalls += 1;
        fetchEvents.push('/keys');
        if (queryFixtures.keysDeferred) {
            const deferred = queryFixtures.keysDeferred.shift();
            if (deferred) {
                await deferred.promise;
                return jsonResponse(200, deferred.value);
            }
        }
        return jsonResponse(200, queryFixtures.keys);
    }
    if (target === `${ROUTE}/models`) {
        modelsCalls += 1;
        fetchEvents.push('/models');
        if (queryFixtures.modelsFail) {
            return jsonError(queryFixtures.modelsFail, 'upstream_unavailable', 'models failed');
        }
        if (queryFixtures.modelsDeferred) {
            const deferred = queryFixtures.modelsDeferred.shift();
            if (deferred) {
                await deferred.promise;
                return jsonResponse(200, deferred.value);
            }
        }
        return jsonResponse(200, queryFixtures.models);
    }
    if (target === `${ROUTE}/model-health`) {
        modelHealthCalls += 1;
        fetchEvents.push('/model-health');
        if (queryFixtures.modelHealthDeferred) {
            const deferred = queryFixtures.modelHealthDeferred.shift();
            if (deferred) {
                await deferred.promise;
                return jsonResponse(deferred.status || 200, deferred.value || queryFixtures.modelHealth);
            }
        }
        if (queryFixtures.modelHealthError) {
            return jsonError(queryFixtures.modelHealthError.status || 502,
                queryFixtures.modelHealthError.code || 'upstream_unavailable',
                queryFixtures.modelHealthError.message || '模型表现失败');
        }
        return jsonResponse(200, queryFixtures.modelHealth);
    }
    if (target === `${ROUTE}/balance`) {
        balanceCalls += 1;
        fetchEvents.push('/balance');
        if (queryFixtures.balanceDeferred) await queryFixtures.balanceDeferred;
        if (queryFixtures.balanceError) {
            return jsonError(queryFixtures.balanceError.status || 502, queryFixtures.balanceError.code || 'upstream_unavailable', queryFixtures.balanceError.message || '额度失败');
        }
        return jsonResponse(200, queryFixtures.balance);
    }
    if (target === `${ROUTE}/account-summary`) {
        summaryCalls += 1;
        fetchEvents.push('/account-summary');
        if (queryFixtures.summaryDeferred) await queryFixtures.summaryDeferred;
        if (queryFixtures.summaryGateQueue && queryFixtures.summaryGateQueue.length > 0) {
            await queryFixtures.summaryGateQueue.shift().promise;
        }
        const status = queryFixtures.summaryStatus === undefined ? 200 : queryFixtures.summaryStatus;
        if (status !== 200) {
            return jsonResponse(status, queryFixtures.summary || {
                error: { code: 'quota_unavailable', message: '额度服务暂不可用' },
            });
        }
        return jsonResponse(200, queryFixtures.summary || summaryPayload());
    }
    if (target === `${ROUTE}/apply-model`) {
        orderLog.push('/apply-model');
        if (queryFixtures.applyNetworkError) {
            throw new TypeError('network down');
        }
        const requested = JSON.parse(options.body);
        applyCalls.push(requested);
        // I3：测试可在响应前挂起（模拟“等待服务端期间用户切预设”）。
        // W4：多次 apply 需要各自闸门时用队列，先发者可以后回。
        if (queryFixtures.applyGateQueue && queryFixtures.applyGateQueue.length > 0) {
            await queryFixtures.applyGateQueue.shift().promise;
        } else if (queryFixtures.applyDeferred) await queryFixtures.applyDeferred;
        if (typeof queryFixtures.applyHandler === 'function') {
            const handled = queryFixtures.applyHandler(requested, applyCalls.length);
            if (handled) {
                return jsonResponse(handled.status || 200, withPreparedSettingsSnapshot(handled.body));
            }
        }
        let responseBody = queryFixtures.apply;
        if (queryFixtures.applyStatus === 200 && responseBody
            && responseBody.status === 'prepared'
            && typeof requested.attempt_id === 'string') {
            responseBody = { ...responseBody, attempt_id: requested.attempt_id };
        }
        return jsonResponse(queryFixtures.applyStatus, withPreparedSettingsSnapshot(responseBody));
    }
    if (target === `${ROUTE}/relay-sync`) {
        orderLog.push('/relay-sync');
        fetchEvents.push('/relay-sync');
        if (queryFixtures.relaySyncNetworkError) throw new TypeError('network down');
        if (queryFixtures.relaySyncDeferred) await queryFixtures.relaySyncDeferred;
        relaySyncCalls.push(options.body ? JSON.parse(options.body) : null);
        return jsonResponse(queryFixtures.relaySyncStatus || 200,
            queryFixtures.relaySync || {
                status: 'synced',
                face: 'responses',
                base_url: 'http://127.0.0.1:17861/responses/v1',
            });
    }
    if (target === `${ROUTE}/release-custom-key`) {
        orderLog.push('/release-start');
        if (queryFixtures.releaseDeferred) await queryFixtures.releaseDeferred;
        releaseCalls.push(JSON.parse(options.body));
        orderLog.push('/release-done');
        if (queryFixtures.releaseQueue && queryFixtures.releaseQueue.length > 0) {
            const next = queryFixtures.releaseQueue.shift();
            return jsonResponse(next.status || 200, next.body);
        }
        return jsonResponse(queryFixtures.releaseStatus || 200, queryFixtures.release || { cleared: true });
    }
    if (target === `${ROUTE}/logout`) {
        logoutCalls += 1;
        return jsonResponse(queryFixtures.logoutStatus, queryFixtures.logout);
    }
    if (target === `${ROUTE}/plan`) {
        planCalls.push(JSON.parse(options.body));
        planSignals.push(options && options.signal ? options.signal : null);
        // 不设超时的用例在此挂起响应，模拟“请求一直在等”。
        if (queryFixtures.planDeferred) await queryFixtures.planDeferred;
        const next = planQueue.shift();
        if (!next) {
            return jsonResponse(500, { error: { code: 'no_plan_script', message: '测试未预置 plan 响应' } });
        }
        if (next.deferred) await next.deferred;
        if (next.fail) {
            return jsonResponse(next.status || 502, {
                error: { code: next.code || 'upstream_unavailable', message: next.message || '失败' },
            });
        }
        return jsonResponse(200, { text: next.text });
    }
    if (target === `${ROUTE}/memory/metadata`) {
        // The metadata route's request is recorded; the response only carries a
        // fresh integrity slug (the server-side behavior is covered separately).
        metadataCalls.push({
            body: JSON.parse(options.body),
            signal: options && options.signal ? options.signal : undefined,
        });
        if (queryFixtures.metadataDeferred) await queryFixtures.metadataDeferred;
        if (typeof queryFixtures.metadataHandler === 'function') {
            return queryFixtures.metadataHandler(metadataCalls[metadataCalls.length - 1], metadataCalls.length);
        }
        return jsonResponse(200, {
            ok: true,
            integrity: `00000000-0000-4000-8000-${String(metadataCalls.length).padStart(12, '0')}`,
        });
    }
    if (target === `${ROUTE}/memory/count` || target === `${ROUTE}/memory/chat`) {
        memoryCalls.push({
            path: target.slice(ROUTE.length),
            body: JSON.parse(options.body),
            signal: options && options.signal ? options.signal : undefined,
        });
        // 不设超时的用例在此挂起响应，模拟“请求一直在等”。
        if (queryFixtures.memoryDeferred) await queryFixtures.memoryDeferred;
        const next = memoryQueue.shift();
        if (!next) {
            return jsonResponse(500, { error: { code: 'no_memory_script', message: '测试未预置 memory 响应' } });
        }
        if (next.fail) {
            return jsonResponse(next.status || 502, {
                error: { code: next.code || 'upstream_unavailable', message: next.message || '失败' },
            });
        }
        return jsonResponse(200, next.payload);
    }
    if (target === '/api/backends/chat-completions/generate') {
        chatFetchCalls.push({
            url: target,
            method: options && options.method,
            body: options && typeof options.body === 'string' ? options.body : null,
        });
        if (typeof chatFetchHandler === 'function') return chatFetchHandler(target, options);
        throw new Error(`unexpected chat generate fetch: ${target}`);
    }
    throw new Error(`unexpected fetch: ${target}`);
}

function makePreset() {
    return {
        prompts: [
            { identifier: 'main', name: 'Main', role: 'system', content: 'main-content' },
            { identifier: 'style', name: 'Style', role: 'system', content: 'style-content' },
            { identifier: 'chatHistory', name: 'Chat History', marker: true },
        ],
        prompt_order: [{
            character_id: 100001,
            order: [
                { identifier: 'main', enabled: true },
                { identifier: 'style', enabled: true },
                { identifier: 'chatHistory', enabled: true },
            ],
        }],
    };
}

function makeSettings() {
    return {
        chat_completion_source: 'custom',
        custom_url: 'https://api.apercus.ai/v1',
        custom_model: 'model-a',
        openai_max_tokens: 100,
        custom_include_body: '',
        ...makePreset(),
    };
}

function makeCtx() {
    const listeners = Object.create(null);
    const context = {
        event_types: {
            PRESET_CHANGED: 'preset_changed',
            OAI_PRESET_CHANGED_BEFORE: 'oai_preset_changed_before',
            CHAT_COMPLETION_SETTINGS_READY: 'chat_completion_settings_ready',
            GENERATE_AFTER_DATA: 'generate_after_data',
            ONLINE_STATUS_CHANGED: 'online_status_changed',
            SETTINGS_UPDATED: 'settings_updated',
            // 记忆面板与长期状态面板订阅的事件：登记后测试可以显式触发。
            MESSAGE_SENT: 'message_sent',
            MESSAGE_RECEIVED: 'message_received',
            CHAT_CHANGED: 'chat_changed',
            CHAT_LOADED: 'chat_loaded',
            GENERATION_ENDED: 'generation_ended',
            // 记忆 runtime 订阅的其余事件：真实 ST 1.17.0 都有，stub 也补齐。
            STREAM_TOKEN_RECEIVED: 'stream_token_received',
            CHARACTER_MESSAGE_RENDERED: 'character_message_rendered',
            MESSAGE_DELETED: 'message_deleted',
            GENERATION_STARTED: 'generation_started',
            GENERATION_STOPPED: 'generation_stopped',
            GROUP_WRAPPER_FINISHED: 'group_wrapper_finished',
            CHAT_COMPLETION_PROMPT_READY: 'chat_completion_prompt_ready',
            GENERATE_AFTER_COMBINE_PROMPTS: 'generate_after_combine_prompts',
        },
        eventSource: {
            on(event, handler) {
                if (!listeners[event]) listeners[event] = [];
                listeners[event].push(handler);
            },
            makeFirst(event, handler) {
                if (!listeners[event]) listeners[event] = [];
                const index = listeners[event].indexOf(handler);
                if (index >= 0) listeners[event].splice(index, 1);
                listeners[event].unshift(handler);
            },
        },
        extensionPrompts: {},
        chatCompletionSettings: makeSettings(),
        extensionSettings: {},
        chat: [],
        maxContext: 4096,
        getTokenCountAsync: async (text) => (typeof text === 'string' ? text.length : 0),
        getPresetManager() {
            return {
                getSelectedPresetName() { return selectedName; },
                getCompletionPresetByName() { return savedPreset; },
            };
        },
        getRequestHeaders() { return { 'X-Test': '1' }; },
        saveSettingsDebounced() { saveCount += 1; },
        chatId: 'chat-test',
        groupId: null,
        chatMetadata: undefined,
        saveMetadata: async () => {},
        saveChat: async () => {},
        setExtensionPrompt(key, value, position, depth, scan, role) {
            context.extensionPrompts[key] = {
                value: String(value),
                position,
                depth,
                scan,
                role,
            };
        },
        _listeners: listeners,
    };
    // ST 1.17.0 getContext()（st-context.js:135、218）：eventTypes 是正式名，
    // event_types 是标了 deprecated 的兼容别名，两个都给。
    context.eventTypes = context.event_types;
    return context;
}

// ---------- 模块载入 ----------

let moduleInstance = 0;

async function loadUiModule() {
    moduleInstance += 1;
    // Normalize line endings before exact-anchor replacements; the repo checkout
    // is CRLF on Windows while the transform strings use LF.
    const source = fs.readFileSync(path.join(__dirname, '..', 'ui', 'index.js'), 'utf8')
        .replace(/\r\n/g, '\n');
    const logicUrl = pathToFileURL(path.join(__dirname, '..', 'ui', 'logic.mjs')).href;
    const panelLogicUrl = pathToFileURL(path.join(__dirname, '..', 'ui', 'memory', 'panel-logic.mjs')).href;
    const statePanelUrl = pathToFileURL(path.join(__dirname, '..', 'ui', 'state-panel.mjs')).href;
    const requestHooksUrl = pathToFileURL(path.join(__dirname, '..', 'ui', 'memory', 'request-hooks.mjs')).href;
    const stateStoreUrl = pathToFileURL(path.join(__dirname, '..', 'ui', 'memory', 'state-store.mjs')).href;
    const stAdapterUrl = pathToFileURL(path.join(__dirname, '..', 'ui', 'memory', 'st-adapter.mjs')).href;
    const featureUrl = pathToFileURL(path.join(__dirname, '..', 'ui', 'memory', 'feature.mjs')).href;
    const metadataWriterUrl = pathToFileURL(path.join(__dirname, '..', 'ui', 'memory', 'metadata-writer.mjs')).href;
    const profilePanelUrl = pathToFileURL(path.join(__dirname, '..', 'ui', 'profile-panel.mjs')).href;
    const profileUrl = pathToFileURL(path.join(__dirname, '..', 'ui', 'memory', 'profile.mjs')).href;
    const lastRequestUrl = pathToFileURL(path.join(__dirname, '..', 'ui', 'token', 'last-request.mjs')).href;
    const contextMeterUrl = pathToFileURL(path.join(__dirname, '..', 'ui', 'token', 'context-meter.mjs')).href;
    const fetchObserverUrl = pathToFileURL(path.join(__dirname, '..', 'ui', 'token', 'fetch-observer.mjs')).href;
    const stateInjectionUrl = pathToFileURL(path.join(__dirname, '..', 'ui', 'memory', 'state-injection.mjs')).href;
    const importLine = "import { getContext } from '../../../extensions.js';";
    const logicLine = "import * as L from './logic.mjs';";
    const panelLogicLine = "import * as MP from './memory/panel-logic.mjs';";
    const statePanelLine = "import { createStatePanel } from './state-panel.mjs';";
    const requestHooksLine = "import { createMemoryRequestHooks } from './memory/request-hooks.mjs';";
    const stateStoreLine = "import { readRequestTokenBudget } from './memory/state-store.mjs';";
    const stAdapterLine = "import { createStAdapter } from './memory/st-adapter.mjs';";
    const featureLine = "import { createMemoryFeature } from './memory/feature.mjs';";
    const metadataWriterLine = "import { createMetadataWriter } from './memory/metadata-writer.mjs';";
    const profilePanelLine = "import { createProfilePanel } from './profile-panel.mjs';";
    const profileLine = "import { readProfile } from './memory/profile.mjs';";
    const lastRequestLine = "import { createLastRequestStore } from './token/last-request.mjs';";
    const contextMeterLine = "import { createContextMeter } from './token/context-meter.mjs';";
    const fetchObserverLine = "import { createFetchObserver } from './token/fetch-observer.mjs';";
    const stateInjectionLine = "import { buildStateBlocks } from './memory/state-injection.mjs';";
    const saveLine = "import { saveSettings as nativeSaveSettings } from '../../../../script.js';";
    const scriptExtraLine = [
        'import {',
        '    syncMesToSwipe as nativeSyncMesToSwipe,',
        '    extension_prompt_types as nativePromptTypes,',
        '    extension_prompt_roles as nativePromptRoles,',
        "} from '../../../../script.js';",
    ].join('\n');
    const chatsLine = "import { hideChatMessageRange as nativeHideChatMessageRange } from '../../../../scripts/chats.js';";
    assert.equal(source.includes(importLine), true, 'getContext import line changed');
    assert.equal(source.includes(logicLine), true, 'logic import line changed');
    assert.equal(source.includes(panelLogicLine), true, 'panel-logic import line changed');
    assert.equal(source.includes(statePanelLine), true, 'state-panel import line changed');
    assert.equal(source.includes(requestHooksLine), true, 'request-hooks import line changed');
    assert.equal(source.includes(stateStoreLine), true, 'state-store import line changed');
    assert.equal(source.includes(stAdapterLine), true, 'st-adapter import line changed');
    assert.equal(source.includes(featureLine), true, 'feature import line changed');
    assert.equal(source.includes(metadataWriterLine), true, 'metadata-writer import line changed');
    assert.equal(source.includes(profilePanelLine), true, 'profile-panel import line changed');
    assert.equal(source.includes(profileLine), true, 'profile import line changed');
    assert.equal(source.includes(lastRequestLine), true, 'last-request import line changed');
    assert.equal(source.includes(contextMeterLine), true, 'context-meter import line changed');
    assert.equal(source.includes(fetchObserverLine), true, 'fetch-observer import line changed');
    assert.equal(source.includes(stateInjectionLine), true, 'state-injection import line changed');
    assert.equal(source.includes(saveLine), true, 'script.js saveSettings import line changed');
    assert.equal(source.includes(scriptExtraLine), true, 'script.js memory imports changed');
    assert.equal(source.includes(chatsLine), true, 'chats.js hideChatMessageRange import changed');
    const transformed = source
        .replace(importLine, 'const getContext = () => globalThis.__AG_TEST_GET_CONTEXT__();')
        .replace(saveLine, 'const nativeSaveSettings = globalThis.__AG_TEST_NATIVE_SAVE_SETTINGS__;')
        .replace(scriptExtraLine, 'const nativeSyncMesToSwipe = globalThis.__AG_TEST_SYNC_MES__;\n'
            + 'const nativePromptTypes = globalThis.__AG_TEST_PROMPT_TYPES__;\n'
            + 'const nativePromptRoles = globalThis.__AG_TEST_PROMPT_ROLES__;')
        .replace(chatsLine, 'const nativeHideChatMessageRange = globalThis.__AG_TEST_HIDE_RANGE__;')
        .replace(logicLine, `import * as L from ${JSON.stringify(logicUrl)};`)
        .replace(panelLogicLine, `import * as MP from ${JSON.stringify(panelLogicUrl)};`)
        .replace(statePanelLine, `import { createStatePanel } from ${JSON.stringify(statePanelUrl)};`)
        .replace(requestHooksLine, `import { createMemoryRequestHooks } from ${JSON.stringify(requestHooksUrl)};`)
        .replace(stateStoreLine, `import { readRequestTokenBudget } from ${JSON.stringify(stateStoreUrl)};`)
        .replace(stAdapterLine, `import { createStAdapter } from ${JSON.stringify(stAdapterUrl)};`)
        .replace(featureLine, `import { createMemoryFeature } from ${JSON.stringify(featureUrl)};`)
        .replace(metadataWriterLine, `import { createMetadataWriter } from ${JSON.stringify(metadataWriterUrl)};`)
        .replace(profilePanelLine, `import { createProfilePanel } from ${JSON.stringify(profilePanelUrl)};`)
        .replace(profileLine, `import { readProfile } from ${JSON.stringify(profileUrl)};`)
        .replace(lastRequestLine, `import { createLastRequestStore } from ${JSON.stringify(lastRequestUrl)};`)
        .replace(contextMeterLine, `import { createContextMeter } from ${JSON.stringify(contextMeterUrl)};`)
        .replace('contextMeter = createContextMeter({', 'contextMeter = createContextMeter({ counter: globalThis.__AG_TEST_CONTEXT_COUNTER__,')
        .replace(fetchObserverLine, `import { createFetchObserver } from ${JSON.stringify(fetchObserverUrl)};`)
        .replace("import('/script.js')", "(globalThis.__AG_TEST_IMPORT_SCRIPT__ ? globalThis.__AG_TEST_IMPORT_SCRIPT__() : import('/script.js'))")
        .replace(stateInjectionLine, `import { buildStateBlocks } from ${JSON.stringify(stateInjectionUrl)};`)
        + '\nexport { init, injectAntitrunc, onChatCompletionSettingsReady, evaluateAntitrunc, '
        + 'generateSections, cancelGeneration, applySuggestedMaxTokens, onAntitruncToggleChange, onPresetChanged, '
        + 'readSelectedPreset, resetAntitruncView, antitrunc, state, els, '
        + 'refreshKeys, refreshModels, refreshModelHealth, refreshBalance, renderKeys, renderModels, '
        + 'renderModelHealthBlock, renderBalance, '
        + 'refreshAccountSummary, renderAccountSummary, describeSummaryError, '
        + 'statusRefreshIntervalMs, ensureStatusRefresh, '
        + 'renderContextMeter, estimateContextMeter, onGenerateAfterData, openModelDialog, '
        + 'applyModelSelection, modelDialog, modelDialogLine, modelDialogSourceLine, modelDialogRelayLine, '
        + 'modelDialogConfirm, modelDialogCancel, renderStatus, doLogout, doConnect, '
        + 'readContextLimit, switchToCustomSource, refreshStatus, persistSettings, memoryHooks, currentRequestTokenBudget, statePanel, memoryFeature, metadataWriter, profilePanel, '
        + 'contextMeter, contextObserver, lastRequestStore, handleContextChatChanged, observeCompletionSettings, '
        + 'cleanupCustomKey, stopStatusRefresh, stopConnectPolling, startConnectPolling, openPanel, '
        + 'openPopover, closePopover, positionPopover, refreshPopover, pollConnectOnce, cleanupTimers, refreshMemory, generateSearchCompletion };\n'
        // data: URL 模块缓存按 URL 缓存；追加实例注释让每次加载都是新模块。
        + `\n// test-instance-${moduleInstance}\n`;
    const url = `data:text/javascript;base64,${Buffer.from(transformed, 'utf8').toString('base64')}`;
    return import(url);
}

function tick() {
    return new Promise((resolve) => setImmediate(resolve));
}

async function settle() {
    for (let index = 0; index < 6; index += 1) {
        await tick();
    }
}

function assertApplyCall(call, model, switchSource) {
    assert.equal(call.model, model);
    assert.equal(call.switchSource, switchSource);
    assert.match(call.attempt_id, /^[A-Za-z0-9_-]{1,128}$/);
}

function assertApplyCalls(calls, expected) {
    assert.equal(calls.length, expected.length);
    for (let index = 0; index < expected.length; index += 1) {
        assertApplyCall(calls[index], expected[index].model, expected[index].switchSource);
    }
}

// ---------- 测试辅助 ----------

function resetAll() {
    mod.closePopover(false);
    mod.stopStatusRefresh();
    mod.stopConnectPolling();
    // Route-returned integrity slugs belong to one test's fake chat lifetime.
    if (mod.metadataWriter && typeof mod.metadataWriter.clearRouteSlugs === 'function') {
        mod.metadataWriter.clearRouteSlugs();
    }
    // 浮层监听器与在途标记不跨用例遗留（用例中途失败时也不污染后续用例）。
    if (windowListeners) {
        delete windowListeners.keydown;
        delete windowListeners.resize;
    }
    if (globalThis.document && globalThis.document.listeners) {
        delete globalThis.document.listeners.keydown;
        delete globalThis.document.listeners.pointerdown;
    }
    ctx.chatCompletionSettings = makeSettings();
    ctx.extensionSettings = {};
    ctx.extensionPrompts = {};
    ctx.chat = [];
    ctx.chatId = 'chat-test';
    ctx.groupId = null;
    ctx.characters = [{ avatar: 'char-a.png', name: 'char-a' }];
    ctx.characterId = 0;
    delete ctx.chatMetadata;
    delete ctx.generate;
    delete ctx.worldInfo;
    if (globalThis.document && globalThis.document.nativeInputs
        && globalThis.document.nativeInputs.send_textarea) {
        globalThis.document.nativeInputs.send_textarea.value = '';
    }
    chatFetchCalls = [];
    chatFetchHandler = null;
    ctx.maxContext = 4096;
    selectedName = 'Preset A';
    savedPreset = makeSettings();
    planCalls = [];
    planQueue = [];
    planSignals = [];
    memoryCalls = [];
    memoryQueue = [];
    metadataCalls = [];
    applyCalls = [];
    relaySyncCalls = [];
    releaseCalls = [];
    queryFixtures = defaultQueryFixtures();
    saveCount = 0;
    saveEvents = [];
    saveFail = false;
    statusCalls = 0;
    keysCalls = 0;
    modelsCalls = 0;
    modelHealthCalls = 0;
    balanceCalls = 0;
    summaryCalls = 0;
    connectStatusCalls = 0;
    connectStatusQueue = [];
    fetchEvents = [];
    openCalls = [];
    orderLog = [];
    logoutCalls = 0;
    toastr.messages.length = 0;
    delete ctx.onlineStatus;
    // I7：恢复原生 saveSettings 绑定（个别测试会临时置 null 加载降级实例）。
    globalThis.__AG_TEST_NATIVE_SAVE_SETTINGS__ = defaultNativeSave;
    delete queryFixtures.applyDeferred;
    delete queryFixtures.applyGateQueue;
    delete queryFixtures.relaySyncDeferred;
    delete queryFixtures.relaySyncNetworkError;
    delete queryFixtures.saveGate;
    delete queryFixtures.balanceDeferred;
    delete queryFixtures.statusDeferred;
    delete queryFixtures.connectStatusStatus;
    delete queryFixtures.planDeferred;
    delete queryFixtures.memoryDeferred;
    // 每个用例都从与默认 fetch fixture 一致的授权态起步；直接调用查询函数
    // 的用例不应继承上一条用例留下的 invalid / not_connected 状态。
    mod.state.status = { ok: true, value: statusPayload() };
    mod.state.statusError = null;
    mod.state.keys = null;
    mod.state.keysError = null;
    mod.state.models = null;
    mod.state.modelsError = null;
    mod.state.modelHealth = null;
    mod.state.modelHealthError = null;
    mod.state.modelHealthPending = false;
    mod.els.modelHealthDetails.open = false;
    mod.state.balance = null;
    mod.state.balanceError = null;
    mod.state.summary = null;
    mod.state.summaryError = null;
    mod.state.summaryGeneration = '';
    mod.state.keysPending = false;
    mod.state.modelsPending = false;
    mod.state.popoverRefreshPending = false;
    mod.els.popover.refresh.disabled = false;
    mod.state.balancePending = false;
    mod.state.summaryPending = false;
    mod.state.quotaBindingConflict = false;
    mod.state.quotaConflictHoldStatus = false;
    // 单调自增（不清零）：上一测试遗留的在途余额响应会因序号不符被丢弃。
    mod.state.quotaConflictSeq += 1;
    mod.state.contextMeter = { used: null, max: null };
    mod.state.authIdentity = null;
    mod.state.connectPending = false;
    mod.state.connectError = null;
    mod.state.connectStatus = null;
    mod.state.connectContractFailed = false;
    // 递增而非归零：让上一测试遗留的在途请求成为旧世代。
    mod.state.authGeneration += 1;
    mod.state.wasAuthorized = false;
    mod.antitrunc.enabled = false;
    mod.antitrunc.lastInjectedBody = null;
    mod.antitrunc.guardBlocked = false;
    mod.antitrunc.guardReason = null;
    mod.antitrunc.guardToastShown = false;
    mod.antitrunc.generationFailed = false;
    mod.antitrunc.generationController = null;
    mod.antitrunc.generationStartedAt = 0;
    mod.antitrunc.floorToastValue = null;
    mod.antitrunc.customKeyPresent = null;
    mod.antitrunc.cleanupInFlight = false;
    mod.antitrunc.cleanupPromise = null;
    mod.antitrunc.cleanupAttemptUrl = null;
    mod.antitrunc.cleanupAttemptAt = 0;
    mod.els.antitruncToggle.checked = false;
    mod.els.antitruncNote.hidden = true;
    mod.els.antitruncNote.textContent = '';
    mod.resetAntitruncView();
}

async function enableAntitrunc() {
    mod.els.antitruncToggle.checked = true;
    mod.onAntitruncToggleChange();
    await settle();
}

async function generate(text) {
    planQueue.push({ text: text || PLAN_TEXT });
    await mod.generateSections();
    await settle();
}

function makeGenerateData(overrides) {
    return {
        model: 'model-a',
        chat_completion_source: 'custom',
        custom_url: ctx.chatCompletionSettings.custom_url,
        messages: [{ role: 'user', content: 'hi' }],
        custom_include_body: '',
        max_tokens: 10000,
        ...(overrides || {}),
    };
}

async function inject(data) {
    const result = mod.onChatCompletionSettingsReady(data);
    if (result && typeof result.then === 'function') await result;
    await settle();
    return data;
}

function cachedEntries() {
    const ns = ctx.extensionSettings.apercusGateway;
    return ns && ns.sectionsCache ? ns.sectionsCache : null;
}

function lastToast(kind) {
    const filtered = toastr.messages.filter((item) => item.kind === kind);
    return filtered.length > 0 ? filtered[filtered.length - 1] : null;
}

// 最多等到 deadline 毫秒（默认 5 秒），期间每轮让出事件循环；返回最后是否为真。
// 按墙钟而不是固定轮数等：机器再慢也不会因为轮数用完而误判。
async function waitFor(predicate, timeoutMs) {
    const deadline = Date.now() + (timeoutMs || 5000);
    do {
        if (predicate()) return true;
        await tick();
    } while (Date.now() < deadline);
    return predicate();
}

// 让 crypto.subtle.digest 从此刻起的第 holdAt 次调用停住，直到 gate.release()：
// 用来把生成流程卡在「算结构指纹」的 await 上。gate.held 表示已经卡住。run 返回
// 或抛错后都放开并还原全局 crypto。
async function withHeldDigest(holdAt, run) {
    const realCrypto = globalThis.crypto;
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
    const gate = { calls: 0, held: false, release: null };
    let announceHeld = null;
    const held = new Promise((resolve) => { announceHeld = resolve; });
    const standIn = {
        getRandomValues: (array) => realCrypto.getRandomValues(array),
        randomUUID: () => realCrypto.randomUUID(),
        subtle: {
            digest: async (algorithm, data) => {
                gate.calls += 1;
                if (gate.calls === holdAt) {
                    gate.held = true;
                    announceHeld();
                    await new Promise((resolve) => { gate.release = resolve; });
                }
                return realCrypto.subtle.digest(algorithm, data);
            },
        },
    };
    Object.defineProperty(globalThis, 'crypto', {
        value: standIn, writable: true, enumerable: true, configurable: true,
    });
    try {
        return await run(gate, held);
    } finally {
        if (gate.release) gate.release();
        Object.defineProperty(globalThis, 'crypto', descriptor);
    }
}

before(async () => {
    const modelAssets = await import(pathToFileURL(path.join(__dirname, '..', 'ui', 'token', 'model-assets.mjs')).href);
    LOCAL_TOKENIZER = modelAssets.LOCAL_TOKENIZER;
    const tokenizerEngine = await import(pathToFileURL(path.join(__dirname, '..', 'ui', 'token', 'tokenizer-engine.mjs')).href);
    const assetBase = path.join(__dirname, '..', 'ui', 'token');
    testTokenizerEngine = await tokenizerEngine.loadTokenizerEngine({
        loadAsset: async (relative) => fs.readFileSync(path.join(assetBase, relative)),
    });
    globalThis.__AG_TEST_CONTEXT_COUNTER__ = testTokenizerEngine;
    installDom();
    installWindow();
    globalThis.fetch = fetchImpl;
    ctx = makeCtx();
    queryFixtures = defaultQueryFixtures();
    globalThis.__AG_TEST_GET_CONTEXT__ = () => ctx;
    // ST 1.17.0 saveSettings 的真实成功信号：await 的 SETTINGS_UPDATED 事件。
    const nativeSave = async () => {
        saveEvents.push('save');
        orderLog.push('/save-settings');
        saveCount += 1;
        if (queryFixtures.saveGate) await queryFixtures.saveGate;
        if (saveFail) return; // 模拟真实的静默失败：不 emit SETTINGS_UPDATED。
        for (const handler of ctx._listeners.settings_updated || []) handler();
    };
    // I7：模块加载时把该函数捕获为 `nativeSaveSettings`；置 null 可模拟
    // “无 saveSettings 的降级宿主”（新加载的模块实例走 debounce 路径）。
    globalThis.__AG_TEST_NATIVE_SAVE_SETTINGS__ = nativeSave;
    defaultNativeSave = nativeSave;
    mod = await loadUiModule();
    mod.init();
    await settle();
    assert.equal(mod.state.status && mod.state.status.ok, true);
});

after(() => {
    if (testTokenizerEngine) testTokenizerEngine.dispose();
});

test('panel is mounted as an ST inline-drawer with a collapsible header', () => {
    assert.ok(mod.els.drawer);
    assert.ok(mod.els.drawer.className.includes('inline-drawer'));
    assert.ok(mod.els.headerToggle.className.includes('inline-drawer-toggle'));
    assert.equal(mod.els.headerToggle.getAttribute('aria-expanded'), 'false');
    assert.ok(mod.els.drawerIcon.className.includes('inline-drawer-icon'));
    assert.ok(mod.els.panel.className.includes('inline-drawer-content'));
    assert.equal(mod.els.panel.parentElement, mod.els.drawer);
    assert.equal(mod.els.drawer.children[0], mod.els.headerToggle);
});

test('the boundary-note dialog describes the single as-is /plan call and request-copy injection', () => {
    const dialog = globalThis.document.body.children.find((node) => node.tagName === 'DIALOG'
        && textOf(node).includes('边界说明'));
    assert.ok(dialog);
    const text = textOf(dialog);
    // 旧说法（两次调用、脱敏摘要、脱敏非穷尽）必须消失；「脱敏」只以明确的
    // 否定出现（另有一处是 Key 列表的「脱敏标识」，与预设披露无关）。
    assert.equal(text.includes('两次'), false);
    assert.equal(text.includes('脱敏后的'), false);
    assert.equal(text.includes('脱敏非穷尽'), false);
    assert.ok(text.includes('不做脱敏'));
    assert.ok(text.includes('原样'));
    assert.ok(text.includes('一次 /plan 调用'));
    assert.ok(text.includes('不写回酒馆设置'));
    assert.ok(text.includes('api.apercus.ai'));
    assert.ok(text.includes('custom_exclude_body'));
    // 预设披露那一句只说「原样、不脱敏、不剔除字段」：不点名接口地址、请求头这类字段，
    // 也不说「连接类设置」发或不发（发什么由用户的预设决定，插件不挑）。
    const disclosure = text.slice(text.indexOf('生成节名单会把'), text.indexOf('超出上限的部分会被截断'));
    assert.ok(disclosure.includes('不做脱敏'));
    assert.equal(disclosure.includes('连接类设置'), false);
    assert.equal(disclosure.includes('proxy_password'), false);
    assert.equal(disclosure.includes('custom_url'), false);
    assert.equal(disclosure.includes('custom_include_headers'), false);
});

// ---------- A：活动设置优先 ----------

test('readSelectedPreset prefers live chatCompletionSettings over the saved preset copy', () => {
    resetAll();
    const active = ctx.chatCompletionSettings;
    assert.notEqual(savedPreset, active);
    const selected = mod.readSelectedPreset();
    assert.equal(selected.name, 'Preset A');
    assert.equal(selected.presetJson, active);

    // 活动设置形态不符 → 回退 getCompletionPresetByName 的保存副本。
    ctx.chatCompletionSettings = { custom_model: 'model-a' };
    const fallback = mod.readSelectedPreset();
    assert.equal(fallback.presetJson, savedPreset);
});

// ---------- 一次出题 + 缓存 ----------

test('one /plan call returns sections and layers together and stores the preset cache', async () => {
    resetAll();
    await enableAntitrunc();
    await generate();

    assert.equal(planCalls.length, 1);
    assert.ok(planCalls[0].prompt.startsWith('你是分节配置器。'));
    assert.ok(planCalls[0].prompt.includes('main-content'));
    assert.ok(planCalls[0].prompt.includes('[0]（启用）Main：main-content'));
    assert.ok(planCalls[0].prompt.includes('"layers"'));
    assert.equal(planCalls[0].model, 'model-a');

    assert.deepEqual(mod.antitrunc.sections, ['开场', '收束']);
    assert.deepEqual(mod.antitrunc.layers, { '0': 'structural', '1': 'content', '2': 'structural' });
    assert.equal(mod.antitrunc.cacheHit, true);
    assert.equal(mod.antitrunc.fingerprintExpired, false);

    const cache = cachedEntries();
    const keys = Object.keys(cache);
    assert.equal(keys.length, 1);
    const entry = cache[keys[0]];
    assert.deepEqual(entry.sections, ['开场', '收束']);
    assert.equal(entry.presetName, 'Preset A');
    assert.equal(entry.layeredFingerprint, undefined);
    // 出题时的条目序列随 layers 一起记下。
    assert.deepEqual(entry.identifiers, ['main', 'style', 'chatHistory']);
    assert.equal(typeof entry.lastUsedAt, 'number');
});

test('a fenced /plan reply is accepted', async () => {
    resetAll();
    await enableAntitrunc();
    await generate(`\`\`\`json\n${PLAN_TEXT}\n\`\`\``);
    assert.equal(planCalls.length, 1);
    assert.equal(mod.antitrunc.cacheHit, true);
});

test('a malformed /plan reply fails the panel without a second call or injection', async () => {
    for (const text of [
        '{"sections":["only-one"],"layers":{}}',
        '{"sections":["A","B"]}',
        '{"sections":["A","B"],"layers":[]}',
        'not json',
    ]) {
        resetAll();
        await enableAntitrunc();
        planQueue.push({ text });
        await mod.generateSections();
        await settle();
        assert.equal(planCalls.length, 1, text);
        assert.equal(mod.antitrunc.generationFailed, true, text);
        assert.equal(cachedEntries(), null, text);
        const data = await inject(makeGenerateData());
        assert.equal(data.custom_include_body, '', text);
    }
});

test('illegal, out-of-range, and unlisted layers fall back to structural without error', async () => {
    resetAll();
    await enableAntitrunc();
    await generate('{"sections":["A","B"],"layers":{"0":"bogus","2":"content","99":"content"}}');
    assert.equal(mod.antitrunc.generationFailed, false);
    assert.deepEqual(mod.antitrunc.layers, { '0': 'structural', '1': 'structural', '2': 'content' });
});

test('preset edits never call the model: content edits stay valid, structural edits expire', async () => {
    resetAll();
    await enableAntitrunc();
    await generate();
    const structuralBefore = mod.antitrunc.structuralFingerprint;
    const sectionsBefore = mod.antitrunc.sections.slice();
    planCalls = [];
    toastr.messages.length = 0;

    // 纯文风（content 层）改动 → 不调模型、不提醒。
    const style = ctx.chatCompletionSettings.prompts.find((item) => item.identifier === 'style');
    style.content = 'style-content-edited';
    await mod.evaluateAntitrunc();
    await settle();

    assert.equal(planCalls.length, 0);
    assert.equal(mod.antitrunc.structuralFingerprint, structuralBefore);
    assert.deepEqual(mod.antitrunc.sections, sectionsBefore);
    assert.equal(mod.antitrunc.cacheHit, true);
    assert.equal(mod.antitrunc.fingerprintExpired, false);
    assert.equal(toastr.messages.filter((item) => item.kind === 'warning').length, 0);

    // 结构层条目改动 → 同样不调模型，但面板转“过期”、注入暂停。
    const main = ctx.chatCompletionSettings.prompts.find((item) => item.identifier === 'main');
    main.content = 'main-content-edited';
    await mod.evaluateAntitrunc();
    await settle();

    assert.equal(planCalls.length, 0);
    assert.equal(mod.antitrunc.cacheHit, false);
    assert.equal(mod.antitrunc.fingerprintExpired, true);
    assert.ok(mod.els.antitruncState.textContent.includes('过期'));
});

test('reverting an entry re-hits the cache; another preset never shares it', async () => {
    resetAll();
    await enableAntitrunc();
    await generate();
    planCalls = [];
    const main = ctx.chatCompletionSettings.prompts.find((item) => item.identifier === 'main');
    const original = main.content;

    main.content = 'main-changed';
    await mod.evaluateAntitrunc();
    await settle();
    assert.equal(mod.antitrunc.fingerprintExpired, true);

    main.content = original;
    await mod.evaluateAntitrunc();
    await settle();
    assert.equal(mod.antitrunc.cacheHit, true);
    assert.equal(mod.antitrunc.fingerprintExpired, false);

    // 同名内容但换了预设名：不命中同一条缓存。
    selectedName = 'Preset B';
    await mod.evaluateAntitrunc();
    await settle();
    assert.equal(mod.antitrunc.cacheHit, false);
    selectedName = 'Preset A';

    assert.equal(planCalls.length, 0);
});

test('two presets with identical entries keep their own cache entries: switching adds no model call', async () => {
    resetAll();
    await enableAntitrunc();
    await generate();
    assert.equal(planCalls.length, 1);

    // 预设 B 名字不同、条目完全相同：各生成一次，互不覆盖。
    selectedName = 'Preset B';
    await generate();
    assert.equal(planCalls.length, 2);

    for (const name of ['Preset A', 'Preset B', 'Preset A', 'Preset B']) {
        selectedName = name;
        await mod.evaluateAntitrunc();
        await settle();
        assert.equal(mod.antitrunc.cacheHit, true, name);
    }
    assert.equal(planCalls.length, 2);
});

test('cache-hit race: a structural edit during evaluation is treated as expired, not valid', async () => {
    resetAll();
    await enableAntitrunc();
    await generate();
    planCalls = [];

    // evaluateAntitrunc 读入 entries 后在指纹哈希处让出；此时改活动设置，
    // 命中缓存的分支必须用“当前预设”复核，不能把旧指纹当成有效。
    const pending = mod.evaluateAntitrunc();
    const main = ctx.chatCompletionSettings.prompts.find((item) => item.identifier === 'main');
    main.content = 'raced-main-edit';
    await pending;
    await settle();

    assert.equal(planCalls.length, 0);
    assert.equal(mod.antitrunc.cacheHit, false);
    assert.equal(mod.antitrunc.fingerprintExpired, true);
});

// 内部复审（2026-12-24，中）续：缓存命中是按读入时的条目算的，用之前必须按当前
// 条目复核。这里插入新条目后指纹恰好不变，复核若只比指纹会当成有效。
test('cache-hit race: an entry inserted during evaluation is treated as expired, not valid', async () => {
    resetAll();
    await enableAntitrunc();
    makeInsertionInvisibleToFingerprint();
    await generate(PLAN_TEXT_CONTENT_TAIL);
    planCalls = [];

    const pending = mod.evaluateAntitrunc();
    insertEnabledNoteEntry();
    await pending;
    await settle();

    assert.equal(planCalls.length, 0);
    assert.equal(mod.antitrunc.cacheHit, false);
    assert.equal(mod.antitrunc.fingerprintExpired, true);
});

test('cache-hit race on generate: an entry inserted during the cache lookup reports expiry instead of using the cached list', async () => {
    resetAll();
    await enableAntitrunc();
    makeInsertionInvisibleToFingerprint();
    await generate(PLAN_TEXT_CONTENT_TAIL);
    planCalls = [];
    toastr.messages.length = 0;

    // 查找缓存算到指纹时让出，此时插入新条目。
    await withHeldDigest(1, async (gate) => {
        const run = mod.generateSections();
        assert.ok(await waitFor(() => gate.held));
        insertEnabledNoteEntry();
        gate.release();
        return run;
    });
    await settle();

    assert.equal(planCalls.length, 0);
    assert.equal(mod.antitrunc.cacheHit, false);
    assert.equal(mod.antitrunc.fingerprintExpired, true);
    assert.ok(toastr.messages.some((item) => item.message.includes('预设已变动')));
});

test('cache-hit race on injection: an entry inserted during the cache lookup pauses injection', async () => {
    resetAll();
    await enableAntitrunc();
    makeInsertionInvisibleToFingerprint();
    await generate(PLAN_TEXT_CONTENT_TAIL);

    const data = await withHeldDigest(1, async (gate) => {
        const request = inject(makeGenerateData());
        assert.ok(await waitFor(() => gate.held));
        insertEnabledNoteEntry();
        gate.release();
        return request;
    });

    assert.equal(data.custom_include_body, '');
    assert.ok(mod.els.antitruncNote.textContent.includes('预设结构已变动'));
    assert.equal(mod.antitrunc.cacheHit, false);
    assert.equal(mod.antitrunc.fingerprintExpired, true);
});

test('cache lookup rejects an entry whose structural key does not match current content', async () => {
    resetAll();
    await enableAntitrunc();
    await generate();
    const cache = cachedEntries();
    const key = Object.keys(cache)[0];
    cache['wrong-structural-key'] = cache[key];
    delete cache[key];
    planCalls = [];

    await mod.evaluateAntitrunc();
    await settle();

    assert.equal(planCalls.length, 0);
    assert.equal(mod.antitrunc.cacheHit, false);
    assert.equal(mod.antitrunc.fingerprintExpired, true);
});

test('repeated structural edits keep only the newest 3 cache entries for the preset', async () => {
    resetAll();
    await enableAntitrunc();
    const structuralKeys = [];
    for (let index = 0; index < 4; index += 1) {
        const main = ctx.chatCompletionSettings.prompts.find((item) => item.identifier === 'main');
        main.content = `main-structural-edit-${index}`;
        await generate();
        structuralKeys.push(mod.antitrunc.structuralFingerprint);
    }
    const cache = cachedEntries();
    assert.equal(Object.keys(cache).length, 3);
    assert.equal(Object.hasOwn(cache, structuralKeys[0]), false);
    assert.equal(Object.hasOwn(cache, structuralKeys[1]), true);
    assert.equal(Object.hasOwn(cache, structuralKeys[3]), true);
});

test('reordering prompt_order alone expires the cache without calling the model (U5)', async () => {
    resetAll();
    await enableAntitrunc();
    await generate();
    planCalls = [];

    // 只拖动执行顺序，prompts 内容/启用状态完全不变。
    const order = ctx.chatCompletionSettings.prompt_order[0].order;
    ctx.chatCompletionSettings.prompt_order[0].order = [order[1], order[0], order[2]];
    await mod.evaluateAntitrunc();
    await settle();

    assert.equal(planCalls.length, 0);
    assert.equal(mod.antitrunc.cacheHit, false);
    assert.equal(mod.antitrunc.fingerprintExpired, true);
    assert.ok(mod.els.antitruncState.textContent.includes('过期'));
});

// 内部复审（2026-12-24，中）：layers 按条目位置存，只比结构层指纹会漏掉「往内容层
// 尾部插入新条目」——指纹不变，旧名单被当成有效。缓存条目记下出题时的条目序列，
// 对不上即过期。
test('an enabled entry inserted into the content tail expires the cache and pauses injection', async () => {
    resetAll();
    await enableAntitrunc();
    makeInsertionInvisibleToFingerprint();
    await generate(PLAN_TEXT_CONTENT_TAIL);
    assert.equal(mod.antitrunc.cacheHit, true);
    assert.equal(mod.antitrunc.fingerprintExpired, false);
    planCalls = [];

    insertEnabledNoteEntry();

    await mod.evaluateAntitrunc();
    await settle();
    assert.equal(planCalls.length, 0);
    assert.equal(mod.antitrunc.cacheHit, false);
    assert.equal(mod.antitrunc.fingerprintExpired, true);
    assert.ok(mod.els.antitruncState.textContent.includes('过期'));

    const data = await inject(makeGenerateData());
    assert.equal(data.custom_include_body, '');
    assert.ok(mod.els.antitruncNote.textContent.includes('未生成或已过期'));
    assert.equal(planCalls.length, 0);
});

test('an entry inserted while /plan is in flight is not applied to the changed preset', async () => {
    resetAll();
    await enableAntitrunc();
    makeInsertionInvisibleToFingerprint();
    let resolvePlan;
    queryFixtures.planDeferred = new Promise((resolve) => { resolvePlan = resolve; });
    planQueue.push({ text: PLAN_TEXT_CONTENT_TAIL });
    const pending = mod.generateSections();
    for (let index = 0; index < 3; index += 1) await tick();
    assert.equal(planSignals.length, 1);

    insertEnabledNoteEntry();
    resolvePlan();
    await pending;
    await settle();

    // 结果按发起时的条目序列保存，但没有盖到新条目的运行态上（仍是未生成）。
    assert.equal(planCalls.length, 1);
    assert.equal(mod.antitrunc.cacheHit, false);
    assert.deepEqual(mod.antitrunc.sections, null);
    assert.ok(toastr.messages.some((item) => item.kind === 'info' && item.message.includes('预设已变动')));
    const saved = Object.values(cachedEntries());
    assert.equal(saved.length, 1);
    assert.deepEqual(saved[0].identifiers, ['main', 'style', 'chatHistory']);
    const data = await inject(makeGenerateData());
    assert.equal(data.custom_include_body, '');

    // 在新的条目序列下重新生成一次即可。
    delete queryFixtures.planDeferred;
    await generate();
    assert.equal(planCalls.length, 2);
    assert.equal(mod.antitrunc.cacheHit, true);
    const all = Object.values(cachedEntries());
    assert.equal(all.length, 2);
    assert.ok(all.some((item) => JSON.stringify(item.identifiers) === JSON.stringify(['main', 'style', 'note', 'chatHistory'])));
});

// ---------- 注入：守卫 + 清理 + 工具声明剥离 ----------

test('injection writes both keys, cleans stale keys on toggle-off, and never touches user-edited bodies', async () => {
    resetAll();
    await enableAntitrunc();
    await generate();

    const first = await inject(makeGenerateData());
    const firstBody = first.custom_include_body;
    const parsed = JSON.parse(firstBody);
    assert.equal(parsed.apercus_antitrunc, true);
    assert.deepEqual(parsed.apercus_antitrunc_sections, ['开场', '收束']);
    assert.equal(mod.antitrunc.lastInjectedBody, firstBody);

    // 开关关闭 + 当前 body 仍是插件上次写入的完整字符串 → 清空两键。
    mod.els.antitruncToggle.checked = false;
    mod.onAntitruncToggleChange();
    await settle();
    const off = await inject(makeGenerateData({ custom_include_body: firstBody }));
    assert.equal(off.custom_include_body, '');
    assert.equal(mod.antitrunc.lastInjectedBody, null);

    // 重新注入后，非网关目标也执行清理（早退路径）。
    mod.els.antitruncToggle.checked = true;
    mod.onAntitruncToggleChange();
    await settle();
    const second = await inject(makeGenerateData());
    const originalUrl = ctx.chatCompletionSettings.custom_url;
    ctx.chatCompletionSettings.custom_url = 'https://evil.example/v1';
    const nonGateway = await inject(makeGenerateData({
        custom_url: 'https://evil.example/v1',
        custom_include_body: second.custom_include_body,
    }));
    assert.equal(nonGateway.custom_include_body, '');
    assert.equal(mod.antitrunc.lastInjectedBody, null);
    ctx.chatCompletionSettings.custom_url = originalUrl;

    // 重新注入后，守卫触发（n 非 1）同样先清理旧键。
    const third = await inject(makeGenerateData());
    const guarded = await inject(makeGenerateData({
        custom_include_body: third.custom_include_body,
        n: 2,
    }));
    assert.equal(guarded.custom_include_body, '');
    assert.equal(mod.antitrunc.guardReason, 'antitrunc_guard_n');

    // 重新注入后，用户改过其他字段的 body 不匹配旧键 → 不触碰。
    await inject(makeGenerateData()); // 清除守卫态并写入新的 lastInjectedBody
    const fourth = await inject(makeGenerateData());
    const userEdited = JSON.stringify({
        temperature: 0.9,
        apercus_antitrunc: true,
        apercus_antitrunc_sections: ['开场', '收束'],
    });
    mod.els.antitruncToggle.checked = false;
    mod.onAntitruncToggleChange();
    await settle();
    const untouched = await inject(makeGenerateData({ custom_include_body: userEdited }));
    assert.equal(untouched.custom_include_body, userEdited);
    assert.equal(mod.antitrunc.lastInjectedBody, fourth.custom_include_body);
});

test('injection merges the six tool keys into custom_exclude_body and keeps user content', async () => {
    resetAll();
    await enableAntitrunc();
    await generate();
    const userLine = '- stream_options';
    const data = await inject(makeGenerateData({
        custom_exclude_body: userLine,
        tools: [{ type: 'function' }],
        tool_choice: 'auto',
        response_format: { type: 'json_object' },
        json_schema: { name: 'x' },
        functions: [],
        function_call: 'auto',
    }));
    // 工具类字段不再触发守卫：include body 照常注入。
    assert.ok(data.custom_include_body.length > 0);
    const lines = data.custom_exclude_body.split('\n');
    assert.equal(lines[0], userLine);
    for (const key of ['tools', 'tool_choice', 'response_format', 'json_schema', 'functions', 'function_call']) {
        assert.equal(lines.filter((line) => line === `- ${key}`).length, 1, key);
    }
    // 不写回酒馆设置。
    assert.equal(Object.hasOwn(ctx.chatCompletionSettings, 'custom_exclude_body'), false);
});

test('re-injecting the same request does not duplicate exclude lines', async () => {
    resetAll();
    await enableAntitrunc();
    await generate();
    const first = await inject(makeGenerateData({ custom_exclude_body: '- keep\n- tools' }));
    assert.ok(first.custom_exclude_body.startsWith('- keep\n- tools\n'));
    assert.equal(first.custom_exclude_body.split('\n').filter((line) => line === '- tools').length, 1);
    const second = await inject(makeGenerateData({ custom_exclude_body: first.custom_exclude_body }));
    assert.equal(second.custom_exclude_body, first.custom_exclude_body);
    assert.equal(second.custom_exclude_body.split('\n').filter((line) => line === '- tools').length, 1);
});

test('a non-string custom_exclude_body is left untouched and blocks injection with a note', async () => {
    resetAll();
    await enableAntitrunc();
    await generate();
    const original = { tools: true };
    const data = await inject(makeGenerateData({ custom_exclude_body: original }));
    assert.deepEqual(data.custom_exclude_body, original);
    assert.equal(data.custom_include_body, '');
    assert.equal(mod.els.antitruncNote.hidden, false);
    assert.ok(mod.els.antitruncNote.textContent.includes('不是 YAML 文本'));
});

test('every early-return path restores custom_exclude_body on the request object the plugin wrote to', async () => {
    resetAll();
    await enableAntitrunc();
    await generate();
    const original = '- user-line';
    // 插件写入过的那个请求副本再次进入。酒馆每次请求都会新建 generate_data
    // （1.17.0 openai.js:2625、1.19.1 :2803），正常不会出现同一个对象再来一次；
    // 还原按请求对象记录，这条用例验的是那道防御本身。
    const injectedObject = async () => {
        const data = await inject(makeGenerateData({ custom_exclude_body: original }));
        assert.notEqual(data.custom_exclude_body, original);
        return data;
    };

    // 1) 关掉防截断。
    let data = await injectedObject();
    mod.els.antitruncToggle.checked = false;
    mod.onAntitruncToggleChange();
    await settle();
    await inject(data);
    assert.equal(data.custom_exclude_body, original);
    mod.els.antitruncToggle.checked = true;
    mod.onAntitruncToggleChange();
    await settle();

    // 2) 守卫不过（n 非 1）。
    data = await injectedObject();
    data.n = 2;
    await inject(data);
    assert.equal(data.custom_exclude_body, original);

    // 3) 非网关目标。
    data = await injectedObject();
    const url = ctx.chatCompletionSettings.custom_url;
    ctx.chatCompletionSettings.custom_url = 'https://evil.example/v1';
    data.custom_url = 'https://evil.example/v1';
    await inject(data);
    assert.equal(data.custom_exclude_body, original);
    ctx.chatCompletionSettings.custom_url = url;

    // 4) 清单过期（结构层条目改动）。
    data = await injectedObject();
    const main = ctx.chatCompletionSettings.prompts.find((item) => item.identifier === 'main');
    main.content = 'main-after-injection';
    await inject(data);
    assert.equal(data.custom_exclude_body, original);

    // 原本没有该键：早退后整个键被删掉，不留下空串。
    resetAll();
    await enableAntitrunc();
    await generate();
    const withKey = await inject(makeGenerateData());
    assert.equal(typeof withKey.custom_exclude_body, 'string');
    mod.els.antitruncToggle.checked = false;
    mod.onAntitruncToggleChange();
    await settle();
    await inject(withKey);
    assert.equal(Object.hasOwn(withKey, 'custom_exclude_body'), false);
});

test('custom_exclude_body restore is bound to the request object: another request with the same text is left alone', async () => {
    resetAll();
    await enableAntitrunc();
    await generate();
    // 请求 A 被插件写入过。
    const a = await inject(makeGenerateData({ custom_exclude_body: '- user-line' }));
    const injectedText = a.custom_exclude_body;
    assert.notEqual(injectedText, '- user-line');
    // 请求 B 是另一个对象，文字是用户自己写的、恰好与 A 写入后的完全相同
    // （酒馆每次请求都从设置新建副本）。
    mod.els.antitruncToggle.checked = false;
    mod.onAntitruncToggleChange();
    await settle();
    const b = await inject(makeGenerateData({ custom_exclude_body: injectedText }));
    // 插件没在 B 上写过：一个字都不动。
    assert.equal(b.custom_exclude_body, injectedText);
    // 只有 A 这个对象再次进入才还原。
    await inject(a);
    assert.equal(a.custom_exclude_body, '- user-line');
});

test('user-owned same-name keys with different values win over injection (U6)', async () => {
    resetAll();
    await enableAntitrunc();
    await generate();
    await inject(makeGenerateData());

    const userBody = JSON.stringify({
        temperature: 0.9,
        apercus_antitrunc: true,
        apercus_antitrunc_sections: ['用户自己写的'],
    });
    const data = await inject(makeGenerateData({ custom_include_body: userBody }));
    assert.equal(data.custom_include_body, userBody);
    assert.equal(mod.els.antitruncNote.hidden, false);
    assert.ok(mod.els.antitruncNote.textContent.includes('用户内容优先'));
    assert.ok(mod.els.antitruncNote.textContent.includes('未注入'));
});

test('three gates: no injection when disconnected, non-gateway target, guard, or missing cache', async () => {
    resetAll();
    await enableAntitrunc();
    await generate();

    // 非网关目标：安静跳过，body 不变。
    const originalUrl = ctx.chatCompletionSettings.custom_url;
    ctx.chatCompletionSettings.custom_url = 'https://evil.example/v1';
    const nonGateway = await inject(makeGenerateData({ custom_url: 'https://evil.example/v1' }));
    assert.equal(nonGateway.custom_include_body, '');
    ctx.chatCompletionSettings.custom_url = originalUrl;

    // 守卫：n 非 1 触发，不写入，状态条按 reason 显示 n。
    const guarded = await inject(makeGenerateData({ n: 2 }));
    assert.equal(guarded.custom_include_body, '');
    assert.equal(mod.antitrunc.guardBlocked, true);
    assert.equal(mod.antitrunc.guardReason, 'antitrunc_guard_n');
    assert.ok(mod.els.antitruncState.textContent.includes('n（候选数）'));

    // 守卫解除后，清单失效（无缓存）→ 不注入，也不写默认名单。
    ctx.extensionSettings = {};
    mod.resetAntitruncView();
    const missing = await inject(makeGenerateData());
    assert.equal(missing.custom_include_body, '');
    assert.equal(mod.els.antitruncNote.hidden, false);
    assert.ok(mod.els.antitruncNote.textContent.includes('未生成或已过期'));
    assert.equal(cachedEntries(), null);
});

test('gate: disconnected status disables injection and still cleans stale keys', async () => {
    resetAll();
    await enableAntitrunc();
    await generate();
    const injected = await inject(makeGenerateData());
    const body = injected.custom_include_body;
    assert.ok(body.length > 0);

    const savedStatus = mod.state.status;
    mod.state.status = {
        ok: true,
        value: {
            authAvailable: false,
            connected: false,
            code: 'pass_binding_unavailable',
            message: '未连接',
            protocols: { chat: false, anthropic: false, responses: false },
            state: 'not_connected',
            st_connection: { state: 'unknown' },
        },
    };
    const data = await inject(makeGenerateData({ custom_include_body: body }));
    assert.equal(data.custom_include_body, '');
    assert.equal(mod.antitrunc.enabled, false);

    mod.state.status = savedStatus;
    mod.els.antitruncToggle.checked = true;
    mod.onAntitruncToggleChange();
    await settle();
    assert.equal(mod.antitrunc.enabled, true);
});

test('first guard toast is reason-specific and only shown once until guards clear', async () => {
    resetAll();
    await enableAntitrunc();
    await generate();

    await inject(makeGenerateData({ n: 2 }));
    await inject(makeGenerateData({ n: 2 }));
    let guardToasts = toastr.messages.filter((item) => item.kind === 'warning'
        && item.message.includes('n（候选数）不为 1'));
    assert.equal(guardToasts.length, 1);
    assert.equal(mod.antitrunc.guardToastShown, true);

    // 守卫通过 → 重置首次标记；再次触发再次 toast。
    await inject(makeGenerateData());
    assert.equal(mod.antitrunc.guardBlocked, false);
    await inject(makeGenerateData({ messages: [] }));
    guardToasts = toastr.messages.filter((item) => item.kind === 'warning'
        && item.message.includes('messages（消息）缺失或为空'));
    assert.equal(guardToasts.length, 1);
});

test('/plan installs no timeout timer: no timer is scheduled while the request is in flight', async () => {
    resetAll();
    await enableAntitrunc();
    const timers = [];
    const realSet = globalThis.window.setTimeout;
    const realClear = globalThis.window.clearTimeout;
    const realSetInterval = globalThis.window.setInterval;
    const realClearInterval = globalThis.window.clearInterval;
    globalThis.window.setTimeout = (handler, ms) => {
        timers.push({ kind: 'timeout', handler, ms });
        return timers.length;
    };
    globalThis.window.clearTimeout = () => {};
    globalThis.window.setInterval = (handler, ms) => {
        timers.push({ kind: 'interval', handler, ms });
        return timers.length;
    };
    globalThis.window.clearInterval = () => {};
    let resolvePlan;
    queryFixtures.planDeferred = new Promise((resolve) => { resolvePlan = resolve; });
    planQueue.push({ text: PLAN_TEXT });
    try {
        const pending = mod.generateSections();
        for (let index = 0; index < 3; index += 1) await tick();
        assert.equal(planSignals.length, 1);
        // /plan 带的 signal 只用于用户取消，不属于任何计时器：在途期间不会被中止。
        assert.ok(planSignals[0]);
        assert.equal(planSignals[0].aborted, false);
        // 不管是原来的 10 秒、65 秒还是别的时长：在途期间没有任何计时器。
        assert.deepEqual(timers, []);
        resolvePlan();
        await pending;
        await settle();
        assert.equal(mod.antitrunc.cacheHit, true);
        assert.equal(planSignals[0].aborted, false);
        assert.deepEqual(timers, []);
    } finally {
        globalThis.window.setTimeout = realSet;
        globalThis.window.clearTimeout = realClear;
        globalThis.window.setInterval = realSetInterval;
        globalThis.window.clearInterval = realClearInterval;
    }
});

// ---------- 生成期间可以取消 ----------

// 「取消生成」在生成刚开始的一小段时间内不响应（防双击）。用例里把开始时间拨到
// 宽限期之前，相当于用户过了宽限期才点；双击本身另有用例。
function pastCancelGrace() {
    mod.antitrunc.generationStartedAt = Date.now() - 10 * 1000;
}

test('a second click right after starting a generation does not cancel it', async () => {
    resetAll();
    await enableAntitrunc();
    let resolvePlan;
    queryFixtures.planDeferred = new Promise((resolve) => { resolvePlan = resolve; });
    planQueue.push({ text: PLAN_TEXT });
    const pending = mod.generateSections();
    for (let index = 0; index < 3; index += 1) await tick();
    assert.equal(mod.els.antitruncButton.textContent, '取消生成');

    // 双击：第二次点击紧跟着按钮变成「取消生成」。
    mod.els.antitruncButton.click();
    assert.equal(planSignals[0].aborted, false);
    assert.equal(mod.antitrunc.generating, true);
    assert.equal(mod.els.antitruncButton.textContent, '取消生成');
    assert.equal(mod.els.antitruncNote.hidden, true);

    // 那一次生成照常完成，不多调一次模型。
    resolvePlan();
    await pending;
    await settle();
    assert.equal(planCalls.length, 1);
    assert.equal(mod.antitrunc.cacheHit, true);
    assert.deepEqual(mod.antitrunc.sections, ['开场', '收束']);
});

test('cancelling an in-flight generation aborts /plan and drops the late reply', async () => {
    resetAll();
    await enableAntitrunc();
    let resolvePlan;
    queryFixtures.planDeferred = new Promise((resolve) => { resolvePlan = resolve; });
    planQueue.push({ text: PLAN_TEXT });
    const pending = mod.generateSections();
    for (let index = 0; index < 3; index += 1) await tick();
    assert.equal(planSignals.length, 1);
    const signal = planSignals[0];
    assert.ok(signal);
    assert.equal(signal.aborted, false);
    // 生成期间同一个按钮就是「取消生成」，且可点。
    assert.equal(mod.els.antitruncButton.textContent, '取消生成');
    assert.equal(mod.els.antitruncButton.disabled, false);

    pastCancelGrace();
    mod.els.antitruncButton.click();
    assert.equal(signal.aborted, true);
    assert.equal(mod.antitrunc.generating, false);
    assert.equal(mod.els.antitruncNote.hidden, false);
    assert.ok(mod.els.antitruncNote.textContent.includes('已取消'));
    assert.notEqual(mod.els.antitruncButton.textContent, '取消生成');
    // 面板回到生成前（未生成），没有缓存写入。
    assert.equal(mod.antitrunc.cacheHit, false);
    assert.deepEqual(mod.antitrunc.sections, null);
    assert.equal(Object.keys(cachedEntries() || {}).length, 0);

    // 测试桩不响应中止，成功响应会迟到：必须丢弃，不写缓存、不改面板、不弹提示。
    toastr.messages.length = 0;
    resolvePlan();
    await pending;
    await settle();
    assert.equal(mod.antitrunc.cacheHit, false);
    assert.deepEqual(mod.antitrunc.sections, null);
    assert.equal(Object.keys(cachedEntries() || {}).length, 0);
    assert.equal(toastr.messages.length, 0);
    assert.ok(mod.els.antitruncNote.textContent.includes('已取消'));
    assert.equal(mod.antitrunc.generationController, null);

    // 取消后可以重新生成。
    delete queryFixtures.planDeferred;
    await generate();
    assert.equal(planCalls.length, 2);
    assert.equal(mod.antitrunc.cacheHit, true);
    assert.deepEqual(mod.antitrunc.sections, ['开场', '收束']);
});

test('cancelling restores the panel exactly as it was before generating', async () => {
    resetAll();
    await enableAntitrunc();
    planQueue.push({ fail: true, status: 502, code: 'upstream_unavailable' });
    await mod.generateSections();
    await settle();
    assert.equal(mod.antitrunc.generationFailed, true);
    assert.equal(mod.els.antitruncButton.textContent, '重新生成节名单');
    const stateBefore = mod.els.antitruncState.textContent;

    let resolvePlan;
    queryFixtures.planDeferred = new Promise((resolve) => { resolvePlan = resolve; });
    planQueue.push({ text: PLAN_TEXT });
    const pending = mod.generateSections();
    for (let index = 0; index < 3; index += 1) await tick();
    assert.equal(mod.els.antitruncButton.textContent, '取消生成');
    pastCancelGrace();
    mod.cancelGeneration();
    assert.equal(mod.els.antitruncButton.textContent, '重新生成节名单');
    assert.equal(mod.els.antitruncState.textContent, stateBefore);

    resolvePlan();
    await pending;
    await settle();
    assert.equal(mod.antitrunc.generationFailed, true);
    assert.equal(Object.keys(cachedEntries() || {}).length, 0);
});

test('cancelling after the generation finished changes nothing', async () => {
    resetAll();
    await enableAntitrunc();
    await generate();
    assert.deepEqual(mod.antitrunc.sections, ['开场', '收束']);
    mod.cancelGeneration();
    await settle();
    assert.equal(mod.antitrunc.cacheHit, true);
    assert.deepEqual(mod.antitrunc.sections, ['开场', '收束']);
    assert.equal(mod.els.antitruncNote.hidden, true);
});

test('a cancelled run that finishes late does not disturb a new generation already in flight', async () => {
    resetAll();
    await enableAntitrunc();
    let resolveFirst;
    queryFixtures.planDeferred = new Promise((resolve) => { resolveFirst = resolve; });
    planQueue.push({ text: PLAN_TEXT });
    const first = mod.generateSections();
    for (let index = 0; index < 3; index += 1) await tick();
    pastCancelGrace();
    mod.cancelGeneration();

    // 用户马上重新点「生成」：第二次在途，第一次的响应还没到。
    let resolveSecond;
    queryFixtures.planDeferred = new Promise((resolve) => { resolveSecond = resolve; });
    planQueue.push({ text: PLAN_TEXT });
    const second = mod.generateSections();
    for (let index = 0; index < 3; index += 1) await tick();
    assert.equal(planSignals.length, 2);
    assert.equal(planSignals[0].aborted, true);
    assert.equal(planSignals[1].aborted, false);
    assert.equal(mod.antitrunc.generating, true);
    assert.equal(mod.els.antitruncButton.textContent, '取消生成');

    // 第一次的迟到响应到达：旧这一次结束，不能把新这一次复位。
    resolveFirst();
    await first;
    await settle();
    assert.equal(mod.antitrunc.generating, true);
    assert.equal(mod.els.antitruncButton.textContent, '取消生成');
    assert.equal(Object.keys(cachedEntries() || {}).length, 0);

    resolveSecond();
    await second;
    await settle();
    assert.equal(mod.antitrunc.generating, false);
    assert.equal(mod.antitrunc.cacheHit, true);
    assert.deepEqual(mod.antitrunc.sections, ['开场', '收束']);
});

// /plan 已经返回、正在算结构指纹时点「取消生成」：之后的 await 恢复时不能再写
// 缓存、改面板或弹提示（评审意见：只在 /plan 返回后查一次取消不够）。
test('cancelling while a fingerprint is still being computed after /plan replied drops the result', async () => {
    // 两处 await：算发起时条目的指纹（第 1 次 digest）、复核当前预设（第 2 次）。
    for (const holdAt of [1, 2]) {
        resetAll();
        await enableAntitrunc();
        let resolvePlan;
        queryFixtures.planDeferred = new Promise((resolve) => { resolvePlan = resolve; });
        planQueue.push({ text: PLAN_TEXT });
        const pending = mod.generateSections();
        assert.ok(await waitFor(() => planSignals.length === 1));
        await withHeldDigest(holdAt, async (gate) => {
            resolvePlan();
            assert.ok(await waitFor(() => gate.held), `digest #${holdAt} was not reached`);
            assert.equal(mod.antitrunc.generating, true, `hold ${holdAt}`);
            pastCancelGrace();
            mod.cancelGeneration();
            assert.ok(mod.els.antitruncNote.textContent.includes('已取消'), `hold ${holdAt}`);
            toastr.messages.length = 0;
            gate.release();
        });
        await pending;
        await settle();
        assert.equal(Object.keys(cachedEntries() || {}).length, 0, `hold ${holdAt}`);
        assert.equal(mod.antitrunc.sections, null, `hold ${holdAt}`);
        assert.equal(mod.antitrunc.cacheHit, false, `hold ${holdAt}`);
        assert.equal(toastr.messages.length, 0, `hold ${holdAt}`);
        assert.ok(mod.els.antitruncNote.textContent.includes('已取消'), `hold ${holdAt}`);
        assert.equal(mod.antitrunc.generating, false, `hold ${holdAt}`);
        delete queryFixtures.planDeferred;
    }
});

test('cancelling while a fingerprint is still being computed on the cache-hit path drops the result', async () => {
    // 缓存命中路径的两处 await：查找缓存（第 1 次 digest）、复核当前预设（第 2 次）。
    for (const holdAt of [1, 2]) {
        resetAll();
        await enableAntitrunc();
        await generate();
        assert.deepEqual(mod.antitrunc.sections, ['开场', '收束']);
        const cacheBefore = JSON.stringify(cachedEntries());
        const stateBefore = mod.els.antitruncState.textContent;
        toastr.messages.length = 0;
        const pending = await withHeldDigest(holdAt, async (gate) => {
            const run = mod.generateSections();
            assert.ok(await waitFor(() => gate.held), `digest #${holdAt} was not reached`);
            assert.equal(mod.antitrunc.generating, true, `hold ${holdAt}`);
            pastCancelGrace();
            mod.cancelGeneration();
            assert.ok(mod.els.antitruncNote.textContent.includes('已取消'), `hold ${holdAt}`);
            toastr.messages.length = 0;
            gate.release();
            return run;
        });
        await pending;
        await settle();
        // 缓存没被碰（连 touch 都没有）、面板不变、没有任何提示。
        assert.equal(JSON.stringify(cachedEntries()), cacheBefore, `hold ${holdAt}`);
        assert.deepEqual(mod.antitrunc.sections, ['开场', '收束'], `hold ${holdAt}`);
        assert.equal(mod.els.antitruncState.textContent, stateBefore, `hold ${holdAt}`);
        assert.equal(toastr.messages.length, 0, `hold ${holdAt}`);
        assert.ok(mod.els.antitruncNote.textContent.includes('已取消'), `hold ${holdAt}`);
    }
});

test('max_tokens below the section floor offers and applies the suggested value within budget (U3)', async () => {
    resetAll();
    ctx.chatCompletionSettings.openai_max_context = 8192;
    ctx.chatCompletionSettings.openai_max_tokens = 100;
    await enableAntitrunc();
    await generate();

    await inject(makeGenerateData({ max_tokens: 100 }));
    const floor = 2 * 1200 + 2000;
    assert.equal(mod.antitrunc.suggestedMaxTokens, floor);
    assert.equal(mod.els.antitruncSuggest.hidden, false);
    assert.equal(mod.readContextLimit(), 8192 - 100);

    const before = saveCount;
    mod.applySuggestedMaxTokens();
    await settle();
    assert.equal(ctx.chatCompletionSettings.openai_max_tokens, floor);
    assert.ok(saveCount > before);
    assert.equal(mod.antitrunc.suggestedMaxTokens, null);
    assert.equal(lastToast('success').message, `已应用建议值 max_tokens=${floor}。`);
});

test('suggested max_tokens is not applied when floor >= available budget (U3 default 4096)', async () => {
    resetAll();
    // 默认输出预算 4096：可用提示预算 8192-4096=4096，地板 4400 >= 预算。
    ctx.chatCompletionSettings.openai_max_context = 8192;
    ctx.chatCompletionSettings.openai_max_tokens = 4096;
    await enableAntitrunc();
    await generate();

    await inject(makeGenerateData({ max_tokens: 100 }));
    const floor = 2 * 1200 + 2000; // 4400 >= 4096 预算
    assert.equal(mod.antitrunc.suggestedMaxTokens, floor);
    assert.equal(mod.readContextLimit(), 4096);
    const beforeTokens = ctx.chatCompletionSettings.openai_max_tokens;
    const beforeSave = saveCount;
    mod.applySuggestedMaxTokens();
    await settle();
    assert.equal(ctx.chatCompletionSettings.openai_max_tokens, beforeTokens);
    assert.equal(saveCount, beforeSave);
    assert.ok(lastToast('warning').message.includes('不小于可用预算'));
    assert.ok(lastToast('warning').message.includes('未应用'));
});

// ---------- 生成失败：无回退名单 ----------

test('generating with an unreadable preset makes no model call and reports the error', async () => {
    resetAll();
    await enableAntitrunc();
    // 活动设置与保存副本都取不到 prompts / prompt_order。
    ctx.chatCompletionSettings = { chat_completion_source: 'custom', custom_model: 'model-a', custom_url: 'https://api.apercus.ai/v1' };
    savedPreset = { custom_model: 'model-a' };
    await mod.generateSections();
    await settle();

    assert.equal(planCalls.length, 0);
    assert.equal(mod.antitrunc.generationFailed, true);
    assert.ok(lastToast('error').message.includes('预设结构无法读取'));
});

test('generation failure keeps injection closed and writes no fallback list', async () => {
    resetAll();
    await enableAntitrunc();
    planQueue.push({ fail: true, status: 502, code: 'upstream_unavailable', message: '上游失败' });
    await mod.generateSections();
    await settle();

    assert.equal(planCalls.length, 1);
    assert.equal(mod.antitrunc.generationFailed, true);
    assert.equal(cachedEntries(), null);

    const data = await inject(makeGenerateData());
    assert.equal(data.custom_include_body, '');
    assert.ok(mod.els.antitruncNote.textContent.includes('生成失败'));
    assert.equal(JSON.stringify(ctx.extensionSettings).includes('apercus_antitrunc'), false);
});

// ---------- B3：key 列表 / 模型选择 / 余额阈值 / 上下文计量 ----------

function textOf(node) {
    if (!node) return '';
    let text = typeof node.textContent === 'string' ? node.textContent : '';
    for (const child of node.children || []) text += ` ${textOf(child)}`;
    return text;
}

function findByText(root, text) {
    if (!root) return null;
    if (typeof root.textContent === 'string' && root.textContent.includes(text)) return root;
    for (const child of root.children || []) {
        const found = findByText(child, text);
        if (found) return found;
    }
    return null;
}

function modelOption(name, ui = mod) {
    return ui.els.modelsSelect.children.find((option) => option.value === name) || null;
}

function chooseModel(name, ui = mod) {
    const select = ui.els.modelsSelect;
    const option = modelOption(name, ui);
    assert.ok(option, `model option ${name}`);
    select.value = name;
    for (const handler of select.listeners.change || []) handler({ target: select });
}

// 旧版渲染成「每行可点」的按钮列表，测试里用 `modelRow(name).click()` 选模型。
// 现在改成预选 <select> + change 监听，语义仍是「选中这个模型并弹出确认」。
// 保留这个名字作为适配层，让既有用例继续表达同一个操作。
function modelRow(name, ui = mod) {
    return {
        click() { chooseModel(name, ui); },
    };
}

test('key list renders name/masked/status and fails closed instead of echoing a plaintext key', async () => {
    resetAll();
    queryFixtures.keys = {
        keys: [{
            id: 'default',
            name: '默认 key',
            masked: '****7x2a',
            status: 'enabled',
            key: 'agw_plaintext_should_never_render',
        }],
    };
    await mod.refreshKeys();
    await settle();
    assert.equal(mod.state.keys, null);
    assert.ok(mod.state.keysError.includes('keys_plaintext_rejected'));
    assert.ok(mod.els.keysNote.textContent.includes('keys_plaintext_rejected'));
    assert.equal(textOf(mod.els.keysList).includes('agw_plaintext_should_never_render'), false);

    queryFixtures.keys = defaultQueryFixtures().keys;
    await mod.refreshKeys();
    await settle();
    assert.equal(mod.state.keys && mod.state.keys.ok, true);
    const text = textOf(mod.els.keysList);
    assert.ok(text.includes('默认 key'));
    assert.ok(text.includes('****7x2a'));
    assert.ok(text.includes('启用'));
    assert.ok(text.includes('当前 key'));
    assert.equal(text.includes('agw_plaintext_should_never_render'), false);
});

test('model confirm dialog: cancel writes nothing, confirm calls apply-model then writes four settings', async () => {
    resetAll();
    ctx.chatCompletionSettings.chat_completion_source = 'openai';
    await mod.refreshModels();
    await settle();

    const option = modelOption('model-a');
    assert.ok(option);
    assert.equal(option.disabled, false);
    assert.equal(mod.els.modelsSelect.disabled, false);
    const beforeSave = saveCount;

    chooseModel('model-a');
    assert.equal(mod.modelDialog.open, true);
    assert.ok(mod.modelDialogLine.textContent.includes('model-a'));
    assert.ok(mod.modelDialogSourceLine.textContent.includes('将切换对话补全源为 Custom'));

    mod.modelDialogCancel.click();
    assert.equal(mod.modelDialog.open, false);
    assert.equal(applyCalls.length, 0);
    assert.equal(saveCount, beforeSave);
    assert.equal(ctx.chatCompletionSettings.custom_model, 'model-a');
    assert.equal(ctx.chatCompletionSettings.chat_completion_source, 'openai');

    chooseModel('model-a');
    mod.modelDialogConfirm.click();
    await settle();

    assertApplyCalls(applyCalls, [{ model: 'model-a', switchSource: true }]);
    assert.equal(ctx.chatCompletionSettings.custom_url, 'https://api.apercus.ai/v1');
    assert.equal(ctx.chatCompletionSettings.custom_model, 'model-a');
    assert.equal(ctx.chatCompletionSettings.chat_completion_source, 'custom');
    assert.ok(saveCount > beforeSave);
    assert.equal(mod.modelDialog.open, false);
    assert.equal(textOf(mod.els.modelsList).includes('当前模型'), true);
});

test('chat apply rejects a prepared response, cleans pending and restores the previous settings', async () => {
    resetAll();
    queryFixtures.applyStatus = 200;
    queryFixtures.apply = {
        status: 'prepared',
        model: 'model-a',
        face: 'responses',
        base_url: RESPONSES_RELAY_BASE,
    };
    queryFixtures.release = { cleared: true };
    ctx.chatCompletionSettings.chat_completion_source = 'custom';
    ctx.chatCompletionSettings.custom_url = 'https://third-party.example/v1';
    ctx.chatCompletionSettings.custom_model = 'model-old';
    await mod.refreshStatus();
    await mod.refreshModels();
    await settle();

    chooseModel('model-a');
    mod.modelDialogConfirm.click();
    await settle();

    assert.equal(applyCalls.length, 1);
    assert.match(applyCalls[0].attempt_id, /^[A-Za-z0-9_-]{1,128}$/);
    assert.deepEqual(releaseCalls, [{
        attempt_id: applyCalls[0].attempt_id,
        auth_generation: TEST_GENERATION_A,
    }]);
    assert.equal(ctx.chatCompletionSettings.custom_url, 'https://third-party.example/v1');
    assert.equal(ctx.chatCompletionSettings.custom_model, 'model-old');
    assert.equal(ctx.chatCompletionSettings.chat_completion_source, 'custom');
    assert.ok(lastToast('error').message.includes('改为非 chat 接入'));
    assert.equal(mod.modelDialogConfirm.disabled, false);
});

test('chat apply prepared response restores the previous gateway key configuration', async () => {
    resetAll();
    ctx.chatCompletionSettings.chat_completion_source = 'custom';
    ctx.chatCompletionSettings.custom_url = 'https://api.apercus.ai/v1';
    ctx.chatCompletionSettings.custom_model = 'model-a';
    queryFixtures.applyHandler = (requested, count) => (count === 1
        ? { body: { status: 'prepared', model: 'model-a', face: 'responses', base_url: RESPONSES_RELAY_BASE } }
        : { body: { status: 'applied', model: requested.model } });
    queryFixtures.release = { cleared: true };
    await mod.refreshStatus();
    await mod.refreshModels();
    await settle();

    chooseModel('model-a');
    mod.modelDialogConfirm.click();
    await settle();

    assert.equal(applyCalls.length, 2);
    assert.match(applyCalls[0].attempt_id, /^[A-Za-z0-9_-]{1,128}$/);
    assert.equal(applyCalls[1].model, 'model-a');
    assert.equal(releaseCalls.length, 1);
    assert.equal(releaseCalls[0].attempt_id, applyCalls[0].attempt_id);
    assert.equal(ctx.chatCompletionSettings.custom_url, 'https://api.apercus.ai/v1');
    assert.equal(ctx.chatCompletionSettings.custom_model, 'model-a');
    assert.ok(lastToast('error').message.includes('改为非 chat 接入'));
});

test('chat apply prepared response restores the previous relay configuration', async () => {
    resetAll();
    queryFixtures.status = relayStatus(['responses']);
    ctx.chatCompletionSettings.chat_completion_source = 'custom';
    ctx.chatCompletionSettings.custom_url = RESPONSES_RELAY_BASE;
    ctx.chatCompletionSettings.custom_model = 'model-b';
    queryFixtures.applyHandler = (requested) => (requested.model === 'model-a'
        ? { body: { status: 'prepared', model: 'model-a', face: 'responses', base_url: RESPONSES_RELAY_BASE, attempt_id: requested.attempt_id } }
        : { body: { status: 'prepared', model: 'model-b', face: 'responses', base_url: RESPONSES_RELAY_BASE, attempt_id: requested.attempt_id } });
    queryFixtures.release = { cleared: true };
    await mod.refreshStatus();
    await mod.refreshModels();
    await settle();
    const syncsBefore = relaySyncCalls.length;

    chooseModel('model-a');
    mod.modelDialogConfirm.click();
    await settle();

    assert.equal(applyCalls.length, 2);
    assert.equal(applyCalls[0].model, 'model-a');
    assert.equal(applyCalls[1].model, 'model-b');
    assert.equal(releaseCalls.length, 1);
    assert.equal(releaseCalls[0].attempt_id, applyCalls[0].attempt_id);
    assert.ok(relaySyncCalls.length > syncsBefore, 'relay credential must be re-synced');
    assert.equal(ctx.chatCompletionSettings.custom_url, RESPONSES_RELAY_BASE);
    assert.equal(ctx.chatCompletionSettings.custom_model, 'model-b');
    assert.ok(lastToast('error').message.includes('改为非 chat 接入'));
});

test('already-custom source never asks to switch and never rewrites the source', async () => {
    resetAll();
    ctx.chatCompletionSettings.chat_completion_source = 'custom';
    await mod.refreshModels();
    await settle();

    chooseModel('model-a');
    assert.ok(mod.modelDialogSourceLine.textContent.includes('已是 Custom'));
    assert.equal(mod.modelDialogSourceLine.textContent.includes('将切换'), false);
    mod.modelDialogConfirm.click();
    await settle();

    assertApplyCalls(applyCalls, [{ model: 'model-a', switchSource: false }]);
    assert.equal(ctx.chatCompletionSettings.chat_completion_source, 'custom');
    assert.equal(ctx.chatCompletionSettings.custom_url, 'https://api.apercus.ai/v1');
    assert.equal(ctx.chatCompletionSettings.custom_model, 'model-a');
});

test('confirm switches the source through the ST native entry when jQuery is available (U1)', async () => {
    resetAll();
    ctx.chatCompletionSettings.chat_completion_source = 'openai';
    const calls = [];
    const previousJQuery = globalThis.window.jQuery;
    globalThis.window.jQuery = (selector) => {
        calls.push({ selector, val: null, triggered: false });
        const handle = {
            val(value) {
                calls[calls.length - 1].val = value;
                return handle;
            },
            trigger(event) {
                calls[calls.length - 1].triggered = event;
                return handle;
            },
        };
        return handle;
    };
    try {
        await mod.refreshModels();
        await settle();
        chooseModel('model-a');
        mod.modelDialogConfirm.click();
        await settle();
    } finally {
        globalThis.window.jQuery = previousJQuery;
    }

    assertApplyCalls(applyCalls, [{ model: 'model-a', switchSource: true }]);
    const sourceCalls = calls.filter((call) => call.selector === '#chat_completion_source');
    assert.deepEqual(sourceCalls, [{
        selector: '#chat_completion_source',
        val: 'custom',
        triggered: 'change',
    }]);
    // G6：切源前后都同步原生 #model_custom_select。
    const modelSelectCalls = calls.filter((call) => call.selector === '#model_custom_select');
    assert.equal(modelSelectCalls.length, 2);
    for (const call of modelSelectCalls) {
        assert.equal(call.val, 'model-a');
        assert.equal(call.triggered, 'change');
    }
    assert.equal(ctx.chatCompletionSettings.custom_url, 'https://api.apercus.ai/v1');
    assert.equal(ctx.chatCompletionSettings.custom_model, 'model-a');
    // 原生入口负责改 chat_completion_source；测试 stub 不模拟 ST 处理器，
    // 但插件没有在确认前偷偷切换 source。
    assert.equal(ctx.chatCompletionSettings.chat_completion_source, 'openai');
});

test('non-chat model options stay disabled and cannot open the confirm dialog', async () => {
    resetAll();
    await mod.refreshModels();
    await settle();
    const option = modelOption('model-b');
    assert.ok(option);
    assert.equal(option.disabled, true);
    assert.ok(textOf(option).includes('未适配协议面'));
    assert.equal(textOf(option).includes('可连接'), false);
    chooseModel('model-b');
    assert.equal(mod.modelDialog.open, false);
    assert.equal(applyCalls.length, 0);
});

test('relay face discovery enables non-chat selection and dialog carries P0 warnings', async () => {
    resetAll();
    queryFixtures.status = relayStatus(['responses']);
    await mod.refreshStatus();
    await mod.refreshModels();
    await settle();
    assert.deepEqual(mod.state.status.value.relay, {
        base_url: 'http://127.0.0.1:17861',
        faces: ['responses'],
        listening: true,
    });
    const option = modelOption('model-b');
    assert.ok(option);
    assert.equal(option.disabled, false);
    assert.ok(textOf(option).includes('协议面 responses'));
    assert.equal(modelOption('model-a').disabled, false, 'chat stays selectable');

    chooseModel('model-b');
    assert.equal(mod.modelDialog.open, true);
    assert.ok(mod.modelDialogLine.textContent.includes('model-b'));
    assert.ok(mod.modelDialogLine.textContent.includes('responses'));
    assert.equal(mod.modelDialogRelayLine.hidden, false);
    const warning = mod.modelDialogRelayLine.textContent;
    for (const phrase of [
        RESPONSES_RELAY_BASE,
        'relay credential',
        '不是网关 key',
        '旧网关 key',
        '工具/图片/reasoning/memory',
        'system 注入会 400',
        'custom_prompt_post_processing 必须为 NONE',
        'seed',
        'reasoning_effort',
        'verbosity',
        'logprobs',
        '第三方 Custom URL',
    ]) {
        assert.ok(warning.includes(phrase), `warning should mention ${phrase}`);
    }
    assert.equal(warning.includes('agw_'), false);
    mod.modelDialogCancel.click();
    assert.equal(applyCalls.length, 0);
    assert.equal(relaySyncCalls.length, 0);
    assert.equal(saveCount, 0);
});

test('non-chat confirm runs prepare, persist, relay-sync in order and writes fixed relay URL', async () => {
    resetAll();
    queryFixtures.status = relayStatus(['responses']);
    queryFixtures.apply = {
        status: 'prepared',
        model: 'model-b',
        face: 'responses',
        base_url: RESPONSES_RELAY_BASE,
    };
    ctx.chatCompletionSettings.chat_completion_source = 'openai';
    ctx.chatCompletionSettings.custom_url = 'https://api.apercus.ai/v1';
    await mod.refreshStatus();
    await mod.refreshModels();
    await settle();
    orderLog = [];
    chooseModel('model-b');
    mod.modelDialogConfirm.click();
    await settle();

    assert.equal(applyCalls.length, 1);
    assert.equal(applyCalls[0].model, 'model-b');
    assert.equal(applyCalls[0].switchSource, true);
    assert.match(applyCalls[0].attempt_id, /^[A-Za-z0-9_-]{1,128}$/);
    assert.deepEqual(relaySyncCalls, [{ attempt_id: applyCalls[0].attempt_id }]);
    const prepareIndex = orderLog.indexOf('/apply-model');
    const saveIndex = orderLog.indexOf('/save-settings');
    const syncIndex = orderLog.indexOf('/relay-sync');
    assert.ok(prepareIndex >= 0 && saveIndex >= 0 && syncIndex >= 0, JSON.stringify(orderLog));
    assert.ok(prepareIndex < saveIndex, 'prepare before persist');
    assert.ok(saveIndex < syncIndex, 'relay-sync after persist');
    assert.equal(ctx.chatCompletionSettings.custom_url, RESPONSES_RELAY_BASE);
    assert.equal(ctx.chatCompletionSettings.custom_model, 'model-b');
    assert.equal(ctx.chatCompletionSettings.chat_completion_source, 'custom');
    assert.equal(globalThis.document.nativeInputs.custom_api_url_text.value, RESPONSES_RELAY_BASE);
    assert.equal(globalThis.document.nativeInputs.custom_model_id.value, 'model-b');
    assert.equal(mod.modelDialog.open, false);
    assert.ok(lastToast('success').message.includes('协议面：responses'));
    // 浏览器状态里只出现固定 relay URL 与模型名，不出现凭据。
    const serialized = JSON.stringify({
        relay: mod.state.status.value.relay,
        models: mod.state.models,
        settings: ctx.chatCompletionSettings,
    });
    assert.equal(/relay_[A-Za-z0-9_-]{20,}/.test(serialized), false);
});

test('status refresh triggers relay-sync only when Custom URL is a relay target and faces are usable', async () => {
    resetAll();
    queryFixtures.status = relayStatus([]);
    ctx.chatCompletionSettings.custom_url = RESPONSES_RELAY_BASE;
    await mod.refreshStatus();
    await settle();
    assert.equal(relaySyncCalls.length, 0, 'no usable face must not trigger sync');

    resetAll();
    queryFixtures.status = relayStatus(['responses']);
    ctx.chatCompletionSettings.custom_url = RESPONSES_RELAY_BASE;
    await mod.refreshStatus();
    await settle();
    assert.equal(relaySyncCalls.length, 1);
    assert.deepEqual(relaySyncCalls[0], {});
    assert.equal(mod.state.statusError, null);
});

test('non-chat prepare rejection leaves Custom settings untouched and never calls relay-sync', async () => {
    resetAll();
    queryFixtures.status = relayStatus(['responses']);
    queryFixtures.applyStatus = 422;
    queryFixtures.apply = { error: { code: 'invalid_request', message: '存在第三方 Custom 配置，请先清空' } };
    ctx.chatCompletionSettings.chat_completion_source = 'openai';
    ctx.chatCompletionSettings.custom_url = 'https://third-party.example/v1';
    ctx.chatCompletionSettings.custom_model = 'old-model';
    await mod.refreshStatus();
    await mod.refreshModels();
    await settle();
    const beforeSave = saveCount;
    chooseModel('model-b');
    mod.modelDialogConfirm.click();
    await settle();

    assert.equal(ctx.chatCompletionSettings.custom_url, 'https://third-party.example/v1');
    assert.equal(ctx.chatCompletionSettings.custom_model, 'old-model');
    assert.equal(ctx.chatCompletionSettings.chat_completion_source, 'openai');
    assert.equal(saveCount, beforeSave, 'no settings write on prepare rejection');
    assert.equal(relaySyncCalls.length, 0);
    assert.ok(lastToast('error').message.includes('未修改 Custom 设置'));
    assert.equal(mod.modelDialogConfirm.disabled, false);
});

test('non-chat prepare uncertainty cleans pending and restores the chat gateway key', async () => {
    resetAll();
    queryFixtures.status = relayStatus(['responses']);
    queryFixtures.applyStatus = 502;
    queryFixtures.apply = { error: { code: 'custom_source_write_partial', message: '部分写入' } };
    queryFixtures.applyHandler = (requested) => (requested.model === 'model-a'
        ? { body: { status: 'applied', model: 'model-a' } }
        : null);
    ctx.chatCompletionSettings.chat_completion_source = 'custom';
    ctx.chatCompletionSettings.custom_url = 'https://api.apercus.ai/v1';
    ctx.chatCompletionSettings.custom_model = 'model-a';
    await mod.refreshStatus();
    await mod.refreshModels();
    await settle();
    chooseModel('model-b');
    mod.modelDialogConfirm.click();
    await settle();

    assert.equal(releaseCalls.length, 1, 'uncertain prepare cleans pending');
    assert.equal(applyCalls.length, 2);
    assert.equal(applyCalls[0].model, 'model-b');
    assert.equal(applyCalls[0].switchSource, false);
    assert.match(applyCalls[0].attempt_id, /^[A-Za-z0-9_-]{1,128}$/);
    assert.deepEqual(releaseCalls, [{
        attempt_id: applyCalls[0].attempt_id,
        auth_generation: TEST_GENERATION_A,
    }]);
    assertApplyCall(applyCalls[1], 'model-a', false);
    assert.equal(ctx.chatCompletionSettings.custom_url, 'https://api.apercus.ai/v1');
    assert.equal(ctx.chatCompletionSettings.custom_model, 'model-a');
    assert.ok(lastToast('warning').message.includes('已清理并恢复原 Custom 设置'));
});

test('cancelling while non-chat prepare is in flight cleans pending and restores the chat gateway key', async () => {
    resetAll();
    queryFixtures.status = relayStatus(['responses']);
    queryFixtures.apply = {
        status: 'prepared',
        model: 'model-b',
        face: 'responses',
        base_url: RESPONSES_RELAY_BASE,
    };
    queryFixtures.applyHandler = (requested) => (requested.model === 'model-a'
        ? { body: { status: 'applied', model: 'model-a' } }
        : null);
    const gate = {};
    gate.promise = new Promise((resolve) => { gate.resolve = resolve; });
    queryFixtures.applyDeferred = gate.promise;
    ctx.chatCompletionSettings.chat_completion_source = 'custom';
    ctx.chatCompletionSettings.custom_url = 'https://api.apercus.ai/v1';
    ctx.chatCompletionSettings.custom_model = 'model-a';
    await mod.refreshStatus();
    await mod.refreshModels();
    await settle();
    chooseModel('model-b');
    mod.modelDialogConfirm.click();
    await settle();
    mod.modelDialogCancel.click();
    gate.resolve();
    await settle();
    await settle();

    assert.equal(releaseCalls.length, 1, 'cancelled prepare cleans pending');
    assert.equal(applyCalls.length, 2);
    assert.equal(applyCalls[0].model, 'model-b');
    assert.equal(applyCalls[0].switchSource, false);
    assert.match(applyCalls[0].attempt_id, /^[A-Za-z0-9_-]{1,128}$/);
    assert.deepEqual(releaseCalls, [{
        attempt_id: applyCalls[0].attempt_id,
        auth_generation: TEST_GENERATION_A,
    }]);
    assertApplyCall(applyCalls[1], 'model-a', false);
    assert.equal(ctx.chatCompletionSettings.custom_url, 'https://api.apercus.ai/v1');
    assert.equal(ctx.chatCompletionSettings.custom_model, 'model-a');
    assert.ok(lastToast('warning').message.includes('已清理本次 pending 并恢复原 Custom 设置'));
});

test('cancelled non-chat prepare still restores snapshot when preset change does not own custom_url', async () => {
    resetAll();
    queryFixtures.status = relayStatus(['responses']);
    queryFixtures.apply = {
        status: 'prepared',
        model: 'model-b',
        face: 'responses',
        base_url: RESPONSES_RELAY_BASE,
    };
    queryFixtures.applyHandler = (requested) => (requested.model === 'model-a'
        ? { body: { status: 'applied', model: 'model-a' } }
        : null);
    const gate = {};
    gate.promise = new Promise((resolve) => { gate.resolve = resolve; });
    queryFixtures.applyDeferred = gate.promise;
    ctx.chatCompletionSettings.chat_completion_source = 'custom';
    ctx.chatCompletionSettings.custom_url = 'https://api.apercus.ai/v1';
    ctx.chatCompletionSettings.custom_model = 'model-a';
    await mod.refreshStatus();
    await mod.refreshModels();
    await settle();
    chooseModel('model-b');
    mod.modelDialogConfirm.click();
    await settle();
    mod.onPresetChanged({
        apiId: 'openai',
        name: 'Preset B',
        preset: { temperature: 1 },
        settings: { bind_preset_to_connection: true },
    });
    mod.modelDialogCancel.click();
    gate.resolve();
    await settle();
    await settle();

    assert.equal(applyCalls.length, 2);
    assert.equal(applyCalls[0].model, 'model-b');
    assert.match(applyCalls[0].attempt_id, /^[A-Za-z0-9_-]{1,128}$/);
    assert.deepEqual(releaseCalls, [{
        attempt_id: applyCalls[0].attempt_id,
        auth_generation: TEST_GENERATION_A,
    }]);
    assertApplyCall(applyCalls[1], 'model-a', false);
    assert.equal(ctx.chatCompletionSettings.custom_url, 'https://api.apercus.ai/v1');
    assert.equal(ctx.chatCompletionSettings.custom_model, 'model-a');
    assert.ok(lastToast('warning').message.includes('已清理本次 pending 并恢复原 Custom 设置'));
});

test('relay snapshot restoration completes when a non-URL-owning preset changes during restore persist', async () => {
    resetAll();
    queryFixtures.status = relayStatus(['anthropic', 'responses']);
    queryFixtures.models = {
        items: [
            { name: 'model-b', protocol_faces: ['responses'] },
            { name: 'model-c', protocol_faces: ['anthropic'] },
        ],
    };
    ctx.chatCompletionSettings.chat_completion_source = 'custom';
    ctx.chatCompletionSettings.custom_url = RESPONSES_RELAY_BASE;
    ctx.chatCompletionSettings.custom_model = 'model-b';
    await mod.refreshStatus();
    await mod.refreshModels();
    await settle();
    relaySyncCalls.length = 0;
    queryFixtures.applyHandler = (requested) => {
        if (requested.model === 'model-c') {
            return {
                status: 200,
                body: {
                    status: 'prepared',
                    model: 'model-c',
                    face: 'anthropic',
                    base_url: ANTHROPIC_RELAY_BASE,
                    attempt_id: requested.attempt_id,
                },
            };
        }
        assert.equal(requested.model, 'model-b');
        return {
            status: 200,
            body: {
                status: 'prepared',
                model: 'model-b',
                face: 'responses',
                base_url: RESPONSES_RELAY_BASE,
                attempt_id: requested.attempt_id,
            },
        };
    };
    const applyGate = makeDeferred();
    queryFixtures.applyGateQueue = [applyGate];
    const restoreSaveGate = makeDeferred();
    queryFixtures.saveGate = restoreSaveGate.promise;
    chooseModel('model-c');
    mod.modelDialogConfirm.click();
    await settle();
    assert.equal(applyCalls.length, 1);
    mod.modelDialogCancel.click();
    applyGate.resolve();
    await settle();
    assert.deepEqual(applyCalls.map((item) => item.model), ['model-c', 'model-b']);
    assert.equal(saveCount, 1, 'restore persist is in flight');

    mod.onPresetChanged({
        apiId: 'openai',
        name: 'Preset B',
        preset: { temperature: 1 },
        settings: { bind_preset_to_connection: true },
    });
    restoreSaveGate.resolve();
    await settle();
    await settle();

    assert.equal(ctx.chatCompletionSettings.custom_url, RESPONSES_RELAY_BASE);
    assert.equal(ctx.chatCompletionSettings.custom_model, 'model-b');
    assert.equal(relaySyncCalls.length, 1);
    assert.equal(globalThis.document.nativeInputs.custom_api_url_text.value, RESPONSES_RELAY_BASE);
    assert.ok(lastToast('warning').message.includes('已清理本次 pending 并恢复原 Custom 设置'),
        lastToast('warning').message);
});

test('cancelled non-chat prepare reports failed relay restoration instead of claiming success', async () => {
    resetAll();
    queryFixtures.status = relayStatus(['anthropic', 'responses']);
    queryFixtures.models = {
        items: [
            { name: 'model-b', protocol_faces: ['responses'] },
            { name: 'model-c', protocol_faces: ['anthropic'] },
        ],
    };
    ctx.chatCompletionSettings.chat_completion_source = 'custom';
    ctx.chatCompletionSettings.custom_url = RESPONSES_RELAY_BASE;
    ctx.chatCompletionSettings.custom_model = 'model-b';
    await mod.refreshStatus();
    await mod.refreshModels();
    await settle();
    relaySyncCalls.length = 0;
    queryFixtures.release = { cleared: true };
    queryFixtures.applyHandler = (requested) => {
        if (requested.model === 'model-c') {
            return {
                status: 200,
                body: {
                    status: 'prepared',
                    model: 'model-c',
                    face: 'anthropic',
                    base_url: ANTHROPIC_RELAY_BASE,
                    attempt_id: requested.attempt_id,
                },
            };
        }
        return {
            status: 422,
            body: { error: { code: 'invalid_request', message: '恢复 prepare 被拒绝' } },
        };
    };
    const applyGate = makeDeferred();
    queryFixtures.applyGateQueue = [applyGate];
    chooseModel('model-c');
    mod.modelDialogConfirm.click();
    await settle();
    mod.modelDialogCancel.click();
    applyGate.resolve();
    await settle();
    await settle();

    assert.deepEqual(applyCalls.map((item) => item.model), ['model-c', 'model-b']);
    assert.ok(lastToast('warning').message.includes('未能完全恢复'),
        'must not claim restoration succeeded when relay restore prepare fails');
    assert.equal(lastToast('warning').message.includes('并恢复原 Custom 设置'), false);
});

test('cancelled relay apply with superseded release does not overwrite newer settings', async () => {
    resetAll();
    queryFixtures.status = relayStatus(['responses']);
    queryFixtures.apply = {
        status: 'prepared',
        model: 'model-b',
        face: 'responses',
        base_url: RESPONSES_RELAY_BASE,
    };
    queryFixtures.release = { cleared: false, reason: 'superseded' };
    ctx.chatCompletionSettings.chat_completion_source = 'custom';
    ctx.chatCompletionSettings.custom_url = 'https://api.apercus.ai/v1';
    ctx.chatCompletionSettings.custom_model = 'model-a';
    await mod.refreshStatus();
    await mod.refreshModels();
    await settle();
    const gate = {};
    gate.promise = new Promise((resolve) => { gate.resolve = resolve; });
    queryFixtures.saveGate = gate.promise;
    chooseModel('model-b');
    mod.modelDialogConfirm.click();
    await settle();
    mod.modelDialogCancel.click();
    gate.resolve();
    await settle();
    await settle();

    assert.equal(applyCalls.length, 1);
    assert.match(applyCalls[0].attempt_id, /^[A-Za-z0-9_-]{1,128}$/);
    assert.deepEqual(releaseCalls, [{
        attempt_id: applyCalls[0].attempt_id,
        auth_generation: TEST_GENERATION_A,
    }]);
    assert.equal(ctx.chatCompletionSettings.custom_url, RESPONSES_RELAY_BASE);
    assert.equal(ctx.chatCompletionSettings.custom_model, 'model-b');
    assert.ok(lastToast('warning').message.includes('已被新的接入接管'));
    assert.ok(lastToast('warning').message.includes('保留当前凭据'));
});

test('non-chat relay-sync rejection releases and restores the previous settings when cleanup succeeds', async () => {
    resetAll();
    queryFixtures.status = relayStatus(['responses']);
    queryFixtures.apply = {
        status: 'prepared',
        model: 'model-b',
        face: 'responses',
        base_url: RESPONSES_RELAY_BASE,
    };
    queryFixtures.relaySyncStatus = 422;
    queryFixtures.relaySync = { error: { code: 'invalid_request', message: '模型已不可见' } };
    queryFixtures.release = { cleared: true };
    queryFixtures.applyHandler = (requested) => (requested.model === 'model-a'
        ? { body: { status: 'applied', model: 'model-a' } }
        : null);
    ctx.chatCompletionSettings.chat_completion_source = 'custom';
    ctx.chatCompletionSettings.custom_url = 'https://api.apercus.ai/v1';
    ctx.chatCompletionSettings.custom_model = 'model-a';
    await mod.refreshStatus();
    await mod.refreshModels();
    await settle();
    chooseModel('model-b');
    mod.modelDialogConfirm.click();
    await settle();

    assert.equal(releaseCalls.length, 1, 'release called to clear pending/relay artifacts');
    assert.equal(applyCalls.length, 2);
    assert.equal(applyCalls[0].model, 'model-b');
    assert.equal(applyCalls[0].switchSource, false);
    assert.match(applyCalls[0].attempt_id, /^[A-Za-z0-9_-]{1,128}$/);
    assert.deepEqual(releaseCalls, [{
        attempt_id: applyCalls[0].attempt_id,
        auth_generation: TEST_GENERATION_A,
    }]);
    assertApplyCall(applyCalls[1], 'model-a', false);
    assert.equal(ctx.chatCompletionSettings.custom_url, 'https://api.apercus.ai/v1');
    assert.equal(ctx.chatCompletionSettings.custom_model, 'model-a');
    assert.equal(ctx.chatCompletionSettings.chat_completion_source, 'custom');
    assert.ok(lastToast('error').message.includes('已清理并回滚'));
    assert.equal(mod.modelDialogConfirm.disabled, false);
});

test('relay-sync settings drift error skips snapshot restore over newer persisted settings', async () => {
    resetAll();
    queryFixtures.status = relayStatus(['responses']);
    queryFixtures.apply = {
        status: 'prepared',
        model: 'model-b',
        face: 'responses',
        base_url: RESPONSES_RELAY_BASE,
    };
    queryFixtures.relaySyncStatus = 422;
    queryFixtures.relaySync = {
        error: {
            code: 'invalid_request',
            message: '持久化设置已变更',
            settings_changed: true,
        },
    };
    queryFixtures.release = { cleared: true };
    queryFixtures.applyHandler = (requested) => (requested.model === 'model-a'
        ? { body: { status: 'applied', model: 'model-a' } }
        : null);
    ctx.chatCompletionSettings.chat_completion_source = 'custom';
    ctx.chatCompletionSettings.custom_url = 'https://api.apercus.ai/v1';
    ctx.chatCompletionSettings.custom_model = 'model-a';
    await mod.refreshStatus();
    await mod.refreshModels();
    await settle();
    chooseModel('model-b');
    mod.modelDialogConfirm.click();
    await settle();

    assert.equal(releaseCalls.length, 1);
    assert.equal(applyCalls.length, 1, 'must not restore the old snapshot over drifted disk settings');
    assert.equal(ctx.chatCompletionSettings.custom_url, RESPONSES_RELAY_BASE);
    assert.equal(ctx.chatCompletionSettings.custom_model, 'model-b');
    assert.ok(lastToast('error').message.includes('服务器 settings 已变更'));
});

test('relay-sync settings drift error aligns memory with the server settings snapshot', async () => {
    resetAll();
    queryFixtures.status = relayStatus(['responses']);
    queryFixtures.apply = {
        status: 'prepared',
        model: 'model-b',
        face: 'responses',
        base_url: RESPONSES_RELAY_BASE,
    };
    queryFixtures.relaySyncStatus = 422;
    queryFixtures.relaySync = {
        error: {
            code: 'invalid_request',
            message: '持久化设置已变更',
            settings_changed: true,
            current_custom_url: 'https://third-party.example/v1',
            current_custom_model: 'model-other',
        },
    };
    queryFixtures.release = { cleared: true };
    queryFixtures.applyHandler = (requested) => (requested.model === 'model-a'
        ? { body: { status: 'applied', model: 'model-a' } }
        : null);
    ctx.chatCompletionSettings.chat_completion_source = 'custom';
    ctx.chatCompletionSettings.custom_url = 'https://api.apercus.ai/v1';
    ctx.chatCompletionSettings.custom_model = 'model-a';
    await mod.refreshStatus();
    await mod.refreshModels();
    await settle();
    chooseModel('model-b');
    mod.modelDialogConfirm.click();
    await settle();

    assert.equal(releaseCalls.length, 1);
    assert.equal(applyCalls.length, 1, 'must not restore the old snapshot over drifted disk settings');
    assert.equal(ctx.chatCompletionSettings.custom_url, 'https://third-party.example/v1');
    assert.equal(ctx.chatCompletionSettings.custom_model, 'model-other');
    assert.equal(globalThis.document.nativeInputs.custom_api_url_text.value, 'https://third-party.example/v1');
    assert.equal(globalThis.document.nativeInputs.custom_model_id.value, 'model-other');
    assert.ok(lastToast('error').message.includes('服务器 settings 已变更'));
});

test('relay-sync binding_changed error skips restore and aligns memory with the server snapshot', async () => {
    resetAll();
    queryFixtures.status = relayStatus(['responses']);
    queryFixtures.apply = {
        status: 'prepared',
        model: 'model-b',
        face: 'responses',
        base_url: RESPONSES_RELAY_BASE,
    };
    queryFixtures.relaySyncStatus = 409;
    queryFixtures.relaySync = {
        error: {
            code: 'not_connected',
            message: '登录状态已变更，请稍后重试',
            binding_changed: true,
            current_custom_url: 'https://third-party.example/v1',
            current_custom_model: 'model-other',
        },
    };
    queryFixtures.release = { cleared: true };
    queryFixtures.applyHandler = (requested) => (requested.model === 'model-a'
        ? { body: { status: 'applied', model: 'model-a' } }
        : null);
    ctx.chatCompletionSettings.chat_completion_source = 'custom';
    ctx.chatCompletionSettings.custom_url = 'https://api.apercus.ai/v1';
    ctx.chatCompletionSettings.custom_model = 'model-a';
    await mod.refreshStatus();
    await mod.refreshModels();
    await settle();
    chooseModel('model-b');
    mod.modelDialogConfirm.click();
    await settle();

    assert.equal(releaseCalls.length, 1);
    assert.equal(applyCalls.length, 1, 'must not restore the old snapshot after binding changed');
    assert.equal(ctx.chatCompletionSettings.custom_url, 'https://third-party.example/v1');
    assert.equal(ctx.chatCompletionSettings.custom_model, 'model-other');
    assert.ok(lastToast('error').message.includes('登录或绑定状态已变更'));
});

test('relay-sync binding_changed error still aligns memory when cleanup is superseded', async () => {
    resetAll();
    queryFixtures.status = relayStatus(['responses']);
    queryFixtures.apply = {
        status: 'prepared',
        model: 'model-b',
        face: 'responses',
        base_url: RESPONSES_RELAY_BASE,
    };
    queryFixtures.relaySyncStatus = 409;
    queryFixtures.relaySync = {
        error: {
            code: 'not_connected',
            message: '登录状态已变更，请稍后重试',
            binding_changed: true,
            current_custom_url: 'https://third-party.example/v1',
            current_custom_model: 'model-other',
        },
    };
    queryFixtures.release = { cleared: false, reason: 'superseded' };
    ctx.chatCompletionSettings.chat_completion_source = 'custom';
    ctx.chatCompletionSettings.custom_url = 'https://api.apercus.ai/v1';
    ctx.chatCompletionSettings.custom_model = 'model-a';
    await mod.refreshStatus();
    await mod.refreshModels();
    await settle();
    chooseModel('model-b');
    mod.modelDialogConfirm.click();
    await settle();

    assert.equal(releaseCalls.length, 1);
    assert.equal(applyCalls.length, 1, 'must not restore the old snapshot');
    assert.equal(ctx.chatCompletionSettings.custom_url, 'https://third-party.example/v1');
    assert.equal(ctx.chatCompletionSettings.custom_model, 'model-other');
    assert.ok(lastToast('error').message.includes('已被新的接入接管'));
});

test('relay apply cancellation does not restore snapshot over a URL changed during save', async () => {
    resetAll();
    queryFixtures.status = relayStatus(['responses']);
    queryFixtures.apply = {
        status: 'prepared',
        model: 'model-b',
        face: 'responses',
        base_url: RESPONSES_RELAY_BASE,
    };
    queryFixtures.release = { cleared: true };
    ctx.chatCompletionSettings.chat_completion_source = 'custom';
    ctx.chatCompletionSettings.custom_url = 'https://api.apercus.ai/v1';
    ctx.chatCompletionSettings.custom_model = 'model-a';
    await mod.refreshStatus();
    await mod.refreshModels();
    await settle();
    const gate = {};
    gate.promise = new Promise((resolve) => { gate.resolve = resolve; });
    queryFixtures.saveGate = gate.promise;
    chooseModel('model-b');
    mod.modelDialogConfirm.click();
    await settle();
    // 落盘等待期间用户改到第三方目标：旧快照不得覆盖当前设置。
    ctx.chatCompletionSettings.custom_url = 'https://third-party.example/v1';
    ctx.chatCompletionSettings.custom_model = 'user-new-model';
    gate.resolve();
    await settle();
    await settle();

    assert.equal(releaseCalls.length, 1, 'release still clears plugin artifacts');
    assert.equal(relaySyncCalls.length, 0);
    assert.equal(applyCalls.length, 1);
    assert.equal(applyCalls[0].model, 'model-b');
    assert.equal(applyCalls[0].switchSource, false);
    assert.match(applyCalls[0].attempt_id, /^[A-Za-z0-9_-]{1,128}$/);
    assert.equal(ctx.chatCompletionSettings.custom_url, 'https://third-party.example/v1');
    assert.equal(ctx.chatCompletionSettings.custom_model, 'user-new-model');
});

test('relay apply cancellation after save restores previous settings inside cross-tab lock', async () => {
    resetAll();
    queryFixtures.status = relayStatus(['responses']);
    queryFixtures.apply = {
        status: 'prepared',
        model: 'model-b',
        face: 'responses',
        base_url: RESPONSES_RELAY_BASE,
    };
    queryFixtures.release = { cleared: true };
    queryFixtures.applyHandler = (requested) => (requested.model === 'model-a'
        ? { body: { status: 'applied', model: 'model-a' } }
        : null);
    ctx.chatCompletionSettings.chat_completion_source = 'custom';
    ctx.chatCompletionSettings.custom_url = 'https://api.apercus.ai/v1';
    ctx.chatCompletionSettings.custom_model = 'model-a';
    await mod.refreshStatus();
    await mod.refreshModels();
    await settle();
    const gate = {};
    gate.promise = new Promise((resolve) => { gate.resolve = resolve; });
    queryFixtures.saveGate = gate.promise;
    const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    let lockCalls = 0;
    Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        value: {
            locks: {
                request(name, fn) {
                    lockCalls += 1;
                    assert.equal(name, 'apercus-gateway-apply');
                    return fn();
                },
            },
        },
    });
    try {
        chooseModel('model-b');
        mod.modelDialogConfirm.click();
        await settle();
        mod.modelDialogCancel.click();
        gate.resolve();
        await settle();
        await settle();
    } finally {
        if (originalNavigator) Object.defineProperty(globalThis, 'navigator', originalNavigator);
        else delete globalThis.navigator;
    }

    assert.equal(lockCalls, 1);
    assert.equal(applyCalls.length, 2);
    assert.equal(applyCalls[0].model, 'model-b');
    assert.match(applyCalls[0].attempt_id, /^[A-Za-z0-9_-]{1,128}$/);
    assert.deepEqual(releaseCalls, [{
        attempt_id: applyCalls[0].attempt_id,
        auth_generation: TEST_GENERATION_A,
    }]);
    assertApplyCall(applyCalls[1], 'model-a', false);
    assert.equal(ctx.chatCompletionSettings.custom_url, 'https://api.apercus.ai/v1');
    assert.equal(ctx.chatCompletionSettings.custom_model, 'model-a');
    assert.ok(lastToast('warning').message.includes('已恢复原 Custom 设置'));
});

test('chat snapshot key restoration still runs when preset changes during restore persist', async () => {
    resetAll();
    queryFixtures.status = relayStatus(['responses']);
    queryFixtures.apply = {
        status: 'prepared',
        model: 'model-b',
        face: 'responses',
        base_url: RESPONSES_RELAY_BASE,
    };
    queryFixtures.applyHandler = (requested) => (requested.model === 'model-a'
        ? { body: { status: 'applied', model: 'model-a' } }
        : null);
    queryFixtures.release = { cleared: true };
    const syncGate = {};
    syncGate.promise = new Promise((resolve) => { syncGate.resolve = resolve; });
    queryFixtures.relaySyncDeferred = syncGate.promise;
    ctx.chatCompletionSettings.chat_completion_source = 'custom';
    ctx.chatCompletionSettings.custom_url = 'https://api.apercus.ai/v1';
    ctx.chatCompletionSettings.custom_model = 'model-a';
    await mod.refreshStatus();
    await mod.refreshModels();
    await settle();
    chooseModel('model-b');
    mod.modelDialogConfirm.click();
    await settle();
    assert.equal(relaySyncCalls.length, 0, 'relay-sync in flight');

    const restoreGate = {};
    restoreGate.promise = new Promise((resolve) => { restoreGate.resolve = resolve; });
    queryFixtures.saveGate = restoreGate.promise;
    mod.modelDialogCancel.click();
    syncGate.resolve();
    await settle();
    mod.onPresetChanged({
        apiId: 'openai',
        name: 'Preset B',
        preset: { temperature: 1 },
        settings: { bind_preset_to_connection: true },
    });
    restoreGate.resolve();
    await settle();
    await settle();

    assert.equal(releaseCalls.length, 1);
    assert.equal(applyCalls.length, 2);
    assertApplyCall(applyCalls[0], 'model-b', false);
    assertApplyCall(applyCalls[1], 'model-a', false);
    assert.equal(ctx.chatCompletionSettings.custom_url, 'https://api.apercus.ai/v1');
    assert.equal(ctx.chatCompletionSettings.custom_model, 'model-a');
});

test('non-chat relay-sync uncertainty keeps relay URL when cleanup cannot be confirmed', async () => {
    resetAll();
    queryFixtures.status = relayStatus(['responses']);
    queryFixtures.apply = {
        status: 'prepared',
        model: 'model-b',
        face: 'responses',
        base_url: RESPONSES_RELAY_BASE,
    };
    queryFixtures.relaySyncStatus = 502;
    queryFixtures.relaySync = { error: { code: 'custom_source_write_partial', message: '部分写入' } };
    queryFixtures.release = { cleared: false };
    ctx.chatCompletionSettings.chat_completion_source = 'custom';
    ctx.chatCompletionSettings.custom_url = 'https://third-party.example/v1';
    ctx.chatCompletionSettings.custom_model = 'old-model';
    await mod.refreshStatus();
    await mod.refreshModels();
    await settle();
    chooseModel('model-b');
    mod.modelDialogConfirm.click();
    await settle();

    assert.equal(releaseCalls.length, 1);
    assert.equal(ctx.chatCompletionSettings.custom_url, RESPONSES_RELAY_BASE,
        'uncertain cleanup must not roll back to a third-party URL');
    assert.equal(ctx.chatCompletionSettings.custom_model, 'model-b');
    assert.ok(lastToast('error').message.includes('已保留中继 URL'));
    assert.equal(mod.modelDialogConfirm.disabled, false);
});

test('cancelling while relay-sync is in flight releases the relay credential and keeps source unchanged', async () => {
    resetAll();
    queryFixtures.status = relayStatus(['responses']);
    queryFixtures.apply = {
        status: 'prepared',
        model: 'model-b',
        face: 'responses',
        base_url: RESPONSES_RELAY_BASE,
    };
    queryFixtures.applyHandler = (requested) => (requested.model === 'model-a'
        ? { body: { status: 'applied', model: 'model-a' } }
        : null);
    const gate = {};
    gate.promise = new Promise((resolve) => { gate.resolve = resolve; });
    queryFixtures.relaySyncDeferred = gate.promise;
    ctx.chatCompletionSettings.chat_completion_source = 'openai';
    await mod.refreshStatus();
    await mod.refreshModels();
    await settle();
    chooseModel('model-b');
    mod.modelDialogConfirm.click();
    await settle();
    assert.equal(relaySyncCalls.length, 0, 'relay-sync still in flight');
    mod.modelDialogCancel.click();
    gate.resolve();
    await settle();
    await settle();

    assert.equal(releaseCalls.length, 1);
    assert.equal(applyCalls.length, 2);
    assert.equal(applyCalls[0].model, 'model-b');
    assert.match(applyCalls[0].attempt_id, /^[A-Za-z0-9_-]{1,128}$/);
    assert.deepEqual(releaseCalls, [{
        attempt_id: applyCalls[0].attempt_id,
        auth_generation: TEST_GENERATION_A,
    }]);
    assertApplyCall(applyCalls[1], 'model-a', false);
    assert.equal(ctx.chatCompletionSettings.chat_completion_source, 'openai');
    assert.equal(ctx.chatCompletionSettings.custom_url, 'https://api.apercus.ai/v1');
    assert.equal(ctx.chatCompletionSettings.custom_model, 'model-a');
    assert.equal(mod.modelDialog.open, false);
    assert.ok(lastToast('warning').message.includes('已清理本次写入的 relay credential'));
});

test('relay-sync cancellation does not restore the old snapshot over newer cross-tab settings', async () => {
    resetAll();
    queryFixtures.status = relayStatus(['responses']);
    queryFixtures.apply = {
        status: 'prepared',
        model: 'model-b',
        face: 'responses',
        base_url: RESPONSES_RELAY_BASE,
    };
    queryFixtures.release = {
        cleared: true,
        url_cleared: false,
        current_custom_url: 'https://third-party.example/v1',
        current_custom_model: 'model-other',
    };
    const gate = {};
    gate.promise = new Promise((resolve) => { gate.resolve = resolve; });
    queryFixtures.relaySyncDeferred = gate.promise;
    ctx.chatCompletionSettings.chat_completion_source = 'custom';
    ctx.chatCompletionSettings.custom_url = 'https://api.apercus.ai/v1';
    ctx.chatCompletionSettings.custom_model = 'model-a';
    await mod.refreshStatus();
    await mod.refreshModels();
    await settle();
    chooseModel('model-b');
    mod.modelDialogConfirm.click();
    await settle();
    mod.modelDialogCancel.click();
    gate.resolve();
    await settle();
    await settle();

    assert.equal(releaseCalls.length, 1);
    assert.equal(applyCalls.length, 1, 'must not re-apply the old chat key over newer disk settings');
    assert.equal(ctx.chatCompletionSettings.custom_url, 'https://third-party.example/v1');
    assert.equal(ctx.chatCompletionSettings.custom_model, 'model-other');
    assert.equal(globalThis.document.nativeInputs.custom_api_url_text.value, 'https://third-party.example/v1');
    assert.equal(globalThis.document.nativeInputs.custom_model_id.value, 'model-other');
    assert.ok(lastToast('warning').message.includes('其他页面已修改 Custom 设置'));
});

test('chat apply binding_changed conflict skips restoring an old relay snapshot', async () => {
    resetAll();
    queryFixtures.applyStatus = 409;
    queryFixtures.apply = {
        error: {
            code: 'not_connected',
            message: '登录状态已变更，本次操作已取消，请重试。',
            binding_changed: true,
        },
    };
    ctx.chatCompletionSettings.chat_completion_source = 'custom';
    ctx.chatCompletionSettings.custom_url = RESPONSES_RELAY_BASE;
    ctx.chatCompletionSettings.custom_model = 'model-b';
    await mod.refreshStatus();
    await mod.refreshModels();
    await settle();
    chooseModel('model-a');
    mod.modelDialogConfirm.click();
    await settle();

    assert.equal(applyCalls.length, 1);
    assert.equal(releaseCalls.length, 0, 'must not issue restore prepare/release on the new binding');
    assert.equal(relaySyncCalls.length, 0, 'must not provision a relay credential on the new binding');
    assert.equal(ctx.chatCompletionSettings.custom_url, 'https://api.apercus.ai/v1');
    assert.equal(ctx.chatCompletionSettings.custom_model, 'model-a');
    assert.ok(lastToast('error').message.includes('登录或绑定状态已变更'));
});

test('relay-sync success delayed does not release a newer chat apply key', async () => {
    resetAll();
    queryFixtures.status = relayStatus(['responses']);
    queryFixtures.apply = {
        status: 'prepared',
        model: 'model-b',
        face: 'responses',
        base_url: RESPONSES_RELAY_BASE,
    };
    const gate = {};
    gate.promise = new Promise((resolve) => { gate.resolve = resolve; });
    queryFixtures.relaySyncDeferred = gate.promise;
    ctx.chatCompletionSettings.chat_completion_source = 'custom';
    ctx.chatCompletionSettings.custom_url = 'https://api.apercus.ai/v1';
    ctx.chatCompletionSettings.custom_model = 'model-a';
    await mod.refreshStatus();
    await mod.refreshModels();
    await settle();
    chooseModel('model-b');
    mod.modelDialogConfirm.click();
    await settle();
    // 另一标签页切回 chat 网关并写入新的网关 key。
    ctx.chatCompletionSettings.custom_url = 'https://api.apercus.ai/v1';
    ctx.chatCompletionSettings.custom_model = 'model-a';
    gate.resolve();
    await settle();
    await settle();

    assert.equal(releaseCalls.length, 0, 'must not release a newer chat apply key');
    assert.ok(lastToast('warning').message.includes('保留当前 Custom 设置与凭据'));
});

test('relay-sync failure does not release a newer chat apply key', async () => {
    resetAll();
    queryFixtures.status = relayStatus(['responses']);
    queryFixtures.apply = {
        status: 'prepared',
        model: 'model-b',
        face: 'responses',
        base_url: RESPONSES_RELAY_BASE,
    };
    queryFixtures.relaySyncStatus = 502;
    queryFixtures.relaySync = { error: { code: 'custom_source_write_partial', message: '部分写入' } };
    const gate = {};
    gate.promise = new Promise((resolve) => { gate.resolve = resolve; });
    queryFixtures.relaySyncDeferred = gate.promise;
    ctx.chatCompletionSettings.chat_completion_source = 'custom';
    ctx.chatCompletionSettings.custom_url = 'https://api.apercus.ai/v1';
    ctx.chatCompletionSettings.custom_model = 'model-a';
    await mod.refreshStatus();
    await mod.refreshModels();
    await settle();
    chooseModel('model-b');
    mod.modelDialogConfirm.click();
    await settle();
    ctx.chatCompletionSettings.custom_url = 'https://api.apercus.ai/v1';
    ctx.chatCompletionSettings.custom_model = 'model-a';
    gate.resolve();
    await settle();
    await settle();

    assert.equal(releaseCalls.length, 0, 'must not release a newer chat apply key');
    assert.ok(lastToast('error').message.includes('保留当前凭据'));
});

test('relay-sync failure passes attempt_id and preserves settings when release is superseded', async () => {
    resetAll();
    queryFixtures.status = relayStatus(['responses']);
    queryFixtures.apply = {
        status: 'prepared',
        model: 'model-b',
        face: 'responses',
        base_url: RESPONSES_RELAY_BASE,
    };
    queryFixtures.relaySyncStatus = 502;
    queryFixtures.relaySync = { error: { code: 'custom_source_write_partial', message: '部分写入' } };
    queryFixtures.release = { cleared: false, reason: 'superseded' };
    ctx.chatCompletionSettings.chat_completion_source = 'custom';
    ctx.chatCompletionSettings.custom_url = 'https://api.apercus.ai/v1';
    ctx.chatCompletionSettings.custom_model = 'model-a';
    await mod.refreshStatus();
    await mod.refreshModels();
    await settle();
    chooseModel('model-b');
    mod.modelDialogConfirm.click();
    await settle();

    assert.equal(applyCalls.length, 1);
    assert.match(applyCalls[0].attempt_id, /^[A-Za-z0-9_-]{1,128}$/);
    assert.deepEqual(releaseCalls, [{
        attempt_id: applyCalls[0].attempt_id,
        auth_generation: TEST_GENERATION_A,
    }]);
    assert.equal(ctx.chatCompletionSettings.custom_url, RESPONSES_RELAY_BASE);
    assert.equal(ctx.chatCompletionSettings.custom_model, 'model-b');
    assert.ok(lastToast('error').message.includes('保留当前凭据'));
    assert.ok(lastToast('error').message.includes('未清理'));
});

test('relay-sync cancellation still releases plugin credentials when URL moves to third party', async () => {
    resetAll();
    queryFixtures.status = relayStatus(['responses']);
    queryFixtures.apply = {
        status: 'prepared',
        model: 'model-b',
        face: 'responses',
        base_url: RESPONSES_RELAY_BASE,
    };
    queryFixtures.release = { cleared: true };
    const gate = {};
    gate.promise = new Promise((resolve) => { gate.resolve = resolve; });
    queryFixtures.relaySyncDeferred = gate.promise;
    ctx.chatCompletionSettings.chat_completion_source = 'custom';
    ctx.chatCompletionSettings.custom_url = 'https://api.apercus.ai/v1';
    ctx.chatCompletionSettings.custom_model = 'model-a';
    await mod.refreshStatus();
    await mod.refreshModels();
    await settle();
    chooseModel('model-b');
    mod.modelDialogConfirm.click();
    await settle();
    ctx.chatCompletionSettings.custom_url = 'https://third-party.example/v1';
    gate.resolve();
    await settle();
    await settle();

    assert.equal(releaseCalls.length, 1);
    assert.equal(ctx.chatCompletionSettings.custom_url, 'https://third-party.example/v1');
    assert.ok(lastToast('warning').message.includes('已清理本次写入的 relay credential'));
});

test('preset-before hook releases relay ownership even when the saved URL is still relay', async () => {
    resetAll();
    const listeners = ctx._listeners.oai_preset_changed_before || [];
    assert.ok(listeners.length >= 1);
    ctx.chatCompletionSettings.custom_url = RESPONSES_RELAY_BASE;
    ctx.chatCompletionSettings.custom_model = 'model-b';
    // 预设即将切到第三方 URL，而保存的 URL 仍是旧 relay 目标。
    await listeners[listeners.length - 1]({
        preset: { custom_url: 'https://third-before.example/v1' },
        settings: { bind_preset_to_connection: true },
        settingsToUpdate: { custom_url: ['#custom_api_url_text', 'custom_url', false, true] },
        presetName: 'Preset C',
    });
    assert.equal(releaseCalls.length, 1);
    assert.equal(ctx.chatCompletionSettings.custom_url, RESPONSES_RELAY_BASE,
        'hook itself does not rewrite settings; ST applies preset afterwards');

    // 预设即将切回网关 base（离开 relay 目标）同样释放。
    releaseCalls.length = 0;
    await listeners[listeners.length - 1]({
        preset: { custom_url: 'https://api.apercus.ai/v1' },
        settings: { bind_preset_to_connection: true },
        settingsToUpdate: { custom_url: ['#custom_api_url_text', 'custom_url', false, true] },
        presetName: 'Preset D',
    });
    assert.equal(releaseCalls.length, 1);

    // 预设不改 custom_url（仍是同一 relay 目标）时不清理。
    releaseCalls.length = 0;
    await listeners[listeners.length - 1]({
        preset: { temperature: 1 },
        settings: { bind_preset_to_connection: true },
        settingsToUpdate: {},
        presetName: 'Preset E',
    });
    assert.equal(releaseCalls.length, 0);
});

test('generation pre-check does not treat the plugin relay URL as non-gateway and skips B2', async () => {
    resetAll();
    ctx.chatCompletionSettings.custom_url = RESPONSES_RELAY_BASE;
    ctx.chatCompletionSettings.custom_model = 'model-b';
    const data = makeGenerateData({ custom_url: RESPONSES_RELAY_BASE, custom_include_body: '' });
    await mod.onChatCompletionSettingsReady(data);
    await settle();
    assert.equal(releaseCalls.length, 0, 'relay credential must not be cleaned before generation');
    assert.equal(data.custom_include_body, '', 'B2 must not inject on non-chat relay target');
});

test('model health renders option rates, nullable text rows and a collapsed block after the model list', async () => {
    resetAll();
    await mod.refreshModels();
    await settle();

    assert.equal(modelsCalls, 1);
    assert.equal(modelHealthCalls, 1);
    assert.equal(modelOption('model-a').textContent, 'model-a（当前模型 · 98%）');
    assert.equal(modelOption('model-b').textContent, 'model-b（未适配协议面 · 未知）');
    assert.equal(mod.els.modelHealthDetails.hidden, false);
    assert.equal(mod.els.modelHealthDetails.open, false);
    assert.equal(mod.els.modelHealthTitle.textContent, '模型表现（2）');
    const modelListIndex = mod.els.panel.children.indexOf(mod.els.modelsList);
    assert.ok(modelListIndex >= 0);
    assert.equal(mod.els.panel.children[modelListIndex + 1], mod.els.modelHealthDetails);
    assert.equal(mod.els.panel.children[modelListIndex + 2].textContent, '额度');
    const rows = textOf(mod.els.modelHealthRows);
    assert.ok(rows.includes('model-a · 成功率 98% · 样本 42 · 首字 P50 850 ms · 速度 P50 42.5 tok/s · 最近观测 12-15 08:09'));
    assert.ok(rows.includes('model-b · 成功率 未知 · 样本 0 · 首字 P50 — · 速度 P50 — · 最近观测 —'));
});

test('health-first parallel loading caches without rendering until the catalog succeeds', async () => {
    resetAll();
    const modelsGate = makeDeferred();
    queryFixtures.modelsDeferred = [{
        promise: modelsGate.promise,
        value: defaultQueryFixtures().models,
    }];
    const pending = mod.refreshModels();
    await settle();

    assert.equal(modelsCalls, 1);
    assert.equal(modelHealthCalls, 1);
    assert.ok(mod.state.modelHealth, '健康响应先到，应进入缓存');
    assert.equal(mod.state.models, null, '目录仍在途');
    assert.equal(mod.els.modelHealthDetails.hidden, true, '目录未就绪时不得显示健康块');
    assert.equal(mod.els.modelHealthRows.children.length, 0);

    modelsGate.resolve();
    await pending;
    await settle();
    assert.ok(mod.state.models);
    assert.equal(mod.els.modelHealthDetails.hidden, false);
    assert.equal(modelOption('model-a').textContent, 'model-a（当前模型 · 98%）');
    assert.ok(textOf(mod.els.modelHealthRows).includes('12-15 08:09'));
});

test('manual health refresh stays in place, updates labels and never refetches the catalog', async () => {
    resetAll();
    await mod.refreshModels();
    await settle();
    const optionA = modelOption('model-a');
    const optionB = modelOption('model-b');
    const selected = mod.els.modelsSelect.value;
    const modelsBefore = modelsCalls;
    const healthBefore = modelHealthCalls;
    mod.els.modelHealthDetails.open = true;

    const gate = makeDeferred();
    const fresh = defaultQueryFixtures().modelHealth;
    fresh.items = [{ ...fresh.items[0], success_rate: '0.90', sample_count: 5 }];
    queryFixtures.modelHealth = fresh;
    queryFixtures.modelHealthDeferred = [{ promise: gate.promise, value: fresh }];
    const event = mod.els.modelHealthRefresh.click();
    await settle();
    assert.equal(event.defaultPrevented, true);
    assert.equal(event.propagationStopped, true);
    assert.equal(mod.els.modelHealthDetails.open, true, '刷新不得改变折叠状态');
    assert.equal(modelHealthCalls, healthBefore + 1);
    assert.equal(modelsCalls, modelsBefore);
    assert.equal(mod.state.modelHealthPending, true);
    assert.equal(mod.els.modelHealthRefresh.disabled, true);

    await mod.refreshModelHealth();
    assert.equal(modelHealthCalls, healthBefore + 1, '在途刷新去重');
    gate.resolve();
    await settle();
    assert.equal(mod.state.modelHealthPending, false);
    assert.equal(mod.els.modelHealthRefresh.disabled, false);
    assert.equal(modelOption('model-a'), optionA, '标签应原地更新，不重建下拉框');
    assert.equal(modelOption('model-b'), optionB);
    assert.equal(modelOption('model-a').textContent, 'model-a（当前模型 · 90%）');
    assert.equal(modelOption('model-b').textContent, 'model-b（未适配协议面 · 未知）',
        '健康响应缺模型条目时显示未知');
    assert.equal(mod.els.modelsSelect.value, selected);
    assert.ok(textOf(mod.els.modelHealthRows).includes('成功率 90%'));
    assert.equal(textOf(mod.els.modelHealthRows).includes('成功率 98%'), false);
    assert.equal(modelsCalls, modelsBefore);

    mod.els.modelHealthDetails.open = false;
    const collapsedEvent = mod.els.modelHealthRefresh.click();
    await settle();
    assert.equal(collapsedEvent.defaultPrevented, true);
    assert.equal(collapsedEvent.propagationStopped, true);
    assert.equal(mod.els.modelHealthDetails.open, false, '折叠状态下刷新也不得展开');
    assert.equal(modelHealthCalls, healthBefore + 2);
    assert.equal(modelsCalls, modelsBefore);
});

test('health refresh syncs popover option labels and preserves the selected model', async () => {
    resetAll();
    await mod.refreshStatus();
    await settle();
    await mod.refreshModels();
    await settle();
    mod.openPopover();
    await settle();
    const panelSelect = mod.els.modelsSelect;
    const popoverSelect = mod.els.popover.modelSelect;
    const popoverOption = (name) => popoverSelect.children.find((option) => option.value === name) || null;
    const popoverOptionA = popoverOption('model-a');
    const popoverOptionB = popoverOption('model-b');
    assert.equal(panelSelect.value, 'model-a');
    assert.equal(popoverSelect.value, 'model-a');
    assert.equal(popoverOptionA.textContent, 'model-a（当前模型 · 98%）');

    const fresh = defaultQueryFixtures().modelHealth;
    fresh.items = [{ ...fresh.items[0], success_rate: '0.90', sample_count: 5 }];
    queryFixtures.modelHealth = fresh;
    await mod.refreshModelHealth();
    await settle();

    assert.equal(modelOption('model-a').textContent, 'model-a（当前模型 · 90%）');
    assert.equal(popoverOption('model-a').textContent, 'model-a（当前模型 · 90%）');
    assert.equal(popoverOption('model-b').textContent, 'model-b（未适配协议面 · 未知）');
    assert.equal(popoverOption('model-a'), popoverOptionA, '悬浮窗选项原地改字，不重建节点');
    assert.equal(popoverOption('model-b'), popoverOptionB, '悬浮窗选项原地改字，不重建节点');
    assert.equal(panelSelect.value, 'model-a');
    assert.equal(popoverSelect.value, 'model-a');
    assert.equal(mod.els.popover.root.hidden, false);
    mod.closePopover(false);
    mod.stopStatusRefresh();
});

test('model health accepts a full 500-entry maximum-name response above 256 KiB', async () => {
    resetAll();
    await mod.refreshModels();
    await settle();
    const items = Array.from({ length: 500 }, (_, index) => ({
        name: `m${String(index).padStart(4, '0')}${'x'.repeat(507)}`,
        success_rate: '0.98',
        sample_count: 1,
        ttft_ms_p50: 100,
        tps_p50: 12.5,
        last_observed_at: '2026-12-15T00:00:00Z',
    }));
    const payload = { items };
    const encoded = JSON.stringify(payload);
    assert.ok(encoded.length > 262144, `expected payload above 256 KiB, got ${encoded.length}`);
    assert.ok(encoded.length < 524288, `expected payload below 512 KiB, got ${encoded.length}`);
    queryFixtures.modelHealth = payload;
    await mod.refreshModelHealth();
    await settle();

    assert.equal(mod.state.modelHealthError, null);
    assert.equal(mod.state.modelHealth.items.length, 500);
    assert.equal(mod.els.modelHealthTitle.textContent, '模型表现（500）');
    assert.equal(mod.els.modelHealthRows.children.length, 500);
});

test('model health accepts exactly 512 KiB and rejects one byte over', async () => {
    resetAll();
    await mod.refreshModels();
    await settle();
    const withSize = (value, size) => {
        const probe = JSON.stringify({ ...value, padding: '' });
        return { ...value, padding: 'x'.repeat(size - probe.length) };
    };
    const exact = withSize(defaultQueryFixtures().modelHealth, 524288);
    assert.equal(Buffer.byteLength(JSON.stringify(exact), 'utf8'), 524288);
    queryFixtures.modelHealth = exact;
    await mod.refreshModelHealth();
    await settle();
    assert.equal(mod.state.modelHealthError, null);
    assert.equal(mod.state.modelHealth.items.length, defaultQueryFixtures().modelHealth.items.length);

    const over = withSize(defaultQueryFixtures().modelHealth, 524289);
    assert.equal(Buffer.byteLength(JSON.stringify(over), 'utf8'), 524289);
    queryFixtures.modelHealth = over;
    await mod.refreshModelHealth();
    await settle();
    assert.equal(mod.state.modelHealth, null);
    assert.ok(mod.state.modelHealthError.includes('response_too_large'));
});

test('health failure drops only rate segments and hides rows again for an empty catalog', async () => {
    resetAll();
    await mod.refreshModels();
    await settle();
    mod.els.modelHealthDetails.open = true;
    queryFixtures.modelHealthError = {
        status: 502,
        code: 'upstream_unavailable',
        message: '暂时不可用',
    };
    await mod.refreshModelHealth();
    await settle();

    assert.equal(mod.state.modelHealth, null);
    assert.ok(mod.state.modelHealthError.includes('upstream_unavailable'));
    assert.equal(modelOption('model-a').textContent, 'model-a（当前模型）');
    assert.equal(modelOption('model-b').textContent, 'model-b（未适配协议面）');
    assert.equal(mod.els.modelHealthDetails.hidden, false);
    assert.equal(textOf(mod.els.modelHealthRows).trim(), '表现数据暂不可用。');

    queryFixtures.models = { items: [] };
    delete queryFixtures.modelHealthError;
    await mod.refreshModels();
    await settle();
    assert.equal(mod.state.models.items.length, 0);
    assert.equal(mod.els.modelHealthDetails.hidden, true);
    assert.equal(mod.els.modelHealthRows.children.length, 0);
});

test('a refresh after a health failure shows loading in flight, then the fresh result', async () => {
    resetAll();
    await mod.refreshModels();
    await settle();
    mod.els.modelHealthDetails.open = true;
    queryFixtures.modelHealthError = {
        status: 502,
        code: 'upstream_unavailable',
        message: '暂时不可用',
    };
    await mod.refreshModelHealth();
    await settle();
    assert.equal(textOf(mod.els.modelHealthRows).trim(), '表现数据暂不可用。');

    // 再次刷新：在途期间必须显示读取中，而不是沿用上一轮的失败文案。
    const gate = makeDeferred();
    queryFixtures.modelHealthDeferred = [{ promise: gate.promise, value: defaultQueryFixtures().modelHealth }];
    const pending = mod.refreshModelHealth();
    await settle();
    assert.equal(mod.state.modelHealthPending, true);
    assert.equal(textOf(mod.els.modelHealthRows).trim(), '正在读取模型表现…');

    gate.resolve();
    await pending;
    await settle();
    assert.equal(mod.state.modelHealthPending, false);
    assert.equal(mod.state.modelHealthError, null);
    assert.equal(textOf(mod.els.modelHealthRows).includes('model-a · 成功率 98%'), true);
});

test('a login-invalid health response hides the block after status confirms invalid', async () => {
    resetAll();
    await mod.refreshModels();
    await settle();
    mod.els.modelHealthDetails.open = true;
    queryFixtures.modelHealthError = {
        status: 409,
        code: 'not_connected',
        message: '登录已失效，请重新连接',
    };
    queryFixtures.status = {
        ...statusPayload(),
        state: 'invalid',
        reason: 'login_invalidated',
    };
    delete queryFixtures.status.username;
    await mod.refreshModelHealth();
    await settle();

    assert.equal(mod.state.status.value.state, 'invalid');
    assert.equal(mod.state.modelHealth, null);
    assert.equal(mod.state.modelHealthPending, false);
    assert.equal(mod.els.modelHealthDetails.hidden, true);
    assert.equal(mod.els.modelHealthRows.children.length, 0);
    assert.equal(mod.els.modelHealthRefresh.disabled, true);
    assert.equal(textOf(mod.els.modelsSelect).includes('98%'), false);
});

test('apply-model failure rolls custom_url/custom_model back and keeps the source unchanged', async () => {
    resetAll();
    ctx.chatCompletionSettings.custom_url = 'https://user.example/v1';
    ctx.chatCompletionSettings.custom_model = 'user-model';
    ctx.chatCompletionSettings.chat_completion_source = 'openai';
    queryFixtures.applyStatus = 502;
    queryFixtures.apply = { error: { code: 'custom_source_write_failed', message: '写失败' } };
    await mod.refreshModels();
    await settle();
    chooseModel('model-a');
    mod.modelDialogConfirm.click();
    await settle();

    assert.equal(applyCalls.length, 1);
    // U1：已先写入插件值（并保存），失败后回滚到原值并再次保存。
    assert.equal(ctx.chatCompletionSettings.custom_url, 'https://user.example/v1');
    assert.equal(ctx.chatCompletionSettings.custom_model, 'user-model');
    assert.equal(ctx.chatCompletionSettings.chat_completion_source, 'openai');
    assert.ok(saveCount >= 2);
    assert.ok(lastToast('error').message.includes('模型接入失败'));
    assert.ok(lastToast('error').message.includes('已回滚'));
});

test('invalid H/K strings keep balance rows visible and render H/K as unknown (S9)', async () => {
    resetAll();
    queryFixtures.balance = {
        ...defaultQueryFixtures().balance,
        penalty_input_threshold: '1.5',
        penalty_multiplier: '-1',
    };
    await mod.refreshBalance();
    await settle();
    assert.equal(mod.state.balance !== null, true);
    assert.equal(mod.state.balance.permanent_balance, '1.000000');
    const rows = mod.els.balanceList.children.map((row) => textOf(row));
    assert.ok(rows.some((line) => line.includes('大输入惩罚阈值 H') && line.includes('未知')));
    assert.ok(rows.some((line) => line.includes('倍率 K') && line.includes('未知')));
    assert.ok(mod.els.balanceNote.textContent.includes('每日') === false);
});

test('balance shows H/K rows, unknown values, and a non-zero-free failure note', async () => {
    resetAll();
    queryFixtures.balance = {
        ...defaultQueryFixtures().balance,
        penalty_input_threshold: undefined,
        penalty_multiplier: undefined,
    };
    await mod.refreshBalance();
    await settle();
    assert.equal(mod.state.balance && mod.state.balance.permanent_balance, '1.000000');
    const rows = mod.els.balanceList.children.map((row) => textOf(row));
    assert.ok(rows.some((line) => line.includes('大输入惩罚阈值 H') && line.includes('未知')));
    assert.ok(rows.some((line) => line.includes('倍率 K') && line.includes('未知')));

    queryFixtures.balanceError = { status: 502, code: 'upstream_unavailable', message: '网关暂时不可用' };
    await mod.refreshBalance();
    await settle();
    assert.equal(mod.state.balance, null);
    assert.ok(mod.els.balanceNote.textContent.startsWith('暂时无法获取额度'));
    assert.equal(textOf(mod.els.balanceList).includes('0.000000'), false);
    assert.equal(mod.state.status.value.state, 'authorized');
});

test('stale balance renders the live quota tier plus a fixed portal link', async () => {
    resetAll();
    queryFixtures.balance = { ...defaultQueryFixtures().balance, wallet_stale: true };
    await mod.refreshBalance();
    await settle();
    const rows = mod.els.balanceList.children.map((row) => textOf(row));
    assert.ok(rows.some((line) => line.includes('周额度档位') && line.includes('5.000000')));
    assert.ok(rows.some((line) => line.includes('本周剩余 / 余额 / 欠额') && line.includes('请到门户查看')));
    // 旧账本数值不得出现在面板上。
    assert.equal(textOf(mod.els.balanceList).includes('2.500000'), false);
    assert.equal(textOf(mod.els.balanceList).includes('0.000000'), false);
    const link = mod.els.balanceList.children
        .flatMap((row) => row.children)
        .find((node) => node.tagName === 'A');
    assert.equal(link.href, 'https://gateway.apercus.ai/portal/billing');
    assert.equal(link.rel, 'noopener noreferrer');
    assert.equal(link.target, '_blank');
    assert.ok(mod.els.balanceNote.textContent.includes('门户'));
});

test('context metering panel renders the local/official/actual view without ST token counters', async () => {
    resetAll();
    let stCounterCalls = 0;
    ctx.getTokenCountAsync = async () => { stCounterCalls += 1; return 123; };
    mod.renderContextMeter({
        status: 'official_preview',
        budget: 63000,
        total: 45000,
        remaining: 18000,
        percent: 71.4,
        level: 'near',
        accuracy: 'exact',
        uncalibrated: false,
        calibrationStatus: 'official',
        basis: 'official_preview',
        components: [
            { id: 'preset', kind: 'preset', label: '预设提示', tokens: 30000, accuracy: 'rough' },
            { id: 'history', kind: 'history', label: '历史对话', tokens: 15000, accuracy: 'rough' },
        ],
        breakdown: { fixedTokens: 30000, historyTokens: 15000, recallReserve: 0, draftTokens: 0, framingTokens: 0 },
    });
    const badge = findById(mod.els.root, 'apercus_memory_token_badge');
    const summary = findById(mod.els.root, 'apercus_memory_token_summary');
    const meta = findById(mod.els.root, 'apercus_memory_token_meta');
    const bar = findById(mod.els.root, 'apercus_memory_token_bar');
    const breakdown = findById(mod.els.root, 'apercus_memory_token_breakdown');
    assert.equal(badge.textContent, '官方预检');
    assert.ok(summary.textContent.includes('当前 45,000 / 预算 63,000'));
    assert.ok(summary.textContent.includes('剩余 18,000'));
    assert.ok(meta.textContent.includes('准确度：精确'));
    assert.ok(meta.textContent.includes('官方预检'));
    assert.equal(bar.style.width, '71.4%');
    assert.equal(bar.children.length, 2);
    assert.equal(breakdown.parentElement.open, false, 'component breakdown collapsed by default');
    assert.ok(textOf(breakdown).includes('预设提示'));
    assert.ok(mod.els.meterLine.textContent.includes('45,000 / 预算 63,000'));

    mod.renderContextMeter({ status: 'unavailable' });
    assert.equal(badge.textContent, '计数不可用');
    await mod.onGenerateAfterData({ prompt: [{ role: 'user', content: 'x'.repeat(500) }] }, false);
    await mod.onGenerateAfterData({ prompt: [{ role: 'user', content: 'x'.repeat(500) }, { role: 'assistant', content: 'y' }] }, true);
    await mod.estimateContextMeter();
    await settle();
    assert.equal(stCounterCalls, 0, 'ST getTokenCountAsync is never called');
});

test('draft focusout refreshes local preview without typing counts or official calibration', async () => {
    await prepareMemoryContext();
    const input = globalThis.document.nativeInputs.send_textarea;
    const meter = mod.contextMeter;
    const before = meter.getView();
    assert.equal(before.breakdown.draftTokens, 512);

    input.value = 'draft text typed before blur '.repeat(4);
    await settle();
    assert.equal(meter.getView().breakdown.draftTokens, 512, 'typing alone is ignored');

    for (const handler of input.listeners.focusout || []) {
        handler({ target: input, type: 'focusout' });
    }
    await waitFor(() => meter.getView().breakdown.draftTokens !== 512);
    const after = meter.getView();
    assert.ok(after.breakdown.draftTokens > 0 && after.breakdown.draftTokens < 512);
    assert.notEqual(after.total, before.total);
    const draftRow = after.components.find((component) => component.id === 'draft_reserve');
    assert.equal(draftRow.tokens, after.breakdown.draftTokens);
});

test('UI fetch observer installs, bypasses plugin requests, and records real generation usage', async () => {
    await prepareMemoryContext();
    const observerFetch = globalThis.fetch;
    try {
        assert.ok(mod.memoryFeature, 'memory feature starts with the full event set');
        assert.equal(mod.contextObserver.installed, true);
        assert.notEqual(observerFetch, fetchImpl, 'global fetch is wrapped by the observer');
        assert.equal(globalThis[Symbol.for('apercus.gateway.fetchObserver')], mod.contextObserver);

        // Plugin requests use the native fetch captured before the wrapper.
        globalThis.fetch = () => { throw new Error('plugin request must not use global wrapper'); };
        await mod.refreshStatus();
        await settle();
        assert.equal(mod.state.status && mod.state.status.ok, true);
        assert.ok(fetchEvents.includes('/status'));
        globalThis.fetch = observerFetch;

        const data = {
            type: 'normal',
            chat_completion_source: 'custom',
            custom_url: 'https://api.apercus.ai/v1',
            model: 'gpt-4o',
            messages: [{ role: 'user', content: 'secret prompt body' }],
        };
        await fireWith('generation_started', 'normal', {}, false);
        assert.equal(mod.contextObserver.getState().armed.type, 'normal');
        await fireWith('chat_completion_settings_ready', data);
        const permitState = mod.contextObserver.getState();
        assert.ok(permitState.permit, 'permit is armed after settings-ready');
        assert.equal(permitState.permit.model, 'gpt-4o');
        const expectedSeq = permitState.permit.requestSeq;

        let cloneCount = 0;
        const responseBody = {
            choices: [{ message: { content: 'ok' } }],
            apercus: {
                usage: { input_tokens: 150, output_tokens: 20, cached_tokens: 0 },
                model: 'gpt-4o',
                source: 'actual',
                accuracy: 'exact',
                scope: 'request',
                tokenizer: { ...LOCAL_TOKENIZER },
            },
        };
        chatFetchHandler = async (url) => {
            assert.equal(url, '/api/backends/chat-completions/generate');
            const response = new Response(JSON.stringify(responseBody), {
                status: 200,
                headers: { 'content-type': 'application/json' },
            });
            const originalClone = response.clone.bind(response);
            response.clone = () => {
                cloneCount += 1;
                return originalClone();
            };
            return response;
        };
        const body = JSON.stringify(data);
        const returned = await globalThis.fetch('/api/backends/chat-completions/generate', {
            method: 'POST',
            body,
        });
        assert.equal(returned.status, 200);
        assert.deepEqual(await returned.json(), responseBody);
        assert.equal(chatFetchCalls.length, 1);
        assert.equal(chatFetchCalls[0].body, body);
        assert.ok(await waitFor(() => {
            const current = mod.contextMeter.getView();
            return current.actual && current.actual.anchored === true;
        }), 'actual usage anchor recorded');
        const view = mod.contextMeter.getView();
        assert.equal(view.status, 'actual');
        assert.equal(view.basis, 'actual_anchor');
        assert.equal(view.actual.totalInputTokens, 150);
        assert.equal(view.actual.requestSeq, expectedSeq);
        assert.equal(view.anchor.anchorTotal, 150);
        assert.equal(cloneCount, 1);
        assert.equal(JSON.stringify(mod.contextObserver.getState()).includes('secret prompt body'), false);
        assert.equal(JSON.stringify(mod.contextObserver.getState()).includes(body), false);
        await fireWith('generation_ended', 1);
        assert.equal(mod.contextObserver.getState().armed, null);
    } finally {
        globalThis.fetch = observerFetch;
        chatFetchHandler = null;
        mod.contextMeter.reset();
    }
});

test('single-chat calibration dry-run preserves prompts and characterId and reports official preview', async () => {
    await prepareMemoryContext({
        characterId: 'char-a',
        chat: [{ is_user: true, mes: 'hello', name: 'You' }],
    });
    try {
        globalThis.__AG_TEST_HOST_GENERATING__ = false;
        globalThis.__AG_TEST_SCRIPT_MODULE__ = {
            isGenerating: () => globalThis.__AG_TEST_HOST_GENERATING__,
            setCharacterId(value) { ctx.characterId = value; },
        };
        globalThis.__AG_TEST_IMPORT_SCRIPT__ = async () => globalThis.__AG_TEST_SCRIPT_MODULE__;
        ctx.worldInfo = 'SECRET WORLD INFO';
        ctx.extensionPrompts = {
            'apercus_state_alice.png': { value: 'STATE ALIVE', position: 0, depth: 4, scan: false, role: 0 },
            other_prompt: { value: 'KEEP' },
        };
        let generateCalls = 0;
        let promptDuringDryRun = null;
        ctx.generate = async (type, options, dryRun) => {
            generateCalls += 1;
            assert.equal(type, 'normal');
            assert.equal(dryRun, true);
            await fireWith('generation_started', type, options || {}, true);
            promptDuringDryRun = ctx.extensionPrompts['apercus_state_alice.png']?.value;
            ctx.extensionPrompts['apercus_state_alice.png'] = { value: 'MUTATED' };
            ctx.extensionPrompts['apercus_state_temp'] = { value: 'TEMP' };
            await fireWith('generate_after_data', {
                prompt: [{ role: 'user', content: 'assembled prompt' }],
            }, true);
        };
        memoryQueue.push({
            payload: {
                status: 'ok',
                model: 'gpt-4o',
                total: 1234,
                accuracy: 'exact',
                scope: 'request',
                countedBy: 'official_count',
                tokenizer: { ...LOCAL_TOKENIZER },
            },
        });
        await mod.contextMeter.refreshLocalNow({ calibrate: true });
        await mod.contextMeter.waitForCalibration();
        await settle();

        assert.equal(generateCalls, 1);
        assert.equal(promptDuringDryRun, 'STATE ALIVE', 'runtime skips state prompt cleanup for calibration dry-run');
        assert.equal(ctx.extensionPrompts['apercus_state_alice.png'].value, 'STATE ALIVE');
        assert.equal(Object.hasOwn(ctx.extensionPrompts, 'apercus_state_temp'), false);
        assert.equal(ctx.extensionPrompts.other_prompt.value, 'KEEP');
        assert.equal(ctx.characterId, 'char-a');
        assert.equal(memoryCalls.length, 1);
        assert.equal(memoryCalls[0].path, '/memory/count');
        assert.equal(memoryCalls[0].body.model, 'gpt-4o');
        assert.deepEqual(memoryCalls[0].body.messages, [{ role: 'user', content: 'assembled prompt' }]);
        const view = mod.contextMeter.getView();
        assert.equal(view.calibrationStatus, 'official');
        assert.equal(view.uncalibrated, false);
        assert.equal(view.status, 'official_preview');
        assert.equal(view.total, 1234);
        assert.equal(view.components.some((item) => item.kind === 'worldbook' || item.id === 'worldbook'), false);
        assert.equal(JSON.stringify(view).includes('SECRET WORLD INFO'), false);
    } finally {
        delete globalThis.__AG_TEST_HOST_GENERATING__;
        delete globalThis.__AG_TEST_SCRIPT_MODULE__;
        delete globalThis.__AG_TEST_IMPORT_SCRIPT__;
        mod.contextMeter.reset();
    }
});

test('a real generation start waits for an in-flight calibration dry-run (single flight)', async () => {
    await prepareMemoryContext({ characterId: 'char-a' });
    try {
        globalThis.__AG_TEST_HOST_GENERATING__ = false;
        globalThis.__AG_TEST_SCRIPT_MODULE__ = {
            isGenerating: () => globalThis.__AG_TEST_HOST_GENERATING__,
            setCharacterId(value) { ctx.characterId = value; },
        };
        globalThis.__AG_TEST_IMPORT_SCRIPT__ = async () => globalThis.__AG_TEST_SCRIPT_MODULE__;
        let generateCalls = 0;
        let releaseDryRun = null;
        ctx.generate = () => {
            generateCalls += 1;
            return new Promise((resolve) => { releaseDryRun = resolve; });
        };
        await mod.contextMeter.refreshLocalNow({ calibrate: true });
        await mod.contextMeter.refreshLocalNow({ calibrate: true });
        await waitFor(() => typeof releaseDryRun === 'function');
        assert.equal(generateCalls, 1, 'calibration is single-flight');

        let started = false;
        const startPromise = fireWith('generation_started', 'normal', {}, false).then(() => {
            started = true;
        });
        await settle();
        assert.equal(started, false, 'real generation is gated behind calibration');
        assert.equal(mod.contextObserver.getState().armed, null, 'runtime handler did not run before the gate');
        releaseDryRun();
        await startPromise;
        assert.equal(started, true);
        assert.equal(generateCalls, 1);
        assert.equal(mod.contextObserver.getState().armed.type, 'normal');
        await fireWith('generation_ended', 0);
    } finally {
        delete globalThis.__AG_TEST_HOST_GENERATING__;
        delete globalThis.__AG_TEST_SCRIPT_MODULE__;
        delete globalThis.__AG_TEST_IMPORT_SCRIPT__;
        mod.contextMeter.reset();
    }
});

test('official preview skips prompt and character restores and discards result on chat target change', async () => {
    for (const mutation of ['chatId', 'groupId', 'characterId', 'chat']) {
        await prepareMemoryContext({
            characterId: 'char-a',
            chat: [{ is_user: true, mes: 'hello', name: 'You' }],
        });
        try {
            globalThis.__AG_TEST_HOST_GENERATING__ = false;
            let setCharacterCalls = 0;
            globalThis.__AG_TEST_SCRIPT_MODULE__ = {
                isGenerating: () => globalThis.__AG_TEST_HOST_GENERATING__,
                setCharacterId(value) { setCharacterCalls += 1; ctx.characterId = value; },
            };
            globalThis.__AG_TEST_IMPORT_SCRIPT__ = async () => globalThis.__AG_TEST_SCRIPT_MODULE__;
            ctx.extensionPrompts = {
                'apercus_state_alice.png': { value: 'STATE ALIVE', position: 0, depth: 4, scan: false, role: 0 },
                other_prompt: { value: 'KEEP' },
            };
            let generateCalls = 0;
            ctx.generate = async (type, options, dryRun) => {
                generateCalls += 1;
                assert.equal(dryRun, true);
                await fireWith('generation_started', type, options || {}, true);
                ctx.extensionPrompts['apercus_state_alice.png'] = { value: 'MUTATED' };
                ctx.extensionPrompts['apercus_state_temp'] = { value: 'TEMP' };
                if (mutation === 'chatId') ctx.chatId = 'chat-2';
                if (mutation === 'groupId') ctx.groupId = 'group-2';
                if (mutation === 'characterId') ctx.characterId = 'char-copy';
                if (mutation === 'chat') ctx.chat = [{ is_user: true, mes: 'new chat' }];
                await fireWith('generate_after_data', {
                    prompt: [{ role: 'user', content: `assembled ${mutation}` }],
                }, true);
            };
            memoryQueue.push({
                payload: {
                    status: 'ok',
                    model: 'gpt-4o',
                    total: 999,
                    accuracy: 'exact',
                    scope: 'request',
                    countedBy: 'official_count',
                    tokenizer: { ...LOCAL_TOKENIZER },
                },
            });
            await mod.contextMeter.refreshLocalNow({ calibrate: true });
            await mod.contextMeter.waitForCalibration();
            await settle();
            assert.equal(generateCalls, 1, `${mutation}: dry-run ran`);
            assert.equal(memoryCalls.length, 0, `${mutation}: official result discarded`);
            assert.equal(setCharacterCalls, 0, `${mutation}: character restore skipped`);
            const expectedCharacterId = mutation === 'characterId' ? 'char-copy' : 'char-a';
            assert.equal(ctx.characterId, expectedCharacterId, `${mutation}: character not restored`);
            assert.equal(ctx.extensionPrompts['apercus_state_alice.png'].value, 'MUTATED');
            assert.equal(ctx.extensionPrompts['apercus_state_temp'].value, 'TEMP');
            assert.equal(ctx.extensionPrompts.other_prompt.value, 'KEEP');
            const view = mod.contextMeter.getView();
            assert.equal(view.official, null, `${mutation}: official preview discarded`);
            assert.notEqual(view.calibrationStatus, 'official');
        } finally {
            delete globalThis.__AG_TEST_HOST_GENERATING__;
            delete globalThis.__AG_TEST_SCRIPT_MODULE__;
            delete globalThis.__AG_TEST_IMPORT_SCRIPT__;
            mod.contextMeter.reset();
            mod.contextObserver.reset();
        }
    }
});

test('calibration dry-run preserves an armed real-generation observer permit', async () => {
    await prepareMemoryContext({ characterId: 'char-a' });
    try {
        globalThis.__AG_TEST_HOST_GENERATING__ = false;
        globalThis.__AG_TEST_SCRIPT_MODULE__ = {
            isGenerating: () => globalThis.__AG_TEST_HOST_GENERATING__,
            setCharacterId(value) { ctx.characterId = value; },
        };
        globalThis.__AG_TEST_IMPORT_SCRIPT__ = async () => globalThis.__AG_TEST_SCRIPT_MODULE__;
        ctx.generate = async (type, options, dryRun) => {
            assert.equal(dryRun, true);
            await fireWith('generation_started', type, options || {}, true);
            await fireWith('generate_after_data', {
                prompt: [{ role: 'user', content: 'assembled prompt' }],
            }, true);
        };
        memoryQueue.push({
            payload: {
                status: 'ok',
                model: 'gpt-4o',
                total: 1234,
                accuracy: 'exact',
                scope: 'request',
                countedBy: 'official_count',
                tokenizer: { ...LOCAL_TOKENIZER },
            },
        });
        await fireWith('generation_started', 'normal', {}, false);
        await fireWith('chat_completion_settings_ready', {
            type: 'normal',
            chat_completion_source: 'custom',
            custom_url: 'https://api.apercus.ai/v1',
            model: 'gpt-4o',
            messages: [{ role: 'user', content: 'real request' }],
        });
        const before = mod.contextObserver.getState().permit;
        assert.ok(before && before.requestSeq, 'real generation permit armed');
        await mod.contextMeter.refreshLocalNow({ calibrate: true });
        await mod.contextMeter.waitForCalibration();
        await settle();
        const after = mod.contextObserver.getState().permit;
        assert.ok(after, 'calibration dry-run did not clear the real permit');
        assert.equal(after.requestSeq, before.requestSeq);
        assert.deepEqual(after.fingerprint, before.fingerprint);
        assert.equal(mod.contextMeter.getView().calibrationStatus, 'official');
    } finally {
        delete globalThis.__AG_TEST_HOST_GENERATING__;
        delete globalThis.__AG_TEST_SCRIPT_MODULE__;
        delete globalThis.__AG_TEST_IMPORT_SCRIPT__;
        mod.contextMeter.reset();
        mod.contextObserver.reset();
    }
});

test('generation start gate waits for the calibration preview stage, not the untimed official count', async () => {
    await prepareMemoryContext({ characterId: 'char-a' });
    let releaseCount = null;
    try {
        globalThis.__AG_TEST_HOST_GENERATING__ = false;
        globalThis.__AG_TEST_SCRIPT_MODULE__ = {
            isGenerating: () => globalThis.__AG_TEST_HOST_GENERATING__,
            setCharacterId(value) { ctx.characterId = value; },
        };
        globalThis.__AG_TEST_IMPORT_SCRIPT__ = async () => globalThis.__AG_TEST_SCRIPT_MODULE__;
        let generateCalls = 0;
        ctx.generate = async (type, options, dryRun) => {
            generateCalls += 1;
            assert.equal(dryRun, true);
            await fireWith('generation_started', type, options || {}, true);
            await fireWith('generate_after_data', {
                prompt: [{ role: 'user', content: 'assembled prompt' }],
            }, true);
        };
        memoryQueue.push({
            payload: {
                status: 'ok',
                model: 'gpt-4o',
                total: 4321,
                accuracy: 'exact',
                scope: 'request',
                countedBy: 'official_count',
                tokenizer: { ...LOCAL_TOKENIZER },
            },
        });
        queryFixtures.memoryDeferred = new Promise((resolve) => { releaseCount = resolve; });
        await mod.contextMeter.refreshLocalNow({ calibrate: true });
        assert.ok(await waitFor(() => memoryCalls.some((call) => call.path === '/memory/count')), 'official count request in flight');
        assert.equal(mod.contextMeter.getCalibrationState().inFlight, true);
        let timer = null;
        const outcome = await Promise.race([
            fireWith('generation_started', 'normal', {}, false).then(() => 'started'),
            new Promise((resolve) => { timer = setTimeout(() => resolve('blocked'), 250); }),
        ]);
        clearTimeout(timer);
        assert.equal(outcome, 'started', 'gate did not await the untimed /memory/count request');
        assert.equal(generateCalls, 1);
        assert.equal(mod.contextObserver.getState().armed?.type, 'normal');
        assert.equal(mod.contextMeter.getCalibrationState().inFlight, true, 'official count still in flight');
        releaseCount();
        releaseCount = null;
        assert.ok(await waitFor(() => mod.contextMeter.getCalibrationState().inFlight === false));
        await settle();
        const view = mod.contextMeter.getView();
        assert.notEqual(view.calibrationStatus, 'official');
        assert.equal(view.official, null, 'stale official count result discarded');
        assert.equal(view.uncalibrated, true);
    } finally {
        if (releaseCount) releaseCount();
        if (queryFixtures) queryFixtures.memoryDeferred = null;
        delete globalThis.__AG_TEST_HOST_GENERATING__;
        delete globalThis.__AG_TEST_SCRIPT_MODULE__;
        delete globalThis.__AG_TEST_IMPORT_SCRIPT__;
        mod.contextMeter.reset();
        mod.contextObserver.reset();
    }
});

test('group chat skips automatic calibration and reports local uncalibrated', async () => {
    await prepareMemoryContext({ groupId: 'group-1' });
    try {
        let generateCalls = 0;
        ctx.generate = async () => { generateCalls += 1; };
        await mod.contextMeter.refreshLocalNow({ calibrate: true });
        await mod.contextMeter.waitForCalibration();
        await settle();
        assert.equal(generateCalls, 0);
        const view = mod.contextMeter.getView();
        assert.equal(view.calibrationStatus, 'pending');
        assert.equal(view.uncalibrated, true);
        assert.equal(view.status, 'local_preview');
        assert.equal(view.official, null);
        const meta = findById(mod.els.root, 'apercus_memory_token_meta');
        const badge = findById(mod.els.root, 'apercus_memory_token_badge');
        assert.ok(meta.textContent.includes('待校准'));
        assert.equal(badge.textContent, '本地预览');
    } finally {
        mod.contextMeter.reset();
    }
});

test('automatic calibration respects host isGenerating and the conservative DOM fallback', async () => {
    await prepareMemoryContext();
    try {
        let generateCalls = 0;
        ctx.generate = async () => { generateCalls += 1; };
        globalThis.__AG_TEST_HOST_GENERATING__ = true;
        globalThis.__AG_TEST_SCRIPT_MODULE__ = {
            isGenerating: () => globalThis.__AG_TEST_HOST_GENERATING__,
            setCharacterId(value) { ctx.characterId = value; },
        };
        globalThis.__AG_TEST_IMPORT_SCRIPT__ = async () => globalThis.__AG_TEST_SCRIPT_MODULE__;
        await mod.contextMeter.refreshLocalNow({ calibrate: true });
        await mod.contextMeter.waitForCalibration();
        await settle();
        assert.equal(generateCalls, 0, 'host isGenerating blocks calibration');
        assert.equal(mod.contextMeter.getView().uncalibrated, true);

        globalThis.__AG_TEST_HOST_GENERATING__ = false;
        document.body.dataset = { generating: 'true' };
        mod.contextMeter.reset();
        await mod.contextMeter.refreshLocalNow({ calibrate: false });
        await mod.contextMeter.refreshLocalNow({ calibrate: true });
        await mod.contextMeter.waitForCalibration();
        await settle();
        assert.equal(generateCalls, 0, 'module false plus body data-generating still blocks calibration');

        delete document.body.dataset;
        mod.contextMeter.reset();
        await mod.contextMeter.refreshLocalNow({ calibrate: false });
        await mod.contextMeter.refreshLocalNow({ calibrate: true });
        await mod.contextMeter.waitForCalibration();
        await settle();
        assert.equal(generateCalls, 1, 'calibration runs when no generation marker is present');
    } finally {
        delete globalThis.__AG_TEST_HOST_GENERATING__;
        delete globalThis.__AG_TEST_SCRIPT_MODULE__;
        delete globalThis.__AG_TEST_IMPORT_SCRIPT__;
        delete document.body.dataset;
        mod.contextMeter.reset();
    }
});

test('chat switch resets observer and context meter state', async () => {
    await prepareMemoryContext();
    try {
        await fireWith('generation_started', 'normal', {}, false);
        await fireWith('chat_completion_settings_ready', {
            type: 'normal',
            chat_completion_source: 'custom',
            custom_url: 'https://api.apercus.ai/v1',
            model: 'gpt-4o',
            messages: [],
        });
        assert.ok(mod.contextObserver.getState().permit);
        assert.equal(mod.contextMeter.getView().ok, true);
        ctx.chatId = 'chat-2';
        await fireWith('chat_changed', 'chat-2');
        const observerState = mod.contextObserver.getState();
        assert.equal(observerState.armed, null);
        assert.equal(observerState.permit, null);
        assert.equal(mod.contextMeter.getSnapshot(), null);
        assert.equal(mod.contextMeter.getView().local, null);
    } finally {
        mod.contextMeter.reset();
        mod.contextObserver.reset();
    }
});

test('unpaired slash/tool generation starts no longer leave a calibration-blocking counter', async () => {
    await prepareMemoryContext();
    try {
        globalThis.__AG_TEST_HOST_GENERATING__ = false;
        globalThis.__AG_TEST_SCRIPT_MODULE__ = {
            isGenerating: () => globalThis.__AG_TEST_HOST_GENERATING__,
            setCharacterId(value) { ctx.characterId = value; },
        };
        globalThis.__AG_TEST_IMPORT_SCRIPT__ = async () => globalThis.__AG_TEST_SCRIPT_MODULE__;
        let generateCalls = 0;
        ctx.generate = async () => { generateCalls += 1; };
        // Slash commands and recursive tool calls emit GENERATION_STARTED
        // without a matching end event; the old counter leaked permanently.
        await fireWith('generation_started', 'normal', {}, false);
        await fireWith('generation_started', 'normal', {}, false);
        await mod.contextMeter.refreshLocalNow({ calibrate: true });
        await mod.contextMeter.waitForCalibration();
        await settle();
        assert.equal(generateCalls, 1, 'calibration is not blocked by event-count drift');
        await fireWith('chat_changed', 'chat-2');
    } finally {
        delete globalThis.__AG_TEST_HOST_GENERATING__;
        delete globalThis.__AG_TEST_SCRIPT_MODULE__;
        delete globalThis.__AG_TEST_IMPORT_SCRIPT__;
        mod.contextMeter.reset();
        mod.contextObserver.reset();
    }
});

test('B2 plan model only comes from custom_model; missing model disables generation (U7)', async () => {
    resetAll();
    await enableAntitrunc();
    delete ctx.chatCompletionSettings.custom_model;
    mod.renderStatus();
    assert.equal(mod.els.antitruncButton.disabled, true);
    assert.ok(mod.els.antitruncCost.textContent.includes('未选择模型'));
    assert.equal(mod.antitrunc.sections, null);

    await mod.generateSections();
    await settle();
    assert.equal(planCalls.length, 0);
    assert.ok(lastToast('warning').message.includes('尚未选择模型'));
});

test('non-chat relay mode disables B2 antitrunc controls and blocks /plan', async () => {
    resetAll();
    await enableAntitrunc();
    ctx.chatCompletionSettings.custom_url = RESPONSES_RELAY_BASE;
    mod.renderStatus();
    assert.equal(mod.antitrunc.enabled, false);
    assert.equal(mod.els.antitruncToggle.disabled, true);
    assert.equal(mod.els.antitruncButton.disabled, true);
    assert.ok(mod.els.antitruncCost.textContent.includes('不是 chat 网关模式'));

    // 直接改勾选也被拒绝，不触发评估或 /plan。
    mod.els.antitruncToggle.checked = true;
    mod.onAntitruncToggleChange();
    await settle();
    assert.equal(mod.antitrunc.enabled, false);
    assert.equal(planCalls.length, 0);

    // 强行置 enabled 后直接调用生成/评估同样被门控拦住。
    mod.antitrunc.enabled = true;
    planQueue.push({ text: PLAN_TEXT });
    await mod.generateSections();
    await settle();
    assert.equal(planCalls.length, 0);
    assert.ok(lastToast('warning').message.includes('不是 chat 网关模式'));
    await mod.evaluateAntitrunc();
    await settle();
    assert.equal(planCalls.length, 0);
    assert.equal(mod.antitrunc.enabled, false);

    // 保留网关 URL 但活动补全源不是 Custom 时仍不算 chat 网关模式。
    ctx.chatCompletionSettings.custom_url = 'https://api.apercus.ai/v1';
    ctx.chatCompletionSettings.chat_completion_source = 'openai';
    mod.renderStatus();
    assert.equal(mod.els.antitruncToggle.disabled, true);
    planQueue.push({ text: PLAN_TEXT });
    await mod.generateSections();
    await settle();
    assert.equal(planCalls.length, 0);

    // 切回 chat 网关模式后恢复可用。
    ctx.chatCompletionSettings.chat_completion_source = 'custom';
    mod.renderStatus();
    assert.equal(mod.els.antitruncToggle.disabled, false);
});

test('B2 generation stops without caching if Custom URL leaves chat mode mid-flight', async () => {
    resetAll();
    await enableAntitrunc();
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    planQueue.push({ text: PLAN_TEXT, deferred: gate });
    const pending = mod.generateSections();
    await settle();
    assert.equal(planCalls.length, 1);
    ctx.chatCompletionSettings.custom_url = RESPONSES_RELAY_BASE;
    release();
    await pending;
    await settle();
    assert.equal(planCalls.length, 1, 'must not issue classification /plan after mode switch');
    assert.equal(cachedEntries(), null);
    assert.ok(lastToast('warning').message.includes('不是 chat 网关模式'));
    assert.equal(mod.antitrunc.generating, false);
});

test('B2 injection revalidates the gateway target after awaited fingerprints', async () => {
    resetAll();
    await enableAntitrunc();
    await generate();
    const data = makeGenerateData();
    const pending = mod.injectAntitrunc(data);
    // 同步切到 relay 目标：layeredFingerprint 的 await 之后必须重新核对目标。
    ctx.chatCompletionSettings.custom_url = RESPONSES_RELAY_BASE;
    await pending;
    await settle();
    assert.equal(data.custom_include_body, '');
});

test('chat apply failure with a relay snapshot restores relay mode via prepare and relay-sync', async () => {
    resetAll();
    queryFixtures.status = relayStatus(['responses']);
    ctx.chatCompletionSettings.chat_completion_source = 'custom';
    ctx.chatCompletionSettings.custom_url = RESPONSES_RELAY_BASE;
    ctx.chatCompletionSettings.custom_model = 'model-b';
    await mod.refreshStatus();
    await mod.refreshModels();
    await settle();
    queryFixtures.applyHandler = (requested, count) => {
        if (count === 1) {
            assert.equal(requested.model, 'model-a');
            return {
                status: 502,
                body: { error: { code: 'custom_source_write_failed', message: '写网关 key 失败' } },
            };
        }
        assert.equal(requested.model, 'model-b');
        return {
            status: 200,
            body: {
                status: 'prepared',
                model: 'model-b',
                face: 'responses',
                base_url: RESPONSES_RELAY_BASE,
                attempt_id: requested.attempt_id,
            },
        };
    };
    chooseModel('model-a');
    mod.modelDialogConfirm.click();
    await settle();

    assert.equal(applyCalls.length, 2);
    assert.deepEqual(applyCalls.map((item) => item.model), ['model-a', 'model-b']);
    assert.equal(relaySyncCalls.length, 1);
    assert.equal(ctx.chatCompletionSettings.custom_url, RESPONSES_RELAY_BASE);
    assert.equal(ctx.chatCompletionSettings.custom_model, 'model-b');
    assert.ok(lastToast('error').message.includes('已清理并恢复原 relay 配置'));
});

test('antitrunc suggestion reads openai_max_context - openai_max_tokens as the budget (U2)', async () => {
    resetAll();
    ctx.chatCompletionSettings.openai_max_context = 131072;
    ctx.chatCompletionSettings.openai_max_tokens = 4096;
    assert.equal(mod.readContextLimit(), 126976);

    // 文本源/无 chat 设置：回退 maxContext。
    delete ctx.chatCompletionSettings.openai_max_context;
    ctx.maxContext = 4096;
    assert.equal(mod.readContextLimit(), 4096);

    // getMaxPromptTokens 存在时优先于 settings 口径与 maxContext。
    ctx.getMaxPromptTokens = () => 5000;
    assert.equal(mod.readContextLimit(), 5000);
    delete ctx.getMaxPromptTokens;

    // 文本补全源也按同一口径：oai_settings 两值齐全就用差值（F7 删除了旧的
    // textgenerationwebui 特判分支）。
    ctx.chatCompletionSettings.chat_completion_source = 'textgenerationwebui';
    ctx.chatCompletionSettings.openai_max_context = 131072;
    ctx.chatCompletionSettings.openai_max_tokens = 4096;
    assert.equal(mod.readContextLimit(), 126976);

    // 两值不全 → 回退 maxContext（两值不齐全时不猜预算）。
    delete ctx.chatCompletionSettings.openai_max_tokens;
    ctx.maxContext = 4096;
    assert.equal(mod.readContextLimit(), 4096);
});

test('status line reads ctx.onlineStatus without ever inventing connected (S11)', () => {
    resetAll();
    ctx.onlineStatus = 'connected';
    mod.renderStatus();
    assert.ok(mod.els.statusLine.textContent.includes('酒馆连接：已连接'));

    ctx.onlineStatus = 'no_connection';
    mod.renderStatus();
    assert.ok(mod.els.statusLine.textContent.includes('酒馆连接：未连接'));
    assert.equal(mod.els.statusLine.textContent.includes('酒馆连接：已连接'), false);

    delete ctx.onlineStatus;
    mod.renderStatus();
    assert.ok(mod.els.statusLine.textContent.includes('酒馆连接：未知'));
});

test('logout with remote_revoked=false tells the user the remote credential may still work (S2)', async () => {
    resetAll();
    await mod.refreshStatus();
    await settle();
    assert.equal(mod.state.status.value.state, 'authorized');
    assert.ok(mod.state.modelHealth);
    mod.els.modelHealthDetails.open = true;

    queryFixtures.logout = { status: 'logged_out', remote_revoked: false, local_cleared: true };
    queryFixtures.status = { ...statusPayload(), state: 'not_connected' };
    delete queryFixtures.status.username;
    await mod.doLogout();
    await settle();
    assert.ok(mod.state.status.value.state === 'not_connected');
    assert.ok(mod.els.loginNote.textContent.includes('远端凭据可能仍有效'));
    assert.ok(mod.els.loginNote.textContent.includes('退出所有酒馆插件'));
    assert.equal(mod.els.logoutButton.hidden, true);
    assert.equal(mod.state.modelHealth, null);
    assert.equal(mod.state.modelHealthError, null);
    assert.equal(mod.state.modelHealthPending, false);
    assert.equal(mod.els.modelHealthDetails.hidden, true);
    assert.equal(mod.els.modelHealthRows.children.length, 0, '退出后即使明细曾展开，也不得留下旧行');
    assert.equal(textOf(mod.els.modelsSelect).includes('98%'), false);
});

test('logout local-clear failure surfaces the 502 and never re-renders authorized (S2)', async () => {
    resetAll();
    await mod.refreshStatus();
    await settle();
    assert.equal(mod.state.status.value.state, 'authorized');

    queryFixtures.logoutStatus = 502;
    queryFixtures.logout = {
        error: { code: 'logout_local_clear_failed', message: '退出登录时本地凭据清理失败' },
    };
    queryFixtures.status = { ...statusPayload(), state: 'invalid', reason: 'connect_request_invalid' };
    delete queryFixtures.status.username;
    await mod.doLogout();
    await settle();

    assert.equal(mod.state.status.value.state, 'invalid');
    assert.equal(mod.state.status.value.state === 'authorized', false);
    assert.ok(mod.els.loginNote.textContent.includes('本地凭据未清理干净'));
    assert.ok(mod.els.loginNote.textContent.includes('退出所有酒馆插件'));
    assert.equal(mod.els.logoutButton.hidden, true);
});

test('unauthorized state disables query buttons and hides query sections behind gate notes', () => {
    resetAll();
    mod.state.status = {
        ok: true,
        value: {
            authAvailable: false,
            connected: false,
            code: 'pass_binding_unavailable',
            message: '未连接',
            protocols: { chat: false, anthropic: false, responses: false },
            state: 'not_connected',
            st_connection: { state: 'unknown' },
        },
    };
    mod.renderStatus();
    assert.equal(mod.els.keysButton.disabled, true);
    assert.equal(mod.els.modelsButton.disabled, true);
    assert.equal(mod.els.balanceButton.disabled, true);
    assert.equal(mod.els.keysNote.textContent, '登录后可用。');
    assert.equal(mod.els.modelsNote.textContent, '登录后可用。');
    assert.equal(mod.els.balanceNote.textContent, '登录后可用。');
    assert.equal(mod.els.meterLine.textContent, '上下文：计数不可用。');
});

// ===== F7：onlineStatus 事件与预算口径 =====

test('ONLINE_STATUS_CHANGED refreshes the status line without inventing connected (F7)', () => {
    resetAll();
    mod.state.status = {
        ok: true,
        value: {
            authAvailable: false,
            connected: false,
            code: 'pass_binding_unavailable',
            message: '状态',
            protocols: { chat: false, anthropic: false, responses: false },
            state: 'authorized',
            st_connection: { state: 'unknown' },
        },
    };
    ctx.onlineStatus = 'no_connection';
    const listeners = ctx._listeners.online_status_changed || [];
    assert.equal(listeners.length, 1, 'ONLINE_STATUS_CHANGED listener subscribed');
    listeners[0]('OpenAI');
    assert.ok(mod.els.statusLine.textContent.includes('酒馆连接：已连接'));
    listeners[0]('no_connection');
    assert.ok(mod.els.statusLine.textContent.includes('酒馆连接：未连接'));
    assert.equal(mod.els.statusLine.textContent.includes('酒馆连接：已连接'), false);
    listeners[0]('');
    assert.ok(mod.els.statusLine.textContent.includes('酒馆连接：未知'));
});

test('context limit uses getMaxPromptTokens first, settings difference second, maxContext last (F7)', () => {
    resetAll();
    ctx.chatCompletionSettings.openai_max_context = 32768;
    ctx.chatCompletionSettings.openai_max_tokens = 2048;
    assert.equal(mod.readContextLimit(), 30720);

    ctx.getMaxPromptTokens = () => 12000;
    assert.equal(mod.readContextLimit(), 12000);
    // 存在但返回值非法 → 明确的“预算不可用”，不回退到 settings。
    ctx.getMaxPromptTokens = () => 0;
    assert.equal(mod.readContextLimit(), null);
    ctx.getMaxPromptTokens = () => -1;
    assert.equal(mod.readContextLimit(), null);
    delete ctx.getMaxPromptTokens;

    // 只有单一 openai 值 → 回退 maxContext。
    delete ctx.chatCompletionSettings.openai_max_tokens;
    ctx.maxContext = 8192;
    assert.equal(mod.readContextLimit(), 8192);
    // 两值齐全但差 ≤0 → null（不用 maxContext 掩盖不可用预算）。
    ctx.chatCompletionSettings.openai_max_tokens = 40000;
    assert.equal(mod.readContextLimit(), null);
    delete ctx.chatCompletionSettings.openai_max_tokens;

    // 无 chat 设置 → maxContext。
    ctx.chatCompletionSettings = {};
    assert.equal(mod.readContextLimit(), 8192);
});

// ===== F10：apply-model 回滚只发生在明确拒绝 =====

test('apply-model 409 rolls custom_url/custom_model back (F10)', async () => {
    resetAll();
    ctx.chatCompletionSettings.custom_url = 'https://user.example/v1';
    ctx.chatCompletionSettings.custom_model = 'user-model';
    ctx.chatCompletionSettings.chat_completion_source = 'openai';
    queryFixtures.applyStatus = 409;
    queryFixtures.apply = { error: { code: 'not_connected', message: '未授权' } };
    await mod.refreshModels();
    await settle();
    chooseModel('model-a');
    mod.modelDialogConfirm.click();
    await settle();

    assert.equal(applyCalls.length, 1);
    assert.equal(ctx.chatCompletionSettings.custom_url, 'https://user.example/v1');
    assert.equal(ctx.chatCompletionSettings.custom_model, 'user-model');
    assert.ok(lastToast('error').message.includes('已回滚'));
});

test('apply-model network uncertainty keeps the gateway URL and asks the user to retry/logout (F10)', async () => {
    resetAll();
    ctx.chatCompletionSettings.custom_url = 'https://user.example/v1';
    ctx.chatCompletionSettings.custom_model = 'user-model';
    ctx.chatCompletionSettings.chat_completion_source = 'custom';
    queryFixtures.applyNetworkError = true;
    await mod.refreshModels();
    await settle();
    chooseModel('model-a');
    mod.modelDialogConfirm.click();
    await settle();

    assert.equal(applyCalls.length, 0);
    // 网络不确定：保留已写入的网关 URL，不回滚到第三方 URL。
    assert.equal(ctx.chatCompletionSettings.custom_url, 'https://api.apercus.ai/v1');
    assert.equal(ctx.chatCompletionSettings.custom_model, 'model-a');
    assert.ok(lastToast('error').message.includes('结果未知'));
    assert.ok(lastToast('error').message.includes('已保留网关 URL'));
    assert.ok(lastToast('error').message.includes('退出登录'));
    // 对话框保持打开可重试。
    assert.equal(mod.modelDialogConfirm.disabled, false);
});

// ===== F11：预设切换到第三方域时清理插件自有 Custom key =====

test('preset change to a non-gateway custom_url releases the plugin-owned Custom key (F11)', async () => {
    resetAll();
    ctx.chatCompletionSettings.custom_url = 'https://third-party.example/v1';
    mod.antitrunc.customKeyPresent = true;
    mod.onPresetChanged({ apiId: 'openai', name: 'Preset A' });
    await settle();

    assert.equal(releaseCalls.length, 1);
    assert.deepEqual(releaseCalls[0], {});
    assert.equal(mod.antitrunc.customKeyPresent, false);
    assert.ok(lastToast('info').message.includes('已清理插件写入酒馆 Custom 源'));

    // 已确认清理完成后不再重复调用。
    mod.onPresetChanged({ apiId: 'openai', name: 'Preset A' });
    await settle();
    assert.equal(releaseCalls.length, 1);

    // 失败时保持“仍可能有 key”，提示用户退出登录重试。
    resetAll();
    ctx.chatCompletionSettings.custom_url = 'https://another-third.example/v1';
    mod.antitrunc.customKeyPresent = true;
    queryFixtures.release = { cleared: false };
    mod.onPresetChanged({ apiId: 'openai', name: 'Preset A' });
    await settle();
    assert.equal(releaseCalls.length, 1);
    assert.equal(mod.antitrunc.customKeyPresent, true);
    assert.ok(lastToast('warning').message.includes('未能清理干净'));
});

test('CHAT_COMPLETION_SETTINGS_READY also triggers the F11 release (once) and still skips injection quietly', async () => {
    resetAll();
    ctx.chatCompletionSettings.custom_url = 'https://third-party.example/v1';
    mod.antitrunc.customKeyPresent = true;
    const data = makeGenerateData({ custom_url: 'https://third-party.example/v1' });
    await inject(data);
    assert.equal(releaseCalls.length, 1);
    assert.equal(mod.antitrunc.customKeyPresent, false);
    // B2 注入对非网关目标安静跳过（原有语义保持）。
    assert.equal(data.custom_include_body, '');
});


// ===== H1/H2/H4：预设前清理与账号切换 =====

function makeDeferred() {
    let resolve = null;
    const promise = new Promise((done) => { resolve = done; });
    return { promise, resolve };
}

test('H1: OAI_PRESET_CHANGED_BEFORE returns the release Promise before the source change', async () => {
    resetAll();
    await mod.refreshStatus();
    await settle();
    const listeners = ctx._listeners.oai_preset_changed_before || [];
    assert.ok(listeners.length >= 1, 'preset-before listener registered');
    const gate = makeDeferred();
    queryFixtures.releaseDeferred = gate.promise;
    const payload = {
        preset: { custom_url: 'https://third-before.example/v1' },
        settings: { bind_preset_to_connection: true },
        settingsToUpdate: { custom_url: ['#custom_api_url_text', 'custom_url', false, true] },
        presetName: 'Preset B',
    };
    const pending = listeners[0](payload);
    assert.equal(typeof pending.then, 'function', 'listener returns an awaitable');
    // ST 1.17.0 的 emit 会 await 该返回值，openai.js 在 emit 的 finally 里才应用
    // 预设差异并触发 #chat_completion_source change（reconnect/status 读取 key）。
    await settle();
    assert.ok(orderLog.includes('/release-start'), 'release request started while preset is blocked');
    assert.equal(releaseCalls.length, 0);
    gate.resolve();
    await pending;
    orderLog.push('/source-change');
    assert.equal(releaseCalls.length, 1);
    const start = orderLog.indexOf('/release-start');
    const done = orderLog.indexOf('/release-done');
    const source = orderLog.indexOf('/source-change');
    assert.ok(start >= 0 && done > start && source > done, 'release completed before the source change');
    assert.equal(mod.antitrunc.customKeyPresent, false);

    // 预设未绑定连接 / 不含 custom_url：不触发清理，返回同步 undefined。
    resetAll();
    assert.equal(listeners[0]({
        preset: { custom_url: 'https://third-before.example/v1' },
        settings: { bind_preset_to_connection: false },
        settingsToUpdate: { custom_url: [] },
    }), undefined);
    await settle();
    assert.equal(releaseCalls.length, 0);

    // J2：快速连续两次 BEFORE（同一 URL、5 秒窗口内）都请求 release——阻塞
    // 路径不做客户端节流，服务端幂等。
    resetAll();
    const rapid = {
        preset: { custom_url: 'https://third-before-rapid.example/v1' },
        settings: { bind_preset_to_connection: true },
        settingsToUpdate: { custom_url: ['#custom_api_url_text', 'custom_url', false, true] },
    };
    const firstBefore = listeners[0](rapid);
    if (firstBefore && typeof firstBefore.then === 'function') await firstBefore;
    await settle();
    assert.equal(releaseCalls.length, 1);
    const secondBefore = listeners[0](rapid);
    if (secondBefore && typeof secondBefore.then === 'function') await secondBefore;
    await settle();
    assert.equal(releaseCalls.length, 2);
});

test('H2: a page cache of customKeyPresent=false never short-circuits the release (cross-tab)', async () => {
    resetAll();
    await mod.refreshStatus();
    await settle();
    // 模拟 A 标签已清理过（本地展示缓存 false），B 标签随后写入了插件 key。
    mod.antitrunc.customKeyPresent = false;
    const url = 'https://third-cross-tab.example/v1';
    ctx.chatCompletionSettings.custom_url = url;
    mod.onPresetChanged({ apiId: 'openai', name: 'Preset A' });
    await settle();
    assert.equal(releaseCalls.length, 1, 'release still requested despite the stale false cache');
    // J2：只有非阻塞 PRESET_CHANGED 提示路径保留同 URL 短窗节流（I2：5 秒）。
    mod.onPresetChanged({ apiId: 'openai', name: 'Preset A' });
    await settle();
    assert.equal(releaseCalls.length, 1);
});

// ===== I1：非字符串 custom_url 也走清理 =====

test('I1: non-string custom_url is treated as non-gateway by all three cleanup hooks', async () => {
    const variants = [
        ['https://third-array.example/v1'],
        { url: 'https://third-object.example/v1' },
        42,
    ];
    // 钩子一：PRESET_CHANGED（读取活动设置里的 custom_url）。
    for (const value of variants) {
        resetAll();
        ctx.chatCompletionSettings.custom_url = value;
        mod.antitrunc.customKeyPresent = null;
        mod.onPresetChanged({ apiId: 'openai', name: 'Preset A' });
        await settle();
        assert.equal(releaseCalls.length, 1, `preset_changed ${String(value)}`);
    }
    // 钩子二：CHAT_COMPLETION_SETTINGS_READY（读取 generate_data.custom_url）。
    for (const value of variants) {
        resetAll();
        ctx.chatCompletionSettings.custom_url = value;
        const data = makeGenerateData({ custom_url: value });
        await inject(data);
        assert.equal(releaseCalls.length, 1, `settings_ready ${String(value)}`);
    }
    // 钩子三：OAI_PRESET_CHANGED_BEFORE（读取即将应用的预设值）。
    for (const value of variants) {
        resetAll();
        await mod.refreshStatus();
        await settle();
        const listeners = ctx._listeners.oai_preset_changed_before || [];
        assert.ok(listeners.length >= 1, 'preset-before listener registered');
        const pending = listeners[listeners.length - 1]({
            preset: { custom_url: value },
            settings: { bind_preset_to_connection: true },
            settingsToUpdate: { custom_url: ['#custom_api_url_text', 'custom_url', false, true] },
        });
        if (pending && typeof pending.then === 'function') await pending;
        await settle();
        assert.equal(releaseCalls.length, 1, `preset_before ${String(value)}`);
    }
});

// ===== I2：清理节流窗口与 key 重写重置 =====

test('I2: PRESET_CHANGED same-URL cleanup is deduped briefly and resets when this page rewrites the key', async () => {
    resetAll();
    await mod.refreshStatus();
    await settle();
    const url = 'https://third-rewrite.example/v1';
    ctx.chatCompletionSettings.custom_url = url;
    mod.antitrunc.customKeyPresent = false;
    mod.onPresetChanged({ apiId: 'openai', name: 'Preset A' });
    await settle();
    assert.equal(releaseCalls.length, 1);
    // 同 URL 立即重复仍去重（节流只用于非阻塞提示路径的事件去重）。
    mod.onPresetChanged({ apiId: 'openai', name: 'Preset A' });
    await settle();
    assert.equal(releaseCalls.length, 1);

    // 本页重新 apply 成功（key 被重写）→ 节流重置；同一 URL 再次事件必须 release。
    ctx.chatCompletionSettings.chat_completion_source = 'openai';
    await mod.refreshModels();
    await settle();
    chooseModel('model-a');
    mod.modelDialogConfirm.click();
    await settle();
    assert.equal(applyCalls.length, 1);
    assert.equal(mod.antitrunc.customKeyPresent, true);
    ctx.chatCompletionSettings.custom_url = url;
    mod.onPresetChanged({ apiId: 'openai', name: 'Preset A' });
    await settle();
    assert.equal(releaseCalls.length, 2);
});

test('I2: a cross-tab key rewrite is retried after the short window, not after 60 seconds', async () => {
    resetAll();
    await mod.refreshStatus();
    await settle();
    const url = 'https://third-cross-window.example/v1';
    ctx.chatCompletionSettings.custom_url = url;
    mod.antitrunc.customKeyPresent = false;
    mod.onPresetChanged({ apiId: 'openai', name: 'Preset A' });
    await settle();
    assert.equal(releaseCalls.length, 1);
    mod.onPresetChanged({ apiId: 'openai', name: 'Preset A' });
    await settle();
    assert.equal(releaseCalls.length, 1);
    // 另一标签写入 key 发生在本页节流窗口之外（模拟 6 秒后）：同一 URL 必须再次 release。
    mod.antitrunc.cleanupAttemptAt = Date.now() - 6000;
    mod.onPresetChanged({ apiId: 'openai', name: 'Preset A' });
    await settle();
    assert.equal(releaseCalls.length, 2);

    // J2：阻塞型路径（生成设置就绪）不受 5 秒同 URL 窗口影响——另一标签在
    // 窗口内重写 key 后，下一次生成必须再次请求幂等清理，不能沿用旧窗口。
    resetAll();
    const blockingUrl = 'https://third-blocking.example/v1';
    ctx.chatCompletionSettings.custom_url = blockingUrl;
    mod.antitrunc.customKeyPresent = false;
    mod.onPresetChanged({ apiId: 'openai', name: 'Preset A' });
    await settle();
    assert.equal(releaseCalls.length, 1, 'PRESET_CHANGED established the throttle window');
    // 模拟另一标签在本页 5 秒窗口内写入插件 key。
    mod.antitrunc.customKeyPresent = true;
    const data = makeGenerateData({ custom_url: blockingUrl });
    await inject(data);
    assert.equal(releaseCalls.length, 2, 'CHAT_COMPLETION_SETTINGS_READY ignores the throttle');
    mod.antitrunc.customKeyPresent = true; // 另一标签再次重写
    await inject(data);
    assert.equal(releaseCalls.length, 3);
});

test('I2: re-authorization resets the cleanup throttle inside the window', async () => {
    resetAll();
    await mod.refreshStatus();
    await settle();
    const url = 'https://third-reauth.example/v1';
    ctx.chatCompletionSettings.custom_url = url;
    mod.antitrunc.customKeyPresent = false;
    mod.onPresetChanged({ apiId: 'openai', name: 'Preset A' });
    await settle();
    assert.equal(releaseCalls.length, 1);
    mod.onPresetChanged({ apiId: 'openai', name: 'Preset A' });
    await settle();
    assert.equal(releaseCalls.length, 1);
    // approved/refresh 在 UI 侧表现为新授权世代（username 变化）。
    queryFixtures.status = { ...statusPayload(), username: 'bob' };
    await mod.refreshStatus();
    await settle();
    mod.onPresetChanged({ apiId: 'openai', name: 'Preset A' });
    await settle();
    assert.equal(releaseCalls.length, 2);
});

test('H3/H4: account switch clears cached keys/models/balance and refetches', async () => {
    resetAll();
    await mod.refreshStatus();
    await settle();
    assert.ok(mod.state.keys && mod.state.models && mod.state.balance && mod.state.modelHealth,
        'initial authorized data loaded');
    const before = { keys: keysCalls, models: modelsCalls, health: modelHealthCalls, balance: balanceCalls };
    queryFixtures.status = { ...statusPayload(), username: 'bob' };
    await mod.refreshStatus();
    // renderStatus 在发出重新拉取前同步清空旧账号缓存。
    assert.equal(mod.state.keys, null);
    assert.equal(mod.state.models, null);
    assert.equal(mod.state.modelHealth, null);
    assert.equal(mod.state.balance, null);
    // 上下文缓存清空后 renderStatus 会立刻排一次重算：预算可能已同步回填，
    // 但旧账号的用量不得残留。
    assert.equal(mod.state.contextMeter.used, null);
    await settle();
    assert.ok(keysCalls > before.keys, 'keys refetched');
    assert.ok(modelsCalls > before.models, 'models refetched');
    assert.ok(modelHealthCalls > before.health, 'model health refetched');
    assert.ok(balanceCalls > before.balance, 'balance refetched');
    assert.ok(mod.state.keys && mod.state.models && mod.state.balance && mod.state.modelHealth);
    assert.equal(mod.state.authIdentity, 'bob');
});

test('H4: an in-flight response from the previous account generation is discarded', async () => {
    resetAll();
    await mod.refreshStatus();
    await settle();
    const gate = makeDeferred();
    queryFixtures.keysDeferred = [{
        promise: gate.promise,
        value: { keys: [{ id: 'stale', name: 'stale-key', masked: '****stale', status: 'enabled' }] },
    }];
    const pendingA = mod.refreshKeys();
    await settle();
    assert.equal(mod.state.keysPending, true);
    // 切到 B：清空缓存并使 A 世代请求过期，再拉取 B 的数据。
    queryFixtures.status = { ...statusPayload(), username: 'bob' };
    await mod.refreshStatus();
    await settle();
    assert.ok(mod.state.keys, 'B data loaded');
    assert.equal(mod.state.keys.keys[0].name, '默认 key');
    // A 的旧响应此时才回来：必须被丢弃，不能覆盖 B 的列表。
    gate.resolve();
    await pendingA;
    await settle();
    assert.equal(mod.state.keys.keys[0].name, '默认 key');
    assert.equal(mod.state.keysError, null);
});

test('same-username rebind clears a stale health error before the new data lands', async () => {
    resetAll();
    queryFixtures.status = statusPayload();
    await mod.refreshStatus();
    await settle();
    // 先让一次健康请求失败，旧绑定留下一条错误。
    queryFixtures.modelHealthError = {
        status: 502,
        code: 'upstream_unavailable',
        message: '暂时不可用',
    };
    await mod.refreshModelHealth();
    await settle();
    assert.ok(mod.state.modelHealthError);

    // 新代际的健康数据用闸门挂住，才能观察「旧错误已清、新数据尚未取回」的中间态。
    const gate = makeDeferred();
    const freshHealth = { ...defaultQueryFixtures().modelHealth, auth_generation: TEST_GENERATION_B };
    queryFixtures.modelHealthDeferred = [{ promise: gate.promise, value: freshHealth }];
    queryFixtures.status = { ...statusPayload(), auth_generation: TEST_GENERATION_B };
    queryFixtures.summary = summaryPayload(TEST_GENERATION_B);
    await mod.refreshStatus();
    assert.equal(mod.state.modelHealthError, null, '重绑后旧健康错误立即清空');
    await settle();
    gate.resolve();
    await settle();
    assert.equal(mod.state.modelHealthError, null);
    assert.ok(mod.state.modelHealth, '新代际健康数据必须能重新取回');
});

test('same-username rebind clears health and a late old-generation response cannot restore it', async () => {
    resetAll();
    queryFixtures.status = statusPayload();
    await mod.refreshStatus();
    await settle();
    assert.ok(mod.state.modelHealth);
    assert.equal(modelOption('model-a').textContent, 'model-a（当前模型 · 98%）');

    const staleGate = makeDeferred();
    const staleHealth = {
        auth_generation: TEST_GENERATION_A,
        items: [{
            name: 'stale-health-model',
            success_rate: '1.00',
            sample_count: 999,
            ttft_ms_p50: 1,
            tps_p50: 1,
            last_observed_at: '2026-12-15T00:00:00Z',
        }],
    };
    queryFixtures.modelHealthDeferred = [{ promise: staleGate.promise, value: staleHealth }];
    const pendingOldHealth = mod.refreshModelHealth();
    await settle();
    assert.equal(mod.state.modelHealthPending, true);

    // username 不变，代际 A → B：清缓存、释放 pending，并立即取得 B 的数据。
    queryFixtures.status = { ...statusPayload(), auth_generation: TEST_GENERATION_B };
    queryFixtures.summary = summaryPayload(TEST_GENERATION_B);
    // 新代际的健康数据换一个成功率（87% 而非旧的 98%），与旧响应可区分；
    // 用闸门挂住，才能观察「旧缓存已清、新数据尚未取回」的中间态。
    const freshGate = makeDeferred();
    const freshHealth = {
        auth_generation: TEST_GENERATION_B,
        items: [{
            name: 'model-a',
            success_rate: '0.87',
            sample_count: 3,
            ttft_ms_p50: 120,
            tps_p50: 9.5,
            last_observed_at: '2026-12-16T00:00:00Z',
        }],
    };
    queryFixtures.modelHealthDeferred = [{ promise: freshGate.promise, value: freshHealth }];
    await mod.refreshStatus();
    // 重绑分支必须当场清掉旧缓存，而不是等新响应回来覆盖。
    assert.equal(mod.state.modelHealth, null, '重绑后旧健康缓存立即清空');
    assert.equal(mod.state.modelHealthError, null, '重绑后旧健康错误立即清空');
    await settle();
    assert.equal(mod.state.modelHealthPending, true, '新代际健康请求已发出');
    freshGate.resolve();
    await settle();
    assert.ok(mod.state.modelHealth, '新代际健康数据必须能重新取回');
    assert.equal(mod.state.modelHealthPending, false);
    assert.equal(mod.els.modelHealthRefresh.disabled, false);
    assert.equal(modelOption('model-a').textContent, 'model-a（当前模型 · 87%）');
    assert.equal(textOf(mod.els.modelHealthRows).includes('stale-health-model'), false);

    // A 的请求现在才结束：本地世代守卫应先返回，不能覆盖 B，也不能锁死按钮。
    staleGate.resolve();
    await pendingOldHealth;
    await settle();
    assert.equal(mod.state.modelHealthPending, false);
    assert.equal(mod.state.modelHealth.items[0].name, 'model-a');
    assert.equal(modelOption('model-a').textContent, 'model-a（当前模型 · 87%）');
    assert.equal(textOf(mod.els.modelHealthRows).includes('stale-health-model'), false);
});


// ===== G2：真实保存先行 =====

test('G2: saveSettings is awaited (confirmed) before POST /apply-model', async () => {
    resetAll();
    ctx.chatCompletionSettings.chat_completion_source = 'openai';
    await mod.refreshModels();
    await settle();
    modelRow('model-a').click();
    mod.modelDialogConfirm.click();
    await settle();

    assert.equal(applyCalls.length, 1);
    const saveIndex = orderLog.indexOf('/save-settings');
    const applyIndex = orderLog.indexOf('/apply-model');
    assert.ok(saveIndex >= 0, 'saveSettings called');
    assert.ok(applyIndex > saveIndex, 'apply-model only after the awaited save');
});

test('G2: an unconfirmed settings save blocks the server call and restores memory state', async () => {
    resetAll();
    ctx.chatCompletionSettings.custom_url = 'https://user.example/v1';
    ctx.chatCompletionSettings.custom_model = 'user-model';
    ctx.chatCompletionSettings.chat_completion_source = 'openai';
    saveFail = true;
    await mod.refreshModels();
    await settle();
    modelRow('model-a').click();
    mod.modelDialogConfirm.click();
    await settle();

    assert.equal(applyCalls.length, 0);
    assert.equal(ctx.chatCompletionSettings.custom_url, 'https://user.example/v1');
    assert.equal(ctx.chatCompletionSettings.custom_model, 'user-model');
    assert.ok(lastToast('error').message.includes('设置保存失败'));
    assert.equal(mod.modelDialogConfirm.disabled, false);
});

// ===== G3：清理注册与严格 URL 判定 =====

test('G3: cleanup triggers for http/userinfo/non-default-port custom URLs', async () => {
    for (const url of [
        'http://api.apercus.ai/v1',
        'https://user:pass@api.apercus.ai/v1',
        'https://api.apercus.ai:8443/v1',
    ]) {
        resetAll();
        ctx.chatCompletionSettings.custom_url = url;
        mod.antitrunc.customKeyPresent = null;
        mod.onPresetChanged({ apiId: 'openai', name: 'Preset A' });
        await settle();
        assert.equal(releaseCalls.length, 1, url);
    }
});

test('G3: settings-ready returns the release Promise and read_failed stays unknown', async () => {
    resetAll();
    ctx.chatCompletionSettings.custom_url = 'https://third-party.example/v1';
    mod.antitrunc.customKeyPresent = null;
    queryFixtures.release = { cleared: false, reason: 'read_failed' };
    const data = makeGenerateData({ custom_url: 'https://third-party.example/v1' });
    const pending = mod.onChatCompletionSettingsReady(data);
    assert.equal(typeof pending.then, 'function', 'listener returns an awaitable cleanup promise');
    await pending;
    await settle();
    assert.equal(releaseCalls.length, 1);
    assert.equal(mod.antitrunc.customKeyPresent, null);
    assert.ok(lastToast('warning').message.includes('读取绑定失败'));
});

test('G3: cleanup hooks register and run even when antitrunc is unsupported', async () => {
    resetAll();
    const savedGetPreset = ctx.getPresetManager;
    delete ctx.getPresetManager;
    let sparse = null;
    try {
        sparse = await loadUiModule();
        sparse.init();
        await settle();
    } finally {
        ctx.getPresetManager = savedGetPreset;
    }
    assert.equal(sparse.antitrunc.supported, false);
    assert.ok((ctx._listeners.preset_changed || []).length >= 2);
    assert.ok((ctx._listeners.chat_completion_settings_ready || []).length >= 2);

    ctx.chatCompletionSettings.custom_url = 'https://third-party.example/v1';
    sparse.antitrunc.customKeyPresent = null;
    await sparse.onChatCompletionSettingsReady({ custom_url: 'https://third-party.example/v1' });
    await settle();
    sparse.cleanupTimers();
    assert.equal(releaseCalls.length, 1);
});

// ===== G6：原生模型控件同步 =====

test('G6: native custom model select is synced before/after switching and custom_model is reasserted', async () => {
    resetAll();
    ctx.chatCompletionSettings.chat_completion_source = 'openai';
    const modelSelectValues = [];
    const previousJQuery = globalThis.window.jQuery;
    globalThis.window.jQuery = (selector) => {
        if (selector === '#model_custom_select') {
            const handle = {
                length: 1,
                val(value) {
                    if (value !== undefined) modelSelectValues.push(value);
                    return handle;
                },
                trigger() {
                    ctx.chatCompletionSettings.custom_model = '';
                    return handle;
                },
            };
            return handle;
        }
        const handle = { val() { return handle; }, trigger() { return handle; } };
        return handle;
    };
    try {
        await mod.refreshModels();
        await settle();
        modelRow('model-a').click();
        mod.modelDialogConfirm.click();
        await settle();
    } finally {
        globalThis.window.jQuery = previousJQuery;
    }

    assert.deepEqual(modelSelectValues, ['model-a', 'model-a']);
    assert.equal(ctx.chatCompletionSettings.custom_model, 'model-a');
    assert.equal(ctx.chatCompletionSettings.custom_url, 'https://api.apercus.ai/v1');
});

// ===== G7：周期状态刷新 =====

test('G7: authorized status schedules a 60-minute refresh; panel open refreshes; non-authorized clears it', async () => {
    resetAll();
    let captured = null;
    const originalSetInterval = globalThis.window.setInterval;
    globalThis.window.setInterval = (handler) => {
        captured = handler;
        return { unref() {} };
    };
    try {
        await mod.refreshStatus();
        await settle();
    } finally {
        globalThis.window.setInterval = originalSetInterval;
    }
    assert.notEqual(mod.state.statusRefreshTimer, null);
    assert.equal(typeof captured, 'function');

    statusCalls = 0;
    captured();
    await settle();
    assert.equal(statusCalls, 1);

    statusCalls = 0;
    mod.openPanel();
    await settle();
    assert.ok(statusCalls >= 1);

    queryFixtures.status = { ...statusPayload(), state: 'not_connected' };
    delete queryFixtures.status.username;
    await mod.refreshStatus();
    await settle();
    assert.equal(mod.state.statusRefreshTimer, null);

    mod.cleanupTimers();
    assert.equal(mod.state.statusRefreshTimer, null);
    assert.equal(mod.state.connectPolling, false);
});

// ===== G10：logout 重试可见 =====

test('G10: invalid + login_invalidated keeps a retryable logout button', async () => {
    resetAll();
    queryFixtures.status = { ...statusPayload(), state: 'invalid', reason: 'login_invalidated' };
    delete queryFixtures.status.username;
    queryFixtures.logoutStatus = 502;
    queryFixtures.logout = { error: { code: 'logout_local_clear_failed', message: '清理失败' } };
    await mod.refreshStatus();
    await settle();
    assert.equal(mod.els.logoutButton.hidden, false);
    assert.ok(mod.els.logoutButton.textContent.includes('重试清理'));

    mod.els.logoutButton.click();
    await settle();
    assert.equal(logoutCalls, 1);
    assert.equal(mod.els.logoutButton.hidden, false);
});

test('G10b: confirmed login cleanup hides the retryable logout button', async () => {
    resetAll();
    queryFixtures.status = {
        ...statusPayload(),
        state: 'invalid',
        reason: 'login_invalidated',
        local_cleared: true,
        custom_cleared: true,
    };
    delete queryFixtures.status.username;
    await mod.refreshStatus();
    await settle();
    // 清理已确认：重试 logout 只会因无信封的 Custom 条目变成 uncertain
    // 并强制清空用户设置，因此不给重试入口，改为重新连接提示。
    assert.equal(mod.els.logoutButton.hidden, true);
    assert.ok(mod.els.loginNote.textContent.includes('登录已失效'));

    queryFixtures.status = {
        ...statusPayload(),
        state: 'invalid',
        reason: 'login_invalidated',
        local_cleared: true,
        custom_cleared: false,
    };
    delete queryFixtures.status.username;
    await mod.refreshStatus();
    await settle();
    assert.equal(mod.els.logoutButton.hidden, false);
    assert.ok(mod.els.logoutButton.textContent.includes('重试清理'));
});

test('G10c: a transient invalid must not clear a third-party Custom URL or offer logout retry', async () => {
    // 服务端在「登录确认失效、本地收尾还没落定」时回 login_invalid_pending。
    // 这一拍它不带任何清理旗标。若 UI 把它当终态，就会强清用户自配的第三方
    // URL/模型（不可逆的用户设置损失），还会放出「退出登录（重试清理）」把
    // 用户推进一次注定失败的 logout。
    resetAll();
    ctx.chatCompletionSettings.chat_completion_source = 'custom';
    ctx.chatCompletionSettings.custom_url = 'https://third-party.example/v1';
    ctx.chatCompletionSettings.custom_model = 'third-party-model';
    queryFixtures.status = {
        ...statusPayload(),
        state: 'invalid',
        reason: 'login_invalid_pending',
    };
    delete queryFixtures.status.username;
    await mod.refreshStatus();
    await settle();
    assert.equal(ctx.chatCompletionSettings.custom_url, 'https://third-party.example/v1',
        '暂态不得改动用户的第三方 Custom URL');
    assert.equal(ctx.chatCompletionSettings.custom_model, 'third-party-model',
        '暂态不得改动用户的第三方 Custom 模型');
    assert.equal(saveCount, 0, '暂态不得写设置（实得 ' + saveCount + ' 次保存）');
    assert.equal(mod.els.logoutButton.hidden, true,
        '暂态不得放出「退出登录（重试清理）」');
    assert.equal(mod.els.loginButton.disabled, false,
        '暂态不该把用户锁在「正在连接」里');
    // 暂态必须保留有界复查：仅修 reason 而停表，会让一次稍后自动落定的清理
    // 永久停在「正在确认登录状态」，直到用户手动展开面板。
    assert.notEqual(mod.state.statusRefreshTimer, null,
        '暂态必须保留周期复查（表被停掉就再也不会自愈）');
    // 主状态行与登录提示必须一致：暂态时主行不能还写「登录已失效」。
    assert.equal(mod.els.statusLine.textContent.includes('登录已失效'), false,
        '暂态的主状态行不得写终态文案（实得 ' + JSON.stringify(mod.els.statusLine.textContent) + '）');
    assert.ok(mod.els.statusLine.textContent.includes('正在确认登录状态'),
        '暂态的主状态行应写「正在确认登录状态」（实得 '
        + JSON.stringify(mod.els.statusLine.textContent) + '）');

    // 收尾落定为终态：这时才处理 Custom 清理与重试入口。
    queryFixtures.status = {
        ...statusPayload(),
        state: 'invalid',
        reason: 'login_invalidated',
        local_cleared: true,
        custom_cleared: false,
    };
    delete queryFixtures.status.username;
    await mod.refreshStatus();
    await settle();
    assert.equal(mod.els.logoutButton.hidden, false);
    assert.ok(mod.els.logoutButton.textContent.includes('重试清理'));
    mod.stopStatusRefresh();
});

// ===== G11：授权页打开时序 =====

test('G11: about:blank window opens synchronously before the connect request and receives the URL', async () => {
    resetAll();
    let authWindow = null;
    const originalOpen = globalThis.window.open;
    globalThis.window.open = (url) => {
        orderLog.push('/open-blank');
        authWindow = {
            opener: null,
            location: { href: '' },
            close() { this.closed = true; },
        };
        openCalls.push(url);
        return authWindow;
    };
    try {
        await mod.doConnect();
        await settle();
    } finally {
        globalThis.window.open = originalOpen;
        mod.stopConnectPolling();
    }

    assert.equal(authWindow.location.href, 'https://gateway.apercus.ai/portal/connect');
    const openIndex = orderLog.indexOf('/open-blank');
    const requestIndex = orderLog.indexOf('/connect');
    assert.ok(openIndex >= 0, 'open called');
    assert.ok(requestIndex > openIndex, 'open happens before the /connect request');
    assert.equal(mod.els.connectLink.hidden, true);
});

test('G11: a blocked window falls back to a whitelisted clickable link', async () => {
    resetAll();
    const originalOpen = globalThis.window.open;
    globalThis.window.open = () => null;
    try {
        await mod.doConnect();
        await settle();
    } finally {
        globalThis.window.open = originalOpen;
        mod.stopConnectPolling();
    }
    assert.equal(mod.els.connectLink.hidden, false);
    assert.equal(mod.els.connectLink.href, 'https://gateway.apercus.ai/portal/connect');
    assert.ok(mod.els.loginNote.textContent.includes('拦截'));
});

test('G11: a non-whitelisted authorize URL closes the blank window and never opens it', async () => {
    resetAll();
    queryFixtures.connect = { status: 'pending', authorize_url: 'https://evil.example/connect' };
    let closed = false;
    const originalOpen = globalThis.window.open;
    globalThis.window.open = () => ({
        opener: null,
        location: { href: '' },
        close() { closed = true; },
    });
    try {
        await mod.doConnect();
        await settle();
    } finally {
        globalThis.window.open = originalOpen;
        mod.stopConnectPolling();
    }
    assert.equal(closed, true);
    assert.equal(mod.els.connectLink.hidden, true);
    assert.ok(mod.els.loginNote.textContent.includes('非白名单'));
});

// ===== G12：pending 自动恢复轮询 =====

test('G12: renderStatus resumes connect polling for pending and stops on the terminal state', async () => {
    resetAll();
    queryFixtures.status = { ...statusPayload(), state: 'pending' };
    delete queryFixtures.status.username;
    await mod.refreshStatus();
    await settle();
    assert.equal(mod.state.connectPolling, true);
    assert.ok(connectStatusCalls >= 1);

    queryFixtures.status = statusPayload();
    connectStatusQueue = [{ status: 'authorized', username: 'alice' }];
    await mod.pollConnectOnce();
    await settle();
    assert.equal(mod.state.connectPolling, false);
    assert.equal(mod.state.status.value.state, 'authorized');
});

test('W1: an authorized status with a live reconnect session resumes polling after refresh', async () => {
    resetAll();
    // 已授权 + 服务端仍有连接会话（换账号/续期）：state 仍是 authorized，
    // 只有 connect_pending 能提示 UI 恢复轮询。
    queryFixtures.status = { ...statusPayload(), connect_pending: true };
    await mod.refreshStatus();
    await settle();
    assert.equal(mod.state.connectPolling, true);
    assert.ok(connectStatusCalls >= 1);
    queryFixtures.status = statusPayload();
    connectStatusQueue = [{ status: 'authorized', username: 'alice' }];
    await mod.pollConnectOnce();
    await settle();
    assert.equal(mod.state.connectPolling, false);
});

test('quick status button announces pending authorization separately from authorized', async () => {
    resetAll();
    queryFixtures.status = { ...statusPayload(), state: 'pending' };
    delete queryFixtures.status.username;
    await mod.refreshStatus();
    await settle();
    assert.match(mod.els.quick.getAttribute('aria-label'), /等待网页授权/);
    mod.stopConnectPolling();

    queryFixtures.status = statusPayload();
    await mod.refreshStatus();
    await settle();
    assert.match(mod.els.quick.getAttribute('aria-label'), /已授权/);
});

test('status failure resets the login button left disabled by an in-flight logout', async () => {
    resetAll();
    queryFixtures.status = statusPayload();
    await mod.refreshStatus();
    await settle();

    mod.state.connectPending = true;
    mod.state.logoutPending = true;
    mod.renderStatus();
    assert.equal(mod.els.loginButton.disabled, true);
    assert.ok(mod.els.loginNote.textContent.includes('正在退出登录'));

    // /logout 已返回（服务端状态尚未确认），随后这次 /status 失败。
    mod.state.connectPending = false;
    mod.state.logoutPending = false;
    queryFixtures.statusFail = 502;
    await mod.refreshStatus();
    await settle();
    assert.equal(mod.els.loginButton.disabled, false, '失败分支必须复位按钮');
    assert.equal(mod.els.loginButton.textContent, '连接 Apercus');

    // 恢复健康状态，避免 statusError 污染后续用例（本文件用例共享同一模块实例）。
    queryFixtures.statusFail = 0;
    queryFixtures.status = statusPayload();
    await mod.refreshStatus();
    await settle();
});

test('a stale connect poll response cannot terminate a newer polling session', async () => {
    resetAll();
    const stale = makeDeferred();
    queryFixtures.status = { ...statusPayload(), state: 'pending' };
    delete queryFixtures.status.username;
    queryFixtures.connectStatusDeferred = [{ promise: stale.promise, value: { status: 'authorized', username: 'alice' } }];
    await mod.refreshStatus();
    await settle();
    assert.equal(mod.state.connectPolling, true);

    // 会话切换：logout/换绑后同一标签重新发起连接（stop → start）。
    mod.stopConnectPolling();
    mod.startConnectPolling();
    await settle();

    stale.resolve();
    await settle();
    assert.equal(mod.state.connectPolling, true, '旧会话的 authorized 不得停掉新会话');
    assert.equal(mod.state.status.value.state, 'pending', '旧响应不得改写状态');
    mod.stopConnectPolling();
    queryFixtures.status = statusPayload();
    await mod.refreshStatus();
    await settle();
});

test('a stale authorized poll cannot overwrite a newer session after its status refresh', async () => {
    resetAll();
    // 基线：面板此刻正在等待网页授权。
    queryFixtures.status = { ...statusPayload(), state: 'pending' };
    delete queryFixtures.status.username;
    await mod.refreshStatus();
    await settle();
    // pending 渲染会自动恢复轮询，先停掉，建立干净基线。
    mod.stopConnectPolling();
    // 旧会话拿到 authorized，随后的 /status 被挂起；新会话在这期间开始。
    const statusGate = makeDeferred();
    queryFixtures.statusDeferred = [{ promise: statusGate.promise, value: statusPayload() }];
    connectStatusQueue = [{ status: 'authorized', username: 'alice' }];
    mod.startConnectPolling();
    await settle();
    assert.equal(mod.state.connectPolling, false, 'authorized 已停止旧轮询');

    mod.startConnectPolling();
    await settle();
    assert.ok(mod.els.loginNote.textContent.includes('等待网页授权'));

    statusGate.resolve();
    await settle();
    assert.equal(mod.els.loginNote.textContent.includes('已授权：alice'), false,
        '旧会话不得把新会话提示改回已授权');
    assert.equal(mod.els.logoutButton.hidden, true, '旧会话不得提前露出退出按钮');

    mod.stopConnectPolling();
    queryFixtures.status = statusPayload();
    await mod.refreshStatus();
    await settle();
});

test('a contract-invalid connect status stops polling without a hot restart loop', async () => {
    resetAll();
    queryFixtures.status = { ...statusPayload(), state: 'pending' };
    delete queryFixtures.status.username;
    await mod.refreshStatus();
    await settle();
    mod.stopConnectPolling();
    // 服务端返回契约外状态：停止轮询、显示持久错误，不得被缓存 pending 自动重启。
    queryFixtures.connectStatusValue = { status: 'contract_drift' };
    queryFixtures.connectStatusMaxCalls = connectStatusCalls + 1;
    mod.startConnectPolling();
    await settle();
    assert.equal(mod.state.connectPolling, false);
    const callsAfterFailure = connectStatusCalls;
    assert.ok(mod.els.loginNote.textContent.includes('不符合契约'));

    mod.renderStatus();
    await settle();
    assert.equal(mod.state.connectPolling, false, '错误未解除前不得自动重启轮询');
    assert.equal(connectStatusCalls, callsAfterFailure, '不得形成无间隔的紧循环');

    // 用户重新点“连接”或 /status 给出合法状态后解除。
    queryFixtures.status = statusPayload();
    await mod.refreshStatus();
    await settle();
    assert.equal(mod.state.connectContractFailed, false);
    assert.equal(mod.state.connectPolling, false);
});

test('an authorized connect status does not overrule a failed /status refresh', async () => {
    resetAll();
    queryFixtures.status = { ...statusPayload(), state: 'pending' };
    delete queryFixtures.status.username;
    await mod.refreshStatus();
    await settle();
    mod.stopConnectPolling();
    // /connect/status 返回 authorized，随后的 /status 失败：不得显示“已授权”
    // 或退出按钮，以 /status 的失败结论为准。
    queryFixtures.statusFail = 502;
    connectStatusQueue = [{ status: 'authorized', username: 'alice' }];
    const statusCallsBefore = statusCalls;
    mod.startConnectPolling();
    await settle();
    assert.equal(mod.state.connectStatus.status, 'authorized',
        '授权轮询必须真的执行过');
    assert.ok(statusCalls > statusCallsBefore, '必须复核 /status');
    assert.equal(mod.els.logoutButton.hidden, true);
    assert.equal(mod.els.loginNote.textContent.includes('已授权：alice'), false);

    mod.stopConnectPolling();
    queryFixtures.statusFail = 0;
    queryFixtures.status = statusPayload();
    await mod.refreshStatus();
    await settle();
});

test('an authorized poll does not overwrite the /status identity with a stale username', async () => {
    resetAll();
    queryFixtures.status = { ...statusPayload(), state: 'pending' };
    delete queryFixtures.status.username;
    await mod.refreshStatus();
    await settle();
    mod.stopConnectPolling();
    // /status 已确认 bob，/connect/status 的旧会话仍说 alice：提示以 /status 为准。
    queryFixtures.status = { ...statusPayload(), username: 'bob' };
    connectStatusQueue = [{ status: 'authorized', username: 'alice' }];
    mod.startConnectPolling();
    await settle();
    assert.equal(mod.els.loginNote.textContent.includes('已授权：alice'), false,
        '不得写出 poll 响应里的旧身份');
    assert.ok(mod.els.loginNote.textContent.includes('已授权：bob'));
    assert.equal(mod.els.logoutButton.hidden, false, '/status 已授权时退出按钮应可见');

    mod.stopConnectPolling();
    queryFixtures.status = statusPayload();
    await mod.refreshStatus();
    await settle();
});

test('an authorized status without a username still renders the generic note', async () => {
    resetAll();
    queryFixtures.status = { ...statusPayload(), state: 'pending' };
    delete queryFixtures.status.username;
    await mod.refreshStatus();
    await settle();
    mod.stopConnectPolling();
    // /status 合法但 username 可选缺失：不得抛，也不得写 poll 里的 alice。
    queryFixtures.status = statusPayload();
    delete queryFixtures.status.username;
    connectStatusQueue = [{ status: 'authorized', username: 'alice' }];
    mod.startConnectPolling();
    await settle();
    assert.equal(mod.els.loginNote.textContent.includes('已授权：alice'), false);
    assert.ok(mod.els.loginNote.textContent.includes('已授权'));
    assert.equal(mod.els.logoutButton.hidden, false);

    mod.stopConnectPolling();
    queryFixtures.status = statusPayload();
    await mod.refreshStatus();
    await settle();
});

test('a contract violation followed by a pending status clears the error and keeps the fallback link', async () => {
    resetAll();
    const originalOpen = globalThis.window.open;
    globalThis.window.open = () => null;
    try {
        await mod.doConnect();
        await settle();
        assert.equal(mod.els.connectLink.hidden, false);
        assert.equal(mod.state.connectFallback, true);
        mod.stopConnectPolling();

        queryFixtures.connectStatusValue = { status: 'contract_drift' };
        queryFixtures.connectStatusMaxCalls = connectStatusCalls + 1;
        // 下一次 5 秒轮询命中契约外响应。
        mod.startConnectPolling();
        await settle();
        assert.equal(mod.state.connectPolling, false);
        assert.ok(mod.els.loginNote.textContent.includes('不符合契约'));
        assert.equal(mod.els.connectLink.hidden, false, '可恢复分支必须保留授权页入口');

        // 合法 /status 仍是 pending：错误清除、轮询恢复、链接保留。
        queryFixtures.status = { ...statusPayload(), state: 'pending' };
        delete queryFixtures.status.username;
        await mod.refreshStatus();
        await settle();
        assert.equal(mod.state.connectContractFailed, false);
        assert.equal(mod.state.connectError, null);
        assert.equal(mod.state.connectPolling, true);
        assert.equal(mod.els.connectLink.hidden, false);
        assert.equal(mod.state.connectFallback, true);
    } finally {
        mod.stopConnectPolling();
        globalThis.window.open = originalOpen;
        queryFixtures.status = statusPayload();
        await mod.refreshStatus();
        await settle();
    }
});

test('a /status started before a contract violation cannot clear it when it lands late', async () => {
    resetAll();
    const originalOpen = globalThis.window.open;
    globalThis.window.open = () => null;
    try {
        await mod.doConnect();
        await settle();
        assert.equal(mod.els.connectLink.hidden, false);
        mod.stopConnectPolling();

        // 契约失败之前发起、之后才返回的 /status：内容是失败前的 authorized，
        // 它晚到一步不代表连接会话已经消失。
        const late = makeDeferred();
        queryFixtures.statusDeferred = [{ promise: late.promise, value: statusPayload() }];
        const staleStatus = mod.refreshStatus();
        await settle();

        queryFixtures.connectStatusValue = { status: 'contract_drift' };
        queryFixtures.connectStatusMaxCalls = connectStatusCalls + 1;
        mod.startConnectPolling();
        await settle();
        assert.equal(mod.state.connectContractFailed, true);
        assert.ok(mod.els.loginNote.textContent.includes('不符合契约'));

        late.resolve();
        await staleStatus;
        await settle();
        // 旧响应不得解除契约失败：服务端会话可能仍在，错误文案与回退链接都得留着。
        assert.equal(mod.state.connectContractFailed, true);
        assert.ok(mod.els.loginNote.textContent.includes('不符合契约'));
        assert.equal(mod.els.connectLink.hidden, false);
        assert.equal(mod.state.connectFallback, true);
        assert.equal(mod.state.connectPolling, false);
    } finally {
        mod.stopConnectPolling();
        globalThis.window.open = originalOpen;
        queryFixtures.status = statusPayload();
        await mod.refreshStatus();
        await settle();
    }
});

test('a terminal connect-status 401 latches polling off against cached-pending rerenders', async () => {
    resetAll();
    mod.state.status = {
        ok: true,
        value: { ...statusPayload(), state: 'pending', connect_pending: true },
    };
    delete mod.state.status.value.username;
    queryFixtures.connectStatusStatus = 401;
    mod.startConnectPolling();
    await settle();
    assert.equal(mod.state.connectPolling, false);
    assert.equal(mod.state.connectContractFailed, true,
        '401 终态必须置闩锁，否则缓存 pending 会反复拉起轮询');

    // 模拟 ST ONLINE_STATUS_CHANGED：renderStatus 用的是缓存 pending。
    const callsBefore = connectStatusCalls;
    mod.renderStatus();
    await settle();
    assert.equal(mod.state.connectPolling, false, '重绘不得重新拉起轮询');
    assert.equal(connectStatusCalls, callsBefore);
});

test('a stale connect-session /status only restores the status line without restarting polling', async () => {
    resetAll();
    mod.stopConnectPolling();
    const staleGuard = mod.state.connectPollSeq - 1;
    // 缓存状态仍是 pending：整页重绘会按它自动拉起轮询。
    mod.state.status = {
        ok: true,
        value: { ...statusPayload(), state: 'pending', connect_pending: true },
    };
    delete mod.state.status.value.username;

    await mod.refreshStatus(staleGuard);
    await settle();
    assert.equal(mod.state.connectPolling, false, '旧会话响应不得重启轮询');
    assert.ok(mod.els.statusLine.textContent.includes('等待网页授权'),
        '必须冲掉入口的「正在读取插件状态…」');
    assert.equal(mod.els.statusLine.textContent.includes('正在读取插件状态'), false);
});

test('logout resets the contract-failure latch so a later legal status can resume polling', async () => {
    resetAll();
    const originalOpen = globalThis.window.open;
    globalThis.window.open = () => null;
    try {
        await mod.doConnect();
        await settle();
        assert.equal(mod.els.connectLink.hidden, false);
        mod.stopConnectPolling();

        queryFixtures.connectStatusValue = { status: 'contract_drift' };
        queryFixtures.connectStatusMaxCalls = connectStatusCalls + 1;
        mod.startConnectPolling();
        await settle();
        assert.equal(mod.state.connectContractFailed, true);
        assert.ok(mod.els.loginNote.textContent.includes('不符合契约'));

        queryFixtures.logout = { status: 'logged_out', remote_revoked: true, local_cleared: true };
        queryFixtures.status = { ...statusPayload(), state: 'not_connected' };
        delete queryFixtures.status.username;
        await mod.doLogout();
        await settle();
        // clearConnectError 会把序号清零；闩锁必须一起复位，否则之后任何合法
        // /status 都因 seenErrorSeq=0 永远解不开，轮询与死链一起卡住。
        assert.equal(mod.state.connectContractFailed, false);
        assert.equal(mod.state.connectError, null);
        // 会话已由服务端删除：回退链接指向的授权页已失效，必须收回。
        assert.equal(mod.els.connectLink.hidden, true);
        assert.equal(mod.state.connectFallback, false);

        // 退出后另一标签/服务端重新发起连接：合法 pending 必须恢复轮询。
        queryFixtures.status = { ...statusPayload(), state: 'pending', connect_pending: true };
        delete queryFixtures.status.username;
        queryFixtures.connectStatusValue = { status: 'pending' };
        delete queryFixtures.connectStatusMaxCalls;
        await mod.refreshStatus();
        await settle();
        assert.equal(mod.state.connectContractFailed, false);
        assert.equal(mod.state.connectPolling, true, '合法 pending 必须恢复轮询');
    } finally {
        mod.stopConnectPolling();
        globalThis.window.open = originalOpen;
        queryFixtures.status = statusPayload();
        delete queryFixtures.connectStatusMaxCalls;
        queryFixtures.connectStatusValue = undefined;
        await mod.refreshStatus();
        await settle();
    }
});

test('a contract violation followed by a dead session retires the fallback link', async () => {
    resetAll();
    const originalOpen = globalThis.window.open;
    globalThis.window.open = () => null;
    try {
        await mod.doConnect();
        await settle();
        assert.equal(mod.els.connectLink.hidden, false);
        mod.stopConnectPolling();

        queryFixtures.connectStatusValue = { status: 'contract_drift' };
        queryFixtures.connectStatusMaxCalls = connectStatusCalls + 1;
        mod.startConnectPolling();
        await settle();
        assert.equal(mod.els.connectLink.hidden, false);

        // 合法 /status 但会话已不存在：链接指向死请求，必须收回。
        queryFixtures.status = { ...statusPayload(), state: 'not_connected' };
        delete queryFixtures.status.username;
        await mod.refreshStatus();
        await settle();
        assert.equal(mod.state.connectContractFailed, false);
        assert.equal(mod.els.connectLink.hidden, true);
        assert.equal(mod.state.connectFallback, false);
        assert.equal(mod.state.connectPolling, false);
    } finally {
        mod.stopConnectPolling();
        globalThis.window.open = originalOpen;
        queryFixtures.status = statusPayload();
        await mod.refreshStatus();
        await settle();
    }
});

test('the authorized reveal stays neutral until /status confirms the identity', async () => {
    resetAll();
    queryFixtures.status = { ...statusPayload(), state: 'pending' };
    delete queryFixtures.status.username;
    await mod.refreshStatus();
    await settle();
    mod.stopConnectPolling();

    const gate = makeDeferred();
    const noName = statusPayload();
    delete noName.username;
    queryFixtures.statusDeferred = [{ promise: gate.promise, value: noName }];
    connectStatusQueue = [{ status: 'authorized', username: 'alice' }];
    mod.startConnectPolling();
    await settle();
    assert.equal(mod.els.loginNote.textContent, '已授权，正在确认账号…',
        'await /status 前不得写出 poll 的旧身份');

    gate.resolve();
    await settle();
    assert.equal(mod.els.loginNote.textContent.includes('已授权：alice'), false);
    assert.ok(mod.els.loginNote.textContent.includes('已授权'));

    mod.stopConnectPolling();
    queryFixtures.status = statusPayload();
    await mod.refreshStatus();
    await settle();
});

test('G1: custom_source_write_partial keeps the gateway URL and marks the key state unknown', async () => {
    resetAll();
    ctx.chatCompletionSettings.custom_url = 'https://user.example/v1';
    ctx.chatCompletionSettings.custom_model = 'user-model';
    ctx.chatCompletionSettings.chat_completion_source = 'custom';
    queryFixtures.applyStatus = 502;
    queryFixtures.apply = { error: { code: 'custom_source_write_partial', message: '结果不确定' } };
    await mod.refreshModels();
    await settle();
    modelRow('model-a').click();
    mod.modelDialogConfirm.click();
    await settle();

    assert.equal(ctx.chatCompletionSettings.custom_url, 'https://api.apercus.ai/v1');
    assert.equal(ctx.chatCompletionSettings.custom_model, 'model-a');
    // 归属/写入状态未知：不置 true/false，重新武装第三方 URL 清理。
    assert.equal(mod.antitrunc.customKeyPresent, null);
    assert.ok(lastToast('error').message.includes('结果未知'));
    assert.equal(lastToast('error').message.includes('已回滚'), false);
    assert.equal(mod.modelDialogConfirm.disabled, false);
});

// ===== I3：/apply-model 在途期间的预设切换/取消 =====

test('I3: switching presets while /apply-model is in flight aborts the source switch and releases the key', async () => {
    resetAll();
    ctx.chatCompletionSettings.chat_completion_source = 'openai';
    const gate = makeDeferred();
    queryFixtures.applyDeferred = gate.promise;
    await mod.refreshModels();
    await settle();
    modelRow('model-a').click();
    mod.modelDialogConfirm.click();
    await settle();
    assert.equal(applyCalls.length, 1, 'apply-model request is in flight');
    assert.equal(mod.modelDialogConfirm.disabled, true);

    // 等待期间用户切到第三方预设（URL 已不再等于网关 base）。
    const third = 'https://third-while-apply.example/v1';
    ctx.chatCompletionSettings.custom_url = third;
    gate.resolve();
    await settle();

    assert.equal(ctx.chatCompletionSettings.chat_completion_source, 'openai', 'source stays unchanged');
    assert.equal(releaseCalls.length, 1, 'just-written key is released');
    assert.equal(mod.antitrunc.customKeyPresent, null);
    assert.ok(lastToast('warning').message.includes('接入已取消'));
    assert.ok(lastToast('warning').message.includes('已清理本次写入的 Custom key'));
    assert.ok(lastToast('warning').message.includes('未切换'));
    assert.equal(mod.modelDialog.open, false);
    assert.equal(ctx.chatCompletionSettings.custom_url, third, 'preset URL is not overwritten');
});

test('I3: closing the confirm dialog while /apply-model is in flight also cancels', async () => {
    resetAll();
    ctx.chatCompletionSettings.chat_completion_source = 'openai';
    const gate = makeDeferred();
    queryFixtures.applyDeferred = gate.promise;
    await mod.refreshModels();
    await settle();
    modelRow('model-a').click();
    mod.modelDialogConfirm.click();
    await settle();
    assert.equal(applyCalls.length, 1);

    // 用户点“取消”关闭弹窗：取消处理器同步作废在途确认（不依赖异步 close 事件）。
    mod.modelDialogCancel.click();
    assert.equal(mod.modelDialog.open, false);
    gate.resolve();
    await settle();

    assert.equal(ctx.chatCompletionSettings.chat_completion_source, 'openai');
    // W4：URL 仍指向网关时不能 blanket release——那会删掉更新一次接入写入的
    // key；保留的 key 仍只会发往网关。
    assert.equal(releaseCalls.length, 0, 'no release while the URL still points at the gateway base');
    assert.equal(mod.antitrunc.customKeyPresent, null);
    assert.ok(lastToast('warning').message.includes('接入已取消'));
    assert.ok(lastToast('warning').message.includes('仍指向网关'));

    // J4：服务端未确认 cleared:true（残留/read_failed/请求失败）时不得谎称
    // “已清理本次写入的 Custom key”，必须提示凭据可能残留。
    const cancelWithRelease = async (releaseFixture, status) => {
        resetAll();
        ctx.chatCompletionSettings.chat_completion_source = 'openai';
        queryFixtures.release = releaseFixture;
        queryFixtures.releaseStatus = status;
        const nextGate = makeDeferred();
        queryFixtures.applyDeferred = nextGate.promise;
        await mod.refreshModels();
        await settle();
        modelRow('model-a').click();
        mod.modelDialogConfirm.click();
        await settle();
        assert.equal(applyCalls.length, 1);
        // 等待期间用户切到第三方预设 → 进入取消回收分支。
        ctx.chatCompletionSettings.custom_url = 'https://third-while-apply-cancel.example/v1';
        nextGate.resolve();
        await settle();
        assert.equal(releaseCalls.length, 1, 'release attempted before telling the user anything');
        const warning = lastToast('warning');
        assert.ok(warning.message.includes('接入已取消'));
        assert.ok(warning.message.includes('凭据可能残留'));
        assert.equal(warning.message.includes('已清理本次写入'), false);
        assert.equal(mod.modelDialog.open, false);
    };
    await cancelWithRelease({ cleared: false }, 200);
    await cancelWithRelease({ cleared: false, reason: 'read_failed' }, 200);
    await cancelWithRelease({ cleared: false }, 500);
});

test('W4: a canceled older apply cannot release the key of a newer successful apply', async () => {
    resetAll();
    ctx.chatCompletionSettings.chat_completion_source = 'openai';
    queryFixtures.models = {
        items: [
            { name: 'model-a', protocol_faces: ['chat'] },
            { name: 'model-b', protocol_faces: ['chat'] },
        ],
    };
    const gateA = makeDeferred();
    const gateB = makeDeferred();
    queryFixtures.applyGateQueue = [gateA, gateB];
    queryFixtures.applyHandler = (requested) => ({
        body: { status: 'applied', model: requested.model },
    });
    await mod.refreshModels();
    await settle();

    // 接入 A 在途 → 取消 → 立刻接入 B（W8：B 排队等待 A 完全落定）。
    modelRow('model-a').click();
    mod.modelDialogConfirm.click();
    await settle();
    assert.equal(applyCalls.length, 1);
    assert.equal(applyCalls[0].model, 'model-a');
    mod.modelDialogCancel.click();
    modelRow('model-b').click();
    mod.modelDialogConfirm.click();
    await settle();
    assert.equal(applyCalls.length, 1, 'B waits for A to settle');
    assert.equal(mod.modelDialog.open, true);
    assert.equal(mod.modelDialogConfirm.disabled, true);

    // A 的迟到成功先到：未清理（当前 URL 仍指向网关），随后 B 才开始。
    gateA.resolve();
    await settle();
    assert.equal(applyCalls.length, 2);
    assert.equal(applyCalls[1].model, 'model-b');
    assert.equal(releaseCalls.length, 0, 'stale success must not clear the newer apply key');
    assert.equal(mod.modelDialog.open, true);
    assert.equal(mod.modelDialogConfirm.disabled, true);
    assert.ok(lastToast('warning').message.includes('仍指向网关'));

    // B 成功：source 切换、key 写入，且没有被 A 的清理删掉。
    gateB.resolve();
    await settle();
    assert.equal(ctx.chatCompletionSettings.chat_completion_source, 'custom');
    assert.equal(ctx.chatCompletionSettings.custom_model, 'model-b');
    assert.equal(releaseCalls.length, 0);
});

test('W6: an obsolete apply response does not close or reset a newer confirmation', async () => {
    resetAll();
    ctx.chatCompletionSettings.chat_completion_source = 'openai';
    queryFixtures.models = {
        items: [
            { name: 'model-a', protocol_faces: ['chat'] },
            { name: 'model-b', protocol_faces: ['chat'] },
        ],
    };
    const gateA = makeDeferred();
    const gateB = makeDeferred();
    queryFixtures.applyGateQueue = [gateA, gateB];
    queryFixtures.applyHandler = (requested) => ({
        body: { status: 'applied', model: requested.model },
    });
    await mod.refreshModels();
    await settle();

    modelRow('model-a').click();
    mod.modelDialogConfirm.click();
    await settle();
    mod.modelDialogCancel.click();
    modelRow('model-b').click();
    mod.modelDialogConfirm.click();
    await settle();
    assert.equal(applyCalls.length, 1, 'B waits for A');
    assert.equal(mod.modelDialog.open, true, 'newer dialog is open');
    assert.equal(mod.modelDialogConfirm.disabled, true, 'newer apply is pending');

    // A 的迟到成功先于 B 发送：不得关闭/重置 B 的弹窗，也不得让 B 的世代失效。
    gateA.resolve();
    await settle();
    assert.equal(applyCalls.length, 2, 'B starts after A releases the queue');
    assert.equal(mod.modelDialog.open, true, 'stale response must not close the newer dialog');
    assert.equal(mod.modelDialogConfirm.disabled, true, 'stale response must not re-enable the newer confirm');

    gateB.resolve();
    await settle();
    assert.equal(ctx.chatCompletionSettings.chat_completion_source, 'custom');
    assert.equal(ctx.chatCompletionSettings.custom_model, 'model-b');
    assert.equal(mod.modelDialog.open, false);
    assert.equal(releaseCalls.length, 0);
});

test('W7: canceling during the settings save restores the user Custom URL before any credential write', async () => {
    resetAll();
    ctx.chatCompletionSettings.chat_completion_source = 'openai';
    ctx.chatCompletionSettings.custom_url = 'https://third-party.example/v1';
    ctx.chatCompletionSettings.custom_model = 'user-model';
    globalThis.document.nativeInputs.custom_api_url_text.value = 'https://third-party.example/v1';
    globalThis.document.nativeInputs.custom_model_id.value = 'user-model';
    const saveGate = makeDeferred();
    queryFixtures.saveGate = saveGate.promise;
    await mod.refreshModels();
    await settle();

    modelRow('model-a').click();
    mod.modelDialogConfirm.click();
    await settle();
    // 保存尚未落盘，尚未请求 /apply-model。
    assert.equal(applyCalls.length, 0);
    assert.equal(mod.modelDialogConfirm.disabled, true);

    mod.modelDialogCancel.click();
    saveGate.resolve();
    await settle();

    // W8：没有更新的预设/接入接管 → 恢复确认前设置；用户自有 key 不会
    // 留在“URL 已指向网关”的状态下被下一次生成发往网关。
    assert.equal(applyCalls.length, 0);
    assert.equal(ctx.chatCompletionSettings.custom_url, 'https://third-party.example/v1');
    assert.equal(ctx.chatCompletionSettings.custom_model, 'user-model');
    assert.equal(globalThis.document.nativeInputs.custom_api_url_text.value, 'https://third-party.example/v1');
    assert.equal(globalThis.document.nativeInputs.custom_model_id.value, 'user-model');
    assert.equal(mod.modelDialog.open, false);
    assert.ok(lastToast('warning').message.includes('已恢复原 Custom 设置'));
});

test('W8b: a preset change that does not own custom_url still restores the pre-apply settings', async () => {
    resetAll();
    ctx.chatCompletionSettings.chat_completion_source = 'openai';
    ctx.chatCompletionSettings.custom_url = 'https://third-party.example/v1';
    ctx.chatCompletionSettings.custom_model = 'user-model';
    const saveGate = makeDeferred();
    queryFixtures.saveGate = saveGate.promise;
    await mod.refreshModels();
    await settle();

    modelRow('model-a').click();
    mod.modelDialogConfirm.click();
    await settle();
    // 预设切换但不携带 custom_url：ST 不会覆盖 URL，网关 URL 仍是本次流程写的。
    mod.onPresetChanged({
        apiId: 'openai',
        name: 'Preset B',
        preset: { temperature: 1 },
        settings: { bind_preset_to_connection: true },
    });
    saveGate.resolve();
    await settle();

    assert.equal(applyCalls.length, 0);
    assert.equal(ctx.chatCompletionSettings.custom_url, 'https://third-party.example/v1');
    assert.equal(ctx.chatCompletionSettings.custom_model, 'user-model');
    assert.ok(lastToast('warning').message.includes('已恢复原 Custom 设置'));
});

test('W9: logout clears a gateway Custom URL after the plugin key is removed', async () => {
    resetAll();
    ctx.chatCompletionSettings.chat_completion_source = 'custom';
    ctx.chatCompletionSettings.custom_url = 'https://third-party.example/v1';
    ctx.chatCompletionSettings.custom_model = 'user-model';
    await mod.refreshStatus();
    await settle();
    await mod.refreshModels();
    await settle();
    modelRow('model-a').click();
    mod.modelDialogConfirm.click();
    await settle();
    assert.equal(ctx.chatCompletionSettings.custom_url, 'https://api.apercus.ai/v1');
    assert.equal(ctx.chatCompletionSettings.custom_model, 'model-a');

    queryFixtures.logout = { status: 'logged_out', remote_revoked: true, local_cleared: true };
    queryFixtures.status = { ...statusPayload(), state: 'not_connected' };
    delete queryFixtures.status.username;
    await mod.doLogout();
    await settle();

    // ST deleteSecret 可能重新激活用户自有 key；清空网关 URL/model，避免
    // 该 key 被发往网关。插件不猜恢复旧 URL。
    assert.equal(ctx.chatCompletionSettings.custom_url, '');
    assert.equal(ctx.chatCompletionSettings.custom_model, '');
    assert.equal(globalThis.document.nativeInputs.custom_api_url_text.value, '');
    assert.equal(globalThis.document.nativeInputs.custom_model_id.value, '');
    assert.equal(ctx.extensionSettings.apercusGateway?.modelApplyBaseline, undefined);
    assert.ok(mod.els.loginNote.textContent.includes('已清空指向网关的 Custom URL/模型'));
});

test('W9b: logout without a baseline clears the gateway Custom URL instead of leaving it', async () => {
    resetAll();
    ctx.chatCompletionSettings.chat_completion_source = 'custom';
    ctx.chatCompletionSettings.custom_url = 'https://api.apercus.ai/v1';
    ctx.chatCompletionSettings.custom_model = 'old-model';
    await mod.refreshStatus();
    await settle();
    queryFixtures.logout = { status: 'logged_out', remote_revoked: true, local_cleared: true };
    queryFixtures.status = { ...statusPayload(), state: 'not_connected' };
    delete queryFixtures.status.username;
    await mod.doLogout();
    await settle();

    assert.equal(ctx.chatCompletionSettings.custom_url, '');
    assert.equal(ctx.chatCompletionSettings.custom_model, '');
    assert.equal(globalThis.document.nativeInputs.custom_api_url_text.value, '');
    assert.equal(globalThis.document.nativeInputs.custom_model_id.value, '');
});

test('W9c: logout clears a fixed relay Custom URL after server cleanup', async () => {
    resetAll();
    ctx.chatCompletionSettings.chat_completion_source = 'custom';
    ctx.chatCompletionSettings.custom_url = RESPONSES_RELAY_BASE;
    ctx.chatCompletionSettings.custom_model = 'model-b';
    await mod.refreshStatus();
    await settle();
    queryFixtures.logout = { status: 'logged_out', remote_revoked: true, local_cleared: true };
    queryFixtures.status = { ...statusPayload(), state: 'not_connected' };
    delete queryFixtures.status.username;
    await mod.doLogout();
    await settle();

    // 服务端 logout 已清磁盘上的 relay URL/凭据；浏览器内存不能保留旧 relay URL，
    // 否则后续 settings 保存会把它写回成一个没有凭据的固定回环地址。
    assert.equal(ctx.chatCompletionSettings.custom_url, '');
    assert.equal(ctx.chatCompletionSettings.custom_model, '');
    assert.equal(globalThis.document.nativeInputs.custom_api_url_text.value, '');
    assert.equal(globalThis.document.nativeInputs.custom_model_id.value, '');
});

test('W10: login_invalidated clears Custom settings based on custom_cleared and gateway URL variants', async () => {
    resetAll();
    ctx.chatCompletionSettings.chat_completion_source = 'custom';
    ctx.chatCompletionSettings.custom_url = 'https://api.apercus.ai/v1';
    ctx.chatCompletionSettings.custom_model = 'model-a';

    // Custom 清理失败：残留的网关 key 不能与任何地址配对，强制清空 URL。
    queryFixtures.status = {
        ...statusPayload(),
        state: 'invalid',
        reason: 'login_invalidated',
        local_cleared: false,
        custom_cleared: false,
    };
    delete queryFixtures.status.username;
    await mod.refreshStatus();
    await settle();
    assert.equal(ctx.chatCompletionSettings.custom_url, '');
    assert.equal(ctx.chatCompletionSettings.custom_model, '');

    // Custom 已清 + 非规范写法的网关 URL（尾斜杠）仍必须按网关识别并清空。
    ctx.chatCompletionSettings.custom_url = 'https://api.apercus.ai/v1/';
    ctx.chatCompletionSettings.custom_model = 'model-b';
    queryFixtures.status = {
        ...statusPayload(),
        state: 'invalid',
        reason: 'login_invalidated',
        local_cleared: false,
        custom_cleared: true,
    };
    delete queryFixtures.status.username;
    await mod.refreshStatus();
    await settle();
    assert.equal(ctx.chatCompletionSettings.custom_url, '');
    assert.equal(ctx.chatCompletionSettings.custom_model, '');

    // Custom 已清 + 用户自己的第三方 URL：保留用户配置，不清空。
    ctx.chatCompletionSettings.custom_url = 'https://third-party.example/v1';
    ctx.chatCompletionSettings.custom_model = 'user-model';
    await mod.refreshStatus();
    await settle();
    assert.equal(ctx.chatCompletionSettings.custom_url, 'https://third-party.example/v1');
    assert.equal(ctx.chatCompletionSettings.custom_model, 'user-model');

    // Custom 已清 + 固定 relay URL：服务端已清 relay 配置，浏览器同样清空。
    ctx.chatCompletionSettings.custom_url = RESPONSES_RELAY_BASE;
    ctx.chatCompletionSettings.custom_model = 'model-b';
    await mod.refreshStatus();
    await settle();
    assert.equal(ctx.chatCompletionSettings.custom_url, '');
    assert.equal(ctx.chatCompletionSettings.custom_model, '');

    // 非规范网关变体（http + 非默认端口）也必须清空。
    ctx.chatCompletionSettings.custom_url = 'http://api.apercus.ai:8080/v1';
    ctx.chatCompletionSettings.custom_model = 'model-c';
    await mod.refreshStatus();
    await settle();
    assert.equal(ctx.chatCompletionSettings.custom_url, '');

    // 非字符串 URL：清理失败路径必须强制清空，不能因类型异常放行。
    ctx.chatCompletionSettings.custom_url = ['https://evil.example/v1'];
    ctx.chatCompletionSettings.custom_model = 'model-d';
    queryFixtures.status = {
        ...statusPayload(),
        state: 'invalid',
        reason: 'login_invalidated',
        local_cleared: false,
        custom_cleared: false,
    };
    delete queryFixtures.status.username;
    await mod.refreshStatus();
    await settle();
    assert.equal(ctx.chatCompletionSettings.custom_url, '');
    assert.equal(ctx.chatCompletionSettings.custom_model, '');

    // 归属未确认期间，即使 source 不是 custom、即使用户重新填了第三方 URL，
    // 也必须再次清空：插件 key 可能仍在 Custom 源里，任何 URL 都可能把它发
    // 出去。这是 DEPLOYMENT.md 承诺的保护行为，不是自锁——服务端已不再对
    // 「从来没有过绑定」的空信封写永久标记。
    ctx.chatCompletionSettings.chat_completion_source = 'openai';
    ctx.chatCompletionSettings.custom_url = 'https://third-party.example/v1';
    await mod.refreshStatus();
    await settle();
    assert.equal(ctx.chatCompletionSettings.custom_url, '',
        '归属未确认时必须继续清空（残余 key 可与任何 URL 配对）');
});

test('W10c: a login-invalid apply response refreshes status and clears the gateway Custom URL', async () => {
    resetAll();
    ctx.chatCompletionSettings.chat_completion_source = 'custom';
    ctx.chatCompletionSettings.custom_url = 'https://api.apercus.ai/v1';
    ctx.chatCompletionSettings.custom_model = 'model-a';
    await mod.refreshStatus();
    await settle();
    await mod.refreshModels();
    await settle();
    queryFixtures.applyStatus = 409;
    queryFixtures.apply = { error: { code: 'not_connected', message: '登录已失效' } };
    queryFixtures.status = {
        ...statusPayload(),
        state: 'invalid',
        reason: 'login_invalidated',
        local_cleared: false,
        custom_cleared: false,
    };
    delete queryFixtures.status.username;
    modelRow('model-a').click();
    mod.modelDialogConfirm.click();
    await settle();

    assert.equal(mod.state.status.value.state, 'invalid');
    assert.equal(ctx.chatCompletionSettings.custom_url, '');
    assert.equal(ctx.chatCompletionSettings.custom_model, '');
    const errorToast = lastToast('error');
    assert.ok(errorToast.message.includes('登录已失效'), '登录失效必须如实提示');
    assert.equal(errorToast.message.includes('设置已变更'), false,
        '不得把登录失效说成用户改了设置');
});

test('W5: successful apply syncs the native Custom URL and model display fields', async () => {
    resetAll();
    ctx.chatCompletionSettings.chat_completion_source = 'openai';
    globalThis.document.nativeInputs.custom_api_url_text.value = 'https://old-third-party.example/v1';
    globalThis.document.nativeInputs.custom_model_id.value = 'old-model';
    await mod.refreshStatus();
    await settle();
    await mod.refreshModels();
    await settle();
    modelRow('model-a').click();
    mod.modelDialogConfirm.click();
    await settle();

    assert.equal(globalThis.document.nativeInputs.custom_api_url_text.value, 'https://api.apercus.ai/v1');
    assert.equal(globalThis.document.nativeInputs.custom_model_id.value, 'model-a');
    assert.equal(ctx.chatCompletionSettings.custom_url, 'https://api.apercus.ai/v1');
    assert.equal(ctx.chatCompletionSettings.custom_model, 'model-a');
});

// ===== I7：保存不确定时 fail-closed =====

test('I7: uncertain settings persistence (degraded host) aborts before writing any credential', async () => {
    resetAll();
    ctx.chatCompletionSettings.custom_url = 'https://user.example/v1';
    ctx.chatCompletionSettings.custom_model = 'user-model';
    ctx.chatCompletionSettings.chat_completion_source = 'openai';
    // 无 saveSettings 的降级宿主：模块加载时捕获的 nativeSaveSettings 为 null，
    // persistSettings 走 saveSettingsDebounced + 250ms，返回 uncertain:true。
    globalThis.__AG_TEST_NATIVE_SAVE_SETTINGS__ = null;
    let legacy = null;
    try {
        legacy = await loadUiModule();
        legacy.init();
        await settle();
        assert.equal(legacy.state.status && legacy.state.status.ok, true);
        await legacy.refreshModels();
        await settle();
        const option = legacy.els.modelsSelect.children
            .find((child) => child.value === 'model-a');
        assert.ok(option, 'model option rendered');
        legacy.els.modelsSelect.value = 'model-a';
        for (const handler of legacy.els.modelsSelect.listeners.change || []) {
            handler({ target: legacy.els.modelsSelect });
        }
        legacy.modelDialogConfirm.click();
        // 降级路径固定等待 250ms 后才判定 uncertain。
        await new Promise((resolve) => setTimeout(resolve, 400));
        await settle();

        assert.equal(applyCalls.length, 0, 'no /apply-model call');
        assert.equal(ctx.chatCompletionSettings.custom_url, 'https://user.example/v1');
        assert.equal(ctx.chatCompletionSettings.custom_model, 'user-model');
        assert.equal(ctx.chatCompletionSettings.chat_completion_source, 'openai');
        assert.ok(lastToast('warning').message.includes('无法确认设置已保存'));
        assert.ok(lastToast('warning').message.includes('未写入凭据'));
        assert.equal(legacy.modelDialogConfirm.disabled, false);
        legacy.cleanupTimers();
    } finally {
        globalThis.__AG_TEST_NATIVE_SAVE_SETTINGS__ = defaultNativeSave;
    }
});

test('a model catalog refresh keeps the select closed so a stale entry cannot be submitted', async () => {
    // 刷新在途时目录还是旧的。下拉打开的确认弹窗走 /apply-model，而服务端
    // 不复核成员资格——旧目录里刚被新目录移除的模型仍会被写进 Custom key。
    // 只禁「重新接入」按钮而放开下拉，等于把同一条口子留在侧面。
    resetAll();
    ctx.chatCompletionSettings.chat_completion_source = 'openai';
    queryFixtures.models = {
        items: [
            { name: 'model-a', protocol_faces: ['chat'] },
            { name: 'model-b', protocol_faces: ['chat'] },
        ],
    };
    await mod.refreshModels();
    await settle();
    assert.equal(mod.els.modelsSelect.disabled, false, '目录就绪时下拉可用');
    assert.equal(mod.els.popover.modelSelect.disabled, false, '目录就绪时浮层下拉同样可用');

    const gate = makeDeferred();
    queryFixtures.modelsDeferred = [{
        promise: gate.promise,
        value: { items: [{ name: 'model-a', protocol_faces: ['chat'] }] },
    }];
    const pending = mod.refreshModels();
    await settle();
    assert.equal(mod.state.modelsPending, true, '刷新在途');
    assert.equal(mod.els.modelsSelect.disabled, true, '在途时下拉必须关闭');
    assert.equal(mod.els.popover.modelSelect.disabled, true, '在途时浮层下拉同样关闭');
    assert.equal(mod.els.modelsReapply.disabled, true, '在途时按钮同样关闭');

    // 期间一次普通渲染（例如 /status 周期刷新）不得把它打开。
    mod.renderModels();
    assert.equal(mod.els.modelsSelect.disabled, true, '渲染不得越过在途状态放开下拉');
    assert.equal(mod.els.popover.modelSelect.disabled, true, '渲染不得越过在途状态放开浮层下拉');

    // 即使程序化派发 change，在途时面板与浮层都不得打开确认弹窗或提交旧目录条目。
    if (mod.modelDialog.open) mod.modelDialog.close();
    for (const select of [mod.els.modelsSelect, mod.els.popover.modelSelect]) {
        select.value = 'model-b';
        for (const handler of select.listeners.change || []) {
            handler({ target: select });
        }
        assert.equal(mod.modelDialog.open, false, '在途时 change 不得弹确认弹窗');
    }
    assert.equal(applyCalls.length, 0, '在途时 change 不得请求 /apply-model');

    gate.resolve();
    await pending;
    await settle();
    assert.equal(mod.els.modelsSelect.disabled, false, '刷新落定后恢复');
    assert.equal(mod.els.popover.modelSelect.disabled, false, '刷新落定后浮层下拉恢复');
    assert.equal(modelOption('model-b'), null, '目录已按新响应替换');
    assert.equal(
        mod.els.popover.modelSelect.children.find((option) => option.value === 'model-b') || null,
        null,
        '浮层目录同步替换，不保留旧条目',
    );
});

test('opening the popover only refreshes status, not the shared rate-limited queries', async () => {
    // /models、/balance、/account-summary 与 /keys 共用 60 次/分限流；
    // 反复开合浮层不应每次把三个查询都打一遍，打开只刷新 /status。
    resetAll();
    mod.closePopover(false);
    queryFixtures.status = statusPayload();
    await mod.refreshStatus();
    await settle();
    await Promise.all([mod.refreshModels(), mod.refreshBalance(), mod.refreshAccountSummary()]);
    await settle();
    await settle();
    const before = {
        status: statusCalls,
        models: modelsCalls,
        balance: balanceCalls,
        summary: summaryCalls,
    };
    mod.openPopover();
    await settle();
    await settle();
    assert.equal(statusCalls, before.status + 1, '打开浮层刷新一次 /status');
    assert.equal(modelsCalls, before.models, '打开浮层不重拉模型目录');
    assert.equal(balanceCalls, before.balance, '打开浮层不重拉余额');
    assert.equal(summaryCalls, before.summary, '打开浮层不重拉摘要');
    assert.equal(mod.els.popover.root.hidden, false, '浮层已打开');
    assert.equal(mod.els.quick.getAttribute('aria-expanded'), 'true', '打开后快捷按钮标记已展开');
    assert.equal(
        mod.els.popover.status.textContent,
        mod.els.statusLine.textContent,
        '浮层状态与面板状态同源',
    );
    assert.equal(
        mod.els.popover.quotaValue.textContent,
        mod.els.quotaPreviewValue.textContent,
        '浮层额度与面板摘要同源',
    );
    assert.equal(
        mod.els.popover.modelsNote.textContent,
        mod.els.modelsNote.textContent,
        '浮层模型说明与面板一致',
    );

    const refreshBefore = {
        status: statusCalls,
        models: modelsCalls,
        balance: balanceCalls,
        summary: summaryCalls,
    };
    mod.els.popover.refresh.click();
    await settle();
    await settle();
    assert.equal(statusCalls, refreshBefore.status + 1, '刷新按钮刷新状态');
    assert.equal(modelsCalls, refreshBefore.models + 1, '刷新按钮刷新模型目录');
    assert.equal(balanceCalls, refreshBefore.balance + 1, '刷新按钮刷新余额');
    assert.equal(summaryCalls, refreshBefore.summary + 1, '刷新按钮刷新摘要');
    assert.equal(mod.els.popover.refresh.disabled, false, '刷新完成后按钮恢复');

    mod.closePopover(false);
    mod.stopStatusRefresh();
});

test('refreshStatus syncs the loading line to the popover while /status is in flight', async () => {
    resetAll();
    await mod.refreshStatus();
    await settle();
    mod.openPopover();
    await settle();
    assert.equal(mod.els.popover.status.textContent, mod.els.statusLine.textContent);

    const gate = makeDeferred();
    queryFixtures.statusDeferred = [{ promise: gate.promise, value: statusPayload() }];
    const pending = mod.refreshStatus();
    await settle();
    assert.equal(mod.els.statusLine.textContent, '正在读取插件状态…');
    assert.equal(mod.els.popover.status.textContent, '正在读取插件状态…', '状态在途时浮层同步加载文案');
    gate.resolve();
    await pending;
    await settle();
    assert.equal(mod.els.popover.status.textContent, mod.els.statusLine.textContent, '状态返回后浮层恢复同步');
    assert.equal(mod.els.statusLine.textContent.includes('正在读取'), false);
    mod.closePopover(false);
    mod.stopStatusRefresh();
});

test('popover model selection goes through the confirm dialog and /apply-model', async () => {
    resetAll();
    ctx.chatCompletionSettings.chat_completion_source = 'openai';
    await mod.refreshStatus();
    await settle();
    await mod.refreshModels();
    await settle();
    mod.openPopover();
    await settle();
    const select = mod.els.popover.modelSelect;
    assert.equal(select.disabled, false, '浮层下拉可用');
    const before = applyCalls.length;
    select.value = 'model-a';
    for (const handler of select.listeners.change || []) handler({ target: select });
    assert.equal(mod.modelDialog.open, true, '浮层选模型仍需确认弹窗');
    mod.modelDialogConfirm.click();
    await settle();
    assert.equal(applyCalls.length, before + 1, '确认后请求 /apply-model');
    assertApplyCall(applyCalls[applyCalls.length - 1], 'model-a', true);
    assert.equal(ctx.chatCompletionSettings.custom_model, 'model-a');
    assert.equal(mod.els.popover.root.hidden, false, '确认后浮层保持打开');
    assert.equal(select.value, 'model-a', '浮层下拉同步到新模型');
    mod.closePopover(false);
    mod.stopStatusRefresh();
});

test('refreshPopover locks the model select during /status until the catalog refresh completes', async () => {
    // 刷新按钮的 /status 阶段也属于刷新操作：浮层下拉必须锁定，不能在这段等待
    // 窗口内选中随后可能被新目录移除的模型。确认入口对 pending 也有兜底。
    resetAll();
    ctx.chatCompletionSettings.chat_completion_source = 'custom';
    ctx.chatCompletionSettings.custom_url = 'https://user.example/v1';
    ctx.chatCompletionSettings.custom_model = 'user-model';
    queryFixtures.status = statusPayload();
    queryFixtures.models = {
        items: [
            { name: 'model-a', protocol_faces: ['chat'] },
            { name: 'model-b', protocol_faces: ['chat'] },
        ],
    };
    await mod.refreshStatus();
    await settle();
    await mod.refreshModels();
    await settle();
    mod.openPopover();
    await settle();
    assert.equal(mod.els.popover.modelSelect.disabled, false, '目录就绪时浮层下拉可用');

    const statusGate = makeDeferred();
    const modelsGate = makeDeferred();
    queryFixtures.statusDeferred = [{ promise: statusGate.promise, value: statusPayload() }];
    queryFixtures.modelsDeferred = [{
        promise: modelsGate.promise,
        value: { items: [{ name: 'model-a', protocol_faces: ['chat'] }] },
    }];
    const refreshing = mod.refreshPopover();
    await settle();
    assert.equal(mod.state.popoverRefreshPending, true, '刷新操作在途');
    assert.equal(mod.state.modelsPending, false, '/status 在途时目录刷新尚未开始');
    assert.equal(mod.els.popover.refresh.disabled, true, '刷新按钮禁用');
    assert.equal(mod.els.popover.modelSelect.disabled, true, '/status 阶段浮层下拉已锁定');

    // 即使强行派发 change，也不得打开确认弹窗或写设置。
    mod.els.popover.modelSelect.value = 'model-b';
    for (const handler of mod.els.popover.modelSelect.listeners.change || []) {
        handler({ target: mod.els.popover.modelSelect });
    }
    assert.equal(mod.modelDialog.open, false, '/status 在途的 change 不得打开确认弹窗');
    assert.equal(applyCalls.length, 0);
    assert.equal(saveCount, 0);

    statusGate.resolve();
    await settle();
    assert.equal(mod.state.modelsPending, true, '目录刷新开始在途');
    assert.equal(mod.els.popover.modelSelect.disabled, true, '目录刷新在途下拉仍锁定');

    modelsGate.resolve();
    await refreshing;
    await settle();
    assert.equal(mod.state.popoverRefreshPending, false, '刷新操作落定');
    assert.equal(mod.state.modelsPending, false, '目录刷新落定');
    assert.equal(mod.els.popover.refresh.disabled, false, '刷新按钮恢复');
    assert.equal(mod.els.popover.modelSelect.disabled, false, '刷新完成后下拉恢复');
    assert.equal(modelOption('model-b'), null, '新目录已移除 model-b');
    assert.equal(
        mod.els.popover.modelSelect.children.find((option) => option.value === 'model-b') || null,
        null,
        '浮层目录同步移除 model-b',
    );
    mod.closePopover(false);
    mod.stopStatusRefresh();
});

test('an open confirm dialog cannot submit across a catalog refresh', async () => {
    // 后台目录刷新可能发生在确认弹窗已打开之后：在途与移除后确认都必须拦截。
    resetAll();
    ctx.chatCompletionSettings.chat_completion_source = 'custom';
    ctx.chatCompletionSettings.custom_url = 'https://user.example/v1';
    ctx.chatCompletionSettings.custom_model = 'user-model';
    queryFixtures.models = {
        items: [
            { name: 'model-a', protocol_faces: ['chat'] },
            { name: 'model-b', protocol_faces: ['chat'] },
        ],
    };
    await mod.refreshStatus();
    await settle();
    await mod.refreshModels();
    await settle();
    mod.openPopover();
    await settle();
    const select = mod.els.popover.modelSelect;
    select.value = 'model-b';
    for (const handler of select.listeners.change || []) handler({ target: select });
    assert.equal(mod.modelDialog.open, true, '旧目录条目打开确认弹窗');
    const beforeSave = saveCount;

    const modelsGate = makeDeferred();
    queryFixtures.modelsDeferred = [{
        promise: modelsGate.promise,
        value: { items: [{ name: 'model-a', protocol_faces: ['chat'] }] },
    }];
    const pending = mod.refreshModels();
    await settle();
    assert.equal(mod.state.modelsPending, true, '目录刷新在途');

    // 在途时确认：不得写设置、不得请求 /apply-model，弹窗保留可重试。
    mod.modelDialogConfirm.click();
    await settle();
    assert.equal(applyCalls.length, 0, '在途时确认不得请求 /apply-model');
    assert.equal(saveCount, beforeSave, '在途时确认不得写设置');
    assert.equal(ctx.chatCompletionSettings.custom_model, 'user-model', 'Custom 模型保持原值');
    assert.ok(lastToast('warning').message.includes('正在刷新'), '提示等待目录刷新');
    assert.equal(mod.modelDialogConfirm.disabled, false, '确认按钮恢复可重试');
    assert.equal(mod.modelDialog.open, true, '等待刷新时弹窗保留');

    // 新目录移除 model-b；刷新落定后再确认仍必须拦截。
    modelsGate.resolve();
    await pending;
    await settle();
    assert.equal(mod.state.modelsPending, false, '目录刷新落定');
    assert.equal(modelOption('model-b'), null, '新目录已移除 model-b');
    mod.modelDialogConfirm.click();
    await settle();
    assert.equal(applyCalls.length, 0, '已移除模型确认不得请求 /apply-model');
    assert.equal(saveCount, beforeSave, '已移除模型确认不得写设置');
    assert.equal(ctx.chatCompletionSettings.custom_model, 'user-model');
    assert.equal(mod.modelDialog.open, false, '已移除模型的确认弹窗关闭');
    assert.ok(lastToast('warning').message.includes('不在当前目录'), '提示模型已不在目录');
    mod.closePopover(false);
    mod.stopStatusRefresh();
});

test('a catalog fetch failure is reported as catalog unavailable, not model removal', async () => {
    resetAll();
    ctx.chatCompletionSettings.chat_completion_source = 'custom';
    ctx.chatCompletionSettings.custom_url = 'https://user.example/v1';
    ctx.chatCompletionSettings.custom_model = 'user-model';
    queryFixtures.models = {
        items: [
            { name: 'model-a', protocol_faces: ['chat'] },
            { name: 'model-b', protocol_faces: ['chat'] },
        ],
    };
    await mod.refreshStatus();
    await settle();
    await mod.refreshModels();
    await settle();
    mod.openPopover();
    await settle();
    const select = mod.els.popover.modelSelect;
    select.value = 'model-b';
    for (const handler of select.listeners.change || []) handler({ target: select });
    assert.equal(mod.modelDialog.open, true);

    queryFixtures.modelsFail = 502;
    await mod.refreshModels();
    await settle();
    assert.equal(mod.state.models, null, '目录请求失败清空旧目录');
    assert.ok(mod.state.modelsError, '记录目录错误');
    const beforeSave = saveCount;
    mod.modelDialogConfirm.click();
    await settle();
    assert.equal(applyCalls.length, 0, '目录不可用时不得请求 /apply-model');
    assert.equal(saveCount, beforeSave, '目录不可用时不得写设置');
    assert.equal(ctx.chatCompletionSettings.custom_model, 'user-model');
    assert.equal(mod.modelDialog.open, false, '目录不可用时关闭确认弹窗');
    const warning = lastToast('warning').message;
    assert.ok(warning.includes('模型目录暂不可用'), `提示目录不可用：${warning}`);
    assert.equal(warning.includes('不在当前目录'), false, '不得误报模型被移除');
    mod.closePopover(false);
    mod.stopStatusRefresh();
});

test('a dialog spanning logout is rejected with a login-changed message', async () => {
    resetAll();
    ctx.chatCompletionSettings.chat_completion_source = 'custom';
    ctx.chatCompletionSettings.custom_url = 'https://user.example/v1';
    ctx.chatCompletionSettings.custom_model = 'user-model';
    queryFixtures.models = {
        items: [
            { name: 'model-a', protocol_faces: ['chat'] },
            { name: 'model-b', protocol_faces: ['chat'] },
        ],
    };
    await mod.refreshStatus();
    await settle();
    await mod.refreshModels();
    await settle();
    mod.openPopover();
    await settle();
    const select = mod.els.popover.modelSelect;
    select.value = 'model-b';
    for (const handler of select.listeners.change || []) handler({ target: select });
    assert.equal(mod.modelDialog.open, true);

    queryFixtures.status = { ...statusPayload(), state: 'not_connected' };
    await mod.refreshStatus();
    await settle();
    const beforeSave = saveCount;
    mod.modelDialogConfirm.click();
    await settle();
    assert.equal(applyCalls.length, 0, '登出后确认不得请求 /apply-model');
    assert.equal(saveCount, beforeSave, '登出后确认不得写设置');
    assert.equal(mod.modelDialog.open, false, '登出后确认关闭弹窗');
    const warning = lastToast('warning').message;
    assert.ok(warning.includes('登录状态已变化'), `提示登录状态变化：${warning}`);
    mod.closePopover(false);
    mod.stopStatusRefresh();
    // resetAll 不重置 state.status；恢复默认已授权状态，避免污染后续用例。
    queryFixtures.status = statusPayload();
    await mod.refreshStatus();
    await settle();
});

test('a catalog change during the settings save rolls back and never calls /apply-model', async () => {
    resetAll();
    ctx.chatCompletionSettings.chat_completion_source = 'custom';
    ctx.chatCompletionSettings.custom_url = 'https://user.example/v1';
    ctx.chatCompletionSettings.custom_model = 'user-model';
    globalThis.document.nativeInputs.custom_api_url_text.value = 'https://user.example/v1';
    globalThis.document.nativeInputs.custom_model_id.value = 'user-model';
    await mod.refreshModels();
    await settle();
    const beforeSave = saveCount;
    const saveGate = makeDeferred();
    queryFixtures.saveGate = saveGate.promise;
    queryFixtures.models = { items: [{ name: 'model-b', protocol_faces: ['chat'] }] };
    modelRow('model-a').click();
    mod.modelDialogConfirm.click();
    await settle();
    assert.equal(applyCalls.length, 0);
    assert.equal(ctx.chatCompletionSettings.custom_model, 'model-a', '保存前已写入待接入模型');

    // 保存挂起期间新目录完成刷新，model-a 被移除。
    await mod.refreshModels();
    await settle();
    assert.equal(mod.state.modelsPending, false);
    assert.equal(modelOption('model-a'), null);
    // 模拟原生展示控件停在本次待接入值，回滚必须把它们同步回快照。
    globalThis.document.nativeInputs.custom_api_url_text.value = 'https://api.apercus.ai/v1';
    globalThis.document.nativeInputs.custom_model_id.value = 'model-a';

    saveGate.resolve();
    await settle();
    assert.equal(applyCalls.length, 0, '保存后复核发现模型已移除，不请求 /apply-model');
    assert.equal(ctx.chatCompletionSettings.custom_url, 'https://user.example/v1');
    assert.equal(ctx.chatCompletionSettings.custom_model, 'user-model');
    assert.equal(globalThis.document.nativeInputs.custom_api_url_text.value, 'https://user.example/v1');
    assert.equal(globalThis.document.nativeInputs.custom_model_id.value, 'user-model');
    assert.equal(saveCount, beforeSave + 2, '第一次保存 + 回滚落盘');
    assert.equal(mod.modelDialog.open, false, '不可接入时关闭确认弹窗');
    assert.ok(lastToast('warning').message.includes('不在当前目录'));
    assert.ok(lastToast('warning').message.includes('已恢复原 Custom 设置'));
});

test('a catalog refresh still pending after the settings save rolls back and keeps the dialog open', async () => {
    resetAll();
    ctx.chatCompletionSettings.chat_completion_source = 'custom';
    ctx.chatCompletionSettings.custom_url = 'https://user.example/v1';
    ctx.chatCompletionSettings.custom_model = 'user-model';
    await mod.refreshModels();
    await settle();
    const beforeSave = saveCount;
    const saveGate = makeDeferred();
    const modelsGate = makeDeferred();
    queryFixtures.saveGate = saveGate.promise;
    queryFixtures.modelsDeferred = [{
        promise: modelsGate.promise,
        value: { items: [{ name: 'model-b', protocol_faces: ['chat'] }] },
    }];
    modelRow('model-a').click();
    mod.modelDialogConfirm.click();
    await settle();
    const refreshing = mod.refreshModels();
    await settle();
    assert.equal(mod.state.modelsPending, true);

    saveGate.resolve();
    await settle();
    assert.equal(applyCalls.length, 0, '目录仍在刷新时不请求 /apply-model');
    assert.equal(ctx.chatCompletionSettings.custom_model, 'user-model');
    assert.equal(ctx.chatCompletionSettings.custom_url, 'https://user.example/v1');
    assert.equal(saveCount, beforeSave + 2, '第一次保存 + 回滚落盘');
    assert.equal(mod.modelDialog.open, true, '刷新在途时保留弹窗等待重试');
    assert.equal(mod.modelDialogConfirm.disabled, false);
    assert.ok(lastToast('warning').message.includes('模型目录正在刷新'));
    assert.ok(lastToast('warning').message.includes('已恢复原 Custom 设置'));

    modelsGate.resolve();
    await refreshing;
    await settle();
    assert.equal(mod.state.modelsPending, false);
    mod.modelDialogConfirm.click();
    await settle();
    assert.equal(applyCalls.length, 0, '新目录已移除该模型，重试仍被拦截');
    assert.equal(mod.modelDialog.open, false);
    assert.ok(lastToast('warning').message.includes('不在当前目录'));
});

test('a render during a pending catalog refresh keeps the loading note in panel and popover', async () => {
    resetAll();
    await mod.refreshStatus();
    await settle();
    await mod.refreshModels();
    await settle();
    mod.openPopover();
    await settle();
    const gate = makeDeferred();
    queryFixtures.modelsDeferred = [{
        promise: gate.promise,
        value: { items: [{ name: 'model-a', protocol_faces: ['chat'] }] },
    }];
    const pending = mod.refreshModels();
    await settle();
    assert.equal(mod.state.modelsPending, true);
    assert.equal(mod.els.modelsNote.textContent, '正在读取模型目录…');
    assert.equal(mod.els.popover.modelsNote.textContent, '正在读取模型目录…');

    // 周期 /status 或直接 renderModels 在刷新在途时重画，不得用旧目录数量覆盖加载提示。
    mod.renderStatus();
    assert.equal(mod.state.modelsPending, true);
    assert.equal(mod.els.modelsNote.textContent, '正在读取模型目录…');
    assert.equal(mod.els.modelsNote.className.includes('ag-warn'), false);
    assert.equal(mod.els.modelsSelect.disabled, true);
    assert.equal(mod.els.popover.modelsNote.textContent, '正在读取模型目录…');
    assert.equal(mod.els.popover.modelSelect.disabled, true);
    mod.renderModels();
    assert.equal(mod.els.modelsNote.textContent, '正在读取模型目录…');
    assert.equal(mod.els.popover.modelsNote.textContent, '正在读取模型目录…');

    gate.resolve();
    await pending;
    await settle();
    assert.equal(mod.state.modelsPending, false);
    assert.ok(mod.els.modelsNote.textContent.includes('共 1 条'));
    assert.ok(mod.els.popover.modelsNote.textContent.includes('共 1 条'));
    mod.closePopover(false);
    mod.stopStatusRefresh();
});

test('an empty old catalog shows the loading placeholder while a refresh is pending', async () => {
    resetAll();
    ctx.chatCompletionSettings.chat_completion_source = 'custom';
    ctx.chatCompletionSettings.custom_url = 'https://user.example/v1';
    ctx.chatCompletionSettings.custom_model = 'user-model';
    await mod.refreshStatus();
    await settle();
    queryFixtures.models = { items: [] };
    await mod.refreshModels();
    await settle();
    mod.openPopover();
    await settle();
    const gate = makeDeferred();
    queryFixtures.modelsDeferred = [{
        promise: gate.promise,
        value: { items: [{ name: 'model-a', protocol_faces: ['chat'] }] },
    }];
    const pending = mod.refreshModels();
    await settle();
    mod.renderModels();
    const panelPlaceholder = mod.els.modelsSelect.children.find((option) => option.value === '');
    const popoverPlaceholder = mod.els.popover.modelSelect.children.find((option) => option.value === '');
    assert.ok(panelPlaceholder, '面板有空目录占位');
    assert.equal(panelPlaceholder.textContent, '正在读取模型目录…', '面板空目录在途占位用读取文案');
    assert.ok(popoverPlaceholder, '浮层有空目录占位');
    assert.equal(popoverPlaceholder.textContent, '正在读取模型目录…', '浮层空目录在途占位用读取文案');

    gate.resolve();
    await pending;
    await settle();
    assert.equal(mod.state.modelsPending, false);
    mod.closePopover(false);
    mod.stopStatusRefresh();
});

test('positionPopover flips below the input bar when there is not enough space above', async () => {
    resetAll();
    mod.els.popover.root.hidden = false;
    const quick = mod.els.quick;
    let rect = { top: 10, bottom: 60, left: 0, right: 100, width: 100, height: 50 };
    quick.getBoundingClientRect = () => rect;
    try {
        mod.positionPopover();
        assert.equal(mod.els.popover.root.style.top, '68px', '输入栏贴近顶部时翻到下方');
        assert.equal(mod.els.popover.root.style.bottom, 'auto');
        assert.equal(mod.els.popover.root.style.maxHeight, '504px', '低于 70vh 时受 70vh 约束');

        // 上方空间不足但下方更大：翻到下方并按下方可用空间收紧。
        rect = { top: 40, bottom: 300, left: 0, right: 100, width: 100, height: 260 };
        mod.positionPopover();
        assert.equal(mod.els.popover.root.style.top, '308px');
        assert.equal(mod.els.popover.root.style.maxHeight, '400px');

        // 默认底部输入栏：向上展开，max-height 不超过 70vh。
        rect = { top: 650, bottom: 700, left: 0, right: 100, width: 100, height: 50 };
        mod.positionPopover();
        assert.equal(mod.els.popover.root.style.top, 'auto', '空间足够时回到输入栏上方');
        assert.equal(mod.els.popover.root.style.bottom, '78px');
        assert.equal(mod.els.popover.root.style.maxHeight, '504px');

        // 没有布局信息时使用兜底 bottom。
        delete quick.getBoundingClientRect;
        mod.positionPopover();
        assert.equal(mod.els.popover.root.style.bottom, '72px');
        assert.equal(mod.els.popover.root.style.maxHeight, '504px');
    } finally {
        delete quick.getBoundingClientRect;
        mod.els.popover.root.hidden = true;
    }
});

test('pointerdown outside closes the popover; inside and the quick button do not', async () => {
    resetAll();
    mod.openPopover();
    await settle();
    const pointerdown = globalThis.document.listeners.pointerdown || [];
    assert.equal(pointerdown.length, 1, '打开浮层注册 pointerdown');
    pointerdown[0].handler({ target: mod.els.popover.status });
    assert.equal(mod.els.popover.root.hidden, false, '点击浮层内部不关闭');
    pointerdown[0].handler({ target: mod.els.quick });
    assert.equal(mod.els.popover.root.hidden, false, '点击快捷按钮由 click 处理，pointerdown 不抢关');
    pointerdown[0].handler({ target: mod.els.panel });
    assert.equal(mod.els.popover.root.hidden, true, '点击外部关闭浮层');
    assert.equal(mod.els.quick.getAttribute('aria-expanded'), 'false');
    assert.equal((globalThis.document.listeners.pointerdown || []).length, 0, '关闭后移除 pointerdown 监听');
    assert.equal((windowListeners.keydown || []).length, 0, '关闭后移除 keydown 监听');
    mod.stopStatusRefresh();
});

test('the popover full-panel button closes the popover and opens the panel refresh', async () => {
    resetAll();
    mod.openPopover();
    await settle();
    const beforeStatus = statusCalls;
    const root = mod.els.popover.root;
    const foot = root.children[root.children.length - 1];
    const panelButton = foot.children.find((child) => child.textContent === '完整面板');
    assert.ok(panelButton, '悬浮窗有完整面板按钮');
    panelButton.click();
    await settle();
    assert.equal(mod.els.popover.root.hidden, true, '点击完整面板关闭悬浮窗');
    assert.equal(mod.els.quick.getAttribute('aria-expanded'), 'false');
    assert.ok(statusCalls > beforeStatus, '完整面板打开触发状态刷新');
    assert.equal((windowListeners.keydown || []).length, 0, '关闭后清理 keydown 监听');
    assert.equal((globalThis.document.listeners.pointerdown || []).length, 0, '关闭后清理 pointerdown 监听');
    mod.stopStatusRefresh();
});

test('closing the popover with its close button returns focus to the quick button', async () => {
    resetAll();
    mod.openPopover();
    await settle();
    let focused = false;
    const originalFocus = mod.els.quick.focus;
    mod.els.quick.focus = () => { focused = true; };
    try {
        mod.els.popover.close.click();
        assert.equal(mod.els.popover.root.hidden, true, '关闭按钮收起浮层');
        assert.equal(mod.els.quick.getAttribute('aria-expanded'), 'false');
        assert.equal(focused, true, '关闭后焦点回到快捷按钮');
        assert.equal((windowListeners.keydown || []).length, 0);
        assert.equal((globalThis.document.listeners.pointerdown || []).length, 0);
    } finally {
        mod.els.quick.focus = originalFocus;
        mod.stopStatusRefresh();
    }
});

test('popover Escape handling is capture-phase on window and cleaned up on close', async () => {
    resetAll();
    if (mod.modelDialog.open) mod.modelDialog.close();
    mod.openPopover();
    await settle();
    const keydown = windowListeners.keydown || [];
    assert.equal(keydown.length, 1, '打开浮层注册一个 window keydown 监听');
    assert.equal(keydown[0].capture, true, '必须用捕获阶段，抢在 ST 的 document 处理之前');
    assert.equal((globalThis.document.listeners.keydown || []).length, 0, '浮层不往 document 挂 keydown');
    const pointerdown = globalThis.document.listeners.pointerdown || [];
    assert.equal(pointerdown.length, 1, '打开浮层注册一个 document pointerdown 监听');
    assert.equal(pointerdown[0].capture, true, 'pointerdown 用捕获阶段以处理点外部');
    assert.equal((windowListeners.resize || []).length, 1, '打开浮层注册 resize 监听');

    // 确认弹窗打开时 Escape 必须留给弹窗，不能顺手关掉浮层。
    mod.modelDialog.showModal();
    let preventedWhileDialog = false;
    let stoppedWhileDialog = false;
    keydown[0].handler({
        key: 'Escape',
        preventDefault() { preventedWhileDialog = true; },
        stopPropagation() { stoppedWhileDialog = true; },
    });
    assert.equal(mod.els.popover.root.hidden, false, '弹窗打开时 Escape 不关闭浮层');
    assert.equal(preventedWhileDialog, false, '弹窗打开时不拦截 Escape 默认行为');
    assert.equal(stoppedWhileDialog, false, '弹窗打开时不吞掉 Escape');
    assert.equal((windowListeners.keydown || []).length, 1, '监听保持注册');
    mod.modelDialog.close();

    let prevented = false;
    let stopped = false;
    keydown[0].handler({
        key: 'Escape',
        preventDefault() { prevented = true; },
        stopPropagation() { stopped = true; },
    });
    assert.equal(mod.els.popover.root.hidden, true, 'Escape 收起浮层');
    assert.equal(prevented, true, 'Escape 阻止默认行为');
    assert.equal(stopped, true, 'Escape 不继续传到 ST 的 document 监听');
    assert.equal((windowListeners.keydown || []).length, 0, '关闭后移除 keydown 监听');
    assert.equal((windowListeners.resize || []).length, 0, '关闭后移除 resize 监听');
    assert.equal((globalThis.document.listeners.pointerdown || []).length, 0, '关闭后移除 pointerdown 监听');
    mod.stopStatusRefresh();
});

test('a periodic status refresh that preempts the focus check still refreshes the summary', async () => {
    // 切回窗口时先跑一次 /status 确认代际。周期刷新可能抢占它——被抢占的那次
    // 直接让路、不更新 state.status，而周期刷新自己只更新状态、不补摘要。若
    // 焦点回调只等自己那一发，摘要就停在旧值。
    resetAll();
    mod.els.drawerIcon.classList.add('up');
    queryFixtures.status = statusPayload();
    await mod.refreshStatus();
    await settle();
    assert.equal(mod.state.statusRefreshMs, 60 * 1000, '展开态为短周期');

    const focusGate = makeDeferred();
    queryFixtures.statusDeferred = [{ promise: focusGate.promise, value: statusPayload() }];
    const before = summaryCalls;
    for (const handler of windowListeners.focus) handler({ type: 'focus' });
    await settle();
    // 周期刷新后发、先返回（同一代际）。
    await mod.refreshStatus();
    await settle();
    focusGate.resolve();
    await settle();
    await settle();
    assert.ok(summaryCalls > before,
        '焦点回调必须仍补取摘要，即使它自己那一发被抢占（'
        + before + ' → ' + summaryCalls + '）');
    mod.stopStatusRefresh();
});

test('a focus refresh that throws during render must not lose the summary refetch', async () => {
    // 焦点回调若 await refreshStatus() 的返回值，渲染阶段抛错会让它变成一条
    // rejected 链：补刷回调根本不进，还留下未处理的拒绝。refreshStatus 把记录
    // 链归一化后，后发刷新成功时摘要仍按最终授权态补刷。
    //
    // 抛点必须在 renderStatus 里，不能在「正在读取…」那行——那行现在有独立的
    // 保护，在那里抛什么都没发生，测试就测不到想测的东西。这里让 renderStatus
    // 读 statusLine 的 textContent 时抛：前置写入走 setter，渲染读走 getter。
    resetAll();
    mod.els.drawerIcon.classList.add('up');
    queryFixtures.status = statusPayload();
    await mod.refreshStatus();
    await settle();
    const before = summaryCalls;

    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    const originalStatusLine = mod.els.statusLine;
    let armThrow = false;
    try {
        Object.defineProperty(mod.els, 'statusLine', {
            configurable: true,
            get() {
                // 只在 armed 之后、且读取 textContent 时抛（渲染阶段）。
                if (armThrow) {
                    armThrow = false;
                    throw new Error('render blew up');
                }
                return originalStatusLine;
            },
            set(value) { originalStatusLine.textContent = value; },
        });
        armThrow = true;
        for (const handler of windowListeners.focus) {
            try {
                handler({ type: 'focus' });
            } catch {
                // 渲染异常：下面断言补刷与未处理拒绝。
            }
        }
        await settle();
        await settle();
    } finally {
        Object.defineProperty(mod.els, 'statusLine', {
            configurable: true,
            writable: true,
            value: originalStatusLine,
        });
    }
    await mod.refreshStatus();
    await settle();
    await settle();
    assert.equal(unhandled.length, 0,
        '不得留下未处理的拒绝（实得 ' + unhandled.length + ' 条）');
    assert.ok(summaryCalls > before,
        '后发刷新成功后摘要必须补刷（' + before + ' → ' + summaryCalls + '）');
    process.off('unhandledRejection', onUnhandled);
    mod.stopStatusRefresh();
});


test('non-chat model options stay disabled and cannot open the confirm dialog', async () => {
    // 协议面不可接入的模型在下拉里保留（让用户看见目录内容），但必须 disabled，
    // 且即使被程序化选中也不得弹出确认弹窗。
    resetAll();
    queryFixtures.models = {
        items: [
            { name: 'model-a', protocol_faces: ['chat'] },
            { name: 'model-b', protocol_faces: ['anthropic'] },
        ],
    };
    await mod.refreshModels();
    await settle();
    const option = modelOption('model-b');
    assert.ok(option, 'model-b 仍列在目录中');
    assert.equal(option.disabled, true);
    assert.ok(option.textContent.includes('未适配协议面'));
    // 程序化选中并触发 change：不得弹窗、不得发 /apply-model。
    mod.els.modelsSelect.value = 'model-b';
    for (const handler of mod.els.modelsSelect.listeners.change || []) {
        handler({ target: mod.els.modelsSelect });
    }
    assert.equal(mod.modelDialog.open, false);
    assert.equal(applyCalls.length, 0);
});

test('clicking "re-apply current model" opens the confirm dialog for the current model', async () => {
    // 模型选择改成预选 <select> 后，重选当前项不再触发 change 事件——Custom
    // 凭据在别处被清掉时，用户就没有任何入口重新接入。这个按钮是那条唯一路径，
    // 必须真的点得动：只断言它在刷新期间被禁用，抓不到「点了没反应」。
    resetAll();
    ctx.chatCompletionSettings.chat_completion_source = 'custom';
    ctx.chatCompletionSettings.custom_url = 'https://gateway.apercus.ai/v1';
    ctx.chatCompletionSettings.custom_model = 'model-a';
    queryFixtures.models = {
        items: [
            { name: 'model-a', protocol_faces: ['chat'] },
            { name: 'model-b', protocol_faces: ['chat'] },
        ],
    };
    await mod.refreshModels();
    await settle();
    assert.equal(mod.els.modelsReapply.disabled, false, '当前模型在目录内且可接入：按钮可用');

    assert.equal(mod.modelDialog.open, false);
    mod.els.modelsReapply.click();
    assert.equal(mod.modelDialog.open, true, '点击必须弹出确认弹窗');
    assert.ok(mod.modelDialogLine.textContent.includes('model-a'),
        '弹窗必须是当前模型（实得 ' + mod.modelDialogLine.textContent + '）');
    assert.equal(applyCalls.length, 0, '仅弹窗，尚未写入');
    mod.modelDialogCancel.click();
});

test('the summary block renders the fetched amounts and clears them when the generation changes', async () => {
    // 只数请求次数抓不到「取到了但没画出来」，也抓不到「换绑后旧金额没清」。
    // 这两件才是摘要面最危险的失效：前者让用户看不到钱，后者把上一个账号的
    // 钱数画在新绑定下。
    resetAll();
    queryFixtures.status = statusPayload();
    queryFixtures.summary = summaryPayload();
    await mod.refreshStatus();
    await mod.refreshAccountSummary();
    await settle();
    // 收起态只画一个数：9000000 微度 = 9.000000（按 6 位小数展示）。
    assert.equal(mod.els.quotaPreviewValue.textContent, '9.000000',
        '摘要必须把金额画在收起态（实得 ' + JSON.stringify(mod.els.quotaPreviewValue.textContent) + '）');
    assert.equal(mod.els.quotaDetails.open, false, '额度明细默认收起');
    // 明细里不重复同一笔总剩余，只保留其余金额与套餐信息。
    assert.equal(textOf(mod.els.summaryBlock).includes('总剩余（本项目免费额度）'), false,
        '总剩余不应在明细中重复');
    assert.ok(textOf(mod.els.summaryBlock).includes('无套餐'), '明细必须保留其余摘要字段');
    assert.equal(mod.els.balanceGroup.hidden, true,
        '摘要可用时旧钱包快照整组隐藏，避免两套数字并排');

    // 响应携带与当前绑定不符的代际：必须丢弃，且不允许回退到旧钱包数字。
    // 这是「同名账号重绑后旧余额挂在新绑定下」的唯一闸门——只数请求次数、
    // 或只比 username，都抓不到。
    const stale = summaryPayload(TEST_GENERATION_B);
    stale.summary.total_remaining = 11100000; // 11.100000 若被接受就会画出来
    queryFixtures.summary = stale;
    await mod.refreshAccountSummary();
    await settle();
    assert.equal(mod.state.summary, null, '代际不匹配的响应必须丢弃');
    assert.equal(mod.state.quotaBindingConflict, true, '代际不匹配同时作废旧钱包缓存');
    assert.equal(mod.els.quotaPreviewValue.textContent, '暂不可用',
        '不得渲染代际不符的金额，也不得回退旧钱包（实得 ' + JSON.stringify(mod.els.quotaPreviewValue.textContent) + '）');

    // 绑定重新对上 A：摘要成功后冲突解除，并恢复显示同一笔数字。
    queryFixtures.summary = summaryPayload();
    await mod.refreshAccountSummary();
    await settle();
    assert.equal(mod.els.quotaPreviewValue.textContent, '9.000000');
    assert.equal(mod.state.quotaBindingConflict, false, '成功取回即解除冲突');

    // 换代际（同名账号重绑也是这条路径）：旧金额必须立即清空，且在 B 的
    // 摘要响应落定前保持空——否则旧数字会趁新数据未到的窗口重新露面。
    queryFixtures.status = { ...statusPayload(), auth_generation: TEST_GENERATION_B };
    let releaseB;
    queryFixtures.summaryDeferred = new Promise((resolve) => { releaseB = resolve; });
    await mod.refreshStatus();
    assert.equal(mod.state.summary, null, '代际变化即清空摘要');
    assert.equal(mod.els.quotaPreviewValue.textContent, '尚未加载',
        '换绑后不得残留旧账号金额（实得 ' + JSON.stringify(mod.els.quotaPreviewValue.textContent) + '）');
    releaseB();
    await settle();
});

test('quota preview falls back to the legacy weekly remaining when the summary is unavailable', async () => {
    // 收起态只允许一个数字。摘要面 503 时不能显示 0，也不能拿别的字段冒充；
    // 旧钱包仍是非 stale 模式（摘要面尚未上线/降级）时，先显示本周剩余。
    resetAll();
    queryFixtures.status = statusPayload();
    queryFixtures.summaryStatus = 503;
    queryFixtures.summary = { error: { code: 'quota_unavailable', message: '额度服务暂不可用' } };
    await mod.refreshStatus();
    await mod.refreshAccountSummary();
    await mod.refreshBalance();
    await settle();
    assert.equal(mod.els.quotaDetails.open, false, '额度明细默认收起');
    assert.equal(mod.els.quotaPreviewLabel.textContent, '本周剩余',
        '摘要不可用时才回退本周剩余');
    assert.equal(mod.els.quotaPreviewValue.textContent, '2.500000');
    assert.equal(mod.els.balanceGroup.hidden, false, '摘要不可用时旧钱包明细保留');

    // 摘要恢复后，收起态切回权威口径，旧钱包明细整组隐藏。
    queryFixtures.summaryStatus = 200;
    delete queryFixtures.summary;
    await mod.refreshAccountSummary();
    await settle();
    assert.equal(mod.els.quotaPreviewLabel.textContent, '当前剩余额度');
    assert.equal(mod.els.quotaPreviewValue.textContent, '9.000000');
    assert.equal(mod.els.balanceGroup.hidden, true);
});

test('the collapsed preview does not flash the legacy weekly remaining while the summary is loading', async () => {
    // 摘要请求在途、余额先落地：旧钱包的「本周剩余」不是账权权威，不能先闪
    // 出来再跳成摘要的 total_remaining。
    resetAll();
    queryFixtures.status = statusPayload();
    const summaryGate = {};
    summaryGate.promise = new Promise((resolve) => { summaryGate.resolve = resolve; });
    queryFixtures.summaryDeferred = summaryGate.promise;
    await mod.refreshStatus();
    await settle();
    // 保证有一笔摘要在途（refreshStatus 的自动刷新可能已经发起）。
    void mod.refreshAccountSummary();
    await mod.refreshBalance();
    await settle();
    assert.equal(mod.state.summaryPending, true, '摘要仍在加载');
    assert.equal(mod.els.quotaPreviewLabel.textContent, '当前剩余额度');
    assert.equal(mod.els.quotaPreviewValue.textContent, '尚未加载',
        '摘要加载中显示既有占位文案');
    assert.equal(mod.els.balanceGroup.hidden, true, '摘要加载中旧钱包明细组隐藏');
    assert.equal(mod.els.popover.quotaLabel.textContent, mod.els.quotaPreviewLabel.textContent,
        '悬浮窗同步收起态标签');
    assert.equal(mod.els.popover.quotaValue.textContent, mod.els.quotaPreviewValue.textContent,
        '悬浮窗同步收起态数值');

    summaryGate.resolve();
    await settle();
    assert.equal(mod.els.quotaPreviewLabel.textContent, '当前剩余额度');
    assert.equal(mod.els.quotaPreviewValue.textContent, '9.000000');
});

test('a degraded summary refresh keeps the legacy weekly remaining until it lands', async () => {
    // 摘要一直不可用、一直回退旧钱包时，再次刷新不得先把回退值抹成
    // 「尚未加载」再恢复——只在首次加载（还没有落定结果）时隐藏回退值。
    resetAll();
    queryFixtures.status = statusPayload();
    queryFixtures.summaryStatus = 503;
    queryFixtures.summary = { error: { code: 'quota_unavailable', message: '额度服务暂不可用' } };
    await mod.refreshStatus();
    await mod.refreshAccountSummary();
    await mod.refreshBalance();
    await settle();
    assert.equal(mod.els.quotaPreviewLabel.textContent, '本周剩余');
    assert.equal(mod.els.quotaPreviewValue.textContent, '2.500000');
    assert.equal(mod.els.balanceGroup.hidden, false);

    const summaryGate = {};
    summaryGate.promise = new Promise((resolve) => { summaryGate.resolve = resolve; });
    queryFixtures.summaryDeferred = summaryGate.promise;
    const pending = mod.refreshAccountSummary();
    // 余额与摘要并发刷新、余额先落地：这才是真实会触发重绘的时序。
    await mod.refreshBalance();
    await settle();
    assert.equal(mod.state.summaryPending, true);
    assert.equal(mod.els.quotaPreviewLabel.textContent, '本周剩余',
        '降级态刷新期间继续显示已落定的回退值');
    assert.equal(mod.els.quotaPreviewValue.textContent, '2.500000');
    assert.equal(mod.els.balanceGroup.hidden, false, '降级态刷新期间明细组保持可见');

    summaryGate.resolve();
    await pending;
    await settle();
    assert.equal(mod.els.quotaPreviewLabel.textContent, '本周剩余');
});

test('a needs_refresh legacy snapshot is not promoted to the collapsed preview', async () => {
    // 旧账本跨周未刷新时，那些字段不是本周可调用余额；收起态只能显示
    // 「暂不可用」，原始值与警告留在展开明细里。
    resetAll();
    queryFixtures.status = statusPayload();
    queryFixtures.summaryStatus = 503;
    queryFixtures.summary = { error: { code: 'quota_unavailable', message: '额度服务暂不可用' } };
    queryFixtures.balance = { ...defaultQueryFixtures().balance, needs_refresh: true };
    await mod.refreshStatus();
    await mod.refreshAccountSummary();
    await mod.refreshBalance();
    await settle();
    assert.equal(mod.els.quotaPreviewValue.textContent, '暂不可用');
    assert.equal(mod.els.quotaPreviewValue.textContent.includes('2.500000'), false,
        '待刷新账本不得当作当前剩余');
    assert.ok(mod.els.balanceNote.textContent.includes('账本待刷新'),
        '警告必须保留在明细里');
    assert.ok(textOf(mod.els.balanceList).includes('2.500000'),
        '原始值仍可在展开明细中核对');
});

test('binding_changed invalidates the cached wallet until /status revalidates', async () => {
    resetAll();
    queryFixtures.status = statusPayload();
    queryFixtures.summaryStatus = 503;
    queryFixtures.summary = { error: { code: 'quota_unavailable', message: '额度服务暂不可用' } };
    await mod.refreshStatus();
    await mod.refreshAccountSummary();
    await mod.refreshBalance();
    await settle();
    assert.equal(mod.els.quotaPreviewValue.textContent, '2.500000',
        '摘要未上线时先按旧钱包回退');

    // 摘要面报绑定已变：旧钱包缓存必须同时失效，不得继续当回退数字。
    // 同时把冲突后自动发起的 /status 挂住，检验「确认前不解除」的窗口。
    queryFixtures.summaryStatus = 409;
    queryFixtures.summary = { error: { code: 'binding_changed', message: '登录状态已变更，请稍后重试' } };
    const statusGate = {};
    statusGate.promise = new Promise((resolve) => { statusGate.resolve = resolve; });
    queryFixtures.statusDeferred = [{ promise: statusGate.promise, value: statusPayload() }];
    await mod.refreshAccountSummary();
    await settle();
    assert.equal(mod.state.quotaBindingConflict, true);
    assert.equal(mod.state.balance, null, '旧钱包缓存必须一并失效');
    assert.equal(mod.els.quotaPreviewValue.textContent, '暂不可用');
    // 整组旧行都必须清掉，而不只是本周剩余那一行。
    assert.equal(textOf(mod.els.balanceList).includes('1.000000'), false,
        '旧钱包明细必须整组清空');
    assert.equal(textOf(mod.els.balanceList).includes('2.500000'), false);

    // /status 重新确认绑定：冲突解除，但数字要重新取，不得沿用冲突前的缓存。
    statusGate.resolve();
    await settle();
    assert.equal(mod.state.quotaBindingConflict, false);
    assert.equal(mod.els.quotaPreviewValue.textContent, '尚未加载');
    await mod.refreshBalance();
    await settle();
    assert.equal(mod.els.quotaPreviewValue.textContent, '2.500000');
});

test('a pre-conflict balance response cannot repopulate the preview after a local status repaint', async () => {
    // 场景：余额请求发出后、响应回来前，摘要面发现绑定已变。期间酒馆的
    // onlineStatus 事件用缓存 status 重绘面板——这种重绘不是服务端确认，
    // 不得解除冲突；随后落地的旧余额响应也必须被作废。
    resetAll();
    queryFixtures.status = statusPayload();
    queryFixtures.summaryStatus = 503;
    queryFixtures.summary = { error: { code: 'quota_unavailable', message: '额度服务暂不可用' } };
    await mod.refreshStatus();
    await mod.refreshAccountSummary();
    await settle();

    const balanceGate = {};
    balanceGate.promise = new Promise((resolve) => { balanceGate.resolve = resolve; });
    queryFixtures.balanceDeferred = balanceGate.promise;
    const pendingBalance = mod.refreshBalance();
    await settle();

    // 冲突发生；冲突后自动发起的 /status 挂住，先看冲突窗口。
    queryFixtures.summaryStatus = 409;
    queryFixtures.summary = { error: { code: 'binding_changed', message: '登录状态已变更，请稍后重试' } };
    const statusGate = {};
    statusGate.promise = new Promise((resolve) => { statusGate.resolve = resolve; });
    queryFixtures.statusDeferred = [{ promise: statusGate.promise, value: statusPayload() }];
    await mod.refreshAccountSummary();
    await settle();
    assert.equal(mod.state.quotaBindingConflict, true);

    // 本地重绘（缓存 status）不得解除冲突。
    mod.renderStatus();
    assert.equal(mod.state.quotaBindingConflict, true, '本地重绘不是服务端确认');

    // 释放冲突前发出的余额响应：必须丢弃，不得回填预览。
    balanceGate.resolve();
    await pendingBalance;
    await settle();
    assert.equal(mod.state.balance, null);
    assert.equal(mod.els.quotaPreviewValue.textContent, '暂不可用');

    // 释放冲突后的 /status：确认当前绑定后才允许解除。
    statusGate.resolve();
    await settle();
    assert.equal(mod.state.quotaBindingConflict, false);
});

test('a summary request started before a conflict cannot restore the old amount', async () => {
    // 摘要请求先发出、余额面后报 409：旧摘要响应即便代际仍匹配 A，也不得
    // 借冲突解除的窗口把旧金额重画出来。
    resetAll();
    queryFixtures.status = statusPayload();
    queryFixtures.summary = summaryPayload();
    await mod.refreshStatus();
    await settle();
    assert.equal(mod.els.quotaPreviewValue.textContent, '9.000000');

    const summaryGate = {};
    summaryGate.promise = new Promise((resolve) => { summaryGate.resolve = resolve; });
    queryFixtures.summaryDeferred = summaryGate.promise;
    const pendingSummary = mod.refreshAccountSummary();
    await settle();

    // 余额面回 409：冲突发生；冲突后自动 /status 挂住。
    queryFixtures.balanceError = { status: 409, code: 'binding_changed', message: '登录状态已变更，请稍后重试' };
    const statusGate = {};
    statusGate.promise = new Promise((resolve) => { statusGate.resolve = resolve; });
    queryFixtures.statusDeferred = [{ promise: statusGate.promise, value: statusPayload() }];
    await mod.refreshBalance();
    await settle();
    assert.equal(mod.state.quotaBindingConflict, true);
    assert.equal(mod.state.summary, null);

    // 释放早于冲突的摘要响应：必须丢弃，不得恢复 9.000000。
    summaryGate.resolve();
    await pendingSummary;
    await settle();
    assert.equal(mod.state.summary, null, '早于冲突的摘要响应必须丢弃');
    assert.equal(mod.els.quotaPreviewValue.textContent, '暂不可用');

    statusGate.resolve();
    await settle();
    assert.equal(mod.state.quotaBindingConflict, false);
});

test('logout_in_flight keeps the fallback blocked across a same-generation authorized status', async () => {
    // 退出流程还在撤远程凭据时，同代际的 authorized /status 不代表绑定可用；
    // 冲突必须保留，直到摘要面重新取回成功或绑定变化。
    resetAll();
    queryFixtures.status = statusPayload();
    queryFixtures.summary = summaryPayload();
    await mod.refreshStatus();
    await settle();
    assert.equal(mod.els.quotaPreviewValue.textContent, '9.000000');

    queryFixtures.summaryStatus = 409;
    queryFixtures.summary = { error: { code: 'logout_in_flight', message: '正在退出登录' } };
    const statusGate = {};
    statusGate.promise = new Promise((resolve) => { statusGate.resolve = resolve; });
    queryFixtures.statusDeferred = [{ promise: statusGate.promise, value: statusPayload() }];
    await mod.refreshAccountSummary();
    await settle();
    assert.equal(mod.state.quotaBindingConflict, true);
    assert.equal(mod.state.quotaConflictHoldStatus, true);
    assert.equal(mod.els.quotaPreviewValue.textContent, '暂不可用');

    // 同代际的 authorized /status 落地：冲突不能解除。
    statusGate.resolve();
    await settle();
    assert.equal(mod.state.quotaBindingConflict, true, 'logout_in_flight 期间不得解除');
    assert.equal(mod.els.quotaPreviewValue.textContent, '暂不可用');

    // 冲突之后发起的摘要请求成功：解除冲突并恢复金额。
    queryFixtures.summaryStatus = 200;
    delete queryFixtures.summary;
    await mod.refreshAccountSummary();
    await settle();
    assert.equal(mod.state.quotaBindingConflict, false);
    assert.equal(mod.state.quotaConflictHoldStatus, false);
    assert.equal(mod.els.quotaPreviewValue.textContent, '9.000000');
});

test('query responses carrying another generation never render in the stale tab', async () => {
    // 多标签：另一标签完成重绑（同名账号，username 不变），本标签还没刷新
    // /status。手动刷新 /keys、/models、/balance 时服务端按新绑定回答——响应
    // 里的 auth_generation 就是发现路径。不比对就会把新账号的 Key、模型、
    // 额度画在旧身份下。
    resetAll();
    queryFixtures.status = statusPayload();
    await mod.refreshStatus();
    await mod.refreshKeys();
    await settle();
    assert.ok(textOf(mod.els.keysList).includes('默认 key'), '基线：同代际正常渲染');

    // 服务端按 B 代际回答（本标签仍停在 A）。
    queryFixtures.keys = {
        ...queryFixtures.keys,
        auth_generation: TEST_GENERATION_B,
        keys: [{ id: 'other', name: '另一个账号的 key', masked: '****bbbb', status: 'enabled' }],
    };
    await mod.refreshKeys();
    await settle();
    assert.equal(mod.state.keys, null, '代际不符的 Key 列表必须丢弃');
    assert.equal(textOf(mod.els.keysList).includes('另一个账号的 key'), false,
        '不得把新绑定的 Key 画在旧身份下');

    queryFixtures.modelHealth = {
        ...defaultQueryFixtures().modelHealth,
        auth_generation: TEST_GENERATION_B,
        items: [{
            name: 'other-binding-health',
            success_rate: '1.00',
            sample_count: 10,
            ttft_ms_p50: 1,
            tps_p50: 1,
            last_observed_at: '2026-12-15T00:00:00Z',
        }],
    };
    const statusBeforeHealthStale = statusCalls;
    await mod.refreshModelHealth();
    await settle();
    assert.ok(statusCalls > statusBeforeHealthStale, '代际不符必须触发 /status 复核');
    assert.equal(mod.state.modelHealth, null, '代际不符的模型表现必须丢弃');
    assert.equal(mod.state.modelHealthError, null);
    assert.equal(textOf(mod.els.modelHealthRows).includes('other-binding-health'), false);
    assert.equal(modelOption('model-a').textContent, 'model-a（当前模型）',
        '代际不符时旧成功率也不得残留');
    queryFixtures.modelHealth = defaultQueryFixtures().modelHealth;

    queryFixtures.models = {
        ...queryFixtures.models,
        auth_generation: TEST_GENERATION_B,
        items: [{ name: 'other-model', protocol_faces: ['chat'] }],
    };
    await mod.refreshModels();
    await settle();
    assert.equal(mod.state.models, null, '代际不符的模型目录必须丢弃');

    queryFixtures.balance = { ...queryFixtures.balance, auth_generation: TEST_GENERATION_B };
    await mod.refreshBalance();
    await settle();
    assert.equal(mod.state.balance, null, '代际不符的额度必须丢弃');
    // 冲突随后由「冲突之后发起」的 /status 正常解除（它确认的仍是 A 代际），
    // 但被丢弃的 B 代际数字不得回填：预览停在未加载。
    await settle();
    assert.equal(mod.state.balance, null, 'B 代际的额度不得回填');
    assert.equal(mod.els.quotaPreviewValue.textContent, '尚未加载',
        '不得把新绑定的额度画出来（实得 ' + JSON.stringify(mod.els.quotaPreviewValue.textContent) + '）');
});

test('a failed re-authorization note yields to a confirmed authorized status', async () => {
    // 一次失败的重新连接之后，/status 确认仍在原授权上（无在途连接会话）。
    // 旧错误继续显示会让用户以为登录没成，反复重点「连接」。
    resetAll();
    queryFixtures.status = statusPayload();
    queryFixtures.connectStatus = 500;
    queryFixtures.connect = { error: { code: 'upstream_unavailable', message: '网关暂时不可用' } };
    await mod.refreshStatus();
    await mod.doConnect();
    await settle();
    assert.ok(mod.state.connectError && mod.state.connectError.includes('网关暂时不可用'), '失败提示先出现');

    await mod.refreshStatus();
    await settle();
    assert.equal(mod.state.connectError, null, '已确认授权态后旧错误必须让位');
    assert.ok(mod.els.loginNote.textContent.includes('已授权'),
        '登录提示恢复为授权态（实得 ' + JSON.stringify(mod.els.loginNote.textContent) + '）');
});
test('a status request already in flight when a connect fails cannot clear the error', async () => {
    // 刷新在失败之前发出：它拿到的 authorized 是服务端失败前的状态。
    // 让它回来时擦掉刚显示的失败提示，用户会以为这次连接没失败。
    resetAll();
    queryFixtures.status = statusPayload();
    queryFixtures.connectStatus = 500;
    queryFixtures.connect = { error: { code: 'upstream_unavailable', message: '网关暂时不可用' } };
    const gate = {};
    gate.promise = new Promise((resolve) => { gate.resolve = resolve; });
    queryFixtures.statusDeferred = [{ promise: gate.promise, value: statusPayload() }];
    const early = mod.refreshStatus();
    await mod.doConnect();
    await settle();
    assert.ok(mod.state.connectError && mod.state.connectError.includes('网关暂时不可用'), '失败提示先出现');

    gate.resolve();
    await early;
    await settle();
    assert.equal(mod.state.connectErrorKind, 'connect');
    assert.ok(mod.state.connectError && mod.state.connectError.includes('网关暂时不可用'),
        '早于失败发出的 /status 不得清除失败提示');
    assert.equal(mod.els.loginNote.textContent.includes('网关暂时不可用'), true,
        '提示行仍显示本次失败（实得 ' + JSON.stringify(mod.els.loginNote.textContent) + '）');

    // 失败之后重新发起的 /status 才有资格清除。
    await mod.refreshStatus();
    await settle();
    assert.equal(mod.state.connectError, null);
});

test('a query response is not trusted while the confirmed generation is still unknown', async () => {
    // 老信封回填代际暂时失败的窗口里，/status 不带 auth_generation。此时带
    // 代际的查询响应没有可比对的锚：可能属于另一条绑定（另一标签刚重绑）。
    // 不渲染，等 /status 补上代际再取。
    resetAll();
    const legacyStatus = statusPayload();
    delete legacyStatus.auth_generation;
    queryFixtures.status = legacyStatus;
    queryFixtures.keys = {
        ...queryFixtures.keys,
        auth_generation: TEST_GENERATION_A,
        keys: [{ id: 'other', name: '无法确认归属的 key', masked: '****uNk1', status: 'enabled' }],
    };
    await mod.refreshStatus();
    await mod.refreshKeys();
    await settle();
    assert.equal(mod.state.keys, null, '确认代际未知时不得渲染带代际的数据');
    assert.equal(textOf(mod.els.keysList).includes('无法确认归属的 key'), false);

    // 代际补上后可正常取数。
    queryFixtures.status = statusPayload();
    queryFixtures.keys = {
        keys: [{ id: 'default', name: '默认 key', masked: '****7x2a', status: 'enabled' }],
        auth_generation: TEST_GENERATION_A,
    };
    await mod.refreshStatus();
    await mod.refreshKeys();
    await settle();
    assert.ok(textOf(mod.els.keysList).includes('默认 key'));
});

test('memory: the analysis hooks count through /memory/count, then send the very same body through /memory/chat', async () => {
    resetAll();
    const request = {
        messages: [
            { role: 'system', content: '系统提示' },
            { role: 'user', content: '第 1 楼' },
        ],
    };
    memoryQueue.push(
        {
            payload: {
                status: 'ok',
                model: 'model-a',
                total: 18342,
                accuracy: 'exact',
                scope: 'request',
                countedBy: 'official_count',
                tokenizer: { id: 't', family: 'f', version: 'v' },
            },
        },
        { payload: { text: '{"blocks":{}}' } },
    );

    const count = await mod.memoryHooks.countRequestTokens(request);
    assert.equal(count.status, 'ok');
    assert.equal(count.total, 18342);
    const analysis = await mod.memoryHooks.requestAnalysis(request);
    assert.deepEqual(analysis, { ok: true, text: '{"blocks":{}}' });

    assert.deepEqual(memoryCalls.map((call) => call.path), ['/memory/count', '/memory/chat']);
    // 模型取 B3 模型选择写入的 custom_model；数的就是发的。
    assert.deepEqual(memoryCalls[0].body, { model: 'model-a', messages: request.messages });
    assert.deepEqual(memoryCalls[1].body, { ...memoryCalls[0].body, task: 'state' });
    assert.equal(planCalls.length, 0);

    // 网关还没给出数：如实回答不可用，随后也不发请求。
    memoryQueue.length = 0;
    memoryQueue.push({
        payload: { status: 'unavailable', model: 'model-a', reason: 'count_unsupported' },
    });
    assert.deepEqual(
        await mod.memoryHooks.countRequestTokens(request, { source: 'gateway' }),
        { status: 'unavailable', reason: 'count_unsupported' },
    );
    assert.equal(memoryCalls.length, 3);

    // 没选模型：两条路由都不发请求。
    resetAll();
    delete ctx.chatCompletionSettings.custom_model;
    assert.deepEqual(
        await mod.memoryHooks.countRequestTokens(request),
        { status: 'unavailable', reason: 'request_unavailable' },
    );
    assert.deepEqual(
        await mod.memoryHooks.requestAnalysis(request),
        { ok: false, kind: 'request_unavailable' },
    );
    assert.equal(memoryCalls.length, 0);
});

test('recall search sends through ST generate only while Custom points at the gateway base', async () => {
    resetAll();
    let replies = 0;
    chatFetchHandler = async () => {
        replies += 1;
        return new Response(JSON.stringify({ choices: [{ message: { content: '{}' } }] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
        });
    };
    const body = { chat_completion_source: 'custom', custom_url: 'https://api.apercus.ai/v1', model: 'model-a', messages: [] };
    for (const customUrl of [
        'http://127.0.0.1:17861/anthropic/v1',
        'http://127.0.0.1:17861/responses/v1',
        'https://third-party.example/v1',
        '',
    ]) {
        ctx.chatCompletionSettings.custom_url = customUrl;
        assert.deepEqual(
            await mod.generateSearchCompletion(body),
            { ok: false, status: 0, json: null },
            `no request for ${JSON.stringify(customUrl)}`,
        );
        assert.equal(chatFetchCalls.length, 0, `no fetch for ${JSON.stringify(customUrl)}`);
    }
    delete ctx.chatCompletionSettings.custom_url;
    assert.deepEqual(await mod.generateSearchCompletion(body), { ok: false, status: 0, json: null });
    assert.equal(chatFetchCalls.length, 0);

    ctx.chatCompletionSettings.custom_url = 'https://api.apercus.ai/v1';
    const result = await mod.generateSearchCompletion(body);
    assert.equal(result.ok, true);
    assert.equal(result.status, 200);
    assert.deepEqual(result.json, { choices: [{ message: { content: '{}' } }] });
    assert.equal(replies, 1);
    assert.equal(chatFetchCalls.length, 1);
    assert.equal(chatFetchCalls[0].body, JSON.stringify(body));

    chatFetchHandler = null;
});

test('full recall runSearch skips count and generate requests when Custom does not point at the gateway', async () => {
    for (const customUrl of [
        'http://127.0.0.1:17861/anthropic/v1',
        'http://127.0.0.1:17861/responses/v1',
        'https://third-party.example/v1',
        '',
    ]) {
        await prepareMemoryContext({
            chatId: 'chat-recall-guard',
            chat: [{ name: 'You', is_user: true, is_system: false, mes: '问题', extra: {}, send_date: 1 }],
        });
        ctx.chatCompletionSettings.custom_url = customUrl;
        await mod.memoryFeature.providers.onTagDetected({
            chatId: 'chat-recall-guard',
            epoch: 1,
            text: '<!--apercus-recall-->',
            chat: ctx.chat,
        });
        const settled = await waitFor(() => (
            mod.memoryFeature.pendingSearchCount() === 0 && metadataCalls.length >= 2
        ));
        assert.equal(settled, true, `recall settled for ${JSON.stringify(customUrl)}`);
        await settle();
        assert.equal(memoryCalls.length, 0, `no /memory/count or /memory/chat for ${JSON.stringify(customUrl)}`);
        assert.equal(chatFetchCalls.length, 0, `no generate request for ${JSON.stringify(customUrl)}`);
        assert.equal(metadataCalls.length, 2, `dispatch and settlement writes for ${JSON.stringify(customUrl)}`);
        const recall = ctx.chatMetadata.apercus_memory.recall;
        assert.equal(recall.status, 'empty');
        assert.equal(recall.consumed, true);
        assert.deepEqual(recall.matches, []);
    }
});

test('memory hooks install no timeout timer: no timer is scheduled while /memory/count or /memory/chat is in flight', async () => {
    resetAll();
    const timers = [];
    const realSet = globalThis.window.setTimeout;
    const realClear = globalThis.window.clearTimeout;
    const realSetInterval = globalThis.window.setInterval;
    const realClearInterval = globalThis.window.clearInterval;
    globalThis.window.setTimeout = (handler, ms) => {
        timers.push({ kind: 'timeout', handler, ms });
        return timers.length;
    };
    globalThis.window.clearTimeout = () => {};
    globalThis.window.setInterval = (handler, ms) => {
        timers.push({ kind: 'interval', handler, ms });
        return timers.length;
    };
    globalThis.window.clearInterval = () => {};
    try {
        const cases = [
            ['/memory/count', { payload: { status: 'ok', model: 'model-a', total: 10, accuracy: 'exact', scope: 'request', countedBy: 'x', tokenizer: {} } },
                () => mod.memoryHooks.countRequestTokens({ messages: [{ role: 'user', content: '第 1 楼' }] })],
            ['/memory/chat', { payload: { text: '{}' } },
                () => mod.memoryHooks.requestAnalysis({ messages: [{ role: 'user', content: '第 1 楼' }] })],
        ];
        for (const [path, reply, invoke] of cases) {
            let release;
            queryFixtures.memoryDeferred = new Promise((resolve) => { release = resolve; });
            memoryQueue.push(reply);
            const pending = invoke();
            for (let index = 0; index < 3; index += 1) await tick();
            const last = memoryCalls[memoryCalls.length - 1];
            assert.equal(last.path, path);
            // 没有计时器、没有 signal：运行时/网络层自己的默认上限在插件之外。
            assert.equal(last.signal, undefined, path);
            assert.deepEqual(timers, [], path);
            release();
            await pending;
            assert.deepEqual(timers, [], path);
        }
    } finally {
        delete queryFixtures.memoryDeferred;
        globalThis.window.setTimeout = realSet;
        globalThis.window.clearTimeout = realClear;
        globalThis.window.setInterval = realSetInterval;
        globalThis.window.clearInterval = realClearInterval;
    }
});

test('memory: a login-invalid analysis answer clears the gateway Custom URL and refreshes status', async () => {
    resetAll();
    ctx.chatCompletionSettings.chat_completion_source = 'custom';
    ctx.chatCompletionSettings.custom_url = 'https://api.apercus.ai/v1';
    ctx.chatCompletionSettings.custom_model = 'model-a';
    await mod.refreshStatus();
    await settle();
    queryFixtures.status = {
        ...statusPayload(),
        state: 'invalid',
        reason: 'login_invalidated',
        local_cleared: false,
        custom_cleared: false,
    };
    delete queryFixtures.status.username;
    memoryQueue.push({
        fail: true,
        status: 409,
        code: 'not_connected',
        message: '登录已失效或已撤销，请重新连接 Apercus 网关。',
    });

    const analysis = await mod.memoryHooks.requestAnalysis({ messages: [{ role: 'user', content: '第 1 楼' }] });
    assert.equal(analysis.ok, false);
    await settle();

    assert.equal(mod.state.status.value.state, 'invalid');
    assert.equal(ctx.chatCompletionSettings.custom_url, '');
    assert.ok(lastToast('warning').message.includes('登录已失效'), '登录失效必须如实提示');

    // 普通失败（不是登录失效）不清用户的 Custom 设置。
    resetAll();
    ctx.chatCompletionSettings.custom_url = 'https://api.apercus.ai/v1';
    memoryQueue.push({ fail: true, status: 502, code: 'upstream_unavailable', message: '网关暂时不可用，请稍后重试。' });
    const failed = await mod.memoryHooks.requestAnalysis({ messages: [{ role: 'user', content: '第 1 楼' }] });
    assert.equal(failed.ok, false);
    await settle();
    assert.equal(ctx.chatCompletionSettings.custom_url, 'https://api.apercus.ai/v1');
});

test('memory: a login-invalid count answer clears the gateway Custom URL and refreshes status', async () => {
    resetAll();
    ctx.chatCompletionSettings.chat_completion_source = 'custom';
    ctx.chatCompletionSettings.custom_url = 'https://api.apercus.ai/v1';
    ctx.chatCompletionSettings.custom_model = 'model-a';
    await mod.refreshStatus();
    await settle();
    queryFixtures.status = {
        ...statusPayload(),
        state: 'invalid',
        reason: 'login_invalidated',
        local_cleared: false,
        custom_cleared: false,
    };
    delete queryFixtures.status.username;
    memoryQueue.push({
        fail: true,
        status: 409,
        code: 'not_connected',
        message: '登录已失效或已撤销，请重新连接 Apercus 网关。',
    });

    const count = await mod.memoryHooks.countRequestTokens(
        { messages: [{ role: 'user', content: '第 1 楼' }] },
        { source: 'gateway' },
    );
    assert.deepEqual(count, { status: 'unavailable', reason: 'not_connected' });
    await settle();

    assert.equal(mod.state.status.value.state, 'invalid');
    assert.equal(ctx.chatCompletionSettings.custom_url, '');
    assert.ok(lastToast('warning').message.includes('登录已失效'), '登录失效必须如实提示');

    // 普通失败（不是登录失效）不清用户的 Custom 设置。
    resetAll();
    ctx.chatCompletionSettings.custom_url = 'https://api.apercus.ai/v1';
    memoryQueue.push({ fail: true, status: 502, code: 'upstream_unavailable', message: '网关暂时不可用，请稍后重试。' });
    const failed = await mod.memoryHooks.countRequestTokens(
        { messages: [{ role: 'user', content: '第 1 楼' }] },
        { source: 'gateway' },
    );
    assert.deepEqual(failed, { status: 'unavailable', reason: 'upstream_unavailable' });
    await settle();
    assert.equal(ctx.chatCompletionSettings.custom_url, 'https://api.apercus.ai/v1');
});

test('memory: the analysis budget is the requestTokenBudget of the chat\'s summary config, or nothing', () => {
    resetAll();
    // 没有摘要配置：没有预算，不伪造默认值。
    assert.equal(mod.currentRequestTokenBudget(), undefined);

    const config = {
        schema: 1, rev: 1, enabled: false, prompt: '请把剧情压成事件摘要。',
        contextTokenBudget: 63000, requestTokenBudget: 70000, compressionTriggerRatio: 0.95,
        compressionTargetTokens: 40000, maxInjectMessages: 16, maxInjectTokens: 24000,
    };
    ctx.chatMetadata = { apercus_memory: { config } };
    assert.equal(mod.currentRequestTokenBudget(), 70000);

    // 配置整体坏了也算没有。
    ctx.chatMetadata = { apercus_memory: { config: { schema: 1, rev: 1, requestTokenBudget: 70000 } } };
    assert.equal(mod.currentRequestTokenBudget(), undefined);
    delete ctx.chatMetadata;
});

function findById(node, id) {
    if (!node) return null;
    if (node.id === id) return node;
    for (const child of node.children || []) {
        const found = findById(child, id);
        if (found) return found;
    }
    return null;
}

function findButton(root, text) {
    if (!root) return null;
    if (root.tagName === 'BUTTON' && root.textContent === text) return root;
    for (const child of root.children || []) {
        const found = findButton(child, text);
        if (found) return found;
    }
    return null;
}

function emit(node, type) {
    for (const handler of node.listeners[type] || []) handler({ target: node, type });
}

// 酒馆事件：像 SillyTavern 那样触发插件登记的处理函数。
async function fire(event) {
    for (const handler of ctx._listeners[event] || []) handler();
    await settle();
}

async function fireWith(event, ...args) {
    for (const handler of ctx._listeners[event] || []) await handler(...args);
    await settle();
}

function defaultMemoryMetadata() {
    return {
        apercus_memory: {
            epoch: 1,
            config: {
                schema: 1,
                rev: 1,
                enabled: true,
                prompt: '请把剧情压成事件摘要。',
                contextTokenBudget: 63000,
                requestTokenBudget: 70000,
                compressionTriggerRatio: 0.95,
                compressionTargetTokens: 40000,
                maxInjectMessages: 16,
                maxInjectTokens: 24000,
            },
        },
    };
}

async function prepareMemoryContext(options = {}) {
    resetAll();
    ctx.chatId = options.chatId || 'chat-1';
    ctx.groupId = options.groupId ?? null;
    if (Object.prototype.hasOwnProperty.call(options, 'characterId')) {
        ctx.characterId = options.characterId;
    } else {
        ctx.characterId = 0;
    }
    const avatarBase = typeof ctx.characterId === 'string' && ctx.characterId.length > 0
        ? ctx.characterId
        : 'char-a';
    ctx.characters = [{ avatar: `${avatarBase}.png`, name: avatarBase }];
    ctx.chat = Array.isArray(options.chat) ? options.chat : [];
    ctx.chatCompletionSettings.custom_model = options.model || 'gpt-4o';
    ctx.chatCompletionSettings.custom_url = 'https://api.apercus.ai/v1';
    ctx.chatCompletionSettings.chat_completion_source = 'custom';
    ctx.chatMetadata = options.chatMetadata !== undefined ? options.chatMetadata : defaultMemoryMetadata();
    mod.handleContextChatChanged();
    await mod.contextMeter.refreshLocalNow({ calibrate: false });
    await settle();
}

test('memory backfill pauseReason warns about unresolved false Entry visibility repair', async () => {
    await prepareMemoryContext();
    const original = mod.memoryFeature.runBackfill;
    mod.memoryFeature.runBackfill = async () => ({
        ok: false,
        kind: 'metadata_write_failed',
        pauseReason: 'unresolved_false_entry_visibility_repair',
        unresolvedEntries: 1,
    });
    try {
        const button = findButton(mod.els.root, '存量回填');
        assert.ok(button, 'backfill button exists');
        button.click();
        await settle();
        assert.ok(toastr.messages.some((entry) => (
            entry.kind === 'warning'
            && entry.message.includes('false Entry')
            && entry.message.includes('校验')
            && entry.message.includes('不会修复仍可见的 false 来源')
        )), 'UI surfaces the unresolved false Entry/visibility repair pause without promising scan repair for visible sources');
    } finally {
        mod.memoryFeature.runBackfill = original;
    }
});

test('memory backfill pauseReason prompts return/re-extract and distinguishes stale-marked entries', async () => {
    await prepareMemoryContext();
    const original = mod.memoryFeature.runBackfill;
    const cases = [
        {
            pauseReason: 'unresolved_false_entry_retry_hide',
            expected: ['false Entry', '重试隐藏', '不会解除已隐藏楼层', '不会自动重新调用模型'],
        },
        {
            pauseReason: 'unresolved_entries_marked_stale',
            expected: ['待重摘', '自动压缩'],
        },
        {
            pauseReason: 'unresolved_false_entry_unhide_failed',
            expected: ['false Entry', '手动取消隐藏', '可见性扫描', '不会修复仍可见的 false 来源'],
        },
        {
            pauseReason: 'unresolved_false_entry_context_changed',
            expected: ['返回原聊天', 'false Entry', '手动取消隐藏', '可见性扫描', '不会修复仍可见的 false 来源'],
        },
        {
            pauseReason: 'unresolved_false_entry_write_failed',
            expected: ['重摘', 'false Entry', '手动取消隐藏', '可见性扫描', '不会修复仍可见的 false 来源'],
        },
        {
            pauseReason: 'compression_write_context_changed',
            expected: ['返回原聊天', '手动取消隐藏', '可见性扫描', '不会修复仍可见的 false 来源'],
        },
    ];
    try {
        const button = findButton(mod.els.root, '存量回填');
        assert.ok(button, 'backfill button exists');
        for (const item of cases) {
            toastr.messages.length = 0;
            mod.memoryFeature.runBackfill = async () => ({
                ok: false,
                kind: 'metadata_write_failed',
                pauseReason: item.pauseReason,
                unresolvedEntries: 1,
            });
            button.click();
            await settle();
            assert.ok(toastr.messages.some((entry) => (
                entry.kind === 'warning'
                && item.expected.every((part) => entry.message.includes(part))
            )), `UI surfaces ${item.pauseReason}`);
        }
    } finally {
        mod.memoryFeature.runBackfill = original;
    }
});

test('memory: saving the summary settings from the panel writes the chat, and the analysis budget follows', async () => {
    resetAll();
    ctx.chatMetadata = {};
    ctx.chatId = 'chat-1';
    // A message arrives: the memory panel shows the current chat.
    await fire('message_received');

    const budgetInput = findById(mod.els.root, 'apercus_memory_requestTokenBudget');
    const promptInput = findById(mod.els.root, 'apercus_memory_prompt');
    const saveButton = findButton(mod.els.root, '保存摘要设置');
    assert.ok(budgetInput && promptInput && saveButton, '摘要设置表单没有渲染出来');
    // 没有配置时是默认值和默认提示词；此时还没有预算。
    assert.equal(budgetInput.value, '70000');
    assert.ok(promptInput.value.length > 100);
    assert.equal(mod.currentRequestTokenBudget(), undefined);

    budgetInput.value = '65000';
    emit(budgetInput, 'input');
    // 又来一条消息：没保存的修改不会被冲掉。
    await fire('message_received');
    assert.equal(budgetInput.value, '65000');
    assert.equal(mod.currentRequestTokenBudget(), undefined);

    saveButton.click();
    await settle();
    const stored = ctx.chatMetadata.apercus_memory.config;
    assert.equal(stored.schema, 1);
    assert.equal(stored.rev, 1);
    assert.equal(stored.requestTokenBudget, 65000);
    assert.equal(stored.prompt, promptInput.value);
    assert.equal(metadataCalls.length, 1);
    assert.equal(metadataCalls[0].body.patch.apercus_memory.config.requestTokenBudget, 65000);
    // 这一步才是重点：状态分析从此拿得到预算。
    assert.equal(mod.currentRequestTokenBudget(), 65000);

    // 换聊天：未保存的修改丢弃，显示新聊天的设置，预算也跟着换。
    budgetInput.value = '99000';
    emit(budgetInput, 'input');
    ctx.chatMetadata = { apercus_memory: { config: { ...stored, rev: 4, requestTokenBudget: 50000 } } };
    ctx.chatId = 'chat-2';
    await fire('chat_changed');
    assert.equal(budgetInput.value, '50000');
    assert.equal(mod.currentRequestTokenBudget(), 50000);
    // 切聊天时记忆 runtime 递增新聊天的 memory epoch 并保存；测试里多次加载
    // 模块实例会多注册几个同源监听，因此只断言至少写过一次且 epoch 前进。
    assert.ok(metadataCalls.length >= 2);
    assert.ok(ctx.chatMetadata.apercus_memory.epoch >= 1);
    delete ctx.chatMetadata;
});

test('memory: a failed state analysis stops automatic triggers until the panel button retries', async () => {
    resetAll();
    ctx.chatId = 'chat-1';
    ctx.chat = Array.from({ length: 20 }, (_, index) => ({
        mes: `第 ${index} 楼的内容`,
        is_user: index % 2 === 1,
        name: index % 2 === 1 ? '我' : '周伯',
    }));
    ctx.chatMetadata = {
        apercus_state: {
            schema: 1,
            epoch: 0,
            blocks: {},
            recentDiffs: [],
            previous: null,
            history: [],
            config: { rev: 1, enabled: true, maxCommit: 12, analysisInterval: 20 },
            progress: null,
        },
        apercus_memory: {
            config: {
                schema: 1,
                rev: 1,
                enabled: false,
                prompt: '请把剧情压成事件摘要。',
                contextTokenBudget: 63000,
                requestTokenBudget: 70000,
                compressionTriggerRatio: 0.95,
                compressionTargetTokens: 40000,
                maxInjectMessages: 16,
                maxInjectTokens: 24000,
            },
        },
    };
    // 状态面板显示当前聊天。直接驱动本模块实例的面板：前面的用例留下的模块
    // 实例也在同一个 ctx 上登记了事件监听，不能靠事件广播。
    mod.statePanel.refresh();
    const button = findButton(mod.els.root, '立即分析');
    assert.ok(button, '状态面板没有渲染「立即分析」按钮');

    // 第一窗计数成功，模型请求失败。
    const countReply = {
        payload: {
            status: 'ok',
            model: 'model-a',
            total: 10,
            accuracy: 'exact',
            scope: 'request',
            countedBy: 'official_count',
            tokenizer: {},
        },
    };
    memoryQueue.push(
        countReply,
        { fail: true, status: 502, code: 'upstream_unavailable', message: '网关暂时不可用，请稍后重试。' },
    );
    await mod.statePanel.afterGeneration();
    assert.ok(
        await waitFor(() => textOf(mod.els.root).includes('状态分析请求没成功')),
        '失败原因要立即显示在面板',
    );
    assert.ok(textOf(mod.els.root).includes('点「立即分析」重试。'));
    // 一窗一次请求：失败的请求不自动重发，进度不推进，不写回。
    assert.deepEqual(memoryCalls.map((call) => call.path), ['/memory/count', '/memory/chat']);
    assert.equal(ctx.chatMetadata.apercus_state.progress, null);
    assert.equal(metadataCalls.length, 0);

    // 下一次生成结束不再发请求：自动触发已暂停。
    await mod.statePanel.afterGeneration();
    await settle();
    assert.equal(memoryCalls.length, 2);
    assert.ok(textOf(mod.els.root).includes('状态分析请求没成功'));

    // 点「立即分析」从同一位置重试并成功。
    memoryQueue.push(
        { ...countReply },
        { payload: { text: '{"roster":[],"characters":[]}' } },
    );
    button.click();
    assert.ok(
        await waitFor(() => textOf(mod.els.root).includes('已分析到第 19 楼。')),
        '手动重试成功后显示已分析到的楼层',
    );
    assert.deepEqual(memoryCalls.map((call) => call.path), [
        '/memory/count', '/memory/chat', '/memory/count', '/memory/chat',
    ]);
    assert.equal(ctx.chatMetadata.apercus_state.progress.messageid, 19);
    assert.equal(metadataCalls.length, 1);
    assert.equal(button.disabled, false);

    delete ctx.chatMetadata;
});

test('state analysis ignores an invalid stored analysis profile', async () => {
    resetAll();
    ctx.chatId = 'chat-analysis-profile';
    ctx.chat = Array.from({ length: 20 }, (_, index) => ({
        mes: `第 ${index} 楼的内容`,
        is_user: index % 2 === 1,
        name: index % 2 === 1 ? '我' : '周伯',
    }));
    ctx.chatMetadata = {
        apercus_state: {
            schema: 1,
            epoch: 0,
            blocks: {},
            recentDiffs: [],
            previous: null,
            history: [],
            config: { rev: 1, enabled: true, maxCommit: 12, analysisInterval: 20 },
            progress: null,
        },
        apercus_memory: {
            config: {
                schema: 1,
                rev: 1,
                enabled: false,
                prompt: '请把剧情压成事件摘要。',
                contextTokenBudget: 63000,
                requestTokenBudget: 70000,
                compressionTriggerRatio: 0.95,
                compressionTargetTokens: 40000,
                maxInjectMessages: 16,
                maxInjectTokens: 24000,
            },
        },
    };
    const invalidProfile = '不应进入状态分析请求的画像';
    ctx.extensionSettings = {
        apercus_state_profile: {
            schema: 1,
            summaryProfile: { text: '', locked: false, updatedAt: 0 },
            analysisProfile: { text: invalidProfile, locked: false, updatedAt: 0 },
            unexpected: true,
        },
    };
    mod.statePanel.refresh();
    const button = findButton(mod.els.root, '立即分析');
    assert.ok(button, '状态面板没有渲染「立即分析」按钮');
    memoryQueue.push(
        {
            payload: {
                status: 'ok',
                model: 'model-a',
                total: 10,
                accuracy: 'exact',
                scope: 'request',
                countedBy: 'official_count',
                tokenizer: {},
            },
        },
        { payload: { text: '{"roster":[],"characters":[]}' } },
    );
    button.click();
    assert.ok(
        await waitFor(() => textOf(mod.els.root).includes('已分析到第 19 楼。')),
        '合法请求仍可完成分析',
    );
    assert.deepEqual(memoryCalls.map((call) => call.path), ['/memory/count', '/memory/chat']);
    const sent = JSON.stringify(memoryCalls[0].body.messages);
    assert.equal(sent.includes(invalidProfile), false, 'invalid profile must not reach analysis');
    assert.equal(sent.includes('## 分析画像'), false, 'invalid profile is omitted, not passed empty');
    delete ctx.chatMetadata;
});

function uiMemoryConfig() {
    return {
        schema: 1,
        rev: 1,
        enabled: false,
        prompt: '请把剧情压成事件摘要。',
        contextTokenBudget: 63000,
        requestTokenBudget: 70000,
        compressionTriggerRatio: 0.95,
        compressionTargetTokens: 40000,
        maxInjectMessages: 16,
        maxInjectTokens: 24000,
    };
}

function uiEntry(id, batchId, messageid, hiddenByMemory = true, overrides = {}) {
    return {
        id,
        batchId,
        sources: [{
            messageid,
            hash: '0123456789abcdef',
            role: 'assistant',
            hiddenByMemory,
        }],
        rev: 1,
        s: `摘要 ${id}`,
        entities: [],
        status: 'ok',
        ...overrides,
    };
}

test('memory panel paginates entries, shows failures, and opens read-only source text', async () => {
    const entries = Array.from({ length: 12 }, (_, index) => (
        uiEntry(`${index + 1}-1`, index + 1, index, true)
    ));
    const metadata = {
        apercus_memory: {
            schema: 1,
            epoch: 1,
            entries,
            failures: [{
                id: 'auto-1-9',
                kind: 'request_failed',
                messageids: [0],
                hashes: ['0123456789abcdef'],
                at: 9,
            }],
            config: uiMemoryConfig(),
        },
    };
    await prepareMemoryContext({ chatMetadata: metadata });
    mod.refreshMemory();
    assert.equal(textOf(mod.els.root).includes('共 12 条'), true);
    assert.equal(textOf(mod.els.root).includes('第 1 / 2 页'), true);
    const next = findById(mod.els.root, 'apercus_memory_entries_next');
    assert.ok(next, 'next page button exists');
    const firstPageText = textOf(mod.els.root);
    assert.equal(firstPageText.includes('摘要 11-1'), false, 'page one stops at 10 rows');
    next.click();
    assert.equal(textOf(mod.els.root).includes('第 2 / 2 页'), true);
    assert.equal(textOf(mod.els.root).includes('摘要 11-1'), true);
    assert.equal(textOf(mod.els.root).includes('摘要 1-1'), false);
    const prev = findById(mod.els.root, 'apercus_memory_entries_prev');
    prev.click();
    assert.equal(textOf(mod.els.root).includes('第 1 / 2 页'), true);

    assert.equal(textOf(mod.els.root).includes('摘要失败'), true);
    assert.equal(textOf(mod.els.root).includes('请求失败 · 0'), true);
    const originalFailures = mod.memoryFeature.retryFailure;
    mod.memoryFeature.retryFailure = async () => ({
        ok: false,
        kind: 'request_failed',
        recorded: true,
        autoResend: false,
    });
    try {
        const retry = findById(mod.els.root, 'apercus_memory_failure_retry_auto-1-9');
        assert.ok(retry, 'failure retry button exists');
        retry.click();
        await settle();
        assert.ok(toastr.messages.some((message) => (
            message.kind === 'warning' && message.message.includes('未自动重新发送')
        )));
    } finally {
        mod.memoryFeature.retryFailure = originalFailures;
    }

    const originalSources = mod.memoryFeature.getEntrySources;
    const received = [];
    mod.memoryFeature.getEntrySources = async (entryId) => {
        received.push(entryId);
        return {
            ok: true,
            sources: [{
                messageid: 0,
                role: 'assistant',
                exists: true,
                hiddenByMemory: false,
                isSystem: true,
                manuallyHidden: true,
                visible: false,
                text: '用户手动隐藏的来源原文',
            }],
        };
    };
    try {
        const viewButton = findById(mod.els.root, 'apercus_memory_entry_view_1-1');
        assert.ok(viewButton, 'view source button exists');
        viewButton.click();
        await settle();
        assert.deepEqual(received, ['1-1']);
        assert.equal(textOf(mod.els.root).includes('用户手动隐藏的来源原文'), true);
        assert.equal(textOf(mod.els.root).includes('手动隐藏'), true);
        assert.equal(metadataCalls.length, 0, 'viewing source text writes nothing');
    } finally {
        mod.memoryFeature.getEntrySources = originalSources;
    }
    delete ctx.chatMetadata;
});

test('memory panel edit validates s/entities before calling patchEntry and keeps the draft on error', async () => {
    const metadata = {
        apercus_memory: {
            schema: 1,
            epoch: 1,
            entries: [uiEntry('1-1', 1, 0, true, {
                entities: [{ name: 'Alice', type: 'character' }],
            })],
            config: uiMemoryConfig(),
        },
    };
    await prepareMemoryContext({ chatMetadata: metadata });
    mod.refreshMemory();
    const originalPatch = mod.memoryFeature.patchEntry;
    const patches = [];
    mod.memoryFeature.patchEntry = async (input) => {
        patches.push(input);
        return { ok: true, applied: true };
    };
    try {
        const editButton = findById(mod.els.root, 'apercus_memory_entry_edit_1-1');
        assert.ok(editButton, 'edit button exists');
        editButton.click();
        const sInput = findById(mod.els.root, 'apercus_memory_entry_s_1-1');
        const entitiesInput = findById(mod.els.root, 'apercus_memory_entry_entities_1-1');
        assert.ok(sInput && entitiesInput, 'edit form rendered');
        assert.equal(sInput.value, '摘要 1-1');
        assert.equal(JSON.parse(entitiesInput.value)[0].name, 'Alice');

        entitiesInput.value = '[{bad';
        emit(entitiesInput, 'input');
        const saveButton = findById(mod.els.root, 'apercus_memory_entry_save_1-1');
        saveButton.click();
        await settle();
        assert.equal(patches.length, 0, 'invalid JSON must not call the writer');
        assert.equal(textOf(mod.els.root).includes('实体不是有效的 JSON 数组'), true);

        const sInputAgain = findById(mod.els.root, 'apercus_memory_entry_s_1-1');
        const entitiesAgain = findById(mod.els.root, 'apercus_memory_entry_entities_1-1');
        assert.ok(sInputAgain && entitiesAgain, 'draft stays open after validation failure');
        assert.equal(sInputAgain.value, '摘要 1-1');
        assert.equal(entitiesAgain.value, '[{bad');
        sInputAgain.value = '编辑后的摘要';
        emit(sInputAgain, 'input');
        entitiesAgain.value = '[{"name":"Bob","type":"character"}]';
        emit(entitiesAgain, 'input');
        findById(mod.els.root, 'apercus_memory_entry_save_1-1').click();
        await settle();
        assert.equal(patches.length, 1);
        assert.equal(patches[0].id, '1-1');
        assert.equal(patches[0].expectedRev, 1);
        assert.equal(patches[0].s, '编辑后的摘要');
        assert.equal(patches[0].entitiesText, '[{"name":"Bob","type":"character"}]');
        assert.ok(toastr.messages.some((message) => (
            message.kind === 'success' && message.message.includes('摘要已保存')
        )));
        assert.equal(findById(mod.els.root, 'apercus_memory_entry_save_1-1'), null);
    } finally {
        mod.memoryFeature.patchEntry = originalPatch;
    }
    delete ctx.chatMetadata;
});

test('memory panel requires unhide confirmation, offers retry hide only for eligible false entries, and wires resummarize', async () => {
    const metadata = {
        apercus_memory: {
            schema: 1,
            epoch: 1,
            entries: [
                uiEntry('1-1', 1, 0, true),
                uiEntry('2-1', 2, 1, false),
                uiEntry('3-1', 3, 1, false, {
                    sources: [
                        { messageid: 0, hash: 'aaaaaaaaaaaaaaaa', role: 'assistant', hiddenByMemory: true },
                        { messageid: 1, hash: 'bbbbbbbbbbbbbbbb', role: 'assistant', hiddenByMemory: false },
                    ],
                }),
                uiEntry('4-1', 4, 2, false, {
                    sources: [
                        { messageid: 0, hash: 'cccccccccccccccc', role: 'assistant', hiddenByMemory: true },
                        { messageid: 2, hash: 'dddddddddddddddd', role: 'assistant', hiddenByMemory: false },
                    ],
                }),
                uiEntry('5-1', 5, 3, false, {
                    sources: [
                        { messageid: 1, hash: 'eeeeeeeeeeeeeeee', role: 'assistant', hiddenByMemory: true },
                        { messageid: 3, hash: 'ffffffffffffffff', role: 'assistant', hiddenByMemory: false },
                    ],
                }),
            ],
            config: uiMemoryConfig(),
        },
    };
    await prepareMemoryContext({
        chatMetadata: metadata,
        chat: [
            { name: 'Assistant', is_user: false, is_system: true, mes: '已隐藏楼层', extra: {} },
            { name: 'Assistant', is_user: false, is_system: false, mes: '仍可见楼层', extra: {} },
            { name: 'Assistant', is_user: false, is_system: true, mes: '手动隐藏楼层', extra: {} },
            { name: 'Assistant', is_user: false, is_system: false, mes: '另一个可见楼层', extra: {} },
        ],
    });
    mod.refreshMemory();
    assert.equal(findById(mod.els.root, 'apercus_memory_entry_retry_hide_1-1'), null);
    assert.ok(findById(mod.els.root, 'apercus_memory_entry_retry_hide_2-1'));
    assert.ok(
        findById(mod.els.root, 'apercus_memory_entry_retry_hide_3-1'),
        'mixed true/false entry with a false visible source offers retry hide',
    );
    assert.equal(
        findById(mod.els.root, 'apercus_memory_entry_retry_hide_4-1'),
        null,
        'mixed entry without a false visible source does not offer retry hide',
    );
    assert.equal(
        findById(mod.els.root, 'apercus_memory_entry_retry_hide_5-1'),
        null,
        'mixed entry with a visible hiddenByMemory:true source does not offer retry hide',
    );
    assert.equal(findById(mod.els.root, 'apercus_memory_entry_unhide_2-1'), null);
    const originalUnhide = mod.memoryFeature.unhideEntry;
    const originalRetryHide = mod.memoryFeature.retryHideEntry;
    const originalResummarize = mod.memoryFeature.resummarizeBatch;
    const unhideCalls = [];
    const retryHideCalls = [];
    const resummarizeCalls = [];
    mod.memoryFeature.unhideEntry = async (entryId) => {
        unhideCalls.push(entryId);
        return { ok: true, entryId, excludedAdded: 1, unhiddenIds: [0] };
    };
    mod.memoryFeature.retryHideEntry = async (entryId) => {
        retryHideCalls.push(entryId);
        return {
            ok: false,
            kind: 'hide_failed',
            entryId,
            persisted: true,
            unresolvedSources: [1],
        };
    };
    mod.memoryFeature.resummarizeBatch = async (batchId) => {
        resummarizeCalls.push(batchId);
        return { ok: true, batchId: batchId + 1, floors: 2, entryIds: ['3-1'] };
    };
    try {
        const unhideButton = findById(mod.els.root, 'apercus_memory_entry_unhide_1-1');
        assert.ok(unhideButton, 'unhide button exists');
        unhideButton.click();
        assert.equal(unhideCalls.length, 0, 'first click only opens the confirm dialog');
        const confirm = findButton(globalThis.document.body, '确认取消隐藏');
        assert.ok(confirm, 'confirm dialog appended to body');
        confirm.click();
        await settle();
        assert.deepEqual(unhideCalls, ['1-1']);
        assert.ok(toastr.messages.some((message) => (
            message.kind === 'success' && message.message.includes('excluded')
        )));
        assert.equal(findButton(globalThis.document.body, '确认取消隐藏'), null);

        findById(mod.els.root, 'apercus_memory_entry_retry_hide_2-1').click();
        await settle();
        assert.deepEqual(retryHideCalls, ['2-1']);
        assert.ok(toastr.messages.some((message) => (
            message.kind === 'warning'
            && message.message.includes('false Entry')
            && message.message.includes('未调用摘要模型')
        )));

        findById(mod.els.root, 'apercus_memory_entry_resummarize_1-1').click();
        await settle();
        assert.deepEqual(resummarizeCalls, [1]);
        assert.ok(toastr.messages.some((message) => (
            message.kind === 'success' && message.message.includes('已按批次重摘')
        )));
    } finally {
        mod.memoryFeature.unhideEntry = originalUnhide;
        mod.memoryFeature.retryHideEntry = originalRetryHide;
        mod.memoryFeature.resummarizeBatch = originalResummarize;
    }
    delete ctx.chatMetadata;
});

test('memory panel unhide failure toasts cover rollback, flag reset, and committed context change', async () => {
    const metadata = {
        apercus_memory: {
            schema: 1,
            epoch: 1,
            entries: [uiEntry('1-1', 1, 0, true)],
            config: uiMemoryConfig(),
        },
    };
    await prepareMemoryContext({
        chatMetadata: metadata,
        chat: [{ name: 'Assistant', is_user: false, is_system: true, mes: '已隐藏楼层', extra: {} }],
    });
    mod.refreshMemory();
    const originalUnhide = mod.memoryFeature.unhideEntry;
    const cases = [
        {
            result: { ok: false, kind: 'unhide_failed', restored: true, entryId: '1-1' },
            expected: ['取消隐藏失败', '摘要保持原状'],
        },
        {
            result: { ok: false, kind: 'unhide_failed', unresolved: true, committed: true, entryId: '1-1' },
            expected: ['取消隐藏失败', '部分楼层回滚未确认', 'excluded'],
        },
        {
            result: {
                ok: false,
                kind: 'unhide_failed',
                unresolved: true,
                restoreFailed: true,
                committed: true,
                entryId: '1-1',
            },
            expected: ['楼层已回滚', '摘要恢复失败', '校验'],
        },
        {
            result: {
                ok: false,
                kind: 'metadata_write_failed',
                committed: true,
                flagResetFailed: true,
                unresolved: true,
                entryId: '1-1',
            },
            expected: ['未清理', '隐藏标记', '校验'],
        },
        {
            result: {
                ok: false,
                kind: 'context_changed',
                committed: true,
                unresolved: true,
                entryId: '1-1',
            },
            expected: ['聊天已切换', 'excluded', '校验'],
        },
    ];
    try {
        for (const item of cases) {
            toastr.messages.length = 0;
            mod.memoryFeature.unhideEntry = async () => item.result;
            const unhideButton = findById(mod.els.root, 'apercus_memory_entry_unhide_1-1');
            assert.ok(unhideButton, 'unhide button exists');
            unhideButton.click();
            const confirm = findButton(globalThis.document.body, '确认取消隐藏');
            assert.ok(confirm, 'confirm dialog appended to body');
            confirm.click();
            await settle();
            assert.ok(toastr.messages.some((message) => (
                message.kind === 'warning'
                && item.expected.every((text) => message.message.includes(text))
            )), `expected toast for ${item.result.kind}: ${JSON.stringify(toastr.messages)}`);
        }
    } finally {
        mod.memoryFeature.unhideEntry = originalUnhide;
    }
    delete ctx.chatMetadata;
});

test('memory panel open and CHAT_LOADED call reconcileReload for the ±5 rebind pass', async () => {
    const { buildSourceIdentity } = await import(
        pathToFileURL(path.join(__dirname, '..', 'ui', 'memory', 'source-identity.mjs')).href
    );
    const identity = await buildSourceIdentity({
        messageid: 0,
        text: '位移后的摘要来源',
        isUser: false,
    });
    const metadata = {
        apercus_memory: {
            schema: 1,
            epoch: 1,
            entries: [uiEntry('1-1', 1, 0, true, {
                sources: [{
                    messageid: 0,
                    hash: identity.source.hash,
                    role: 'assistant',
                    hiddenByMemory: true,
                }],
            })],
            config: uiMemoryConfig(),
        },
    };
    await prepareMemoryContext({
        chatMetadata: metadata,
        chat: [
            { name: 'Assistant', is_user: false, is_system: false, mes: '别的楼层一', extra: {} },
            { name: 'Assistant', is_user: false, is_system: false, mes: '别的楼层二', extra: {} },
            { name: 'Assistant', is_user: false, is_system: true, mes: '位移后的摘要来源', extra: {} },
        ],
    });
    const originalReload = mod.memoryFeature.reconcileReload;
    let calls = 0;
    mod.memoryFeature.reconcileReload = async () => {
        calls += 1;
        return { ok: true, changed: false, staleEntryIds: [], orphanEntryIds: [] };
    };
    try {
        mod.openPanel();
        await settle();
        assert.ok(calls >= 1, 'opening the panel triggers the reload pass');
    } finally {
        mod.memoryFeature.reconcileReload = originalReload;
    }
    await fire('chat_loaded');
    assert.ok(
        await waitFor(() => metadata.apercus_memory.entries[0].status === 'stale'),
        'CHAT_LOADED triggers the ±5 reload pass',
    );
    assert.equal(metadata.apercus_memory.entries[0].rev, 2);
    assert.equal(
        metadata.apercus_memory.entries[0].sources[0].messageid,
        0,
        'reload pass does not auto-rewrite proposed coordinates',
    );
    delete ctx.chatMetadata;
});

test('normal summary drawer expansion calls reconcileReload for the ±5 rebind pass', async () => {
    await prepareMemoryContext();
    const originalReload = mod.memoryFeature.reconcileReload;
    let calls = 0;
    mod.memoryFeature.reconcileReload = async () => {
        calls += 1;
        return { ok: true, changed: false, staleEntryIds: [], orphanEntryIds: [] };
    };
    try {
        mod.els.drawerIcon.classList.remove('up');
        emit(mod.els.drawer, 'inline-drawer-toggle');
        await new Promise((resolve) => setTimeout(resolve, 10));
        await settle();
        mod.els.drawerIcon.classList.add('up');
        emit(mod.els.drawer, 'inline-drawer-toggle');
        await new Promise((resolve) => setTimeout(resolve, 10));
        await settle();
        assert.equal(calls, 1, 'normal drawer expansion triggers the reload pass without openPanel');
    } finally {
        mod.memoryFeature.reconcileReload = originalReload;
        mod.els.drawerIcon.classList.remove('up');
        mod.stopStatusRefresh();
    }
    delete ctx.chatMetadata;
});

test('reopening the outer extensions drawer runs reconcileReload again', async () => {
    await prepareMemoryContext();
    const outer = globalThis.document.getElementById('rm_extensions_block');
    assert.ok(outer);
    const observer = globalThis.document.mutationObservers.find((item) => item.target === outer);
    assert.ok(observer, 'outer drawer class observer is installed');
    const originalReload = mod.memoryFeature.reconcileReload;
    let calls = 0;
    mod.memoryFeature.reconcileReload = async () => {
        calls += 1;
        return { ok: true, changed: false, staleEntryIds: [], orphanEntryIds: [] };
    };
    mod.els.drawerIcon.classList.add('up');
    try {
        outer.classList.add('closedDrawer');
        observer.callback();
        await settle();
        assert.equal(calls, 0, 'a hidden outer drawer does not run the reload pass');
        outer.classList.remove('closedDrawer');
        observer.callback();
        await settle();
        assert.equal(calls, 1, 'reopening the outer drawer triggers the reload pass');
        observer.callback();
        await settle();
        assert.equal(calls, 1, 'visible-only class mutations do not repeat the reload pass');
    } finally {
        mod.memoryFeature.reconcileReload = originalReload;
        outer.classList.remove('closedDrawer');
        mod.els.drawerIcon.classList.remove('up');
        mod.stopStatusRefresh();
    }
    delete ctx.chatMetadata;
});

test('plugin initialization runs a single idempotent reconcileReload when the current chat is already loaded', async () => {
    const { buildSourceIdentity } = await import(
        pathToFileURL(path.join(__dirname, '..', 'ui', 'memory', 'source-identity.mjs')).href
    );
    const identity = await buildSourceIdentity({
        messageid: 0,
        text: '位移后的摘要来源',
        isUser: false,
    });
    const metadata = {
        apercus_memory: {
            schema: 1,
            epoch: 1,
            entries: [uiEntry('1-1', 1, 0, true, {
                sources: [{
                    messageid: 0,
                    hash: identity.source.hash,
                    role: 'assistant',
                    hiddenByMemory: true,
                }],
            })],
            config: uiMemoryConfig(),
        },
    };
    const chat = [
        { name: 'Assistant', is_user: false, is_system: false, mes: '别的楼层一', extra: {} },
        { name: 'Assistant', is_user: false, is_system: false, mes: '别的楼层二', extra: {} },
        { name: 'Assistant', is_user: false, is_system: true, mes: '位移后的摘要来源', extra: {} },
    ];
    const previousCtx = ctx;
    const freshCtx = makeCtx();
    freshCtx.chatId = 'chat-init-loaded';
    freshCtx.chat = chat;
    freshCtx.chatMetadata = metadata;
    freshCtx.characterId = 0;
    freshCtx.characters = [{ avatar: 'char-a.png', name: 'char-a' }];
    ctx = freshCtx;
    const beforeCalls = metadataCalls.length;
    const fresh = await loadUiModule();
    try {
        fresh.init();
        assert.ok(
            await waitFor(() => metadata.apercus_memory.entries[0].status === 'stale', 300),
            'loaded chat initialization runs reconcileReload without CHAT_LOADED',
        );
        assert.equal(metadata.apercus_memory.entries[0].rev, 2);
        assert.equal(metadataCalls.length, beforeCalls + 1);
        const second = await fresh.memoryFeature.reconcileReload();
        assert.equal(second.ok, true);
        assert.equal(second.changed, false, 'initialization reconcile is idempotent');
        assert.equal(metadata.apercus_memory.entries[0].rev, 2);
        assert.equal(metadataCalls.length, beforeCalls + 1);
    } finally {
        fresh.cleanupTimers();
        ctx = previousCtx;
    }
});

test('plugin initialization waits for CHAT_LOADED when no chat is loaded yet', async () => {
    const { buildSourceIdentity } = await import(
        pathToFileURL(path.join(__dirname, '..', 'ui', 'memory', 'source-identity.mjs')).href
    );
    const identity = await buildSourceIdentity({
        messageid: 0,
        text: '位移后的摘要来源',
        isUser: false,
    });
    const metadata = {
        apercus_memory: {
            schema: 1,
            epoch: 1,
            entries: [uiEntry('1-1', 1, 0, true, {
                sources: [{
                    messageid: 0,
                    hash: identity.source.hash,
                    role: 'assistant',
                    hiddenByMemory: true,
                }],
            })],
            config: uiMemoryConfig(),
        },
    };
    const chat = [
        { name: 'Assistant', is_user: false, is_system: false, mes: '别的楼层一', extra: {} },
        { name: 'Assistant', is_user: false, is_system: false, mes: '别的楼层二', extra: {} },
        { name: 'Assistant', is_user: false, is_system: true, mes: '位移后的摘要来源', extra: {} },
    ];
    const previousCtx = ctx;
    const freshCtx = makeCtx();
    freshCtx.chatId = '';
    freshCtx.chat = [];
    freshCtx.chatMetadata = metadata;
    freshCtx.characterId = 0;
    freshCtx.characters = [{ avatar: 'char-a.png', name: 'char-a' }];
    ctx = freshCtx;
    const beforeCalls = metadataCalls.length;
    const fresh = await loadUiModule();
    try {
        fresh.init();
        await settle();
        await new Promise((resolve) => setTimeout(resolve, 10));
        await settle();
        assert.equal(metadata.apercus_memory.entries[0].status, 'ok');
        assert.equal(metadata.apercus_memory.entries[0].rev, 1);
        assert.equal(metadataCalls.length, beforeCalls, 'unloaded initialization does not reconcile');
        freshCtx.chatId = 'chat-init-unloaded';
        freshCtx.chat = chat;
        await fire('chat_loaded');
        assert.ok(
            await waitFor(() => metadata.apercus_memory.entries[0].status === 'stale', 300),
            'CHAT_LOADED performs the initial reconcile after a later load',
        );
        assert.equal(metadata.apercus_memory.entries[0].rev, 2);
    } finally {
        fresh.cleanupTimers();
        ctx = previousCtx;
    }
});

test('plugin initialization after refresh clears a persisted searching recall via the metadata writer', async () => {
    const metadata = {
        apercus_memory: {
            schema: 1,
            epoch: 2,
            entries: [],
            recall: {
                status: 'searching',
                requestId: 'r-refresh',
                epoch: 2,
                matches: [],
                consumed: false,
            },
            config: uiMemoryConfig(),
        },
    };
    const previousCtx = ctx;
    const freshCtx = makeCtx();
    freshCtx.chatId = 'chat-init-recall';
    freshCtx.chat = [{ name: 'Assistant', is_user: false, is_system: false, mes: '已加载楼层', extra: {} }];
    freshCtx.chatMetadata = metadata;
    freshCtx.characterId = 0;
    freshCtx.characters = [{ avatar: 'char-a.png', name: 'char-a' }];
    ctx = freshCtx;
    const beforeCalls = metadataCalls.length;
    const fresh = await loadUiModule();
    try {
        fresh.init();
        assert.ok(
            await waitFor(() => metadata.apercus_memory.recall
                && metadata.apercus_memory.recall.status === 'empty', 300),
            'loaded initialization invalidates a persisted searching recall',
        );
        assert.equal(metadata.apercus_memory.recall.consumed, true);
        assert.deepEqual(metadata.apercus_memory.recall.matches, []);
        assert.equal(metadata.apercus_memory.epoch, 2, 'refresh recovery keeps the stored epoch');
        assert.equal(metadataCalls.length, beforeCalls + 1, 'recall invalidation is persisted through the writer');
    } finally {
        fresh.cleanupTimers();
        ctx = previousCtx;
    }
});

test('cancelled non-chat prepare restores chat key when release reports unchanged gateway snapshot', async () => {
    resetAll();
    queryFixtures.status = relayStatus(['responses']);
    queryFixtures.apply = {
        status: 'prepared',
        model: 'model-b',
        face: 'responses',
        base_url: RESPONSES_RELAY_BASE,
    };
    queryFixtures.applyHandler = (requested) => (requested.model === 'model-a'
        ? { body: { status: 'applied', model: 'model-a' } }
        : null);
    queryFixtures.release = {
        cleared: true,
        url_cleared: false,
        current_custom_url: 'https://api.apercus.ai/v1',
        current_custom_model: 'model-a',
    };
    const gate = {};
    gate.promise = new Promise((resolve) => { gate.resolve = resolve; });
    queryFixtures.applyDeferred = gate.promise;
    ctx.chatCompletionSettings.chat_completion_source = 'custom';
    ctx.chatCompletionSettings.custom_url = 'https://api.apercus.ai/v1';
    ctx.chatCompletionSettings.custom_model = 'model-a';
    await mod.refreshStatus();
    await mod.refreshModels();
    await settle();
    chooseModel('model-b');
    mod.modelDialogConfirm.click();
    await settle();
    mod.modelDialogCancel.click();
    gate.resolve();
    await settle();
    await settle();

    assert.equal(releaseCalls.length, 1);
    assert.equal(applyCalls.length, 2, 'chat gateway key must be restored when disk still matches snapshot');
    assertApplyCall(applyCalls[1], 'model-a', false);
    assert.equal(ctx.chatCompletionSettings.custom_url, 'https://api.apercus.ai/v1');
    assert.equal(ctx.chatCompletionSettings.custom_model, 'model-a');
    assert.ok(lastToast('warning').message.includes('已清理本次 pending 并恢复原 Custom 设置'));
});

test('restore chat key releases the new attempt when another tab changes custom_url to third-party', async () => {
    resetAll();
    queryFixtures.status = relayStatus(['responses']);
    queryFixtures.apply = {
        status: 'prepared',
        model: 'model-b',
        face: 'responses',
        base_url: RESPONSES_RELAY_BASE,
    };
    queryFixtures.applyHandler = (requested) => {
        if (requested.model === 'model-a') {
            ctx.chatCompletionSettings.custom_url = 'https://third-party.example/v1';
            return { body: { status: 'applied', model: 'model-a' } };
        }
        return null;
    };
    const gate = {};
    gate.promise = new Promise((resolve) => { gate.resolve = resolve; });
    queryFixtures.applyDeferred = gate.promise;
    ctx.chatCompletionSettings.chat_completion_source = 'custom';
    ctx.chatCompletionSettings.custom_url = 'https://api.apercus.ai/v1';
    ctx.chatCompletionSettings.custom_model = 'model-a';
    await mod.refreshStatus();
    await mod.refreshModels();
    await settle();
    chooseModel('model-b');
    mod.modelDialogConfirm.click();
    await settle();
    mod.modelDialogCancel.click();
    gate.resolve();
    await settle();
    await settle();
    await settle();

    assert.equal(applyCalls.length, 2);
    assert.equal(releaseCalls.length, 2, 'drifted URL must release the newly written chat key attempt');
    assert.equal(releaseCalls[1].attempt_id, applyCalls[1].attempt_id);
    assert.equal(ctx.chatCompletionSettings.custom_url, 'https://third-party.example/v1');
});

test('relay prepare login-invalid honors release snapshot instead of overwriting third-party settings', async () => {
    resetAll();
    queryFixtures.status = relayStatus(['responses']);
    queryFixtures.applyStatus = 409;
    queryFixtures.apply = {
        error: { code: 'not_connected', message: '登录已失效，请重新连接。' },
    };
    queryFixtures.release = {
        cleared: true,
        url_cleared: false,
        current_custom_url: 'https://third-party.example/v1',
        current_custom_model: 'model-other',
    };
    ctx.chatCompletionSettings.chat_completion_source = 'custom';
    ctx.chatCompletionSettings.custom_url = 'https://api.apercus.ai/v1';
    ctx.chatCompletionSettings.custom_model = 'model-a';
    await mod.refreshStatus();
    await mod.refreshModels();
    await settle();
    chooseModel('model-b');
    mod.modelDialogConfirm.click();
    await settle();
    await settle();

    assert.equal(applyCalls.length, 1);
    assert.equal(releaseCalls.length, 1);
    assert.equal(ctx.chatCompletionSettings.custom_url, 'https://third-party.example/v1');
    assert.equal(ctx.chatCompletionSettings.custom_model, 'model-other');
    assert.equal(globalThis.document.nativeInputs.custom_api_url_text.value, 'https://third-party.example/v1');
    assert.equal(globalThis.document.nativeInputs.custom_model_id.value, 'model-other');
    assert.ok(lastToast('error').message.includes('已保留当前 Custom 设置'));
});

test('relay-sync login-invalid honors release snapshot instead of overwriting third-party settings', async () => {
    resetAll();
    queryFixtures.status = relayStatus(['responses']);
    queryFixtures.apply = {
        status: 'prepared',
        model: 'model-b',
        face: 'responses',
        base_url: RESPONSES_RELAY_BASE,
    };
    queryFixtures.relaySyncStatus = 409;
    queryFixtures.relaySync = {
        error: {
            code: 'not_connected',
            message: '登录已失效，请重新连接。',
            binding_changed: true,
        },
    };
    queryFixtures.release = {
        cleared: true,
        url_cleared: false,
        current_custom_url: 'https://third-party.example/v1',
        current_custom_model: 'model-other',
    };
    ctx.chatCompletionSettings.chat_completion_source = 'custom';
    ctx.chatCompletionSettings.custom_url = 'https://api.apercus.ai/v1';
    ctx.chatCompletionSettings.custom_model = 'model-a';
    await mod.refreshStatus();
    await mod.refreshModels();
    await settle();
    chooseModel('model-b');
    mod.modelDialogConfirm.click();
    await settle();
    await settle();

    assert.equal(applyCalls.length, 1);
    assert.equal(relaySyncCalls.length, 1);
    assert.equal(releaseCalls.length, 1);
    assert.equal(ctx.chatCompletionSettings.custom_url, 'https://third-party.example/v1');
    assert.equal(ctx.chatCompletionSettings.custom_model, 'model-other');
    assert.equal(globalThis.document.nativeInputs.custom_api_url_text.value, 'https://third-party.example/v1');
    assert.equal(globalThis.document.nativeInputs.custom_model_id.value, 'model-other');
    assert.ok(lastToast('error').message.includes('已保留当前 Custom 设置'));
});

test('status-triggered relay-sync conflict aligns memory to server snapshot', async () => {
    resetAll();
    if (mod.modelDialog.open) mod.modelDialog.close();
    queryFixtures.status = relayStatus(['responses']);
    queryFixtures.relaySyncStatus = 422;
    queryFixtures.relaySync = {
        error: {
            code: 'invalid_request',
            message: 'settings changed',
            settings_changed: true,
            current_custom_url: 'https://third-party.example/v1',
            current_custom_model: 'model-other',
        },
    };
    ctx.chatCompletionSettings.custom_url = RESPONSES_RELAY_BASE;
    ctx.chatCompletionSettings.custom_model = 'model-b';
    await mod.refreshStatus();
    await settle();
    await settle();

    assert.equal(relaySyncCalls.length, 1);
    assert.equal(ctx.chatCompletionSettings.custom_url, 'https://third-party.example/v1');
    assert.equal(ctx.chatCompletionSettings.custom_model, 'model-other');
    assert.equal(globalThis.document.nativeInputs.custom_api_url_text.value, 'https://third-party.example/v1');
    assert.equal(globalThis.document.nativeInputs.custom_model_id.value, 'model-other');
});

test('status-triggered relay-sync drops a stale settings snapshot when the user changed settings in flight', async () => {
    resetAll();
    if (mod.modelDialog.open) mod.modelDialog.close();
    const syncGate = makeDeferred();
    queryFixtures.status = relayStatus(['responses']);
    queryFixtures.relaySyncStatus = 422;
    queryFixtures.relaySyncDeferred = syncGate.promise;
    queryFixtures.relaySync = {
        error: {
            code: 'invalid_request',
            message: 'settings changed',
            settings_changed: true,
            current_custom_url: 'https://third-party.example/v1',
            current_custom_model: 'model-other',
        },
    };
    ctx.chatCompletionSettings.custom_url = RESPONSES_RELAY_BASE;
    ctx.chatCompletionSettings.custom_model = 'model-b';
    await mod.refreshStatus();
    await settle();
    assert.equal(fetchEvents.includes('/relay-sync'), true);
    const statusCallsBefore = statusCalls;

    // 用户在请求在途时改成了更新的设置。
    ctx.chatCompletionSettings.custom_url = 'https://newer.example/v1';
    ctx.chatCompletionSettings.custom_model = 'model-newer';
    globalThis.document.nativeInputs.custom_api_url_text.value = 'https://newer.example/v1';
    globalThis.document.nativeInputs.custom_model_id.value = 'model-newer';
    syncGate.resolve();
    await settle();
    await settle();

    assert.equal(ctx.chatCompletionSettings.custom_url, 'https://newer.example/v1',
        'stale snapshot must not overwrite the newer in-memory URL');
    assert.equal(ctx.chatCompletionSettings.custom_model, 'model-newer',
        'stale snapshot must not overwrite the newer in-memory model');
    assert.equal(globalThis.document.nativeInputs.custom_api_url_text.value, 'https://newer.example/v1');
    assert.equal(globalThis.document.nativeInputs.custom_model_id.value, 'model-newer');
    assert.ok(statusCalls > statusCallsBefore, 'stale snapshot triggers a fresh status refresh');
});

test('relay-sync settings_changed prefers post-release snapshot over stale sync error snapshot', async () => {
    resetAll();
    queryFixtures.status = relayStatus(['responses']);
    queryFixtures.apply = {
        status: 'prepared',
        model: 'model-b',
        face: 'responses',
        base_url: RESPONSES_RELAY_BASE,
    };
    queryFixtures.relaySyncStatus = 422;
    queryFixtures.relaySync = {
        error: {
            code: 'invalid_request',
            message: 'settings changed',
            settings_changed: true,
            current_custom_url: RESPONSES_RELAY_BASE,
            current_custom_model: 'model-b',
        },
    };
    queryFixtures.release = {
        cleared: true,
        url_cleared: true,
        current_custom_url: '',
        current_custom_model: 'model-b',
    };
    ctx.chatCompletionSettings.chat_completion_source = 'custom';
    ctx.chatCompletionSettings.custom_url = 'https://api.apercus.ai/v1';
    ctx.chatCompletionSettings.custom_model = 'model-a';
    await mod.refreshStatus();
    await mod.refreshModels();
    await settle();
    chooseModel('model-b');
    mod.modelDialogConfirm.click();
    await settle();
    await settle();

    assert.equal(relaySyncCalls.length, 1);
    assert.equal(releaseCalls.length, 1);
    assert.equal(ctx.chatCompletionSettings.custom_url, '',
        'release post-cleanup snapshot must win over the earlier sync error snapshot');
    assert.equal(ctx.chatCompletionSettings.custom_model, 'model-b');
});

test('chat apply settings_changed aligns to disk snapshot and skips stale rollback', async () => {
    resetAll();
    queryFixtures.applyStatus = 422;
    queryFixtures.apply = {
        error: {
            code: 'invalid_request',
            message: '酒馆 Custom 设置已被其他页面修改，本次模型接入未应用。',
            settings_changed: true,
            current_custom_url: 'https://third-party.example/v1',
            current_custom_model: 'model-other',
        },
    };
    ctx.chatCompletionSettings.chat_completion_source = 'custom';
    ctx.chatCompletionSettings.custom_url = 'https://api.apercus.ai/v1';
    ctx.chatCompletionSettings.custom_model = 'model-a';
    await mod.refreshStatus();
    await mod.refreshModels();
    await settle();
    chooseModel('model-a');
    mod.modelDialogConfirm.click();
    await settle();
    await settle();

    assert.equal(applyCalls.length, 1);
    assert.equal(ctx.chatCompletionSettings.custom_url, 'https://third-party.example/v1');
    assert.equal(ctx.chatCompletionSettings.custom_model, 'model-other');
    assert.equal(globalThis.document.nativeInputs.custom_api_url_text.value, 'https://third-party.example/v1');
    assert.ok(lastToast('error').message.includes('服务器检测到 Custom 设置已变更'));
});

test('chat apply settings_changed drops a stale snapshot when settings changed in flight', async () => {
    resetAll();
    const gate = makeDeferred();
    queryFixtures.applyDeferred = gate.promise;
    queryFixtures.applyStatus = 422;
    queryFixtures.apply = {
        error: {
            code: 'invalid_request',
            message: '酒馆 Custom 设置已被其他页面修改，本次模型接入未应用。',
            settings_changed: true,
            current_custom_url: 'https://third-party.example/v1',
            current_custom_model: 'model-other',
        },
    };
    ctx.chatCompletionSettings.chat_completion_source = 'custom';
    ctx.chatCompletionSettings.custom_url = 'https://api.apercus.ai/v1';
    ctx.chatCompletionSettings.custom_model = 'model-a';
    await mod.refreshStatus();
    await mod.refreshModels();
    await settle();
    const statusBefore = statusCalls;
    chooseModel('model-a');
    mod.modelDialogConfirm.click();
    await settle();
    assert.equal(applyCalls.length, 1);
    ctx.chatCompletionSettings.custom_url = 'https://newer.example/v1';
    ctx.chatCompletionSettings.custom_model = 'model-newer';
    gate.resolve();
    await settle();
    await settle();

    assert.equal(ctx.chatCompletionSettings.custom_url, 'https://newer.example/v1');
    assert.equal(ctx.chatCompletionSettings.custom_model, 'model-newer');
    assert.ok(statusCalls > statusBefore, 'stale apply snapshot triggers a fresh status refresh');
});

test('non-chat prepare settings_changed drops a stale snapshot when settings changed in flight', async () => {
    resetAll();
    const gate = makeDeferred();
    queryFixtures.status = relayStatus(['responses']);
    queryFixtures.applyDeferred = gate.promise;
    queryFixtures.applyStatus = 422;
    queryFixtures.apply = {
        error: {
            code: 'invalid_request',
            message: 'settings changed',
            settings_changed: true,
            current_custom_url: 'https://third-party.example/v1',
            current_custom_model: 'model-other',
        },
    };
    ctx.chatCompletionSettings.chat_completion_source = 'custom';
    ctx.chatCompletionSettings.custom_url = 'https://api.apercus.ai/v1';
    ctx.chatCompletionSettings.custom_model = 'model-a';
    await mod.refreshStatus();
    await mod.refreshModels();
    await settle();
    const statusBefore = statusCalls;
    chooseModel('model-b');
    mod.modelDialogConfirm.click();
    await settle();
    assert.equal(applyCalls.length, 1);
    ctx.chatCompletionSettings.custom_url = 'https://newer.example/v1';
    ctx.chatCompletionSettings.custom_model = 'model-newer';
    gate.resolve();
    await settle();
    await settle();

    assert.equal(ctx.chatCompletionSettings.custom_url, 'https://newer.example/v1');
    assert.equal(ctx.chatCompletionSettings.custom_model, 'model-newer');
    assert.equal(relaySyncCalls.length, 0);
    assert.ok(statusCalls > statusBefore, 'stale prepare snapshot triggers a fresh status refresh');
});

test('relay-sync settings_changed drops stale sync and release snapshots when settings changed in flight', async () => {
    resetAll();
    const gate = makeDeferred();
    queryFixtures.status = relayStatus(['responses']);
    queryFixtures.apply = {
        status: 'prepared',
        model: 'model-b',
        face: 'responses',
        base_url: RESPONSES_RELAY_BASE,
    };
    queryFixtures.relaySyncDeferred = gate.promise;
    queryFixtures.relaySyncStatus = 422;
    queryFixtures.relaySync = {
        error: {
            code: 'invalid_request',
            message: 'settings changed',
            settings_changed: true,
            current_custom_url: 'https://third-party.example/v1',
            current_custom_model: 'model-other',
        },
    };
    queryFixtures.release = {
        cleared: true,
        url_cleared: true,
        current_custom_url: 'https://old-disk.example/v1',
        current_custom_model: 'old-model',
    };
    ctx.chatCompletionSettings.chat_completion_source = 'custom';
    ctx.chatCompletionSettings.custom_url = 'https://api.apercus.ai/v1';
    ctx.chatCompletionSettings.custom_model = 'model-a';
    await mod.refreshStatus();
    await mod.refreshModels();
    await settle();
    const statusBefore = statusCalls;
    chooseModel('model-b');
    mod.modelDialogConfirm.click();
    await settle();
    assert.equal(fetchEvents.includes('/relay-sync'), true);
    ctx.chatCompletionSettings.custom_url = 'https://newer.example/v1';
    ctx.chatCompletionSettings.custom_model = 'model-newer';
    globalThis.document.nativeInputs.custom_api_url_text.value = 'https://newer.example/v1';
    globalThis.document.nativeInputs.custom_model_id.value = 'model-newer';
    gate.resolve();
    await settle();
    await settle();

    assert.equal(releaseCalls.length, 1);
    assert.equal(ctx.chatCompletionSettings.custom_url, 'https://newer.example/v1');
    assert.equal(ctx.chatCompletionSettings.custom_model, 'model-newer');
    assert.equal(globalThis.document.nativeInputs.custom_api_url_text.value, 'https://newer.example/v1');
    assert.equal(globalThis.document.nativeInputs.custom_model_id.value, 'model-newer');
    assert.ok(statusCalls > statusBefore, 'stale sync snapshot triggers a fresh status refresh');
});

test('cancelled prepare detects post-clear drift when release returns non-empty URL after url_cleared', async () => {
    resetAll();
    queryFixtures.status = relayStatus(['responses']);
    queryFixtures.apply = {
        status: 'prepared',
        model: 'model-b',
        face: 'responses',
        base_url: RESPONSES_RELAY_BASE,
    };
    queryFixtures.applyHandler = (requested) => (requested.model === 'model-a'
        ? { body: { status: 'applied', model: 'model-a' } }
        : null);
    queryFixtures.release = {
        cleared: true,
        url_cleared: true,
        current_custom_url: 'https://third-party.example/v1',
        current_custom_model: 'model-other',
    };
    const gate = {};
    gate.promise = new Promise((resolve) => { gate.resolve = resolve; });
    queryFixtures.applyDeferred = gate.promise;
    ctx.chatCompletionSettings.chat_completion_source = 'custom';
    ctx.chatCompletionSettings.custom_url = 'https://api.apercus.ai/v1';
    ctx.chatCompletionSettings.custom_model = 'model-a';
    await mod.refreshStatus();
    await mod.refreshModels();
    await settle();
    chooseModel('model-b');
    mod.modelDialogConfirm.click();
    await settle();
    mod.modelDialogCancel.click();
    gate.resolve();
    await settle();
    await settle();

    assert.equal(releaseCalls.length, 1);
    assert.equal(applyCalls.length, 1, 'must not restore old snapshot over post-clear third-party settings');
    assert.equal(ctx.chatCompletionSettings.custom_url, 'https://third-party.example/v1');
    assert.equal(ctx.chatCompletionSettings.custom_model, 'model-other');
    assert.ok(lastToast('warning').message.includes('其他页面已修改 Custom 设置'));
});

test('relay login-invalid honors post-clear third-party release snapshot', async () => {
    resetAll();
    queryFixtures.status = relayStatus(['responses']);
    queryFixtures.applyStatus = 409;
    queryFixtures.apply = {
        error: { code: 'not_connected', message: '登录已失效，请重新连接。' },
    };
    queryFixtures.release = {
        cleared: true,
        url_cleared: true,
        current_custom_url: 'https://third-party.example/v1',
        current_custom_model: 'model-other',
    };
    ctx.chatCompletionSettings.chat_completion_source = 'custom';
    ctx.chatCompletionSettings.custom_url = 'https://api.apercus.ai/v1';
    ctx.chatCompletionSettings.custom_model = 'model-a';
    await mod.refreshStatus();
    await mod.refreshModels();
    await settle();
    chooseModel('model-b');
    mod.modelDialogConfirm.click();
    await settle();
    await settle();

    assert.equal(releaseCalls.length, 1);
    assert.equal(ctx.chatCompletionSettings.custom_url, 'https://third-party.example/v1');
    assert.equal(ctx.chatCompletionSettings.custom_model, 'model-other');
});

test('non-chat prepare snapshot mismatch refuses to persist stale settings', async () => {
    resetAll();
    queryFixtures.status = relayStatus(['responses']);
    queryFixtures.apply = {
        status: 'prepared',
        model: 'model-b',
        face: 'responses',
        base_url: RESPONSES_RELAY_BASE,
    };
    queryFixtures.applySettingsSnapshot = { custom_url: '', custom_model: 'model-other' };
    ctx.chatCompletionSettings.chat_completion_source = 'custom';
    ctx.chatCompletionSettings.custom_url = 'https://api.apercus.ai/v1';
    ctx.chatCompletionSettings.custom_model = 'model-a';
    await mod.refreshStatus();
    await mod.refreshModels();
    await settle();
    chooseModel('model-b');
    mod.modelDialogConfirm.click();
    await settle();
    await settle();

    assert.equal(applyCalls.length, 1);
    assert.equal(releaseCalls.length, 1, 'mismatched prepare snapshot cleans pending');
    assert.equal(releaseCalls[0].pending_only, true);
    assert.equal(releaseCalls[0].attempt_id, applyCalls[0].attempt_id);
    assert.equal(relaySyncCalls.length, 0, 'must not persist or sync stale relay settings');
    // release 响应没有新鲜快照时保留当前内存设置，不写回 prepare 旧快照。
    assert.equal(ctx.chatCompletionSettings.custom_url, 'https://api.apercus.ai/v1');
    assert.equal(ctx.chatCompletionSettings.custom_model, 'model-a');
    assert.ok(lastToast('warning').message.includes('服务器检测到 Custom 设置已被其他页面修改'));
});

test('non-chat prepare settings_changed error aligns disk snapshot without writing pending', async () => {
    resetAll();
    queryFixtures.status = relayStatus(['responses']);
    queryFixtures.applyStatus = 422;
    queryFixtures.apply = {
        error: {
            code: 'invalid_request',
            message: '酒馆 Custom 设置已被其他页面修改，本次模型接入未应用。',
            settings_changed: true,
            current_custom_url: 'https://third-party.example/v1',
            current_custom_model: 'model-other',
        },
    };
    ctx.chatCompletionSettings.chat_completion_source = 'custom';
    ctx.chatCompletionSettings.custom_url = 'https://api.apercus.ai/v1';
    ctx.chatCompletionSettings.custom_model = 'model-a';
    await mod.refreshStatus();
    await mod.refreshModels();
    await settle();
    chooseModel('model-b');
    mod.modelDialogConfirm.click();
    await settle();
    await settle();

    assert.equal(applyCalls.length, 1);
    assert.equal(releaseCalls.length, 0);
    assert.equal(ctx.chatCompletionSettings.custom_url, 'https://third-party.example/v1');
    assert.equal(ctx.chatCompletionSettings.custom_model, 'model-other');
    assert.ok(lastToast('warning').message.includes('服务器检测到 Custom 设置已变更'));
});

test('preset-before hook releases chat key when switching from gateway base to a relay target', async () => {
    resetAll();
    const listeners = ctx._listeners.oai_preset_changed_before || [];
    assert.ok(listeners.length >= 1);
    ctx.chatCompletionSettings.custom_url = 'https://api.apercus.ai/v1';
    ctx.chatCompletionSettings.custom_model = 'model-a';
    await listeners[listeners.length - 1]({
        preset: { custom_url: RESPONSES_RELAY_BASE },
        settings: { bind_preset_to_connection: true },
        settingsToUpdate: { custom_url: ['#custom_api_url_text', 'custom_url', false, true] },
        presetName: 'Preset Relay',
    });
    assert.equal(releaseCalls.length, 1);
    assert.deepEqual(releaseCalls[0], {});

    releaseCalls.length = 0;
    ctx.chatCompletionSettings.custom_url = RESPONSES_RELAY_BASE;
    await listeners[listeners.length - 1]({
        preset: { custom_url: RESPONSES_RELAY_BASE },
        settings: { bind_preset_to_connection: true },
        settingsToUpdate: { custom_url: ['#custom_api_url_text', 'custom_url', false, true] },
        presetName: 'Preset Relay Same',
    });
    assert.equal(releaseCalls.length, 0, 'same relay target does not clean the active credential');
});

test('generation pre-check cleans stale relay credential only when relay runtime is not listening', async () => {
    resetAll();
    queryFixtures.status = relayStatus([], false);
    await mod.refreshStatus();
    await settle();
    ctx.chatCompletionSettings.custom_url = RESPONSES_RELAY_BASE;
    ctx.chatCompletionSettings.custom_model = 'model-b';
    const data = makeGenerateData({ custom_url: RESPONSES_RELAY_BASE });
    await inject(data);
    assert.equal(releaseCalls.length, 1);
    assert.equal(data.custom_include_body, '');

    // eligibility 过滤（例如存在非插件 Custom 条目）也会让 faces 为空，但运行时
    // 仍在监听，活跃 relay 凭据不得被生成前检查删除。
    resetAll();
    queryFixtures.status = relayStatus([], true);
    await mod.refreshStatus();
    await settle();
    ctx.chatCompletionSettings.custom_url = RESPONSES_RELAY_BASE;
    ctx.chatCompletionSettings.custom_model = 'model-b';
    const filteredData = makeGenerateData({ custom_url: RESPONSES_RELAY_BASE });
    await inject(filteredData);
    assert.equal(releaseCalls.length, 0, 'eligibility-filtered faces must not delete active credential');

    resetAll();
    queryFixtures.status = relayStatus(['responses']);
    await mod.refreshStatus();
    await settle();
    ctx.chatCompletionSettings.custom_url = RESPONSES_RELAY_BASE;
    ctx.chatCompletionSettings.custom_model = 'model-b';
    const activeData = makeGenerateData({ custom_url: RESPONSES_RELAY_BASE });
    await inject(activeData);
    assert.equal(releaseCalls.length, 0, 'active relay target keeps its credential');
});

test('chat apply invalid response honors post-clear release drift instead of restoring old snapshot', async () => {
    resetAll();
    queryFixtures.applyStatus = 200;
    queryFixtures.apply = {
        status: 'prepared',
        model: 'model-a',
        face: 'responses',
        base_url: RESPONSES_RELAY_BASE,
    };
    queryFixtures.release = {
        cleared: true,
        url_cleared: true,
        current_custom_url: 'https://third-party.example/v1',
        current_custom_model: 'model-other',
    };
    ctx.chatCompletionSettings.chat_completion_source = 'custom';
    ctx.chatCompletionSettings.custom_url = 'https://api.apercus.ai/v1';
    ctx.chatCompletionSettings.custom_model = 'model-a';
    await mod.refreshStatus();
    await mod.refreshModels();
    await settle();

    chooseModel('model-a');
    mod.modelDialogConfirm.click();
    await settle();
    await settle();

    assert.equal(applyCalls.length, 1, 'must not restore the old chat snapshot over drifted disk settings');
    assert.equal(releaseCalls.length, 1);
    assert.equal(ctx.chatCompletionSettings.custom_url, 'https://third-party.example/v1');
    assert.equal(ctx.chatCompletionSettings.custom_model, 'model-other');
    assert.equal(globalThis.document.nativeInputs.custom_api_url_text.value, 'https://third-party.example/v1');
    assert.ok(lastToast('error').message.includes('其他页面已修改 Custom 设置'));
});

test('relay-sync failure honors post-clear release drift instead of restoring old snapshot', async () => {
    resetAll();
    queryFixtures.status = relayStatus(['responses']);
    queryFixtures.apply = {
        status: 'prepared',
        model: 'model-b',
        face: 'responses',
        base_url: RESPONSES_RELAY_BASE,
    };
    queryFixtures.relaySyncStatus = 502;
    queryFixtures.relaySync = {
        error: { code: 'upstream_unavailable', message: 'sync failed' },
    };
    queryFixtures.release = {
        cleared: true,
        url_cleared: true,
        current_custom_url: 'https://third-party.example/v1',
        current_custom_model: 'model-other',
    };
    ctx.chatCompletionSettings.chat_completion_source = 'custom';
    ctx.chatCompletionSettings.custom_url = 'https://api.apercus.ai/v1';
    ctx.chatCompletionSettings.custom_model = 'model-a';
    await mod.refreshStatus();
    await mod.refreshModels();
    await settle();

    chooseModel('model-b');
    mod.modelDialogConfirm.click();
    await settle();
    await settle();

    assert.equal(relaySyncCalls.length, 1);
    assert.equal(releaseCalls.length, 1);
    assert.equal(applyCalls.length, 1, 'must not restore the old snapshot over drifted disk settings');
    assert.equal(ctx.chatCompletionSettings.custom_url, 'https://third-party.example/v1');
    assert.equal(ctx.chatCompletionSettings.custom_model, 'model-other');
    assert.equal(globalThis.document.nativeInputs.custom_api_url_text.value, 'https://third-party.example/v1');
    assert.ok(lastToast('error').message.includes('其他页面已修改 Custom 设置'));
});

test('chat key restoration applies release snapshot on post-clear drift', async () => {
    resetAll();
    queryFixtures.status = relayStatus(['responses']);
    queryFixtures.apply = {
        status: 'prepared',
        model: 'model-b',
        face: 'responses',
        base_url: RESPONSES_RELAY_BASE,
    };
    queryFixtures.applyHandler = (requested) => {
        if (requested.model === 'model-a') {
            ctx.chatCompletionSettings.custom_url = 'https://third-party.example/v1';
            queryFixtures.release = {
                cleared: true,
                url_cleared: true,
                current_custom_url: 'https://third-party.example/v2',
                current_custom_model: 'model-x',
            };
            return { body: { status: 'applied', model: 'model-a' } };
        }
        return null;
    };
    queryFixtures.release = {
        cleared: true,
        url_cleared: false,
        current_custom_url: 'https://api.apercus.ai/v1',
        current_custom_model: 'model-a',
    };
    const gate = {};
    gate.promise = new Promise((resolve) => { gate.resolve = resolve; });
    queryFixtures.applyDeferred = gate.promise;
    ctx.chatCompletionSettings.chat_completion_source = 'custom';
    ctx.chatCompletionSettings.custom_url = 'https://api.apercus.ai/v1';
    ctx.chatCompletionSettings.custom_model = 'model-a';
    await mod.refreshStatus();
    await mod.refreshModels();
    await settle();
    chooseModel('model-b');
    mod.modelDialogConfirm.click();
    await settle();
    mod.modelDialogCancel.click();
    gate.resolve();
    await settle();
    await settle();
    await settle();

    assert.equal(applyCalls.length, 2);
    assert.equal(releaseCalls.length, 2);
    assert.equal(releaseCalls[1].attempt_id, applyCalls[1].attempt_id);
    assert.equal(ctx.chatCompletionSettings.custom_url, 'https://third-party.example/v2');
    assert.equal(ctx.chatCompletionSettings.custom_model, 'model-x');
    assert.equal(globalThis.document.nativeInputs.custom_api_url_text.value, 'https://third-party.example/v2');
    assert.equal(globalThis.document.nativeInputs.custom_model_id.value, 'model-x');
});

test('non-chat prepare snapshot mismatch uses pending-only cleanup and prefers release snapshot', async () => {
    resetAll();
    queryFixtures.status = relayStatus(['responses']);
    queryFixtures.apply = {
        status: 'prepared',
        model: 'model-b',
        face: 'responses',
        base_url: RESPONSES_RELAY_BASE,
    };
    queryFixtures.applySettingsSnapshot = { custom_url: '', custom_model: 'model-other' };
    queryFixtures.release = {
        cleared: true,
        pending_only: true,
        current_custom_url: '',
        current_custom_model: 'model-latest',
    };
    ctx.chatCompletionSettings.chat_completion_source = 'custom';
    ctx.chatCompletionSettings.custom_url = 'https://api.apercus.ai/v1';
    ctx.chatCompletionSettings.custom_model = 'model-a';
    await mod.refreshStatus();
    await mod.refreshModels();
    await settle();
    chooseModel('model-b');
    mod.modelDialogConfirm.click();
    await settle();
    await settle();

    assert.equal(applyCalls.length, 1);
    assert.equal(releaseCalls.length, 1);
    assert.equal(releaseCalls[0].pending_only, true);
    assert.equal(releaseCalls[0].attempt_id, applyCalls[0].attempt_id);
    assert.equal(relaySyncCalls.length, 0);
    assert.equal(ctx.chatCompletionSettings.custom_url, '');
    assert.equal(ctx.chatCompletionSettings.custom_model, 'model-latest');
    assert.equal(globalThis.document.nativeInputs.custom_model_id.value, 'model-latest');
});

test('non-chat prepare snapshot mismatch falls back to full cleanup when pending-only fails', async () => {
    resetAll();
    queryFixtures.status = relayStatus(['responses']);
    queryFixtures.apply = {
        status: 'prepared',
        model: 'model-b',
        face: 'responses',
        base_url: RESPONSES_RELAY_BASE,
    };
    queryFixtures.applySettingsSnapshot = { custom_url: '', custom_model: 'model-other' };
    queryFixtures.releaseQueue = [
        { status: 200, body: { cleared: false, reason: 'pending_has_credential' } },
        {
            status: 200,
            body: {
                cleared: true,
                current_custom_url: '',
                current_custom_model: 'model-latest',
            },
        },
    ];
    ctx.chatCompletionSettings.chat_completion_source = 'custom';
    ctx.chatCompletionSettings.custom_url = 'https://api.apercus.ai/v1';
    ctx.chatCompletionSettings.custom_model = 'model-a';
    await mod.refreshStatus();
    await mod.refreshModels();
    await settle();
    chooseModel('model-b');
    mod.modelDialogConfirm.click();
    await settle();
    await settle();

    assert.equal(applyCalls.length, 1);
    assert.equal(releaseCalls.length, 2);
    assert.equal(releaseCalls[0].pending_only, true);
    assert.equal(releaseCalls[0].attempt_id, applyCalls[0].attempt_id);
    assert.equal(releaseCalls[1].pending_only, undefined);
    assert.equal(releaseCalls[1].attempt_id, applyCalls[0].attempt_id);
    assert.equal(relaySyncCalls.length, 0);
    assert.equal(ctx.chatCompletionSettings.custom_url, '');
    assert.equal(ctx.chatCompletionSettings.custom_model, 'model-latest');
});

test('relay prepare login-invalid is fenced by attempt_id and skips cleanup when superseded', async () => {
    resetAll();
    queryFixtures.status = relayStatus(['responses']);
    queryFixtures.applyStatus = 409;
    queryFixtures.apply = {
        error: { code: 'not_connected', message: '登录已失效，请重新连接。' },
    };
    queryFixtures.release = { cleared: false, reason: 'superseded' };
    ctx.chatCompletionSettings.chat_completion_source = 'custom';
    ctx.chatCompletionSettings.custom_url = 'https://third-party.example/v1';
    ctx.chatCompletionSettings.custom_model = 'model-other';
    await mod.refreshStatus();
    await mod.refreshModels();
    await settle();
    chooseModel('model-b');
    mod.modelDialogConfirm.click();
    await settle();
    await settle();

    assert.equal(applyCalls.length, 1);
    assert.equal(releaseCalls.length, 1);
    assert.equal(releaseCalls[0].attempt_id, applyCalls[0].attempt_id);
    assert.equal(releaseCalls[0].auth_generation, TEST_GENERATION_A);
    assert.equal(ctx.chatCompletionSettings.custom_url, 'https://third-party.example/v1');
    assert.equal(ctx.chatCompletionSettings.custom_model, 'model-other');
    assert.ok(lastToast('error').message.includes('已被新的接入接管'));
});

test('chat apply login-invalid is fenced by attempt_id and skips cleanup when superseded', async () => {
    resetAll();
    queryFixtures.applyStatus = 409;
    queryFixtures.apply = {
        error: { code: 'not_connected', message: '登录已失效，请重新连接。' },
    };
    queryFixtures.release = { cleared: false, reason: 'superseded' };
    ctx.chatCompletionSettings.chat_completion_source = 'custom';
    ctx.chatCompletionSettings.custom_url = 'https://api.apercus.ai/v1';
    ctx.chatCompletionSettings.custom_model = 'model-a';
    await mod.refreshStatus();
    await mod.refreshModels();
    await settle();
    chooseModel('model-a');
    mod.modelDialogConfirm.click();
    await settle();
    await settle();

    assert.equal(applyCalls.length, 1);
    assert.equal(releaseCalls.length, 1);
    assert.equal(releaseCalls[0].attempt_id, applyCalls[0].attempt_id);
    assert.equal(ctx.chatCompletionSettings.custom_url, 'https://api.apercus.ai/v1');
    assert.equal(ctx.chatCompletionSettings.custom_model, 'model-a');
    assert.ok(lastToast('error').message.includes('已被新的接入接管'));
});

test('relay mode restore after chat apply failure honors release drift instead of blanking newer settings', async () => {
    resetAll();
    queryFixtures.status = relayStatus(['responses']);
    ctx.chatCompletionSettings.chat_completion_source = 'custom';
    ctx.chatCompletionSettings.custom_url = RESPONSES_RELAY_BASE;
    ctx.chatCompletionSettings.custom_model = 'model-b';
    await mod.refreshStatus();
    await mod.refreshModels();
    await settle();
    queryFixtures.applyHandler = (requested, count) => {
        if (count === 1) {
            assert.equal(requested.model, 'model-a');
            return {
                status: 502,
                body: { error: { code: 'custom_source_write_failed', message: '写网关 key 失败' } },
            };
        }
        assert.equal(requested.model, 'model-b');
        return {
            status: 200,
            body: {
                status: 'prepared',
                model: 'model-b',
                face: 'responses',
                base_url: RESPONSES_RELAY_BASE,
                attempt_id: requested.attempt_id,
            },
        };
    };
    queryFixtures.relaySyncStatus = 502;
    queryFixtures.relaySync = {
        error: { code: 'upstream_unavailable', message: 'sync failed' },
    };
    queryFixtures.release = {
        cleared: true,
        url_cleared: false,
        current_custom_url: 'https://third-party.example/v1',
        current_custom_model: 'model-other',
    };
    chooseModel('model-a');
    mod.modelDialogConfirm.click();
    await settle();
    await settle();

    assert.equal(applyCalls.length, 2);
    assert.equal(relaySyncCalls.length, 1);
    assert.equal(releaseCalls.length, 1);
    assert.equal(ctx.chatCompletionSettings.custom_url, 'https://third-party.example/v1');
    assert.equal(ctx.chatCompletionSettings.custom_model, 'model-other');
    assert.ok(lastToast('error').message.includes('其他页面已修改 Custom 设置'));
});

test('status-driven relay-sync is suppressed while an apply flow is in flight', async () => {
    resetAll();
    if (mod.modelDialog.open) mod.modelDialog.close();
    queryFixtures.status = relayStatus(['responses']);
    queryFixtures.apply = {
        status: 'prepared',
        model: 'model-b',
        face: 'responses',
        base_url: RESPONSES_RELAY_BASE,
    };
    ctx.chatCompletionSettings.custom_url = RESPONSES_RELAY_BASE;
    ctx.chatCompletionSettings.custom_model = 'model-b';
    await mod.refreshStatus();
    await mod.refreshModels();
    await settle();
    assert.equal(relaySyncCalls.length, 1);
    relaySyncCalls.length = 0;

    const gate = {};
    gate.promise = new Promise((resolve) => { gate.resolve = resolve; });
    queryFixtures.applyDeferred = gate.promise;
    chooseModel('model-b');
    mod.modelDialogConfirm.click();
    await settle();
    assert.equal(applyCalls.length, 1, 'apply prepare is in flight');

    await mod.refreshStatus();
    await settle();
    assert.equal(relaySyncCalls.length, 0, 'status refresh must not steal the in-flight apply attempt');

    gate.resolve();
    await settle();
    await settle();
    assert.equal(relaySyncCalls.length, 1);
    assert.equal(relaySyncCalls[0].attempt_id, applyCalls[0].attempt_id);
    assert.equal(ctx.chatCompletionSettings.custom_url, RESPONSES_RELAY_BASE);
    assert.equal(ctx.chatCompletionSettings.custom_model, 'model-b');
});

test('apply waits for an in-flight status-driven relay-sync before preparing', async () => {
    resetAll();
    if (mod.modelDialog.open) mod.modelDialog.close();
    queryFixtures.status = relayStatus(['responses']);
    queryFixtures.apply = {
        status: 'prepared',
        model: 'model-b',
        face: 'responses',
        base_url: RESPONSES_RELAY_BASE,
    };
    ctx.chatCompletionSettings.custom_url = RESPONSES_RELAY_BASE;
    ctx.chatCompletionSettings.custom_model = 'model-b';
    const gate = {};
    gate.promise = new Promise((resolve) => { gate.resolve = resolve; });
    queryFixtures.relaySyncDeferred = gate.promise;
    await mod.refreshStatus();
    await mod.refreshModels();
    await settle();
    assert.equal(relaySyncCalls.length, 0, 'status relay-sync is in flight');

    chooseModel('model-b');
    mod.modelDialogConfirm.click();
    await settle();
    assert.equal(applyCalls.length, 0, 'apply must wait for in-flight status relay-sync');

    gate.resolve();
    await settle();
    await settle();
    await settle();
    assert.equal(relaySyncCalls.length, 2);
    assert.deepEqual(relaySyncCalls[0], {});
    assert.equal(relaySyncCalls[1].attempt_id, applyCalls[0].attempt_id);
    assert.equal(ctx.chatCompletionSettings.custom_model, 'model-b');
});

test('relay apply model drift after persist releases the attempt and aligns to disk snapshot', async () => {
    resetAll();
    if (mod.modelDialog.open) mod.modelDialog.close();
    queryFixtures.status = relayStatus(['responses']);
    queryFixtures.apply = {
        status: 'prepared',
        model: 'model-b',
        face: 'responses',
        base_url: RESPONSES_RELAY_BASE,
    };
    queryFixtures.release = {
        cleared: true,
        url_cleared: true,
        current_custom_url: '',
        current_custom_model: 'model-other',
    };
    await mod.refreshStatus();
    await mod.refreshModels();
    await settle();
    const gate = {};
    gate.promise = new Promise((resolve) => { gate.resolve = resolve; });
    queryFixtures.saveGate = gate.promise;
    chooseModel('model-b');
    mod.modelDialogConfirm.click();
    await settle();
    assert.ok(saveEvents.includes('save'), 'persist must be in flight');
    ctx.chatCompletionSettings.custom_model = 'model-other';
    gate.resolve();
    await settle();
    await settle();
    await settle();

    assert.equal(applyCalls.length, 1);
    assert.equal(relaySyncCalls.length, 0, 'must not sync after model drift');
    assert.equal(releaseCalls.length, 1);
    assert.equal(releaseCalls[0].attempt_id, applyCalls[0].attempt_id);
    assert.equal(ctx.chatCompletionSettings.custom_url, '');
    assert.equal(ctx.chatCompletionSettings.custom_model, 'model-other');
    assert.ok(lastToast('warning').message.includes('其他页面已修改 Custom 设置'));
});

test('relay apply model drift during relay-sync releases the attempt and aligns to disk snapshot', async () => {
    resetAll();
    if (mod.modelDialog.open) mod.modelDialog.close();
    queryFixtures.status = relayStatus(['responses']);
    queryFixtures.apply = {
        status: 'prepared',
        model: 'model-b',
        face: 'responses',
        base_url: RESPONSES_RELAY_BASE,
    };
    queryFixtures.release = {
        cleared: true,
        url_cleared: true,
        current_custom_url: '',
        current_custom_model: 'model-other',
    };
    await mod.refreshStatus();
    await mod.refreshModels();
    await settle();
    const gate = {};
    gate.promise = new Promise((resolve) => { gate.resolve = resolve; });
    queryFixtures.relaySyncDeferred = gate.promise;
    chooseModel('model-b');
    mod.modelDialogConfirm.click();
    await settle();
    assert.equal(applyCalls.length, 1);
    assert.equal(relaySyncCalls.length, 0, 'relay-sync is in flight');
    ctx.chatCompletionSettings.custom_model = 'model-other';
    gate.resolve();
    await settle();
    await settle();
    await settle();

    assert.equal(relaySyncCalls.length, 1);
    assert.equal(releaseCalls.length, 1);
    assert.equal(releaseCalls[0].attempt_id, applyCalls[0].attempt_id);
    assert.equal(ctx.chatCompletionSettings.custom_url, '');
    assert.equal(ctx.chatCompletionSettings.custom_model, 'model-other');
    assert.ok(lastToast('warning').message.includes('其他页面已修改 Custom 设置'));
});

test('restore prepare settings_snapshot mismatch cancels pending only and aligns to disk', async () => {
    resetAll();
    if (mod.modelDialog.open) mod.modelDialog.close();
    queryFixtures.status = relayStatus(['responses']);
    ctx.chatCompletionSettings.chat_completion_source = 'custom';
    ctx.chatCompletionSettings.custom_url = RESPONSES_RELAY_BASE;
    ctx.chatCompletionSettings.custom_model = 'model-b';
    await mod.refreshStatus();
    await mod.refreshModels();
    await settle();
    relaySyncCalls.length = 0;
    queryFixtures.applyHandler = (requested, count) => {
        if (count === 1) {
            assert.equal(requested.model, 'model-a');
            return {
                status: 502,
                body: { error: { code: 'custom_source_write_failed', message: '写网关 key 失败' } },
            };
        }
        assert.equal(requested.model, 'model-b');
        return {
            status: 200,
            body: {
                status: 'prepared',
                model: 'model-b',
                face: 'responses',
                base_url: RESPONSES_RELAY_BASE,
                attempt_id: requested.attempt_id,
                settings_snapshot: {
                    custom_url: 'https://api.apercus.ai/v1',
                    custom_model: 'model-other',
                },
            },
        };
    };
    queryFixtures.release = {
        cleared: true,
        pending_only: true,
        current_custom_url: 'https://api.apercus.ai/v1',
        current_custom_model: 'model-other',
    };
    chooseModel('model-a');
    mod.modelDialogConfirm.click();
    await settle();
    await settle();
    await settle();

    assert.equal(applyCalls.length, 2);
    assert.equal(releaseCalls.length, 1);
    assert.equal(releaseCalls[0].pending_only, true);
    assert.equal(releaseCalls[0].attempt_id, applyCalls[1].attempt_id);
    assert.equal(relaySyncCalls.length, 0, 'must not persist/sync stale restore settings');
    assert.equal(ctx.chatCompletionSettings.custom_url, 'https://api.apercus.ai/v1');
    assert.equal(ctx.chatCompletionSettings.custom_model, 'model-other');
    assert.ok(lastToast('error').message.includes('其他页面已修改 Custom 设置'));
});

test('status-triggered relay-sync applies fresh URL field independently when only model changed in flight', async () => {
    resetAll();
    if (mod.modelDialog.open) mod.modelDialog.close();
    const syncGate = makeDeferred();
    queryFixtures.status = relayStatus(['responses']);
    queryFixtures.relaySyncStatus = 422;
    queryFixtures.relaySyncDeferred = syncGate.promise;
    queryFixtures.relaySync = {
        error: {
            code: 'invalid_request',
            message: 'settings changed',
            settings_changed: true,
            current_custom_url: 'https://third-party.example/v1',
            current_custom_model: 'model-other',
        },
    };
    ctx.chatCompletionSettings.custom_url = RESPONSES_RELAY_BASE;
    ctx.chatCompletionSettings.custom_model = 'model-b';
    await mod.refreshStatus();
    await settle();
    assert.equal(fetchEvents.includes('/relay-sync'), true);
    const statusCallsBefore = statusCalls;

    // 用户只改了 model，URL 仍是发起请求时的值：URL 应对齐到服务器快照，
    // 用户改过的 model 必须保留。
    ctx.chatCompletionSettings.custom_model = 'model-newer';
    globalThis.document.nativeInputs.custom_model_id.value = 'model-newer';
    syncGate.resolve();
    await settle();
    await settle();

    assert.equal(ctx.chatCompletionSettings.custom_url, 'https://third-party.example/v1');
    assert.equal(ctx.chatCompletionSettings.custom_model, 'model-newer');
    assert.equal(globalThis.document.nativeInputs.custom_api_url_text.value,
        'https://third-party.example/v1');
    assert.equal(globalThis.document.nativeInputs.custom_model_id.value, 'model-newer');
    assert.ok(statusCalls > statusCallsBefore, 'partial stale snapshot refreshes status');
});

test('restore prepare mismatch without release snapshot keeps newer memory settings', async () => {
    resetAll();
    if (mod.modelDialog.open) mod.modelDialog.close();
    queryFixtures.status = relayStatus(['responses']);
    ctx.chatCompletionSettings.chat_completion_source = 'custom';
    ctx.chatCompletionSettings.custom_url = RESPONSES_RELAY_BASE;
    ctx.chatCompletionSettings.custom_model = 'model-b';
    await mod.refreshStatus();
    await mod.refreshModels();
    await settle();
    const releaseGate = makeDeferred();
    queryFixtures.releaseDeferred = releaseGate.promise;
    queryFixtures.release = { cleared: true, pending_only: true };
    queryFixtures.applyHandler = (requested, count) => {
        if (count === 1) {
            return {
                status: 502,
                body: { error: { code: 'custom_source_write_failed', message: '写网关 key 失败' } },
            };
        }
        return {
            status: 200,
            body: {
                status: 'prepared',
                model: 'model-b',
                face: 'responses',
                base_url: RESPONSES_RELAY_BASE,
                attempt_id: requested.attempt_id,
                settings_snapshot: {
                    custom_url: 'https://third-party.example/v1',
                    custom_model: 'model-other',
                },
            },
        };
    };
    chooseModel('model-a');
    mod.modelDialogConfirm.click();
    await settle();
    await settle();
    assert.equal(orderLog.includes('/release-start'), true, 'restore cleanup is in flight');
    ctx.chatCompletionSettings.custom_url = 'https://newer.example/v1';
    ctx.chatCompletionSettings.custom_model = 'model-newer';
    globalThis.document.nativeInputs.custom_api_url_text.value = 'https://newer.example/v1';
    globalThis.document.nativeInputs.custom_model_id.value = 'model-newer';
    releaseGate.resolve();
    await settle();
    await settle();
    await settle();

    assert.equal(releaseCalls.length, 1);
    assert.equal(releaseCalls[0].pending_only, true);
    assert.equal(ctx.chatCompletionSettings.custom_url, 'https://newer.example/v1');
    assert.equal(ctx.chatCompletionSettings.custom_model, 'model-newer');
    assert.equal(globalThis.document.nativeInputs.custom_api_url_text.value, 'https://newer.example/v1');
    assert.equal(globalThis.document.nativeInputs.custom_model_id.value, 'model-newer');
});

test('login-invalid cleanup does not force-clear a third-party URL changed in flight', async () => {
    resetAll();
    if (mod.modelDialog.open) mod.modelDialog.close();
    queryFixtures.status = relayStatus(['responses']);
    queryFixtures.applyStatus = 409;
    queryFixtures.apply = {
        error: { code: 'not_connected', message: '登录已失效，请重新连接。' },
    };
    const releaseGate = makeDeferred();
    queryFixtures.releaseDeferred = releaseGate.promise;
    queryFixtures.release = {
        cleared: true,
        url_cleared: true,
        current_custom_url: RESPONSES_RELAY_BASE,
        current_custom_model: 'model-b',
    };
    ctx.chatCompletionSettings.chat_completion_source = 'custom';
    ctx.chatCompletionSettings.custom_url = 'https://api.apercus.ai/v1';
    ctx.chatCompletionSettings.custom_model = 'model-a';
    await mod.refreshStatus();
    await mod.refreshModels();
    await settle();
    chooseModel('model-b');
    mod.modelDialogConfirm.click();
    await settle();
    await settle();
    assert.equal(orderLog.includes('/release-start'), true, 'login-invalid cleanup is in flight');
    ctx.chatCompletionSettings.custom_url = 'https://third-party.example/v1';
    ctx.chatCompletionSettings.custom_model = 'model-user';
    globalThis.document.nativeInputs.custom_api_url_text.value = 'https://third-party.example/v1';
    globalThis.document.nativeInputs.custom_model_id.value = 'model-user';
    releaseGate.resolve();
    await settle();
    await settle();
    await settle();

    assert.equal(releaseCalls.length, 1);
    assert.equal(releaseCalls[0].attempt_id, applyCalls[0].attempt_id);
    assert.equal(ctx.chatCompletionSettings.custom_url, 'https://third-party.example/v1');
    assert.equal(ctx.chatCompletionSettings.custom_model, 'model-user');
    assert.equal(globalThis.document.nativeInputs.custom_api_url_text.value, 'https://third-party.example/v1');
    assert.equal(globalThis.document.nativeInputs.custom_model_id.value, 'model-user');
});

test('relay apply model drift during persist preserves the user model instead of restoring old snapshot', async () => {
    resetAll();
    if (mod.modelDialog.open) mod.modelDialog.close();
    queryFixtures.status = relayStatus(['responses']);
    queryFixtures.apply = {
        status: 'prepared',
        model: 'model-b',
        face: 'responses',
        base_url: RESPONSES_RELAY_BASE,
    };
    queryFixtures.release = {
        cleared: true,
        url_cleared: true,
        current_custom_url: '',
        current_custom_model: 'model-b',
    };
    await mod.refreshStatus();
    await mod.refreshModels();
    await settle();
    const gate = makeDeferred();
    queryFixtures.saveGate = gate.promise;
    chooseModel('model-b');
    mod.modelDialogConfirm.click();
    await settle();
    assert.ok(saveEvents.includes('save'), 'persist must be in flight');
    ctx.chatCompletionSettings.custom_model = 'model-user';
    globalThis.document.nativeInputs.custom_model_id.value = 'model-user';
    gate.resolve();
    await settle();
    await settle();
    await settle();

    assert.equal(applyCalls.length, 1);
    assert.equal(relaySyncCalls.length, 0, 'must not sync after model drift');
    assert.equal(releaseCalls.length, 1);
    assert.equal(releaseCalls[0].attempt_id, applyCalls[0].attempt_id);
    assert.equal(ctx.chatCompletionSettings.custom_url, '');
    assert.equal(ctx.chatCompletionSettings.custom_model, 'model-user');
    assert.equal(globalThis.document.nativeInputs.custom_model_id.value, 'model-user');
});

test('relay apply model drift during relay-sync preserves the user model', async () => {
    resetAll();
    if (mod.modelDialog.open) mod.modelDialog.close();
    queryFixtures.status = relayStatus(['responses']);
    queryFixtures.apply = {
        status: 'prepared',
        model: 'model-b',
        face: 'responses',
        base_url: RESPONSES_RELAY_BASE,
    };
    queryFixtures.release = {
        cleared: true,
        url_cleared: true,
        current_custom_url: '',
        current_custom_model: 'model-b',
    };
    await mod.refreshStatus();
    await mod.refreshModels();
    await settle();
    const gate = makeDeferred();
    queryFixtures.relaySyncDeferred = gate.promise;
    chooseModel('model-b');
    mod.modelDialogConfirm.click();
    await settle();
    assert.equal(applyCalls.length, 1);
    assert.equal(relaySyncCalls.length, 0, 'relay-sync is in flight');
    ctx.chatCompletionSettings.custom_model = 'model-user';
    globalThis.document.nativeInputs.custom_model_id.value = 'model-user';
    gate.resolve();
    await settle();
    await settle();
    await settle();

    assert.equal(relaySyncCalls.length, 1);
    assert.equal(releaseCalls.length, 1);
    assert.equal(releaseCalls[0].attempt_id, applyCalls[0].attempt_id);
    assert.equal(ctx.chatCompletionSettings.custom_url, '');
    assert.equal(ctx.chatCompletionSettings.custom_model, 'model-user');
    assert.equal(globalThis.document.nativeInputs.custom_model_id.value, 'model-user');
});

test('non-chat prepare response cannot overwrite settings changed after server snapshot read', async () => {
    resetAll();
    if (mod.modelDialog.open) mod.modelDialog.close();
    queryFixtures.status = relayStatus(['responses']);
    const gate = makeDeferred();
    queryFixtures.applyDeferred = gate.promise;
    queryFixtures.apply = {
        status: 'prepared',
        model: 'model-b',
        face: 'responses',
        base_url: RESPONSES_RELAY_BASE,
    };
    queryFixtures.applySettingsSnapshot = {
        custom_url: 'https://api.apercus.ai/v1',
        custom_model: 'model-a',
    };
    queryFixtures.release = {
        cleared: true,
        pending_only: true,
        current_custom_url: 'https://api.apercus.ai/v1',
        current_custom_model: 'model-a',
    };
    ctx.chatCompletionSettings.chat_completion_source = 'custom';
    ctx.chatCompletionSettings.custom_url = 'https://api.apercus.ai/v1';
    ctx.chatCompletionSettings.custom_model = 'model-a';
    await mod.refreshStatus();
    await mod.refreshModels();
    await settle();
    chooseModel('model-b');
    mod.modelDialogConfirm.click();
    await settle();
    assert.equal(applyCalls.length, 1);
    ctx.chatCompletionSettings.custom_url = 'https://newer.example/v1';
    ctx.chatCompletionSettings.custom_model = 'model-newer';
    globalThis.document.nativeInputs.custom_api_url_text.value = 'https://newer.example/v1';
    globalThis.document.nativeInputs.custom_model_id.value = 'model-newer';
    gate.resolve();
    await settle();
    await settle();
    await settle();

    assert.equal(applyCalls.length, 1);
    assert.equal(releaseCalls.length, 1);
    assert.equal(releaseCalls[0].pending_only, true);
    assert.equal(releaseCalls[0].attempt_id, applyCalls[0].attempt_id);
    assert.equal(relaySyncCalls.length, 0);
    assert.equal(ctx.chatCompletionSettings.custom_url, 'https://newer.example/v1');
    assert.equal(ctx.chatCompletionSettings.custom_model, 'model-newer');
    assert.equal(globalThis.document.nativeInputs.custom_api_url_text.value, 'https://newer.example/v1');
    assert.equal(globalThis.document.nativeInputs.custom_model_id.value, 'model-newer');
    assert.ok(lastToast('warning').message.includes('本页 Custom 设置'));
    assert.equal(lastToast('warning').message.includes('其他页面'), false);
});

test('login-invalid cleanup without safe snapshot does not force-clear current settings', async () => {
    resetAll();
    if (mod.modelDialog.open) mod.modelDialog.close();
    queryFixtures.status = relayStatus(['responses']);
    queryFixtures.applyStatus = 409;
    queryFixtures.apply = {
        error: { code: 'not_connected', message: '登录已失效，请重新连接。' },
    };
    queryFixtures.release = { cleared: true, url_cleared: true };
    ctx.chatCompletionSettings.chat_completion_source = 'custom';
    ctx.chatCompletionSettings.custom_url = 'https://third-party.example/v1?token=user';
    ctx.chatCompletionSettings.custom_model = 'model-user';
    await mod.refreshStatus();
    await mod.refreshModels();
    await settle();
    const savesBefore = saveCount;
    chooseModel('model-b');
    mod.modelDialogConfirm.click();
    await settle();
    await settle();

    assert.equal(releaseCalls.length, 1);
    assert.equal(releaseCalls[0].attempt_id, applyCalls[0].attempt_id);
    assert.equal(ctx.chatCompletionSettings.custom_url, 'https://third-party.example/v1?token=user');
    assert.equal(ctx.chatCompletionSettings.custom_model, 'model-user');
    assert.equal(saveCount, savesBefore, 'must not persist over an unknown disk URL');
    assert.ok(lastToast('error').message.includes('已保留当前 Custom 设置'));
});

test('non-chat prepare snapshot mismatch does not fall back to full cleanup on pending_clear_failed', async () => {
    resetAll();
    if (mod.modelDialog.open) mod.modelDialog.close();
    queryFixtures.status = relayStatus(['responses']);
    queryFixtures.apply = {
        status: 'prepared',
        model: 'model-b',
        face: 'responses',
        base_url: RESPONSES_RELAY_BASE,
    };
    queryFixtures.applySettingsSnapshot = { custom_url: '', custom_model: 'model-other' };
    queryFixtures.releaseQueue = [
        { status: 200, body: { cleared: false, reason: 'pending_clear_failed' } },
        {
            status: 200,
            body: {
                cleared: true,
                current_custom_url: '',
                current_custom_model: 'model-latest',
            },
        },
    ];
    ctx.chatCompletionSettings.chat_completion_source = 'custom';
    ctx.chatCompletionSettings.custom_url = 'https://api.apercus.ai/v1';
    ctx.chatCompletionSettings.custom_model = 'model-a';
    await mod.refreshStatus();
    await mod.refreshModels();
    await settle();
    chooseModel('model-b');
    mod.modelDialogConfirm.click();
    await settle();
    await settle();

    assert.equal(applyCalls.length, 1);
    assert.equal(releaseCalls.length, 1, 'transient pending failure must not trigger full cleanup');
    assert.equal(releaseCalls[0].pending_only, true);
    assert.equal(releaseCalls[0].attempt_id, applyCalls[0].attempt_id);
    assert.equal(relaySyncCalls.length, 0);
    assert.equal(ctx.chatCompletionSettings.custom_url, 'https://api.apercus.ai/v1');
    assert.equal(ctx.chatCompletionSettings.custom_model, 'model-a');
    assert.ok(lastToast('error').message.includes('pending 清理未确认'));
});

test('login-invalid cleanup failure preserves settings changed in flight', async () => {
    resetAll();
    if (mod.modelDialog.open) mod.modelDialog.close();
    queryFixtures.status = relayStatus(['responses']);
    const gate = makeDeferred();
    queryFixtures.applyDeferred = gate.promise;
    queryFixtures.applyStatus = 409;
    queryFixtures.apply = {
        error: { code: 'not_connected', message: '登录已失效，请重新连接。' },
    };
    queryFixtures.release = { cleared: false };
    ctx.chatCompletionSettings.chat_completion_source = 'custom';
    ctx.chatCompletionSettings.custom_url = 'https://api.apercus.ai/v1';
    ctx.chatCompletionSettings.custom_model = 'model-a';
    await mod.refreshStatus();
    await mod.refreshModels();
    await settle();
    const savesBefore = saveCount;
    chooseModel('model-b');
    mod.modelDialogConfirm.click();
    await settle();
    assert.equal(applyCalls.length, 1);
    ctx.chatCompletionSettings.custom_url = 'https://third-party.example/v1';
    ctx.chatCompletionSettings.custom_model = 'model-user';
    globalThis.document.nativeInputs.custom_api_url_text.value = 'https://third-party.example/v1';
    globalThis.document.nativeInputs.custom_model_id.value = 'model-user';
    gate.resolve();
    await settle();
    await settle();
    await settle();

    assert.equal(releaseCalls.length, 1);
    assert.equal(releaseCalls[0].attempt_id, applyCalls[0].attempt_id);
    assert.equal(ctx.chatCompletionSettings.custom_url, 'https://third-party.example/v1');
    assert.equal(ctx.chatCompletionSettings.custom_model, 'model-user');
    assert.equal(saveCount, savesBefore, 'must not persist over settings changed in flight');
    assert.ok(lastToast('error').message.includes('已保留当前 Custom 设置'));
});

test('login-invalid cleanup reports unconfirmed when clearing settings fails to save', async () => {
    resetAll();
    if (mod.modelDialog.open) mod.modelDialog.close();
    queryFixtures.status = relayStatus(['responses']);
    queryFixtures.applyStatus = 409;
    queryFixtures.apply = {
        error: { code: 'not_connected', message: '登录已失效，请重新连接。' },
    };
    queryFixtures.release = {
        cleared: true,
        url_cleared: true,
        current_custom_url: 'https://api.apercus.ai/v1',
        current_custom_model: 'model-a',
    };
    ctx.chatCompletionSettings.chat_completion_source = 'custom';
    ctx.chatCompletionSettings.custom_url = 'https://api.apercus.ai/v1';
    ctx.chatCompletionSettings.custom_model = 'model-a';
    await mod.refreshStatus();
    await mod.refreshModels();
    await settle();
    saveFail = true;
    chooseModel('model-b');
    mod.modelDialogConfirm.click();
    await settle();
    await settle();

    const errorToast = lastToast('error');
    assert.ok(errorToast.message.includes('未确认落盘'));
    assert.equal(errorToast.message.includes('已清空'), false);
});


test('relay restore after release preserves a model changed while release is in flight', async () => {
    resetAll();
    if (mod.modelDialog.open) mod.modelDialog.close();
    queryFixtures.status = relayStatus(['responses']);
    ctx.chatCompletionSettings.chat_completion_source = 'custom';
    ctx.chatCompletionSettings.custom_url = RESPONSES_RELAY_BASE;
    ctx.chatCompletionSettings.custom_model = 'model-b';
    await mod.refreshStatus();
    await mod.refreshModels();
    await settle();
    const releaseGate = makeDeferred();
    queryFixtures.releaseDeferred = releaseGate.promise;
    queryFixtures.release = { cleared: true };
    relaySyncCalls.length = 0;
    queryFixtures.applyHandler = (requested, count) => {
        if (count === 1) {
            assert.equal(requested.model, 'model-a');
            return {
                status: 200,
                body: {
                    status: 'prepared',
                    model: 'model-a',
                    face: 'responses',
                    base_url: RESPONSES_RELAY_BASE,
                    attempt_id: requested.attempt_id,
                },
            };
        }
        assert.equal(requested.model, 'model-b');
        return {
            status: 200,
            body: {
                status: 'prepared',
                model: 'model-b',
                face: 'responses',
                base_url: RESPONSES_RELAY_BASE,
                attempt_id: requested.attempt_id,
            },
        };
    };
    chooseModel('model-a');
    mod.modelDialogConfirm.click();
    await settle();
    assert.equal(orderLog.includes('/release-start'), true, 'restore cleanup is in flight');
    ctx.chatCompletionSettings.custom_model = 'model-c';
    globalThis.document.nativeInputs.custom_model_id.value = 'model-c';
    releaseGate.resolve();
    await settle();
    await settle();
    await settle();

    assert.equal(releaseCalls.length, 2);
    assert.equal(releaseCalls[0].attempt_id, applyCalls[0].attempt_id);
    assert.equal(releaseCalls[1].pending_only, true);
    assert.equal(relaySyncCalls.length, 0, 'must not sync stale restore over newer model');
    assert.equal(ctx.chatCompletionSettings.custom_model, 'model-c');
});

test('restore prepare mismatch cleanup failure reports cleanup failure instead of settings drift', async () => {
    resetAll();
    if (mod.modelDialog.open) mod.modelDialog.close();
    queryFixtures.status = relayStatus(['responses']);
    queryFixtures.applyHandler = (requested, count) => {
        if (count === 1) {
            assert.equal(requested.model, 'model-a');
            return {
                status: 502,
                body: { error: { code: 'custom_source_write_failed', message: '写网关 key 失败' } },
            };
        }
        assert.equal(requested.model, 'model-b');
        return {
            status: 200,
            body: {
                status: 'prepared',
                model: 'model-b',
                face: 'responses',
                base_url: RESPONSES_RELAY_BASE,
                attempt_id: requested.attempt_id,
                settings_snapshot: {
                    custom_url: '',
                    custom_model: 'model-other',
                },
            },
        };
    };
    queryFixtures.release = { cleared: false, reason: 'pending_clear_failed' };
    ctx.chatCompletionSettings.chat_completion_source = 'custom';
    ctx.chatCompletionSettings.custom_url = RESPONSES_RELAY_BASE;
    ctx.chatCompletionSettings.custom_model = 'model-b';
    await mod.refreshStatus();
    await mod.refreshModels();
    await settle();
    relaySyncCalls.length = 0;
    chooseModel('model-a');
    mod.modelDialogConfirm.click();
    await settle();
    await settle();
    await settle();

    assert.equal(applyCalls.length, 2);
    assert.equal(releaseCalls.length, 1);
    assert.equal(releaseCalls[0].pending_only, true);
    assert.equal(relaySyncCalls.length, 0);
    const toast = lastToast('error');
    assert.ok(toast.message.includes('清理未确认'));
    assert.equal(toast.message.includes('其他页面已修改'), false);
});


test('restore prepare settings_changed applies server snapshot instead of clearing stale URL', async () => {
    resetAll();
    if (mod.modelDialog.open) mod.modelDialog.close();
    queryFixtures.status = relayStatus(['responses']);
    queryFixtures.applyHandler = (requested, count) => {
        if (count === 1) {
            assert.equal(requested.model, 'model-a');
            return {
                status: 502,
                body: { error: { code: 'custom_source_write_failed', message: '写网关 key 失败' } },
            };
        }
        assert.equal(requested.model, 'model-b');
        return {
            status: 422,
            body: {
                error: {
                    code: 'invalid_request',
                    message: 'Custom 设置已变更',
                    settings_changed: true,
                    current_custom_url: 'https://third-party.example/v1',
                    current_custom_model: 'model-other',
                },
            },
        };
    };
    queryFixtures.release = { cleared: false, reason: 'superseded' };
    ctx.chatCompletionSettings.chat_completion_source = 'custom';
    ctx.chatCompletionSettings.custom_url = RESPONSES_RELAY_BASE;
    ctx.chatCompletionSettings.custom_model = 'model-b';
    await mod.refreshStatus();
    await mod.refreshModels();
    await settle();
    relaySyncCalls.length = 0;
    chooseModel('model-a');
    mod.modelDialogConfirm.click();
    await settle();
    await settle();
    await settle();

    assert.equal(applyCalls.length, 2);
    assert.equal(releaseCalls.length, 0, 'server already cleaned pending/tombstoned attempt');
    assert.equal(relaySyncCalls.length, 0);
    assert.equal(ctx.chatCompletionSettings.custom_url, 'https://third-party.example/v1');
    assert.equal(ctx.chatCompletionSettings.custom_model, 'model-other');
    assert.equal(globalThis.document.nativeInputs.custom_api_url_text.value, 'https://third-party.example/v1');
    assert.equal(globalThis.document.nativeInputs.custom_model_id.value, 'model-other');
    assert.ok(lastToast('error').message.includes('其他页面已修改 Custom 设置'));
});


test('cleanupAndRestoreSnapshot preserves cleanupFailed when restore mismatch pending cleanup fails', async () => {
    resetAll();
    if (mod.modelDialog.open) mod.modelDialog.close();
    queryFixtures.status = relayStatus(['responses']);
    queryFixtures.applyHandler = (requested, count) => {
        if (count === 1) {
            assert.equal(requested.model, 'model-b');
            return {
                status: 502,
                body: { error: { code: 'custom_source_write_partial', message: '写结果未知' } },
            };
        }
        assert.equal(requested.model, 'model-b');
        return {
            status: 200,
            body: {
                status: 'prepared',
                model: 'model-b',
                face: 'responses',
                base_url: RESPONSES_RELAY_BASE,
                attempt_id: requested.attempt_id,
                settings_snapshot: {
                    custom_url: '',
                    custom_model: 'model-other',
                },
            },
        };
    };
    queryFixtures.releaseQueue = [
        { status: 200, body: { cleared: true } },
        { status: 200, body: { cleared: false, reason: 'pending_clear_failed' } },
    ];
    ctx.chatCompletionSettings.chat_completion_source = 'custom';
    ctx.chatCompletionSettings.custom_url = RESPONSES_RELAY_BASE;
    ctx.chatCompletionSettings.custom_model = 'model-b';
    await mod.refreshStatus();
    await mod.refreshModels();
    await settle();
    relaySyncCalls.length = 0;
    chooseModel('model-b');
    mod.modelDialogConfirm.click();
    await settle();
    await settle();
    await settle();

    assert.equal(applyCalls.length, 2);
    assert.equal(releaseCalls.length, 2);
    assert.equal(releaseCalls[1].pending_only, true);
    const toast = lastToast('error');
    assert.ok(toast.message.includes('清理未确认'));
});

test('non-chat prepare settings_changed partial retries pending_only without deleting active relay', async () => {
    resetAll();
    if (mod.modelDialog.open) mod.modelDialog.close();
    queryFixtures.status = relayStatus(['responses']);
    queryFixtures.applyHandler = (requested, count) => {
        assert.equal(count, 1);
        assert.equal(requested.model, 'model-b');
        return {
            status: 502,
            body: {
                error: {
                    code: 'custom_source_write_partial',
                    message: 'pending 清理未确认',
                    settings_changed: true,
                    current_custom_url: 'https://third-party.example/v1',
                    current_custom_model: 'model-other',
                },
            },
        };
    };
    queryFixtures.release = { cleared: true, pending_only: true };
    ctx.chatCompletionSettings.chat_completion_source = 'custom';
    ctx.chatCompletionSettings.custom_url = RESPONSES_RELAY_BASE;
    ctx.chatCompletionSettings.custom_model = 'model-b';
    await mod.refreshStatus();
    await mod.refreshModels();
    await settle();
    relaySyncCalls.length = 0;
    chooseModel('model-b');
    mod.modelDialogConfirm.click();
    await settle();
    await settle();

    assert.equal(applyCalls.length, 1);
    assert.equal(releaseCalls.length, 1);
    assert.equal(releaseCalls[0].pending_only, true);
    assert.equal(releaseCalls[0].attempt_id, applyCalls[0].attempt_id);
    assert.equal(ctx.chatCompletionSettings.custom_url, 'https://third-party.example/v1');
    assert.equal(ctx.chatCompletionSettings.custom_model, 'model-other');
    assert.ok(lastToast('warning').message.includes('Custom 设置已变更'));
});

test('non-chat prepare settings_changed active cleanup failure retries full cleanup', async () => {
    resetAll();
    if (mod.modelDialog.open) mod.modelDialog.close();
    queryFixtures.status = relayStatus(['responses']);
    queryFixtures.applyHandler = () => ({
        status: 502,
        body: {
            error: {
                code: 'custom_source_write_partial',
                message: 'active 清理失败',
                settings_changed: true,
                active_cleanup_failed: true,
                current_custom_url: 'https://third-party.example/v1',
                current_custom_model: 'model-other',
            },
        },
    });
    queryFixtures.release = {
        cleared: true,
        url_cleared: false,
        current_custom_url: 'https://third-party.example/v1',
        current_custom_model: 'model-other',
    };
    ctx.chatCompletionSettings.chat_completion_source = 'custom';
    ctx.chatCompletionSettings.custom_url = RESPONSES_RELAY_BASE;
    ctx.chatCompletionSettings.custom_model = 'model-b';
    await mod.refreshStatus();
    await mod.refreshModels();
    await settle();
    relaySyncCalls.length = 0;
    chooseModel('model-b');
    mod.modelDialogConfirm.click();
    await settle();
    await settle();

    assert.equal(releaseCalls.length, 1);
    assert.equal(releaseCalls[0].pending_only, undefined);
    assert.equal(releaseCalls[0].attempt_id, undefined);
    assert.equal(ctx.chatCompletionSettings.custom_url, 'https://third-party.example/v1');
    assert.equal(ctx.chatCompletionSettings.custom_model, 'model-other');
    assert.ok(lastToast('warning').message.includes('已重试清理'));
});


test('relay restore sync binding_changed does not persist an empty URL over newer settings', async () => {
    resetAll();
    if (mod.modelDialog.open) mod.modelDialog.close();
    queryFixtures.status = relayStatus(['responses']);
    queryFixtures.applyHandler = (requested, count) => {
        if (count === 1) {
            assert.equal(requested.model, 'model-a');
            return {
                status: 502,
                body: { error: { code: 'custom_source_write_failed', message: '写网关 key 失败' } },
            };
        }
        assert.equal(requested.model, 'model-b');
        return {
            status: 200,
            body: {
                status: 'prepared',
                model: 'model-b',
                face: 'responses',
                base_url: RESPONSES_RELAY_BASE,
                attempt_id: requested.attempt_id,
                settings_snapshot: {
                    custom_url: 'https://api.apercus.ai/v1',
                    custom_model: 'model-a',
                },
            },
        };
    };
    queryFixtures.release = { cleared: false, reason: 'superseded' };
    ctx.chatCompletionSettings.chat_completion_source = 'custom';
    ctx.chatCompletionSettings.custom_url = RESPONSES_RELAY_BASE;
    ctx.chatCompletionSettings.custom_model = 'model-b';
    await mod.refreshStatus();
    await mod.refreshModels();
    await settle();
    relaySyncCalls.length = 0;
    queryFixtures.relaySyncStatus = 409;
    queryFixtures.relaySync = {
        error: {
            code: 'not_connected',
            message: '登录状态已变更，本次操作已取消，请重试。',
            binding_changed: true,
            current_custom_url: 'https://third-party.example/v1',
            current_custom_model: 'model-other',
        },
    };
    chooseModel('model-a');
    mod.modelDialogConfirm.click();
    await settle();
    await settle();
    await settle();

    assert.equal(applyCalls.length, 2);
    assert.equal(relaySyncCalls.length, 1);
    assert.equal(releaseCalls.length, 1);
    assert.equal(ctx.chatCompletionSettings.custom_url, 'https://third-party.example/v1');
    assert.equal(ctx.chatCompletionSettings.custom_model, 'model-other');
    assert.equal(globalThis.document.nativeInputs.custom_api_url_text.value, 'https://third-party.example/v1');
    assert.equal(globalThis.document.nativeInputs.custom_model_id.value, 'model-other');
    assert.ok(lastToast('error').message.includes('其他页面已修改 Custom 设置'));
});

test('relay restore prepare binding_changed aligns server snapshot instead of clearing stale URL', async () => {
    resetAll();
    if (mod.modelDialog.open) mod.modelDialog.close();
    queryFixtures.status = relayStatus(['responses']);
    queryFixtures.applyHandler = (requested, count) => {
        if (count === 1) {
            assert.equal(requested.model, 'model-a');
            return {
                status: 502,
                body: { error: { code: 'custom_source_write_failed', message: '写网关 key 失败' } },
            };
        }
        assert.equal(requested.model, 'model-b');
        return {
            status: 409,
            body: {
                error: {
                    code: 'not_connected',
                    message: '登录状态已变更，本次操作已取消，请重试。',
                    binding_changed: true,
                    current_custom_url: 'https://third-party.example/v1',
                    current_custom_model: 'model-other',
                },
            },
        };
    };
    ctx.chatCompletionSettings.chat_completion_source = 'custom';
    ctx.chatCompletionSettings.custom_url = RESPONSES_RELAY_BASE;
    ctx.chatCompletionSettings.custom_model = 'model-b';
    await mod.refreshStatus();
    await mod.refreshModels();
    await settle();
    relaySyncCalls.length = 0;
    chooseModel('model-a');
    mod.modelDialogConfirm.click();
    await settle();
    await settle();
    await settle();

    assert.equal(applyCalls.length, 2);
    assert.equal(releaseCalls.length, 0);
    assert.equal(relaySyncCalls.length, 0);
    assert.equal(ctx.chatCompletionSettings.custom_url, 'https://third-party.example/v1');
    assert.equal(ctx.chatCompletionSettings.custom_model, 'model-other');
    assert.equal(globalThis.document.nativeInputs.custom_api_url_text.value, 'https://third-party.example/v1');
    assert.equal(globalThis.document.nativeInputs.custom_model_id.value, 'model-other');
});


test('relay restore sync success without safe release snapshot treats disk as drifted and keeps settings', async () => {
    resetAll();
    if (mod.modelDialog.open) mod.modelDialog.close();
    queryFixtures.status = relayStatus(['responses']);
    queryFixtures.applyHandler = (requested, count) => {
        if (count === 1) {
            assert.equal(requested.model, 'model-a');
            return {
                status: 502,
                body: { error: { code: 'custom_source_write_failed', message: '写网关 key 失败' } },
            };
        }
        assert.equal(requested.model, 'model-b');
        return {
            status: 200,
            body: {
                status: 'prepared',
                model: 'model-b',
                face: 'responses',
                base_url: RESPONSES_RELAY_BASE,
                attempt_id: requested.attempt_id,
                settings_snapshot: {
                    custom_url: 'https://api.apercus.ai/v1',
                    custom_model: 'model-a',
                },
            },
        };
    };
    queryFixtures.release = { cleared: true, url_cleared: true };
    ctx.chatCompletionSettings.chat_completion_source = 'custom';
    ctx.chatCompletionSettings.custom_url = RESPONSES_RELAY_BASE;
    ctx.chatCompletionSettings.custom_model = 'model-b';
    await mod.refreshStatus();
    await mod.refreshModels();
    await settle();
    relaySyncCalls.length = 0;
    queryFixtures.relaySyncStatus = 502;
    queryFixtures.relaySync = { error: { code: 'upstream_unavailable', message: 'sync failed' } };
    chooseModel('model-a');
    mod.modelDialogConfirm.click();
    await settle();
    await settle();
    await settle();

    assert.equal(applyCalls.length, 2);
    assert.equal(relaySyncCalls.length, 1);
    assert.equal(ctx.chatCompletionSettings.custom_url, RESPONSES_RELAY_BASE);
    assert.equal(ctx.chatCompletionSettings.custom_model, 'model-b');
    assert.ok(lastToast('error').message.includes('其他页面已修改 Custom 设置'));
});

test('chat apply binding_changed aligns the server settings snapshot', async () => {
    resetAll();
    queryFixtures.status = relayStatus(['responses']);
    queryFixtures.applyStatus = 409;
    queryFixtures.apply = {
        error: {
            code: 'not_connected',
            message: '登录状态已变更，本次操作已取消，请重试。',
            binding_changed: true,
            current_custom_url: 'https://third-party.example/v1',
            current_custom_model: 'model-other',
        },
    };
    ctx.chatCompletionSettings.chat_completion_source = 'custom';
    ctx.chatCompletionSettings.custom_url = RESPONSES_RELAY_BASE;
    ctx.chatCompletionSettings.custom_model = 'model-b';
    await mod.refreshStatus();
    await mod.refreshModels();
    await settle();
    chooseModel('model-a');
    mod.modelDialogConfirm.click();
    await settle();

    assert.equal(applyCalls.length, 1);
    assert.equal(ctx.chatCompletionSettings.custom_url, 'https://third-party.example/v1');
    assert.equal(ctx.chatCompletionSettings.custom_model, 'model-other');
    assert.equal(globalThis.document.nativeInputs.custom_api_url_text.value, 'https://third-party.example/v1');
    assert.equal(globalThis.document.nativeInputs.custom_model_id.value, 'model-other');
    assert.ok(lastToast('error').message.includes('登录或绑定状态已变更'));
});

test('relay prepare binding_changed aligns the server settings snapshot', async () => {
    resetAll();
    if (mod.modelDialog.open) mod.modelDialog.close();
    queryFixtures.status = relayStatus(['responses']);
    queryFixtures.applyStatus = 409;
    queryFixtures.apply = {
        error: {
            code: 'not_connected',
            message: '登录状态已变更，本次操作已取消，请重试。',
            binding_changed: true,
            current_custom_url: 'https://third-party.example/v1',
            current_custom_model: 'model-other',
        },
    };
    ctx.chatCompletionSettings.chat_completion_source = 'custom';
    ctx.chatCompletionSettings.custom_url = RESPONSES_RELAY_BASE;
    ctx.chatCompletionSettings.custom_model = 'model-b';
    await mod.refreshStatus();
    await mod.refreshModels();
    await settle();
    chooseModel('model-b');
    mod.modelDialogConfirm.click();
    await settle();

    assert.equal(applyCalls.length, 1);
    assert.equal(ctx.chatCompletionSettings.custom_url, 'https://third-party.example/v1');
    assert.equal(ctx.chatCompletionSettings.custom_model, 'model-other');
    assert.equal(globalThis.document.nativeInputs.custom_api_url_text.value, 'https://third-party.example/v1');
    assert.equal(globalThis.document.nativeInputs.custom_model_id.value, 'model-other');
    assert.ok(lastToast('error').message.includes('登录或绑定状态已变更'));
});

test('relay cleanupAndRestoreSnapshot aligns memory when preset owns the same relay URL', async () => {
    resetAll();
    if (mod.modelDialog.open) mod.modelDialog.close();
    queryFixtures.status = relayStatus(['responses']);
    queryFixtures.apply = {
        status: 'prepared',
        model: 'model-b',
        face: 'responses',
        base_url: RESPONSES_RELAY_BASE,
    };
    queryFixtures.release = {
        cleared: true,
        url_cleared: true,
        current_custom_url: '',
        current_custom_model: 'model-b',
    };
    const applyGate = makeDeferred();
    queryFixtures.applyDeferred = applyGate.promise;
    ctx.chatCompletionSettings.chat_completion_source = 'custom';
    ctx.chatCompletionSettings.custom_url = RESPONSES_RELAY_BASE;
    ctx.chatCompletionSettings.custom_model = 'model-b';
    await mod.refreshStatus();
    await mod.refreshModels();
    await settle();
    chooseModel('model-b');
    mod.modelDialogConfirm.click();
    await settle();
    assert.equal(applyCalls.length, 1);

    const listeners = ctx._listeners.oai_preset_changed_before || [];
    assert.ok(listeners.length >= 1);
    listeners[0]({
        preset: { custom_url: RESPONSES_RELAY_BASE },
        settings: { bind_preset_to_connection: true },
        settingsToUpdate: { custom_url: ['#custom_api_url_text', 'custom_url', false, true] },
        presetName: 'Preset Same Relay',
    });
    applyGate.resolve();
    await settle();
    await settle();
    await settle();

    assert.equal(releaseCalls.length, 1);
    assert.equal(ctx.chatCompletionSettings.custom_url, '',
        'memory must align with server-cleared URL');
    assert.equal(ctx.chatCompletionSettings.custom_model, 'model-b');
    assert.equal(globalThis.document.nativeInputs.custom_api_url_text.value, '');
});

test('relay cancel during persist aligns memory when preset owns the same relay URL', async () => {
    resetAll();
    if (mod.modelDialog.open) mod.modelDialog.close();
    queryFixtures.status = relayStatus(['responses']);
    queryFixtures.apply = {
        status: 'prepared',
        model: 'model-b',
        face: 'responses',
        base_url: RESPONSES_RELAY_BASE,
    };
    queryFixtures.release = {
        cleared: true,
        url_cleared: true,
        current_custom_url: '',
        current_custom_model: 'model-b',
    };
    const saveGate = makeDeferred();
    queryFixtures.saveGate = saveGate.promise;
    ctx.chatCompletionSettings.chat_completion_source = 'custom';
    ctx.chatCompletionSettings.custom_url = RESPONSES_RELAY_BASE;
    ctx.chatCompletionSettings.custom_model = 'model-b';
    await mod.refreshStatus();
    await mod.refreshModels();
    await settle();
    chooseModel('model-b');
    mod.modelDialogConfirm.click();
    await settle();
    assert.equal(applyCalls.length, 1);

    const listeners = ctx._listeners.oai_preset_changed_before || [];
    assert.ok(listeners.length >= 1);
    listeners[0]({
        preset: { custom_url: RESPONSES_RELAY_BASE },
        settings: { bind_preset_to_connection: true },
        settingsToUpdate: { custom_url: ['#custom_api_url_text', 'custom_url', false, true] },
        presetName: 'Preset Same Relay Persist',
    });
    saveGate.resolve();
    await settle();
    await settle();
    await settle();

    assert.equal(releaseCalls.length, 1);
    assert.equal(ctx.chatCompletionSettings.custom_url, '',
        'memory must align with server-cleared URL after early release');
    assert.equal(ctx.chatCompletionSettings.custom_model, 'model-b');
});

test('relay release with url_cleared true detects model drift and preserves the new model', async () => {
    resetAll();
    if (mod.modelDialog.open) mod.modelDialog.close();
    queryFixtures.status = relayStatus(['responses']);
    queryFixtures.apply = {
        status: 502,
        error: { code: 'custom_source_write_partial', message: '写结果未知' },
    };
    const releaseGate = makeDeferred();
    queryFixtures.releaseDeferred = releaseGate.promise;
    queryFixtures.release = {
        cleared: true,
        url_cleared: true,
        current_custom_url: '',
        current_custom_model: 'model-c',
    };
    ctx.chatCompletionSettings.chat_completion_source = 'custom';
    ctx.chatCompletionSettings.custom_url = RESPONSES_RELAY_BASE;
    ctx.chatCompletionSettings.custom_model = 'model-b';
    await mod.refreshStatus();
    await mod.refreshModels();
    await settle();
    chooseModel('model-b');
    mod.modelDialogConfirm.click();
    await settle();
    await settle();
    assert.equal(orderLog.includes('/release-start'), true, 'cleanup release is in flight');

    ctx.chatCompletionSettings.custom_model = 'model-c';
    releaseGate.resolve();
    await settle();
    await settle();
    await settle();

    assert.equal(applyCalls.length, 1);
    assert.equal(releaseCalls.length, 1);
    assert.equal(ctx.chatCompletionSettings.custom_url, '');
    assert.equal(ctx.chatCompletionSettings.custom_model, 'model-c',
        'old snapshot model-b must not overwrite the model changed during release');
    assert.equal(globalThis.document.nativeInputs.custom_model_id.value, 'model-c');
});

test('login-invalid cleanup preserves a newer plugin config persisted during release', async () => {
    resetAll();
    if (mod.modelDialog.open) mod.modelDialog.close();
    queryFixtures.status = relayStatus(['responses']);
    queryFixtures.applyStatus = 409;
    queryFixtures.apply = {
        error: { code: 'not_connected', message: '登录已失效，请重新连接。' },
    };
    const releaseGate = makeDeferred();
    queryFixtures.releaseDeferred = releaseGate.promise;
    queryFixtures.release = {
        cleared: true,
        url_cleared: true,
        current_custom_url: 'https://api.apercus.ai/v1',
        current_custom_model: 'model-new',
    };
    ctx.chatCompletionSettings.chat_completion_source = 'custom';
    ctx.chatCompletionSettings.custom_url = RESPONSES_RELAY_BASE;
    ctx.chatCompletionSettings.custom_model = 'model-b';
    await mod.refreshStatus();
    await mod.refreshModels();
    await settle();
    const savesBefore = saveCount;
    chooseModel('model-b');
    mod.modelDialogConfirm.click();
    await settle();
    await settle();
    assert.equal(orderLog.includes('/release-start'), true, 'login-invalid cleanup is in flight');

    ctx.chatCompletionSettings.custom_url = 'https://api.apercus.ai/v1';
    ctx.chatCompletionSettings.custom_model = 'model-new';
    globalThis.document.nativeInputs.custom_api_url_text.value = 'https://api.apercus.ai/v1';
    globalThis.document.nativeInputs.custom_model_id.value = 'model-new';
    releaseGate.resolve();
    await settle();
    await settle();
    await settle();

    assert.equal(releaseCalls.length, 1);
    assert.equal(releaseCalls[0].attempt_id, applyCalls[0].attempt_id);
    assert.equal(ctx.chatCompletionSettings.custom_url, 'https://api.apercus.ai/v1');
    assert.equal(ctx.chatCompletionSettings.custom_model, 'model-new');
    assert.equal(saveCount, savesBefore, 'newer plugin config must not be force-cleared and persisted');
    assert.ok(lastToast('error').message.includes('已保留当前 Custom 设置'));
});

test('login-invalid cleanup failure preserves an unchanged third-party URL', async () => {
    resetAll();
    if (mod.modelDialog.open) mod.modelDialog.close();
    queryFixtures.status = relayStatus(['responses']);
    queryFixtures.applyStatus = 409;
    queryFixtures.apply = {
        error: { code: 'not_connected', message: '登录已失效，请重新连接。' },
    };
    queryFixtures.release = { cleared: false };
    ctx.chatCompletionSettings.chat_completion_source = 'custom';
    ctx.chatCompletionSettings.custom_url = 'https://third-party.example/v1';
    ctx.chatCompletionSettings.custom_model = 'model-user';
    await mod.refreshStatus();
    await mod.refreshModels();
    await settle();
    const savesBefore = saveCount;
    chooseModel('model-b');
    mod.modelDialogConfirm.click();
    await settle();
    await settle();

    assert.equal(releaseCalls.length, 1);
    assert.equal(ctx.chatCompletionSettings.custom_url, 'https://third-party.example/v1');
    assert.equal(ctx.chatCompletionSettings.custom_model, 'model-user');
    assert.equal(saveCount, savesBefore);
    assert.ok(lastToast('error').message.includes('已保留当前 Custom 设置'));
});

test('relay restoration failure without preset change reports restoration failure', async () => {
    resetAll();
    if (mod.modelDialog.open) mod.modelDialog.close();
    queryFixtures.status = relayStatus(['responses']);
    queryFixtures.applyHandler = (requested, count) => {
        if (count === 1) {
            return {
                status: 200,
                body: {
                    status: 'prepared',
                    model: 'model-b',
                    face: 'responses',
                    base_url: RESPONSES_RELAY_BASE,
                    attempt_id: requested.attempt_id,
                },
            };
        }
        return { status: 500, body: { error: { code: 'upstream_unavailable', message: 'failed' } } };
    };
    queryFixtures.release = {
        cleared: true,
        url_cleared: true,
        current_custom_url: '',
        current_custom_model: 'model-b',
    };
    const saveGate = makeDeferred();
    queryFixtures.saveGate = saveGate.promise;
    ctx.chatCompletionSettings.chat_completion_source = 'custom';
    ctx.chatCompletionSettings.custom_url = RESPONSES_RELAY_BASE;
    ctx.chatCompletionSettings.custom_model = 'model-b';
    await mod.refreshStatus();
    await mod.refreshModels();
    await settle();
    chooseModel('model-b');
    mod.modelDialogConfirm.click();
    await settle();
    assert.equal(applyCalls.length, 1);
    mod.modelDialogCancel.click();
    saveGate.resolve();
    await settle();
    await settle();
    await settle();
    await settle();

    assert.equal(applyCalls.length, 2);
    const toast = lastToast('warning');
    assert.ok(toast);
    assert.equal(toast.message.includes('期间预设已变更'), false,
        'restoration failure must not be reported as a preset change');
    assert.ok(toast.message.includes('原 Custom 设置未能恢复'));
});
