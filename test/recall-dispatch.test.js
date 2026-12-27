'use strict';

const { before, test } = require('node:test');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const path = require('node:path');

let D;

before(async () => {
    D = await import(pathToFileURL(path.join(__dirname, '..', 'ui', 'memory', 'recall-dispatch.mjs')).href);
});

test('captureRecallTag dispatches once per generation state', () => {
    let state = D.createRecallDispatchState();
    const first = D.captureRecallTag(state, { text: '正文<!--apercus-recall-->继续', mode: 'normal' });
    assert.equal(first.ok, true);
    assert.equal(first.dispatch, true);
    assert.equal(first.state.dispatched, true);
    state = first.state;

    const second = D.captureRecallTag(state, { text: '正文<!--apercus-recall-->继续<!--apercus-recall-->' });
    assert.deepEqual(second, { ok: true, dispatch: false, state: { dispatched: true } });
});

test('captureRecallTag ignores incomplete tags and resets with a fresh state', () => {
    const state = D.createRecallDispatchState();
    assert.equal(D.captureRecallTag(state, { text: '正文<!--apercus-recal' }).dispatch, false);
    const fresh = D.createRecallDispatchState();
    assert.equal(D.captureRecallTag(fresh, { text: '<!--apercus-recall-->' }).dispatch, true);
});

test('captureRecallTag never dispatches for quiet, impersonate or dry run', () => {
    const text = '<!--apercus-recall-->';
    for (const mode of ['quiet', 'impersonate']) {
        const state = D.createRecallDispatchState();
        const result = D.captureRecallTag(state, { text, mode });
        assert.deepEqual(result, { ok: true, dispatch: false, state: { dispatched: false } });
    }
    const dry = D.captureRecallTag(D.createRecallDispatchState(), { text, mode: 'normal', dryRun: true });
    assert.deepEqual(dry, { ok: true, dispatch: false, state: { dispatched: false } });
});

test('dry run and quiet preserve an already dispatched flag', () => {
    const state = { dispatched: true };
    assert.equal(D.captureRecallTag(state, { text: 'x', dryRun: true }).state.dispatched, true);
    assert.equal(D.captureRecallTag(state, { text: 'x', mode: 'quiet' }).state.dispatched, true);
});

test('captureRecallTag fails closed on malformed input', () => {
    assert.equal(D.captureRecallTag(null, { text: '' }).ok, false);
    assert.equal(D.captureRecallTag({ dispatched: 'no' }, { text: '' }).ok, false);
    assert.equal(D.captureRecallTag(D.createRecallDispatchState(), null).ok, false);
    assert.equal(D.captureRecallTag(D.createRecallDispatchState(), { text: 1 }).ok, false);
    assert.equal(D.captureRecallTag(D.createRecallDispatchState(), { text: '', dryRun: 'yes' }).ok, false);
});
