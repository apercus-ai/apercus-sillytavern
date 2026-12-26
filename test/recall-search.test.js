'use strict';

const { before, test } = require('node:test');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const path = require('node:path');

let RS;
let Entry;

before(async () => {
    RS = await import(pathToFileURL(path.join(__dirname, '..', 'ui', 'memory', 'recall-search.mjs')).href);
    Entry = await import(pathToFileURL(path.join(__dirname, '..', 'ui', 'memory', 'entry-schema.mjs')).href);
});

const hashFor = (n) => n.toString(16).padStart(16, '0');

function makeEntry(overrides = {}) {
    return {
        id: '1-1',
        batchId: 1,
        sources: [{ messageid: 0, hash: hashFor(0), role: 'assistant', hiddenByMemory: true }],
        rev: 1,
        s: '事件摘要',
        entities: [],
        status: 'ok',
        ...overrides,
    };
}

const entries = [
    makeEntry({
        id: '1-1',
        batchId: 1,
        sources: [{ messageid: 1, hash: hashFor(1), role: 'assistant', hiddenByMemory: true }],
        s: '林远山在雨夜交出了旧钥匙。',
        entities: [
            { name: '林远山', type: 'character', aliases: ['林师父'] },
            { name: '旧钥匙', type: 'object' },
        ],
    }),
    makeEntry({
        id: '1-2',
        batchId: 1,
        sources: [
            { messageid: 4, hash: hashFor(4), role: 'assistant', hiddenByMemory: true },
            { messageid: 5, hash: hashFor(5), role: 'assistant', hiddenByMemory: true },
        ],
        s: '林远山与周伯在码头会面。',
        entities: [
            { name: '林远山', type: 'character', aliases: ['林师父'] },
            { name: '周伯', type: 'character', aliases: ['老周'] },
        ],
    }),
    makeEntry({
        id: '2-1',
        batchId: 2,
        sources: [{ messageid: 9, hash: hashFor(9), role: 'assistant', hiddenByMemory: true }],
        s: '旧钥匙被藏进钟楼。',
        entities: [
            { name: '旧钥匙', type: 'object' },
            { name: '钟楼', type: 'other' },
        ],
    }),
    makeEntry({
        id: '3-1',
        batchId: 3,
        sources: [{ messageid: 2, hash: hashFor(2), role: 'assistant', hiddenByMemory: true }],
        s: '失效摘要：林远山在雨夜。',
        entities: [{ name: '林远山', type: 'character' }],
        status: 'stale',
    }),
];

const characters = [
    { id: 'char0001', name: '林远山', aliases: ['林师父', '老林'], alwaysInject: false },
    { id: 'char0002', name: '周伯', aliases: ['老周'], alwaysInject: false },
];

const snapshot = [
    { role: 'assistant', content: '更早的对话。' },
    { role: 'user', content: '触发搜索的那句话。' },
];

const rosterLines = ['林远山 = 林师父、老林', '周伯 = 老周'];

function toolCall(id, args, name = RS.READ_SUMMARIES_TOOL_NAME) {
    return {
        id,
        type: 'function',
        function: {
            name,
            arguments: typeof args === 'string' ? args : JSON.stringify(args),
        },
    };
}

function toolResponse(...calls) {
    return { ok: true, message: { content: null, tool_calls: calls } };
}

function finalResponse(content) {
    return { ok: true, message: { content } };
}

function exactCounts(totals) {
    let index = 0;
    const calls = [];
    const fn = (request) => {
        calls.push(request);
        const next = totals[Math.min(index, totals.length - 1)];
        index += 1;
        if (next && typeof next === 'object' && 'status' in next) return next;
        return {
            status: 'ok',
            model: request.model,
            total: next,
            accuracy: 'exact',
            scope: 'request',
        };
    };
    fn.calls = calls;
    return fn;
}

function scriptedModel(steps) {
    let index = 0;
    const calls = [];
    const fn = async (request) => {
        calls.push(request);
        const step = steps[Math.min(index, steps.length - 1)];
        index += 1;
        return typeof step === 'function' ? step(request) : step;
    };
    fn.calls = calls;
    return fn;
}

function baseInput(overrides = {}) {
    return {
        model: 'test-model',
        requestTokenBudget: 10000,
        snapshot,
        rosterLines,
        entries,
        characters,
        countRequestTokens: exactCounts([100]),
        callModel: scriptedModel([]),
        ...overrides,
    };
}

function deepFreeze(value) {
    if (value && typeof value === 'object' && !Object.isFrozen(value)) {
        Object.freeze(value);
        for (const key of Object.keys(value)) deepFreeze(value[key]);
    }
    return value;
}

test('buildReadSummariesTool returns a fresh function tool with the shared schema', () => {
    const first = RS.buildReadSummariesTool();
    assert.equal(first.type, 'function');
    assert.equal(first.function.name, 'read_summaries');
    assert.equal(typeof first.function.description, 'string');
    assert.equal(first.function.description.length > 20, true);
    assert.equal(first.function.parameters.type, 'object');
    assert.equal(first.function.parameters.additionalProperties, false);
    assert.equal(first.function.parameters.properties.entities.maxItems, 8);
    assert.equal(first.function.parameters.properties.q.items.maxLength, 8);
    assert.equal(first.function.parameters.properties.q_mode.enum.includes('any'), true);

    first.function.parameters.properties.entities.maxItems = 999;
    const second = RS.buildReadSummariesTool();
    assert.equal(second.function.parameters.properties.entities.maxItems, 8);
    assert.notEqual(first.function.parameters, second.function.parameters);
});

test('buildSearchMessages builds system prompt plus snapshot and appends roster lines', () => {
    const before = JSON.stringify({ snapshot, rosterLines });
    const messages = RS.buildSearchMessages({ snapshot, rosterLines });

    assert.equal(messages.length, 3);
    assert.equal(messages[0].role, 'system');
    assert.equal(messages[0].content.includes('read_summaries'), true);
    assert.equal(messages[0].content.includes('第一轮必须调用'), true);
    assert.equal(messages[0].content.includes('3 轮'), true);
    assert.equal(messages[0].content.includes('5 次工具调用'), true);
    assert.equal(messages[0].content.includes('{"ids":["1-1","1-2"]}'), true);
    assert.equal(messages[0].content.includes('不要编造'), true);
    assert.equal(messages[0].content.includes('被隐藏的更早剧情'), true);
    assert.equal(messages[0].content.includes('人物名册（正式名 = 别称、别称）：'), true);
    assert.equal(messages[0].content.includes('林远山 = 林师父、老林'), true);
    assert.equal(messages[0].content.includes('周伯 = 老周'), true);
    assert.deepEqual(messages.slice(1), snapshot);
    assert.notEqual(messages[1], snapshot[0]);
    assert.equal(JSON.stringify({ snapshot, rosterLines }), before);

    const withoutRoster = RS.buildSearchMessages({ snapshot, rosterLines: [] });
    assert.equal(withoutRoster[0].content.includes('人物名册（正式名 = 别称、别称）：'), false);
    assert.equal(withoutRoster.length, 3);
});

test('executeReadSummaries rejects invalid arguments', () => {
    assert.deepEqual(RS.executeReadSummaries({ entries, characters, input: { unknown: true } }), {
        error: 'invalid_arguments',
    });
    assert.deepEqual(RS.executeReadSummaries({ entries, characters, input: { q: [] } }), {
        error: 'invalid_arguments',
    });
    assert.deepEqual(RS.executeReadSummaries({ entries, characters, input: { entities: '林远山' } }), {
        error: 'invalid_arguments',
    });
    assert.deepEqual(RS.executeReadSummaries({ entries, characters }), {
        error: 'invalid_arguments',
    });
});

test('executeReadSummaries filters ok entries, expands roster aliases and projects only tool fields', () => {
    const beforeEntries = JSON.stringify(entries);
    const beforeCharacters = JSON.stringify(characters);
    const result = RS.executeReadSummaries({
        entries,
        characters,
        input: { entities: ['老林'] },
    });

    assert.equal(result.total, 2);
    assert.deepEqual(result.items.map((item) => item.id), ['1-2', '1-1']);
    for (const item of result.items) {
        assert.deepEqual(Object.keys(item), ['id', 's', 'entities']);
    }
    assert.deepEqual(result.items[0].entities, [
        { name: '林远山', type: 'character', aliases: ['林师父'] },
        { name: '周伯', type: 'character', aliases: ['老周'] },
    ]);
    assert.equal(JSON.stringify(entries), beforeEntries);
    assert.equal(JSON.stringify(characters), beforeCharacters);

    assert.deepEqual(
        RS.executeReadSummaries({ entries, characters: [], input: { entities: ['林师父'] } })
            .items.map((item) => item.id),
        ['1-2', '1-1'],
    );
    assert.deepEqual(
        RS.executeReadSummaries({ entries, characters, input: { entities: ['钟楼'] } })
            .items.map((item) => item.id),
        ['2-1'],
    );
    assert.equal(
        RS.executeReadSummaries({ entries, characters, input: { entities: [] } }).total,
        0,
    );
    assert.equal(
        RS.executeReadSummaries({ entries, characters, input: { entities: ['不存在'] } }).total,
        0,
    );
});

test('executeReadSummaries matches q keywords on summary and entity names/aliases case-insensitively', () => {
    const ids = (input, sourceEntries = entries) => RS.executeReadSummaries({
        entries: sourceEntries,
        characters,
        input,
    }).items.map((item) => item.id);

    assert.deepEqual(ids({ q: ['雨夜'] }), ['1-1']);
    assert.deepEqual(ids({ q: ['雨夜', '码头'] }), ['1-2', '1-1']);
    assert.deepEqual(ids({ q: ['雨夜', '码头'], q_mode: 'all' }), []);
    assert.deepEqual(ids({ q: ['雨夜', '钥匙'], q_mode: 'all' }), ['1-1']);
    assert.deepEqual(ids({ q: ['林师父'] }), ['1-2', '1-1']);
    assert.deepEqual(ids({ q: [' '] }), []);
    assert.deepEqual(ids({ q: ['不存在'] }), []);

    const latin = [
        makeEntry({
            id: '1-1',
            s: 'The Midnight Key was handed over.',
            entities: [{ name: 'Key', type: 'object' }],
        }),
    ];
    assert.deepEqual(ids({ q: ['midnight'] }, latin), ['1-1']);
    assert.deepEqual(ids({ q: ['MIDNIGHT', 'KEY'], q_mode: 'all' }, latin), ['1-1']);
    assert.deepEqual(ids({ q: ['midnight', 'missing'], q_mode: 'all' }, latin), []);
});

test('executeReadSummaries filters by messageid range on any source', () => {
    const ids = (input) => RS.executeReadSummaries({
        entries,
        characters,
        input,
    }).items.map((item) => item.id);

    assert.deepEqual(ids({ messageid_from: 5, messageid_to: 5 }), ['1-2']);
    assert.deepEqual(ids({ messageid_from: 2, messageid_to: 3 }), []);
    assert.deepEqual(ids({ messageid_from: 9 }), ['2-1']);
    assert.deepEqual(ids({ messageid_to: 4 }), ['1-2', '1-1']);
    assert.deepEqual(ids({ messageid_from: 6, messageid_to: 8 }), []);
    assert.deepEqual(ids({ entities: ['林远山'], messageid_from: 4 }), ['1-2']);
});

test('executeReadSummaries orders by max messageid desc by default and asc on request', () => {
    const ids = (input) => RS.executeReadSummaries({
        entries,
        characters,
        input,
    }).items.map((item) => item.id);

    assert.deepEqual(ids({}), ['2-1', '1-2', '1-1']);
    assert.deepEqual(ids({ order: 'desc' }), ['2-1', '1-2', '1-1']);
    assert.deepEqual(ids({ order: 'asc' }), ['1-1', '1-2', '2-1']);

    const tied = [
        makeEntry({ id: '1-1', sources: [{ messageid: 2, hash: hashFor(2), role: 'assistant', hiddenByMemory: true }] }),
        makeEntry({ id: '1-2', sources: [{ messageid: 2, hash: hashFor(2), role: 'assistant', hiddenByMemory: true }] }),
    ];
    assert.deepEqual(
        RS.executeReadSummaries({ entries: tied, characters, input: {} }).items.map((item) => item.id),
        ['1-1', '1-2'],
    );
    assert.deepEqual(
        RS.executeReadSummaries({ entries: tied, characters, input: { order: 'asc' } })
            .items.map((item) => item.id),
        ['1-1', '1-2'],
    );
});

test('executeReadSummaries returns too_large envelopes based on budgetCheck', () => {
    const full = RS.executeReadSummaries({
        entries,
        characters,
        input: {},
        budgetCheck: () => ({ ok: true }),
    });
    assert.equal(full.total, 3);
    assert.equal(full.items.length, 3);

    const seen = [];
    const withCounts = RS.executeReadSummaries({
        entries,
        characters,
        input: {},
        budgetCheck: (value) => {
            seen.push(value);
            return { ok: seen.length > 1 };
        },
    });
    assert.equal(seen.length, 2);
    assert.equal(Array.isArray(seen[0].items), true);
    assert.deepEqual(withCounts, {
        error: 'too_large',
        total: 3,
        counts: {
            entities: [
                { name: '旧钥匙', type: 'object', count: 2 },
                { name: '钟楼', type: 'other', count: 1 },
                { name: '林远山', type: 'character', count: 2 },
                { name: '周伯', type: 'character', count: 1 },
            ],
        },
    });

    const minimal = RS.executeReadSummaries({
        entries,
        characters,
        input: {},
        budgetCheck: () => ({ ok: false }),
    });
    assert.deepEqual(minimal, { error: 'too_large', total: 3 });

    let filteredCalls = 0;
    const filtered = RS.executeReadSummaries({
        entries,
        characters,
        input: { entities: ['旧钥匙'] },
        budgetCheck: () => {
            filteredCalls += 1;
            return { ok: filteredCalls > 1 };
        },
    });
    assert.deepEqual(filtered, {
        error: 'too_large',
        total: 2,
        counts: {
            entities: [
                { name: '旧钥匙', type: 'object', count: 2 },
                { name: '钟楼', type: 'other', count: 1 },
                { name: '林远山', type: 'character', count: 1 },
            ],
        },
    });

    const throwing = RS.executeReadSummaries({
        entries,
        characters,
        input: {},
        budgetCheck: () => { throw new Error('boom'); },
    });
    assert.deepEqual(throwing, { error: 'too_large', total: 3 });
});

test('runRecallSearch happy path follows tool loop, model order and candidate restriction', async () => {
    const count = exactCounts([100]);
    const model = scriptedModel([
        toolResponse(toolCall('call_1', { entities: ['老林'] })),
        finalResponse('{"ids":["1-2","2-1","1-1","9-9"]}'),
    ]);
    const input = baseInput({ countRequestTokens: count, callModel: model });
    const result = await RS.runRecallSearch(input);

    assert.equal(result.ok, true);
    assert.equal(result.status, 'ready');
    assert.equal(result.reason, 'selected');
    assert.equal(result.requests, 2);
    assert.equal(result.toolCalls, 1);
    assert.deepEqual(result.matches, [
        { id: '1-2', sources: [{ messageid: 4, hash: hashFor(4) }, { messageid: 5, hash: hashFor(5) }] },
        { id: '1-1', sources: [{ messageid: 1, hash: hashFor(1) }] },
    ]);
    assert.deepEqual(Entry.validateRecall({
        status: 'ready',
        requestId: 'req-1',
        epoch: 0,
        matches: result.matches,
        consumed: false,
    }), { ok: true });

    assert.equal(model.calls.length, 2);
    assert.equal(model.calls[0].tool_choice, 'required');
    assert.equal(model.calls[1].tool_choice, 'auto');
    assert.equal(model.calls[0].tools.length, 1);
    assert.equal(model.calls[0].tools[0].function.name, 'read_summaries');
    assert.equal(model.calls[0].messages.length, 3);
    assert.equal(model.calls[0].messages[0].role, 'system');
    assert.equal(model.calls[0].messages[0].content.includes('林远山 = 林师父、老林'), true);
    assert.deepEqual(model.calls[0].messages.slice(1), snapshot);

    const secondMessages = model.calls[1].messages;
    assert.equal(secondMessages.length, 5);
    assert.equal(secondMessages[3].role, 'assistant');
    assert.equal(secondMessages[3].content, '');
    assert.deepEqual(secondMessages[3].tool_calls, [{
        id: 'call_1',
        type: 'function',
        function: { name: 'read_summaries', arguments: '{"entities":["老林"]}' },
    }]);
    assert.equal(secondMessages[4].role, 'tool');
    assert.equal(secondMessages[4].tool_call_id, 'call_1');
    const toolPayload = JSON.parse(secondMessages[4].content);
    assert.equal(toolPayload.total, 2);
    assert.deepEqual(toolPayload.items.map((item) => item.id), ['1-2', '1-1']);
    assert.deepEqual(Object.keys(toolPayload.items[0]), ['id', 's', 'entities']);

    assert.equal(count.calls.length, 3);
    assert.equal(count.calls[0].model, 'test-model');
    assert.equal(count.calls[0].tool_choice, 'required');
    assert.equal(count.calls[1].tool_choice, 'auto');
    assert.equal(count.calls[2].tool_choice, 'auto');
    assert.equal(count.calls[0].tools[0].function.name, 'read_summaries');
});

test('runRecallSearch ignores valid entries never returned by a tool result', async () => {
    const model = scriptedModel([
        toolResponse(toolCall('call_1', { entities: ['老林'] })),
        finalResponse('{"ids":["2-1"]}'),
    ]);
    const result = await RS.runRecallSearch(baseInput({ callModel: model }));
    assert.equal(result.ok, true);
    assert.equal(result.status, 'empty');
    assert.equal(result.reason, 'no_matches');
    assert.deepEqual(result.matches, []);
    assert.equal(result.requests, 2);
    assert.equal(result.toolCalls, 1);
});

test('runRecallSearch returns empty for empty, unknown or malformed final output', async () => {
    const cases = [
        ['{"ids":[]}', 'no_matches'],
        ['{"ids":["9-9"]}', 'no_matches'],
        ['not json', 'invalid_output'],
        ['{"ids":["1-1"],"extra":1}', 'invalid_output'],
        ['{"ids":["1-1","1-1"]}', 'invalid_output'],
        ['{"ids":["e1"]}', 'invalid_output'],
        [null, 'invalid_output'],
        ['', 'invalid_output'],
    ];
    for (const [content, reason] of cases) {
        const model = scriptedModel([finalResponse(content)]);
        const result = await RS.runRecallSearch(baseInput({ callModel: model }));
        assert.equal(result.ok, true, `content=${JSON.stringify(content)}`);
        assert.equal(result.status, 'empty', `content=${JSON.stringify(content)}`);
        assert.equal(result.reason, reason, `content=${JSON.stringify(content)}`);
        assert.deepEqual(result.matches, []);
        assert.equal(result.requests, 1);
        assert.equal(result.toolCalls, 0);
        assert.equal(model.calls.length, 1);
    }
});

test('runRecallSearch returns empty without retrying on model failure or malformed response', async () => {
    const cases = [
        [{ ok: false, kind: 'request_failed' }, 'request_failed'],
        [() => { throw new Error('network down'); }, 'request_failed'],
        [{ ok: true }, 'response_invalid'],
        [{ ok: true, message: null }, 'response_invalid'],
        [{ ok: true, message: { content: 42 } }, 'response_invalid'],
        [{ ok: true, message: { content: null, tool_calls: 'bad' } }, 'response_invalid'],
        [{
            ok: true,
            message: {
                content: null,
                tool_calls: [{ id: 'call_1', type: 'function', function: {} }],
            },
        }, 'response_invalid'],
        [{
            ok: true,
            message: {
                content: null,
                tool_calls: [{ type: 'function', function: { name: 'read_summaries', arguments: '{}' } }],
            },
        }, 'response_invalid'],
    ];
    for (const [step, reason] of cases) {
        const model = scriptedModel([step]);
        const count = exactCounts([100]);
        const result = await RS.runRecallSearch(baseInput({
            callModel: model,
            countRequestTokens: count,
        }));
        assert.equal(result.ok, true, `reason=${reason}`);
        assert.equal(result.status, 'empty', `reason=${reason}`);
        assert.equal(result.reason, reason, `reason=${reason}`);
        assert.deepEqual(result.matches, []);
        assert.equal(result.requests, 1, `reason=${reason}`);
        assert.equal(result.toolCalls, 0, `reason=${reason}`);
        assert.equal(model.calls.length, 1, `reason=${reason}`);
        assert.equal(count.calls.length, 1, `reason=${reason}`);
    }
});

test('runRecallSearch makes zero model calls when the count is unavailable, inexact or over budget', async () => {
    const countCases = [
        [{ status: 'unavailable', reason: 'count_failed' }, 10000, 'count_unavailable'],
        [{ status: 'ok', scope: 'request', accuracy: 'approx', total: 10 }, 10000, 'count_unavailable'],
        [{ status: 'ok', scope: 'request', accuracy: 'rough', total: 10 }, 10000, 'count_unavailable'],
        [{ status: 'ok', scope: 'text', accuracy: 'exact', total: 10 }, 10000, 'count_unavailable'],
        [{ status: 'ok', scope: 'request', accuracy: 'exact', total: 10.5 }, 10000, 'count_unavailable'],
        [{ status: 'ok', scope: 'request', accuracy: 'exact', total: -1 }, 10000, 'count_unavailable'],
        [() => { throw new Error('count down'); }, 10000, 'count_unavailable'],
        [1000, 3047, 'over_budget'],
    ];
    for (const [value, budget, reason] of countCases) {
        const model = scriptedModel([finalResponse('{"ids":[]}')]);
        const count = typeof value === 'function'
            ? value
            : exactCounts([value]);
        const countCalls = [];
        const hook = typeof value === 'function'
            ? () => { countCalls.push(1); return value(); }
            : (request) => { countCalls.push(request); return count(request); };
        const result = await RS.runRecallSearch(baseInput({
            requestTokenBudget: budget,
            callModel: model,
            countRequestTokens: hook,
        }));
        assert.equal(result.ok, true);
        assert.equal(result.status, 'empty');
        assert.equal(result.reason, reason);
        assert.deepEqual(result.matches, []);
        assert.equal(result.requests, 0);
        assert.equal(result.toolCalls, 0);
        assert.equal(model.calls.length, 0);
        assert.equal(countCalls.length, 1);
    }
});

test('runRecallSearch admits a request exactly at budget minus the 2048 output reserve', async () => {
    const model = scriptedModel([finalResponse('{"ids":[]}')]);
    const result = await RS.runRecallSearch(baseInput({
        requestTokenBudget: 3048,
        countRequestTokens: exactCounts([1000]),
        callModel: model,
    }));
    assert.equal(result.ok, true);
    assert.equal(result.status, 'empty');
    assert.equal(result.reason, 'no_matches');
    assert.equal(result.requests, 1);
    assert.equal(model.calls.length, 1);
});

test('runRecallSearch counts every request before sending and stops if the second count fails', async () => {
    const model = scriptedModel([
        toolResponse(toolCall('call_1', { q: ['不存在'] })),
        finalResponse('{"ids":[]}'),
    ]);
    const count = exactCounts([
        100,
        100,
        { status: 'unavailable', reason: 'count_failed' },
    ]);
    const result = await RS.runRecallSearch(baseInput({
        countRequestTokens: count,
        callModel: model,
    }));
    assert.equal(result.ok, true);
    assert.equal(result.status, 'empty');
    assert.equal(result.reason, 'count_unavailable');
    assert.equal(result.requests, 1);
    assert.equal(result.toolCalls, 1);
    assert.equal(model.calls.length, 1);
    assert.equal(count.calls.length, 3);
    assert.equal(count.calls[2].tool_choice, 'auto');
});

test('runRecallSearch sends invalid_arguments for bad JSON, unknown tools and schema failures and continues', async () => {
    const model = scriptedModel([
        toolResponse(
            toolCall('call_bad_json', '{not json'),
            toolCall('call_unknown', {}, 'read_hidden_floors'),
            toolCall('call_bad_schema', { q: [] }),
        ),
        finalResponse('{"ids":[]}'),
    ]);
    const count = exactCounts([100]);
    const result = await RS.runRecallSearch(baseInput({
        countRequestTokens: count,
        callModel: model,
    }));
    assert.equal(result.ok, true);
    assert.equal(result.status, 'empty');
    assert.equal(result.reason, 'no_matches');
    assert.equal(result.requests, 2);
    assert.equal(result.toolCalls, 3);
    assert.equal(model.calls.length, 2);
    assert.equal(count.calls.length, 2);

    const messages = model.calls[1].messages;
    assert.equal(messages.length, 3 + 1 + 3);
    assert.equal(messages[3].role, 'assistant');
    assert.equal(messages[3].tool_calls.length, 3);
    assert.deepEqual(messages.slice(4).map((message) => message.role), ['tool', 'tool', 'tool']);
    assert.deepEqual(messages.slice(4).map((message) => message.tool_call_id), [
        'call_bad_json', 'call_unknown', 'call_bad_schema',
    ]);
    for (const message of messages.slice(4)) {
        assert.deepEqual(JSON.parse(message.content), { error: 'invalid_arguments' });
    }
});

test('runRecallSearch allows five cumulative tool calls in one assistant message', async () => {
    const calls = Array.from({ length: 5 }, (_, index) => (
        toolCall(`call_${index + 1}`, { q: ['不存在'] })
    ));
    const model = scriptedModel([
        toolResponse(...calls),
        finalResponse('{"ids":[]}'),
    ]);
    const count = exactCounts([100]);
    const result = await RS.runRecallSearch(baseInput({
        countRequestTokens: count,
        callModel: model,
    }));
    assert.equal(result.ok, true);
    assert.equal(result.status, 'empty');
    assert.equal(result.reason, 'no_matches');
    assert.equal(result.requests, 2);
    assert.equal(result.toolCalls, 5);
    assert.equal(model.calls.length, 2);
    assert.equal(count.calls.length, 7);
    const toolMessages = model.calls[1].messages.filter((message) => message.role === 'tool');
    assert.equal(toolMessages.length, 5);
    assert.deepEqual(toolMessages.map((message) => message.tool_call_id), [
        'call_1', 'call_2', 'call_3', 'call_4', 'call_5',
    ]);
});

test('runRecallSearch rejects a sixth tool call in one message without executing it', async () => {
    const calls = Array.from({ length: 6 }, (_, index) => (
        toolCall(`call_${index + 1}`, { q: ['不存在'] })
    ));
    const model = scriptedModel([
        toolResponse(...calls),
        finalResponse('{"ids":[]}'),
    ]);
    const count = exactCounts([100]);
    const result = await RS.runRecallSearch(baseInput({
        countRequestTokens: count,
        callModel: model,
    }));
    assert.equal(result.ok, true);
    assert.equal(result.status, 'empty');
    assert.equal(result.reason, 'tool_call_limit');
    assert.equal(result.requests, 1);
    assert.equal(result.toolCalls, 0);
    assert.equal(model.calls.length, 1);
    assert.equal(count.calls.length, 1);
});

test('runRecallSearch rejects cumulative tool calls over five across rounds', async () => {
    const firstCalls = Array.from({ length: 3 }, (_, index) => (
        toolCall(`call_a${index + 1}`, { q: ['不存在'] })
    ));
    const secondCalls = Array.from({ length: 3 }, (_, index) => (
        toolCall(`call_b${index + 1}`, { q: ['不存在'] })
    ));
    const model = scriptedModel([
        toolResponse(...firstCalls),
        toolResponse(...secondCalls),
        finalResponse('{"ids":[]}'),
    ]);
    const count = exactCounts([100]);
    const result = await RS.runRecallSearch(baseInput({
        countRequestTokens: count,
        callModel: model,
    }));
    assert.equal(result.ok, true);
    assert.equal(result.status, 'empty');
    assert.equal(result.reason, 'tool_call_limit');
    assert.equal(result.requests, 2);
    assert.equal(result.toolCalls, 3);
    assert.equal(model.calls.length, 2);
    assert.equal(count.calls.length, 5);
});

test('runRecallSearch stops after three requests when the third response still has tool calls', async () => {
    let sequence = 0;
    const model = scriptedModel([
        () => {
            sequence += 1;
            return toolResponse(toolCall(`call_${sequence}`, { q: ['不存在'] }));
        },
    ]);
    const count = exactCounts([100]);
    const result = await RS.runRecallSearch(baseInput({
        countRequestTokens: count,
        callModel: model,
    }));
    assert.equal(result.ok, true);
    assert.equal(result.status, 'empty');
    assert.equal(result.reason, 'request_limit');
    assert.equal(result.requests, 3);
    assert.equal(result.toolCalls, 2);
    assert.equal(model.calls.length, 3);
    assert.equal(count.calls.length, 5);
    assert.deepEqual(model.calls.map((call) => call.tool_choice), ['required', 'auto', 'auto']);
});

test('runRecallSearch replaces an over-budget tool result with a counts too_large envelope and continues', async () => {
    const count = exactCounts([100, 2000, 500, 600, 700, 800]);
    const model = scriptedModel([
        toolResponse(toolCall('call_1', { entities: ['旧钥匙'] })),
        toolResponse(toolCall('call_2', { entities: ['钟楼'] })),
        finalResponse('{"ids":["2-1","1-1"]}'),
    ]);
    const result = await RS.runRecallSearch(baseInput({
        requestTokenBudget: 3000,
        countRequestTokens: count,
        callModel: model,
    }));

    assert.equal(result.ok, true);
    assert.equal(result.status, 'ready');
    assert.equal(result.reason, 'selected');
    assert.equal(result.requests, 3);
    assert.equal(result.toolCalls, 2);
    assert.deepEqual(result.matches, [
        { id: '2-1', sources: [{ messageid: 9, hash: hashFor(9) }] },
    ]);
    assert.equal(count.calls.length, 6);

    const roundTwoMessages = model.calls[1].messages;
    const firstToolMessage = roundTwoMessages[roundTwoMessages.length - 1];
    assert.equal(firstToolMessage.role, 'tool');
    assert.equal(firstToolMessage.tool_call_id, 'call_1');
    assert.deepEqual(JSON.parse(firstToolMessage.content), {
        error: 'too_large',
        total: 2,
        counts: {
            entities: [
                { name: '旧钥匙', type: 'object', count: 2 },
                { name: '钟楼', type: 'other', count: 1 },
                { name: '林远山', type: 'character', count: 1 },
            ],
        },
    });
});

test('runRecallSearch falls back to the minimal too_large envelope when counts do not fit', async () => {
    const count = exactCounts([100, 2000, 1900, 600]);
    const model = scriptedModel([
        toolResponse(toolCall('call_1', { entities: ['旧钥匙'] })),
        finalResponse('{"ids":["1-1"]}'),
    ]);
    const result = await RS.runRecallSearch(baseInput({
        requestTokenBudget: 3000,
        countRequestTokens: count,
        callModel: model,
    }));

    assert.equal(result.ok, true);
    assert.equal(result.status, 'empty');
    assert.equal(result.reason, 'no_matches');
    assert.equal(result.requests, 2);
    assert.equal(result.toolCalls, 1);
    assert.equal(count.calls.length, 4);

    const roundTwoMessages = model.calls[1].messages;
    const toolMessage = roundTwoMessages[roundTwoMessages.length - 1];
    assert.equal(toolMessage.role, 'tool');
    assert.deepEqual(JSON.parse(toolMessage.content), { error: 'too_large', total: 2 });
});

test('runRecallSearch returns every selected id in model order without a three-event cap', async () => {
    const manyEntries = [1, 2, 3, 4].map((n) => makeEntry({
        id: `1-${n}`,
        sources: [{ messageid: n, hash: hashFor(n), role: 'assistant', hiddenByMemory: true }],
        s: `摘要 ${n}`,
    }));
    const count = exactCounts([100]);
    const model = scriptedModel([
        toolResponse(toolCall('call_1', {})),
        finalResponse('{"ids":["1-4","1-2","1-1","1-3"]}'),
    ]);
    const result = await RS.runRecallSearch(baseInput({
        entries: manyEntries,
        countRequestTokens: count,
        callModel: model,
    }));
    assert.equal(result.ok, true);
    assert.equal(result.status, 'ready');
    assert.equal(result.requests, 2);
    assert.equal(result.toolCalls, 1);
    assert.deepEqual(result.matches.map((match) => match.id), ['1-4', '1-2', '1-1', '1-3']);
    assert.equal(count.calls.length, 3);
});

test('runRecallSearch accepts caller-provided messages instead of snapshot', async () => {
    const messages = [
        { role: 'system', content: '自定义系统提示' },
        { role: 'user', content: '自定义触发句' },
    ];
    const model = scriptedModel([finalResponse('{"ids":[]}')]);
    const count = exactCounts([100]);
    const result = await RS.runRecallSearch(baseInput({
        messages,
        snapshot: undefined,
        rosterLines: undefined,
        countRequestTokens: count,
        callModel: model,
    }));
    assert.equal(result.ok, true);
    assert.equal(result.status, 'empty');
    assert.equal(result.reason, 'no_matches');
    assert.deepEqual(model.calls[0].messages, messages);
    assert.deepEqual(count.calls[0].messages, messages);
    assert.notEqual(model.calls[0].messages, messages);
});

test('runRecallSearch returns input_invalid for malformed inputs without throwing', async () => {
    const valid = baseInput();
    const invalidInputs = [
        null,
        undefined,
        {},
        { ...valid, model: '' },
        { ...valid, requestTokenBudget: 0 },
        { ...valid, requestTokenBudget: -1 },
        { ...valid, requestTokenBudget: 1.5 },
        { ...valid, requestTokenBudget: '100' },
        { ...valid, entries: {} },
        { ...valid, characters: 'roster' },
        { ...valid, countRequestTokens: null },
        { ...valid, callModel: 'model' },
        { ...valid, messages: [] },
        { ...valid, messages: [{ role: 'system', content: null }] },
        { ...valid, snapshot: undefined, rosterLines: undefined, messages: undefined },
        { ...valid, snapshot: 'not-array' },
        { ...valid, snapshot: [{ role: 'system', content: 'x' }] },
        { ...valid, snapshot: [{ role: 'user', content: 1 }] },
        { ...valid, snapshot: Array(4).fill({ role: 'user', content: 'x' }) },
        { ...valid, rosterLines: 'line' },
        { ...valid, rosterLines: [1] },
    ];
    for (const input of invalidInputs) {
        const result = await RS.runRecallSearch(input);
        assert.deepEqual(result, {
            ok: false,
            status: 'empty',
            matches: [],
            reason: 'input_invalid',
            requests: 0,
            toolCalls: 0,
        });
    }
});

test('runRecallSearch and helpers do not mutate frozen inputs', async () => {
    const frozenEntries = deepFreeze(JSON.parse(JSON.stringify(entries)));
    const frozenCharacters = deepFreeze(JSON.parse(JSON.stringify(characters)));
    const frozenSnapshot = deepFreeze(JSON.parse(JSON.stringify(snapshot)));
    const frozenRosterLines = deepFreeze([...rosterLines]);
    const before = JSON.stringify({
        frozenEntries,
        frozenCharacters,
        frozenSnapshot,
        frozenRosterLines,
    });

    const messages = RS.buildSearchMessages({
        snapshot: frozenSnapshot,
        rosterLines: frozenRosterLines,
    });
    assert.equal(messages.length, 3);
    const direct = RS.executeReadSummaries({
        entries: frozenEntries,
        characters: frozenCharacters,
        input: Object.freeze({ entities: Object.freeze(['老林']) }),
    });
    assert.deepEqual(direct.items.map((item) => item.id), ['1-2', '1-1']);

    const model = scriptedModel([
        toolResponse(toolCall('call_1', { entities: ['老林'] })),
        finalResponse('{"ids":["1-1"]}'),
    ]);
    const result = await RS.runRecallSearch({
        model: 'test-model',
        requestTokenBudget: 10000,
        snapshot: frozenSnapshot,
        rosterLines: frozenRosterLines,
        entries: frozenEntries,
        characters: frozenCharacters,
        countRequestTokens: exactCounts([100]),
        callModel: model,
    });
    assert.equal(result.ok, true);
    assert.equal(result.status, 'ready');
    assert.equal(JSON.stringify({
        frozenEntries,
        frozenCharacters,
        frozenSnapshot,
        frozenRosterLines,
    }), before);
});
