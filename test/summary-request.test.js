'use strict';

const { before, test } = require('node:test');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const path = require('node:path');

let S;
let E;

before(async () => {
    S = await import(pathToFileURL(path.join(__dirname, '..', 'ui', 'memory', 'summary-request.mjs')).href);
    E = await import(pathToFileURL(path.join(__dirname, '..', 'ui', 'memory', 'entry-schema.mjs')).href);
});

const HASH_A = '0123456789abcdef';
const HASH_B = 'fedcba9876543210';
const HASH_C = 'aaaaaaaaaaaaaaaa';

const floors = [
    { messageid: 43, role: 'user', text: '甲', hash: HASH_A },
    { messageid: 44, role: 'assistant', text: '乙', hash: HASH_B },
    { messageid: 45, role: 'assistant', text: '丙', hash: HASH_C },
];

const existingEntities = [
    { name: 'Seraphina', aliases: ['塞拉菲娜'] },
    { name: '旧钥匙' },
];

function entry(overrides = {}) {
    return {
        id: '1-1',
        batchId: 1,
        sources: [{ messageid: 10, hash: HASH_A, role: 'user', hiddenByMemory: true }],
        rev: 1,
        s: '事件',
        entities: [],
        status: 'ok',
        ...overrides,
    };
}

test('SUMMARY_RESPONSE_FORMAT is the frozen summary_events json_schema', () => {
    assert.equal(Object.isFrozen(S.SUMMARY_RESPONSE_FORMAT), true);
    assert.equal(Object.isFrozen(S.SUMMARY_RESPONSE_FORMAT.json_schema), true);
    assert.equal(S.SUMMARY_RESPONSE_FORMAT.type, 'json_schema');
    assert.equal(S.SUMMARY_RESPONSE_FORMAT.json_schema.name, 'summary_events');
    assert.equal(S.SUMMARY_RESPONSE_FORMAT.json_schema.schema, E.SUMMARY_EVENT_SCHEMA);
});

test('buildSummaryRequest builds a structured request and omits empty context keys', () => {
    const input = {
        prompt: '摘要提示词',
        existingEntities,
        profileText: '  偏重人物动机  ',
        floors,
    };
    const before = JSON.stringify(input);
    const built = S.buildSummaryRequest(input);
    assert.equal(built.ok, true);
    assert.equal(built.request.response_format, S.SUMMARY_RESPONSE_FORMAT);
    assert.equal(built.request.messages.length, 2);
    assert.deepEqual(built.request.messages[0], { role: 'system', content: '摘要提示词' });
    assert.deepEqual(JSON.parse(built.request.messages[1].content), {
        existing_entities: [
            { name: 'Seraphina', aliases: ['塞拉菲娜'] },
            { name: '旧钥匙' },
        ],
        profile_baseline: '偏重人物动机',
        messages: [
            { messageid: 43, role: 'user', text: '甲' },
            { messageid: 44, role: 'assistant', text: '乙' },
            { messageid: 45, role: 'assistant', text: '丙' },
        ],
    });
    assert.equal(JSON.stringify(input), before);
});

test('buildSummaryRequest embeds the schema when structured output is off', () => {
    const built = S.buildSummaryRequest({
        prompt: '摘要提示词',
        existingEntities: [],
        profileText: '   ',
        floors,
        useStructuredOutput: false,
    });
    assert.equal(built.ok, true);
    assert.equal(Object.hasOwn(built.request, 'response_format'), false);
    assert.equal(
        built.request.messages[0].content,
        `摘要提示词\n\n## 输出格式（JSON Schema）\n${JSON.stringify(E.SUMMARY_EVENT_SCHEMA)}`,
    );
    assert.deepEqual(JSON.parse(built.request.messages[1].content), {
        messages: [
            { messageid: 43, role: 'user', text: '甲' },
            { messageid: 44, role: 'assistant', text: '乙' },
            { messageid: 45, role: 'assistant', text: '丙' },
        ],
    });
});

test('buildSummaryRequest validates prompt, floors, entities and profile text', () => {
    const base = { prompt: 'p', existingEntities: [], floors };
    assert.equal(S.buildSummaryRequest(null).reason, 'input_invalid');
    assert.equal(S.buildSummaryRequest({ ...base, prompt: '' }).reason, 'prompt_invalid');
    assert.equal(S.buildSummaryRequest({ ...base, prompt: '   ' }).reason, 'prompt_invalid');
    assert.equal(S.buildSummaryRequest({ ...base, prompt: 1 }).reason, 'prompt_invalid');
    assert.equal(S.buildSummaryRequest({ ...base, floors: [] }).reason, 'floors_invalid');
    assert.equal(S.buildSummaryRequest({ ...base, floors: 'x' }).reason, 'floors_invalid');
    assert.equal(S.buildSummaryRequest({
        ...base,
        floors: [{ messageid: 1, role: 'system', text: 'x' }],
    }).reason, 'floor_0_role_invalid');
    assert.equal(S.buildSummaryRequest({
        ...base,
        floors: [{ messageid: -1, role: 'user', text: 'x' }],
    }).reason, 'floor_0_messageid_invalid');
    assert.equal(S.buildSummaryRequest({
        ...base,
        floors: [{ messageid: 1, role: 'user', text: 1 }],
    }).reason, 'floor_0_text_invalid');
    assert.equal(S.buildSummaryRequest({
        ...base,
        floors: [
            { messageid: 2, role: 'user', text: 'x' },
            { messageid: 1, role: 'assistant', text: 'y' },
        ],
    }).reason, 'floors_order_invalid');
    assert.equal(S.buildSummaryRequest({
        ...base,
        floors: [
            { messageid: 1, role: 'user', text: 'x' },
            { messageid: 1, role: 'assistant', text: 'y' },
        ],
    }).reason, 'floors_order_invalid');
    assert.equal(S.buildSummaryRequest({ ...base, existingEntities: 'x' }).reason, 'existing_entities_invalid');
    assert.equal(S.buildSummaryRequest({
        ...base,
        existingEntities: [{ name: '', aliases: [] }],
    }).reason, 'existing_entity_0_name_invalid');
    assert.equal(S.buildSummaryRequest({
        ...base,
        existingEntities: [{ name: 'A', aliases: [1] }],
    }).reason, 'existing_entity_0_aliases_invalid');
    assert.equal(S.buildSummaryRequest({ ...base, profileText: 1 }).reason, 'profile_text_invalid');
});

test('parseSummaryOutput accepts a valid array and trims whitespace', () => {
    const events = [
        {
            messageids: [43, 44],
            s: '事件一',
            entities: [{ name: 'Seraphina', type: 'character', aliases: ['塞拉菲娜'] }],
            roster: [{ op: 'new', name: 'Seraphina', aliases: ['塞拉菲娜'] }],
        },
        { messageids: [45], s: '事件二', entities: [] },
    ];
    const parsed = S.parseSummaryOutput(`  ${JSON.stringify(events)}  `, { messageids: [43, 44, 45] });
    assert.equal(parsed.ok, true);
    assert.deepEqual(parsed.events, events);
});

test('parseSummaryOutput rejects malformed and non-covering output', () => {
    const input = { messageids: [43, 44] };
    const cases = [
        null,
        '',
        '   ',
        'not json',
        '{"messageids":[43,44],"s":"x","entities":[]}',
        '[]',
        JSON.stringify([{ messageids: [43], s: 'x', entities: [], extra: 1 }]),
        JSON.stringify([{ messageids: [43, 43], s: 'x', entities: [] }]),
        JSON.stringify([
            { messageids: [43], s: 'x', entities: [] },
            { messageids: [43], s: 'y', entities: [] },
        ]),
        JSON.stringify([{ messageids: [43], s: 'x', entities: [] }]),
        JSON.stringify([{ messageids: [43, 44], s: 'x', entities: [{ name: 'A', type: 'place' }] }]),
        JSON.stringify([{ messageids: [43, 99], s: 'x', entities: [] }]),
    ];
    for (const text of cases) {
        const result = S.parseSummaryOutput(text, input);
        assert.equal(result.ok, false, String(text));
        assert.equal(result.kind, 'invalid_output');
        assert.equal(typeof result.reason, 'string');
    }
    assert.equal(S.parseSummaryOutput(JSON.stringify([]), { messageids: [] }).reason, 'input_invalid');
});

test('buildExistingEntities merges ok entries, orders by latest source and ignores stale', () => {
    const entries = [
        entry({
            id: '1-1',
            sources: [{ messageid: 5, hash: HASH_A, role: 'user', hiddenByMemory: true }],
            entities: [{ name: 'A', type: 'character', aliases: ['a1'] }],
        }),
        entry({
            id: '1-2',
            sources: [{ messageid: 10, hash: HASH_A, role: 'user', hiddenByMemory: true }],
            entities: [{ name: 'A', type: 'character', aliases: ['a2', 'a1'] }],
        }),
        entry({
            id: '2-1',
            sources: [{ messageid: 20, hash: HASH_B, role: 'assistant', hiddenByMemory: true }],
            entities: [{ name: 'B', type: 'object' }, { name: 'A', type: 'character', aliases: ['a3'] }],
        }),
        entry({
            id: '3-1',
            sources: [{ messageid: 30, hash: HASH_C, role: 'assistant', hiddenByMemory: true }],
            entities: [{ name: 'C', type: 'other' }],
        }),
        entry({
            id: '4-1',
            status: 'stale',
            sources: [{ messageid: 99, hash: HASH_C, role: 'assistant', hiddenByMemory: true }],
            entities: [{ name: 'D', type: 'other' }],
        }),
        entry({
            id: '5-1',
            status: 'orphan',
            sources: [{ messageid: 100, hash: HASH_C, role: 'assistant', hiddenByMemory: true }],
            entities: [{ name: 'E', type: 'other' }],
        }),
    ];
    const snapshot = JSON.stringify(entries);
    assert.deepEqual(S.buildExistingEntities(entries), [
        { name: 'C' },
        { name: 'A', aliases: ['a1', 'a2', 'a3'] },
        { name: 'B' },
    ]);
    assert.equal(JSON.stringify(entries), snapshot);
    assert.deepEqual(S.buildExistingEntities(null), []);
});

test('buildEntriesFromEvents builds entries and roster ops without mutating inputs', () => {
    const events = [
        {
            messageids: [43, 44],
            s: '事件一',
            entities: [{ name: 'A', type: 'character', aliases: ['x'] }],
            roster: [{ op: 'new', name: 'A', aliases: ['x'] }],
        },
        { messageids: [45], s: '事件二', entities: [] },
    ];
    const batch = {
        batchId: 3,
        floors: [
            { messageid: 43, hash: HASH_A, role: 'user' },
            { messageid: 44, hash: HASH_B, role: 'assistant' },
            { messageid: 45, hash: HASH_C, role: 'assistant' },
        ],
    };
    const snapshot = JSON.stringify({ events, batch });
    const built = S.buildEntriesFromEvents({ events, batch, nextBatchId: 4 });
    assert.equal(built.ok, true);
    assert.deepEqual(built.entries, [
        {
            id: '3-1',
            batchId: 3,
            sources: [
                { messageid: 43, hash: HASH_A, role: 'user', hiddenByMemory: false },
                { messageid: 44, hash: HASH_B, role: 'assistant', hiddenByMemory: false },
            ],
            rev: 1,
            s: '事件一',
            entities: [{ name: 'A', type: 'character', aliases: ['x'] }],
            status: 'ok',
        },
        {
            id: '3-2',
            batchId: 3,
            sources: [{ messageid: 45, hash: HASH_C, role: 'assistant', hiddenByMemory: false }],
            rev: 1,
            s: '事件二',
            entities: [],
            status: 'ok',
        },
    ]);
    assert.deepEqual(built.rosterOps, [{ op: 'new', name: 'A', aliases: ['x'] }]);
    for (const item of built.entries) assert.deepEqual(E.validateEntry(item), { ok: true });
    assert.equal(JSON.stringify({ events, batch }), snapshot);
});

test('buildEntriesFromEvents rejects bad batches, events and coverage', () => {
    const events = [{ messageids: [43], s: '事件', entities: [] }];
    const batch = { batchId: 1, floors: [{ messageid: 43, hash: HASH_A, role: 'user' }] };
    assert.equal(S.buildEntriesFromEvents(null).reason, 'input_invalid');
    assert.equal(S.buildEntriesFromEvents({
        events,
        batch: { batchId: 0, floors: batch.floors },
    }).reason, 'batch_invalid');
    assert.equal(S.buildEntriesFromEvents({
        events,
        batch: { batchId: 1, floors: [] },
    }).reason, 'batch_floors_invalid');
    assert.equal(S.buildEntriesFromEvents({
        events,
        batch: {
            batchId: 1,
            floors: [
                { messageid: 43, hash: HASH_A, role: 'user' },
                { messageid: 43, hash: HASH_B, role: 'assistant' },
            ],
        },
    }).reason, 'batch_floors_invalid');
    assert.equal(S.buildEntriesFromEvents({
        events,
        batch: { batchId: 1, floors: [{ messageid: 43, hash: 'not-a-hash', role: 'user' }] },
    }).reason, 'source_hash_invalid');
    assert.equal(S.buildEntriesFromEvents({
        events: [{ messageids: [43], s: '', entities: [] }],
        batch,
    }).reason, 'summary_text_invalid');
    assert.equal(S.buildEntriesFromEvents({
        events: [{ messageids: [44], s: '事件', entities: [] }],
        batch,
    }).reason, 'messageids_mismatch');
    assert.equal(S.buildEntriesFromEvents({
        events: [{ messageids: [43], s: '事件', entities: [], roster: [{ op: 'bad' }] }],
        batch,
    }).reason, 'roster_op_invalid');
});
