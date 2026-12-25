'use strict';

const { before, test } = require('node:test');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const path = require('node:path');

let I;

before(async () => {
    I = await import(pathToFileURL(path.join(__dirname, '..', 'ui', 'memory', 'injection.mjs')).href);
});

function event(id, sourceTokens, summaryTokens) {
    return {
        id,
        sources: sourceTokens.map((tokens, index) => ({ messageid: index + 1, tokens })),
        summaryTokens,
    };
}

test('all event sources are injected when they fit the independent caps', () => {
    const result = I.planRecallInjection({
        events: [event('e1', [1000, 1000], 200)],
        maxInjectMessages: 8,
        maxInjectTokens: 3000,
    });
    assert.equal(result.ok, true);
    assert.deepEqual(result.selected, [{
        eventId: 'e1',
        mode: 'sources',
        messageids: [1, 2],
        messageCount: 2,
        tokens: 2000,
    }]);
    assert.equal(result.usedTokens, 2000);
    assert.equal(result.usedMessages, 2);
    assert.deepEqual(result.droppedEventIds, []);
});

test('omitted caps use the defaults: 16 messages and 24000 tokens', () => {
    const fits = I.planRecallInjection({ events: [event('e1', Array(16).fill(100), 100)] });
    assert.equal(fits.ok, true);
    assert.equal(fits.maxInjectMessages, 16);
    assert.equal(fits.maxInjectTokens, 24000);
    assert.equal(fits.selected[0].mode, 'sources');

    const tooManyMessages = I.planRecallInjection({ events: [event('e1', Array(17).fill(100), 100)] });
    assert.equal(tooManyMessages.selected[0].mode, 'summary');

    const tooManyTokens = I.planRecallInjection({ events: [event('e1', [24001], 100)] });
    assert.equal(tooManyTokens.selected[0].mode, 'summary');
});

test('event falls back to its summary when sources do not fit', () => {
    const result = I.planRecallInjection({
        events: [event('e1', [2000, 2000], 300)],
        maxInjectMessages: 8,
        maxInjectTokens: 3000,
    });
    assert.equal(result.ok, true);
    assert.deepEqual(result.selected, [{
        eventId: 'e1',
        mode: 'summary',
        messageids: [],
        messageCount: 1,
        tokens: 300,
    }]);
    assert.equal(result.usedTokens, 300);
    assert.equal(result.usedMessages, 1);
});

test('event is dropped when neither sources nor summary fit', () => {
    const result = I.planRecallInjection({
        events: [event('e1', [2000, 2000], 4000)],
        maxInjectMessages: 8,
        maxInjectTokens: 3000,
    });
    assert.equal(result.ok, true);
    assert.deepEqual(result.selected, []);
    assert.deepEqual(result.droppedEventIds, ['e1']);
});

test('a dropped event does not block a later event', () => {
    const result = I.planRecallInjection({
        events: [
            event('e1', [2500, 2500], 4000),
            { id: 'e2', sources: [{ messageid: 9, tokens: 500 }], summaryTokens: 100 },
        ],
        maxInjectMessages: 4,
        maxInjectTokens: 3000,
    });
    assert.equal(result.ok, true);
    assert.deepEqual(result.selected.map((item) => item.eventId), ['e2']);
    assert.equal(result.selected[0].mode, 'sources');
    assert.deepEqual(result.droppedEventIds, ['e1']);
});

test('message cap applies even when token budget has room', () => {
    const result = I.planRecallInjection({
        events: [event('e1', [10, 10, 10, 10], 10)],
        maxInjectMessages: 3,
        maxInjectTokens: 3000,
    });
    assert.equal(result.ok, true);
    assert.equal(result.selected[0].mode, 'summary');
    assert.equal(result.usedMessages, 1);
});

test('invalid input fails closed', () => {
    assert.deepEqual(I.planRecallInjection({
        events: [{ id: 'e1', sources: [], summaryTokens: 100 }],
    }), { ok: false, reason: 'event_0_invalid' });

    assert.deepEqual(I.planRecallInjection({
        events: [],
        maxInjectMessages: 0,
    }), { ok: false, reason: 'maxInjectMessages_invalid' });
});

test('neighbor floors add eligible ±1 floors in order within remaining caps', () => {
    const result = I.planRecallNeighborFloors({
        sourceMessageIds: [5, 10],
        neighbors: [
            { messageid: 4, tokens: 500, eligible: true },
            { messageid: 6, tokens: 700, eligible: true },
            { messageid: 9, tokens: 300, eligible: true },
            { messageid: 11, tokens: 400, eligible: true },
        ],
        remainingMessages: 3,
        remainingTokens: 2000,
    });
    assert.equal(result.ok, true);
    assert.deepEqual(result.addedMessageIds, [4, 6, 9]);
    assert.deepEqual(result.skippedMessageIds, [11]);
    assert.equal(result.usedMessages, 3);
    assert.equal(result.usedTokens, 1500);
    assert.equal(result.remainingTokens, 500);
});

test('neighbor planning ignores ineligible, source and duplicate candidates', () => {
    const result = I.planRecallNeighborFloors({
        sourceMessageIds: [5, 10],
        neighbors: [
            { messageid: 4, tokens: 100, eligible: true },
            { messageid: 5, tokens: 100, eligible: true },
            { messageid: 6, tokens: 100, eligible: false },
            { messageid: 7, tokens: 100, eligible: true },
            { messageid: 9, tokens: 100, eligible: true },
        ],
        remainingMessages: 4,
        remainingTokens: 400,
    });
    assert.equal(result.ok, true);
    assert.deepEqual(result.addedMessageIds, [4, 9]);
    assert.deepEqual(result.skippedMessageIds, [6]);
});

test('neighbor planning skips a floor that does not fit and continues', () => {
    const result = I.planRecallNeighborFloors({
        sourceMessageIds: [5],
        neighbors: [
            { messageid: 4, tokens: 900, eligible: true },
            { messageid: 6, tokens: 100, eligible: true },
        ],
        remainingMessages: 2,
        remainingTokens: 500,
    });
    assert.deepEqual(result.addedMessageIds, [6]);
    assert.deepEqual(result.skippedMessageIds, [4]);
    assert.equal(result.remainingTokens, 400);
});

test('neighbor planning fails closed on malformed input', () => {
    assert.equal(I.planRecallNeighborFloors(null).ok, false);
    assert.equal(I.planRecallNeighborFloors({
        sourceMessageIds: [-1],
        neighbors: [],
        remainingMessages: 1,
        remainingTokens: 1,
    }).ok, false);
    assert.equal(I.planRecallNeighborFloors({
        sourceMessageIds: [1],
        neighbors: [{ messageid: 2, tokens: 1, eligible: true }, { messageid: 2, tokens: 2, eligible: true }],
        remainingMessages: 1,
        remainingTokens: 10,
    }).reason, 'neighbor_1_duplicate');
    assert.equal(I.planRecallNeighborFloors({
        sourceMessageIds: [1],
        neighbors: [{ messageid: 2, tokens: 1 }],
        remainingMessages: 1,
        remainingTokens: 10,
    }).ok, false);
});

test('only the first three events may inject sources; later events use summaries', () => {
    const result = I.planRecallInjection({
        events: [
            event('e1', [100], 10),
            event('e2', [100], 10),
            event('e3', [100], 10),
            event('e4', [100], 10),
        ],
        maxInjectMessages: 16,
        maxInjectTokens: 10000,
    });
    assert.equal(result.ok, true);
    assert.deepEqual(result.selected.map((item) => [item.eventId, item.mode]), [
        ['e1', 'sources'], ['e2', 'sources'], ['e3', 'sources'], ['e4', 'summary'],
    ]);
    assert.equal(result.usedMessages, 4);
    assert.equal(result.usedTokens, 310);
});
