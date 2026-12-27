'use strict';

const { before, test } = require('node:test');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const path = require('node:path');

let D;

before(async () => {
    D = await import(pathToFileURL(path.join(__dirname, '..', 'ui', 'memory', 'diff.mjs')).href);
});

test('diffJson reports nested object changes with dotted paths', () => {
    const result = D.diffJson(
        { s: 'old', meta: { kind: 'normal', rev: 1 } },
        { s: 'new', meta: { kind: 'normal', rev: 2 } },
    );
    assert.equal(result.ok, true);
    assert.deepEqual(result.changes, [
        { path: 'meta.rev', kind: 'changed', before: 1, after: 2 },
        { path: 's', kind: 'changed', before: 'old', after: 'new' },
    ]);
});

test('diffJson reports added and removed fields and array element changes', () => {
    const result = D.diffJson(
        { tags: ['a', 'b'], gone: true, ext: { a: 1 } },
        { tags: ['a', 'c', 'd'], added: null, ext: { a: 2 } },
    );
    assert.equal(result.ok, true);
    assert.deepEqual(result.changes, [
        { path: 'added', kind: 'added', before: undefined, after: null },
        { path: 'ext.a', kind: 'changed', before: 1, after: 2 },
        { path: 'gone', kind: 'removed', before: true, after: undefined },
        { path: 'tags[1]', kind: 'changed', before: 'b', after: 'c' },
        { path: 'tags[2]', kind: 'added', before: undefined, after: 'd' },
    ]);
});

test('diffJson returns no changes for equal values regardless of key order', () => {
    const result = D.diffJson({ a: 1, b: [2, { c: 3 }] }, { b: [2, { c: 3 }], a: 1 });
    assert.deepEqual(result, { ok: true, changes: [] });
    assert.deepEqual(D.diffJson(null, null), { ok: true, changes: [] });
});

test('diffJson reports whole-value changes when types differ and quotes unusual keys', () => {
    const result = D.diffJson({ a: [1] }, { a: '1', 'odd.key': 1 });
    assert.equal(result.ok, true);
    assert.deepEqual(result.changes, [
        { path: 'a', kind: 'changed', before: [1], after: '1' },
        { path: '["odd.key"]', kind: 'added', before: undefined, after: 1 },
    ]);

    const removed = D.diffJson({ 'odd key': { x: 1 } }, {});
    assert.equal(removed.changes[0].path, '["odd key"]');
});

test('diffJson fails closed on non-JSON input', () => {
    assert.equal(D.diffJson(undefined, {}).ok, false);
    assert.equal(D.diffJson({}, { x: () => {} }).ok, false);
    const cycle = {};
    cycle.self = cycle;
    assert.equal(D.diffJson(cycle, {}).ok, false);
});
