'use strict';

const { before, test } = require('node:test');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const path = require('node:path');

let S;

before(async () => {
    S = await import(pathToFileURL(path.join(__dirname, '..', 'ui', 'memory', 'entry-schema.mjs')).href);
});

const hash = '0123456789abcdef';

function entry(overrides = {}) {
    return {
        id: '1-1',
        batchId: 1,
        sources: [{
            messageid: 0,
            hash,
            role: 'user',
            hiddenByMemory: true,
        }],
        rev: 1,
        s: '事件摘要',
        entities: [
            { name: 'Seraphina', type: 'character', aliases: ['塞拉菲娜'] },
            { name: '旧钥匙', type: 'object' },
        ],
        status: 'ok',
        ...overrides,
    };
}

test('valid entry preserves inline entities without derived fields', () => {
    const valid = entry();
    assert.deepEqual(S.validateEntry(valid), { ok: true });
    assert.equal(S.validateEntry(entry({ entities: [] })).ok, true);
});

test('entity validates type, required name, known keys and length limits', () => {
    assert.equal(S.validateEntity({ name: 'A', type: 'other' }).ok, true);
    assert.equal(S.validateEntity({ name: 'A', type: 'other', aliases: [] }).ok, true);
    assert.equal(S.validateEntity({ name: 'A', type: 'other', note: '' }).reason, 'entity_key_unknown');
    assert.equal(S.validateEntity({ name: '', type: 'other' }).reason, 'entity_name_invalid');
    assert.equal(S.validateEntity({ name: 'A'.repeat(33), type: 'other' }).reason, 'entity_name_invalid');
    assert.equal(S.validateEntity({ name: 'A', type: 'place' }).reason, 'entity_type_invalid');
    assert.equal(S.validateEntity({ name: 'A', type: 'weapon' }).reason, 'entity_type_invalid');
    assert.equal(S.validateEntity({ name: 'A', type: 'other', extra: 1 }).reason, 'entity_key_unknown');
    assert.equal(S.validateEntity(null).reason, 'entity_invalid');
    assert.equal(S.validateEntity({ name: 'A', type: 'other', aliases: [''] }).reason, 'entity_alias_invalid');
    assert.equal(S.validateEntity({ name: 'A', type: 'other', aliases: ['x', 'x'] }).reason, 'entity_alias_invalid');
    assert.equal(S.validateEntity({ name: 'A', type: 'other', aliases: ['x'.repeat(8)] }).ok, true);
    assert.equal(S.validateEntity({ name: 'A', type: 'other', aliases: ['x'.repeat(9)] }).reason, 'entity_alias_invalid');
    assert.equal(S.validateEntity({ name: 'A', type: 'other', aliases: ['a', 'b', 'c', 'd', 'e'] }).ok, true);
    assert.equal(S.validateEntity({
        name: 'A',
        type: 'other',
        aliases: Array.from({ length: 12 }, (_, index) => `a${index}`),
    }).ok, true);
    assert.equal(S.validateEntities('x').reason, 'entities_invalid');
    assert.equal(S.validateEntities(Array(9).fill({ name: 'A', type: 'other' })).reason, 'entities_invalid');
    assert.equal(S.validateEntities([{ name: 'A', type: 'bad' }]).path, 'entities[0].type');
});

test('entity name and aliases each hold exactly one name', () => {
    assert.equal(S.validateEntity({ name: '林远山（林师父）', type: 'character' }).reason, 'entity_name_invalid');
    assert.equal(S.validateEntity({ name: '林远山', type: 'character', aliases: ['林远山、林师父'] }).reason, 'entity_alias_invalid');
    assert.equal(S.validateEntity({ name: '林远山', type: 'character', aliases: ['林远山/林师父'] }).reason, 'entity_alias_invalid');
    assert.equal(S.validateEntity({ name: '奥斯卡·冯·罗塔尔', type: 'character' }).ok, true);
    assert.equal(S.validateEntity({ name: 'Gojo Satoru', type: 'character' }).ok, true);
    assert.equal(S.validateEntity({ name: 'A', type: 'other', aliases: ['Jo Jo'] }).ok, true);
});

test('entry validates id, sources, summary fields and rejects derived fields', () => {
    assert.equal(S.validateEntry(null).reason, 'entry_invalid');
    assert.equal(S.validateEntry(entry({ extra: true })).reason, 'entry_key_unknown');
    assert.equal(S.validateEntry(entry({ id: 'e1' })).reason, 'entry_id_invalid');
    assert.equal(S.validateEntry(entry({ id: '2-1' })).reason, 'entry_id_batch_mismatch');
    assert.equal(S.validateEntry(entry({ batchId: 0, id: '0-1' })).reason, 'entry_batch_id_invalid');
    assert.equal(S.validateEntry(entry({ sources: [] })).reason, 'entry_sources_invalid');
    assert.equal(S.validateEntry(entry({
        sources: [
            { messageid: 0, hash, role: 'user', hiddenByMemory: true },
            { messageid: 0, hash, role: 'user', hiddenByMemory: true },
        ],
    })).reason, 'source_messageid_duplicate');
    assert.equal(S.validateEntry(entry({ sources: [{ messageid: 0, hash: 'short', role: 'user', hiddenByMemory: true }] })).reason, 'source_hash_invalid');
    assert.equal(S.validateEntry(entry({ sources: [{ messageid: 0, hash, role: 'system', hiddenByMemory: true }] })).reason, 'source_role_invalid');
    assert.equal(S.validateEntry(entry({ sources: [{ messageid: 0, hash, role: 'user', hiddenByMemory: 'yes' }] })).reason, 'source_hidden_invalid');
    assert.equal(S.validateEntry(entry({ sources: [{ messageid: 0, hash, role: 'assistant', npc: 'Seraphina.png', hiddenByMemory: false }] })).reason, 'source_key_unknown');
    assert.equal(S.validateEntry(entry({ rev: 0 })).reason, 'entry_rev_invalid');
    assert.equal(S.validateEntry(entry({ s: '' })).reason, 'entry_summary_invalid');
    assert.equal(S.validateEntry(entry({ s: 'x'.repeat(201) })).reason, 'entry_summary_invalid');
    assert.equal(S.validateEntry(entry({ kind: 'reveal' })).reason, 'entry_key_unknown');
    assert.equal(S.validateEntry(entry({ importance: 'major' })).reason, 'entry_key_unknown');
    assert.equal(S.validateEntry(entry({ when: '第一晚' })).reason, 'entry_key_unknown');
    assert.equal(S.validateEntry(entry({ t: [] })).reason, 'entry_key_unknown');
    assert.equal(S.validateEntry(entry({ e: [] })).reason, 'entry_key_unknown');
    assert.equal(S.validateEntry(entry({ entities: [{ name: 'A', type: 'person' }] })).ok, false);
    assert.equal(S.validateEntry(entry({ p: [] })).reason, 'entry_key_unknown');
    assert.equal(S.validateEntry(entry({ l: [] })).reason, 'entry_key_unknown');
    assert.equal(S.validateEntry(entry({ status: 'done' })).reason, 'entry_status_invalid');
});

test('entry rejects removed optional fields instead of silently accepting them', () => {
    for (const ext of [{}, { mood: 'calm' }, null]) {
        assert.equal(S.validateEntry(entry({ ext })).reason, 'entry_key_unknown');
    }
});

test('summary event schema exports the structured-output contract', () => {
    assert.equal(S.SUMMARY_EVENT_SCHEMA.type, 'array');
    assert.equal(S.SUMMARY_EVENT_SCHEMA.minItems, 1);
    assert.deepEqual(S.SUMMARY_EVENT_SCHEMA.items.required, ['messageids', 's', 'entities']);
    assert.equal(S.SUMMARY_EVENT_SCHEMA.items.properties.s.maxLength, 200);
    assert.equal(S.SUMMARY_EVENT_SCHEMA.items.properties.entities.items.properties.name.maxLength, 32);
    assert.equal(S.SUMMARY_EVENT_SCHEMA.items.properties.entities.items.properties.aliases.maxItems, undefined);
    assert.equal(S.SUMMARY_EVENT_SCHEMA.items.properties.entities.items.properties.aliases.items.maxLength, 8);
    assert.deepEqual(S.SUMMARY_EVENT_SCHEMA.items.properties.entities.items.properties.type.enum, [
        'character', 'object', 'other',
    ]);
    // Roster changes are optional and use the shared op schema.
    assert.equal(S.SUMMARY_EVENT_SCHEMA.items.required.includes('roster'), false);
    assert.deepEqual(S.SUMMARY_EVENT_SCHEMA.items.properties.roster.items.properties.op.enum, [
        'new', 'alias', 'merge',
    ]);
});

test('summary events may carry roster changes, validated by the shared roster rules', () => {
    const event = { messageids: [0, 1], s: '灰袍人替周伯传话。', entities: [] };
    assert.deepEqual(S.validateSummaryEvents([event]), { ok: true });
    assert.equal(S.validateSummaryEvents([{ ...event, roster: [] }]).ok, true);
    assert.deepEqual(S.validateSummaryEvents([{
        ...event,
        roster: [
            { op: 'new', name: '灰袍人', aliases: ['灰袍'] },
            { op: 'alias', name: '周伯', alias: '周老头' },
            { op: 'merge', from: '灰袍人', into: '周伯' },
        ],
    }]), { ok: true });
    assert.deepEqual(S.validateSummaryEvents([{ ...event, roster: [{ op: 'rename', name: 'x' }] }]), {
        ok: false, path: 'events[0].roster[0].op', reason: 'roster_op_invalid',
    });
    assert.equal(S.validateSummaryEvents([{
        ...event, roster: [{ op: 'new', name: '灰袍人、灰袍' }],
    }]).reason, 'roster_name_invalid');
    assert.equal(S.validateSummaryEvents([{ ...event, roster: { op: 'new', name: '灰袍人' } }]).reason,
        'roster_ops_invalid');
});

test('summary event schema validates model output before plugin fields are added', () => {
    const events = [{
        messageids: [0, 1],
        s: 'Seraphina 把旧钥匙交给用户，并约定午夜再见。',
        entities: [{ name: 'Seraphina', type: 'character', aliases: ['塞拉菲娜'] }],
    }];
    assert.deepEqual(S.validateSummaryEvents(events), { ok: true });
    assert.equal(S.validateSummaryEvents([]).reason, 'summary_events_invalid');
    assert.equal(S.validateSummaryEvents({ ...events[0] }).reason, 'summary_events_invalid');
    assert.equal(S.validateSummaryEvents([{ ...events[0], id: '1-1' }]).reason, 'summary_event_invalid');
    assert.equal(S.validateSummaryEvents([{ ...events[0], messageids: [] }]).reason, 'summary_messageids_invalid');
    assert.equal(S.validateSummaryEvents([{ ...events[0], messageids: [0, 0] }]).reason, 'summary_messageids_invalid');
    assert.equal(S.validateSummaryEvents([{ ...events[0], messageids: [-1] }]).reason, 'summary_messageids_invalid');
    assert.equal(S.validateSummaryEvents([
        events[0],
        { ...events[0], messageids: [1], s: '另一件事' },
    ]).reason, 'summary_messageids_invalid');
    assert.equal(S.validateSummaryEvents([{ ...events[0], s: '' }]).reason, 'summary_text_invalid');
    assert.equal(S.validateSummaryEvents([{ ...events[0], entities: [{ name: 'A', type: 'place' }] }]).reason, 'entity_type_invalid');
    assert.equal(S.validateSummaryEvents([{
        ...events[0],
        entities: [{ name: '林远山（林师父）', type: 'character' }],
    }]).reason, 'entity_name_invalid');
    assert.equal(S.validateSummaryEvents([{
        ...events[0],
        entities: [{ name: '林远山', type: 'character', aliases: ['林远山、林师父'] }],
    }]).reason, 'entity_alias_invalid');
});

test('recall schema accepts null and validates persisted fields', () => {
    assert.equal(S.validateRecall(null).ok, true);
    const recall = {
        status: 'ready',
        requestId: 'req-1',
        epoch: 0,
        matches: [{ id: '1-1', sources: [{ messageid: 0, hash }] }],
        consumed: false,
    };
    assert.deepEqual(S.validateRecall(recall), { ok: true });
    assert.equal(S.validateRecall({ ...recall, status: 'done' }).reason, 'recall_status_invalid');
    assert.equal(S.validateRecall({ ...recall, requestId: '' }).reason, 'recall_request_id_invalid');
    assert.equal(S.validateRecall({ ...recall, epoch: -1 }).reason, 'recall_epoch_invalid');
    assert.equal(S.validateRecall({ ...recall, consumed: 1 }).reason, 'recall_consumed_invalid');
    assert.equal(S.validateRecall({ ...recall, matches: 'x' }).reason, 'recall_matches_invalid');
    assert.equal(S.validateRecall({ ...recall, matches: [{ id: '1-1', sources: [{ messageid: 0, hash: 'bad' }] }] }).reason, 'recall_match_source_invalid');
    assert.equal(S.validateRecall({ ...recall, matches: [{ id: '', sources: [] }] }).reason, 'recall_match_id_invalid');
    assert.equal(S.validateRecall({ ...recall, matches: [{ id: 'e1', sources: [{ messageid: 0, hash }] }] }).reason, 'recall_match_id_invalid');
    assert.equal(S.validateRecall({ ...recall, matches: [{ id: '1-1', sources: [] }] }).reason, 'recall_match_sources_invalid');
    assert.equal(S.validateRecall({
        ...recall,
        matches: [{ id: '1-1', sources: [{ messageid: 0, hash }, { messageid: 0, hash }] }],
    }).reason, 'recall_match_source_duplicate');
    assert.equal(S.validateRecall({
        ...recall,
        matches: [
            { id: '1-1', sources: [{ messageid: 0, hash }] },
            { id: '1-1', sources: [{ messageid: 1, hash }] },
        ],
    }).reason, 'recall_match_id_duplicate');
    assert.equal(S.validateRecall({
        ...recall,
        status: 'searching',
        consumed: false,
    }).reason, 'recall_searching_invalid');
    assert.equal(S.validateRecall({
        ...recall,
        status: 'empty',
        consumed: true,
    }).reason, 'recall_matches_invalid');
    assert.deepEqual(S.RECALL_STATUSES, ['searching', 'ready', 'empty']);
    // The model may select any number of events; the first 3 get sources and
    // the rest only their summary, so matches keeps all of them in model order.
    const many = Array.from({ length: 6 }, (_, index) => ({
        id: `1-${index + 1}`,
        sources: [{ messageid: index, hash }],
    }));
    assert.deepEqual(S.validateRecall({ ...recall, matches: many }), { ok: true });
    assert.equal(S.validateRecall({ ...recall, extra: 1 }).reason, 'recall_key_unknown');
});
