'use strict';

const { before, test } = require('node:test');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const path = require('node:path');

let P;

before(async () => {
    P = await import(pathToFileURL(path.join(__dirname, '..', 'ui', 'memory', 'recall-prompt.mjs')).href);
});

test('renderRecallBlock joins selected parts after the continuation reminder', () => {
    const result = P.renderRecallBlock(['第一段原文', '第二段摘要']);
    assert.equal(result.ok, true);
    assert.equal(result.block, `${P.RECALL_CONTINUATION_HINT}\n\n第一段原文\n\n第二段摘要`);
    assert.equal(result.block.includes('第一段原文'), true);
    assert.equal(result.block.includes('第二段摘要'), true);
});

test('renderRecallSearchingBlock returns the neutral searching hint', () => {
    assert.equal(P.renderRecallSearchingBlock(), P.RECALL_SEARCHING_HINT);
});

test('renderRecallBlock rejects empty or malformed parts', () => {
    assert.equal(P.renderRecallBlock([]).ok, false);
    assert.equal(P.renderRecallBlock(null).ok, false);
    assert.equal(P.renderRecallBlock(['ok', '']).ok, false);
    assert.equal(P.renderRecallBlock(['ok', 1]).ok, false);
});
