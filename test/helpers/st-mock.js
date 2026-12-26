'use strict';

/**
 * Minimal SillyTavern 1.17.0 behavior mock for integration tests.
 *
 * Mirrors the event order and observable effects relevant to the memory
 * modules:
 * - GENERATION_STARTED -> normal user message inserted -> MESSAGE_SENT
 *   -> request assembly (CHAT_COMPLETION_PROMPT_READY) -> streaming tokens
 *   -> MESSAGE_RECEIVED / CHARACTER_MESSAGE_RENDERED -> GENERATION_ENDED.
 * - setExtensionPrompt stores extension_prompts entries like ST.
 * - hideChatMessageRange toggles is_system in place and saves.
 * - syncMesToSwipe copies mes/extra into the active swipe.
 * - CHAT_CHANGED / CHAT_LOADED clear extension prompts like clearChat().
 *
 * This is not a running SillyTavern and does not prove real-ST acceptance.
 */

const EVENT_TYPES = Object.freeze({
    STREAM_TOKEN_RECEIVED: 'stream_token_received',
    MESSAGE_SENT: 'message_sent',
    MESSAGE_RECEIVED: 'message_received',
    CHARACTER_MESSAGE_RENDERED: 'character_message_rendered',
    MESSAGE_DELETED: 'message_deleted',
    USER_MESSAGE_RENDERED: 'user_message_rendered',
    GENERATION_STARTED: 'generation_started',
    GENERATION_ENDED: 'generation_ended',
    GENERATION_STOPPED: 'generation_stopped',
    GROUP_WRAPPER_STARTED: 'group_wrapper_started',
    GROUP_WRAPPER_FINISHED: 'group_wrapper_finished',
    CHAT_CHANGED: 'chat_id_changed',
    CHAT_LOADED: 'chatLoaded',
    CHAT_COMPLETION_PROMPT_READY: 'chat_completion_prompt_ready',
    GENERATE_AFTER_DATA: 'generate_after_data',
    CHAT_COMPLETION_SETTINGS_READY: 'chat_completion_settings_ready',
    GENERATE_AFTER_COMBINE_PROMPTS: 'generate_after_combine_prompts',
});

function createEventSource() {
    const handlers = new Map();
    return {
        on(event, handler) {
            if (typeof event !== 'string' || typeof handler !== 'function') {
                throw new TypeError('invalid event listener');
            }
            const list = handlers.get(event) || [];
            list.push(handler);
            handlers.set(event, list);
            return () => {
                const current = handlers.get(event) || [];
                handlers.set(event, current.filter((item) => item !== handler));
            };
        },
        async emit(event, ...args) {
            const list = [...(handlers.get(event) || [])];
            for (const handler of list) await handler(...args);
        },
        listenerCount(event) {
            return (handlers.get(event) || []).length;
        },
    };
}

function cloneExtra(extra) {
    return structuredClone(extra || {});
}

function createStMock(options = {}) {
    let chat = Array.isArray(options.chat) ? options.chat : [];
    let chatMetadata = options.chatMetadata && typeof options.chatMetadata === 'object'
        ? options.chatMetadata
        : {};
    let chatId = typeof options.chatId === 'string' ? options.chatId : 'chat-1';
    let groupId = options.groupId ?? null;
    const extensionPrompts = {};
    const eventSource = createEventSource();
    const promptWrites = [];
    const syncCalls = [];
    const userFiles = new Map();
    const fileCalls = [];
    const FILE_NAME_RE = /^[a-zA-Z0-9_\-.]+$/;
    let saveCount = 0;

    function emit(event, ...args) {
        return eventSource.emit(event, ...args);
    }

    function setExtensionPrompt(key, value, config = {}) {
        const text = String(value);
        extensionPrompts[key] = {
            value: text,
            position: config.position ?? 'IN_CHAT',
            depth: Number(config.depth ?? 4),
            scan: Boolean(config.scan ?? false),
            role: config.role ?? 'system',
        };
        promptWrites.push({ key, value: text, config: { ...config } });
    }

    function activePrompts() {
        const result = {};
        for (const [key, entry] of Object.entries(extensionPrompts)) {
            if (entry && typeof entry.value === 'string' && entry.value.length > 0) {
                result[key] = entry.value;
            }
        }
        return result;
    }

    async function saveChat() {
        saveCount += 1;
    }

    function syncMesToSwipe(messageId = null) {
        if (!chat.length) return false;
        const targetId = messageId ?? chat.length - 1;
        if (targetId >= chat.length || targetId < 0) return false;
        const message = chat[targetId];
        if (!message) return false;
        if (typeof message.swipe_id !== 'number') return false;
        if (!Array.isArray(message.swipe_info) || !Array.isArray(message.swipes)) return false;
        if (typeof message.swipes[message.swipe_id] !== 'string' || !message.swipe_info[message.swipe_id]) {
            return false;
        }
        const swipeInfo = message.swipe_info[message.swipe_id];
        if (typeof swipeInfo !== 'object') return false;

        if (chatMetadata.tainted || chat.length > 1) {
            message.swipes[message.swipe_id] = message.mes;
        }
        swipeInfo.send_date = message.send_date;
        swipeInfo.gen_started = message.gen_started;
        swipeInfo.gen_finished = message.gen_finished;
        swipeInfo.extra = cloneExtra(message.extra);
        syncCalls.push(targetId);
        return true;
    }

    async function hideChatMessageRange(start, end, unhide = false) {
        if (Number.isNaN(Number(start))) return;
        const startId = Number(start);
        const endId = end === undefined || end === null ? startId : Number(end);
        const hide = !unhide;
        for (let messageId = startId; messageId <= endId; messageId += 1) {
            const message = chat[messageId];
            if (!message) continue;
            message.is_system = hide;
        }
        await saveChat();
    }

    function makeUserMessage(text, name = 'You') {
        return {
            name,
            is_user: true,
            is_system: false,
            mes: text,
            extra: {},
            send_date: 1,
        };
    }

    function makeAssistantMessage(text, messageOptions = {}) {
        const displayText = messageOptions.displayText ?? text;
        return {
            name: messageOptions.name ?? 'Assistant',
            is_user: false,
            is_system: messageOptions.is_system === true,
            mes: text,
            extra: {
                display_text: displayText,
                ...(messageOptions.extra || {}),
            },
            swipes: Array.isArray(messageOptions.swipes) ? [...messageOptions.swipes] : [text],
            swipe_id: Number.isInteger(messageOptions.swipeId) ? messageOptions.swipeId : 0,
            swipe_info: Array.isArray(messageOptions.swipeInfo)
                ? structuredClone(messageOptions.swipeInfo)
                : [{
                    send_date: 1,
                    gen_started: 1,
                    gen_finished: 1,
                    extra: { display_text: displayText },
                }],
            send_date: 1,
            gen_started: 1,
            gen_finished: 1,
        };
    }

    async function sendUserMessage(text, sendOptions = {}) {
        const messageId = chat.length;
        chat.push(makeUserMessage(text, sendOptions.name));
        await saveChat();
        if (sendOptions.emit !== false) {
            await emit(EVENT_TYPES.MESSAGE_SENT, messageId);
            await emit(EVENT_TYPES.USER_MESSAGE_RENDERED, messageId);
        }
        return messageId;
    }

    function addAssistantMessage(text, messageOptions = {}) {
        const messageId = chat.length;
        chat.push(makeAssistantMessage(text, messageOptions));
        return messageId;
    }

    async function deleteMessage(messageId) {
        if (!Number.isInteger(messageId) || messageId < 0 || messageId >= chat.length) return false;
        chat.splice(messageId, 1);
        await emit(EVENT_TYPES.MESSAGE_DELETED, chat.length);
        return true;
    }

    async function generate(generateOptions = {}) {
        const type = generateOptions.type ?? 'normal';
        const dryRun = generateOptions.dryRun === true;
        const automaticTrigger = generateOptions.automaticTrigger === true;
        const streaming = generateOptions.streaming !== false;
        const emitEnd = generateOptions.emitEnd !== false;
        const replyText = typeof generateOptions.replyText === 'string' ? generateOptions.replyText : null;
        const userText = typeof generateOptions.userText === 'string' ? generateOptions.userText : null;

        await emit(
            EVENT_TYPES.GENERATION_STARTED,
            type,
            { automatic_trigger: automaticTrigger },
            dryRun,
        );

        if (dryRun) return { messageId: null, dryRun: true };

        // ST deletes the trailing AI message for regenerate after
        // GENERATION_STARTED, inside the same Generate call.
        if (type === 'regenerate' && generateOptions.deleteLast !== false) {
            if (chat.length > 0) {
                const last = chat[chat.length - 1];
                if (last && !last.is_user && !last.is_system) {
                    chat.pop();
                    await emit(EVENT_TYPES.MESSAGE_DELETED, chat.length);
                    await saveChat();
                }
            }
        }

        if (type === 'normal' && !automaticTrigger && userText !== null && userText.length > 0) {
            await sendUserMessage(userText);
        }

        const chatView = chat
            .filter((message) => !message.is_system)
            .map((message) => ({
                role: message.is_user ? 'user' : 'assistant',
                content: message.mes,
            }));
        await emit(EVENT_TYPES.CHAT_COMPLETION_PROMPT_READY, { chat: chatView, dryRun: false });

        let messageId = null;
        let target = null;

        if (replyText !== null && type !== 'quiet' && type !== 'impersonate') {
            if (type === 'swipe') {
                target = chat.length > 0 ? chat[chat.length - 1] : null;
                if (!target || target.is_user) {
                    messageId = addAssistantMessage(replyText, { name: generateOptions.name });
                    target = chat[messageId];
                } else {
                    messageId = chat.length - 1;
                    if (!Array.isArray(target.swipes)) target.swipes = [];
                    if (!Array.isArray(target.swipe_info)) target.swipe_info = [];
                    target.swipe_id = target.swipes.length;
                    target.swipes.push(replyText);
                    target.swipe_info.push({
                        send_date: 1,
                        gen_started: 1,
                        gen_finished: 1,
                        extra: { display_text: replyText },
                    });
                    target.mes = replyText;
                    target.extra = { ...(target.extra || {}), display_text: replyText };
                }
            } else if (type === 'continue') {
                target = chat.length > 0 ? chat[chat.length - 1] : null;
                if (!target || target.is_user) {
                    messageId = addAssistantMessage(replyText, { name: generateOptions.name });
                    target = chat[messageId];
                } else {
                    messageId = chat.length - 1;
                    target.mes = `${target.mes}${replyText}`;
                    target.extra = {
                        ...(target.extra || {}),
                        display_text: `${target.extra?.display_text ?? ''}${replyText}`,
                    };
                    if (Array.isArray(target.swipes) && typeof target.swipe_id === 'number') {
                        target.swipes[target.swipe_id] = target.mes;
                    }
                    if (Array.isArray(target.swipe_info) && typeof target.swipe_id === 'number') {
                        target.swipe_info[target.swipe_id].extra = cloneExtra(target.extra);
                    }
                }
            } else {
                messageId = addAssistantMessage(replyText, { name: generateOptions.name });
                target = chat[messageId];
            }

            if (streaming) {
                const chunks = Array.isArray(generateOptions.chunks)
                    ? generateOptions.chunks
                    : [replyText];
                for (const chunk of chunks) {
                    if (typeof chunk !== 'string') continue;
                    if (target) {
                        target.mes = chunk;
                        if (Array.isArray(target.swipes) && typeof target.swipe_id === 'number') {
                            target.swipes[target.swipe_id] = chunk;
                        }
                        if (Array.isArray(target.swipe_info) && typeof target.swipe_id === 'number') {
                            const info = target.swipe_info[target.swipe_id];
                            if (info && info.extra) info.extra.display_text = chunk;
                        }
                    }
                    await emit(EVENT_TYPES.STREAM_TOKEN_RECEIVED, chunk);
                }
            }

            if (target) {
                target.mes = replyText;
                if (Array.isArray(target.swipes) && typeof target.swipe_id === 'number') {
                    target.swipes[target.swipe_id] = replyText;
                }
                target.extra = { ...(target.extra || {}), display_text: replyText };
                if (Array.isArray(target.swipe_info) && typeof target.swipe_id === 'number') {
                    const info = target.swipe_info[target.swipe_id];
                    if (info) info.extra = cloneExtra(target.extra);
                }
            }

            await emit(EVENT_TYPES.MESSAGE_RECEIVED, messageId, type);
            await emit(EVENT_TYPES.CHARACTER_MESSAGE_RENDERED, messageId, type);
        }

        if (emitEnd) await emit(EVENT_TYPES.GENERATION_ENDED, chat.length);
        return { messageId, dryRun: false };
    }

    async function stopGeneration() {
        await emit(EVENT_TYPES.GENERATION_ENDED, chat.length);
        await emit(EVENT_TYPES.GENERATION_STOPPED);
    }

    async function switchChat(switchOptions = {}) {
        for (const key of Object.keys(extensionPrompts)) delete extensionPrompts[key];
        chat = Array.isArray(switchOptions.chat) ? switchOptions.chat : [];
        chatId = typeof switchOptions.chatId === 'string' ? switchOptions.chatId : 'chat-2';
        chatMetadata = switchOptions.chatMetadata && typeof switchOptions.chatMetadata === 'object'
            ? switchOptions.chatMetadata
            : {};
        await emit(EVENT_TYPES.CHAT_LOADED, { detail: { id: chatId } });
        await emit(EVENT_TYPES.CHAT_CHANGED, chatId);
    }

    // Mimics ST user files endpoints: names are restricted to safe characters,
    // uploaded files live under user/files/<name>, reads/deletes address one file.
    const fileApi = {
        async upload({ fileName, text }) {
            fileCalls.push({ op: 'upload', fileName });
            if (typeof fileName !== 'string' || !FILE_NAME_RE.test(fileName) || fileName.startsWith('.')) {
                return { ok: false, reason: 'invalid_filename' };
            }
            userFiles.set(fileName, String(text));
            return { ok: true, path: `/user/files/${fileName}` };
        },
        async read({ fileName }) {
            fileCalls.push({ op: 'read', fileName });
            if (!userFiles.has(fileName)) return { ok: false, reason: 'not_found' };
            return { ok: true, text: userFiles.get(fileName) };
        },
        async remove({ fileName }) {
            fileCalls.push({ op: 'remove', fileName });
            if (!userFiles.has(fileName)) return { ok: false, reason: 'not_found' };
            userFiles.delete(fileName);
            return { ok: true };
        },
    };

    const st = {
        eventSource,
        eventTypes: EVENT_TYPES,
        extensionPrompts,
        promptWrites,
        syncCalls,
        userFiles,
        fileCalls,
        fileApi,
        get chat() { return chat; },
        get chatMetadata() { return chatMetadata; },
        get chatId() { return chatId; },
        get groupId() { return groupId; },
        get saveCount() { return saveCount; },
        setGroupId(value) { groupId = value ?? null; },
        getChat() { return chat; },
        getChatId() { return chatId; },
        getGroupId() { return groupId; },
        setExtensionPrompt,
        activePrompts,
        syncMesToSwipe,
        hideChatMessageRange,
        saveChat,
        emit,
        sendUserMessage,
        addAssistantMessage,
        makeAssistantMessage,
        deleteMessage,
        generate,
        stopGeneration,
        switchChat,
    };

    return st;
}

module.exports = {
    EVENT_TYPES,
    createStMock,
};
