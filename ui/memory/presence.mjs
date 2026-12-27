/**
 * Pure roster-name presence matching over the floors a request will see.
 *
 * A character is present when its formal name or one of its aliases appears in
 * the scanned messages (speaker line included). Avatars and ST display names
 * play no part. No model calls, no token window, no persistence.
 */

import { normalizeName, validateRoster } from './roster.mjs';

function isAsciiAlnum(char) {
    if (!char) return false;
    const code = char.charCodeAt(0);
    return (code >= 48 && code <= 57)
        || (code >= 65 && code <= 90)
        || (code >= 97 && code <= 122);
}

// Both arguments are already normalized.
function containsWithBoundary(haystack, needle) {
    if (!needle) return false;
    const startsAlnum = isAsciiAlnum(needle[0]);
    const endsAlnum = isAsciiAlnum(needle[needle.length - 1]);

    let from = 0;
    while (from <= haystack.length - needle.length) {
        const index = haystack.indexOf(needle, from);
        if (index < 0) return false;
        const beforeGood = !startsAlnum || index === 0 || !isAsciiAlnum(haystack[index - 1]);
        const after = index + needle.length;
        const afterGood = !endsAlnum || after === haystack.length || !isAsciiAlnum(haystack[after]);
        if (beforeGood && afterGood) return true;
        from = index + 1;
    }
    return false;
}

/**
 * Return the ids of the roster characters present in the given messages.
 *
 * Callers pass the floors the request will see, including the user message
 * that triggered this generation. Latin matches use ASCII alphanumeric word
 * boundaries; CJK uses substring matching. Message metadata is ignored.
 *
 * @param {{
 *   messages: Array<{text: string, name?: string}>,
 *   characters: Array<{id: string, name: string, aliases?: string[], alwaysInject?: boolean}>
 * }} input
 */
export function findPresentCharacters(input) {
    if (!input || typeof input !== 'object') return { ok: false, reason: 'input_invalid' };
    if (!Array.isArray(input.messages)) return { ok: false, reason: 'messages_invalid' };
    if (!Array.isArray(input.characters)) return { ok: false, reason: 'characters_invalid' };

    const texts = [];
    for (let index = 0; index < input.messages.length; index += 1) {
        const message = input.messages[index];
        if (!message || typeof message !== 'object' || typeof message.text !== 'string'
            || (message.name !== undefined && typeof message.name !== 'string')) {
            return { ok: false, reason: `message_${index}_invalid` };
        }
        texts.push(normalizeName(`${message.name ?? ''}\n${message.text}`));
    }
    const haystack = texts.join('\n');

    const rosterChecked = validateRoster(input.characters);
    if (!rosterChecked.ok) return { ok: false, reason: rosterChecked.reason };

    const present = [];
    for (const character of input.characters) {
        const terms = [character.name, ...(character.aliases ?? [])].map(normalizeName);
        if (terms.some((term) => containsWithBoundary(haystack, term))) present.push(character.id);
    }

    return { ok: true, present };
}

/**
 * Ids whose state blocks are mounted this turn: every present character plus
 * every character ticked "always inject".
 */
export function selectStateTargets(input) {
    const found = findPresentCharacters(input);
    if (!found.ok) return found;
    const present = new Set(found.present);
    const targets = input.characters
        .filter((character) => character.alwaysInject === true || present.has(character.id))
        .map((character) => character.id);
    return { ok: true, present: found.present, targets };
}
