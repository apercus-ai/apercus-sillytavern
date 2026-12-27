/**
 * Floor views for state analysis, built from SillyTavern's chat array and the
 * memory entries of the same chat. A floor is one chat entry at its own index
 * (`memory-retrieval.md` §2.1): every entry keeps its number, but an entry the
 * analysis must not read carries no text. Entries hidden by memory compression
 * are still read; entries hidden by the user, system and tool entries are not.
 * No model calls or persistence belong here.
 */

import { hashText, stripRecallTags } from './tag-codec.mjs';
import { classifyEntrySources, isVisibleStoryMessage } from './visibility.mjs';

// Positions hidden by memory compression, as the healthy entries record them.
// A source counts only where its recorded identity still matches, so a shifted
// entry never marks a different floor.
function memoryHiddenIds(entries, views) {
    const hidden = new Set();
    for (const entry of Array.isArray(entries) ? entries : []) {
        if (!entry || typeof entry !== 'object' || entry.status !== 'ok') continue;
        const classified = classifyEntrySources(entry, views);
        if (!classified.ok || !classified.mapping) continue;
        entry.sources.forEach((source, index) => {
            if (source.hiddenByMemory === true && classified.mapping[index] !== null) {
                hidden.add(classified.mapping[index]);
            }
        });
    }
    return hidden;
}

/**
 * @param {{chat: Array, entries?: Array}} input the live chat and the stored
 *   summary entries of the same chat
 * @returns {{ok: true, floors: Array<{messageid:number, text:string, role:string, readable:boolean, name?:string}>}
 *           | {ok: false, reason: string}}
 */
export function buildStateFloors(input) {
    const chat = input && input.chat;
    if (!Array.isArray(chat)) return { ok: false, reason: 'chat_invalid' };
    const floors = [];
    const texts = [];
    const views = [];
    for (let index = 0; index < chat.length; index += 1) {
        const message = chat[index];
        if (!message || typeof message !== 'object') return { ok: false, reason: `message_${index}_invalid` };
        const visible = isVisibleStoryMessage(message);
        // Recall blocks are the plugin's own injection, not story text.
        const text = stripRecallTags(typeof message.mes === 'string' ? message.mes : '');
        const role = message.is_user ? 'user' : 'assistant';
        floors.push({
            messageid: index,
            text: '',
            role,
            readable: visible,
            ...(typeof message.name === 'string' && message.name ? { name: message.name } : {}),
        });
        texts.push(text);
        views.push({ messageid: index, hash: hashText(text), role, is_system: !visible });
    }

    const hidden = memoryHiddenIds(input.entries, views);
    for (const floor of floors) {
        if (floor.readable || hidden.has(floor.messageid)) {
            floor.readable = true;
            floor.text = texts[floor.messageid];
        }
    }
    return { ok: true, floors };
}
