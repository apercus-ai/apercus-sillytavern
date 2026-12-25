/**
 * Build the state blocks mounted for one request from the current metadata
 * and chat. Pure: no SillyTavern imports, no prompt writes, no persistence.
 */

import { findPresentCharacters, selectStateTargets } from './presence.mjs';
import { renderStateBlock } from './state-render.mjs';
import { readRoster } from './state-store.mjs';
import { validateStateBlock } from './state-schema.mjs';
import { filterVisibleStoryMessages } from './visibility.mjs';

function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * @param {{metadata: object|null, chat: Array}} input
 * @returns {{ok: true, blocks: Object<string,string>, targets: string[], present: string[]}
 *          | {ok: false, reason: string}}
 */
export function buildStateBlocks(input) {
    if (!isPlainObject(input)) return { ok: false, reason: 'input_invalid' };
    if (!Array.isArray(input.chat)) return { ok: false, reason: 'chat_invalid' };
    const roster = readRoster(input.metadata);
    if (!roster.ok) return { ok: false, reason: roster.reason };
    if (roster.characters.length === 0) return { ok: true, blocks: {}, targets: [], present: [] };

    const state = isPlainObject(input.metadata) && isPlainObject(input.metadata.apercus_state)
        ? input.metadata.apercus_state
        : null;
    const storedBlocks = state && isPlainObject(state.blocks) ? state.blocks : {};

    const filtered = filterVisibleStoryMessages(input.chat);
    if (!filtered.ok) return filtered;
    const messages = filtered.messages.map((message) => ({
        name: typeof message.name === 'string' ? message.name : '',
        text: typeof message.mes === 'string' ? message.mes : '',
    }));
    const targets = selectStateTargets({ messages, characters: roster.characters });
    if (!targets.ok) return { ok: false, reason: targets.reason };

    const blocks = {};
    for (const character of roster.characters) {
        if (!targets.targets.includes(character.id)) continue;
        const block = storedBlocks[character.id];
        if (!validateStateBlock(block).ok) continue;
        const rendered = renderStateBlock(character.name, block);
        if (rendered !== null) blocks[character.id] = rendered;
    }
    return { ok: true, blocks, targets: targets.targets, present: targets.present };
}
