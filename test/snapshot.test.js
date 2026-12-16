'use strict';

const { before, test } = require('node:test');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const path = require('node:path');

let S;

before(async () => {
    S = await import(pathToFileURL(path.join(__dirname, '..', 'ui', 'memory', 'snapshot.mjs')).href);
});

test('canonicalJson sorts object keys recursively and preserves array order', () => {
    const result = S.canonicalJson({ b: 1, a: { d: [2, 1], c: null } });
    assert.equal(result.ok, true);
    assert.equal(result.text, '{"a":{"c":null,"d":[2,1]},"b":1}');
    assert.equal(S.canonicalJson({ a: [1, 2] }).text, '{"a":[1,2]}');
    assert.equal(S.canonicalJson({ a: [2, 1] }).text, '{"a":[2,1]}');
});

test('canonicalJson keeps a __proto__ key as an own property', async () => {
    const withProto = JSON.parse('{"__proto__":{"polluted":true}}');
    const plain = {};
    assert.notEqual(S.canonicalJson(withProto).text, S.canonicalJson(plain).text);
    assert.equal(S.canonicalJson(withProto).text, '{"__proto__":{"polluted":true}}');
    assert.equal({}.polluted, undefined);
    assert.notEqual(
        (await S.createSnapshotToken(withProto)).token,
        (await S.createSnapshotToken(plain)).token,
    );
});

test('canonicalJson rejects non-JSON values, non-finite numbers and cycles', () => {
    assert.equal(S.canonicalJson(undefined).ok, false);
    assert.equal(S.canonicalJson(() => {}).ok, false);
    assert.equal(S.canonicalJson(Number.NaN).ok, false);
    assert.equal(S.canonicalJson(Number.POSITIVE_INFINITY).ok, false);
    assert.equal(S.canonicalJson(new Date()).ok, false);
    const cycle = {};
    cycle.self = cycle;
    assert.equal(S.canonicalJson(cycle).reason, 'cycle');
});

test('createSnapshotToken is deterministic across key order and changes with content', async () => {
    const first = await S.createSnapshotToken({ b: [1, 2], a: 'x' });
    const second = await S.createSnapshotToken({ a: 'x', b: [1, 2] });
    const third = await S.createSnapshotToken({ a: 'x', b: [2, 1] });
    assert.equal(first.ok, true);
    assert.match(first.token, /^[0-9a-f]{64}$/);
    assert.equal(first.token, second.token);
    assert.notEqual(first.token, third.token);
    assert.equal(await S.verifySnapshotToken({ a: 'x', b: [1, 2] }, first.token), true);
    assert.equal(await S.verifySnapshotToken({ a: 'y', b: [1, 2] }, first.token), false);
    assert.equal(await S.verifySnapshotToken({ a: 'x' }, 'bad-token'), false);
});

test('createSnapshotToken fails closed on invalid input', async () => {
    assert.equal((await S.createSnapshotToken(undefined)).ok, false);
    assert.equal((await S.verifySnapshotToken(undefined, '0'.repeat(64))), false);
});
