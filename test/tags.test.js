'use strict';

const { before, test } = require('node:test');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const path = require('node:path');

let T;
let M;

before(async () => {
    T = await import(pathToFileURL(path.join(__dirname, '..', 'ui', 'memory', 'tag-codec.mjs')).href);
    M = await import(pathToFileURL(path.join(__dirname, '..', 'ui', 'memory', 'tags.mjs')).href);
});

test('hasRecallTag only matches the exact complete tag', () => {
    assert.equal(T.hasRecallTag('before <!--apercus-recall--> after'), true);
    assert.equal(T.hasRecallTag('before <!--apercus-recall after'), false);
    assert.equal(T.hasRecallTag('<!--apercus-recall-->'), true);
    assert.equal(T.hasRecallTag(null), false);
});

test('stripRecallTags removes every complete tag', () => {
    assert.equal(T.stripRecallTags('a<!--apercus-recall-->b<!--apercus-recall-->c'), 'abc');
    assert.equal(T.stripRecallTags('plain text'), 'plain text');
});

test('stripRecallTags removes an unclosed trailing prefix within tag length', () => {
    assert.equal(T.stripRecallTags('正文<!--apercus'), '正文');
    assert.equal(T.stripRecallTags('正文<!--apercus-recall'), '正文');
    assert.equal(T.stripRecallTags('正文<!--apercus-recall-->尾'), '正文尾');
});

test('stripRecallTags repeats until no tag remains after nested removal', () => {
    // Removing the inner tag forms a complete outer tag.
    assert.equal(T.stripRecallTags('<!--apercus-re<!--apercus-recall-->call-->'), '');
    assert.equal(T.stripRecallTags('a<!--apercus-re<!--apercus-recall-->call-->b'), 'ab');
});

test('stripRecallTags removes stacked unclosed trailing prefixes', () => {
    assert.equal(T.stripRecallTags('正文<!--apercus<!--apercus-recall--'), '正文');
    assert.equal(T.stripRecallTags('正文<!--apercus<!--apercus'), '正文');
});

test('stripRecallTags keeps a longer non-tag prefix-like text', () => {
    const text = '正文<!--apercus' + 'x'.repeat(30);
    assert.equal(T.stripRecallTags(text), text);
});

test('stripRecallTagsFromMessage updates mes, display_text, swipes and swipe_info', () => {
    const result = M.stripRecallTagsFromMessage({
        mes: 'A<!--apercus-recall-->B',
        extra: { display_text: 'A<!--apercus-recall-->B', other: 1 },
        swipes: ['A<!--apercus-recall-->B', 'C'],
        swipe_info: [
            { extra: { display_text: 'A<!--apercus-recall-->B' }, send_date: 1 },
            { extra: { display_text: 'C' }, send_date: 2 },
        ],
        keep: true,
    });
    assert.equal(result.ok, true);
    assert.equal(result.message.mes, 'AB');
    assert.equal(result.message.extra.display_text, 'AB');
    assert.equal(result.message.extra.other, 1);
    assert.deepEqual(result.message.swipes, ['AB', 'C']);
    assert.equal(result.message.swipe_info[0].extra.display_text, 'AB');
    assert.equal(result.message.swipe_info[0].send_date, 1);
    assert.equal(result.message.swipe_info[1].extra.display_text, 'C');
    assert.equal(result.message.keep, true);
});
