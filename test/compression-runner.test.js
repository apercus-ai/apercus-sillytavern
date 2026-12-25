'use strict';

const { before, test } = require('node:test');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const path = require('node:path');

let CR;

before(async () => {
    CR = await import(pathToFileURL(path.join(__dirname, '..', 'ui', 'memory', 'compression-runner.mjs')).href);
});

const config = {
    contextTokenBudget: 63000,
    compressionTriggerRatio: 0.95,
    compressionTargetTokens: 40000,
    requestTokenBudget: 70000,
};

function messages(count, tokensEach = 3000) {
    return Array.from({ length: count }, (_, index) => ({
        messageid: index,
        text: '字'.repeat(tokensEach),
    }));
}

function baseInput(overrides = {}) {
    const requests = [];
    const applied = [];
    const failures = [];
    let summaryCalls = 0;
    const input = {
        config,
        fixedTokens: 10000,
        recallReserve: 3000,
        draftTokens: 512,
        fixedRequestTokens: 40000,
        messages: messages(20),
        countTokens: async (text) => text.length,
        buildRequest: async (batch) => ({ messageids: [...batch.messageids] }),
        requestSummary: async (request) => {
            summaryCalls += 1;
            requests.push(request);
            return { ok: true, text: 'events' };
        },
        parseEvents: async (text, batch) => ({
            ok: true,
            events: batch.units.map((unit) => ({ messageids: [...unit.messageids] })),
        }),
        applyBatch: async (batch, events) => {
            applied.push({ messageids: batch.messageids, events });
            return { ok: true };
        },
        onFailure: (info) => {
            failures.push(info);
        },
        ...overrides,
    };
    return {
        input,
        requests,
        applied,
        failures,
        get summaryCalls() { return summaryCalls; },
    };
}

test('triggered round plans whole-floor batches, calls the model per batch and applies events', async () => {
    const ctx = baseInput();
    const result = await CR.runCompressionRound(ctx.input);

    assert.equal(result.ok, true);
    assert.equal(result.triggered, true);
    assert.equal(result.plan.keepCount, 8);
    assert.equal(result.plan.compressCount, 12);
    assert.equal(result.availableTokens, 27952);
    assert.equal(result.batchesPlanned, 2);
    assert.equal(result.batchesRun, 2);
    assert.equal(result.pausedByFailure, false);
    assert.equal(result.failures.length, 0);

    assert.equal(ctx.requests.length, 2);
    assert.deepEqual(ctx.requests[0].messageids, [0, 1, 2, 3, 4, 5, 6, 7, 8]);
    assert.deepEqual(ctx.requests[1].messageids, [9, 10, 11]);
    assert.equal(ctx.applied.length, 2);
});

test('stale events are ordered before floors and run as their own batch', async () => {
    const ctx = baseInput({
        staleEvents: [{ messageids: [100], tokens: 500 }],
    });
    const result = await CR.runCompressionRound(ctx.input);
    assert.equal(result.ok, true);
    assert.equal(result.batchesPlanned, 3);
    assert.deepEqual(ctx.requests[0].messageids, [100]);
    assert.deepEqual(ctx.requests[1].messageids, [0, 1, 2, 3, 4, 5, 6, 7, 8]);
    assert.deepEqual(ctx.requests[2].messageids, [9, 10, 11]);
});

test('below the trigger no model request is made and every floor is kept', async () => {
    const ctx = baseInput({ messages: messages(3) });
    const result = await CR.runCompressionRound(ctx.input);
    assert.equal(result.ok, true);
    assert.equal(result.triggered, false);
    assert.equal(result.historyTokens, 9000);
    assert.equal(ctx.summaryCalls, 0);
    assert.equal(ctx.applied.length, 0);
});

test('a failed request is retried once and then the batch applies', async () => {
    let calls = 0;
    const ctx = baseInput({
        requestSummary: async () => {
            calls += 1;
            if (calls === 1) return { ok: false, kind: 'http_error' };
            return { ok: true, text: 'events' };
        },
    });
    const result = await CR.runCompressionRound(ctx.input);
    assert.equal(result.ok, true);
    assert.equal(result.batchesRun, 2);
    assert.equal(result.pausedByFailure, false);
    assert.equal(calls, 3); // batch 1: fail + retry; batch 2: ok
});

test('invalid output twice records a failure, pauses and stops later batches', async () => {
    const ctx = baseInput({
        parseEvents: async () => ({ ok: false, kind: 'invalid_output' }),
    });
    const result = await CR.runCompressionRound(ctx.input);
    assert.equal(result.ok, true);
    assert.equal(result.pausedByFailure, true);
    assert.equal(result.batchesRun, 0);
    assert.equal(ctx.summaryCalls, 2);
    assert.equal(ctx.failures.length, 1);
    assert.equal(ctx.failures[0].kind, 'invalid_output');
    assert.deepEqual(ctx.failures[0].batch.messageids, [0, 1, 2, 3, 4, 5, 6, 7, 8]);
});

test('hook exceptions are recorded as failures instead of escaping', async () => {
    const ctx = baseInput({
        requestSummary: async () => { throw new Error('network'); },
    });
    const result = await CR.runCompressionRound(ctx.input);
    assert.equal(result.ok, true);
    assert.equal(result.pausedByFailure, true);
    assert.equal(ctx.failures.length, 1);
    assert.equal(ctx.failures[0].kind, 'request_failed');

    const parseThrows = baseInput({
        parseEvents: async () => { throw new Error('schema'); },
    });
    const parsed = await CR.runCompressionRound(parseThrows.input);
    assert.equal(parsed.failures[0].kind, 'invalid_output');

    const applyThrows = baseInput({
        applyBatch: async () => { throw new Error('write'); },
    });
    const applied = await CR.runCompressionRound(applyThrows.input);
    assert.equal(applied.failures[0].kind, 'apply_failed');

    const failureThrows = baseInput({
        requestSummary: async () => ({ ok: false, kind: 'http_error' }),
        onFailure: () => { throw new Error('disk'); },
    });
    const recorded = await CR.runCompressionRound(failureThrows.input);
    assert.equal(recorded.pausedByFailure, true);
});

test('an existing failure pause stops the round before any request', async () => {
    const ctx = baseInput({ isPaused: () => true });
    const result = await CR.runCompressionRound(ctx.input);
    assert.equal(result.ok, true);
    assert.equal(result.stoppedByPause, true);
    assert.equal(ctx.summaryCalls, 0);
});

test('source-change discard is neither retried nor paused', async () => {
    let applies = 0;
    const ctx = baseInput({
        applyBatch: async () => {
            applies += 1;
            return applies === 1 ? { ok: false, kind: 'source_changed', pause: false } : { ok: true };
        },
    });
    const result = await CR.runCompressionRound(ctx.input);
    assert.equal(result.ok, true);
    assert.equal(result.batchesDiscarded, 1);
    assert.equal(result.batchesRun, 1);
    assert.equal(result.pausedByFailure, false);
    assert.equal(ctx.failures.length, 0);
    assert.equal(ctx.summaryCalls, 2); // one per batch; the discard is not retried
});

test('invalid inputs fail closed before counting', async () => {
    const ctx = baseInput();
    assert.equal((await CR.runCompressionRound(null)).reason, 'input_invalid');
    assert.equal((await CR.runCompressionRound({ ...ctx.input, config: {} })).reason,
        'contextTokenBudget_invalid');
    assert.equal((await CR.runCompressionRound({ ...ctx.input, countTokens: null })).reason,
        'countTokens_invalid');
    assert.equal((await CR.runCompressionRound({
        ...ctx.input,
        countTokens: async () => -1,
    })).reason, 'count_0_invalid');
    // Zero tokens for non-empty text is a counting failure.
    assert.equal((await CR.runCompressionRound({
        ...ctx.input,
        countTokens: async () => 0,
    })).reason, 'count_0_invalid');
    // A throwing counter fails closed instead of escaping the round.
    assert.equal((await CR.runCompressionRound({
        ...ctx.input,
        countTokens: async () => { throw new Error('counter down'); },
    })).reason, 'count_0_failed');
});

test('a pause raised between attempts stops the round without counting the batch', async () => {
    let paused = false;
    let calls = 0;
    const ctx = baseInput({
        requestSummary: async () => {
            calls += 1;
            paused = true;
            return { ok: false, kind: 'gateway_5xx' };
        },
    });
    ctx.input.isPaused = () => paused;
    const result = await CR.runCompressionRound(ctx.input);
    assert.equal(result.ok, true);
    assert.equal(result.stoppedByPause, true);
    assert.equal(result.batchesRun, 0);
    assert.equal(result.pausedByFailure, false);
    assert.equal(calls, 1);
});

test('a throwing pause predicate stops the round before any request', async () => {
    const ctx = baseInput();
    ctx.input.isPaused = () => { throw new Error('state unreadable'); };
    const result = await CR.runCompressionRound(ctx.input);
    assert.equal(result.ok, true);
    assert.equal(result.stoppedByPause, true);
    assert.equal(ctx.summaryCalls, 0);
});
