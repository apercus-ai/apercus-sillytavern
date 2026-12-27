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
    { id: '1-1', sources: [{ messageid: 1 }, { messageid: 2 }] },
    { id: '1-2', sources: [{ messageid: 3 }] },
    { id: '1-3', sources: [{ messageid: 4 }] },
    { id: '1-4', sources: [{ messageid: 5 }] },
];

test('parseRecallFinalText accepts only the exact ids object shape', () => {
    assert.deepEqual(RR.parseRecallFinalText('{"ids":["1-1","1-2"]}'), {
        ok: true,
        ids: ['1-1', '1-2'],
    });
    assert.deepEqual(RR.parseRecallFinalText(' {"ids":[]} '), { ok: true, ids: [] });
    assert.equal(RR.parseRecallFinalText('not json').reason, 'invalid_output');
    assert.equal(RR.parseRecallFinalText('{"ids":["1-1"],"extra":true}').reason, 'invalid_output');
    assert.equal(RR.parseRecallFinalText('{"messageids":[1,2]}').reason, 'invalid_output');
    assert.equal(RR.parseRecallFinalText('[1,2]').reason, 'invalid_output');
    assert.equal(RR.parseRecallFinalText('{"ids":"1-1"}').reason, 'invalid_output');
    assert.equal(RR.parseRecallFinalText('{"ids":["e1"]}').reason, 'invalid_output');
    assert.equal(RR.parseRecallFinalText('{"ids":["1-1","1-1"]}').reason, 'invalid_output');
    assert.equal(RR.parseRecallFinalText(null).reason, 'invalid_output');
});

test('resolveRecallMatches maps summary ids, fills all event sources and ignores unknown ids', () => {
    const result = RR.resolveRecallMatches({
        ids: ['1-2', '9-9', '1-1'],
        candidates,
    });
    assert.equal(result.ok, true);
    assert.deepEqual(result.events, [
        { eventId: '1-2', messageids: [3] },
        { eventId: '1-1', messageids: [1, 2] },
    ]);
});

test('resolveRecallMatches keeps every distinct event in first-mentioned order', () => {
    const result = RR.resolveRecallMatches({
        ids: ['1-3', '1-1', '1-2', '1-4'],
        candidates,
    });
    assert.equal(result.ok, true);
    assert.deepEqual(result.events.map((event) => event.eventId), ['1-3', '1-1', '1-2', '1-4']);
});

test('resolveRecallMatches accepts five valid ids and returns them in the given order', () => {
    const fiveCandidates = [
        { id: '1-1', sources: [{ messageid: 1 }] },
        { id: '1-2', sources: [{ messageid: 2 }] },
        { id: '1-3', sources: [{ messageid: 3 }] },
        { id: '1-4', sources: [{ messageid: 4 }] },
        { id: '1-5', sources: [{ messageid: 5 }] },
    ];
    const result = RR.resolveRecallMatches({
        ids: ['1-4', '1-1', '1-5', '1-2', '1-3'],
        candidates: fiveCandidates,
    });
    assert.equal(result.ok, true);
    assert.deepEqual(
        result.events.map((event) => event.eventId),
        ['1-4', '1-1', '1-5', '1-2', '1-3'],
    );
});

test('selectRecallMatches returns empty events for invalid or unmatched output without throwing', () => {
    assert.deepEqual(RR.selectRecallMatches({ finalText: 'bad', candidates }), {
        ok: false,
        reason: 'invalid_output',
    });
    assert.deepEqual(RR.selectRecallMatches({
        finalText: '{"ids":["9-9"]}',
        candidates,
    }), { ok: true, events: [] });
    assert.deepEqual(RR.selectRecallMatches({
        finalText: '{"ids":[]}',
        candidates,
    }), { ok: true, events: [] });
});

test('resolveRecallMatches validates candidates and summary ids', () => {
    assert.equal(RR.resolveRecallMatches({ ids: ['e1'], candidates }).reason, 'selection_invalid');
    assert.equal(RR.resolveRecallMatches({
        ids: ['1-1'],
        candidates: [{ id: '1-1', sources: [] }],
    }).ok, false);
    assert.equal(RR.resolveRecallMatches({
        ids: ['1-1'],
        candidates: [
            { id: '1-1', sources: [{ messageid: 1 }] },
            { id: '1-1', sources: [{ messageid: 2 }] },
        ],
    }).reason, 'candidate_1_duplicate');
    assert.equal(RR.resolveRecallMatches({
        ids: ['1-1'],
        candidates: [{ id: '1-1', sources: [{ messageid: 1 }, { messageid: 1 }] }],
    }).ok, false);
    assert.equal(RR.resolveRecallMatches(null).ok, false);
});
