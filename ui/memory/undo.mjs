/**
 * In-memory undo stack for assistant writes.
 *
 * Stores cloned before/after snapshots only for the current page session.
 * Nothing is persisted; reload clears the stack. Persistence of the actual
 * objects remains the caller's responsibility.
 */

function cloneJsonLike(value) {
    try {
        return { ok: true, value: structuredClone(value) };
    } catch {
        return { ok: false, reason: 'snapshot_not_cloneable' };
    }
}

function validRecord(record) {
    if (!record || typeof record !== 'object' || Array.isArray(record)) return false;
    const keys = Object.keys(record);
    if (keys.length !== 4) return false;
    if (!keys.includes('tool') || !keys.includes('objectId')
        || !keys.includes('before') || !keys.includes('after')) return false;
    return typeof record.tool === 'string' && record.tool.length > 0
        && typeof record.objectId === 'string' && record.objectId.length > 0;
}

export function createUndoStore() {
    const stack = [];
    return {
        push(record) {
            if (!validRecord(record)) return { ok: false, reason: 'record_invalid' };
            const before = cloneJsonLike(record.before);
            if (!before.ok) return before;
            const after = cloneJsonLike(record.after);
            if (!after.ok) return after;
            stack.push({
                tool: record.tool,
                objectId: record.objectId,
                before: before.value,
                after: after.value,
            });
            return { ok: true, depth: stack.length };
        },
        peek() {
            if (stack.length === 0) return null;
            const record = stack[stack.length - 1];
            return {
                tool: record.tool,
                objectId: record.objectId,
                before: structuredClone(record.before),
                after: structuredClone(record.after),
            };
        },
        pop() {
            if (stack.length === 0) return null;
            const record = stack.pop();
            return {
                tool: record.tool,
                objectId: record.objectId,
                before: structuredClone(record.before),
                after: structuredClone(record.after),
            };
        },
        clear() {
            stack.length = 0;
        },
        get size() {
            return stack.length;
        },
    };
}
