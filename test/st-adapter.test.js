'use strict';

const { before, test } = require('node:test');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const path = require('node:path');

let Adapter;

before(async () => {
    Adapter = await import(pathToFileURL(path.join(__dirname, '..', 'ui', 'memory', 'st-adapter.mjs')).href);
});

const promptTypes = { NONE: -1, IN_PROMPT: 0, IN_CHAT: 1, BEFORE_PROMPT: 2 };
const promptRoles = { SYSTEM: 0, USER: 1, ASSISTANT: 2 };

function fakeContext(overrides = {}) {
    const listeners = new Map();
    const context = {
        chat: [{ mes: '你好' }],
        chatId: 'chat-1',
        groupId: null,
        eventSource: {
            on(event, handler) {
                const list = listeners.get(event) || [];
                list.push(handler);
                listeners.set(event, list);
            },
            async emit(event, ...args) {
                for (const handler of listeners.get(event) || []) await handler(...args);
            },
        },
        eventTypes: { MESSAGE_SENT: 'message_sent' },
        setExtensionPrompt() {},
        saveChat: async () => {},
        getCurrentChatId: () => 'fallback-chat',
        ...overrides,
    };
    return context;
}

test('translates the object prompt config into ST positional enums', () => {
    const calls = [];
    const context = fakeContext({
        setExtensionPrompt: (...args) => calls.push(args),
    });
    const adapter = Adapter.createStAdapter({
        getContext: () => context,
        script: {
            syncMesToSwipe: () => true,
            extension_prompt_types: promptTypes,
            extension_prompt_roles: promptRoles,
        },
    });

    assert.equal(adapter.setExtensionPrompt('apercus_recall', '原文', {
        position: 'IN_CHAT',
        role: 'system',
        depth: 4,
        scan: false,
    }), true);
    assert.deepEqual(calls, [['apercus_recall', '原文', 1, 4, false, 0]]);

    assert.equal(adapter.setExtensionPrompt('k', 'v', { position: 'NONE', role: 'USER' }), true);
    assert.deepEqual(calls[1], ['k', 'v', -1, 4, false, 1]);

    assert.equal(adapter.setExtensionPrompt('k', 'v', { position: 'UNKNOWN', role: 'system' }), false);
    assert.equal(calls.length, 2);
});

test('reads the live context so a chat switch is visible, with chatId fallback', () => {
    let context = fakeContext();
    const adapter = Adapter.createStAdapter({
        getContext: () => context,
        script: {
            syncMesToSwipe: () => true,
            extension_prompt_types: promptTypes,
            extension_prompt_roles: promptRoles,
        },
    });

    assert.equal(adapter.getChatId(), 'chat-1');
    assert.equal(adapter.getChat()[0].mes, '你好');

    context = fakeContext({ chatId: '', chat: [{ mes: '新聊天' }], groupId: 'g1' });
    assert.equal(adapter.getChatId(), 'fallback-chat');
    assert.equal(adapter.getChat()[0].mes, '新聊天');
    assert.equal(adapter.getGroupId(), 'g1');

    context = fakeContext({ chatId: '', getCurrentChatId: () => '' });
    assert.equal(adapter.getChatId(), null);
});

test('exposes hideChatMessageRange only when the script provides it', () => {
    const base = {
        getContext: () => fakeContext(),
        script: {
            syncMesToSwipe: () => true,
            extension_prompt_types: promptTypes,
            extension_prompt_roles: promptRoles,
        },
    };
    assert.equal('hideChatMessageRange' in Adapter.createStAdapter(base), false);

    const hides = [];
    const withHide = Adapter.createStAdapter({
        ...base,
        script: {
            ...base.script,
            hideChatMessageRange: (start, end, unhide) => hides.push([start, end, unhide]),
        },
    });
    withHide.hideChatMessageRange(2, 5, true);
    assert.deepEqual(hides, [[2, 5, true]]);
});

test('fails closed on a missing context or script export', () => {
    assert.throws(() => Adapter.createStAdapter(null), /getContext is required/);
    assert.throws(() => Adapter.createStAdapter({ getContext: () => fakeContext() }), /script is required/);
    assert.throws(() => Adapter.createStAdapter({
        getContext: () => fakeContext(),
        script: { extension_prompt_types: promptTypes, extension_prompt_roles: promptRoles },
    }), /script.syncMesToSwipe is required/);
    assert.throws(() => Adapter.createStAdapter({
        getContext: () => fakeContext({ setExtensionPrompt: undefined }),
        script: {
            syncMesToSwipe: () => true,
            extension_prompt_types: promptTypes,
            extension_prompt_roles: promptRoles,
        },
    }), /context.setExtensionPrompt is required/);
});
