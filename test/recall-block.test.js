'use strict';

const { before, test } = require('node:test');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const path = require('node:path');

let RB;

before(async () => {
    RB = await import(pathToFileURL(path.join(__dirname, '..', 'ui', 'memory', 'recall-block.mjs')).href);
});

function event(id, sourceCount, tokens = 100) {
    return {
        id,
        s: `摘要 ${id}`,
        summaryTokens: 20,
        sources: Array.from({ length: sourceCount }, (_, index) => ({
            messageid: index,
            tokens,
            text: `原文 ${id}-${index}`,
        })),
    };
}

test('renders sources for first three events, summaries for later, then neighbors', () => {
    const built = RB.buildRecallBlockFromPlan({
        events: [event('1-1', 2), event('1-2', 1), event('1-3', 1), event('1-4', 1)],
        maxInjectMessages: 10,
        maxInjectTokens: 1000,
        neighbors: [
            { messageid: 2, tokens: 50, eligible: true, text: '邻楼二' },
            { messageid: 3, tokens: 50, eligible: false, text: '用户隐藏' },
        ],
    });
    assert.equal(built.ok, true);
    assert.match(built.block, /原文 1-1-0/);
    assert.match(built.block, /原文 1-3-0/);
    assert.doesNotMatch(built.block, /原文 1-4-0/);
    assert.match(built.block, /摘要 1-4/);
    assert.match(built.block, /邻楼二/);
    assert.doesNotMatch(built.block, /用户隐藏/);
    assert.deepEqual(built.addedNeighborIds, [2]);
    assert.deepEqual(built.selected.map((item) => item.mode), ['sources', 'sources', 'sources', 'summary']);
    // 4 source messages x 100 + 1 summary x 20 + 1 neighbor x 50.
    assert.equal(built.reserveTokens, 470);
});

test('returns block null when nothing fits and fails closed on bad input', () => {
    const oversized = event('1-1', 1, 5000);
    oversized.summaryTokens = 500;
    const empty = RB.buildRecallBlockFromPlan({
        events: [oversized],
        maxInjectMessages: 1,
        maxInjectTokens: 100,
    });
    assert.equal(empty.ok, true);
    assert.equal(empty.block, null);
    assert.equal(empty.reserveTokens, 0);
    assert.deepEqual(empty.droppedEventIds, ['1-1']);
    assert.equal(RB.buildRecallBlockFromPlan({ events: null }).ok, false);
});
