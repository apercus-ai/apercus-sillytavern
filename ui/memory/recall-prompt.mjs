/**
 * Recall prompt text rendering.
 *
 * Blocks contain only selected story snippets (or summary fallback) and a
 * continuation reminder. No floor numbers, no instruction to repeat the hint.
 */

export const RECALL_SEARCHING_HINT =
    '（检索提示：更早的相关剧情正在检索中。请先根据当前已有信息合理继续剧情，不要等待、不要提及检索，也不要编造尚未提供的历史。）';

export const RECALL_CONTINUATION_HINT =
    '以下是更早剧情的参考内容，仅作接续参考；请自然衔接当前剧情，不要复述或提及这段提示。';

export function renderRecallSearchingBlock() {
    return RECALL_SEARCHING_HINT;
}

export function renderRecallBlock(parts) {
    if (!Array.isArray(parts) || parts.length === 0) {
        return { ok: false, reason: 'parts_invalid' };
    }
    for (let index = 0; index < parts.length; index += 1) {
        if (typeof parts[index] !== 'string' || parts[index].length === 0) {
            return { ok: false, reason: `part_${index}_invalid` };
        }
    }
    return {
        ok: true,
        block: `${RECALL_CONTINUATION_HINT}\n\n${parts.join('\n\n')}`,
    };
}
