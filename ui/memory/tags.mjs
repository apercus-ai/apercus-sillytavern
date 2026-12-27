/**
 * Message-level recall-tag stripping.
 *
 * Tag detection, stripping and source hashing live in tag-codec.mjs (the
 * shared contract). This helper only applies stripping to the visible fields
 * of a SillyTavern message and its swipe copies.
 */

import { stripRecallTags } from './tag-codec.mjs';

/**
 * Strip recall tags from the visible message text and every swipe copy so
 * syncSwipeToMes cannot restore a tagged branch.
 *
 * @param {object} message shallow message view with optional mes/extra/swipes/swipe_info
 */
export function stripRecallTagsFromMessage(message) {
    if (!message || typeof message !== 'object') return { ok: false, reason: 'message_invalid' };
    const next = { ...message };

    if (typeof message.mes === 'string') {
        next.mes = stripRecallTags(message.mes);
    }
    if (message.extra && typeof message.extra === 'object'
        && typeof message.extra.display_text === 'string') {
        next.extra = {
            ...message.extra,
            display_text: stripRecallTags(message.extra.display_text),
        };
    }
    if (Array.isArray(message.swipes)) {
        next.swipes = message.swipes.map((swipe) => (
            typeof swipe === 'string' ? stripRecallTags(swipe) : swipe
        ));
    }
    if (Array.isArray(message.swipe_info)) {
        next.swipe_info = message.swipe_info.map((info) => {
            if (!info || typeof info !== 'object' || !info.extra
                || typeof info.extra.display_text !== 'string') return info;
            return {
                ...info,
                extra: {
                    ...info.extra,
                    display_text: stripRecallTags(info.extra.display_text),
                },
            };
        });
    }
    return { ok: true, message: next };
}
