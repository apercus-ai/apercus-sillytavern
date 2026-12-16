'use strict';

const { before, test } = require('node:test');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const path = require('node:path');

let C;

before(async () => {
    C = await import(pathToFileURL(path.join(__dirname, '..', 'ui', 'memory', 'compression.mjs')).href);
});

test('candidates order stale events first, then floors; protected newest floor is skipped', () => {
    const result = C.orderCompressionCandidates({
        staleEvents: [
            { messageids: [10, 12], tokens: 500 },
            { messageids: [3, 4], tokens: 400 },
        ],
        floors: [
            { messageid: 2, tokens: 100 },
            { messageid: 1, tokens: 100 },
            { messageid: 99, tokens: 100 },
        ],
        protectedMessageIds: [99],
    });

    assert.equal(result.ok, true);
    assert.deepEqual(result.units, [
        { kind: 'stale', messageids: [3, 4], tokens: 400 },
        { kind: 'stale', messageids: [10, 12], tokens: 500 },
        { kind: 'floor', messageids: [1], tokens: 100 },
        { kind: 'floor', messageids: [2], tokens: 100 },
    ]);
});

test('protected floor protection does not discard a stale event containing it', () => {
    const result = C.orderCompressionCandidates({
        staleEvents: [{ messageids: [99], tokens: 500 }],
        floors: [{ messageid: 99, tokens: 100 }],
        protectedMessageIds: [99],
    });

    assert.equal(result.ok, true);
    assert.deepEqual(result.units, [
        { kind: 'stale', messageids: [99], tokens: 500 },
    ]);
});

test('batches close when the next unit would exceed the request budget', () => {
    const result = C.planCompressionBatches({
        units: [
            { kind: 'floor', messageids: [1], tokens: 2000 },
            { kind: 'floor', messageids: [2], tokens: 2000 },
            { kind: 'floor', messageids: [3], tokens: 2000 },
            { kind: 'floor', messageids: [4], tokens: 2000 },
        ],
        requestTokenBudget: 10000,
        fixedRequestTokens: 2000,
        outputReserveTokens: 2048,
    });

    assert.equal(result.ok, true);
    assert.equal(result.availableTokens, 5952);
    assert.equal(result.batches.length, 2);
    assert.deepEqual(result.batches[0].messageids, [1, 2]);
    assert.equal(result.batches[0].totalTokens, 4000);
    assert.deepEqual(result.batches[1].messageids, [3, 4]);
    assert.equal(result.batches[1].totalTokens, 4000);
    assert.deepEqual(result.skipped, []);
    assert.deepEqual(result.remaining, []);
});

test('each stale event gets its own batch and floors pack separately', () => {
    const result = C.planCompressionBatches({
        units: [
            { kind: 'stale', messageids: [10, 11], tokens: 1000 },
            { kind: 'stale', messageids: [20], tokens: 500 },
            { kind: 'floor', messageids: [12], tokens: 1000 },
            { kind: 'floor', messageids: [13], tokens: 1000 },
        ],
        requestTokenBudget: 10000,
        fixedRequestTokens: 2000,
    });

    assert.equal(result.ok, true);
    assert.deepEqual(result.batches.map((batch) => batch.messageids), [[10, 11], [20], [12, 13]]);
});

test('a stale event at the batch cap stays for the next trigger', () => {
    const result = C.planCompressionBatches({
        units: [
            { kind: 'stale', messageids: [1], tokens: 100 },
            { kind: 'stale', messageids: [2], tokens: 100 },
            { kind: 'floor', messageids: [3], tokens: 100 },
        ],
        requestTokenBudget: 10000,
        fixedRequestTokens: 2000,
        maxBatches: 2,
    });

    assert.equal(result.ok, true);
    assert.deepEqual(result.batches.map((batch) => batch.messageids), [[1], [2]]);
    assert.deepEqual(result.remaining.map((unit) => unit.messageids), [[3]]);
});

test('oversized single units are skipped without blocking later units', () => {
    const result = C.planCompressionBatches({
        units: [
            { kind: 'floor', messageids: [1], tokens: 4000 },
            { kind: 'floor', messageids: [2], tokens: 6000 },
            { kind: 'floor', messageids: [3], tokens: 1000 },
        ],
        requestTokenBudget: 10000,
        fixedRequestTokens: 2000,
    });

    assert.equal(result.ok, true);
    assert.equal(result.availableTokens, 5952);
    assert.equal(result.batches.length, 1);
    assert.deepEqual(result.batches[0].messageids, [1, 3]);
    assert.deepEqual(result.skipped.map((unit) => unit.messageids), [[2]]);
});

test('a round stops at five batches and leaves remaining units for the next trigger', () => {
    const units = Array.from({ length: 7 }, (_, index) => ({
        kind: 'floor',
        messageids: [index],
        tokens: 3000,
    }));
    const result = C.planCompressionBatches({
        units,
        requestTokenBudget: 10000,
        fixedRequestTokens: 2000,
    });

    assert.equal(result.ok, true);
    assert.equal(result.batches.length, 5);
    assert.deepEqual(result.batches.map((batch) => batch.messageids), [[0], [1], [2], [3], [4]]);
    assert.deepEqual(result.remaining.map((unit) => unit.messageids), [[5], [6]]);
});

test('fixed request overhead beyond budget fails closed', () => {
    const result = C.planCompressionBatches({
        units: [],
        requestTokenBudget: 10000,
        fixedRequestTokens: 8000,
        outputReserveTokens: 2048,
    });

    assert.deepEqual(result, {
        ok: false,
        reason: 'fixed_over_budget',
        availableTokens: -48,
    });
});

test('no fitting units produces no empty batch', () => {
    const result = C.planCompressionBatches({
        units: [{ kind: 'floor', messageids: [1], tokens: 6000 }],
        requestTokenBudget: 10000,
        fixedRequestTokens: 2000,
    });

    assert.equal(result.ok, true);
    assert.deepEqual(result.batches, []);
    assert.deepEqual(result.skipped.map((unit) => unit.messageids), [[1]]);
});

test('invalid units fail closed', () => {
    const result = C.planCompressionBatches({
        units: [{ kind: 'other', messageids: [1], tokens: 100 }],
        requestTokenBudget: 10000,
        fixedRequestTokens: 2000,
    });

    assert.deepEqual(result, { ok: false, reason: 'unit_0_invalid' });
});
