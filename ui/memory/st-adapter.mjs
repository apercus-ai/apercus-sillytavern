/**
 * SillyTavern adapter for the memory runtime.
 *
 * The runtime expects an adapter-shaped `st`:
 *   setExtensionPrompt(key, value, { position, role, depth, scan })
 * but SillyTavern 1.17.0 exposes a positional signature and numeric enums:
 *   setExtensionPrompt(key, value, position, depth, scan, role, filter)
 * This module translates between them and reads the live context on every
 * call, because a chat switch can replace the chat array.
 *
 * Verified against SillyTavern 1.17.0 source:
 * - getContext() provides chat, chatId, groupId, eventSource, eventTypes,
 *   setExtensionPrompt and saveChat (saveChatConditional).
 * - extension_prompt_types / extension_prompt_roles are script exports.
 * - syncMesToSwipe is a script export; hideChatMessageRange lives in chats.js.
 */

function validateInput(input) {
    if (!input || typeof input !== 'object' || typeof input.getContext !== 'function') {
        throw new TypeError('getContext is required');
    }
    const script = input.script;
    if (!script || typeof script !== 'object') throw new TypeError('script is required');
    for (const key of ['syncMesToSwipe', 'extension_prompt_types', 'extension_prompt_roles']) {
        if (!(key in script)) throw new TypeError(`script.${key} is required`);
    }
    const context = input.getContext();
    if (!context || typeof context !== 'object') throw new TypeError('context is required');
    for (const key of ['eventSource', 'eventTypes', 'chat', 'setExtensionPrompt', 'saveChat']) {
        if (!(key in context)) throw new TypeError(`context.${key} is required`);
    }
    if (!context.eventSource || typeof context.eventSource.on !== 'function') {
        throw new TypeError('context.eventSource.on is required');
    }
    if (typeof context.setExtensionPrompt !== 'function') {
        throw new TypeError('context.setExtensionPrompt is required');
    }
    if (typeof context.saveChat !== 'function') {
        throw new TypeError('context.saveChat is required');
    }
    if (typeof script.syncMesToSwipe !== 'function') {
        throw new TypeError('script.syncMesToSwipe is required');
    }
}

/**
 * @param {{
 *   getContext: () => object,
 *   script: {
 *     syncMesToSwipe: Function,
 *     hideChatMessageRange?: Function,
 *     extension_prompt_types: Record<string, number>,
 *     extension_prompt_roles: Record<string, number>
 *   }
 * }} input
 */
export function createStAdapter(input) {
    validateInput(input);
    const { getContext, script } = input;
    const positions = script.extension_prompt_types;
    const roles = script.extension_prompt_roles;

    function resolveChatId(context) {
        if (typeof context.chatId === 'string' && context.chatId.length > 0) {
            return context.chatId;
        }
        if (typeof context.getCurrentChatId === 'function') {
            const current = context.getCurrentChatId();
            if (typeof current === 'string' && current.length > 0) return current;
        }
        return null;
    }

    const adapter = {
        get eventSource() { return getContext().eventSource; },
        get eventTypes() { return getContext().eventTypes; },
        getChat: () => getContext().chat,
        getChatId: () => resolveChatId(getContext()),
        getGroupId: () => getContext().groupId ?? null,
        setExtensionPrompt(key, value, config = {}) {
            const position = positions[config.position];
            const role = roles[String(config.role).toUpperCase()];
            if (!Number.isInteger(position) || !Number.isInteger(role)) return false;
            getContext().setExtensionPrompt(
                key,
                value,
                position,
                config.depth ?? 4,
                config.scan === true,
                role,
            );
            return true;
        },
        syncMesToSwipe: (messageId) => script.syncMesToSwipe(messageId),
        saveChat: () => getContext().saveChat(),
    };
    if (typeof script.hideChatMessageRange === 'function') {
        adapter.hideChatMessageRange = (start, end, unhide) => (
            script.hideChatMessageRange(start, end, unhide)
        );
    }
    return adapter;
}
