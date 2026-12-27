'use strict';

const { before, test } = require('node:test');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const path = require('node:path');

let C;

before(async () => {
    C = await import(pathToFileURL(path.join(__dirname, '..', 'ui', 'memory', 'confirmation.mjs')).href);
});

const token = 'a'.repeat(64);
const other = 'b'.repeat(64);
const expected = { rev: 2, updatedAt: 100, snapshotToken: token, sourcesToken: other };

test('guardConfirmation passes when every expected value still matches', () => {
    assert.deepEqual(C.guardConfirmation({ expected, current: { ...expected } }), { ok: true });
    assert.deepEqual(C.guardConfirmation({
        expected: { rev: 2 },
        current: { rev: 2, unrelated: true },
    }), { ok: true });
});

test('guardConfirmation reports the first stale guard', () => {
    assert.equal(C.guardConfirmation({
        expected,
        current: { ...expected, rev: 3 },
    }).reason, 'rev_changed');
    assert.equal(C.guardConfirmation({
        expected,
        current: { ...expected, updatedAt: 101 },
    }).reason, 'updated_at_changed');
    assert.equal(C.guardConfirmation({
        expected,
        current: { ...expected, snapshotToken: other },
    }).reason, 'snapshot_changed');
    assert.equal(C.guardConfirmation({
        expected,
        current: { ...expected, sourcesToken: token },
    }).reason, 'sources_changed');
});

test('guardConfirmation fails closed on malformed guards', () => {
    assert.equal(C.guardConfirmation(null).ok, false);
    assert.equal(C.guardConfirmation({ expected: {}, current: {} }).ok, false);
    assert.equal(C.guardConfirmation({ expected: { rev: 1, bogus: 2 }, current: { rev: 1 } }).ok, false);
    assert.equal(C.guardConfirmation({ expected: { rev: -1 }, current: { rev: -1 } }).ok, false);
    assert.equal(C.guardConfirmation({ expected: { snapshotToken: 'short' }, current: { snapshotToken: 'short' } }).ok, false);
    assert.equal(C.guardConfirmation({
        expected: { updatedAt: 1 },
        current: { updatedAt: '1' },
    }).reason, 'current_field_invalid');
});
