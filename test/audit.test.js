'use strict';

const { before, test } = require('node:test');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const path = require('node:path');

let A;

before(async () => {
    A = await import(pathToFileURL(path.join(__dirname, '..', 'ui', 'memory', 'audit.mjs')).href);
});

const at = '2026-12-16T00:00:00.000Z';

test('createAuditEntry keeps only metadata fields', () => {
    const result = A.createAuditEntry({
        tool: 'summary_patch',
        objectId: 'e1',
        revBefore: 2,
        revAfter: 3,
        at,
        result: 'ok',
    });
    assert.equal(result.ok, true);
    assert.deepEqual(result.entry, {
        tool: 'summary_patch',
        objectId: 'e1',
        revBefore: 2,
        revAfter: 3,
        at,
        result: 'ok',
    });
});

test('createAuditEntry rejects extra content fields and invalid metadata', () => {
    assert.equal(A.createAuditEntry({
        tool: 'summary_patch',
        objectId: 'e1',
        at,
        result: 'ok',
        text: 'raw story text',
    }).ok, false);
    assert.equal(A.createAuditEntry({
        tool: '',
        objectId: 'e1',
        at,
        result: 'ok',
    }).ok, false);
    assert.equal(A.createAuditEntry({
        tool: 'x',
        objectId: 'e1',
        revBefore: -1,
        at,
        result: 'ok',
    }).ok, false);
    assert.equal(A.createAuditEntry({
        tool: 'x',
        objectId: 'e1',
        at,
        result: 'unknown',
    }).ok, false);
    assert.equal(A.createAuditEntry({
        tool: 'x',
        objectId: 'e1',
        at: 'not a date',
        result: 'ok',
    }).ok, false);
});

test('appendAuditEntry caps at 50 entries and evicts oldest without mutating input', () => {
    let ledger = A.createAuditLedger();
    for (let i = 0; i < 55; i += 1) {
        const created = A.createAuditEntry({
            tool: 't',
            objectId: `o${i}`,
            revBefore: i,
            revAfter: i + 1,
            at,
            result: 'ok',
        });
        const appended = A.appendAuditEntry(ledger, created.entry);
        assert.equal(appended.ok, true);
        ledger = appended.ledger;
    }
    assert.equal(ledger.entries.length, 50);
    assert.equal(ledger.entries[0].objectId, 'o5');
    assert.equal(ledger.entries[49].objectId, 'o54');
    assert.equal(ledger.entries.some((entry) => entry.objectId === 'o0'), false);
});

test('appendAuditEntry evicts oldest entries until the 16KB serialized cap holds', () => {
    let ledger = A.createAuditLedger();
    for (let i = 0; i < 80; i += 1) {
        const created = A.createAuditEntry({
            tool: 't'.repeat(128),
            objectId: `${i}-${'o'.repeat(250)}`,
            revBefore: i,
            revAfter: i + 1,
            at,
            result: 'ok',
        });
        const appended = A.appendAuditEntry(ledger, created.entry);
        assert.equal(appended.ok, true);
        ledger = appended.ledger;
        assert.ok(new TextEncoder().encode(JSON.stringify(ledger)).length <= A.AUDIT_MAX_BYTES);
    }
    assert.ok(ledger.entries.length < 50);
    assert.ok(ledger.entries[ledger.entries.length - 1].objectId.startsWith('79-'));
    assert.equal(ledger.entries.some((entry) => entry.objectId.startsWith('0-')), false);
});

test('appendAuditEntry rejects invalid ledgers and entries', () => {
    const ledger = A.createAuditLedger();
    const valid = A.createAuditEntry({
        tool: 't', objectId: 'o', at, result: 'rejected',
    }).entry;
    assert.equal(A.appendAuditEntry({ schema: 1, entries: [{ tool: 't' }] }, valid).ok, false);
    assert.equal(A.appendAuditEntry({ schema: 1, entries: [], extra: true }, valid).ok, false);
    assert.equal(A.appendAuditEntry(ledger, { ...valid, text: 'leak' }).ok, false);
    // Mutating the caller's entry afterwards must not rewrite the ledger.
    const mutable = { ...valid };
    const appended = A.appendAuditEntry(ledger, mutable);
    mutable.objectId = 'tampered';
    assert.equal(appended.ledger.entries[0].objectId, 'o');
    assert.equal(A.validateAuditLedger(ledger).ok, true);
    assert.equal(A.validateAuditLedger({ ...ledger, extra: 1 }).ok, false);
});

test('auditFileName hashes chat ids into a safe fixed-prefix filename', async () => {
    const first = await A.auditFileName('../chat/一');
    const second = await A.auditFileName('../chat/一');
    const third = await A.auditFileName('other-chat');
    assert.equal(first, second);
    assert.notEqual(first, third);
    assert.equal(A.isAuditFileName(first), true);
    assert.equal(A.isAuditFileName(third), true);
    assert.equal(A.isAuditFileName('apercus-audit-../x.json'), false);
    assert.equal(A.isAuditFileName('other.json'), false);
    assert.equal(await A.auditFileName(''), null);
    assert.equal(await A.auditFileName(null), null);
});

test('isAuditUserFilePath only accepts the exact user files path for a valid audit file', async () => {
    const name = await A.auditFileName('chat-1');
    assert.equal(A.isAuditUserFilePath(`user/files/${name}`, name), true);
    assert.equal(A.isAuditUserFilePath(`/user/files/${name}`, name), true);
    assert.equal(A.isAuditUserFilePath(`user/files/../user/files/${name}`, name), false);
    assert.equal(A.isAuditUserFilePath(`/files/${name}`, name), false);
    assert.equal(A.isAuditUserFilePath(`user/files/${name}`, 'apercus-audit-../x.json'), false);
    assert.equal(A.isAuditUserFilePath(`user/files/other.json`, name), false);
    assert.equal(A.isAuditUserFilePath(null, name), false);
});
