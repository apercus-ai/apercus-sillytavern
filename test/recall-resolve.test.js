'use strict';

const { before, test } = require('node:test');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const path = require('node:path');

let RR;

before(async () => {
    RR = await import(pathToFileURL(path.join(__dirname, '..', 'ui', 'memory', 'recall-resolve.mjs')).href);
});

const candidates = [
    { id: 'e1', sources: [{ messageid: 1 }, { messageid: 2 }] },
    { id: 'e2', sources: [{ messageid: 3 }] },
    { id: 'e3', sources: [{ messageid: 4 }] },
    { id: 'e4', sources: [{ messageid: 5 }] },
];

test('parseRecallFinalText accepts only the exact messageids object shape', () => {
    assert.deepEqual(RR.parseRecallFinalText('{"messageids":[1,2]}'), { ok: true, messageids: [1, 2] });
    assert.deepEqual(RR.parseRecallFinalText(' {"messageids":[1,"x",-1,2]} '), { ok: true, messageids: [1, 2] });
    assert.equal(RR.parseRecallFinalText('{"messageids":[]}').ok, true);
    assert.equal(RR.parseRecallFinalText('not json').reason, 'invalid_output');
    assert.equal(RR.parseRecallFinalText('{"messageids":[1],"extra":true}').reason, 'invalid_output');
    assert.equal(RR.parseRecallFinalText('{"ids":[1]}').reason, 'invalid_output');
    assert.equal(RR.parseRecallFinalText('[1,2]').reason, 'invalid_output');
    assert.equal(RR.parseRecallFinalText('{"messageids":"1"}').reason, 'invalid_output');
    assert.equal(RR.parseRecallFinalText(null).reason, 'invalid_output');
});

test('resolveRecallMatches maps ids, fills all event sources, dedupes and ignores unknown ids', () => {
    const result = RR.resolveRecallMatches({
        messageids: [2, 2, 3, 999, 1, 4, 5],
        candidates,
    });
    assert.equal(result.ok, true);
    assert.deepEqual(result.events, [
        { eventId: 'e1', messageids: [1, 2] },
        { eventId: 'e2', messageids: [3] },
        { eventId: 'e3', messageids: [4] },
    ]);
});

test('resolveRecallMatches caps at three distinct events in first-mentioned order', () => {
    const result = RR.resolveRecallMatches({
        messageids: [4, 1, 3, 2, 5],
        candidates,
    });
    assert.equal(result.ok, true);
    assert.deepEqual(result.events.map((event) => event.eventId), ['e3', 'e1', 'e2']);
});

test('selectRecallMatches returns empty events for invalid or unmatched output without throwing', () => {
    assert.deepEqual(RR.selectRecallMatches({ finalText: 'bad', candidates }), {
        ok: false,
        reason: 'invalid_output',
    });
    assert.deepEqual(RR.selectRecallMatches({
        finalText: '{"messageids":[999]}',
        candidates,
    }), { ok: true, events: [] });
    assert.deepEqual(RR.selectRecallMatches({
        finalText: '{"messageids":[]}',
        candidates,
    }), { ok: true, events: [] });
});

test('resolveRecallMatches validates candidates and messageids', () => {
    assert.equal(RR.resolveRecallMatches({ messageids: [-1], candidates }).ok, false);
    assert.equal(RR.resolveRecallMatches({
        messageids: [1],
        candidates: [{ id: 'e1', sources: [] }],
    }).ok, false);
    assert.equal(RR.resolveRecallMatches({
        messageids: [1],
        candidates: [
            { id: 'e1', sources: [{ messageid: 1 }] },
            { id: 'e1', sources: [{ messageid: 2 }] },
        ],
    }).reason, 'candidate_1_duplicate');
    assert.equal(RR.resolveRecallMatches(null).ok, false);
});
