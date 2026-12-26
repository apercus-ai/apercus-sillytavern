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
    { messageid: 0, hash: 'h0', role: 'user' },
    { messageid: 1, hash: 'h1', role: 'assistant' },
    { messageid: 2, hash: 'h2', role: 'user' },
    { messageid: 3, hash: 'h3', role: 'assistant' },
];

function entry(sources) {
    return { id: '1-1', status: 'ok', rev: 1, sources };
}

test('classifyReloadEntry keeps entries whose sources match at recorded positions', () => {
    const result = R.classifyReloadEntry(entry([
        { messageid: 1, hash: 'h1', role: 'assistant' },
        { messageid: 2, hash: 'h2', role: 'user' },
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
        { messageid: 0, hash: 'h3', role: 'assistant' },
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
        { messageid: 1, hash: 'h1', role: 'assistant' },
        { messageid: 0, hash: 'h2', role: 'user' },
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
        { messageid: 2, hash: 'zz', role: 'user' },
    ]), messages);
    assert.equal(missing.kind, 'orphan');
    assert.equal(missing.mapping, null);

    const duplicateMessages = [
        ...messages,
        { messageid: 4, hash: 'h3', role: 'assistant' },
    ];
    const duplicate = R.classifyReloadEntry(entry([
        { messageid: 1, hash: 'h3', role: 'assistant' },
    ]), duplicateMessages);
    assert.equal(duplicate.kind, 'orphan');

    const farMessages = [
        { messageid: 20, hash: 'h9', role: 'user' },
    ];
    const far = R.classifyReloadEntry(entry([
        { messageid: 1, hash: 'h9', role: 'user' },
    ]), farMessages);
    assert.equal(far.kind, 'orphan');
});

test('classifyReloadEntry validates entries and messages', () => {
    assert.equal(R.classifyReloadEntry(null, messages).ok, false);
    assert.equal(R.classifyReloadEntry(entry([]), messages).ok, false);
    assert.equal(R.classifyReloadEntry(entry([
        { messageid: 0, hash: 'h0', role: 'user' },
    ]), null).ok, false);
    assert.equal(R.classifyReloadEntry(entry([
        { messageid: 0, hash: 'h0', role: 'user' },
    ]), [{ messageid: 0, hash: 'h0', role: 1 }]).ok, false);
});

test('classifyReloadCoordinate keeps position, relocates unique ±5 match, rejects duplicate/out-of-window', () => {
    const views = [
        { messageid: 0, hash: 'h0' },
        { messageid: 1, hash: 'h1' },
        { messageid: 2, hash: 'h2' },
        { messageid: 3, hash: 'h2' },
        { messageid: 4, hash: 'h4' },
        { messageid: 5, hash: 'h5' },
        { messageid: 6, hash: 'h6' },
        { messageid: 7, hash: 'h7' },
        { messageid: 8, hash: 'h8' },
        { messageid: 9, hash: 'h9' },
        { messageid: 10, hash: 'h1' },
    ];

    // Recorded position still carries the hash: keep it even for duplicate bodies.
    assert.deepEqual(R.classifyReloadCoordinate({ messageid: 3, hash: 'h2' }, views), {
        ok: true, kind: 'positioned', messageid: 3, shift: 0,
    });
    // Unique match within ±5 relocates.
    assert.deepEqual(R.classifyReloadCoordinate({ messageid: 6, hash: 'h4' }, views), {
        ok: true, kind: 'relocated', messageid: 4, shift: -2,
    });
    // Two same-hash matches inside the window are ambiguous, never guessed.
    assert.deepEqual(R.classifyReloadCoordinate({ messageid: 5, hash: 'h2' }, views), {
        ok: true, kind: 'ambiguous', messageid: null, shift: null,
    });
    // One match in the window plus a duplicate farther away is still ambiguous.
    assert.deepEqual(R.classifyReloadCoordinate({ messageid: 8, hash: 'h1' }, views), {
        ok: true, kind: 'ambiguous', messageid: null, shift: null,
    });
    // A unique match farther than ±5 is out of window.
    assert.deepEqual(R.classifyReloadCoordinate({ messageid: 10, hash: 'h0' }, views), {
        ok: true, kind: 'out_of_window', messageid: null, shift: null,
    });
    // Absent hash is missing.
    assert.deepEqual(R.classifyReloadCoordinate({ messageid: 2, hash: 'absent' }, views), {
        ok: true, kind: 'missing', messageid: null, shift: null,
    });
});

test('classifyReloadCoordinate validates coordinates and message views', () => {
    assert.equal(R.classifyReloadCoordinate(null, []).ok, false);
    assert.equal(R.classifyReloadCoordinate({ messageid: -1, hash: 'h' }, []).ok, false);
    assert.equal(R.classifyReloadCoordinate({ messageid: 0, hash: '' }, []).ok, false);
    assert.equal(R.classifyReloadCoordinate({ messageid: 0, hash: 'h' }, null).ok, false);
    assert.equal(R.classifyReloadCoordinate({ messageid: 0, hash: 'h' }, [
        { messageid: 0, hash: 'h' },
        { messageid: 0, hash: 'h' },
    ]).ok, false);
});

test('planReloadEntries keeps positioned status, marks unique ±5 stale with proposals, and marks others orphan', () => {
    const views = [
        { messageid: 0, hash: 'x0', role: 'user' },
        { messageid: 1, hash: 'x1', role: 'assistant' },
        { messageid: 2, hash: 'h0', role: 'user' },
        { messageid: 3, hash: 'h1', role: 'assistant' },
    ];
    const entries = [
        { id: '1-1', status: 'stale', rev: 2, sources: [{ messageid: 0, hash: 'x0', role: 'user' }] },
        { id: '2-1', status: 'ok', rev: 1, sources: [{ messageid: 0, hash: 'h0', role: 'user' }] },
        { id: '3-1', status: 'ok', rev: 1, sources: [{ messageid: 0, hash: 'missing', role: 'user' }] },
    ];
    const result = R.planReloadEntries({ entries, messages: views });
    assert.equal(result.ok, true);
    assert.equal(result.changed, true);
    assert.deepEqual(result.positionedEntryIds, ['1-1']);
    assert.deepEqual(result.staleEntryIds, ['2-1']);
    assert.deepEqual(result.orphanEntryIds, ['3-1']);
    assert.deepEqual(result.proposals, [{ entryId: '2-1', mapping: [2] }]);
    assert.equal(result.entries[0].status, 'stale', 'positioned stale stays stale');
    assert.equal(result.entries[0].rev, 2);
    assert.equal(result.entries[1].status, 'stale');
    assert.equal(result.entries[1].rev, 2);
    assert.equal(result.entries[1].sources[0].messageid, 0, 'coordinates are not rewritten automatically');
    assert.equal(result.entries[2].status, 'orphan');
    assert.equal(result.entries[2].rev, 2);
});

test('planReloadCoordinates relocates unique ±5 hash records and leaves unresolvable records untouched', () => {
    const views = [
        { messageid: 0, hash: 'a0' },
        { messageid: 1, hash: 'a1' },
        { messageid: 2, hash: 'ex' },
        { messageid: 3, hash: 'f1' },
        { messageid: 4, hash: 'f2' },
        { messageid: 5, hash: 'last' },
        { messageid: 6, hash: 'dup' },
        { messageid: 7, hash: 'dup' },
    ];
    const result = R.planReloadCoordinates({
        excluded: [
            { messageid: 0, hash: 'ex', batchId: 1, at: 1 },
            { messageid: 0, hash: 'absent', batchId: 1, at: 1 },
        ],
        failures: [{
            id: 'auto-1-1',
            kind: 'request_failed',
            messageids: [0, 1],
            hashes: ['f1', 'f2'],
            at: 1,
        }],
        lastCompression: {
            batchId: 1,
            fromMessageid: 0,
            toMessageid: 0,
            endBoundaryHash: 'last',
        },
        messages: views,
    });
    assert.equal(result.ok, true);
    assert.equal(result.excludedChanged, true);
    assert.equal(result.excluded[0].messageid, 2);
    assert.equal(result.excluded[1].messageid, 0, 'missing hash stays untouched');
    assert.equal(result.failuresChanged, true);
    assert.deepEqual(result.failures[0].messageids, [3, 4]);
    assert.equal(result.lastCompressionChanged, true);
    assert.equal(result.lastCompression.fromMessageid, 5);
    assert.equal(result.lastCompression.toMessageid, 5);
    assert.equal(result.relocated.excluded, 1);
    assert.equal(result.relocated.failures, 2);
    assert.equal(result.relocated.lastCompression, 1);
    assert.equal(result.unavailable.excluded, 1);

    const unavailable = R.planReloadCoordinates({
        excluded: [{ messageid: 0, hash: 'dup', batchId: 1, at: 1 }],
        failures: [],
        lastCompression: null,
        messages: views,
    });
    assert.equal(unavailable.excludedChanged, false);
    assert.equal(unavailable.excluded[0].messageid, 0);
    assert.equal(unavailable.unavailable.excluded, 1);
});
