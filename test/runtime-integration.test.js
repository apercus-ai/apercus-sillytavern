'use strict';

const { before, test } = require('node:test');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const path = require('node:path');
const { createStMock } = require('./helpers/st-mock.js');

let Runtime;
let Recall;
let Prompt;

before(async () => {
    Runtime = await import(pathToFileURL(path.join(__dirname, '..', 'ui', 'memory', 'runtime.mjs')).href);
    Recall = await import(pathToFileURL(path.join(__dirname, '..', 'ui', 'memory', 'recall.mjs')).href);
    Prompt = await import(pathToFileURL(path.join(__dirname, '..', 'ui', 'memory', 'recall-prompt.mjs')).href);
});

function readyRecall(id = 'r1', epoch = 1) {
    const searching = Recall.createDispatch(id, epoch);
    return Recall.settleSearchResult(searching, {
        requestId: id,
        epoch,
        matches: [{ id: '1-1', sources: [{ messageid: 0, hash: '0123456789abcdef' }] }],
    }).recall;
}

function createProvider(options = {}) {
    let recall = options.recall ?? null;
    let blocks = options.stateBlocks ?? {};
    const log = {
        recallWrites: [],
        tagDetections: [],
        stateScans: 0,
        chatResets: 0,
        recallBuilds: 0,
    };
    const provider = {
        getEpoch: () => options.epoch ?? 1,
        getRecall: () => recall,
        setRecall: ({ recall: next }) => {
            recall = next;
            log.recallWrites.push(next);
        },
        buildRecallBlock: async () => {
            log.recallBuilds += 1;
            return { block: options.recallBlock ?? 'RECALL BLOCK' };
        },
        getStateBlocks: async () => {
            log.stateScans += 1;
            return blocks;
        },
        onTagDetected: async (info) => {
            log.tagDetections.push(info);
        },
        onChatReset: async () => {
            log.chatResets += 1;
        },
    };
    return {
        provider,
        log,
        setRecall(value) { recall = value; },
        getRecall() { return recall; },
        setBlocks(value) { blocks = value; },
    };
}

test('normal generation injects recall/state before request, consumes ready recall, and strips tags', async () => {
    const st = createStMock({ chatId: 'chat-1' });
    const p = createProvider({
        recall: readyRecall('r1', 1),
        stateBlocks: { 'alice.png': 'STATE ALICE' },
    });
    const promptsAtReady = [];
    st.eventSource.on(st.eventTypes.CHAT_COMPLETION_PROMPT_READY, () => {
        promptsAtReady.push(st.activePrompts());
    });

    const runtime = Runtime.createMemoryRuntime({ st, providers: p.provider });
    await runtime.start();

    const tagged = '前文<!--apercus-recall-->后文';
    const chunks = [
        '前文',
        '前文<!--apercus-',
        '前文<!--apercus-recall',
        '前文<!--apercus-recall-->',
        tagged,
        `${tagged}<!--apercus-recall-->`,
    ];
    const result = await st.generate({
        type: 'normal',
        userText: '你好',
        replyText: tagged,
        chunks,
    });

    assert.equal(result.messageId, 1);
    assert.deepEqual(promptsAtReady[0], {
        apercus_recall: 'RECALL BLOCK',
        'apercus_state_alice.png': 'STATE ALICE',
    });

    assert.equal(p.getRecall().status, 'ready');
    assert.equal(p.getRecall().consumed, true);
    assert.equal(p.log.recallWrites.length, 1);
    assert.equal(p.log.tagDetections.length, 1);
    assert.equal(p.log.tagDetections[0].text, chunks[3]);

    const message = st.chat[1];
    assert.equal(message.mes, '前文后文');
    assert.equal(message.extra.display_text, '前文后文');
    assert.deepEqual(message.swipes, ['前文后文']);
    assert.equal(message.swipe_info[0].extra.display_text, '前文后文');
    assert.ok(st.syncCalls.includes(1));
    assert.ok(st.saveCount > 0);

    // Recall injection is cleared at request end; state block stays until refresh.
    assert.equal(st.extensionPrompts.apercus_recall.value, '');
    assert.equal(st.extensionPrompts['apercus_state_alice.png'].value, 'STATE ALICE');
});

test('non-streaming reply still dispatches recall from the final message text', async () => {
    const st = createStMock();
    const p = createProvider();
    const runtime = Runtime.createMemoryRuntime({ st, providers: p.provider });
    await runtime.start();

    await st.generate({
        type: 'normal',
        userText: '你好',
        replyText: '回复<!--apercus-recall-->',
        streaming: false,
    });

    assert.equal(p.log.tagDetections.length, 1);
    assert.equal(p.log.tagDetections[0].text, '回复<!--apercus-recall-->');
    assert.equal(st.chat[1].mes, '回复');
});

test('swipe omits recall injection, rescans state, keeps ready recall unconsumed, and strips swipe tags', async () => {
    const existing = [
        { name: 'You', is_user: true, is_system: false, mes: '你好', extra: {}, send_date: 1 },
        createStMock().makeAssistantMessage('第一版'),
    ];
    existing[1].swipes = ['第一版'];
    existing[1].swipe_info = [{ send_date: 1, extra: { display_text: '第一版' } }];
    const st = createStMock({ chat: existing });
    const p = createProvider({
        recall: readyRecall('r2', 1),
        stateBlocks: { 'alice.png': 'STATE NEW' },
    });
    const promptsAtReady = [];
    st.eventSource.on(st.eventTypes.CHAT_COMPLETION_PROMPT_READY, () => {
        promptsAtReady.push(st.activePrompts());
    });

    const runtime = Runtime.createMemoryRuntime({ st, providers: p.provider });
    await runtime.start();

    await st.generate({
        type: 'swipe',
        replyText: '旧版<!--apercus-recall-->新版',
        chunks: ['旧版<!--apercus-recall-->新版'],
    });

    assert.deepEqual(promptsAtReady[0], { 'apercus_state_alice.png': 'STATE NEW' });
    assert.equal(p.getRecall().status, 'ready');
    assert.equal(p.getRecall().consumed, false);
    assert.equal(p.log.recallWrites.length, 0);
    assert.equal(p.log.stateScans, 1);

    const message = st.chat[1];
    assert.equal(message.mes, '旧版新版');
    assert.equal(message.extra.display_text, '旧版新版');
    assert.deepEqual(message.swipes, ['第一版', '旧版新版']);
    assert.equal(message.swipe_info[1].extra.display_text, '旧版新版');
});

test('quiet, impersonate and dry run clear prompts without mounting state', async () => {
    const st = createStMock();
    const p = createProvider({ stateBlocks: { 'alice.png': 'STATE ALICE' } });
    const promptsAtReady = [];
    st.eventSource.on(st.eventTypes.CHAT_COMPLETION_PROMPT_READY, () => {
        promptsAtReady.push(st.activePrompts());
    });
    const runtime = Runtime.createMemoryRuntime({ st, providers: p.provider });
    await runtime.start();

    await st.generate({ type: 'normal', userText: '一', replyText: '回复一' });
    assert.equal(st.extensionPrompts['apercus_state_alice.png'].value, 'STATE ALICE');

    await st.generate({ type: 'quiet' });
    assert.deepEqual(promptsAtReady[promptsAtReady.length - 1], {});
    assert.equal(p.log.stateScans, 1);

    await st.generate({ type: 'normal', userText: '二', replyText: '回复二' });
    assert.equal(st.extensionPrompts['apercus_state_alice.png'].value, 'STATE ALICE');

    await st.generate({ type: 'normal', dryRun: true });
    assert.deepEqual(st.activePrompts(), {});

    // Dry run does not leave the round stuck active.
    await st.generate({ type: 'normal', userText: '三', replyText: '回复三' });
    assert.equal(promptsAtReady[promptsAtReady.length - 1]['apercus_state_alice.png'], 'STATE ALICE');
});

test('chat load and switch strip residual tags from messages, swipes and display text', async () => {
    const taggedMessage = createStMock().makeAssistantMessage(
        'A<!--apercus-recall-->B',
        {
            displayText: 'A<!--apercus-recall-->B',
            swipes: ['A<!--apercus-recall-->B', 'C<!--apercus-recall'],
            swipeInfo: [
                { send_date: 1, extra: { display_text: 'A<!--apercus-recall-->B' } },
                { send_date: 1, extra: { display_text: 'C<!--apercus-recall' } },
            ],
        },
    );
    const userMessage = {
        name: 'You', is_user: true, is_system: false,
        mes: 'U<!--apercus', extra: {}, send_date: 1,
    };
    const st = createStMock({ chat: [userMessage, taggedMessage] });
    const p = createProvider();
    const runtime = Runtime.createMemoryRuntime({ st, providers: p.provider });
    await runtime.start();

    assert.equal(st.chat[0].mes, 'U');
    assert.equal(st.chat[1].mes, 'AB');
    assert.equal(st.chat[1].extra.display_text, 'AB');
    assert.deepEqual(st.chat[1].swipes, ['AB', 'C']);
    assert.equal(st.chat[1].swipe_info[0].extra.display_text, 'AB');
    assert.equal(st.chat[1].swipe_info[1].extra.display_text, 'C');

    await st.switchChat({
        chatId: 'chat-2',
        chat: [{
            name: 'You', is_user: true, is_system: false,
            mes: 'X<!--apercus-recall-->Y', extra: {}, send_date: 1,
        }],
        chatMetadata: {},
    });
    assert.equal(st.chat[0].mes, 'XY');
    assert.deepEqual(st.activePrompts(), {});
    assert.ok(p.log.chatResets >= 1);
});

test('group wrapper keeps recall prompt until GROUP_WRAPPER_FINISHED', async () => {
    const st = createStMock({ groupId: 'group-1' });
    const p = createProvider({
        recall: readyRecall('r1', 1),
        stateBlocks: { 'alice.png': 'STATE ALICE' },
    });
    const runtime = Runtime.createMemoryRuntime({ st, providers: p.provider });
    await runtime.start();

    await st.generate({ type: 'normal', userText: '群消息', replyText: '回复' });
    assert.equal(st.extensionPrompts.apercus_recall.value, 'RECALL BLOCK');
    assert.equal(st.extensionPrompts['apercus_state_alice.png'].value, 'STATE ALICE');

    await st.emit(st.eventTypes.GROUP_WRAPPER_FINISHED);
    assert.equal(st.extensionPrompts.apercus_recall.value, '');
    assert.equal(st.extensionPrompts['apercus_state_alice.png'].value, 'STATE ALICE');
});

test('tool continuation keeps recall and state prompts until the round ends', async () => {
    const st = createStMock();
    const p = createProvider({
        recall: readyRecall('r1', 1),
        stateBlocks: { 'alice.png': 'STATE ALICE' },
    });
    const runtime = Runtime.createMemoryRuntime({ st, providers: p.provider });
    await runtime.start();

    await st.generate({
        type: 'normal',
        userText: '你好',
        replyText: '回复',
        emitEnd: false,
    });
    assert.equal(st.extensionPrompts.apercus_recall.value, 'RECALL BLOCK');
    assert.equal(st.extensionPrompts['apercus_state_alice.png'].value, 'STATE ALICE');

    // ST recursive tool call emits GENERATION_STARTED again with no MESSAGE_SENT.
    await st.emit(st.eventTypes.GENERATION_STARTED, 'normal', { automatic_trigger: false }, false);
    assert.equal(st.extensionPrompts.apercus_recall.value, 'RECALL BLOCK');
    assert.equal(st.extensionPrompts['apercus_state_alice.png'].value, 'STATE ALICE');

    await st.emit(st.eventTypes.GENERATION_ENDED, st.chat.length);
    assert.equal(st.extensionPrompts.apercus_recall.value, '');
    assert.equal(st.extensionPrompts['apercus_state_alice.png'].value, 'STATE ALICE');
});

test('story message final fires once per generation for compression, never on quiet or dry run', async () => {
    const st = createStMock();
    const p = createProvider();
    const finals = [];
    p.provider.onStoryMessageFinal = async (info) => {
        finals.push(info);
    };
    const runtime = Runtime.createMemoryRuntime({ st, providers: p.provider });
    await runtime.start();

    await st.generate({ type: 'normal', userText: '你好', replyText: '回复' });
    // MESSAGE_RECEIVED + CHARACTER_MESSAGE_RENDERED both fire; only one call.
    assert.equal(finals.length, 1);
    assert.equal(finals[0].messageId, 1);
    assert.equal(finals[0].chatId, 'chat-1');
    assert.equal(finals[0].epoch, 1);
    assert.equal(finals[0].chat[1].mes, '回复');

    // A swipe is a new generation for the same message id and fires again.
    await st.generate({ type: 'swipe', replyText: '另一版' });
    assert.equal(finals.length, 2);
    assert.equal(finals[1].messageId, 1);

    await st.generate({ type: 'quiet' });
    await st.generate({ type: 'normal', dryRun: true });
    assert.equal(finals.length, 2);
});

test('MESSAGE_DELETED forwards the current chat to the rollback provider', async () => {
    const st = createStMock();
    const p = createProvider();
    const deletions = [];
    p.provider.onMessagesDeleted = async (info) => {
        deletions.push({ chatId: info.chatId, length: info.chat.length });
    };
    const runtime = Runtime.createMemoryRuntime({ st, providers: p.provider });
    await runtime.start();

    await st.generate({ type: 'normal', userText: '你好', replyText: '回复' });
    assert.equal(deletions.length, 0);

    await st.deleteMessage(0);
    assert.deepEqual(deletions, [{ chatId: 'chat-1', length: 1 }]);

    // Regenerate deletes the trailing AI message before generating.
    await st.generate({ type: 'regenerate', replyText: '重写' });
    assert.equal(deletions.length, 2);
    assert.equal(deletions[1].length, 0);
});

test('a send without generation restores ready recall instead of consuming it', async () => {
    const st = createStMock();
    const p = createProvider({ recall: readyRecall('r1', 1) });
    const promptsAtReady = [];
    st.eventSource.on(st.eventTypes.CHAT_COMPLETION_PROMPT_READY, () => {
        promptsAtReady.push(st.activePrompts());
    });
    const runtime = Runtime.createMemoryRuntime({ st, providers: p.provider });
    await runtime.start();

    // `/send`-like: a generation starts, the user message is stored, and the
    // command aborts before any model request.
    await st.emit(st.eventTypes.GENERATION_STARTED, 'normal', { automatic_trigger: false }, false);
    await st.sendUserMessage('只发送不生成');
    assert.equal(st.extensionPrompts.apercus_recall.value, 'RECALL BLOCK');
    assert.equal(p.log.recallWrites.length, 0);
    assert.equal(p.getRecall().consumed, false);

    await st.generate({ type: 'normal', userText: '真正的问题', replyText: '回复' });
    assert.equal(p.log.recallWrites.length, 2);
    assert.equal(p.log.recallWrites[0].consumed, false);
    assert.equal(p.log.recallWrites[1].consumed, true);
    assert.equal(p.getRecall().consumed, true);
    assert.equal(promptsAtReady[0].apercus_recall, 'RECALL BLOCK');
});

test('an armed round that never gets a user message does not become a continuation', async () => {
    const st = createStMock();
    const p = createProvider({
        recall: readyRecall('r1', 1),
        stateBlocks: { 'alice.png': 'STATE ALICE' },
    });
    const promptsAtReady = [];
    st.eventSource.on(st.eventTypes.CHAT_COMPLETION_PROMPT_READY, () => {
        promptsAtReady.push(st.activePrompts());
    });
    const runtime = Runtime.createMemoryRuntime({ st, providers: p.provider });
    await runtime.start();

    // Slash command: GENERATION_STARTED with no MESSAGE_SENT and no end event.
    await st.emit(st.eventTypes.GENERATION_STARTED, 'normal', { automatic_trigger: false }, false);

    await st.generate({ type: 'normal', userText: '你好', replyText: '回复' });
    assert.equal(promptsAtReady[0].apercus_recall, 'RECALL BLOCK');
    assert.equal(p.getRecall().consumed, true);
});

test('a stopped generation still runs the story-final hook for its final reply', async () => {
    const st = createStMock();
    const p = createProvider();
    const finals = [];
    p.provider.onStoryMessageFinal = async (info) => finals.push(info.messageId);
    const runtime = Runtime.createMemoryRuntime({ st, providers: p.provider });
    await runtime.start();

    await st.emit(st.eventTypes.GENERATION_STARTED, 'normal', { automatic_trigger: false }, false);
    await st.sendUserMessage('你好');
    const id = st.addAssistantMessage('半截回复');
    await st.emit(st.eventTypes.GENERATION_ENDED, st.chat.length);
    await st.emit(st.eventTypes.GENERATION_STOPPED);
    await st.emit(st.eventTypes.MESSAGE_RECEIVED, id, 'normal');

    assert.deepEqual(finals, [id]);
});

test('a group send with no member generation restores ready recall at wrapper end', async () => {
    const st = createStMock({ groupId: 'group-1' });
    const p = createProvider({ recall: readyRecall('r1', 1) });
    const runtime = Runtime.createMemoryRuntime({ st, providers: p.provider });
    await runtime.start();

    await st.emit(st.eventTypes.GENERATION_STARTED, 'normal', { automatic_trigger: false }, false);
    await st.sendUserMessage('群消息');
    assert.equal(p.log.recallWrites.length, 0);

    await st.emit(st.eventTypes.GROUP_WRAPPER_FINISHED);
    assert.equal(p.log.recallWrites.length, 1);
    assert.equal(p.log.recallWrites[0].consumed, false);
    assert.equal(p.getRecall().consumed, false);
});

test('searching recall injects the neutral hint and stays unconsumed', async () => {
    const st = createStMock();
    const searching = Recall.createDispatch('r-search', 1);
    const p = createProvider({ recall: searching });
    const promptsAtReady = [];
    st.eventSource.on(st.eventTypes.CHAT_COMPLETION_PROMPT_READY, () => {
        promptsAtReady.push(st.activePrompts());
    });
    const runtime = Runtime.createMemoryRuntime({ st, providers: p.provider });
    await runtime.start();

    await st.generate({ type: 'normal', userText: '你好', replyText: '回复' });
    assert.equal(promptsAtReady[0].apercus_recall, Prompt.renderRecallSearchingBlock());
    assert.deepEqual(p.getRecall(), searching);
    assert.equal(p.log.recallWrites.length, 0);
    assert.equal(st.extensionPrompts.apercus_recall.value, '');
});

test('a nested quiet ending does not restore or drop the outer pending recall', async () => {
    const st = createStMock();
    const p = createProvider({ recall: readyRecall('r1', 1) });
    const runtime = Runtime.createMemoryRuntime({ st, providers: p.provider });
    await runtime.start();

    await st.emit(st.eventTypes.GENERATION_STARTED, 'normal', { automatic_trigger: false }, false);
    await st.sendUserMessage('你好');
    assert.equal(st.extensionPrompts.apercus_recall.value, 'RECALL BLOCK');
    assert.equal(p.log.recallWrites.length, 0);

    // Nested quiet generation: prompts suspended, then restored on its end.
    await st.emit(st.eventTypes.GENERATION_STARTED, 'quiet', { automatic_trigger: false }, false);
    assert.equal(st.extensionPrompts.apercus_recall.value, '');
    await st.emit(st.eventTypes.GENERATION_ENDED, st.chat.length);
    assert.equal(st.extensionPrompts.apercus_recall.value, 'RECALL BLOCK');
    // The outer pending recall must still be pending, not restored.
    assert.equal(p.log.recallWrites.length, 0);
    assert.equal(p.getRecall().consumed, false);

    await st.emit(st.eventTypes.CHAT_COMPLETION_PROMPT_READY, { chat: [], dryRun: false });
    assert.equal(p.getRecall().consumed, true);
    assert.equal(p.log.recallWrites.length, 1);

    await st.emit(st.eventTypes.GENERATION_ENDED, st.chat.length);
    assert.equal(st.extensionPrompts.apercus_recall.value, '');
});

test('a nested quiet stopped with ENDED+STOPPED pair leaves the outer round intact', async () => {
    const st = createStMock();
    const p = createProvider({ recall: readyRecall('r1', 1) });
    const runtime = Runtime.createMemoryRuntime({ st, providers: p.provider });
    await runtime.start();

    await st.emit(st.eventTypes.GENERATION_STARTED, 'normal', { automatic_trigger: false }, false);
    await st.sendUserMessage('你好');
    assert.equal(st.extensionPrompts.apercus_recall.value, 'RECALL BLOCK');

    // ST stopGeneration emits GENERATION_ENDED (hideStopButton) and then
    // GENERATION_STOPPED for the same generation: a duplicate finish.
    await st.emit(st.eventTypes.GENERATION_STARTED, 'quiet', { automatic_trigger: false }, false);
    await st.emit(st.eventTypes.GENERATION_ENDED, st.chat.length);
    await st.emit(st.eventTypes.GENERATION_STOPPED);
    // Outer prompts restored once, outer pending recall still pending.
    assert.equal(st.extensionPrompts.apercus_recall.value, 'RECALL BLOCK');
    assert.equal(p.log.recallWrites.length, 0);

    await st.emit(st.eventTypes.CHAT_COMPLETION_PROMPT_READY, { chat: [], dryRun: false });
    assert.equal(p.getRecall().consumed, true);
    assert.equal(p.log.recallWrites.length, 1);

    await st.emit(st.eventTypes.GENERATION_ENDED, st.chat.length);
    assert.equal(st.extensionPrompts.apercus_recall.value, '');
});

test('a failing recall block build keeps the ready recall for a later round', async () => {
    const st = createStMock();
    const p = createProvider({ recall: readyRecall('r1', 1) });
    let failBuild = true;
    p.provider.buildRecallBlock = async () => {
        if (failBuild) throw new Error('gateway down');
        return { block: 'RECALL BLOCK' };
    };
    const runtime = Runtime.createMemoryRuntime({ st, providers: p.provider });
    await runtime.start();

    const first = await st.generate({ type: 'normal', userText: '你好', replyText: '回复' });
    assert.equal(first.messageId, 1);
    assert.equal(st.activePrompts().apercus_recall, undefined);
    assert.equal(p.getRecall().status, 'ready');
    assert.equal(p.getRecall().consumed, false);

    failBuild = false;
    const promptsAtReady = [];
    st.eventSource.on(st.eventTypes.CHAT_COMPLETION_PROMPT_READY, () => {
        promptsAtReady.push(st.activePrompts());
    });
    await st.generate({ type: 'normal', userText: '再问', replyText: '回复二' });
    assert.equal(promptsAtReady[0].apercus_recall, 'RECALL BLOCK');
    assert.equal(p.getRecall().consumed, true);
});

test('a throwing tag-detection provider never breaks streaming or stripping', async () => {
    const st = createStMock();
    const p = createProvider();
    p.provider.onTagDetected = async () => { throw new Error('search down'); };
    const runtime = Runtime.createMemoryRuntime({ st, providers: p.provider });
    await runtime.start();

    const result = await st.generate({
        type: 'normal',
        userText: '你好',
        replyText: '前文<!--apercus-recall-->后文',
        chunks: ['前文', '前文<!--apercus-recall-->后文'],
    });
    assert.equal(result.messageId, 1);
    assert.equal(st.chat[1].mes, '前文后文');
});

test('a stopped generation final message still dispatches its recall tag', async () => {
    const st = createStMock();
    const p = createProvider();
    const runtime = Runtime.createMemoryRuntime({ st, providers: p.provider });
    await runtime.start();

    await st.emit(st.eventTypes.GENERATION_STARTED, 'normal', { automatic_trigger: false }, false);
    await st.sendUserMessage('你好');
    const id = st.addAssistantMessage('半截<!--apercus-recall-->回复');
    await st.emit(st.eventTypes.GENERATION_ENDED, st.chat.length);
    await st.emit(st.eventTypes.GENERATION_STOPPED);
    await st.emit(st.eventTypes.MESSAGE_RECEIVED, id, 'normal');

    assert.equal(p.log.tagDetections.length, 1);
    assert.equal(st.chat[id].mes, '半截回复');
});

test('a literal recall tag in a user message is never a dispatch source', async () => {
    const st = createStMock();
    const p = createProvider();
    const runtime = Runtime.createMemoryRuntime({ st, providers: p.provider });
    await runtime.start();

    await st.emit(st.eventTypes.GENERATION_STARTED, 'normal', { automatic_trigger: false }, false);
    await st.sendUserMessage('用户写了<!--apercus-recall-->标签');
    await st.emit(st.eventTypes.GENERATION_ENDED, st.chat.length);
    assert.equal(p.log.tagDetections.length, 0);
});

test('an invalid generation mode does not corrupt the generation stack', async () => {
    const st = createStMock();
    const p = createProvider({ recall: readyRecall('r1', 1) });
    const runtime = Runtime.createMemoryRuntime({ st, providers: p.provider });
    await runtime.start();

    await st.emit(st.eventTypes.GENERATION_STARTED, 'bogus', {}, false);
    await st.emit(st.eventTypes.GENERATION_ENDED, st.chat.length);

    const result = await st.generate({ type: 'normal', userText: '你好', replyText: '回复' });
    assert.equal(result.messageId, 1);
    assert.equal(p.getRecall().consumed, true);
    assert.equal(st.extensionPrompts.apercus_recall.value, '');
});

test('MESSAGE_DELETED clears a mounted recall prompt before rollback', async () => {
    const st = createStMock();
    const p = createProvider({ recall: readyRecall('r1', 1) });
    const runtime = Runtime.createMemoryRuntime({ st, providers: p.provider });
    await runtime.start();

    await st.emit(st.eventTypes.GENERATION_STARTED, 'normal', { automatic_trigger: false }, false);
    await st.sendUserMessage('你好');
    assert.equal(st.extensionPrompts.apercus_recall.value, 'RECALL BLOCK');
    await st.deleteMessage(st.chat.length - 1);
    assert.notEqual(st.extensionPrompts.apercus_recall?.value, 'RECALL BLOCK');
});

test('runtime forwards raw generation, prompt, dry-run and settings-ready events to observer callbacks', async () => {
    const st = createStMock();
    const p = createProvider();
    const seen = [];
    p.provider.onGenerationStarted = (type, options, dryRun) => {
        seen.push(['start', type, Boolean(options && options.automatic_trigger), dryRun]);
    };
    p.provider.onCompletionPromptReady = (...args) => seen.push(['prompt', ...args]);
    p.provider.onGenerateAfterData = (generateData, dryRun) => {
        seen.push(['after', Array.isArray(generateData.prompt), dryRun]);
    };
    p.provider.onCompletionSettingsReady = (generateData) => {
        seen.push(['settings', generateData.model]);
    };
    p.provider.onGenerationFinished = (kind) => seen.push(['finish', kind]);
    const runtime = Runtime.createMemoryRuntime({ st, providers: p.provider });
    await runtime.start();

    const settingsData = { model: 'model-a', messages: [] };
    const afterData = { prompt: [{ role: 'user', content: 'hi' }] };
    await st.emit(st.eventTypes.GENERATION_STARTED, 'swipe', { automatic_trigger: true }, false);
    await st.emit(st.eventTypes.CHAT_COMPLETION_PROMPT_READY, { chat: [], dryRun: false });
    await st.emit(st.eventTypes.GENERATE_AFTER_DATA, afterData, true);
    await st.emit(st.eventTypes.CHAT_COMPLETION_SETTINGS_READY, settingsData);
    await st.emit(st.eventTypes.GENERATION_ENDED, 0);
    assert.deepEqual(seen, [
        ['start', 'swipe', true, false],
        ['prompt', { chat: [], dryRun: false }],
        ['after', true, true],
        ['settings', 'model-a'],
        ['finish', 'ended'],
    ]);
});

test('runtime starts when observation-only event keys are absent', async () => {
    const st = createStMock();
    const trimmed = { ...st.eventTypes };
    for (const key of [
        'CHAT_COMPLETION_PROMPT_READY',
        'GENERATE_AFTER_DATA',
        'CHAT_COMPLETION_SETTINGS_READY',
        'GENERATE_AFTER_COMBINE_PROMPTS',
    ]) {
        delete trimmed[key];
    }
    st.eventTypes = trimmed;
    const p = createProvider({
        recall: readyRecall('r1', 1),
        stateBlocks: { 'alice.png': 'STATE ALICE' },
    });
    const runtime = Runtime.createMemoryRuntime({ st, providers: p.provider });
    await runtime.start();

    const result = await st.generate({ type: 'normal', userText: '你好', replyText: '回复' });
    assert.equal(result.messageId, 1);
    assert.equal(p.getRecall().consumed, true);
    assert.equal(p.log.recallWrites.length, 1);
    assert.equal(st.extensionPrompts.apercus_recall.value, '');
    assert.equal(st.extensionPrompts['apercus_state_alice.png'].value, 'STATE ALICE');
});

test('runtime requires cleanup events GENERATION_STOPPED and GROUP_WRAPPER_FINISHED', () => {
    for (const key of ['GENERATION_STOPPED', 'GROUP_WRAPPER_FINISHED']) {
        const st = createStMock();
        const eventTypes = { ...st.eventTypes };
        delete eventTypes[key];
        st.eventTypes = eventTypes;
        const p = createProvider();
        assert.throws(
            () => Runtime.createMemoryRuntime({ st, providers: p.provider }),
            new RegExp(`eventTypes\.${key} is required`),
        );
    }
});

test('calibration dry-run marker skips injection lifecycle cleanup and finish handlers', async () => {
    const st = createStMock();
    const p = createProvider({
        recall: readyRecall('r1', 1),
        stateBlocks: { 'alice.png': 'STATE ALICE' },
    });
    const runtime = Runtime.createMemoryRuntime({ st, providers: p.provider });
    await runtime.start();

    await st.generate({
        type: 'normal',
        userText: '你好',
        replyText: '回复',
        emitEnd: false,
    });
    assert.equal(st.extensionPrompts.apercus_recall.value, 'RECALL BLOCK');
    assert.equal(st.extensionPrompts['apercus_state_alice.png'].value, 'STATE ALICE');
    const beforeState = runtime.getInjectionState();
    let startedNotifications = 0;
    p.provider.onGenerationStarted = () => { startedNotifications += 1; };

    runtime.setCalibrationDryRun(true);
    await st.emit(st.eventTypes.GENERATION_STARTED, 'normal', { automatic_trigger: false }, true);
    assert.equal(startedNotifications, 0, 'calibration dry-run never notifies the observer');
    assert.equal(st.extensionPrompts.apercus_recall.value, 'RECALL BLOCK');
    assert.equal(st.extensionPrompts['apercus_state_alice.png'].value, 'STATE ALICE');
    assert.equal(runtime.getInjectionState(), beforeState);
    await st.emit(st.eventTypes.GENERATION_ENDED, st.chat.length);
    await st.emit(st.eventTypes.GENERATION_STOPPED);
    assert.equal(st.extensionPrompts.apercus_recall.value, 'RECALL BLOCK');
    assert.equal(runtime.getInjectionState(), beforeState);

    runtime.setCalibrationDryRun(false);
    await st.emit(st.eventTypes.GENERATION_ENDED, st.chat.length);
    assert.equal(st.extensionPrompts.apercus_recall.value, '');
});

test('a chat switch while buildRecallBlock is pending returns without injecting or consuming recall B', async () => {
    const st = createStMock({ chatId: 'chat-A' });
    const p = createProvider({ recall: readyRecall('rA', 1), epoch: 1 });
    let buildStarted;
    const started = new Promise((resolve) => { buildStarted = resolve; });
    let releaseBuild;
    const gate = new Promise((resolve) => { releaseBuild = resolve; });
    p.provider.buildRecallBlock = async () => {
        buildStarted();
        await gate;
        return { block: 'A BLOCK' };
    };
    const runtime = Runtime.createMemoryRuntime({ st, providers: p.provider });
    await runtime.start();
    await st.emit(st.eventTypes.GENERATION_STARTED, 'normal', { automatic_trigger: false }, false);
    const sending = st.sendUserMessage('你好 A');
    await started;
    const recallB = readyRecall('rB', 1);
    p.setRecall(recallB);
    await st.switchChat({ chatId: 'chat-B', chat: [], chatMetadata: {} });
    releaseBuild();
    await sending;
    assert.equal(st.activePrompts().apercus_recall, undefined);
    assert.equal(p.log.recallWrites.length, 0);
    assert.deepEqual(p.getRecall(), recallB);
    assert.equal(p.getRecall().consumed, false);
});

test('a recall identity change while buildRecallBlock is pending leaves the recall untouched', async () => {
    const st = createStMock({ chatId: 'chat-A' });
    const p = createProvider({ recall: readyRecall('rA', 1), epoch: 1 });
    let buildStarted;
    const started = new Promise((resolve) => { buildStarted = resolve; });
    let releaseBuild;
    const gate = new Promise((resolve) => { releaseBuild = resolve; });
    p.provider.buildRecallBlock = async () => {
        buildStarted();
        await gate;
        return { block: 'STALE A BLOCK' };
    };
    const runtime = Runtime.createMemoryRuntime({ st, providers: p.provider });
    await runtime.start();
    await st.emit(st.eventTypes.GENERATION_STARTED, 'normal', { automatic_trigger: false }, false);
    const sending = st.sendUserMessage('你好 A');
    await started;
    const recallB = readyRecall('rB', 1);
    p.setRecall(recallB);
    releaseBuild();
    await sending;
    assert.equal(st.activePrompts().apercus_recall, undefined);
    assert.equal(p.log.recallWrites.length, 0);
    assert.deepEqual(p.getRecall(), recallB);
    assert.equal(p.getRecall().consumed, false);
    assert.equal(runtime.getInjectionState().armedRecall, true, 'the stale onMessageSent did not consume the round');
});
