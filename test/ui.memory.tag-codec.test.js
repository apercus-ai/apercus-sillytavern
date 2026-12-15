'use strict';

const { before, test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const fixtures = require('./fixtures/tag-codec.fixtures.json');

let T;

function referenceHash(text) {
    return createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 16);
}

before(async () => {
    T = await import(pathToFileURL(path.join(__dirname, '..', 'ui', 'memory', 'tag-codec.mjs')));
});

test('tag codec: fixed literal and hash length constants', () => {
    assert.equal(T.RECALL_TAG, '<!--apercus-recall-->');
    assert.equal(T.RECALL_TAG, fixtures.RECALL_TAG);
    assert.equal(T.PARTIAL_TAG_PREFIX, '<!--apercus');
    assert.equal(T.HASH_HEX_LENGTH, 16);
});

test('tag codec: presence requires the exact complete tag', () => {
    for (const item of fixtures.tagPresenceCases) {
        assert.equal(T.hasRecallTag(item.input), item.expected, item.name);
    }
    assert.equal(T.hasRecallTag(null), false);
    assert.equal(T.hasRecallTag(undefined), false);
    assert.equal(T.hasRecallTag(42), false);
});

test('tag codec: stripping removes complete tags and unclosed trailing prefixes', () => {
    for (const item of fixtures.stripCases) {
        const stripped = T.stripRecallTags(item.input);
        assert.equal(stripped, item.expected, item.name);
        assert.equal(T.stripRecallTags(stripped), stripped, `idempotent: ${item.name}`);
    }
});

test('tag codec: stripping rejects non-string input', () => {
    assert.throws(() => T.stripRecallTags(null), TypeError);
    assert.throws(() => T.stripRecallTags(undefined), TypeError);
    assert.throws(() => T.stripRecallTags(42), TypeError);
});

test('tag codec: stacked trailing prefixes stop at the first overlong tail', () => {
    assert.equal(T.stripRecallTags('正文' + T.PARTIAL_TAG_PREFIX.repeat(2000)), '正文');
    const overlongTail = '正文' + T.PARTIAL_TAG_PREFIX.repeat(2) + 'x'.repeat(11);
    assert.equal(T.stripRecallTags(overlongTail), overlongTail);
});

test('tag codec: hash matches sha-256 first 16 hex chars', () => {
    for (const item of fixtures.hashVectors) {
        assert.equal(T.hashText(item.input), item.expected, item.name);
    }
    for (const input of fixtures.hashOracleInputs) {
        assert.equal(T.hashText(input), referenceHash(input), JSON.stringify(input));
    }
    for (const length of [55, 56, 63, 64, 65, 127, 128, 129]) {
        const input = 'a'.repeat(length);
        assert.equal(T.hashText(input), referenceHash(input), `length ${length}`);
    }
    assert.match(T.hashText('任意正文'), /^[0-9a-f]{16}$/);
});

test('tag codec: stripping recall tags does not change the hash', () => {
    for (const item of fixtures.hashEquivalenceCases) {
        assert.equal(T.hashText(item.tagged), T.hashText(item.plain), item.name);
        assert.equal(T.hashText(item.tagged), referenceHash(item.plain), item.name);
    }
});

test('tag codec: hash rejects non-string input', () => {
    assert.throws(() => T.hashText(null), TypeError);
    assert.throws(() => T.hashText(undefined), TypeError);
    assert.throws(() => T.hashText(42), TypeError);
});
