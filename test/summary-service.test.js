'use strict';

const { before, test } = require('node:test');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const path = require('node:path');

let SS;
let SR;
let E;

before(async () => {
    SS = await import(pathToFileURL(path.join(__dirname, '..', 'ui', 'memory', 'summary-service.mjs')).href);
    SR = await import(pathToFileURL(path.join(__dirname, '..', 'ui', 'memory', 'summary-request.mjs')).href);
    E = await import(pathToFileURL(path.join(__dirname, '..', 'ui', 'memory', 'entry-schema.mjs')).href);
});

const HASH_A = '0123456789abcdef';
const HASH_B = 'fedcba9876543210';
const MODEL = 'deepseek-v4.1-flash';

const FLOORS = [
    { messageid: 10, role: 'user', text: '甲', hash: HASH_A },
    { messageid: 11, role: 'assistant', text: '乙', hash: HASH_B },
];

const EVENTS = [{ messageids: [10, 11], s: '事件', entities: [] }];

const ENTRIES = [{
    id: '1-1',
    batchId: 1,
    sources: [{ messageid: 1, hash: HASH_A, role: 'user', hiddenByMemory: true }],
    rev: 1,
    s: '旧事件',
    entities: [{ name: 'Seraphina', type: 'character', aliases: ['塞拉菲娜'] }],
    status: 'ok',
}];

const EXACT_COUNT = { status: 'ok', accuracy: 'exact', scope: 'request', total: 1000 };

function harness(options = {}) {
    const calls = { count: [], chat: [] };
    const countImpl = options.count ?? (() => EXACT_COUNT);
    const chatImpl = options.chat ?? (() => ({ ok: true, text: JSON.stringify(EVENTS) }));
    const input = {
        floors: FLOORS,
        entries: ENTRIES,
        config: { prompt: '摘要提示词', requestTokenBudget: 70000 },
        profileText: '',
        model: MODEL,
        structuredSupported: options.structuredSupported,
        countRequestTokens: async (request) => {
            calls.count.push(request);
            return countImpl(request, calls.count.length);
        },
        requestChat: async (request, meta) => {
            calls.chat.push({ request, meta });
            return chatImpl(request, meta, calls.chat.length);
        },
        ...(options.input ?? {}),
    };
    return { input, calls };
}

test('happy path sends the structured request through count then chat', async () => {
    const { input, calls } = harness();
    const result = await SS.summarizeBatch(input);
    assert.equal(result.ok, true);
    assert.deepEqual(result.events, EVENTS);
    assert.equal(result.structured, true);
    assert.equal(result.fallbackUsed, false);
    assert.equal(result.sent, 1);
    assert.equal(calls.count.length, 1);
    assert.equal(calls.chat.length, 1);

    const counted = calls.count[0];
    assert.equal(counted.model, MODEL);
    assert.equal(counted.response_format, SR.SUMMARY_RESPONSE_FORMAT);
    assert.equal(counted.messages.length, 2);
    assert.equal(counted.messages[0].content, '摘要提示词');
    const payload = JSON.parse(counted.messages[1].content);
    assert.deepEqual(payload.existing_entities, [{ name: 'Seraphina', aliases: ['塞拉菲娜'] }]);
    assert.equal(Object.hasOwn(payload, 'profile_baseline'), false);
    assert.deepEqual(payload.messages, [
        { messageid: 10, role: 'user', text: '甲' },
        { messageid: 11, role: 'assistant', text: '乙' },
    ]);
    assert.deepEqual(calls.chat[0].request, counted);
    assert.deepEqual(calls.chat[0].meta, {
        task: 'summary',
        responseFormat: SR.SUMMARY_RESPONSE_FORMAT,
    });
});

test('profile baseline is trimmed and included when non-empty', async () => {
    const { input, calls } = harness({ input: { profileText: '  偏重人物动机  ' } });
    const result = await SS.summarizeBatch(input);
    assert.equal(result.ok, true);
    const payload = JSON.parse(calls.count[0].messages[1].content);
    assert.equal(payload.profile_baseline, '偏重人物动机');
});

test('missing budget or inadmissible counts do not call the model', async () => {
    const noBudget = harness({ input: { config: { prompt: '摘要提示词' } } });
    assert.deepEqual(await SS.summarizeBatch(noBudget.input), {
        ok: false,
        kind: 'count_unavailable',
        sent: 0,
    });
    assert.equal(noBudget.calls.count.length, 0);
    assert.equal(noBudget.calls.chat.length, 0);

    const badCounts = [
        { status: 'unavailable', reason: 'count_failed' },
        { status: 'ok', accuracy: 'exact', scope: 'text', total: 100 },
        { status: 'ok', accuracy: 'rough', scope: 'request', total: 100 },
        { status: 'ok', accuracy: 'approx', scope: 'request', total: 100 },
        { status: 'ok', accuracy: 'approx', bound: 'lower', scope: 'request', total: 100 },
        { status: 'ok', accuracy: 'exact', scope: 'request', total: -1 },
        null,
    ];
    for (const count of badCounts) {
        const run = harness({ count: () => count });
        assert.deepEqual(await SS.summarizeBatch(run.input), {
            ok: false,
            kind: 'count_unavailable',
            sent: 0,
        }, JSON.stringify(count));
        assert.equal(run.calls.count.length, 1);
        assert.equal(run.calls.chat.length, 0);
    }

    const throwing = harness({ count: () => { throw new Error('boom'); } });
    assert.deepEqual(await SS.summarizeBatch(throwing.input), {
        ok: false,
        kind: 'count_unavailable',
        sent: 0,
    });
    assert.equal(throwing.calls.chat.length, 0);
});

test('approx counts are admitted only with an explicit upper bound', async () => {
    const upper = harness({
        count: () => ({ status: 'ok', accuracy: 'approx', bound: 'upper', scope: 'request', total: 1000 }),
    });
    const result = await SS.summarizeBatch(upper.input);
    assert.equal(result.ok, true);
    assert.equal(result.sent, 1);
});

test('over-budget requests stop before sending and the boundary is inclusive', async () => {
    const over = harness({
        count: () => ({ status: 'ok', accuracy: 'exact', scope: 'request', total: 67953 }),
    });
    assert.deepEqual(await SS.summarizeBatch(over.input), {
        ok: false,
        kind: 'over_budget',
        sent: 0,
    });
    assert.equal(over.calls.chat.length, 0);

    const boundary = harness({
        count: () => ({ status: 'ok', accuracy: 'exact', scope: 'request', total: 67952 }),
    });
    const result = await SS.summarizeBatch(boundary.input);
    assert.equal(result.ok, true);
    assert.equal(result.sent, 1);
});

test('request failure retries once with the embedded schema', async () => {
    const { input, calls } = harness({
        chat: (request, meta, call) => (call === 1
            ? { ok: false, kind: 'request_failed' }
            : { ok: true, text: JSON.stringify(EVENTS) }),
    });
    const result = await SS.summarizeBatch(input);
    assert.equal(result.ok, true);
    assert.equal(result.structured, false);
    assert.equal(result.fallbackUsed, true);
    assert.equal(result.sent, 2);
    assert.equal(calls.count.length, 2);
    assert.equal(calls.chat.length, 2);

    const first = calls.count[0];
    const second = calls.count[1];
    assert.equal(Object.hasOwn(first, 'response_format'), true);
    assert.equal(Object.hasOwn(second, 'response_format'), false);
    assert.equal(first.messages[0].content, '摘要提示词');
    assert.equal(
        second.messages[0].content,
        `摘要提示词\n\n## 输出格式（JSON Schema）\n${JSON.stringify(E.SUMMARY_EVENT_SCHEMA)}`,
    );
    assert.deepEqual(calls.chat[0].request, first);
    assert.deepEqual(calls.chat[1].request, second);
    assert.equal(calls.chat[1].meta.task, 'summary');
    assert.equal(calls.chat[1].meta.responseFormat, undefined);
});

test('invalid output retries once with the embedded schema', async () => {
    const { input, calls } = harness({
        chat: (request, meta, call) => (call === 1
            ? { ok: true, text: 'not json' }
            : { ok: true, text: JSON.stringify(EVENTS) }),
    });
    const result = await SS.summarizeBatch(input);
    assert.equal(result.ok, true);
    assert.equal(result.structured, false);
    assert.equal(result.fallbackUsed, true);
    assert.equal(result.sent, 2);
    assert.equal(calls.chat.length, 2);
    assert.equal(Object.hasOwn(calls.chat[1].request, 'response_format'), false);
});

test('both attempts failing reports the last failure kind and sent count', async () => {
    const invalidBoth = harness({ chat: () => ({ ok: true, text: 'bad' }) });
    assert.deepEqual(await SS.summarizeBatch(invalidBoth.input), {
        ok: false,
        kind: 'invalid_output',
        sent: 2,
        structuredUnsupported: true,
    });
    assert.equal(invalidBoth.calls.count.length, 2);
    assert.equal(invalidBoth.calls.chat.length, 2);

    const requestBoth = harness({ chat: () => ({ ok: false, kind: 'request_failed' }) });
    assert.deepEqual(await SS.summarizeBatch(requestBoth.input), {
        ok: false,
        kind: 'request_failed',
        sent: 2,
        structuredUnsupported: true,
    });

    const mixed = harness({
        chat: (request, meta, call) => (call === 1
            ? { ok: true, text: 'bad' }
            : { ok: false, kind: 'request_failed' }),
    });
    assert.deepEqual(await SS.summarizeBatch(mixed.input), {
        ok: false,
        kind: 'request_failed',
        sent: 2,
        structuredUnsupported: true,
    });
});

test('structuredSupported false starts with the embedded schema and never falls back', async () => {
    const { input, calls } = harness({ structuredSupported: false });
    const result = await SS.summarizeBatch(input);
    assert.equal(result.ok, true);
    assert.equal(result.structured, false);
    assert.equal(result.fallbackUsed, false);
    assert.equal(result.sent, 1);
    assert.equal(calls.count.length, 1);
    assert.equal(calls.chat.length, 1);
    assert.equal(Object.hasOwn(calls.count[0], 'response_format'), false);
    assert.equal(
        calls.count[0].messages[0].content,
        `摘要提示词\n\n## 输出格式（JSON Schema）\n${JSON.stringify(E.SUMMARY_EVENT_SCHEMA)}`,
    );
    assert.equal(calls.chat[0].meta.responseFormat, undefined);

    const failing = harness({
        structuredSupported: false,
        chat: () => ({ ok: true, text: 'bad' }),
    });
    assert.deepEqual(await SS.summarizeBatch(failing.input), {
        ok: false,
        kind: 'invalid_output',
        sent: 2,
        structuredUnsupported: false,
    });
    assert.equal(failing.calls.chat.length, 2);
    assert.equal(Object.hasOwn(failing.calls.count[1], 'response_format'), false);
});

test('a first-attempt count failure does not try the embedded variant', async () => {
    const { input, calls } = harness({
        count: () => ({ status: 'unavailable', reason: 'count_failed' }),
    });
    assert.deepEqual(await SS.summarizeBatch(input), {
        ok: false,
        kind: 'count_unavailable',
        sent: 0,
    });
    assert.equal(calls.count.length, 1);
    assert.equal(calls.chat.length, 0);
});

test('a second-attempt count failure reports one sent attempt', async () => {
    const unavailable = harness({
        chat: (request, meta, call) => (call === 1
            ? { ok: false, kind: 'request_failed' }
            : { ok: true, text: JSON.stringify(EVENTS) }),
        count: (request, call) => (call === 1
            ? EXACT_COUNT
            : { status: 'unavailable', reason: 'count_failed' }),
    });
    assert.deepEqual(await SS.summarizeBatch(unavailable.input), {
        ok: false,
        kind: 'count_unavailable',
        sent: 1,
        structuredUnsupported: true,
    });
    assert.equal(unavailable.calls.chat.length, 1);
    assert.equal(unavailable.calls.count.length, 2);

    const overBudget = harness({
        chat: (request, meta, call) => (call === 1
            ? { ok: false, kind: 'request_failed' }
            : { ok: true, text: JSON.stringify(EVENTS) }),
        count: (request, call) => (call === 1
            ? EXACT_COUNT
            : { status: 'ok', accuracy: 'exact', scope: 'request', total: 70000 }),
    });
    assert.deepEqual(await SS.summarizeBatch(overBudget.input), {
        ok: false,
        kind: 'over_budget',
        sent: 1,
        structuredUnsupported: true,
    });
    assert.equal(overBudget.calls.chat.length, 1);
});

test('input validation rejects bad input without counting or sending', async () => {
    const cases = [
        [{ input: { floors: [] } }, 'floors_invalid'],
        [{ input: { floors: [{ messageid: 1, role: 'system', text: 'x', hash: HASH_A }] } }, 'floor_0_role_invalid'],
        [{ input: { floors: [{ messageid: 1, role: 'user', text: 'x' }] } }, 'floor_0_hash_invalid'],
        [{ input: { floors: [
            { messageid: 2, role: 'user', text: 'x', hash: HASH_A },
            { messageid: 1, role: 'assistant', text: 'y', hash: HASH_B },
        ] } }, 'floors_order_invalid'],
        [{ input: { config: { requestTokenBudget: 70000 } } }, 'prompt_invalid'],
        [{ input: { model: '' } }, 'model_invalid'],
        [{ input: { entries: 'x' } }, 'entries_invalid'],
        [{ input: { profileText: 1 } }, 'profile_text_invalid'],
        [{ input: { outputReserve: -1 } }, 'output_reserve_invalid'],
    ];
    for (const [options, reason] of cases) {
        const run = harness(options);
        const result = await SS.summarizeBatch(run.input);
        assert.equal(result.ok, false, reason);
        assert.equal(result.kind, 'request_invalid', reason);
        assert.equal(result.reason, reason, reason);
        assert.equal(result.sent, 0, reason);
        assert.equal(run.calls.count.length, 0, reason);
        assert.equal(run.calls.chat.length, 0, reason);
    }
});

test('prepareSummaryWrite maps floors into entries and roster ops', () => {
    const events = [
        {
            messageids: [10, 11],
            s: '事件',
            entities: [{ name: 'A', type: 'character' }],
            roster: [{ op: 'new', name: 'A' }],
        },
    ];
    const floors = [
        { messageid: 10, role: 'user', text: '甲', hash: HASH_A },
        { messageid: 11, role: 'assistant', text: '乙', hash: HASH_B },
    ];
    const snapshot = JSON.stringify({ events, floors });
    const built = SS.prepareSummaryWrite({ events, floors, batchId: 2 });
    assert.equal(built.ok, true);
    assert.equal(built.entries.length, 1);
    assert.equal(built.entries[0].id, '2-1');
    assert.deepEqual(built.entries[0].sources, [
        { messageid: 10, hash: HASH_A, role: 'user', hiddenByMemory: false },
        { messageid: 11, hash: HASH_B, role: 'assistant', hiddenByMemory: false },
    ]);
    assert.deepEqual(built.rosterOps, [{ op: 'new', name: 'A' }]);
    assert.deepEqual(E.validateEntry(built.entries[0]), { ok: true });
    assert.equal(JSON.stringify({ events, floors }), snapshot);

    assert.equal(SS.prepareSummaryWrite({ events, floors: [], batchId: 2 }).reason, 'floors_invalid');
    assert.equal(SS.prepareSummaryWrite({
        events: [{ messageids: [10], s: '事件', entities: [] }],
        floors,
        batchId: 2,
    }).reason, 'messageids_mismatch');
});
