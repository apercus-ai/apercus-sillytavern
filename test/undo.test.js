'use strict';

const { before, test } = require('node:test');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const path = require('node:path');

let U;

before(async () => {
    U = await import(pathToFileURL(path.join(__dirname, '..', 'ui', 'memory', 'undo.mjs')).href);
});

test('undo store clones before/after snapshots and pops in LIFO order', () => {
    const store = U.createUndoStore();
    const before = { s: 'old' };
    const after = { s: 'new' };
    assert.deepEqual(store.push({ tool: 'memory_patch', objectId: 'e1', before, after }), {
        ok: true,
        depth: 1,
    });
    before.s = 'mutated';
    after.s = 'mutated';
    assert.deepEqual(store.peek(), {
        tool: 'memory_patch',
        objectId: 'e1',
        before: { s: 'old' },
        after: { s: 'new' },
    });

    store.push({ tool: 'state_patch', objectId: 'alice.png', before: null, after: { rev: 1 } });
    assert.equal(store.size, 2);
    assert.equal(store.pop().tool, 'state_patch');
    assert.equal(store.pop().tool, 'memory_patch');
    assert.equal(store.pop(), null);
    assert.equal(store.peek(), null);
});

test('undo store clear empties the stack without touching snapshots', () => {
    const store = U.createUndoStore();
    store.push({ tool: 't', objectId: 'o', before: 1, after: 2 });
    const second = store.push({ tool: 't', objectId: 'p', before: 3, after: 4 });
    const got = store.pop();
    got.before = 999;
    assert.equal(second.depth, 2);
    store.clear();
    assert.equal(store.size, 0);
    assert.equal(store.peek(), null);
});

test('undo store rejects malformed records and uncloneable snapshots', () => {
    const store = U.createUndoStore();
    assert.equal(store.push(null).ok, false);
    assert.equal(store.push({ tool: '', objectId: 'o', before: 1, after: 2 }).ok, false);
    assert.equal(store.push({ tool: 't', objectId: 'o', before: 1 }).ok, false);
    assert.equal(store.push({ tool: 't', objectId: 'o', before: 1, after: 2, extra: 1 }).ok, false);
    assert.equal(store.push({ tool: 't', objectId: 'o', before: 1, after: () => {} }).reason, 'snapshot_not_cloneable');
    assert.equal(store.size, 0);
});
