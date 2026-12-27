/**
 * Render one long-term state block for prompt injection.
 *
 * `long-term-state.md` §3.2 fixes the order: why, relationship, commitments,
 * arc moments, then `ext`. The block is already validated by the state
 * schema; this module only formats it and never drops a field.
 */

function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function renderStateBlock(characterName, block) {
    if (!isPlainObject(block) || typeof block.why !== 'string') return null;
    const name = typeof characterName === 'string' ? characterName.trim() : '';
    const lines = [];
    if (name) lines.push(`角色：${name}`);
    lines.push(`变化原因：${block.why}`);

    const rel = isPlainObject(block.rel) ? block.rel : null;
    if (rel && typeof rel.kind === 'string' && typeof rel.facts === 'string') {
        lines.push(`关系：${rel.kind}（${rel.facts}）`);
    }

    const commit = Array.isArray(block.commit) ? block.commit : [];
    lines.push('长期约定：');
    if (commit.length === 0) {
        lines.push('- （无）');
    } else {
        for (const entry of commit) {
            if (!isPlainObject(entry) || typeof entry.text !== 'string') continue;
            const status = typeof entry.status === 'string' && entry.status.length > 0 ? `（${entry.status}）` : '';
            lines.push(`- ${entry.text}${status}`);
        }
    }

    const moments = Array.isArray(block.arc?.moments) ? block.arc.moments : [];
    lines.push('人物弧光：');
    if (moments.length === 0) {
        lines.push('- （无）');
    } else {
        for (const moment of moments) {
            if (typeof moment === 'string' && moment.length > 0) lines.push(`- ${moment}`);
        }
    }

    if (isPlainObject(block.ext) && Object.keys(block.ext).length > 0) {
        lines.push('ext：');
        for (const [key, value] of Object.entries(block.ext)) {
            if (typeof value === 'string') lines.push(`- ${key}：${value}`);
        }
    }
    return lines.join('\n');
}
