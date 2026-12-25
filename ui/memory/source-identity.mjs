/**
 * Build one memory source identity from a visible story message view.
 * Hash uses the recall-tag-stripped message text (sha-256 first 16 hex).
 */

import { hashText } from './tag-codec.mjs';

export async function buildSourceIdentity(input) {
    if (!input || typeof input !== 'object') return { ok: false, reason: 'input_invalid' };
    const { messageid, text, isUser } = input;
    if (!Number.isInteger(messageid) || messageid < 0
        || typeof text !== 'string' || typeof isUser !== 'boolean') {
        return { ok: false, reason: 'input_invalid' };
    }

    const hash = hashText(text);

    return {
        ok: true,
        source: {
            messageid,
            hash,
            role: isUser ? 'user' : 'assistant',
        },
    };
}
