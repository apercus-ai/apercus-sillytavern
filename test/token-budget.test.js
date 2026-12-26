'use strict';

const { before, test } = require('node:test');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const path = require('node:path');

let B;

before(async () => {
    B = await import(pathToFileURL(path.join(__dirname, '..', 'ui', 'token', 'budget.mjs')).href);
});

test('roundTo512 rounds to the nearest 512 token unit', () => {
    assert.equal(B.roundTo512(0), 0);
    assert.equal(B.roundTo512(255), 0);
    assert.equal(B.roundTo512(256), 512);
    assert.equal(B.roundTo512(768), 1024);
    assert.equal(B.roundTo512(59850), 59904);
    assert.equal(B.roundTo512(-1), null);
    assert.equal(B.roundTo512(1.5), null);
});

test('estimateNextRequest sums the four documented components', () => {
    const result = B.estimateNextRequest({
        fixedTokens: 20000,
        historyTokens: 30000,
        recallReserve: 3000,
        draftTokens: 512,
    });
    assert.equal(result.ok, true);
    assert.equal(result.total, 53512);
    assert.equal(result.roundedTotal, 53760);
    assert.deepEqual(result.breakdown, {
        fixedTokens: 20000,
        historyTokens: 30000,
        recallReserve: 3000,
        draftTokens: 512,
    });
});

test('default trigger is 63000 * 0.95 = 59850', () => {
    const base = {
        fixedTokens: 0,
        recallReserve: 0,
        draftTokens: 0,
        contextTokenBudget: 63000,
        compressionTriggerRatio: 0.95,
        compressionTargetTokens: 40000,
    };

    const below = B.planCompression({ ...base, messages: [{ messageid: 0, tokens: 59849 }] });
    assert.equal(below.ok, true);
    assert.equal(below.triggered, false);
    assert.equal(below.compressCount, 0);

    const at = B.planCompression({ ...base, messages: [{ messageid: 0, tokens: 59850 }] });
    assert.equal(at.ok, true);
    assert.equal(at.triggered, true);
    assert.equal(at.trigger, 59850);
});

test('whole-floor retention uses 512 rounding and fixed injections', () => {
    const messages = Array.from({ length: 20 }, (_, index) => ({
        messageid: index,
        tokens: 3000,
    }));
    const result = B.planCompression({
        fixedTokens: 20000,
        messages,
        recallReserve: 3000,
        draftTokens: 512,
        contextTokenBudget: 63000,
        compressionTriggerRatio: 0.95,
        compressionTargetTokens: 40000,
    });

    assert.equal(result.ok, true);
    assert.equal(result.triggered, true);
    assert.equal(result.historyTarget, 16488);
    assert.equal(result.keepCount, 5);
    assert.equal(result.retainedHistoryTokens, 15000);
    assert.equal(result.compressCount, 15);
    assert.deepEqual(result.compressMessageIds, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14]);
    assert.equal(result.roundedTotal, 38400);
});

test('newest floor is always retained even when it alone exceeds the target', () => {
    const result = B.planCompression({
        fixedTokens: 62000,
        messages: [
            { messageid: 100, tokens: 1000 },
            { messageid: 200, tokens: 1000 },
        ],
        recallReserve: 3000,
        draftTokens: 512,
        contextTokenBudget: 63000,
        compressionTriggerRatio: 0.95,
        compressionTargetTokens: 40000,
    });

    assert.equal(result.ok, true);
    assert.equal(result.triggered, true);
    assert.equal(result.keepCount, 1);
    assert.equal(result.compressCount, 1);
    assert.deepEqual(result.compressMessageIds, [100]);
    assert.equal(result.retainedHistoryTokens, 1000);
});

test('all visible floors stay when the trigger fires but they fit the target', () => {
    const result = B.planCompression({
        fixedTokens: 9000,
        messages: [
            { messageid: 0, tokens: 1000 },
            { messageid: 1, tokens: 1000 },
            { messageid: 2, tokens: 1000 },
        ],
        recallReserve: 0,
        draftTokens: 0,
        contextTokenBudget: 10000,
        compressionTriggerRatio: 0.95,
        compressionTargetTokens: 40000,
    });

    assert.equal(result.ok, true);
    assert.equal(result.triggered, true);
    assert.equal(result.keepCount, 3);
    assert.equal(result.compressCount, 0);
    assert.deepEqual(result.compressMessageIds, []);
});

test('fixed injection alone over trigger is reported but still follows boundary rules', () => {
    const result = B.planCompression({
        fixedTokens: 65000,
        messages: [{ messageid: 0, tokens: 100 }],
        recallReserve: 3000,
        draftTokens: 512,
        contextTokenBudget: 63000,
        compressionTriggerRatio: 0.95,
        compressionTargetTokens: 40000,
    });

    assert.equal(result.ok, true);
    assert.equal(result.triggered, true);
    assert.equal(result.fixedOverTrigger, true);
    assert.equal(result.keepCount, 1);
    assert.equal(result.compressCount, 0);
});

test('below trigger keeps every floor and reports the remaining history target', () => {
    const result = B.planCompression({
        fixedTokens: 10000,
        messages: [{ messageid: 0, tokens: 1000 }],
        recallReserve: 0,
        draftTokens: 0,
        contextTokenBudget: 63000,
        compressionTriggerRatio: 0.95,
        compressionTargetTokens: 40000,
    });

    assert.equal(result.ok, true);
    assert.equal(result.triggered, false);
    assert.equal(result.historyTarget, 30000);
    assert.equal(result.keepCount, 1);
    assert.equal(result.compressCount, 0);
});

test('non-ascending or non-integer message ids fail closed', () => {
    const base = {
        fixedTokens: 1000,
        recallReserve: 0,
        draftTokens: 0,
        contextTokenBudget: 63000,
        compressionTriggerRatio: 0.95,
        compressionTargetTokens: 40000,
    };
    assert.equal(B.planCompression({
        ...base,
        messages: [{ messageid: 2, tokens: 100 }, { messageid: 1, tokens: 100 }],
    }).reason, 'messages_not_ascending');
    assert.equal(B.planCompression({
        ...base,
        messages: [{ messageid: 1, tokens: 100 }, { messageid: 1, tokens: 100 }],
    }).reason, 'messages_not_ascending');
    assert.equal(B.planCompression({
        ...base,
        messages: [{ messageid: 'old', tokens: 100 }],
    }).reason, 'message_0_invalid');
});

test('invalid input fails closed instead of producing a plan', () => {
    assert.deepEqual(
        B.planCompression({
            fixedTokens: -1,
            messages: [],
            recallReserve: 0,
            draftTokens: 0,
            contextTokenBudget: 63000,
            compressionTriggerRatio: 0.95,
            compressionTargetTokens: 40000,
        }),
        { ok: false, reason: 'fixedTokens_invalid' },
    );

    assert.deepEqual(
        B.planCompression({
            fixedTokens: 0,
            messages: [{ messageid: 0, tokens: -1 }],
            recallReserve: 0,
            draftTokens: 0,
            contextTokenBudget: 63000,
            compressionTriggerRatio: 0.95,
            compressionTargetTokens: 40000,
        }),
        { ok: false, reason: 'message_0_invalid' },
    );
});

test('effectiveRecallTokens follows the §4.5 formula and fixed 512 margin', () => {
    const base = {
        contextTokenBudget: 1524,
        fixedTokens: 400,
        historyTokens: 100,
        draftTokens: 512,
        maxInjectTokens: 1000,
    };
    // 1524 - 400 - 100 - 512 - 512 = 0: zero headroom injects nothing.
    assert.deepEqual(B.effectiveRecallTokens(base), {
        ok: true,
        tokens: 0,
        remainingTokens: 0,
        cappedByMaxInjectTokens: false,
    });
    // Over-budget clamps the remaining tokens to zero, never negative.
    assert.equal(B.effectiveRecallTokens({ ...base, contextTokenBudget: 1000 }).tokens, 0);
    // Insufficient headroom keeps the exact remaining value for planning.
    assert.deepEqual(B.effectiveRecallTokens({ ...base, contextTokenBudget: 1574 }), {
        ok: true,
        tokens: 50,
        remainingTokens: 50,
        cappedByMaxInjectTokens: false,
    });
    // Exactly maxInjectTokens is not capped.
    const exactCap = B.effectiveRecallTokens({
        ...base,
        contextTokenBudget: 1524 + 1000,
    });
    assert.deepEqual(exactCap, {
        ok: true,
        tokens: 1000,
        remainingTokens: 1000,
        cappedByMaxInjectTokens: false,
    });
    // Headroom above maxInjectTokens is capped and flagged.
    const overCap = B.effectiveRecallTokens({
        ...base,
        contextTokenBudget: 1524 + 1200,
    });
    assert.deepEqual(overCap, {
        ok: true,
        tokens: 1000,
        remainingTokens: 1200,
        cappedByMaxInjectTokens: true,
    });
    // A larger draft reduces the ceiling one-for-one after the 512 margin.
    const withDraft = B.effectiveRecallTokens({
        ...base,
        contextTokenBudget: 2024,
        draftTokens: 800,
    });
    assert.equal(withDraft.tokens, 2024 - 400 - 100 - 800 - 512);
});

test('effectiveRecallTokens rejects missing or invalid components', () => {
    const base = {
        contextTokenBudget: 63000,
        fixedTokens: 1000,
        historyTokens: 2000,
        draftTokens: 512,
        maxInjectTokens: 24000,
    };
    assert.deepEqual(B.effectiveRecallTokens(null), { ok: false, reason: 'input_invalid' });
    assert.equal(B.effectiveRecallTokens({ ...base, contextTokenBudget: 0 }).reason, 'contextTokenBudget_invalid');
    assert.equal(B.effectiveRecallTokens({ ...base, maxInjectTokens: 0 }).reason, 'maxInjectTokens_invalid');
    assert.equal(B.effectiveRecallTokens({ ...base, fixedTokens: -1 }).reason, 'fixedTokens_invalid');
    assert.equal(B.effectiveRecallTokens({ ...base, historyTokens: undefined }).reason, 'historyTokens_invalid');
    assert.equal(B.effectiveRecallTokens({ ...base, draftTokens: 1.5 }).reason, 'draftTokens_invalid');
});
