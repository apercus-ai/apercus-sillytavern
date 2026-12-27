'use strict';

const { before, test } = require('node:test');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const path = require('node:path');

let S;

before(async () => {
    S = await import(pathToFileURL(path.join(__dirname, '..', 'ui', 'memory', 'search-schema.mjs')).href);
});

test('search schemas export the tool and final-selection contracts', () => {
    assert.deepEqual(Object.keys(S.READ_SUMMARIES_INPUT_SCHEMA.properties), [
        'entities', 'q', 'q_mode', 'messageid_from', 'messageid_to', 'order',
    ]);
    assert.equal(S.READ_SUMMARIES_INPUT_SCHEMA.additionalProperties, false);
    assert.equal(S.READ_SUMMARIES_INPUT_SCHEMA.properties.q.items.maxLength, 8);
    assert.equal(S.READ_SUMMARIES_INPUT_SCHEMA.properties.entities.items.maxLength, 32);
    assert.deepEqual(S.RECALL_SELECTION_SCHEMA.required, ['ids']);
    assert.equal(S.RECALL_SELECTION_SCHEMA.properties.ids.uniqueItems, true);
    assert.equal(S.RECALL_SELECTION_SCHEMA.properties.ids.items.pattern, '^[0-9]+-[0-9]+$');
});

test('read_summaries accepts empty and combined filters', () => {
    assert.deepEqual(S.validateReadSummariesInput({}), { ok: true });
    assert.deepEqual(S.validateReadSummariesInput({
        entities: ['Seraphina', '旧钥匙'],
        q: ['剧院'],
        messageid_from: 0,
        messageid_to: 42,
        order: 'asc',
    }), { ok: true });
});

test('read_summaries accepts keyword arrays and query modes', () => {
    assert.deepEqual(S.validateReadSummariesInput({ q: ['剧院', '钥匙'] }), { ok: true });
    assert.deepEqual(S.validateReadSummariesInput({ q: ['剧院'], q_mode: 'any' }), { ok: true });
    assert.deepEqual(S.validateReadSummariesInput({ q: ['剧院', '钥匙'], q_mode: 'all' }), { ok: true });
});

test('read_summaries rejects unknown keys and invalid filter values', () => {
    assert.equal(S.validateReadSummariesInput({ role: 'assistant' }).reason, 'read_summaries_input_invalid');
    assert.equal(S.validateReadSummariesInput({ entities: 'Seraphina' }).reason, 'read_summaries_entities_invalid');
    assert.equal(S.validateReadSummariesInput({ entities: ['Seraphina', 'Seraphina'] }).reason, 'read_summaries_entity_invalid');
    assert.equal(S.validateReadSummariesInput({ entities: Array(9).fill('x') }).reason, 'read_summaries_entities_invalid');
    assert.equal(S.validateReadSummariesInput({ entities: [''] }).reason, 'read_summaries_entity_invalid');
    assert.equal(S.validateReadSummariesInput({ entities: ['x'.repeat(32)] }).ok, true);
    assert.equal(S.validateReadSummariesInput({ entities: ['x'.repeat(33)] }).reason, 'read_summaries_entity_invalid');
    assert.equal(S.validateReadSummariesInput({ q: '剧院' }).reason, 'read_summaries_query_invalid');
    assert.equal(S.validateReadSummariesInput({ q: [] }).reason, 'read_summaries_query_invalid');
    assert.equal(S.validateReadSummariesInput({ q: Array(9).fill('x') }).reason, 'read_summaries_query_invalid');
    assert.equal(S.validateReadSummariesInput({ q: ['剧院', '剧院'] }).reason, 'read_summaries_query_keyword_invalid');
    assert.equal(S.validateReadSummariesInput({ q: [''] }).reason, 'read_summaries_query_keyword_invalid');
    assert.equal(S.validateReadSummariesInput({ q: ['x'.repeat(8)] }).ok, true);
    assert.equal(S.validateReadSummariesInput({ q: ['x'.repeat(9)] }).reason, 'read_summaries_query_keyword_invalid');
    assert.equal(S.validateReadSummariesInput({ q_mode: 'or' }).reason, 'read_summaries_q_mode_invalid');
    assert.equal(S.validateReadSummariesInput({ messageid_from: -1 }).reason, 'read_summaries_messageid_from_invalid');
    assert.equal(S.validateReadSummariesInput({ messageid_to: 1.5 }).reason, 'read_summaries_messageid_to_invalid');
    assert.equal(S.validateReadSummariesInput({ order: 'newest' }).reason, 'read_summaries_order_invalid');
});

test('recall selection accepts unique summary ids without a count cap', () => {
    assert.deepEqual(S.validateRecallSelection({ ids: [] }), { ok: true });
    assert.deepEqual(S.validateRecallSelection({ ids: ['1-1', '2-3', '10-4'] }), { ok: true });
    assert.deepEqual(S.validateRecallSelection({ ids: ['5-4', '1-1', '2-3', '10-4', '7-2'] }), { ok: true });
});

test('recall selection rejects extra keys, duplicates and malformed ids', () => {
    assert.equal(S.validateRecallSelection({ ids: [], messageids: [0] }).reason, 'recall_selection_invalid');
    assert.equal(S.validateRecallSelection({ ids: ['1-1', '1-1'] }).reason, 'recall_selection_id_invalid');
    assert.equal(S.validateRecallSelection({ ids: ['e1'] }).reason, 'recall_selection_id_invalid');
    assert.equal(S.validateRecallSelection({ ids: [1] }).reason, 'recall_selection_id_invalid');
    assert.equal(S.validateRecallSelection(null).reason, 'recall_selection_invalid');
});
