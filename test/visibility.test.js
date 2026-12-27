'use strict';

const { before, test } = require('node:test');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const path = require('node:path');

let V;

before(async () => {
    V = await import(pathToFileURL(path.join(__dirname, '..', 'ui', 'memory', 'visibility.mjs')).href);
});

function source(messageid, overrides = {}) {
    return {
        messageid,
        hash: `h${messageid}`,
        role: 'assistant',
        hiddenByMemory: true,
        ...overrides,
    };
}

function message(messageid, overrides = {}) {
    return {
        messageid,
        hash: `h${messageid}`,
        role: 'assistant',
        is_system: true,
        ...overrides,
    };
}

function entry(id, sources, overrides = {}) {
    return { id, status: 'ok', rev: 1, sources, ...overrides };
}

test('unchanged sources map to their recorded positions', () => {
    const result = V.classifyEntrySources(
        entry('e1', [source(0), source(1)]),
        [message(0), message(1)],
    );
    assert.equal(result.ok, true);
    assert.equal(result.kind, 'unchanged');
    assert.deepEqual(result.mapping, [0, 1]);
});

test('deleting an earlier floor produces a unique negative relocation', () => {
    const result = V.classifyEntrySources(
        entry('e1', [source(1), source(2)]),
        [message(0, { hash: 'h1' }), message(1, { hash: 'h2' })],
    );
    assert.equal(result.ok, true);
    assert.equal(result.kind, 'relocated');
    assert.equal(result.shift, -1);
    assert.deepEqual(result.mapping, [0, 1]);
});

test('insertion inside the range is ambiguous instead of being auto-relocated', () => {
    const result = V.classifyEntrySources(
        entry('e1', [source(1)]),
        [
            message(0, { hash: 'new' }),
            message(1, { hash: 'other' }),
            message(2, { hash: 'h1' }),
        ],
    );
    assert.equal(result.ok, true);
    assert.equal(result.kind, 'ambiguous');
    assert.equal(result.mapping, null);
});

test('multiple negative displacements are ambiguous', () => {
    const result = V.classifyEntrySources(
        entry('e1', [source(3)]),
        [
            message(0, { hash: 'other' }),
            message(1, { hash: 'h3' }),
            message(2, { hash: 'h3' }),
        ],
    );
    assert.equal(result.ok, true);
    assert.equal(result.kind, 'ambiguous');
});

test('a source with no matching identity is missing', () => {
    const result = V.classifyEntrySources(
        entry('e1', [source(0, { hash: 'gone' })]),
        [message(0)],
    );
    assert.equal(result.ok, true);
    assert.equal(result.kind, 'missing');
});

test('user-unhidden source marks the entry stale and returns remaining hidden sources', () => {
    const result = V.planVisibilityScan({
        entries: [entry('e1', [source(0), source(1)])],
        messages: [
            message(0, { is_system: false }),
            message(1),
        ],
    });
    assert.equal(result.ok, true);
    assert.deepEqual(result.staleEntries, [{ entryId: 'e1', unhideMessageIds: [1] }]);
    assert.deepEqual(result.validEntryIds, []);
});

test('hidden message with false flag is repaired without being treated as stale', () => {
    const result = V.planVisibilityScan({
        entries: [entry('e1', [source(0, { hiddenByMemory: false })])],
        messages: [message(0)],
    });
    assert.equal(result.ok, true);
    assert.deepEqual(result.markHiddenByMemory, [{ entryId: 'e1', messageid: 0 }]);
    assert.deepEqual(result.staleEntries, []);
    assert.deepEqual(result.validEntryIds, []);
});

test('fully hidden matching entry is valid', () => {
    const result = V.planVisibilityScan({
        entries: [entry('e1', [source(0), source(1)])],
        messages: [message(0), message(1)],
    });
    assert.equal(result.ok, true);
    assert.deepEqual(result.validEntryIds, ['e1']);
});

test('relocated entries report their new mapping', () => {
    const result = V.planVisibilityScan({
        entries: [entry('e1', [source(1), source(2)])],
        messages: [
            message(0, { hash: 'h1' }),
            message(1, { hash: 'h2' }),
        ],
    });
    assert.equal(result.ok, true);
    assert.deepEqual(result.relocated, [{ entryId: 'e1', mapping: [0, 1], shift: -1 }]);
});

test('hide readback only sets hiddenByMemory on sources read back as hidden', () => {
    const result = V.applyHideReadback(
        entry('e1', [source(0, { hiddenByMemory: false }), source(1, { hiddenByMemory: false })]),
        { 0: true, 1: false },
    );
    assert.equal(result.ok, true);
    assert.equal(result.allHidden, false);
    assert.equal(result.entry.sources[0].hiddenByMemory, true);
    assert.equal(result.entry.sources[1].hiddenByMemory, false);

    const full = V.applyHideReadback(
        entry('e2', [source(0, { hiddenByMemory: false }), source(1, { hiddenByMemory: false })]),
        new Map([[0, true], [1, true]]),
    );
    assert.equal(full.ok, true);
    assert.equal(full.allHidden, true);
});

test('markEntryStale updates identities, clears hidden flags, and increments rev', () => {
    const result = V.markEntryStale(
        entry('e1', [source(0, { hiddenByMemory: true })], { rev: 2 }),
        [{ hash: 'new-hash', role: 'assistant' }],
    );
    assert.equal(result.ok, true);
    assert.equal(result.entry.status, 'stale');
    assert.equal(result.entry.rev, 3);
    assert.equal(result.entry.sources[0].hash, 'new-hash');
    assert.equal(Object.hasOwn(result.entry.sources[0], 'npc'), false);
    assert.equal(result.entry.sources[0].hiddenByMemory, false);
});

test('markEntryStalePreserveHidden marks stale and keeps recorded hiddenByMemory flags', () => {
    const input = entry('e1', [
        source(0, { hiddenByMemory: true }),
        source(1, { hiddenByMemory: false }),
    ], { rev: 4 });
    const result = V.markEntryStalePreserveHidden(input);
    assert.equal(result.ok, true);
    assert.equal(result.entry.status, 'stale');
    assert.equal(result.entry.rev, 5);
    assert.deepEqual(result.entry.sources.map((item) => item.hiddenByMemory), [true, false]);
    assert.equal(input.status, 'ok', 'input entry is not mutated');
    assert.equal(input.rev, 4);
    assert.equal(V.markEntryStalePreserveHidden(null).ok, false);
});

test('planHideRanges merges only consecutive source messageids', () => {
    assert.deepEqual(V.planHideRanges([5, 3, 4, 4, 9, 10]), {
        ok: true,
        ranges: [
            { start: 3, end: 5 },
            { start: 9, end: 10 },
        ],
    });
    assert.deepEqual(V.planHideRanges([]), { ok: true, ranges: [] });
    assert.deepEqual(V.planHideRanges([7]), { ok: true, ranges: [{ start: 7, end: 7 }] });
});

test('planHideRanges fails closed on invalid message ids', () => {
    assert.equal(V.planHideRanges(null).ok, false);
    assert.equal(V.planHideRanges([0, -1]).ok, false);
    assert.equal(V.planHideRanges([0, 1.5]).ok, false);
});

test('filterVisibleStoryMessages excludes hidden, ignored and tool invocation messages', () => {
    const ignored = { messageid: 1, text: 'ignored', is_system: false, extra: {} };
    ignored.extra[Symbol.for('ignore')] = true;
    const result = V.filterVisibleStoryMessages([
        { messageid: 0, text: 'visible', is_system: false, extra: {} },
        { messageid: 1, text: 'hidden', is_system: true, extra: {} },
        ignored,
        { messageid: 3, text: 'tool', is_system: false, extra: { tool_invocations: [] } },
        { messageid: 4, text: 'visible2' },
        { messageid: 5, text: 'role tool', role: 'tool' },
    ]);
    assert.equal(result.ok, true);
    assert.deepEqual(result.messages.map((message) => message.messageid), [0, 4]);
    assert.equal(V.isVisibleStoryMessage(null), false);
    assert.equal(V.filterVisibleStoryMessages(null).ok, false);
    assert.equal(V.filterVisibleStoryMessages([null]).ok, false);
});
