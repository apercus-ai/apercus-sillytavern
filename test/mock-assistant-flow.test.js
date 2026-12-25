'use strict';

const { before, test } = require('node:test');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const path = require('node:path');
const { createStMock } = require('./helpers/st-mock.js');

let Snapshot;
let Diff;
let Confirmation;
let Undo;
let Audit;
let AuditStore;

before(async () => {
    Snapshot = await import(pathToFileURL(path.join(__dirname, '..', 'ui', 'memory', 'snapshot.mjs')).href);
    Diff = await import(pathToFileURL(path.join(__dirname, '..', 'ui', 'memory', 'diff.mjs')).href);
    Confirmation = await import(pathToFileURL(path.join(__dirname, '..', 'ui', 'memory', 'confirmation.mjs')).href);
    Undo = await import(pathToFileURL(path.join(__dirname, '..', 'ui', 'memory', 'undo.mjs')).href);
    Audit = await import(pathToFileURL(path.join(__dirname, '..', 'ui', 'memory', 'audit.mjs')).href);
    AuditStore = await import(pathToFileURL(path.join(__dirname, '..', 'ui', 'memory', 'audit-store.mjs')).href);
});

const at = '2026-12-16T00:00:00.000Z';

test('assistant preview diff, snapshot token, confirmation guard and undo stack work together', async () => {
    const beforeState = { rev: 2, s: '旧摘要', tags: ['a'], ext: { mood: 'calm' } };
    const afterState = { rev: 3, s: '新摘要', tags: ['a', 'b'], ext: { mood: 'calm' } };

    const diff = Diff.diffJson(beforeState, afterState);
    assert.equal(diff.ok, true);
    assert.deepEqual(diff.changes.map((change) => change.path), ['rev', 's', 'tags[1]']);
    assert.deepEqual(diff.changes[0], { path: 'rev', kind: 'changed', before: 2, after: 3 });

    const snapshot = await Snapshot.createSnapshotToken(beforeState);
    const sourcesToken = await Snapshot.createSnapshotToken({ e1: 'hash1', e2: 'hash2' });
    assert.equal(snapshot.ok, true);
    assert.equal(sourcesToken.ok, true);

    const expected = {
        rev: 2,
        updatedAt: 1000,
        snapshotToken: snapshot.token,
        sourcesToken: sourcesToken.token,
    };
    assert.deepEqual(Confirmation.guardConfirmation({
        expected,
        current: { ...expected },
    }), { ok: true });
    assert.equal(Confirmation.guardConfirmation({
        expected,
        current: { ...expected, rev: 3 },
    }).reason, 'rev_changed');
    assert.equal(Confirmation.guardConfirmation({
        expected,
        current: { ...expected, snapshotToken: sourcesToken.token },
    }).reason, 'snapshot_changed');

    const undo = Undo.createUndoStore();
    assert.equal(undo.push({
        tool: 'memory_patch',
        objectId: 'e1',
        before: beforeState,
        after: afterState,
    }).ok, true);
    const restored = undo.pop();
    assert.deepEqual(restored.before, beforeState);
    assert.deepEqual(restored.after, afterState);
    assert.equal(undo.size, 0);
});

test('audit ledger persists through ST user-file mock, stays metadata-only and cleans up', async () => {
    const st = createStMock({ chatId: 'chat-audit' });
    const chatId = 'chat-audit';
    const fileName = await Audit.auditFileName(chatId);
    assert.equal(Audit.isAuditFileName(fileName), true);

    const savedEmpty = await AuditStore.saveAuditLedger({
        fileApi: st.fileApi,
        chatId,
        ledger: Audit.createAuditLedger(),
    });
    assert.equal(savedEmpty.ok, true);
    assert.equal(savedEmpty.path, `/user/files/${fileName}`);
    assert.equal(st.userFiles.has(fileName), true);

    const entry1 = Audit.createAuditEntry({
        tool: 'memory_patch',
        objectId: 'e1',
        revBefore: 1,
        revAfter: 2,
        at,
        result: 'ok',
    }).entry;
    const appended = await AuditStore.appendAndSaveAuditEntry({
        fileApi: st.fileApi,
        chatId,
        entry: entry1,
    });
    assert.equal(appended.ok, true);
    assert.equal(appended.ledger.entries.length, 1);
    assert.equal(st.fileCalls.some((call) => call.op === 'upload'), true);

    const storedJson = st.userFiles.get(fileName);
    assert.deepEqual(Object.keys(JSON.parse(storedJson).entries[0]).sort(), [
        'at', 'objectId', 'result', 'revAfter', 'revBefore', 'tool',
    ]);

    const loaded = await AuditStore.loadAuditLedger({ fileApi: st.fileApi, chatId });
    assert.equal(loaded.ok, true);
    assert.deepEqual(loaded.ledger, appended.ledger);

    const rejectedEntry = Audit.createAuditEntry({
        tool: 'state_patch',
        objectId: 'alice.png',
        revBefore: null,
        revAfter: 1,
        at,
        result: 'rejected',
    }).entry;
    const appended2 = await AuditStore.appendAndSaveAuditEntry({
        fileApi: st.fileApi,
        chatId,
        entry: rejectedEntry,
    });
    assert.equal(appended2.ok, true);
    assert.equal(appended2.ledger.entries.length, 2);

    const removed = await AuditStore.deleteAuditLedger({ fileApi: st.fileApi, chatId });
    assert.deepEqual(removed, { ok: true, fileName, removed: true });
    assert.equal(st.userFiles.has(fileName), false);
    const again = await AuditStore.deleteAuditLedger({ fileApi: st.fileApi, chatId });
    assert.equal(again.ok, true);
    assert.equal(again.removed, false);

    const fresh = await AuditStore.loadAuditLedger({ fileApi: st.fileApi, chatId });
    assert.equal(fresh.ok, true);
    assert.deepEqual(fresh.ledger.entries, []);
});

test('audit store fails closed on invalid upload paths, corrupt files and malformed API responses', async () => {
    const st = createStMock();
    const chatId = 'chat-bad';
    const fileName = await Audit.auditFileName(chatId);

    const badPathApi = {
        upload: async () => ({ ok: true, path: `/user/files/../${fileName}` }),
        read: async () => ({ ok: false, reason: 'not_found' }),
        remove: async () => ({ ok: true }),
    };
    assert.equal((await AuditStore.saveAuditLedger({
        fileApi: badPathApi,
        chatId,
        ledger: Audit.createAuditLedger(),
    })).reason, 'path_invalid');

    st.userFiles.set(fileName, 'not json');
    assert.equal((await AuditStore.loadAuditLedger({
        fileApi: st.fileApi,
        chatId,
    })).reason, 'ledger_invalid');

    assert.equal((await AuditStore.loadAuditLedger({
        fileApi: null,
        chatId,
    })).reason, 'fileApi_invalid');
    assert.equal((await AuditStore.appendAndSaveAuditEntry({
        fileApi: st.fileApi,
        chatId: 'chat-bad-entry',
        entry: { tool: 'x' },
    })).reason, 'entry_invalid');
    assert.equal((await AuditStore.saveAuditLedger({
        fileApi: st.fileApi,
        chatId,
        ledger: { schema: 99, entries: [] },
    })).reason, 'ledger_invalid');
});

test('concurrent audit appends for one chat are serialized and none is lost', async () => {
    const st = createStMock({ chatId: 'chat-concurrent' });
    const entries = [1, 2, 3].map((n) => Audit.createAuditEntry({
        tool: 'memory_patch',
        objectId: `e${n}`,
        revBefore: n,
        revAfter: n + 1,
        at,
        result: 'ok',
    }).entry);
    const results = await Promise.all(entries.map((entry) => AuditStore.appendAndSaveAuditEntry({
        fileApi: st.fileApi,
        chatId: 'chat-concurrent',
        entry,
    })));
    assert.deepEqual(results.map((result) => result.ok), [true, true, true]);
    const loaded = await AuditStore.loadAuditLedger({
        fileApi: st.fileApi,
        chatId: 'chat-concurrent',
    });
    assert.equal(loaded.ok, true);
    assert.deepEqual(
        loaded.ledger.entries.map((entry) => entry.objectId),
        ['e1', 'e2', 'e3'],
    );
});
