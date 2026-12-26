'use strict';

// v3 连接记录（apercus_gateway 命名空间）的序列化/解析锁定：三件套
// {version:1, login_credential, key, username}、严格版本、fail-closed。

const test = require('node:test');
const assert = require('node:assert/strict');

const {
    BINDING_NAMESPACE,
    CUSTOM_SOURCE_NAMESPACE,
    serializeBindingRecord,
    parseBindingRecord,
    normalizeCustomKeys,
    isValidBindingKey,
    isValidLoginCredential,
} = require('../server/binding-store.js');

const RECORD = {
    loginCredential: 'cred_abc123',
    key: 'agw_key_abc',
    username: 'alice',
};

test('namespace constants are the two fixed ST secret namespaces', () => {
    assert.equal(BINDING_NAMESPACE, 'apercus_gateway');
    assert.equal(CUSTOM_SOURCE_NAMESPACE, 'api_key_custom');
});

test('binding keys follow the existing length and control-character contract', () => {
    assert.equal(isValidBindingKey('agw_key'), true);
    assert.equal(isValidBindingKey('k'.repeat(4096)), true);
    assert.equal(isValidBindingKey('k'.repeat(4097)), false);
    assert.equal(isValidBindingKey(''), false);
    assert.equal(isValidBindingKey(42), false);
    assert.equal(isValidBindingKey('a\nb'), false);
    assert.equal(isValidBindingKey('a\u0000b'), false);
    assert.equal(isValidBindingKey('a\u007fb'), false);
});

test('login credentials must be non-empty, bounded, control-character-free strings', () => {
    assert.equal(isValidLoginCredential('cred'), true);
    assert.equal(isValidLoginCredential(''), false);
    assert.equal(isValidLoginCredential(42), false);
    assert.equal(isValidLoginCredential('cred\nx'), false);
    assert.equal(isValidLoginCredential('c'.repeat(4097)), false);
});

test('serialize writes the fixed v3 envelope with the three fields', () => {
    const serialized = serializeBindingRecord(RECORD);
    assert.equal(serialized, JSON.stringify({
        version: 1,
        login_credential: 'cred_abc123',
        key: 'agw_key_abc',
        username: 'alice',
    }));
});

test('serialize fails closed on any malformed record field', () => {
    for (const record of [
        null,
        'nope',
        [],
        { ...RECORD, loginCredential: '' },
        { ...RECORD, loginCredential: 42 },
        { ...RECORD, key: '' },
        { ...RECORD, key: 'a\nb' },
        { ...RECORD, username: '' },
        { ...RECORD, username: 42 },
        { ...RECORD, username: 'a\rb' },
    ]) {
        assert.equal(serializeBindingRecord(record), null, JSON.stringify(record));
    }
});

test('parse round-trips a valid envelope and freezes the result', () => {
    const parsed = parseBindingRecord(serializeBindingRecord(RECORD));
    assert.deepEqual(parsed, {
        loginCredential: 'cred_abc123',
        key: 'agw_key_abc',
        username: 'alice',
        customKeys: [],
        // RECORD 未带代际（老信封形态）：解析给空串，表示「还没铸过」。
        authGeneration: '',
        attemptId: '',
        releasedAttempts: [],
        relayOwnership: null,
    });
    assert.equal(Object.isFrozen(parsed), true);
});

test('parse is strict about version and every field', () => {
    const valid = serializeBindingRecord(RECORD);
    for (const value of [
        null,
        '',
        '{bad',
        '[]',
        'null',
        JSON.stringify({ version: 2, login_credential: 'c', key: 'k', username: 'u' }),
        JSON.stringify({ version: '1', login_credential: 'c', key: 'k', username: 'u' }),
        JSON.stringify({ version: 1, key: 'k', username: 'u' }),
        JSON.stringify({ version: 1, login_credential: '', key: 'k', username: 'u' }),
        JSON.stringify({ version: 1, login_credential: 'c', key: 'k\nx', username: 'u' }),
        JSON.stringify({ version: 1, login_credential: 'c', key: 'k', username: '' }),
    ]) {
        assert.equal(parseBindingRecord(value), null, String(value));
    }
    assert.notEqual(parseBindingRecord(valid), null);
});

test('unknown extra fields fail closed under the closed envelope schema', () => {
    const parsed = parseBindingRecord(JSON.stringify({
        version: 1,
        login_credential: 'cred',
        key: 'key',
        username: 'alice',
        secret_note: 'must-not-survive',
    }));
    assert.equal(parsed, null);
});

test('custom_keys is optional, strictly validated, deduplicated on write, capped at 8 (F2)', () => {
    // 旧记录缺失 → []。
    const legacy = parseBindingRecord(JSON.stringify({
        version: 1,
        login_credential: 'cred',
        key: 'key',
        username: 'alice',
    }));
    assert.deepEqual(legacy.customKeys, []);

    // 写入侧去重；解析侧严格拒绝重复（坏归属列表不可用）。
    const deduped = serializeBindingRecord({ ...RECORD, customKeys: ['k1', 'k1', 'k2'] });
    assert.deepEqual(JSON.parse(deduped).custom_keys, ['k1', 'k2']);
    assert.equal(parseBindingRecord(JSON.stringify({
        version: 1,
        login_credential: 'cred',
        key: 'key',
        username: 'alice',
        custom_keys: ['k1', 'k1'],
    })), null);

    // 逐项必须是合法 binding key；最多 8 个（去重后）。
    for (const customKeys of [
        'nope',
        [42],
        ['a\nb'],
        Array.from({ length: 9 }, (_, index) => `k${index}`),
    ]) {
        assert.equal(serializeBindingRecord({ ...RECORD, customKeys }), null, JSON.stringify(customKeys));
        assert.equal(parseBindingRecord(JSON.stringify({
            version: 1,
            login_credential: 'cred',
            key: 'key',
            username: 'alice',
            custom_keys: customKeys,
        })), null, JSON.stringify(customKeys));
    }

    const eight = Array.from({ length: 8 }, (_, index) => `k${index}`);
    const parsed = parseBindingRecord(serializeBindingRecord({ ...RECORD, customKeys: eight }));
    assert.deepEqual(parsed.customKeys, eight);
    assert.deepEqual(JSON.parse(serializeBindingRecord({ ...RECORD, customKeys: eight })).custom_keys, eight);

    // 空数组与缺省序列化等价（保持旧信封形状）。
    assert.equal(serializeBindingRecord({ ...RECORD, customKeys: [] }),
        serializeBindingRecord(RECORD));
});

test('normalizeCustomKeys is the lenient core-side normalizer', () => {
    assert.deepEqual(normalizeCustomKeys(undefined), []);
    assert.deepEqual(normalizeCustomKeys(['a', 'a', 'b']), ['a', 'b']);
    assert.equal(normalizeCustomKeys(['a\nb']), null);
    assert.equal(normalizeCustomKeys(Array.from({ length: 9 }, (_, index) => `k${index}`)), null);
});

test('released_attempts is optional, strictly validated, bounded, and round-trips', () => {
    const legacy = parseBindingRecord(JSON.stringify({
        version: 1,
        login_credential: 'cred',
        key: 'key',
        username: 'alice',
    }));
    assert.deepEqual(legacy.releasedAttempts, []);

    const serialized = serializeBindingRecord({
        ...RECORD,
        releasedAttempts: ['attempt_A-1', 'attempt_B-2', 'attempt_A-1'],
    });
    assert.deepEqual(JSON.parse(serialized).released_attempts, ['attempt_A-1', 'attempt_B-2']);
    assert.deepEqual(parseBindingRecord(serialized).releasedAttempts, ['attempt_A-1', 'attempt_B-2']);

    const many = Array.from({ length: 40 }, (_, index) => `attempt_${index}`);
    const trimmed = JSON.parse(serializeBindingRecord({ ...RECORD, releasedAttempts: many }))
        .released_attempts;
    assert.equal(trimmed.length, 32);
    assert.equal(trimmed[0], 'attempt_8');
    assert.equal(trimmed[31], 'attempt_39');

    for (const releasedAttempts of [
        'nope',
        [42],
        ['bad token'],
        ['a'.repeat(129)],
    ]) {
        assert.equal(serializeBindingRecord({ ...RECORD, releasedAttempts }), null,
            JSON.stringify(releasedAttempts));
    }
    for (const releasedAttempts of [
        'nope',
        [42],
        ['bad token'],
        ['attempt_A', 'attempt_A'],
        Array.from({ length: 33 }, (_, index) => `attempt_${index}`),
    ]) {
        assert.equal(parseBindingRecord(JSON.stringify({
            version: 1,
            login_credential: 'cred',
            key: 'key',
            username: 'alice',
            released_attempts: releasedAttempts,
        })), null, JSON.stringify(releasedAttempts));
    }
    // 空数组与缺省序列化等价。
    assert.equal(serializeBindingRecord({ ...RECORD, releasedAttempts: [] }),
        serializeBindingRecord(RECORD));
});

test('released_attempts truncation never evicts the current attempt_id tombstone', () => {
    const others = Array.from({ length: 40 }, (_, index) => `attempt_other_${index}`);
    const serialized = serializeBindingRecord({
        ...RECORD,
        attemptId: 'attempt_current',
        releasedAttempts: ['attempt_current', ...others],
    });
    const parsed = JSON.parse(serialized);
    assert.equal(parsed.released_attempts.length, 32);
    assert.equal(parsed.released_attempts.includes('attempt_current'), true);
    assert.equal(parsed.released_attempts.includes('attempt_other_39'), true);
    assert.equal(parsed.released_attempts.includes('attempt_other_0'), false);
    assert.deepEqual(parseBindingRecord(serialized).releasedAttempts, parsed.released_attempts);
});

test('attempt_id is optional, strictly validated, and round-trips through the envelope', () => {
    const serialized = serializeBindingRecord({ ...RECORD, attemptId: 'attempt_A-1' });
    assert.equal(JSON.parse(serialized).attempt_id, 'attempt_A-1');
    const parsed = parseBindingRecord(serialized);
    assert.equal(parsed.attemptId, 'attempt_A-1');
    assert.equal(parseBindingRecord(JSON.stringify({
        version: 1,
        login_credential: 'cred',
        key: 'key',
        username: 'alice',
    })).attemptId, '');
    for (const attemptId of ['bad token', 'a'.repeat(129), 7, 'x\ny']) {
        assert.equal(serializeBindingRecord({ ...RECORD, attemptId }), null, String(attemptId));
        assert.equal(parseBindingRecord(JSON.stringify({
            version: 1,
            login_credential: 'cred',
            key: 'key',
            username: 'alice',
            attempt_id: attemptId,
        })), null, String(attemptId));
    }
});
