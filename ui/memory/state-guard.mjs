/**
 * Long-term state analysis writeback guard.
 *
 * The request snapshot lives only in memory. Before writing back, the current
 * rev/epoch and every source floor at its original coordinate must still match.
 */

import { hashText } from './tag-codec.mjs';

function isNonNegativeInteger(value) {
    return Number.isInteger(value) && value >= 0;
}

function isSnapshotEntry(entry) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
    if (!isNonNegativeInteger(entry.messageid)) return false;
    if (typeof entry.hash !== 'string' || !/^[0-9a-f]{16}$/.test(entry.hash)) return false;
    if (typeof entry.role !== 'string' || entry.role.length === 0) return false;
    if (entry.npc !== null && typeof entry.npc !== 'string') return false;
    return true;
}

function isSnapshot(snapshot) {
    return Array.isArray(snapshot) && snapshot.every((entry) => isSnapshotEntry(entry));
}

/**
 * Build in-memory source snapshots for a list of visible message views.
 * Input messages must already be the visible floors in chat order and expose
 * canonical text via `text`, plus `messageid`, `role` and optional `npc`.
 */
export async function buildAnalysisSnapshot(messages) {
    if (!Array.isArray(messages)) return { ok: false, reason: 'messages_invalid' };

    const snapshot = [];
    for (let index = 0; index < messages.length; index += 1) {
        const message = messages[index];
        if (!message || typeof message !== 'object'
            || !isNonNegativeInteger(message.messageid)
            || typeof message.text !== 'string'
            || typeof message.role !== 'string' || message.role.length === 0
            || (message.npc !== undefined && message.npc !== null && typeof message.npc !== 'string')) {
            return { ok: false, reason: `message_${index}_invalid` };
        }
        const hash = hashText(message.text);
        snapshot.push({
            messageid: message.messageid,
            hash,
            role: message.role,
            npc: message.npc === undefined ? null : message.npc,
        });
    }
    return { ok: true, snapshot };
}

function sameSnapshotEntry(expected, actual) {
    return expected.messageid === actual.messageid
        && expected.hash === actual.hash
        && expected.role === actual.role
        && expected.npc === actual.npc;
}

function sameSnapshot(expected, actual) {
    if (!isSnapshot(actual) || expected.length !== actual.length) return false;
    for (let index = 0; index < expected.length; index += 1) {
        if (!sameSnapshotEntry(expected[index], actual[index])) return false;
    }
    return true;
}

/**
 * Decide whether an analysis result may be written back.
 *
 * @param {{
 *   request: { epoch: number, baseRev: number, snapshot: Array },
 *   current: { epoch: number, rev: number, snapshot: Array, editing?: boolean }
 * }} input
 */
export function guardAnalysisWriteback(input) {
    if (!input || typeof input !== 'object'
        || !input.request || typeof input.request !== 'object'
        || !input.current || typeof input.current !== 'object') {
        return { ok: false, reason: 'input_invalid' };
    }
    const { request, current } = input;
    if (!isNonNegativeInteger(request.epoch) || !isNonNegativeInteger(request.baseRev)
        || !isSnapshot(request.snapshot)) {
        return { ok: false, reason: 'request_invalid' };
    }
    if (!isNonNegativeInteger(current.epoch) || !isNonNegativeInteger(current.rev)
        || (current.editing !== undefined && typeof current.editing !== 'boolean')) {
        return { ok: false, reason: 'current_invalid' };
    }
    if (current.editing === true) return { ok: false, reason: 'user_editing' };
    if (!isSnapshot(current.snapshot)) return { ok: false, reason: 'current_invalid' };
    if (request.epoch !== current.epoch) return { ok: false, reason: 'epoch_changed' };
    if (request.baseRev !== current.rev) return { ok: false, reason: 'rev_changed' };
    if (!sameSnapshot(request.snapshot, current.snapshot)) {
        return { ok: false, reason: 'source_changed' };
    }
    return { ok: true };
}
