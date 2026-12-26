/**
 * Read/write helpers for the memory container
 * (`chat_metadata.apercus_memory`, `memory-retrieval.md` §2.2).
 *
 * Pure functions over the metadata object the caller hands in. Nothing here
 * saves the chat, imports SillyTavern or calls a model; the caller saves after
 * a write returned ok. Invalid stored data is reported, never repaired, except
 * that missing container fields are created lazily on the first write.
 */

import { validateEntry, validateRecall } from './entry-schema.mjs';
import { MEMORY_KEY } from './state-store.mjs';

export const MEMORY_FAILURES_MAX = 10;

function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonNegativeInteger(value) {
    return Number.isInteger(value) && value >= 0;
}

function isPositiveInteger(value) {
    return Number.isInteger(value) && value >= 1;
}

function fail(reason) {
    return { ok: false, reason };
}

function memoryObject(metadata, create = false) {
    if (!isPlainObject(metadata)) return null;
    if (isPlainObject(metadata[MEMORY_KEY])) return metadata[MEMORY_KEY];
    if (metadata[MEMORY_KEY] === undefined && create) {
        metadata[MEMORY_KEY] = { schema: 1, epoch: 0, nextBatchId: 1 };
        return metadata[MEMORY_KEY];
    }
    return null;
}

/**
 * The stored memory container, or null when the chat has none. Invalid stored
 * shapes are reported.
 */
export function readMemoryContainer(metadata) {
    if (!isPlainObject(metadata) || metadata[MEMORY_KEY] === undefined) {
        return { ok: true, memory: null };
    }
    const memory = metadata[MEMORY_KEY];
    if (!isPlainObject(memory)) return fail('memory_invalid');
    return { ok: true, memory };
}

/** Epoch used to discard results built for a previous chat state. */
export function readMemoryEpoch(metadata) {
    const read = readMemoryContainer(metadata);
    if (!read.ok || read.memory === null) return 0;
    const epoch = read.memory.epoch;
    return isNonNegativeInteger(epoch) ? epoch : 0;
}

export function writeMemoryEpoch(metadata, epoch) {
    if (!isPlainObject(metadata)) return fail('metadata_invalid');
    if (!isNonNegativeInteger(epoch)) return fail('epoch_invalid');
    const memory = memoryObject(metadata, true);
    memory.epoch = epoch;
    return { ok: true, epoch };
}

/** Move the epoch on by one (chat switch/load, source-loss rollback). */
export function bumpMemoryEpoch(metadata) {
    if (!isPlainObject(metadata)) return fail('metadata_invalid');
    const memory = memoryObject(metadata, true);
    const current = isNonNegativeInteger(memory.epoch) ? memory.epoch : 0;
    memory.epoch = current + 1;
    return { ok: true, epoch: memory.epoch };
}

/** The validated recall record, or null when absent/invalid. */
export function readRecall(metadata) {
    const read = readMemoryContainer(metadata);
    if (!read.ok || read.memory === null) return null;
    const recall = read.memory.recall ?? null;
    return validateRecall(recall).ok ? recall : null;
}

export function writeRecall(metadata, recall) {
    if (!isPlainObject(metadata)) return fail('metadata_invalid');
    const checked = validateRecall(recall);
    if (!checked.ok) return fail(checked.reason);
    const memory = memoryObject(metadata, true);
    memory.recall = recall === null ? null : structuredClone(recall);
    return { ok: true, recall: memory.recall };
}

/** Stored entries as found (callers filter with validateEntry if needed). */
export function readEntries(metadata) {
    const read = readMemoryContainer(metadata);
    if (!read.ok) return fail(read.reason);
    if (read.memory === null) return { ok: true, entries: [] };
    if (read.memory.entries === undefined) return { ok: true, entries: [] };
    if (!Array.isArray(read.memory.entries)) return fail('entries_invalid');
    return { ok: true, entries: read.memory.entries };
}

/** Stored entries that pass `validateEntry`, in stored order. */
export function readValidEntries(metadata) {
    const read = readEntries(metadata);
    if (!read.ok) return read;
    return { ok: true, entries: read.entries.filter((entry) => validateEntry(entry).ok) };
}

export function writeEntries(metadata, entries) {
    if (!isPlainObject(metadata) || !Array.isArray(entries)) return fail('entries_invalid');
    const memory = memoryObject(metadata, true);
    memory.entries = entries;
    return { ok: true, entries: memory.entries };
}

/**
 * Next batch id: `nextBatchId` when present, otherwise derived once from all
 * allocated ids (entries, excluded tombstones, lastCompression) and stored.
 */
export function allocateBatchId(metadata) {
    if (!isPlainObject(metadata)) return fail('metadata_invalid');
    const memory = memoryObject(metadata, true);
    let max = isPositiveInteger(memory.nextBatchId) ? memory.nextBatchId - 1 : 0;
    if (Array.isArray(memory.entries)) {
        for (const entry of memory.entries) {
            if (isPlainObject(entry) && isPositiveInteger(entry.batchId)) max = Math.max(max, entry.batchId);
        }
    }
    if (Array.isArray(memory.excluded)) {
        for (const item of memory.excluded) {
            if (isPlainObject(item) && isPositiveInteger(item.batchId)) max = Math.max(max, item.batchId);
        }
    }
    if (isPlainObject(memory.lastCompression) && isPositiveInteger(memory.lastCompression.batchId)) {
        max = Math.max(max, memory.lastCompression.batchId);
    }
    const id = max + 1;
    memory.nextBatchId = id + 1;
    return { ok: true, batchId: id };
}

export function writeNextBatchId(metadata, nextBatchId) {
    if (!isPlainObject(metadata)) return fail('metadata_invalid');
    if (!isPositiveInteger(nextBatchId)) return fail('next_batch_id_invalid');
    const memory = memoryObject(metadata, true);
    memory.nextBatchId = nextBatchId;
    return { ok: true, nextBatchId };
}

export function readExcluded(metadata) {
    const read = readMemoryContainer(metadata);
    if (!read.ok) return fail(read.reason);
    if (read.memory === null) return { ok: true, excluded: [] };
    const excluded = read.memory.excluded;
    if (excluded === undefined) return { ok: true, excluded: [] };
    return Array.isArray(excluded) ? { ok: true, excluded } : fail('excluded_invalid');
}

export function writeExcluded(metadata, excluded) {
    if (!isPlainObject(metadata) || !Array.isArray(excluded)) return fail('excluded_invalid');
    const memory = memoryObject(metadata, true);
    memory.excluded = excluded;
    return { ok: true, excluded: memory.excluded };
}

export function readFailures(metadata) {
    const read = readMemoryContainer(metadata);
    if (!read.ok) return fail(read.reason);
    if (read.memory === null) return { ok: true, failures: [] };
    const failures = read.memory.failures;
    if (failures === undefined) return { ok: true, failures: [] };
    return Array.isArray(failures) ? { ok: true, failures } : fail('failures_invalid');
}

export function writeFailures(metadata, failures) {
    if (!isPlainObject(metadata) || !Array.isArray(failures)) return fail('failures_invalid');
    const memory = memoryObject(metadata, true);
    memory.failures = failures.slice(-MEMORY_FAILURES_MAX);
    return { ok: true, failures: memory.failures };
}

/**
 * Append one failure record, keeping only the newest ten. The caller creates
 * the id/at/kind/messageids/hashes shape; upstream error text is never stored.
 */
export function recordFailure(metadata, failure) {
    if (!isPlainObject(failure)) return fail('failure_invalid');
    if (typeof failure.id !== 'string' || failure.id.length === 0) return fail('failure_id_invalid');
    if (typeof failure.kind !== 'string' || failure.kind.length === 0) return fail('failure_kind_invalid');
    if (!Array.isArray(failure.messageids) || !Array.isArray(failure.hashes)
        || failure.messageids.length !== failure.hashes.length) {
        return fail('failure_sources_invalid');
    }
    const read = readFailures(metadata);
    if (!read.ok) return read;
    const next = [...read.failures.filter((item) => isPlainObject(item) && item.id !== failure.id), failure]
        .slice(-MEMORY_FAILURES_MAX);
    const written = writeFailures(metadata, next);
    if (!written.ok) return written;
    return { ok: true, failures: written.failures };
}

export function removeFailure(metadata, id) {
    const read = readFailures(metadata);
    if (!read.ok) return read;
    const next = read.failures.filter((item) => !(isPlainObject(item) && item.id === id));
    const written = writeFailures(metadata, next);
    if (!written.ok) return written;
    return { ok: true, failures: written.failures };
}

export function readLastCompression(metadata) {
    const read = readMemoryContainer(metadata);
    if (!read.ok) return fail(read.reason);
    if (read.memory === null) return { ok: true, lastCompression: null };
    const last = read.memory.lastCompression;
    if (last === undefined || last === null) return { ok: true, lastCompression: null };
    if (!isPlainObject(last) || !isPositiveInteger(last.batchId)
        || !isNonNegativeInteger(last.fromMessageid) || !isNonNegativeInteger(last.toMessageid)
        || typeof last.endBoundaryHash !== 'string') {
        return fail('last_compression_invalid');
    }
    return { ok: true, lastCompression: last };
}

export function writeLastCompression(metadata, lastCompression) {
    if (!isPlainObject(metadata)) return fail('metadata_invalid');
    if (lastCompression !== null && !isPlainObject(lastCompression)) return fail('last_compression_invalid');
    const memory = memoryObject(metadata, true);
    memory.lastCompression = lastCompression === null ? null : structuredClone(lastCompression);
    return { ok: true, lastCompression: memory.lastCompression };
}
