'use strict';

const { before, test } = require('node:test');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const path = require('node:path');

let S;

before(async () => {
    S = await import(pathToFileURL(path.join(__dirname, '..', 'ui', 'memory', 'state-input.mjs')).href);
});

test('truncateMessageText counts Unicode code points and does not split surrogates', () => {
    const short = S.truncateMessageText('短文本');
    assert.deepEqual(short, { ok: true, text: '短文本', truncated: false });

    const emoji = '😀'.repeat(5);
    const cut = S.truncateMessageText(emoji, 3);
    assert.equal(cut.ok, true);
    assert.equal(cut.truncated, true);
    assert.equal(cut.text, '😀😀😀');
    assert.equal(Array.from(cut.text).length, 3);
});

test('truncateMessageText rejects non-string and invalid limits', () => {
    assert.equal(S.truncateMessageText(null).ok, false);
    assert.equal(S.truncateMessageText('x', 0).ok, false);
    assert.equal(S.truncateMessageText('x', 1.5).ok, false);
});

test('buildStateAnalysisMessages keeps order, ids, role/npc and caps each message at 800 chars', () => {
    const long = '字'.repeat(805);
    const result = S.buildStateAnalysisMessages([
        { messageid: 0, text: '第一楼', role: 'user', npc: null },
        { messageid: 3, text: long, role: 'assistant', npc: 'alice.png' },
    ]);
    assert.equal(result.ok, true);
    assert.equal(result.messages.length, 2);
    assert.deepEqual(result.messages[0], {
        messageid: 0,
        role: 'user',
        npc: null,
        text: '第一楼',
        truncated: false,
    });
    assert.equal(result.messages[1].messageid, 3);
    assert.equal(Array.from(result.messages[1].text).length, 800);
    assert.equal(result.messages[1].truncated, true);
});

test('buildStateAnalysisMessages fails closed on malformed messages', () => {
    assert.equal(S.buildStateAnalysisMessages(null).ok, false);
    assert.equal(S.buildStateAnalysisMessages([{ messageid: -1, text: 'x' }]).ok, false);
    assert.equal(S.buildStateAnalysisMessages([{ messageid: 0, text: 1 }]).ok, false);
    assert.equal(S.buildStateAnalysisMessages([{ messageid: 0, text: 'x', npc: 1 }]).ok, false);
});
