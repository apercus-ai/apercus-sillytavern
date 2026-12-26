'use strict';

const { before, test } = require('node:test');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const path = require('node:path');

let C;
let LOCAL;

before(async () => {
    C = await import(pathToFileURL(path.join(__dirname, '..', 'ui', 'token', 'context-meter.mjs')).href);
    const M = await import(pathToFileURL(path.join(__dirname, '..', 'ui', 'token', 'model-assets.mjs')).href);
    LOCAL = M.LOCAL_TOKENIZER;
});

function fakeCounter() {
    const calls = [];
    return {
        calls,
        tokenizer: LOCAL,
        async countTexts(texts) {
            calls.push(texts.slice());
            return texts.map((text) => {
                const stripped = String(text);
                return stripped.length === 0 ? 0 : Math.max(1, Math.ceil(stripped.length / 4));
            });
        },
    };
}

function createFakeTimers() {
    let time = 0;
    let nextId = 1;
    const tasks = new Map();
    return {
        now: () => time,
        timers: {
            setTimeout(fn, delay) {
                const id = nextId;
                nextId += 1;
                tasks.set(id, { id, at: time + Math.max(0, delay), fn });
                return id;
            },
            clearTimeout(id) {
                tasks.delete(id);
            },
        },
        advance(ms) {
            const target = time + ms;
            for (;;) {
                let selected = null;
                for (const task of tasks.values()) {
                    if (task.at > target) continue;
                    if (!selected || task.at < selected.at || (task.at === selected.at && task.id < selected.id)) {
                        selected = task;
                    }
                }
                if (!selected) break;
                tasks.delete(selected.id);
                time = selected.at;
                selected.fn();
            }
            time = target;
        },
        pending: () => tasks.size,
    };
}

async function settle() {
    for (let index = 0; index < 20; index += 1) await new Promise((resolve) => setImmediate(resolve));
}

function identity(overrides) {
    return {
        chatId: 'chat-1',
        modelId: 'gpt-4o',
        catalogRevision: 'cat-1',
        epoch: 1,
        ...(overrides || {}),
    };
}

function fixture(options = {}) {
    const clock = options.clock || createFakeTimers();
    const counter = options.counter || fakeCounter();
    const state = {
        identity: options.identity || identity(),
        chat: options.chat || [
            { is_user: true, mes: 'hello', is_system: false, extra: {} },
            { is_user: false, mes: 'world', is_system: false, extra: {} },
        ],
        components: options.components || [
            { id: 'state:alice', kind: 'state', text: 'Alice is calm.' },
        ],
        draft: options.draft === undefined ? '' : options.draft,
        recallReserve: options.recallReserve === undefined ? 0 : options.recallReserve,
        recallReserveSnapshot: options.recallReserveSnapshot,
        budget: options.budget === undefined ? 63000 : options.budget,
        triggerRatio: options.triggerRatio === undefined ? 0.95 : options.triggerRatio,
    };
    const officialCalls = [];
    const officialQueue = [];
    const updates = [];
    const meter = C.createContextMeter({
        getIdentity: () => state.identity,
        getChat: () => state.chat,
        getComponents: () => state.components,
        getDraft: () => state.draft,
        getRecallReserve: () => state.recallReserve,
        getRecallReserveSnapshot: () => (
            state.recallReserveSnapshot === undefined
                ? state.recallReserve
                : state.recallReserveSnapshot
        ),
        getContextTokenBudget: () => state.budget,
        getTriggerRatio: () => state.triggerRatio,
        getOfficialRequest: options.getOfficialRequest === null
            ? undefined
            : (options.getOfficialRequest || (() => ({
                model: state.identity.modelId,
                messages: [{ role: 'user', content: 'preview request' }],
            }))),
        countRequestTokens: async (request, opts) => {
            officialCalls.push({ request, opts });
            if (officialQueue.length > 0) {
                const next = officialQueue.shift();
                if (typeof next === 'function') return next(request, opts);
                if (next instanceof Error) throw next;
                return next;
            }
            return { status: 'ok', total: 1234, accuracy: 'exact', scope: 'request' };
        },
        counter,
        timers: clock.timers,
        now: clock.now,
        debounceMs: options.debounceMs === undefined ? 600 : options.debounceMs,
        minIntervalMs: options.minIntervalMs === undefined ? 3500 : options.minIntervalMs,
        backoffMs: options.backoffMs === undefined ? 1000 : options.backoffMs,
        onUpdate: (view) => updates.push(view),
    });
    return { meter, state, clock, counter, officialCalls, officialQueue, updates };
}

function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
}

test('local rebuild exposes breakdown, components, budget and accuracy', async () => {
    const env = fixture({ budget: 1000 });
    try {
        const result = await env.meter.refreshLocalNow({ calibrate: false });
        assert.equal(result.ok, true);
        const view = env.meter.getView();
        assert.equal(view.status, 'local_preview');
        assert.equal(view.ok, true);
        assert.equal(view.budget, 1000);
        assert.equal(view.trigger, 950);
        assert.equal(Number.isInteger(view.total), true);
        assert.equal(view.remaining, 1000 - view.total);
        assert.equal(view.accuracy, 'rough');
        assert.equal(view.uncalibrated, true);
        assert.equal(view.calibrationStatus, 'pending');
        const ids = view.components.map((component) => component.id);
        assert.ok(ids.includes('state:alice'));
        assert.ok(ids.includes('history'));
        assert.ok(ids.includes('recall_reserve'));
        assert.ok(ids.includes('draft_reserve'));
        assert.ok(ids.includes('framing'));
        assert.equal(view.breakdown.totalTokens, view.total);
        assert.ok(view.components.some((component) => component.label === '状态块'));
        assert.ok(view.components.some((component) => component.label === '历史对话'));
        assert.equal(env.officialCalls.length, 0);
    } finally {
        env.meter.dispose();
    }
});

test('structure changes bump revision, debounce ~600ms, update local before official count', async () => {
    const env = fixture({ minIntervalMs: 3000 });
    try {
        await env.meter.refreshLocalNow({ calibrate: false });
        const before = env.meter.getView();
        assert.equal(env.officialCalls.length, 0);
        const counterCallsBefore = env.counter.calls.length;

        env.state.components = [{ id: 'state:alice', kind: 'state', text: 'Alice is very angry and long text here.' }];
        env.meter.markStructureChanged('state');
        assert.equal(env.meter.getView().revision, before.revision + 1);
        assert.equal(env.clock.pending() > 0, true);
        env.clock.advance(599);
        await settle();
        assert.equal(env.counter.calls.length, counterCallsBefore, 'no count before debounce');
        assert.equal(env.officialCalls.length, 0);
        env.clock.advance(1);
        await settle();
        assert.equal(env.counter.calls.length > counterCallsBefore, true, 'local rebuild after debounce');
        assert.equal(env.officialCalls.length, 1, 'official calibration after local rebuild');
        assert.equal(env.officialCalls[0].opts.source, 'gateway');
        // local was updated before official started: view has official now and total from local/official
        const view = env.meter.getView();
        assert.equal(view.status, 'official_preview');
        assert.equal(view.official.total, 1234);
        assert.equal(view.uncalibrated, false);
        // another change within debounce resets the timer
        env.state.components = [{ id: 'state:alice', kind: 'state', text: 'A' }];
        env.meter.markStructureChanged('state2');
        env.clock.advance(300);
        env.state.components = [{ id: 'state:alice', kind: 'state', text: 'BB' }];
        env.meter.markStructureChanged('state3');
        env.clock.advance(599);
        await settle();
        assert.equal(env.officialCalls.length, 1);
        env.clock.advance(1);
        await settle();
        // min interval 3000 from first count; only 900 elapsed since first, so not yet
        assert.equal(env.officialCalls.length, 1);
        env.clock.advance(2100);
        await settle();
        assert.equal(env.officialCalls.length, 2);
    } finally {
        env.meter.dispose();
    }
});

test('typing does not count or calibrate; draft is sampled only on rebuild', async () => {
    const env = fixture();
    try {
        await env.meter.refreshLocalNow({ calibrate: false });
        const before = env.meter.getView();
        const counterBefore = env.counter.calls.length;
        env.state.draft = 'a long typed draft that is not committed yet';
        await settle();
        assert.equal(env.meter.getView().total, before.total);
        assert.equal(env.counter.calls.length, counterBefore);
        assert.equal(env.officialCalls.length, 0);
        // a structure change rebuild samples the draft
        env.meter.markStructureChanged('structure');
        env.clock.advance(600);
        await settle();
        const after = env.meter.getView();
        assert.notEqual(after.total, before.total);
    } finally {
        env.meter.dispose();
    }
});

test('single in-flight official count, stale seq/hash discard and min interval', async () => {
    const env = fixture({ minIntervalMs: 3500 });
    try {
        await env.meter.refreshLocalNow({ calibrate: false });
        const first = deferred();
        env.officialQueue.push(() => first.promise);
        env.meter.markStructureChanged('a');
        env.clock.advance(600);
        await settle();
        assert.equal(env.officialCalls.length, 1);
        const firstCallTime = env.clock.now();
        assert.equal(env.meter.getView().calibrationStatus, 'in_flight');

        // structure changes while first is in flight: local rebuild waits, no second count
        env.state.components = [{ id: 'state:alice', kind: 'state', text: 'new structure text' }];
        env.meter.markStructureChanged('b');
        env.clock.advance(600);
        await settle();
        assert.equal(env.officialCalls.length, 1);
        // resolve the stale first count with a valid result; must be discarded
        first.resolve({ status: 'ok', total: 999, accuracy: 'exact', scope: 'request' });
        await settle();
        assert.equal(env.meter.getView().official, null);
        assert.equal(env.meter.getView().status, 'local_preview');
        assert.equal(env.meter.getView().uncalibrated, true);

        // pending calibration is scheduled after the remaining min interval
        const remaining = Math.max(0, firstCallTime + 3500 - env.clock.now());
        env.clock.advance(remaining - 1);
        await settle();
        assert.equal(env.officialCalls.length, 1);
        env.clock.advance(1);
        await settle();
        assert.equal(env.officialCalls.length, 2);
        const view = env.meter.getView();
        assert.equal(view.status, 'official_preview');
        assert.equal(view.official.total, 1234);
        assert.equal(view.uncalibrated, false);

        // next structure update is delayed until min interval after the second call
        const secondCallTime = env.clock.now();
        env.meter.markStructureChanged('c');
        env.clock.advance(600);
        await settle();
        assert.equal(env.officialCalls.length, 2);
        env.clock.advance(Math.max(0, secondCallTime + 3500 - env.clock.now()));
        await settle();
        assert.equal(env.officialCalls.length, 3);
    } finally {
        env.meter.dispose();
    }
});

test('429 backs off exponentially and other failures keep local value uncalibrated', async () => {
    const env = fixture({ minIntervalMs: 3000, backoffMs: 1000 });
    try {
        await env.meter.refreshLocalNow({ calibrate: false });
        const localTotal = env.meter.getView().total;
        env.officialQueue.push({ status: 'unavailable', reason: 'count_rate_limited' });
        env.meter.markStructureChanged('rate');
        env.clock.advance(600);
        await settle();
        assert.equal(env.officialCalls.length, 1);
        let view = env.meter.getView();
        assert.equal(view.calibrationStatus, 'backoff');
        assert.equal(view.uncalibrated, true);
        assert.equal(view.status, 'local_preview');
        assert.equal(typeof view.total, 'number');
        assert.notEqual(view.total, undefined);
        assert.ok(view.total > 0);
        assert.equal(localTotal > 0, true);
        // no retry before backoff expires
        env.clock.advance(999);
        await settle();
        assert.equal(env.officialCalls.length, 1);
        env.clock.advance(1);
        await settle();
        assert.equal(env.officialCalls.length, 2);
        view = env.meter.getView();
        assert.equal(view.status, 'official_preview');
        assert.equal(view.uncalibrated, false);

        // non-429 failure keeps local preview and does not auto retry
        env.state.components = [{ id: 'state:alice', kind: 'state', text: 'changed structure for failure' }];
        env.officialQueue.push({ status: 'unavailable', reason: 'count_unsupported' });
        env.meter.markStructureChanged('fail');
        env.clock.advance(Math.max(600, env.meter.getCalibrationState().nextAllowedAt - env.clock.now()));
        await settle();
        const callsAfterFail = env.officialCalls.length;
        view = env.meter.getView();
        assert.equal(view.status, 'local_preview');
        assert.equal(view.calibrationStatus, 'failed');
        assert.equal(view.uncalibrated, true);
        assert.equal(typeof view.total, 'number');
        env.clock.advance(60000);
        await settle();
        assert.equal(env.officialCalls.length, callsAfterFail, 'no automatic retry for non-429');
    } finally {
        env.meter.dispose();
    }
});

test('dry-run preview request only feeds official preview, never writes actual anchor or snapshot', async () => {
    const env = fixture({ getOfficialRequest: null });
    try {
        await env.meter.refreshLocalNow({ calibrate: false });
        assert.equal(env.meter.notePreviewRequest({
            model: 'gpt-4o',
            messages: [{ role: 'user', content: 'dry run prompt' }],
        }, { dryRun: true }), true);
        env.meter.markStructureChanged('structure');
        env.clock.advance(600);
        await settle();
        assert.equal(env.officialCalls.length, 1);
        assert.equal(env.officialCalls[0].opts.dryRun, true);
        const view = env.meter.getView();
        assert.equal(view.status, 'official_preview');
        assert.equal(view.actual, null);
        assert.equal(view.anchor, null);
        assert.equal(env.meter.getSnapshot(), null);
        assert.equal(env.meter.getAnchor(), null);
        assert.equal(env.meter.getFixedTokens().ok, false);
    } finally {
        env.meter.dispose();
    }
});

test('actual usage anchors snapshot and calibration; chat/model/catalog switches clear cache and snapshot', async () => {
    const env = fixture({
        chat: [
            { is_user: true, mes: 'first message body', is_system: false, extra: {} },
            { is_user: false, mes: 'second message body', is_system: false, extra: {} },
        ],
        components: [{ id: 'state:alice', kind: 'state', text: 'Alice is calm.' }],
        recallReserve: 0,
        recallReserveSnapshot: 5,
    });
    try {
        await env.meter.refreshLocalNow({ calibrate: false });
        const requestSeq = 1;
        env.meter.noteRequestPaired({
            requestSeq,
            model: 'gpt-4o',
            identity: identity(),
            type: 'normal',
        });
        const recorded = await env.meter.recordActualUsage({
            requestSeq,
            model: 'gpt-4o',
            source: 'actual',
            accuracy: 'exact',
            scope: 'request',
            tokenizer: { ...LOCAL },
            usage: { input_tokens: 500, output_tokens: 20, cached_tokens: 0 },
            identity: identity(),
            stream: true,
        });
        assert.equal(recorded.ok, true, JSON.stringify(recorded));
        const view = env.meter.getView();
        assert.equal(view.status, 'actual');
        assert.equal(view.basis, 'actual_anchor');
        assert.equal(view.anchor.anchorTotal, 500);
        assert.equal(view.actual.totalInputTokens, 500);
        assert.equal(view.actual.accuracy, 'exact');
        assert.equal(view.actual.anchored, true);
        assert.equal(view.accuracy, 'approx');
        const fixed = env.meter.getFixedTokens();
        assert.equal(fixed.ok, true);
        assert.equal(fixed.accuracy, 'exact');
        assert.equal(fixed.meta.source, 'actual');
        assert.equal(fixed.meta.requestSeq, requestSeq);
        assert.equal(fixed.meta.chatId, 'chat-1');
        assert.equal(fixed.meta.modelId, 'gpt-4o');
        assert.equal(fixed.meta.tokenizer.id, 'o200k_base');
        assert.equal(fixed.tokens, 485);
        const snapshot = env.meter.getSnapshot();
        assert.equal(snapshot.totalInputTokens, 500);
        assert.equal(snapshot.source, 'actual');
        assert.equal(snapshot.fixedTokens, 485);
        assert.equal(snapshot.historyTokens, 10);
        assert.equal(snapshot.recallTokens, 5, 'capture uses the request snapshot, not live zero');
        // 锚点基线不含 capture 的 512 空草稿预留；下一轮空草稿预留应计入
        // 锚定后的预计总数，草稿非空时也不能把它抵消成负数/0。
        assert.equal(view.anchor.anchorLocal, 34);
        assert.equal(view.local.total, 541);
        assert.equal(view.anchor.deltaLocal, 507);
        assert.equal(view.total, 1007);
        env.state.draft = 'a typed draft';
        await env.meter.refreshLocalNow({ calibrate: false });
        const withDraft = env.meter.getView();
        assert.equal(withDraft.local.total, 37);
        assert.equal(withDraft.anchor.deltaLocal, 3);
        assert.equal(withDraft.total, 503);

        // Unknown model cannot anchor even if the observer metadata passed shape.
        const bad = await env.meter.recordActualUsage({
            requestSeq: 2,
            model: 'gpt-4o',
            source: 'actual',
            accuracy: 'exact',
            scope: 'request',
            tokenizer: null,
            usage: { input_tokens: 600, output_tokens: 1, cached_tokens: 0 },
            identity: identity(),
            stream: false,
        });
        assert.equal(bad.ok, false);
        assert.equal(env.meter.getSnapshot().totalInputTokens, 500);

        // chat switch clears local cache, snapshot and anchor
        env.state.identity = identity({ chatId: 'chat-2', epoch: 2 });
        env.meter.handleChatChanged();
        await settle();
        assert.equal(env.meter.getSnapshot(), null);
        assert.equal(env.meter.getAnchor(), null);
        assert.equal(env.meter.getFixedTokens().ok, false);
        const viewAfter = env.meter.getView();
        assert.equal(viewAfter.actual, null);
        assert.equal(viewAfter.anchor, null);
        assert.equal(viewAfter.status, 'unavailable');
        // cached composer cleared: after new local rebuild components counted again
        env.clock.advance(600);
        await settle();
        const rebuilt = env.meter.getView();
        assert.equal(rebuilt.status === 'local_preview' || rebuilt.status === 'official_preview', true);

        // model/catalog changes also reset snapshot and local
        env.state.identity = identity({ modelId: 'gpt-4.1', catalogRevision: 'cat-2' });
        env.meter.reset();
        assert.equal(env.meter.getView().status, 'unavailable');
        assert.equal(env.meter.getSnapshot(), null);
    } finally {
        env.meter.dispose();
    }
});

test('actual usage without a matching capture returns local_context_unavailable', async () => {
    const env = fixture({ recallReserve: 0, recallReserveSnapshot: 0 });
    try {
        await env.meter.refreshLocalNow({ calibrate: false });
        assert.equal(env.meter.getView().status, 'local_preview');
        const recorded = await env.meter.recordActualUsage({
            requestSeq: 77,
            model: 'gpt-4o',
            source: 'actual',
            accuracy: 'exact',
            scope: 'request',
            tokenizer: { ...LOCAL },
            usage: { input_tokens: 700, output_tokens: 10, cached_tokens: 0 },
            identity: identity(),
            stream: true,
        });
        assert.equal(recorded.ok, false);
        assert.equal(recorded.reason, 'local_context_unavailable');
        assert.equal(env.meter.getSnapshot(), null);
        assert.equal(env.meter.getAnchor(), null);
        assert.equal(env.meter.getFixedTokens().ok, false);
        const view = env.meter.getView();
        assert.equal(view.status, 'local_preview');
        assert.equal(view.actual.totalInputTokens, 700);
        assert.equal(view.actual.anchored, false);
    } finally {
        env.meter.dispose();
    }
});

test('invalid composition keeps last valid local value and marks uncalibrated on rebuild failure', async () => {
    let failComponents = false;
    const clock = createFakeTimers();
    const updates = [];
    const meter = C.createContextMeter({
        getIdentity: () => identity(),
        getChat: () => [],
        getComponents: () => {
            if (failComponents) throw new Error('components_unavailable');
            return [{ id: 'state:x', kind: 'state', text: 'ok' }];
        },
        getContextTokenBudget: () => 10000,
        counter: fakeCounter(),
        timers: clock.timers,
        now: clock.now,
        debounceMs: 100,
        minIntervalMs: 1000,
        onUpdate: (view) => updates.push(view),
    });
    try {
        await meter.refreshLocalNow({ calibrate: false });
        const before = meter.getView();
        assert.equal(before.status, 'local_preview');
        failComponents = true;
        meter.markStructureChanged('config');
        clock.advance(100);
        await settle();
        const view = meter.getView();
        assert.equal(view.status, 'local_preview');
        assert.equal(view.total, before.total);
        assert.equal(view.uncalibrated, true);
        assert.equal(view.calibrationStatus, 'failed');
        assert.equal(view.localError, 'components_unavailable');
    } finally {
        meter.dispose();
    }
});
