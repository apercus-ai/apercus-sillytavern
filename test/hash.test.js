'use strict';

const { before, test } = require('node:test');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const path = require('node:path');

let T;

before(async () => {
    T = await import(pathToFileURL(path.join(__dirname, '..', 'ui', 'memory', 'tag-codec.mjs')).href);
});

test('hashText returns the first 16 hex characters of SHA-256', () => {
    assert.equal(T.hashText('hello'), '2cf24dba5fb0a30e');
});

test('hashText strips recall tags before hashing', () => {
    const plain = T.hashText('前文后文');
    assert.equal(T.hashText('前文<!--apercus-recall-->后文'), plain);
    assert.equal(T.hashText('前文后文<!--apercus'), plain);
});

test('hashText rejects non-string input', () => {
    assert.throws(() => T.hashText(null), TypeError);
    assert.throws(() => T.hashText(123), TypeError);
});
