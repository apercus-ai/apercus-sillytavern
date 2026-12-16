/**
 * Deterministic JSON canonicalization and snapshot tokens for confirmation
 * rechecks. Tokens are hashes only; the source value is never stored here.
 */

function normalizeJson(value, seen) {
    if (value === null) return { ok: true, value: null };
    if (typeof value === 'string' || typeof value === 'boolean') {
        return { ok: true, value };
    }
    if (typeof value === 'number') {
        if (!Number.isFinite(value)) return { ok: false, reason: 'non_finite_number' };
        return { ok: true, value };
    }
    if (typeof value !== 'object') return { ok: false, reason: 'not_json' };
    if (seen.has(value)) return { ok: false, reason: 'cycle' };
    seen.add(value);
    try {
        if (Array.isArray(value)) {
            const items = [];
            for (const item of value) {
                const normalized = normalizeJson(item, seen);
                if (!normalized.ok) return normalized;
                items.push(normalized.value);
            }
            return { ok: true, value: items };
        }
        const proto = Object.getPrototypeOf(value);
        if (proto !== Object.prototype && proto !== null) {
            return { ok: false, reason: 'not_plain_object' };
        }
        // Null prototype so a "__proto__" key stays an own data property and
        // distinct objects cannot canonicalise to the same text.
        const result = Object.create(null);
        for (const key of Object.keys(value).sort()) {
            const normalized = normalizeJson(value[key], seen);
            if (!normalized.ok) return normalized;
            result[key] = normalized.value;
        }
        return { ok: true, value: result };
    } finally {
        seen.delete(value);
    }
}

/**
 * Return canonical JSON text with object keys sorted recursively.
 */
export function canonicalJson(value) {
    const normalized = normalizeJson(value, new WeakSet());
    if (!normalized.ok) return normalized;
    return { ok: true, text: JSON.stringify(normalized.value) };
}

function bytesToHex(bytes) {
    let hex = '';
    for (const byte of bytes) hex += byte.toString(16).padStart(2, '0');
    return hex;
}

/**
 * Hash a JSON value into a 64-hex-character SHA-256 snapshot token.
 */
export async function createSnapshotToken(value) {
    const canonical = canonicalJson(value);
    if (!canonical.ok) return canonical;
    const subtle = globalThis.crypto?.subtle;
    if (!subtle) return { ok: false, reason: 'crypto_unavailable' };

    const digest = await subtle.digest('SHA-256', new TextEncoder().encode(canonical.text));
    return { ok: true, token: bytesToHex(new Uint8Array(digest)) };
}

export async function verifySnapshotToken(value, expectedToken) {
    if (typeof expectedToken !== 'string' || !/^[0-9a-f]{64}$/.test(expectedToken)) {
        return false;
    }
    const result = await createSnapshotToken(value);
    return result.ok && result.token === expectedToken;
}
