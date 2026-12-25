'use strict';

const { before, test } = require('node:test');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const path = require('node:path');
const { createStMock } = require('./helpers/st-mock.js');

let Runtime;
let V;
let Presence;
let Guard;
let Recall;

before(async () => {
    Runtime = await import(pathToFileURL(path.join(__dirname, '..', 'ui', 'memory', 'runtime.mjs')).href);
    V = await import(pathToFileURL(path.join(__dirname, '..', 'ui', 'memory', 'visibility.mjs')).href);
    Presence = await import(pathToFileURL(path.join(__dirname, '..', 'ui', 'memory', 'presence.mjs')).href);
    Guard = await import(pathToFileURL(path.join(__dirname, '..', 'ui', 'memory', 'state-guard.mjs')).href);
    Recall = await import(pathToFileURL(path.join(__dirname, '..', 'ui', 'memory', 'recall.mjs')).href);
});

test('presence scanning mounts only present character state, rescans on swipe, clears on quiet', async () => {
    const st = createStMock();
    st.chat.push({
        name: 'You', is_user: true, is_system: false,
        mes: '小爱，早上好', extra: {}, send_date: 1,
    });
    const firstAssistant = st.makeAssistantMessage('早上好');
    st.chat.push(firstAssistant);

    const characters = [
        { id: 'alice00001', name: 'Alice', aliases: ['小爱'], alwaysInject: false },
        { id: 'bob000001', name: 'Bob', aliases: ['老鲍'], alwaysInject: false },
        { id: 'carol00001', name: 'Carol', aliases: [], alwaysInject: true },
    ];
    let stateScans = 0;
    const provider = {
        getEpoch: () => 1,
        getRecall: () => null,
        setRecall: () => {},
        buildRecallBlock: () => ({ block: null }),
        onTagDetected: async () => {},
        getStateBlocks: () => {
            stateScans += 1;
            const visible = V.filterVisibleStoryMessages(st.chat).messages;
            const found = Presence.selectStateTargets({
                messages: visible.map((message) => ({ text: message.mes, name: message.name })),
                characters,
            });
            assert.equal(found.ok, true);
            const blocks = {};
            for (const id of found.targets) blocks[id] = `STATE ${id}`;
            return blocks;
        },
    };
    const promptsAtReady = [];
    st.eventSource.on(st.eventTypes.CHAT_COMPLETION_PROMPT_READY, () => {
        promptsAtReady.push(st.activePrompts());
    });

    const runtime = Runtime.createMemoryRuntime({ st, providers: provider });
    await runtime.start();

    await st.generate({ type: 'normal', userText: '老鲍你好', replyText: '你好' });
    assert.deepEqual(promptsAtReady[0], {
        'apercus_state_alice00001': 'STATE alice00001',
        'apercus_state_bob000001': 'STATE bob000001',
        'apercus_state_carol00001': 'STATE carol00001',
    });
    assert.equal(stateScans, 1);

    // Removing Bob's mention and swiping must clear Bob; the always-inject
    // character stays mounted every turn.
    st.chat[2].mes = '只是普通聊天';
    await st.generate({ type: 'swipe', replyText: '另一版回复' });
    assert.deepEqual(promptsAtReady[1], {
        'apercus_state_alice00001': 'STATE alice00001',
        'apercus_state_carol00001': 'STATE carol00001',
    });
    assert.equal(st.extensionPrompts['apercus_state_bob000001'].value, '');
    assert.equal(stateScans, 2);

    await st.generate({ type: 'quiet' });
    assert.deepEqual(promptsAtReady[2], {});
    assert.equal(stateScans, 2);
});

test('state analysis snapshot guard catches edit, delete, rev, epoch and active editor', async () => {
    const st = createStMock();
    st.chat.push({
        name: 'You', is_user: true, is_system: false,
        mes: '第一楼', extra: {}, send_date: 1,
    });
    st.addAssistantMessage('第二楼');
    st.addAssistantMessage('字'.repeat(850));

    const visible = V.filterVisibleStoryMessages(st.chat).messages;
    const rawViews = visible.map((message, index) => ({
        messageid: index,
        text: message.mes,
        role: message.is_user ? 'user' : 'assistant',
    }));
    const built = await Guard.buildAnalysisSnapshot(rawViews);
    assert.equal(built.ok, true);
    const request = { epoch: 4, baseRev: 2, snapshot: built.snapshot };

    assert.deepEqual(Guard.guardAnalysisWriteback({
        request,
        current: { epoch: 4, rev: 2, snapshot: built.snapshot },
    }), { ok: true });
    assert.equal(Guard.guardAnalysisWriteback({
        request,
        current: { epoch: 4, rev: 2, snapshot: built.snapshot, editing: true },
    }).reason, 'user_editing');
    assert.equal(Guard.guardAnalysisWriteback({
        request,
        current: { epoch: 5, rev: 2, snapshot: built.snapshot },
    }).reason, 'epoch_changed');
    assert.equal(Guard.guardAnalysisWriteback({
        request,
        current: { epoch: 4, rev: 3, snapshot: built.snapshot },
    }).reason, 'rev_changed');

    st.chat[1].mes = '第二楼被编辑';
    const afterEdit = await Guard.buildAnalysisSnapshot(visible.map((message, index) => ({
        messageid: index,
        text: st.chat[index].mes,
        role: st.chat[index].is_user ? 'user' : 'assistant',
    })));
    assert.equal(Guard.guardAnalysisWriteback({
        request,
        current: { epoch: 4, rev: 2, snapshot: afterEdit.snapshot },
    }).reason, 'source_changed');

    await st.deleteMessage(1);
    const afterDelete = await Guard.buildAnalysisSnapshot(st.chat.map((message, index) => ({
        messageid: index,
        text: message.mes,
        role: message.is_user ? 'user' : 'assistant',
    })));
    assert.equal(Guard.guardAnalysisWriteback({
        request,
        current: { epoch: 4, rev: 2, snapshot: afterDelete.snapshot },
    }).reason, 'source_changed');
});

test('recall invalidation after chat switch matches the recalled state', () => {
    const searching = Recall.createDispatch('r1', 1);
    const ready = Recall.settleSearchResult(searching, {
        requestId: 'r1',
        epoch: 1,
        matches: [{ id: '1-1', sources: [{ messageid: 0, hash: '0123456789abcdef' }] }],
    }).recall;
    const invalidated = Recall.invalidateRecall(ready);
    assert.equal(invalidated.status, 'empty');
    assert.equal(invalidated.consumed, true);
});
