'use strict';

const { before, test } = require('node:test');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const path = require('node:path');

let R;

before(async () => {
    R = await import(pathToFileURL(path.join(__dirname, '..', 'ui', 'memory', 'recall.mjs')).href);
});

const match = (id) => ({ id, sources: [{ messageid: 1, hash: '0123456789abcdef' }] });

test('createDispatch starts searching with a fresh id, epoch and empty matches', () => {
    assert.deepEqual(R.createDispatch('req-1', 3), {
        status: 'searching',
        requestId: 'req-1',
        epoch: 3,
        matches: [],
        consumed: false,
    });
    assert.equal(R.createDispatch('', 3), null);
    assert.equal(R.createDispatch('req-1', -1), null);
});

test('only missing or consumed recalls allow a new dispatch', () => {
    assert.equal(R.canDispatch(null), true);
    assert.equal(R.canDispatch({ status: 'searching', consumed: false }), false);
    assert.equal(R.canDispatch({ status: 'ready', consumed: false }), false);
    assert.equal(R.canDispatch({ status: 'empty', consumed: false }), false);
    assert.equal(R.canDispatch({ status: 'ready', consumed: true }), true);
});

test('matching result with hits becomes ready without consuming', () => {
    const recall = R.createDispatch('req-1', 3);
    const result = R.settleSearchResult(recall, {
        requestId: 'req-1',
        epoch: 3,
        matches: [match('1-1')],
    });
    assert.equal(result.applied, true);
    assert.deepEqual(result.recall, {
        status: 'ready',
        requestId: 'req-1',
        epoch: 3,
        matches: [match('1-1')],
        consumed: false,
    });
});

test('matching empty result becomes empty and consumed', () => {
    const recall = R.createDispatch('req-1', 3);
    const result = R.settleSearchResult(recall, {
        requestId: 'req-1',
        epoch: 3,
        matches: [],
    });
    assert.equal(result.applied, true);
    assert.equal(result.recall.status, 'empty');
    assert.equal(result.recall.consumed, true);
});

test('stale requestId, epoch or terminal state discards the result', () => {
    const recall = R.createDispatch('req-1', 3);
    assert.equal(R.settleSearchResult(recall, { requestId: 'req-2', epoch: 3, matches: [match('1-1')] }).applied, false);
    assert.equal(R.settleSearchResult(recall, { requestId: 'req-1', epoch: 2, matches: [match('1-1')] }).applied, false);
    const ready = R.settleSearchResult(recall, { requestId: 'req-1', epoch: 3, matches: [match('1-1')] }).recall;
    assert.equal(R.settleSearchResult(ready, { requestId: 'req-1', epoch: 3, matches: [] }).applied, false);
});

test('a failed search settles empty and consumed, and late results are discarded', () => {
    const recall = R.createDispatch('req-1', 3);
    // Request failure (including runtime/network timeouts) is reported as an
    // empty result with no matches; there is no separate timeout status.
    const failed = R.settleSearchResult(recall, { requestId: 'req-1', epoch: 3, matches: [] });
    assert.equal(failed.applied, true);
    assert.equal(failed.recall.status, 'empty');
    assert.equal(failed.recall.consumed, true);
    assert.deepEqual(failed.recall.matches, []);

    const late = R.settleSearchResult(failed.recall, {
        requestId: 'req-1',
        epoch: 3,
        matches: [match('1-1')],
    });
    assert.equal(late.applied, false);
    assert.equal(late.recall.status, 'empty');
    assert.equal(late.recall.consumed, true);
});

test('ready is consumed only by a real new user message with matching epoch', () => {
    const ready = {
        status: 'ready',
        requestId: 'req-1',
        epoch: 3,
        matches: [match('1-1')],
        consumed: false,
    };
    const consumed = R.consumeReadyOnGeneration(ready, { epoch: 3, newUserMessage: true });
    assert.equal(consumed.applied, true);
    assert.equal(consumed.recall.consumed, true);
    assert.equal(consumed.recall.status, 'ready');

    const swipe = R.consumeReadyOnGeneration(ready, { epoch: 3, newUserMessage: false });
    assert.equal(swipe.applied, false);
    assert.equal(swipe.recall.consumed, false);
});

test('already consumed and searching recalls are not consumed by generation', () => {
    const searching = R.createDispatch('req-1', 3);
    const result = R.consumeReadyOnGeneration(searching, { epoch: 3, newUserMessage: true });
    assert.equal(result.applied, false);
    assert.equal(result.recall.consumed, false);
});

test('epoch mismatch turns an unconsumed recall into empty consumed', () => {
    const ready = {
        status: 'ready',
        requestId: 'req-1',
        epoch: 3,
        matches: [match('1-1')],
        consumed: false,
    };
    const result = R.consumeReadyOnGeneration(ready, { epoch: 4, newUserMessage: true });
    assert.equal(result.applied, true);
    assert.equal(result.recall.status, 'empty');
    assert.equal(result.recall.consumed, true);
});

test('chat change invalidates unconsumed recall but leaves consumed records', () => {
    const searching = R.createDispatch('req-1', 3);
    const invalidated = R.invalidateRecall(searching);
    assert.equal(invalidated.status, 'empty');
    assert.equal(invalidated.consumed, true);

    const consumed = { ...searching, status: 'ready', consumed: true };
    assert.equal(R.invalidateRecall(consumed), consumed);
});

test('rollback filters matches and keeps ready only when some remain', () => {
    const ready = {
        status: 'ready',
        requestId: 'req-1',
        epoch: 3,
        matches: [match('1-1'), match('1-2')],
        consumed: false,
    };
    const partial = R.reconcileRecallAfterRollback(ready, ['1-2']);
    assert.equal(partial.status, 'ready');
    assert.equal(partial.consumed, false);
    assert.deepEqual(partial.matches, [match('1-2')]);

    const none = R.reconcileRecallAfterRollback(ready, ['1-3']);
    assert.equal(none.status, 'empty');
    assert.equal(none.consumed, true);
    assert.deepEqual(none.matches, []);

    const searching = R.createDispatch('req-1', 3);
    const invalidated = R.reconcileRecallAfterRollback(searching, ['1-1']);
    assert.equal(invalidated.status, 'empty');
    assert.equal(invalidated.consumed, true);
});

test('malformed matches are discarded on settle and reconciled as empty', () => {
    const recall = R.createDispatch('req-1', 3);
    for (const matches of [[{ id: '' }], [{ sources: [] }], ['1-1'], [null]]) {
        const result = R.settleSearchResult(recall, { requestId: 'req-1', epoch: 3, matches });
        assert.equal(result.applied, false);
        assert.equal(result.recall, recall);
    }
    const accepted = R.settleSearchResult(recall, {
        requestId: 'req-1',
        epoch: 3,
        matches: [{ id: '1-1', sources: [{ messageid: 1, hash: '0123456789abcdef' }] }],
    });
    assert.equal(accepted.applied, true);

    const corrupt = { ...accepted.recall, matches: 'not-an-array' };
    const reconciled = R.reconcileRecallAfterRollback(corrupt, ['1-1']);
    assert.equal(reconciled.status, 'empty');
    assert.equal(reconciled.consumed, true);
    assert.deepEqual(reconciled.matches, []);
    assert.equal(R.reconcileRecallAfterRollback(null, []), null);
    assert.equal(R.reconcileRecallAfterRollback(accepted.recall, null), accepted.recall);
});

test('canInjectRecall requires ready, unconsumed and matching epoch', () => {
    const ready = {
        status: 'ready',
        requestId: 'req-1',
        epoch: 3,
        matches: [match('1-1')],
        consumed: false,
    };
    assert.equal(R.canInjectRecall(ready, 3), true);
    assert.equal(R.canInjectRecall(ready, 4), false);
    assert.equal(R.canInjectRecall({ ...ready, consumed: true }, 3), false);
});

test('settleSearchResult copies matches so caller mutation cannot rewrite the recall', () => {
    const searching = R.createDispatch('req-1', 3);
    const matches = [match('1-1')];
    const result = R.settleSearchResult(searching, {
        requestId: 'req-1',
        epoch: 3,
        matches,
    });
    matches[0].id = 'tampered';
    matches[0].sources[0].messageid = 99;
    matches.push(match('1-2'));
    assert.deepEqual(result.recall.matches, [match('1-1')]);
    // Missing or null options fail soft instead of throwing.
    assert.equal(R.consumeReadyOnGeneration(result.recall).applied, false);
    assert.equal(R.consumeReadyOnGeneration(result.recall, null).applied, false);
});

test('clearConsumedRecall removes a consumed display record only', () => {
    const ready = { status: 'ready', consumed: false };
    const consumed = { status: 'ready', consumed: true };
    assert.equal(R.clearConsumedRecall(ready), ready);
    assert.equal(R.clearConsumedRecall(consumed), null);
});
