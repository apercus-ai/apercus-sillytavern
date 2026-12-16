/**
 * Field-level JSON diff for assistant change previews, recentDiffs and undo
 * snapshots. Operates on in-memory JSON values; never persists content.
 */

import { canonicalJson } from './snapshot.mjs';

function isPlainObject(value) {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
}

function joinKey(base, key) {
    if (/^[A-Za-z0-9_$-]+$/.test(key)) {
        return base ? `${base}.${key}` : key;
    }
    return `${base}[${JSON.stringify(key)}]`;
}

function joinIndex(base, index) {
    return `${base}[${index}]`;
}

function walk(before, after, path, changes) {
    const beforeCanonical = canonicalJson(before);
    const afterCanonical = canonicalJson(after);
    if (beforeCanonical.ok && afterCanonical.ok && beforeCanonical.text === afterCanonical.text) {
        return;
    }

    if (Array.isArray(before) && Array.isArray(after)) {
        const max = Math.max(before.length, after.length);
        for (let index = 0; index < max; index += 1) {
            const nextPath = joinIndex(path, index);
            if (index >= before.length) {
                changes.push({ path: nextPath, kind: 'added', before: undefined, after: after[index] });
            } else if (index >= after.length) {
                changes.push({ path: nextPath, kind: 'removed', before: before[index], after: undefined });
            } else {
                walk(before[index], after[index], nextPath, changes);
            }
        }
        return;
    }

    if (isPlainObject(before) && isPlainObject(after)) {
        const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort();
        for (const key of keys) {
            const nextPath = joinKey(path, key);
            const inBefore = Object.prototype.hasOwnProperty.call(before, key);
            const inAfter = Object.prototype.hasOwnProperty.call(after, key);
            if (!inBefore) {
                changes.push({ path: nextPath, kind: 'added', before: undefined, after: after[key] });
            } else if (!inAfter) {
                changes.push({ path: nextPath, kind: 'removed', before: before[key], after: undefined });
            } else {
                walk(before[key], after[key], nextPath, changes);
            }
        }
        return;
    }

    changes.push({ path, kind: 'changed', before, after });
}

/**
 * @returns {{ok: true, changes: Array<{path: string, kind: string, before: any, after: any}>}
 *   | {ok: false, reason: string}}
 */
export function diffJson(before, after) {
    const beforeValid = canonicalJson(before);
    if (!beforeValid.ok) return beforeValid;
    const afterValid = canonicalJson(after);
    if (!afterValid.ok) return afterValid;
    if (beforeValid.text === afterValid.text) return { ok: true, changes: [] };

    const changes = [];
    walk(before, after, '', changes);
    return { ok: true, changes };
}
