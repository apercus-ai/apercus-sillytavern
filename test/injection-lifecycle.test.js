'use strict';

const { before, test } = require('node:test');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const path = require('node:path');

let L;
let R;

before(async () => {
    L = await import(pathToFileURL(path.join(__dirname, '..', 'ui', 'memory', 'injection-lifecycle.mjs')).href);
    R = await import(pathToFileURL(path.join(__dirname, '..', 'ui', 'memory', 'recall.mjs')).href);
});

function readyRecall(id = 'r1', epoch = 1) {
    const searching = R.createDispatch(id, epoch);
    return R.settleSearchResult(searching, {
        requestId: id,
        epoch,
        matches: [{ id: '1-1', sources: [{ messageid: 0, hash: '0123456789abcdef' }] }],
    }).recall;
}

test('normal generation arms recall; user message injects and consumes once, then mounts state', () => {
    const recall = readyRecall();
    const started = L.beginGeneration(L.createInjectionState(), { mode: 'normal' });
    assert.equal(started.ok, true);
    assert.equal(started.state.armedRecall, true);
    assert.equal(started.continuation, false);

    const handled = L.handleUserMessage(started.state, {
        isUser: true,
        epoch: 1,
        recall,
        recallBlock: 'RECALL TEXT',
        stateBlocks: { 'alice.png': 'STATE ALICE' },
    });
    assert.equal(handled.ok, true);
    assert.equal(handled.injectedRecall, true);
    assert.equal(handled.recall.consumed, true);
    assert.equal(handled.recall.status, 'ready');
    assert.equal(handled.state.recallBlock, 'RECALL TEXT');
    assert.equal(handled.state.stateBlocks.get('alice.png'), 'STATE ALICE');
    assert.equal(handled.state.armedRecall, false);
    assert.deepEqual(handled.ops, [
        { action: 'set', key: L.RECALL_PROMPT_KEY, block: 'RECALL TEXT' },
        { action: 'set', key: 'apercus_state_alice.png', block: 'STATE ALICE' },
    ]);
});

test('state mount reconciles removed and updated ids', () => {
    let state = L.beginGeneration(L.createInjectionState(), { mode: 'normal' }).state;
    state = L.handleUserMessage(state, {
        isUser: true,
        epoch: 1,
        recall: null,
        stateBlocks: { 'alice.png': 'A1', 'bob.png': 'B1' },
    }).state;
    const handled = L.handleUserMessage(state, {
        isUser: true,
        epoch: 1,
        recall: null,
        stateBlocks: { 'alice.png': 'A2' },
    });
    assert.deepEqual(handled.ops, [
        { action: 'clear', key: 'apercus_state_bob.png' },
        { action: 'set', key: 'apercus_state_alice.png', block: 'A2' },
    ]);
    assert.deepEqual([...handled.state.stateBlocks.entries()], [['alice.png', 'A2']]);
});

test('swipe/continue/regenerate clear residual prompts, do not arm recall, and keep ready unconsumed', () => {
    for (const mode of ['swipe', 'continue', 'regenerate']) {
        const initial = L.createInjectionState();
        initial.recallBlock = 'OLD RECALL';
        initial.stateBlocks = new Map([['alice.png', 'OLD']]);
        const recall = readyRecall();
        const started = L.beginGeneration(initial, { mode });
        assert.equal(started.state.armedRecall, false);
        assert.equal(started.state.recallBlock, null);
        assert.equal(started.state.stateBlocks.size, 0);
        assert.deepEqual(started.ops, [
            { action: 'clear', key: L.RECALL_PROMPT_KEY },
            { action: 'clear', key: 'apercus_state_alice.png' },
        ]);

        const mounted = L.mountStateBlocks(started.state, { 'alice.png': 'NEW' });
        assert.deepEqual(mounted.ops, [
            { action: 'set', key: 'apercus_state_alice.png', block: 'NEW' },
        ]);
        assert.equal(recall.consumed, false);
    }
});

test('quiet, impersonate and dry run clear every prompt and never mount state', () => {
    const cases = [
        { mode: 'quiet' },
        { mode: 'impersonate' },
        { mode: 'normal', dryRun: true },
    ];
    for (const options of cases) {
        const initial = L.createInjectionState();
        initial.recallBlock = 'R';
        initial.stateBlocks = new Map([['alice.png', 'A']]);
        const started = L.beginGeneration(initial, options);
        assert.equal(started.ok, true);
        assert.equal(started.state.armedRecall, false);
        assert.equal(started.state.stateAllowed, false);
        assert.equal(started.state.recallBlock, null);
        assert.equal(started.state.stateBlocks.size, 0);
        assert.deepEqual(started.ops, [
            { action: 'clear', key: L.RECALL_PROMPT_KEY },
            { action: 'clear', key: 'apercus_state_alice.png' },
        ]);

        const mounted = L.mountStateBlocks(started.state, { 'alice.png': 'A' });
        assert.deepEqual(mounted.ops, []);
        assert.equal(mounted.state.stateBlocks.size, 0);
    }
});

test('automatic trigger does not arm recall and retains state blocks', () => {
    const initial = L.createInjectionState();
    initial.stateBlocks = new Map([['alice.png', 'A']]);
    const recall = readyRecall();
    const started = L.beginGeneration(initial, { mode: 'normal', automaticTrigger: true });
    assert.equal(started.state.armedRecall, false);
    assert.equal(started.state.stateBlocks.get('alice.png'), 'A');
    assert.deepEqual(started.ops, []);

    const handled = L.handleUserMessage(started.state, {
        isUser: true,
        epoch: 1,
        recall,
        recallBlock: 'R',
        stateBlocks: { 'alice.png': 'A' },
    });
    assert.equal(handled.injectedRecall, false);
    assert.equal(handled.recall.consumed, false);
    assert.deepEqual(handled.ops, [
        { action: 'set', key: 'apercus_state_alice.png', block: 'A' },
    ]);
});

test('tool continuation inside an active round keeps recall and state prompts', () => {
    let state = L.beginGeneration(L.createInjectionState(), { mode: 'normal' }).state;
    state = L.handleUserMessage(state, {
        isUser: true,
        epoch: 1,
        recall: readyRecall(),
        recallBlock: 'R',
        stateBlocks: { 'alice.png': 'A' },
    }).state;
    const continuation = L.beginGeneration(state, { mode: 'normal' });
    assert.equal(continuation.continuation, true);
    assert.equal(continuation.state.recallBlock, 'R');
    assert.equal(continuation.state.stateBlocks.get('alice.png'), 'A');
    assert.deepEqual(continuation.ops, []);

    const ended = L.endGeneration(continuation.state);
    assert.equal(ended.state.recallBlock, null);
    assert.equal(ended.state.stateBlocks.get('alice.png'), 'A');
    assert.deepEqual(ended.ops, [{ action: 'clear', key: L.RECALL_PROMPT_KEY }]);
});

test('a different mode after an active round starts fresh instead of continuing', () => {
    let state = L.beginGeneration(L.createInjectionState(), { mode: 'normal' }).state;
    state = L.handleUserMessage(state, {
        isUser: true,
        epoch: 1,
        recall: readyRecall(),
        recallBlock: 'R',
        stateBlocks: { 'alice.png': 'A' },
    }).state;

    // Non-streaming auto-swipe: Generate('swipe') starts before the normal
    // round emitted its end event.
    const swipe = L.beginGeneration(state, { mode: 'swipe' });
    assert.equal(swipe.continuation, false);
    assert.equal(swipe.state.roundMode, 'swipe');
    assert.equal(swipe.state.recallBlock, null);
    assert.equal(swipe.state.stateBlocks.size, 0);
    assert.deepEqual(swipe.ops, [
        { action: 'clear', key: L.RECALL_PROMPT_KEY },
        { action: 'clear', key: 'apercus_state_alice.png' },
    ]);

    const again = L.beginGeneration(swipe.state, { mode: 'swipe' });
    assert.equal(again.continuation, true);
});

test('group wrapper can keep recall across member ends until final end', () => {
    let state = L.beginGeneration(L.createInjectionState(), { mode: 'normal' }).state;
    state = L.handleUserMessage(state, {
        isUser: true,
        epoch: 1,
        recall: readyRecall(),
        recallBlock: 'R',
        stateBlocks: { 'alice.png': 'A' },
    }).state;
    const kept = L.endGeneration(state, { keepRecall: true });
    assert.equal(kept.state.recallBlock, 'R');
    assert.equal(kept.state.roundActive, true);
    assert.deepEqual(kept.ops, []);
    const nextMember = L.beginGeneration(kept.state, { mode: 'normal' });
    assert.equal(nextMember.continuation, true);
    assert.equal(nextMember.state.recallBlock, 'R');
    const ended = L.endGeneration(nextMember.state);
    assert.equal(ended.state.recallBlock, null);
    assert.deepEqual(ended.ops, [{ action: 'clear', key: L.RECALL_PROMPT_KEY }]);
});

test('nested quiet inside an active round suspends prompts and restores them after', () => {
    let state = L.beginGeneration(L.createInjectionState(), { mode: 'normal' }).state;
    state = L.handleUserMessage(state, {
        isUser: true,
        epoch: 1,
        recall: readyRecall(),
        recallBlock: 'R',
        stateBlocks: { 'alice.png': 'A' },
    }).state;

    const nested = L.beginGeneration(state, { mode: 'quiet' });
    assert.equal(nested.ok, true);
    assert.equal(nested.continuation, true);
    assert.equal(nested.state.suspended, true);
    assert.equal(nested.state.roundActive, true);
    // Cleared for the quiet request, but the outer blocks are remembered.
    assert.equal(nested.state.recallBlock, 'R');
    assert.equal(nested.state.stateBlocks.get('alice.png'), 'A');
    assert.deepEqual(nested.ops, [
        { action: 'clear', key: L.RECALL_PROMPT_KEY },
        { action: 'clear', key: 'apercus_state_alice.png' },
    ]);

    const ended = L.endGeneration(nested.state);
    assert.equal(ended.ok, true);
    assert.equal(ended.state.suspended, false);
    assert.equal(ended.state.roundActive, true);
    assert.deepEqual(ended.ops, [
        { action: 'set', key: L.RECALL_PROMPT_KEY, block: 'R' },
        { action: 'set', key: 'apercus_state_alice.png', block: 'A' },
    ]);

    // The outer round still ends normally afterwards.
    const outerEnd = L.endGeneration(ended.state);
    assert.equal(outerEnd.state.roundActive, false);
    assert.deepEqual(outerEnd.ops, [{ action: 'clear', key: L.RECALL_PROMPT_KEY }]);
});

test('nested dry run inside an active round suspends without arming recall', () => {
    let state = L.beginGeneration(L.createInjectionState(), { mode: 'normal' }).state;
    state = L.handleUserMessage(state, {
        isUser: true,
        epoch: 1,
        recall: null,
        stateBlocks: { 'alice.png': 'A' },
    }).state;
    const nested = L.beginGeneration(state, { mode: 'normal', dryRun: true });
    assert.equal(nested.continuation, true);
    assert.equal(nested.state.suspended, true);
    assert.equal(nested.state.armedRecall, false);
    assert.deepEqual(nested.ops, [{ action: 'clear', key: 'apercus_state_alice.png' }]);
    const ended = L.endGeneration(nested.state);
    assert.deepEqual(ended.ops, [{ action: 'set', key: 'apercus_state_alice.png', block: 'A' }]);
});

test('chat reset clears all mounted prompts and returns a fresh state', () => {
    const state = L.createInjectionState();
    state.recallBlock = 'R';
    state.stateBlocks = new Map([['alice.png', 'A'], ['bob.png', 'B']]);
    const reset = L.resetInjectionState(state);
    assert.equal(reset.ok, true);
    assert.equal(reset.state.recallBlock, null);
    assert.equal(reset.state.stateBlocks.size, 0);
    assert.equal(reset.state.roundActive, false);
    assert.deepEqual(reset.ops, [
        { action: 'clear', key: L.RECALL_PROMPT_KEY },
        { action: 'clear', key: 'apercus_state_alice.png' },
        { action: 'clear', key: 'apercus_state_bob.png' },
    ]);
});

test('searching recall injects the neutral hint without consuming the search', () => {
    const searching = R.createDispatch('r1', 1);
    const started = L.beginGeneration(L.createInjectionState(), { mode: 'normal' }).state;
    const result = L.handleUserMessage(started, {
        isUser: true,
        epoch: 1,
        recall: searching,
        recallBlock: null,
        searchingBlock: 'SEARCHING HINT',
        stateBlocks: {},
    });
    assert.equal(result.ok, true);
    assert.equal(result.injectedRecall, false);
    assert.equal(result.injectedSearching, true);
    assert.deepEqual(result.recall, searching);
    assert.deepEqual(result.ops, [
        { action: 'set', key: L.RECALL_PROMPT_KEY, block: 'SEARCHING HINT' },
    ]);
});

test('epoch mismatch or missing block closes ready recall without injecting', () => {
    const recall = readyRecall('r1', 1);
    const started = L.beginGeneration(L.createInjectionState(), { mode: 'normal' }).state;
    const stale = L.handleUserMessage(started, {
        isUser: true,
        epoch: 2,
        recall,
        recallBlock: 'R',
        stateBlocks: {},
    });
    assert.equal(stale.injectedRecall, false);
    assert.deepEqual(stale.ops, []);
    assert.equal(stale.recall.status, 'empty');
    assert.equal(stale.recall.consumed, true);

    const ready = readyRecall();
    const emptyBlock = L.handleUserMessage(started, {
        isUser: true,
        epoch: 1,
        recall: ready,
        recallBlock: '',
        stateBlocks: {},
    });
    assert.equal(emptyBlock.injectedRecall, false);
    assert.deepEqual(emptyBlock.ops, []);
    assert.equal(emptyBlock.recall.status, 'empty');
    assert.equal(emptyBlock.recall.consumed, true);
});

test('unavailable recall block leaves ready recall untouched for a later round', () => {
    const recall = readyRecall();
    const started = L.beginGeneration(L.createInjectionState(), { mode: 'normal' }).state;
    const result = L.handleUserMessage(started, {
        isUser: true,
        epoch: 1,
        recall,
        recallBlock: null,
        recallUnavailable: true,
        stateBlocks: { 'alice.png': 'A' },
    });
    assert.equal(result.ok, true);
    assert.equal(result.injectedRecall, false);
    assert.deepEqual(result.recall, recall);
    assert.equal(result.recall.consumed, false);
    assert.equal(result.state.armedRecall, false);
    // State still mounts; only the recall is deferred.
    assert.deepEqual(result.ops, [
        { action: 'set', key: 'apercus_state_alice.png', block: 'A' },
    ]);
});

test('non-user MESSAGE_SENT never consumes recall or mounts state', () => {
    const recall = readyRecall();
    const started = L.beginGeneration(L.createInjectionState(), { mode: 'normal' }).state;
    const result = L.handleUserMessage(started, {
        isUser: false,
        epoch: 1,
        recall,
        recallBlock: 'R',
        stateBlocks: { 'alice.png': 'A' },
    });
    assert.equal(result.ok, true);
    assert.equal(result.injectedRecall, false);
    assert.equal(result.recall.consumed, false);
    assert.deepEqual(result.ops, []);
    assert.equal(result.state.armedRecall, true);
});

test('lifecycle rejects malformed state and input', () => {
    assert.equal(L.beginGeneration(null, {}).ok, false);
    const state = L.createInjectionState();
    assert.equal(L.beginGeneration(state, { mode: 'bogus' }).ok, false);
    assert.equal(L.beginGeneration(state, { dryRun: 'yes' }).ok, false);
    assert.equal(L.beginGeneration(state, { abandonRound: 'yes' }).ok, false);
    assert.equal(L.handleUserMessage(state, {}).ok, false);
    // Empty blocks are skipped, not treated as invalid.
    assert.deepEqual(L.mountStateBlocks(state, { 'alice.png': '' }), {
        ok: true,
        state: L.createInjectionState(),
        ops: [],
    });
    assert.equal(L.mountStateBlocks(state, { 'bad\u0000avatar': 'x' }).ok, false);
    assert.equal(L.mountStateBlocks(state, null).ok, false);
    assert.equal(L.endGeneration(state, { keepRecall: 'yes' }).ok, false);
    assert.equal(L.handleUserMessage(state, { isUser: true, epoch: 1, recallUnavailable: 'yes' }).ok, false);
    assert.equal(L.statePromptKey(''), null);
    assert.equal(L.statePromptKey('a\u0000b'), null);
});

test('state blocks are keyed by roster id through statePromptKey', () => {
    assert.equal(L.statePromptKey('grey00001'), 'apercus_state_grey00001');
    assert.equal(L.statePromptKey(''), null);

    const started = L.beginGeneration(L.createInjectionState(), { mode: 'swipe' });
    const mounted = L.mountStateBlocks(started.state, { grey00001: '作为灰袍人时与主角敌对' });
    assert.equal(mounted.ok, true);
    assert.deepEqual(mounted.ops, [
        { action: 'set', key: 'apercus_state_grey00001', block: '作为灰袍人时与主角敌对' },
    ]);
    assert.equal(mounted.state.stateBlocks.get('grey00001'), '作为灰袍人时与主角敌对');
});
