/**
 * Pure keyword/alias presence matching over currently visible messages.
 *
 * No model calls, no token window, no persistence. Callers pass visible message
 * views and character identity records from the state/profile schema.
 */

function isAsciiAlnum(char) {
    if (!char) return false;
    const code = char.charCodeAt(0);
    return (code >= 48 && code <= 57)
        || (code >= 65 && code <= 90)
        || (code >= 97 && code <= 122);
}

function containsWithBoundary(haystack, needle) {
    if (!needle) return false;
    const lowerHaystack = haystack.toLowerCase();
    const lowerNeedle = needle.toLowerCase();
    const startsAlnum = isAsciiAlnum(lowerNeedle[0]);
    const endsAlnum = isAsciiAlnum(lowerNeedle[lowerNeedle.length - 1]);

    let from = 0;
    while (from <= lowerHaystack.length - lowerNeedle.length) {
        const index = lowerHaystack.indexOf(lowerNeedle, from);
        if (index < 0) return false;
        const beforeGood = !startsAlnum || index === 0 || !isAsciiAlnum(lowerHaystack[index - 1]);
        const after = index + lowerNeedle.length;
        const afterGood = !endsAlnum || after === lowerHaystack.length || !isAsciiAlnum(lowerHaystack[after]);
        if (beforeGood && afterGood) return true;
        from = index + 1;
    }
    return false;
}

function normalizeTerms(character) {
    const terms = [];
    const add = (value) => {
        if (typeof value !== 'string') return;
        const trimmed = value.trim();
        if (trimmed && !terms.includes(trimmed)) terms.push(trimmed);
    };
    add(character.name);
    if (Array.isArray(character.aliases)) {
        for (const alias of character.aliases) add(alias);
    }
    return terms;
}

/**
 * Return character avatars present in the visible message set.
 *
 * A character is present when any visible message has its avatar in `npc`, or
 * when its name/alias appears in visible text. Latin matches use ASCII
 * alphanumeric word boundaries; CJK uses substring matching.
 *
 * @param {{
 *   messages: Array<{text: string, npc?: string}>,
 *   characters: Array<{avatar: string, name: string, aliases?: string[]}>
 * }} input
 */
export function findPresentCharacters(input) {
    if (!input || typeof input !== 'object') return { ok: false, reason: 'input_invalid' };
    if (!Array.isArray(input.messages)) return { ok: false, reason: 'messages_invalid' };
    if (!Array.isArray(input.characters)) return { ok: false, reason: 'characters_invalid' };

    const texts = [];
    const speakers = new Set();
    for (let index = 0; index < input.messages.length; index += 1) {
        const message = input.messages[index];
        if (!message || typeof message !== 'object' || typeof message.text !== 'string') {
            return { ok: false, reason: `message_${index}_invalid` };
        }
        if (message.npc !== undefined && message.npc !== null && typeof message.npc !== 'string') {
            return { ok: false, reason: `message_${index}_invalid` };
        }
        texts.push(message.text);
        if (typeof message.npc === 'string') speakers.add(message.npc);
    }
    const combinedText = texts.join('\n');

    const present = [];
    for (let index = 0; index < input.characters.length; index += 1) {
        const character = input.characters[index];
        if (!character || typeof character !== 'object'
            || typeof character.avatar !== 'string' || character.avatar.length === 0
            || typeof character.name !== 'string' || character.name.trim().length === 0) {
            return { ok: false, reason: `character_${index}_invalid` };
        }
        if (character.aliases !== undefined && !Array.isArray(character.aliases)) {
            return { ok: false, reason: `character_${index}_invalid` };
        }
        if (character.aliases && !character.aliases.every((alias) => typeof alias === 'string')) {
            return { ok: false, reason: `character_${index}_invalid` };
        }

        const terms = normalizeTerms(character);
        const matched = speakers.has(character.avatar)
            || terms.some((term) => containsWithBoundary(combinedText, term));
        if (matched && !present.includes(character.avatar)) {
            present.push(character.avatar);
        }
    }

    return { ok: true, present };
}
