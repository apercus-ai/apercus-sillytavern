/**
 * Long-term state analysis input views.
 *
 * Each visible message is capped at 800 characters (Unicode code points) and
 * keeps its messageid. The source snapshot hash is built from the original
 * message separately; truncation only affects what the model reads.
 */

export const STATE_ANALYSIS_MESSAGE_MAX_CHARS = 800;

export function truncateMessageText(text, maxChars = STATE_ANALYSIS_MESSAGE_MAX_CHARS) {
    if (typeof text !== 'string' || !Number.isInteger(maxChars) || maxChars < 1) {
        return { ok: false, reason: 'input_invalid' };
    }
    const chars = Array.from(text);
    if (chars.length <= maxChars) {
        return { ok: true, text, truncated: false };
    }
    return { ok: true, text: chars.slice(0, maxChars).join(''), truncated: true };
}

export function buildStateAnalysisMessages(messages) {
    if (!Array.isArray(messages)) return { ok: false, reason: 'messages_invalid' };
    const result = [];
    for (let index = 0; index < messages.length; index += 1) {
        const message = messages[index];
        if (!message || typeof message !== 'object'
            || !Number.isInteger(message.messageid) || message.messageid < 0
            || typeof message.text !== 'string') {
            return { ok: false, reason: `message_${index}_invalid` };
        }
        if (message.role !== undefined && typeof message.role !== 'string') {
            return { ok: false, reason: `message_${index}_invalid` };
        }
        if (message.npc !== undefined && message.npc !== null && typeof message.npc !== 'string') {
            return { ok: false, reason: `message_${index}_invalid` };
        }
        const truncated = truncateMessageText(message.text);
        if (!truncated.ok) return truncated;
        result.push({
            messageid: message.messageid,
            ...(message.role === undefined ? {} : { role: message.role }),
            ...(message.npc === undefined ? {} : { npc: message.npc }),
            text: truncated.text,
            truncated: truncated.truncated,
        });
    }
    return { ok: true, messages: result };
}
