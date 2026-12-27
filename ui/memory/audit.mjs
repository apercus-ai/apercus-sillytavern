/**
 * Assistant operation audit ledger.
 *
 * Metadata only: tool name, object id, revision change, time and result.
 * Never store raw text, prompts, headers, request bodies or credentials.
 * Persistence is handled elsewhere through ST user file APIs.
 */

export const AUDIT_SCHEMA_VERSION = 1;
export const AUDIT_MAX_ENTRIES = 50;
export const AUDIT_MAX_BYTES = 16 * 1024;
export const AUDIT_FILE_PREFIX = 'apercus-audit-';
export const AUDIT_RESULTS = Object.freeze(['ok', 'failed', 'rejected']);

const ENTRY_KEYS = new Set([
    'tool',
    'objectId',
    'revBefore',
    'revAfter',
    'at',
    'result',
]);

function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isRevision(value) {
    return value === null || (Number.isInteger(value) && value >= 0);
}

function isBoundedString(value, maxLength) {
    return typeof value === 'string' && value.trim().length > 0 && value.length <= maxLength;
}

function isValidTimestamp(value) {
    return typeof value === 'string' && value.length > 0 && value.length <= 64
        && Number.isFinite(Date.parse(value));
}

/**
 * Validate an audit entry. Unknown fields are rejected so content cannot be
 * smuggled into the ledger.
 */
export function isValidAuditEntry(entry) {
    if (!isPlainObject(entry)) return false;
    const keys = Object.keys(entry);
    if (keys.length !== ENTRY_KEYS.size) return false;
    if (!keys.every((key) => ENTRY_KEYS.has(key))) return false;
    return isBoundedString(entry.tool, 128)
        && isBoundedString(entry.objectId, 256)
        && isRevision(entry.revBefore)
        && isRevision(entry.revAfter)
        && isValidTimestamp(entry.at)
        && AUDIT_RESULTS.includes(entry.result);
}

/**
 * Build a clean metadata-only audit entry, ignoring nothing: extra input
 * fields cause rejection so callers cannot accidentally pass content.
 */
export function createAuditEntry(input) {
    if (!isPlainObject(input)) return { ok: false, reason: 'input_invalid' };
    if (!Object.keys(input).every((key) => ENTRY_KEYS.has(key))) {
        return { ok: false, reason: 'unexpected_fields' };
    }

    const revBefore = input.revBefore === undefined ? null : input.revBefore;
    const revAfter = input.revAfter === undefined ? null : input.revAfter;
    const entry = {
        tool: input.tool,
        objectId: input.objectId,
        revBefore,
        revAfter,
        at: input.at,
        result: input.result,
    };
    if (!isValidAuditEntry(entry)) return { ok: false, reason: 'entry_invalid' };
    return { ok: true, entry };
}

export function createAuditLedger() {
    return { schema: AUDIT_SCHEMA_VERSION, entries: [] };
}

function isValidLedger(ledger) {
    if (!isPlainObject(ledger)) return false;
    const keys = Object.keys(ledger);
    if (keys.length !== 2 || !keys.includes('schema') || !keys.includes('entries')) return false;
    if (ledger.schema !== AUDIT_SCHEMA_VERSION) return false;
    if (!Array.isArray(ledger.entries)) return false;
    if (ledger.entries.length > AUDIT_MAX_ENTRIES) return false;
    return ledger.entries.every((entry) => isValidAuditEntry(entry));
}

function byteLength(text) {
    return new TextEncoder().encode(text).length;
}

/**
 * Append an entry and evict oldest entries until both caps hold. The input
 * ledger is never mutated; on failure nothing is returned as changed.
 */
export function appendAuditEntry(ledger, entry) {
    if (!isValidLedger(ledger)) return { ok: false, reason: 'ledger_invalid' };
    if (!isValidAuditEntry(entry)) return { ok: false, reason: 'entry_invalid' };

    // Copy every entry so later mutation of the caller's objects cannot
    // rewrite the returned ledger.
    const entries = [...ledger.entries.map((item) => ({ ...item })), { ...entry }];
    let evicted = 0;
    while (entries.length > AUDIT_MAX_ENTRIES) {
        entries.shift();
        evicted += 1;
    }

    let candidate = { schema: AUDIT_SCHEMA_VERSION, entries };
    while (entries.length > 1 && byteLength(JSON.stringify(candidate)) > AUDIT_MAX_BYTES) {
        entries.shift();
        evicted += 1;
        candidate = { schema: AUDIT_SCHEMA_VERSION, entries };
    }

    if (byteLength(JSON.stringify(candidate)) > AUDIT_MAX_BYTES) {
        return { ok: false, reason: 'entry_too_large' };
    }
    return { ok: true, ledger: candidate, evicted };
}

/**
 * Validate a parsed ledger object, e.g. after reading the chat's audit file.
 */
export function validateAuditLedger(ledger) {
    if (!isValidLedger(ledger)) return { ok: false, reason: 'ledger_invalid' };
    if (byteLength(JSON.stringify(ledger)) > AUDIT_MAX_BYTES) {
        return { ok: false, reason: 'ledger_too_large' };
    }
    return { ok: true };
}

/**
 * Deterministic ST user-file name for a chat's audit file. The chat id is
 * hashed, so caller-controlled separators or path segments never reach a path.
 * Returns null when Web Crypto is unavailable or the chat id is invalid.
 */
export async function auditFileName(chatId) {
    if (typeof chatId !== 'string' || chatId.length === 0) return null;
    const subtle = globalThis.crypto?.subtle;
    if (!subtle) return null;

    const digest = await subtle.digest('SHA-256', new TextEncoder().encode(chatId));
    let hex = '';
    for (const byte of new Uint8Array(digest)) {
        hex += byte.toString(16).padStart(2, '0');
    }
    return `${AUDIT_FILE_PREFIX}${hex}.json`;
}

export function isAuditFileName(name) {
    if (typeof name !== 'string') return false;
    return new RegExp(`^${AUDIT_FILE_PREFIX}[0-9a-f]{64}\\.json$`).test(name);
}

/**
 * Validate an ST user-files path returned by upload/read against the exact
 * audit filename. ST 1.17.0 uploads under `<user root>/user/files/` and
 * returns that path relative to the user root, so only `user/files/<name>`
 * (with or without a leading slash) is accepted; any extra segment,
 * traversal marker or other file is rejected.
 */
export function isAuditUserFilePath(path, fileName) {
    if (!isAuditFileName(fileName) || typeof path !== 'string') return false;
    return path === `user/files/${fileName}` || path === `/user/files/${fileName}`;
}
