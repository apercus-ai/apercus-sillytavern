'use strict';

const { before, test } = require('node:test');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const path = require('node:path');

let G;

before(async () => {
    G = await import(pathToFileURL(path.join(__dirname, '..', 'ui', 'memory', 'state-guard.mjs')).href);
});

const messages = [
    { messageid: 0, text: '第一楼', role: 'user', npc: null },
    { messageid: 1, text: '第二楼<!--apercus-recall-->', role: 'assistant', npc: 'alice.png' },
];

test('buildAnalysisSnapshot records message id, stripped-text hash, role and npc', async () => {
    const result = await G.buildAnalysisSnapshot(messages);
    assert.equal(result.ok, true);
    assert.equal(result.snapshot.length, 2);
    assert.equal(result.snapshot[0].messageid, 0);
    assert.match(result.snapshot[0].hash, /^[0-9a-f]{16}$/);
    assert.equal(result.snapshot[0].npc, null);
    assert.equal(result.snapshot[1].npc, 'alice.png');

    const plain = await G.buildAnalysisSnapshot([
        { messageid: 1, text: '第二楼', role: 'assistant', npc: 'alice.png' },
    ]);
    assert.equal(result.snapshot[1].hash, plain.snapshot[0].hash);
});

test('buildAnalysisSnapshot validates message input', async () => {
    assert.equal((await G.buildAnalysisSnapshot(null)).ok, false);
    assert.equal((await G.buildAnalysisSnapshot([{ messageid: -1, text: 'x', role: 'user' }])).ok, false);
    assert.equal((await G.buildAnalysisSnapshot([{ messageid: 0, text: 1, role: 'user' }])).ok, false);
    assert.equal((await G.buildAnalysisSnapshot([{ messageid: 0, text: 'x', role: '' }])).ok, false);
});

test('guardAnalysisWriteback allows unchanged rev, epoch, and sources', async () => {
    const { snapshot } = await G.buildAnalysisSnapshot(messages);
    const result = G.guardAnalysisWriteback({
        request: { epoch: 3, baseRev: 2, snapshot },
        current: { epoch: 3, rev: 2, snapshot },
    });
    assert.deepEqual(result, { ok: true });
});

test('guardAnalysisWriteback allows first analysis with base rev 0', async () => {
    const { snapshot } = await G.buildAnalysisSnapshot(messages);
    const result = G.guardAnalysisWriteback({
        request: { epoch: 0, baseRev: 0, snapshot },
        current: { epoch: 0, rev: 0, snapshot },
    });
    assert.deepEqual(result, { ok: true });
});

test('guardAnalysisWriteback rejects editing, epoch change, and rev change', async () => {
    const { snapshot } = await G.buildAnalysisSnapshot(messages);
    const request = { epoch: 3, baseRev: 2, snapshot };
    assert.equal(G.guardAnalysisWriteback({
        request,
        current: { epoch: 3, rev: 2, snapshot, editing: true },
    }).reason, 'user_editing');
    assert.equal(G.guardAnalysisWriteback({
        request,
        current: { epoch: 4, rev: 2, snapshot },
    }).reason, 'epoch_changed');
    assert.equal(G.guardAnalysisWriteback({
        request,
        current: { epoch: 3, rev: 3, snapshot },
    }).reason, 'rev_changed');
    assert.equal(G.guardAnalysisWriteback({
        request,
        current: { epoch: 4, rev: 3, snapshot, editing: true },
    }).reason, 'user_editing');
});

test('guardAnalysisWriteback rejects deletion, insertion, edit, swipe and npc changes', async () => {
    const { snapshot } = await G.buildAnalysisSnapshot(messages);
    const request = { epoch: 3, baseRev: 2, snapshot };

    const variants = [
        snapshot.slice(0, 1),
        [...snapshot, { messageid: 2, hash: '0'.repeat(16), role: 'user', npc: null }],
        [{ ...snapshot[0], hash: 'f'.repeat(16) }, snapshot[1]],
        [snapshot[0], { ...snapshot[1], messageid: 2 }],
        [snapshot[0], { ...snapshot[1], role: 'user' }],
        [snapshot[0], { ...snapshot[1], npc: 'bob.png' }],
        [snapshot[1], snapshot[0]],
    ];
    for (const currentSnapshot of variants) {
        const result = G.guardAnalysisWriteback({
            request,
            current: { epoch: 3, rev: 2, snapshot: currentSnapshot },
        });
        assert.deepEqual(result, { ok: false, reason: 'source_changed' });
    }
});

test('guardAnalysisWriteback fails closed on malformed input', async () => {
    const { snapshot } = await G.buildAnalysisSnapshot(messages);
    assert.equal(G.guardAnalysisWriteback(null).ok, false);
    assert.equal(G.guardAnalysisWriteback({
        request: { epoch: 0, baseRev: 0, snapshot },
        current: { epoch: 0, rev: 0, snapshot: 'bad' },
    }).reason, 'current_invalid');
    assert.equal(G.guardAnalysisWriteback({
        request: { epoch: 0, baseRev: 0, snapshot: [{ messageid: 0 }] },
        current: { epoch: 0, rev: 0, snapshot: [] },
    }).reason, 'request_invalid');
});
