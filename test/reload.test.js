'use strict';

const { before, test } = require('node:test');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const path = require('node:path');

let R;

before(async () => {
    R = await import(pathToFileURL(path.join(__dirname, '..', 'ui', 'memory', 'reload.mjs')).href);
});

const messages = [
    { messageid: 0, hash: 'h0', role: 'user', npc: null },
    { messageid: 1, hash: 'h1', role: 'assistant', npc: 'alice.png' },
    { messageid: 2, hash: 'h2', role: 'user', npc: null },
    { messageid: 3, hash: 'h3', role: 'assistant', npc: 'alice.png' },
];

function entry(sources) {
    return { id: '1-1', status: 'ok', rev: 1, sources };
}

test('classifyReloadEntry keeps entries whose sources match at recorded positions', () => {
    const result = R.classifyReloadEntry(entry([
        { messageid: 1, hash: 'h1', role: 'assistant', npc: 'alice.png' },
        { messageid: 2, hash: 'h2', role: 'user', npc: null },
    ]), messages);
    assert.deepEqual(result, {
        ok: true,
        entryId: '1-1',
        kind: 'positioned',
        mapping: [1, 2],
        needsConfirm: false,
    });
});

test('classifyReloadEntry marks stale for a unique match within ±5 and proposes mapping', () => {
    const result = R.classifyReloadEntry(entry([
        { messageid: 0, hash: 'h3', role: 'assistant', npc: 'alice.png' },
    ]), messages);
    assert.deepEqual(result, {
        ok: true,
        entryId: '1-1',
        kind: 'stale',
        mapping: [3],
        needsConfirm: true,
    });
});

test('classifyReloadEntry mixes positioned and within-window sources as stale', () => {
    const result = R.classifyReloadEntry(entry([
        { messageid: 1, hash: 'h1', role: 'assistant', npc: 'alice.png' },
        { messageid: 0, hash: 'h2', role: 'user', npc: null },
    ]), messages);
    assert.deepEqual(result, {
        ok: true,
        entryId: '1-1',
        kind: 'stale',
        mapping: [1, 2],
        needsConfirm: true,
    });
});

test('classifyReloadEntry marks orphan when missing, duplicated or outside ±5', () => {
    const missing = R.classifyReloadEntry(entry([
        { messageid: 2, hash: 'zz', role: 'user', npc: null },
    ]), messages);
    assert.equal(missing.kind, 'orphan');
    assert.equal(missing.mapping, null);

    const duplicateMessages = [
        ...messages,
        { messageid: 4, hash: 'h3', role: 'assistant', npc: 'alice.png' },
    ];
    const duplicate = R.classifyReloadEntry(entry([
        { messageid: 1, hash: 'h3', role: 'assistant', npc: 'alice.png' },
    ]), duplicateMessages);
    assert.equal(duplicate.kind, 'orphan');

    const farMessages = [
        { messageid: 20, hash: 'h9', role: 'user', npc: null },
    ];
    const far = R.classifyReloadEntry(entry([
        { messageid: 1, hash: 'h9', role: 'user', npc: null },
    ]), farMessages);
    assert.equal(far.kind, 'orphan');
});

test('classifyReloadEntry validates entries and messages', () => {
    assert.equal(R.classifyReloadEntry(null, messages).ok, false);
    assert.equal(R.classifyReloadEntry(entry([]), messages).ok, false);
    assert.equal(R.classifyReloadEntry(entry([
        { messageid: 0, hash: 'h0', role: 'user', npc: null },
    ]), null).ok, false);
    assert.equal(R.classifyReloadEntry(entry([
        { messageid: 0, hash: 'h0', role: 'user', npc: null },
    ]), [{ messageid: 0, hash: 'h0', role: 'user', npc: 1 }]).ok, false);
});
