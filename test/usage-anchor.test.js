'use strict';

const { before, test } = require('node:test');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const path = require('node:path');

let U;
let M;
let LOCAL;

before(async () => {
    const url = (name) => pathToFileURL(path.join(__dirname, '..', 'ui', 'token', name)).href;
    U = await import(url('usage-anchor.mjs'));
    M = await import(url('model-assets.mjs'));
    LOCAL = M.LOCAL_TOKENIZER;
});

function anchor(overrides) {
    return {
        chatId: 'chat-1',
        modelId: 'gpt-4o',
        structureKey: 'struct-1',
        tokenizer: { ...LOCAL },
        totalInputTokens: 1000,
        localTokens: 900,
        source: 'actual',
        accuracy: 'exact',
        scope: 'request',
        catalogRevision: 'cat-1',
        epoch: 1,
        ...overrides,
    };
}

test('actual usage anchor validation fails closed', () => {
    const valid = U.validateActualUsageAnchor(anchor({
        source: 'actual',
        accuracy: 'exact',
        scope: 'request',
        catalogRevision: 'cat-1',
        epoch: 2,
        requestSeq: 5,
    }));
    assert.equal(valid.ok, true);
    assert.equal(valid.anchor.source, 'actual');
    assert.equal(valid.anchor.accuracy, 'exact');
    assert.equal(valid.anchor.scope, 'request');
    assert.equal(valid.anchor.catalogRevision, 'cat-1');
    assert.equal(valid.anchor.epoch, 2);
    assert.equal(valid.anchor.requestSeq, 5);
    assert.equal(Object.isFrozen(valid.anchor), true);

    for (const [override, reason] of [
        [null, 'anchor_invalid'],
        [{ chatId: '' }, 'chat_id_invalid'],
        [{ modelId: '' }, 'model_id_invalid'],
        [{ modelId: 'model-a' }, 'model_unverified'],
        [{ modelId: 'gpt-4' }, 'model_unverified'],
        [{ structureKey: '' }, 'structure_key_invalid'],
        [{ tokenizer: { ...LOCAL, version: '2' } }, 'tokenizer_invalid'],
        [{ totalInputTokens: -1 }, 'total_input_invalid'],
        [{ totalInputTokens: 1.5 }, 'total_input_invalid'],
        [{ localTokens: -1 }, 'local_tokens_invalid'],
        [{ source: 'gateway' }, 'source_invalid'],
        [{ accuracy: 'approx' }, 'accuracy_invalid'],
        [{ scope: 'message_text' }, 'scope_invalid'],
        [{ catalogRevision: '' }, 'catalog_revision_invalid'],
        [{ epoch: -1 }, 'epoch_invalid'],
        [{ requestSeq: '' }, 'request_seq_invalid'],
    ]) {
        assert.deepEqual(
            U.validateActualUsageAnchor(override === null ? null : anchor(override)),
            { ok: false, reason },
            JSON.stringify(override),
        );
    }
    for (const [field, reason] of [
        ['source', 'source_invalid'],
        ['accuracy', 'accuracy_invalid'],
        ['scope', 'scope_invalid'],
    ]) {
        const missing = anchor();
        delete missing[field];
        assert.deepEqual(U.validateActualUsageAnchor(missing), { ok: false, reason });
    }
});

test('unknown model anchors are rejected and estimates require a confirmed model', () => {
    const tracker = U.createUsageAnchorTracker();
    for (const modelId of ['model-a', 'gpt-4', 'claude-sonnet-5-5']) {
        assert.deepEqual(
            U.validateActualUsageAnchor(anchor({ modelId })),
            { ok: false, reason: 'model_unverified' },
            modelId,
        );
        assert.deepEqual(
            tracker.recordActualUsage(anchor({ modelId })),
            { ok: false, reason: 'model_unverified' },
            modelId,
        );
    }
    assert.equal(tracker.getAnchor(), null);

    assert.equal(tracker.recordActualUsage(anchor()).ok, true);
    assert.deepEqual(
        tracker.recordActualUsage(anchor({ modelId: 'model-a' })),
        { ok: false, reason: 'model_unverified' },
    );
    // Rejected anchor leaves the previous valid anchor untouched.
    assert.equal(tracker.getAnchor().modelId, 'gpt-4o');
    assert.equal(tracker.getAnchor().totalInputTokens, 1000);

    // estimate rejects unknown models even when the stored anchor is valid.
    assert.deepEqual(
        tracker.estimate({
            chatId: 'chat-1',
            modelId: 'model-a',
            structureKey: 'struct-1',
            localTokens: 900,
        }),
        { ok: false, reason: 'model_unverified' },
    );
    assert.deepEqual(
        tracker.estimate({
            chatId: 'chat-1',
            modelId: 'gpt-4',
            structureKey: 'struct-1',
            localTokens: 900,
        }),
        { ok: false, reason: 'model_unverified' },
    );
    assert.equal(
        tracker.estimate({
            chatId: 'chat-1',
            modelId: 'gpt-4o',
            structureKey: 'struct-1',
            localTokens: 900,
        }).ok,
        true,
    );
});

test('calibration is discarded when catalogRevision or epoch is missing', () => {
    for (const field of ['catalogRevision', 'epoch']) {
        for (const side of ['previous', 'next']) {
            const tracker = U.createUsageAnchorTracker();
            const first = anchor();
            if (side === 'previous') delete first[field];
            assert.equal(tracker.recordActualUsage(first).ok, true);

            const second = anchor({
                totalInputTokens: 1200,
                localTokens: 1000,
            });
            if (side === 'next') delete second[field];
            const recorded = tracker.recordActualUsage(second);
            assert.equal(recorded.ok, true, `${field}/${side}`);
            assert.deepEqual(recorded.calibration, {
                applied: false,
                discarded: true,
                reason: 'identity_mismatch',
            }, `${field}/${side}`);
            assert.equal(tracker.getRatio(), null, `${field}/${side}`);
            assert.equal(tracker.getAnchor().totalInputTokens, 1200);
        }
    }

    // Both anchors missing the fields still do not calibrate.
    const tracker = U.createUsageAnchorTracker();
    const first = anchor();
    delete first.catalogRevision;
    delete first.epoch;
    tracker.recordActualUsage(first);
    const second = anchor({
        totalInputTokens: 1200,
        localTokens: 1000,
    });
    delete second.catalogRevision;
    delete second.epoch;
    const recorded = tracker.recordActualUsage(second);
    assert.deepEqual(recorded.calibration, {
        applied: false,
        discarded: true,
        reason: 'identity_mismatch',
    });
    assert.equal(tracker.getRatio(), null);
});

test('calibration ratio only accepts 0.3–3.0 with positive deltas', () => {
    assert.equal(U.MIN_CALIBRATION_RATIO, 0.3);
    assert.equal(U.MAX_CALIBRATION_RATIO, 3.0);
    assert.deepEqual(U.computeCalibrationRatio(300, 100), { ok: true, ratio: 3 });
    const low = U.computeCalibrationRatio(30, 100);
    assert.equal(low.ok, true);
    assert.equal(Math.abs(low.ratio - 0.3) < 1e-12, true);
    assert.deepEqual(U.computeCalibrationRatio(301, 100), { ok: false, reason: 'ratio_out_of_range' });
    assert.deepEqual(U.computeCalibrationRatio(29, 100), { ok: false, reason: 'ratio_out_of_range' });
    assert.deepEqual(U.computeCalibrationRatio(0, 100), { ok: false, reason: 'delta_non_positive' });
    assert.deepEqual(U.computeCalibrationRatio(100, 0), { ok: false, reason: 'delta_non_positive' });
    assert.deepEqual(U.computeCalibrationRatio(-1, 100), { ok: false, reason: 'delta_non_positive' });
    assert.deepEqual(U.computeCalibrationRatio(100, -1), { ok: false, reason: 'delta_non_positive' });
    assert.deepEqual(U.computeCalibrationRatio(NaN, 100), { ok: false, reason: 'delta_invalid' });
});

test('tracker anchors actual usage, applies local deltas and calibrates from consecutive anchors', () => {
    const tracker = U.createUsageAnchorTracker();
    assert.deepEqual(tracker.estimate({
        chatId: 'chat-1',
        modelId: 'gpt-4o',
        structureKey: 'struct-1',
        localTokens: 900,
    }), { ok: false, reason: 'anchor_missing' });

    const first = tracker.recordActualUsage(anchor());
    assert.equal(first.ok, true);
    assert.equal(first.calibration.applied, false);
    assert.equal(first.calibration.reason, 'no_previous_anchor');
    assert.equal(tracker.getRatio(), null);
    assert.equal(tracker.getAnchor().totalInputTokens, 1000);

    // At the anchor, estimate equals actual usage.
    assert.deepEqual(tracker.estimate({
        chatId: 'chat-1',
        modelId: 'gpt-4o',
        structureKey: 'struct-1',
        localTokens: 900,
    }), {
        ok: true,
        total: 1000,
        anchored: true,
        ratio: null,
        appliedRatio: 1,
        deltaLocal: 0,
        structureChanged: false,
    });

    // Local increment without calibration uses ratio 1.
    const incremented = tracker.estimate({
        chatId: 'chat-1',
        modelId: 'gpt-4o',
        structureKey: 'struct-1',
        localTokens: 1000,
    });
    assert.equal(incremented.ok, true);
    assert.equal(incremented.total, 1100);

    // Structure change keeps the anchor for incremental estimate and flags it.
    const structureChanged = tracker.estimate({
        chatId: 'chat-1',
        modelId: 'gpt-4o',
        structureKey: 'struct-2',
        localTokens: 950,
    });
    assert.equal(structureChanged.ok, true);
    assert.equal(structureChanged.total, 1050);
    assert.equal(structureChanged.structureChanged, true);

    // Second anchor: delta actual 300, delta local 100 -> ratio 3.0 (boundary).
    const second = tracker.recordActualUsage(anchor({
        totalInputTokens: 1300,
        localTokens: 1000,
    }));
    assert.equal(second.ok, true);
    assert.deepEqual(second.calibration, {
        applied: true,
        discarded: false,
        ratio: 3,
        deltaActual: 300,
        deltaLocal: 100,
    });
    assert.equal(tracker.getRatio(), 3);
    assert.deepEqual(tracker.estimate({
        chatId: 'chat-1',
        modelId: 'gpt-4o',
        structureKey: 'struct-1',
        localTokens: 1100,
    }), {
        ok: true,
        total: 1600, // 1300 + 100 * 3
        anchored: true,
        ratio: 3,
        appliedRatio: 3,
        deltaLocal: 100,
        structureChanged: false,
    });

    // Non-positive delta discards calibration and resets to uncalibrated.
    const flat = tracker.recordActualUsage(anchor({
        totalInputTokens: 1300,
        localTokens: 1000,
    }));
    assert.equal(flat.ok, true);
    assert.equal(flat.calibration.applied, false);
    assert.equal(flat.calibration.discarded, true);
    assert.equal(flat.calibration.reason, 'delta_non_positive');
    assert.equal(tracker.getRatio(), null);

    // Re-establish ratio 3, then out-of-range ratio clears it again.
    const recalibrated = tracker.recordActualUsage(anchor({
        totalInputTokens: 1600,
        localTokens: 1100,
    }));
    assert.equal(recalibrated.calibration.applied, true);
    assert.equal(tracker.getRatio(), 3);
    const outOfRange = tracker.recordActualUsage(anchor({
        totalInputTokens: 1620,
        localTokens: 1200,
    }));
    assert.equal(outOfRange.calibration.applied, false);
    assert.equal(outOfRange.calibration.discarded, true);
    assert.equal(outOfRange.calibration.reason, 'ratio_out_of_range');
    assert.equal(tracker.getRatio(), null);

    // Lower boundary 0.3 accepted.
    const low = tracker.recordActualUsage(anchor({
        totalInputTokens: 1650,
        localTokens: 1300,
    }));
    // delta actual 30 / delta local 100 = 0.3
    assert.equal(low.calibration.applied, true);
    assert.equal(Math.abs(tracker.getRatio() - 0.3) < 1e-12, true);
});

test('model/chat/tokenizer/structure mismatch discards calibration and resets anchor', () => {
    for (const [override, reason] of [
        [{ chatId: 'chat-2' }, 'identity_mismatch'],
        [{ modelId: 'gpt-4.1' }, 'identity_mismatch'],
        [{ catalogRevision: 'cat-2' }, 'identity_mismatch'],
        [{ epoch: 2 }, 'identity_mismatch'],
        [{ structureKey: 'struct-2' }, 'structure_changed'],
    ]) {
        const tracker = U.createUsageAnchorTracker();
        tracker.recordActualUsage(anchor());
        tracker.recordActualUsage(anchor({
            totalInputTokens: 1200,
            localTokens: 1000,
        })); // ratio 2
        assert.equal(tracker.getRatio(), 2);
        const next = tracker.recordActualUsage(anchor({
            totalInputTokens: 1400,
            localTokens: 1100,
            ...override,
        }));
        assert.equal(next.ok, true);
        assert.equal(next.calibration.applied, false);
        assert.equal(next.calibration.discarded, true);
        assert.equal(next.calibration.reason, reason);
        assert.equal(tracker.getRatio(), null);
        assert.equal(tracker.getAnchor().chatId, override.chatId ?? 'chat-1');
        assert.equal(tracker.getAnchor().modelId, override.modelId ?? 'gpt-4o');
    }

    const tracker = U.createUsageAnchorTracker();
    tracker.recordActualUsage(anchor());
    assert.deepEqual(
        tracker.estimate({
            chatId: 'chat-2',
            modelId: 'gpt-4o',
            structureKey: 'struct-1',
            localTokens: 900,
        }),
        { ok: false, reason: 'chat_mismatch' },
    );
    assert.deepEqual(
        tracker.estimate({
            chatId: 'chat-1',
            modelId: 'gpt-4.1',
            structureKey: 'struct-1',
            localTokens: 900,
        }),
        { ok: false, reason: 'model_mismatch' },
    );
    assert.deepEqual(
        tracker.estimate({
            chatId: 'chat-1',
            modelId: 'gpt-4o',
            structureKey: 'struct-1',
            localTokens: 900,
            tokenizer: { ...LOCAL, version: '2' },
        }),
        { ok: false, reason: 'tokenizer_mismatch' },
    );
    tracker.reset();
    assert.equal(tracker.getAnchor(), null);
    assert.equal(tracker.getRatio(), null);
});
