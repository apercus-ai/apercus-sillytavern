'use strict';

const { before, test } = require('node:test');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const path = require('node:path');

let MS;

before(async () => {
    MS = await import(pathToFileURL(path.join(__dirname, '..', 'ui', 'memory', 'memory-store.mjs')).href);
});

test('recall, epoch and batch id helpers round-trip and fail closed', () => {
    const metadata = {};
    assert.equal(MS.readMemoryEpoch(metadata), 0);
    assert.equal(MS.readRecall(metadata), null);
    assert.equal(MS.writeRecall(metadata, { status: 'timeout' }).ok, false);

    assert.equal(MS.writeRecall(metadata, {
        status: 'empty', requestId: 'r1', epoch: 0, matches: [], consumed: true,
    }).ok, true);
    assert.equal(MS.readRecall(metadata).status, 'empty');
    assert.equal(MS.bumpMemoryEpoch(metadata).epoch, 1);

    const first = MS.allocateBatchId(metadata);
    assert.equal(first.batchId, 1);
    const second = MS.allocateBatchId(metadata);
    assert.equal(second.batchId, 2);
    metadata.apercus_memory.excluded = [{ messageid: 0, hash: '0'.repeat(16), batchId: 9, at: 1 }];
    delete metadata.apercus_memory.nextBatchId;
    assert.equal(MS.allocateBatchId(metadata).batchId, 10);
});

test('failures keep only the newest ten and unknown entries do not break reads', () => {
    const metadata = { apercus_memory: { entries: [{ invalid: true }] } };
    for (let index = 0; index < 12; index += 1) {
        const recorded = MS.recordFailure(metadata, {
            id: `f${index}`,
            at: index,
            kind: 'request_failed',
            messageids: [index],
            hashes: [index.toString(16).padStart(16, '0')],
        });
        assert.equal(recorded.ok, true);
    }
    const failures = MS.readFailures(metadata).failures;
    assert.equal(failures.length, 10);
    assert.equal(failures[0].id, 'f2');
    assert.equal(failures[9].id, 'f11');
    assert.equal(MS.readValidEntries(metadata).entries.length, 0);
    assert.equal(MS.removeFailure(metadata, 'f11').failures.length, 9);
});
