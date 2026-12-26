/**
 * Audit ledger persistence through an injected SillyTavern user-files adapter.
 *
 * The adapter is responsible for the ST transport details (base64 upload body,
 * /user/files/ read, /api/files/delete) and exposes text-oriented methods:
 *   upload({ fileName, text }) -> { ok, path } | { ok:false, reason }
 *   read({ fileName }) -> { ok, text } | { ok:false, reason }
 *   remove({ fileName }) -> { ok } | { ok:false, reason }
 *
 * Filenames are deterministic hashes of chatId; returned upload paths are
 * verified to stay inside the user's files area.
 */

import {
    auditFileName,
    createAuditLedger,
    appendAuditEntry,
    validateAuditLedger,
    isAuditUserFilePath,
} from './audit.mjs';

function validFileApi(fileApi) {
    return fileApi !== null && typeof fileApi === 'object'
        && typeof fileApi.upload === 'function'
        && typeof fileApi.read === 'function'
        && typeof fileApi.remove === 'function';
}

// Append is a read-modify-write cycle: two overlapping appends for the same
// chat would each load the old ledger and the second save would silently
// drop the first entry. Serialize appends (and deletes) per fileApi+chatId.
const appendQueues = new WeakMap();

export function enqueueForChat(fileApi, chatId, task) {
    let byChat = appendQueues.get(fileApi);
    if (!byChat) {
        byChat = new Map();
        appendQueues.set(fileApi, byChat);
    }
    const key = typeof chatId === 'string' ? chatId : '';
    const previous = byChat.get(key) ?? Promise.resolve();
    const current = previous.catch(() => {}).then(task);
    byChat.set(key, current);
    const cleanup = () => {
        if (byChat.get(key) === current) byChat.delete(key);
    };
    current.then(cleanup, cleanup);
    return current;
}

async function resolveFileName(chatId) {
    const fileName = await auditFileName(chatId);
    return typeof fileName === 'string' ? fileName : null;
}

export async function loadAuditLedger(input) {
    if (!input || typeof input !== 'object' || !validFileApi(input.fileApi)) {
        return { ok: false, reason: 'fileApi_invalid' };
    }
    const fileName = await resolveFileName(input.chatId);
    if (!fileName) return { ok: false, reason: 'chat_invalid_or_crypto_unavailable' };

    let response;
    try {
        response = await input.fileApi.read({ fileName });
    } catch {
        return { ok: false, reason: 'read_failed' };
    }
    if (!response || response.ok !== true) {
        if (response && response.reason === 'not_found') {
            return { ok: true, fileName, ledger: createAuditLedger() };
        }
        return { ok: false, reason: response?.reason ?? 'read_failed' };
    }
    if (typeof response.text !== 'string') return { ok: false, reason: 'read_invalid' };

    let parsed;
    try {
        parsed = JSON.parse(response.text);
    } catch {
        return { ok: false, reason: 'ledger_invalid' };
    }
    const validated = validateAuditLedger(parsed);
    if (!validated.ok) return validated;
    return { ok: true, fileName, ledger: parsed };
}

export async function saveAuditLedger(input) {
    if (!input || typeof input !== 'object' || !validFileApi(input.fileApi)) {
        return { ok: false, reason: 'fileApi_invalid' };
    }
    const fileName = await resolveFileName(input.chatId);
    if (!fileName) return { ok: false, reason: 'chat_invalid_or_crypto_unavailable' };
    const validated = validateAuditLedger(input.ledger);
    if (!validated.ok) return validated;

    let response;
    try {
        response = await input.fileApi.upload({
            fileName,
            text: JSON.stringify(input.ledger),
        });
    } catch {
        return { ok: false, reason: 'upload_failed' };
    }
    if (!response || response.ok !== true) {
        return { ok: false, reason: response?.reason ?? 'upload_failed' };
    }
    if (!isAuditUserFilePath(response.path, fileName)) {
        return { ok: false, reason: 'path_invalid' };
    }
    return { ok: true, fileName, path: response.path };
}

export async function appendAndSaveAuditEntry(input) {
    if (!input || typeof input !== 'object' || !validFileApi(input.fileApi)) {
        return { ok: false, reason: 'fileApi_invalid' };
    }
    return enqueueForChat(input.fileApi, input.chatId, () => appendAndSaveNow(input));
}

async function appendAndSaveNow(input) {
    const loaded = await loadAuditLedger({
        fileApi: input.fileApi,
        chatId: input.chatId,
    });
    if (!loaded.ok) return loaded;
    const appended = appendAuditEntry(loaded.ledger, input.entry);
    if (!appended.ok) return appended;
    const saved = await saveAuditLedger({
        fileApi: input.fileApi,
        chatId: input.chatId,
        ledger: appended.ledger,
    });
    if (!saved.ok) return saved;
    return {
        ok: true,
        ledger: appended.ledger,
        evicted: appended.evicted,
        fileName: saved.fileName,
        path: saved.path,
    };
}

export async function deleteAuditLedger(input) {
    if (!input || typeof input !== 'object' || !validFileApi(input.fileApi)) {
        return { ok: false, reason: 'fileApi_invalid' };
    }
    return enqueueForChat(input.fileApi, input.chatId, () => deleteNow(input));
}

async function deleteNow(input) {
    const fileName = await resolveFileName(input.chatId);
    if (!fileName) return { ok: false, reason: 'chat_invalid_or_crypto_unavailable' };

    let response;
    try {
        response = await input.fileApi.remove({ fileName });
    } catch {
        return { ok: false, reason: 'delete_failed' };
    }
    if (!response || response.ok !== true) {
        if (response && response.reason === 'not_found') {
            return { ok: true, fileName, removed: false };
        }
        return { ok: false, reason: response?.reason ?? 'delete_failed' };
    }
    return { ok: true, fileName, removed: true };
}
