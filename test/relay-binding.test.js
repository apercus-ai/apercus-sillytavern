'use strict';

// relay_ownership / relay credential 写入协议 / 归属清理 / settings 读取与原子写。
// 使用内存 fake SecretManager 与临时 settings.json，不依赖真实 ST。

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const { createSecretBindingAdapter } = require('../server/secrets-binding.js');
const {
    parseBindingRecord,
    serializeBindingRecord,
    MAX_RELAY_HISTORY,
} = require('../server/binding-store.js');
const {
    readSettingsState,
    clearCustomUrlIfMatch,
} = require('../server/settings-store.js');
const {
    RELAY_BASE_BY_FACE,
    GATEWAY_CUSTOM_BASE_URL,
} = require('../server/relay-config.js');

const DIRS = { root: '/u/alice' };
const ANTHROPIC_BASE = RELAY_BASE_BY_FACE.anthropic;
const RESPONSES_BASE = RELAY_BASE_BY_FACE.responses;

function sha256(value) {
    return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

function credential(char) {
    return char.repeat(43);
}

function makeManager(store, options) {
    const config = options || {};
    const events = { writes: [], deletes: [], deleteIds: [] };
    class Manager {
        async readSecret(name) {
            if (config.readError) {
                if (typeof config.readError === 'function') {
                    if (config.readError(name)) throw new Error('read failed');
                } else {
                    throw new Error('read failed');
                }
            }
            const current = store[name];
            if (Array.isArray(current)) {
                const active = current.find((entry) => entry.active);
                return active ? active.value : '';
            }
            return Object.hasOwn(store, name) ? store[name] : null;
        }
        async writeSecret(name, value, label) {
            events.writes.push({ name, value, label });
            if (typeof config.writeError === 'function' && config.writeError(name, value)) {
                throw new Error('write failed');
            }
            const id = events.writes.length;
            if (Array.isArray(store[name])) {
                for (const entry of store[name]) entry.active = false;
                store[name].push({ id, value, label, active: true });
            } else {
                store[name] = value;
            }
            return id;
        }
        deleteSecret(name, id) {
            events.deletes.push(name);
            events.deleteIds.push(id);
            if (typeof config.deleteError === 'function' && config.deleteError(name, id)) {
                throw new Error('delete failed');
            }
            if (Array.isArray(store[name])) {
                const list = store[name];
                const index = id === undefined
                    ? list.findIndex((entry) => entry.active)
                    : list.findIndex((entry) => entry.id === id);
                if (index !== -1) list.splice(index, 1);
                if (list.length > 0 && !list.some((entry) => entry.active)) list[0].active = true;
                if (list.length === 0) delete store[name];
                return;
            }
            if (id === undefined || id === 'legacy') delete store[name];
        }
        getAllSecrets() {
            if (config.getAllError) throw new Error('getAllSecrets failed');
            const snapshot = {};
            for (const [name, value] of Object.entries(store)) {
                snapshot[name] = Array.isArray(value)
                    ? value.map((entry) => ({ ...entry }))
                    : [{ id: 'legacy', value, label: 'legacy', active: true }];
            }
            return snapshot;
        }
    }
    return { Manager, events };
}

function makeAdapter(manager, options) {
    const config = options || {};
    let settings = config.settings || {
        readable: true,
        customUrl: GATEWAY_CUSTOM_BASE_URL,
        customModel: '',
        postProcessingNone: true,
        customInjectionEmpty: true,
    };
    const clearCalls = [];
    const adapter = createSecretBindingAdapter({
        stRoot: 'irrelevant',
        secretManagerLoader: async () => manager,
        settingsStateReader: async () => settings,
        settingsUrlClearer: async (directories, targets) => {
            clearCalls.push({ directories, targets: targets.slice() });
            if (config.clearError) throw new Error('clear failed');
            if (config.clearResult) return config.clearResult;
            return { ok: true, changed: true, matched: true, readable: true };
        },
    });
    return {
        adapter,
        clearCalls,
        setSettings(next) { settings = next; },
    };
}

function envelopeRecord(overrides = {}) {
    return {
        loginCredential: 'cred_login_1',
        key: 'agw_gateway_key_1',
        username: 'alice',
        customKeys: [],
        authGeneration: 'gen-1',
        relayOwnership: null,
        ...overrides,
    };
}

function storeEnvelope(record) {
    const serialized = serializeBindingRecord(record);
    assert.ok(serialized);
    return serialized;
}

function customEntries(...entries) {
    return entries.map((entry) => ({
        id: entry.id,
        value: entry.value,
        label: 'custom',
        active: entry.active === true,
    }));
}

test('prepareRelayOwnership writes pending-only or preserves active/history and rejects bad targets/pending', async () => {
    const store = {};
    const { Manager } = makeManager(store);
    const { adapter } = makeAdapter(Manager);

    assert.equal((await adapter.prepareRelayOwnership(DIRS, {
        face: 'chat', targetBaseUrl: ANTHROPIC_BASE,
    })).reason, 'invalid_face');
    assert.equal((await adapter.prepareRelayOwnership(DIRS, {
        face: 'anthropic', targetBaseUrl: RESPONSES_BASE,
    })).reason, 'invalid_face');

    store.apercus_gateway = storeEnvelope(envelopeRecord());
    let result = await adapter.prepareRelayOwnership(DIRS, {
        face: 'responses',
        targetBaseUrl: RESPONSES_BASE,
        expectedLoginCredential: 'cred_login_1',
    });
    assert.equal(result.ok, true);
    assert.deepEqual(parseBindingRecord(store.apercus_gateway).relayOwnership, {
        baseUrl: null,
        face: null,
        active: null,
        pending: { targetBaseUrl: RESPONSES_BASE, face: 'responses', newFingerprint: null },
        history: [],
    });
    // 已有 pending 时拒绝再次 prepare。
    assert.equal((await adapter.prepareRelayOwnership(DIRS, {
        face: 'responses', targetBaseUrl: RESPONSES_BASE,
    })).reason, 'pending_exists');

    // 有 active 时 prepare 保留 active 与 history，只写 pending。
    const activeFp = sha256(credential('B'));
    const oldFp = sha256(credential('C'));
    store.apercus_gateway = storeEnvelope(envelopeRecord({
        relayOwnership: {
            baseUrl: ANTHROPIC_BASE,
            face: 'anthropic',
            active: activeFp,
            pending: null,
            history: [oldFp],
        },
    }));
    result = await adapter.prepareRelayOwnership(DIRS, {
        face: 'responses', targetBaseUrl: RESPONSES_BASE,
    });
    assert.equal(result.ok, true);
    const ownership = parseBindingRecord(store.apercus_gateway).relayOwnership;
    assert.equal(ownership.active, activeFp);
    assert.equal(ownership.baseUrl, ANTHROPIC_BASE);
    assert.equal(ownership.face, 'anthropic');
    assert.deepEqual(ownership.history, [oldFp]);
    assert.equal(ownership.pending.targetBaseUrl, RESPONSES_BASE);
    assert.equal(ownership.pending.face, 'responses');
});

test('clearRelayPendingOwnership refuses a pending that already persisted new_fingerprint', async () => {
    const store = {};
    const { Manager } = makeManager(store);
    const { adapter } = makeAdapter(Manager);
    const fp = sha256(credential('D'));
    store.apercus_gateway = storeEnvelope(envelopeRecord({
        relayOwnership: {
            baseUrl: null,
            face: null,
            active: null,
            pending: {
                targetBaseUrl: RESPONSES_BASE,
                face: 'responses',
                newFingerprint: fp,
            },
            history: [],
        },
    }));
    const before = store.apercus_gateway;
    const result = await adapter.clearRelayPendingOwnership(DIRS, 'cred_login_1');
    assert.deepEqual(result, { ok: false, reason: 'pending_has_credential' });
    assert.equal(store.apercus_gateway, before, 'pending with credential fingerprint must be preserved');
});

test('prepareRelayOwnership marks readback failure after write as partial', async () => {
    const store = { apercus_gateway: storeEnvelope(envelopeRecord()) };
    let writes = 0;
    const { Manager } = makeManager(store, {
        readError: () => writes > 0,
    });
    class CountingManager extends Manager {
        async writeSecret(name, value, label) {
            const result = await super.writeSecret(name, value, label);
            writes += 1;
            return result;
        }
    }
    const { adapter } = makeAdapter(CountingManager);
    const result = await adapter.prepareRelayOwnership(DIRS, {
        face: 'responses',
        targetBaseUrl: RESPONSES_BASE,
        expectedLoginCredential: 'cred_login_1',
    });
    assert.equal(result.ok, false);
    assert.equal(result.partial, true);
    assert.equal(result.reason, 'store_failed');
    assert.equal(parseBindingRecord(store.apercus_gateway).relayOwnership.pending.targetBaseUrl, RESPONSES_BASE);
});

test('writeRelayCredential writes fingerprint first, replaces only plugin entries, keeps user entries out and fails closed on nonplugin', async () => {
    const oldRelay = credential('B');
    const gatewayKey = 'agw_gateway_key_1';
    const userKey = 'user-owned-secret';
    const store = {
        apercus_gateway: storeEnvelope(envelopeRecord({
            customKeys: [gatewayKey],
            relayOwnership: {
                baseUrl: ANTHROPIC_BASE,
                face: 'anthropic',
                active: sha256(oldRelay),
                pending: {
                    targetBaseUrl: RESPONSES_BASE,
                    face: 'responses',
                    newFingerprint: null,
                },
                history: [sha256('D'.repeat(43))],
            },
        })),
        api_key_custom: customEntries(
            { id: 1, value: gatewayKey, active: false },
            { id: 2, value: oldRelay, active: false },
            { id: 3, value: 'D'.repeat(43), active: false },
        ),
    };
    const { Manager, events } = makeManager(store);
    const { adapter } = makeAdapter(Manager);
    const fresh = credential('E');

    const result = await adapter.writeRelayCredential(DIRS, {
        rawCredential: fresh,
        face: 'responses',
        targetBaseUrl: RESPONSES_BASE,
        expectedLoginCredential: 'cred_login_1',
        requirePending: true,
    });
    assert.equal(result.ok, true);
    const parsed = parseBindingRecord(store.apercus_gateway);
    assert.equal(parsed.relayOwnership.baseUrl, RESPONSES_BASE);
    assert.equal(parsed.relayOwnership.face, 'responses');
    assert.equal(parsed.relayOwnership.active, sha256(fresh));
    assert.equal(parsed.relayOwnership.pending, null);
    assert.deepEqual(parsed.relayOwnership.history, [
        sha256(oldRelay),
        sha256('D'.repeat(43)),
    ]);
    assert.equal(store.apercus_gateway.includes(fresh), false, 'raw credential never enters envelope');
    assert.deepEqual(store.api_key_custom.map((entry) => ({ value: entry.value, active: entry.active })), [
        { value: fresh, active: true },
    ]);
    // 第一次写信封是 pending + new_fingerprint，随后才写 secret。
    const firstEnvelopeWrite = JSON.parse(events.writes[0].value);
    assert.equal(firstEnvelopeWrite.relay_ownership.pending.new_fingerprint, sha256(fresh));
    assert.equal(events.writes[1].name, 'api_key_custom');
    assert.equal(events.writes[1].value, fresh);
    assert.equal(events.deletes.every((name) => name === 'api_key_custom'), true);

    // 非插件条目存在：fail-closed，不删除用户条目，不更新 active。
    const userStore = {
        apercus_gateway: storeEnvelope(envelopeRecord({
            relayOwnership: {
                baseUrl: null,
                face: null,
                active: null,
                pending: { targetBaseUrl: RESPONSES_BASE, face: 'responses', newFingerprint: null },
                history: [],
            },
        })),
        api_key_custom: customEntries({ id: 1, value: userKey, active: true }),
    };
    const second = makeManager(userStore);
    const secondAdapter = makeAdapter(second.Manager).adapter;
    const failed = await secondAdapter.writeRelayCredential(DIRS, {
        rawCredential: credential('F'),
        face: 'responses',
        targetBaseUrl: RESPONSES_BASE,
        requirePending: true,
    });
    assert.equal(failed.ok, false);
    assert.equal(failed.partial, false);
    assert.equal(failed.reason, 'nonplugin_entry');
    assert.equal(userStore.api_key_custom.some((entry) => entry.value === userKey), true);
    assert.equal(userStore.api_key_custom.find((entry) => entry.value === userKey).active, true);
    assert.equal(parseBindingRecord(userStore.apercus_gateway).relayOwnership.active, null);
});

test('retrying relay rotation preserves the previous pending fingerprint across a crash before secret write', async () => {
    const oldRaw = credential('P');
    const oldFp = sha256(oldRaw);
    const failedRaw = credential('Q');
    const failedFp = sha256(failedRaw);
    const retryRaw = credential('R');
    const history = Array.from({ length: MAX_RELAY_HISTORY }, (_, i) => sha256(`history-${i}`));
    const store = {
        apercus_gateway: storeEnvelope(envelopeRecord({
            relayOwnership: {
                baseUrl: null,
                face: null,
                active: null,
                pending: { targetBaseUrl: RESPONSES_BASE, face: 'responses', newFingerprint: oldFp },
                history,
            },
        })),
        api_key_custom: customEntries({ id: 1, value: oldRaw, active: true }),
    };
    // 上一轮已写 pending.new_fingerprint 和旧 secret，本轮覆盖 pending 后
    // 在写新 secret 前崩溃。
    const crashing = makeManager(store, {
        writeError: (name) => name === 'api_key_custom',
    });
    const crashingAdapter = makeAdapter(crashing.Manager).adapter;
    const failed = await crashingAdapter.writeRelayCredential(DIRS, {
        rawCredential: failedRaw,
        face: 'responses',
        targetBaseUrl: RESPONSES_BASE,
        expectedLoginCredential: 'cred_login_1',
        requirePending: true,
    });
    assert.equal(failed.ok, false);
    assert.equal(failed.partial, true);
    const crashedOwnership = parseBindingRecord(store.apercus_gateway).relayOwnership;
    assert.equal(crashedOwnership.pending.newFingerprint, failedFp);
    assert.equal(crashedOwnership.history.length, MAX_RELAY_HISTORY);
    assert.equal(crashedOwnership.history[0], oldFp,
        'previous pending fingerprint must survive the overwrite in bounded history');
    assert.equal(store.api_key_custom.some((entry) => entry.value === oldRaw), true);

    // 重启后重试：仍能凭 history 识别并删除旧 relay 条目，最终只剩当前凭据。
    const restarted = makeManager(store);
    const restartedAdapter = makeAdapter(restarted.Manager).adapter;
    const ok = await restartedAdapter.writeRelayCredential(DIRS, {
        rawCredential: retryRaw,
        face: 'responses',
        targetBaseUrl: RESPONSES_BASE,
        expectedLoginCredential: 'cred_login_1',
        requirePending: true,
    });
    assert.equal(ok.ok, true);
    assert.deepEqual(store.api_key_custom.map((entry) => ({ value: entry.value, active: entry.active })), [
        { value: retryRaw, active: true },
    ]);
    const finalOwnership = parseBindingRecord(store.apercus_gateway).relayOwnership;
    assert.equal(finalOwnership.active, sha256(retryRaw));
    assert.equal(finalOwnership.pending, null);
});

test('relay rotation removes evicted history entries before truncating ownership and aborts if cleanup fails', async () => {
    const oldRaw = credential('P');
    const oldFp = sha256(oldRaw);
    const droppedRaw = credential('D');
    const droppedFp = sha256(droppedRaw);
    const retryRaw = credential('R');
    const history = Array.from({ length: MAX_RELAY_HISTORY - 1 }, (_, i) => sha256(`history-${i}`));
    history.push(droppedFp);
    const makeStore = () => ({
        apercus_gateway: storeEnvelope(envelopeRecord({
            relayOwnership: {
                baseUrl: null,
                face: null,
                active: null,
                pending: { targetBaseUrl: RESPONSES_BASE, face: 'responses', newFingerprint: oldFp },
                history: history.slice(),
            },
        })),
        api_key_custom: customEntries(
            { id: 1, value: oldRaw, active: true },
            { id: 2, value: droppedRaw, active: false },
        ),
    });

    // 淘汰指纹仍有实际 secret：删除失败时必须保留原 pending/history 归属。
    const blockedStore = makeStore();
    const blocked = makeManager(blockedStore, {
        deleteError: (name, id) => name === 'api_key_custom' && id === 2,
    });
    const blockedAdapter = makeAdapter(blocked.Manager).adapter;
    const failed = await blockedAdapter.writeRelayCredential(DIRS, {
        rawCredential: retryRaw,
        face: 'responses',
        targetBaseUrl: RESPONSES_BASE,
        expectedLoginCredential: 'cred_login_1',
        requirePending: true,
    });
    assert.equal(failed.ok, false);
    assert.equal(failed.reason, 'cleanup_failed');
    assert.equal(failed.partial, false);
    const unchanged = parseBindingRecord(blockedStore.apercus_gateway).relayOwnership;
    assert.equal(unchanged.pending.newFingerprint, oldFp);
    assert.equal(unchanged.history.length, MAX_RELAY_HISTORY);
    assert.equal(unchanged.history.includes(droppedFp), true,
        'ownership of still-present credential must not be truncated');
    assert.equal(blockedStore.api_key_custom.some((entry) => entry.value === droppedRaw), true);

    // 正常重试：先删被淘汰的旧条目，再写 pending/新凭据，最终只剩当前凭据。
    const store = makeStore();
    const { Manager, events } = makeManager(store);
    const adapter = makeAdapter(Manager).adapter;
    const ok = await adapter.writeRelayCredential(DIRS, {
        rawCredential: retryRaw,
        face: 'responses',
        targetBaseUrl: RESPONSES_BASE,
        expectedLoginCredential: 'cred_login_1',
        requirePending: true,
    });
    assert.equal(ok.ok, true);
    assert.equal(events.deletes.length >= 1, true);
    assert.deepEqual(store.api_key_custom.map((entry) => ({ value: entry.value, active: entry.active })), [
        { value: retryRaw, active: true },
    ]);
});

test('cleanupPluginArtifacts clears exact URL, deletes plugin values/fingerprints, preserves user entries, continues when URL clear throws', async () => {
    const relay = credential('G');
    const gatewayKey = 'agw_gateway_key_1';
    const userKey = 'user-owned-secret';
    const store = {
        apercus_gateway: storeEnvelope(envelopeRecord({
            customKeys: [gatewayKey],
            relayOwnership: {
                baseUrl: ANTHROPIC_BASE,
                face: 'anthropic',
                active: sha256(relay),
                pending: null,
                history: [sha256('H'.repeat(43))],
            },
        })),
        api_key_custom: customEntries(
            { id: 1, value: userKey, active: false },
            { id: 2, value: gatewayKey, active: false },
            { id: 3, value: relay, active: true },
        ),
    };
    const { Manager, events } = makeManager(store);
    const { adapter, clearCalls } = makeAdapter(Manager, { clearError: true });
    const record = parseBindingRecord(store.apercus_gateway);
    const result = await adapter.cleanupPluginArtifacts(DIRS, record, {
        clearUrl: true,
        clearOwnership: true,
    });
    assert.equal(result.ok, false, 'URL clear failure must be reported');
    assert.equal(result.reason, 'url_clear_failed');
    assert.equal(result.ownershipCleared, false, 'ownership retained for retry while URL still points at relay');
    assert.deepEqual(clearCalls[0].targets, [ANTHROPIC_BASE, RESPONSES_BASE]);
    assert.equal(events.deletes.includes('api_key_custom'), true, 'URL failure must not skip secret cleanup');
    assert.equal(store.api_key_custom.length, 1);
    assert.equal(store.api_key_custom[0].value, userKey);
    const after = parseBindingRecord(store.apercus_gateway);
    assert.notEqual(after.relayOwnership, null);
    assert.equal(after.relayOwnership.active, sha256(relay));
    assert.equal(after.key, gatewayKey);
});

test('cleanupPluginArtifacts and releasePluginArtifacts retain ownership when settings are unreadable', async () => {
    const relay = credential('S');
    const store = {
        apercus_gateway: storeEnvelope(envelopeRecord({
            relayOwnership: {
                baseUrl: ANTHROPIC_BASE,
                face: 'anthropic',
                active: sha256(relay),
                pending: null,
                history: [],
            },
        })),
        api_key_custom: customEntries({ id: 1, value: relay, active: true }),
    };
    const { Manager } = makeManager(store);
    const unreadable = { ok: false, changed: false, matched: false, readable: false };
    const { adapter } = makeAdapter(Manager, { clearResult: unreadable });
    const record = parseBindingRecord(store.apercus_gateway);
    const result = await adapter.cleanupPluginArtifacts(DIRS, record, {
        clearUrl: true,
        clearOwnership: true,
    });
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'url_clear_failed');
    assert.equal(result.ownershipCleared, false);
    assert.equal(store.api_key_custom, undefined, 'plugin secret still cleaned');
    assert.notEqual(parseBindingRecord(store.apercus_gateway).relayOwnership, null,
        'ownership retained while settings unreadable');

    const release = await adapter.releasePluginArtifacts(DIRS);
    assert.deepEqual(release, { status: 'failed' });
    assert.notEqual(parseBindingRecord(store.apercus_gateway).relayOwnership, null);
});

test('releasePluginArtifacts handles empty/invalid/read failure and clears plugin artifacts on ok', async () => {
    const store = {};
    const { Manager } = makeManager(store);
    const { adapter, clearCalls } = makeAdapter(Manager);
    assert.deepEqual(await adapter.releasePluginArtifacts(DIRS), {
        status: 'cleared', cleared: true, url: { ok: true, changed: true, matched: true, readable: true },
    });
    assert.deepEqual(clearCalls[0].targets, [ANTHROPIC_BASE, RESPONSES_BASE],
        'empty binding still clears exact plugin relay URLs');

    store.apercus_gateway = '{bad';
    assert.deepEqual(await adapter.releasePluginArtifacts(DIRS), { status: 'read_failed' });

    const relay = credential('I');
    store.apercus_gateway = storeEnvelope(envelopeRecord({
        relayOwnership: {
            baseUrl: RESPONSES_BASE,
            face: 'responses',
            active: sha256(relay),
            pending: null,
            history: [],
        },
    }));
    store.api_key_custom = customEntries({ id: 1, value: relay, active: true });
    const { adapter: second, clearCalls: secondClearCalls } = makeAdapter(Manager);
    assert.deepEqual(await second.releasePluginArtifacts(DIRS), {
        status: 'cleared', cleared: true, url: { ok: true, changed: true, matched: true, readable: true },
    });
    assert.deepEqual(secondClearCalls[0].targets, [ANTHROPIC_BASE, RESPONSES_BASE]);
    assert.equal(store.api_key_custom, undefined);
    assert.equal(parseBindingRecord(store.apercus_gateway).relayOwnership, null);
});

test('writeBinding preserves relay ownership on same account/key and clears old relay entries/URL on rebind', async () => {
    const relay = credential('J');
    const oldGateway = 'agw_old_key';
    const store = {
        apercus_gateway: storeEnvelope(envelopeRecord({
            customKeys: [oldGateway],
            relayOwnership: {
                baseUrl: ANTHROPIC_BASE,
                face: 'anthropic',
                active: sha256(relay),
                pending: null,
                history: [],
            },
        })),
        api_key_custom: customEntries(
            { id: 1, value: relay, active: true },
            { id: 2, value: oldGateway, active: false },
        ),
    };
    const { Manager } = makeManager(store);
    const { adapter, clearCalls } = makeAdapter(Manager, {
        settings: { readable: true, customUrl: ANTHROPIC_BASE },
    });
    // 同账号同 key 重连：保留 relay ownership 与 Custom 条目。
    const same = await adapter.writeBinding(DIRS, envelopeRecord({
        customKeys: [oldGateway],
        relayOwnership: {
            baseUrl: ANTHROPIC_BASE,
            face: 'anthropic',
            active: sha256(relay),
            pending: null,
            history: [],
        },
    }));
    assert.equal(same, true);
    assert.equal(parseBindingRecord(store.apercus_gateway).relayOwnership.active, sha256(relay));
    assert.equal(clearCalls.length, 0);

    // 换账号/换 key：按旧归属清理 relay 条目与旧 URL，新信封不继承 ownership。
    const changed = await adapter.writeBinding(DIRS, {
        loginCredential: 'cred_login_2',
        key: 'agw_new_key',
        username: 'bob',
    });
    assert.equal(changed, true);
    assert.equal(clearCalls.length, 1);
    assert.deepEqual(clearCalls[0].targets, [ANTHROPIC_BASE]);
    assert.equal(store.api_key_custom, undefined);
    const after = parseBindingRecord(store.apercus_gateway);
    assert.equal(after.key, 'agw_new_key');
    assert.equal(after.relayOwnership, null);
});

test('backfillAuthGeneration and refreshKey preserve relay ownership; relay mode never writes gateway key', async () => {
    const relay = credential('K');
    const store = {
        apercus_gateway: JSON.stringify({
            version: 1,
            login_credential: 'cred_login_1',
            key: 'agw_gateway_key_1',
            username: 'alice',
            relay_ownership: {
                base_url: ANTHROPIC_BASE,
                face: 'anthropic',
                active: sha256(relay),
                history: [sha256('L'.repeat(43))],
            },
        }),
        api_key_custom: customEntries(
            { id: 1, value: relay, active: true },
            { id: 2, value: 'agw_gateway_key_1', active: false },
        ),
    };
    const { Manager, events } = makeManager(store);
    const { adapter } = makeAdapter(Manager, {
        settings: { readable: true, customUrl: ANTHROPIC_BASE },
    });
    const generation = await adapter.backfillAuthGeneration(DIRS, 'cred_login_1');
    assert.match(generation, /^[0-9a-f]{32}$/);
    assert.equal(parseBindingRecord(store.apercus_gateway).relayOwnership.active, sha256(relay));

    const refreshed = await adapter.refreshKey(DIRS, 'agw_gateway_key_2', 'alice', {
        expectedLoginCredential: 'cred_login_1',
    });
    assert.equal(refreshed.envelope, true);
    assert.equal(refreshed.custom, false);
    const after = parseBindingRecord(store.apercus_gateway);
    assert.equal(after.key, 'agw_gateway_key_2');
    assert.equal(after.relayOwnership.active, sha256(relay));
    // relay 模式下残留的插件网关 key 被清理，relay 凭据保留，且没有写入新网关 key。
    assert.deepEqual(store.api_key_custom.map((entry) => ({ value: entry.value, active: entry.active })), [
        { value: relay, active: true },
    ]);
    assert.equal(events.writes.some((item) => item.name === 'api_key_custom'), false);

    // settings 不可读时 refreshKey 仍刷新信封，但不写 Custom。
    const { adapter: second, setSettings } = makeAdapter(makeManager(store).Manager);
    store.api_key_custom = customEntries({ id: 1, value: 'agw_gateway_key_2', active: true });
    setSettings({ readable: false });
    const refresh2 = await second.refreshKey(DIRS, 'agw_gateway_key_3', 'alice');
    assert.equal(refresh2.envelope, true);
    assert.equal(refresh2.custom, false);
    assert.equal(store.api_key_custom[0].value, 'agw_gateway_key_2');
});

test('writeCustomSourceKey and retryCustomSync require readable settings and chat gateway mode', async () => {
    const store = {
        apercus_gateway: storeEnvelope(envelopeRecord()),
        api_key_custom: customEntries({ id: 1, value: 'user-owned', active: true }),
    };
    const { Manager } = makeManager(store);
    const { adapter, setSettings } = makeAdapter(Manager, {
        settings: { readable: true, customUrl: GATEWAY_CUSTOM_BASE_URL },
    });
    let result = await adapter.writeCustomSourceKey(DIRS, 'agw_gateway_key_1');
    assert.equal(result.ok, true);
    assert.equal(store.api_key_custom[store.api_key_custom.length - 1].value, 'agw_gateway_key_1');
    assert.equal(store.api_key_custom[store.api_key_custom.length - 1].active, true);

    // relay 模式拒绝写网关 key。
    store.apercus_gateway = storeEnvelope(envelopeRecord({
        relayOwnership: {
            baseUrl: ANTHROPIC_BASE,
            face: 'anthropic',
            active: sha256(credential('M')),
            pending: null,
            history: [],
        },
    }));
    setSettings({ readable: true, customUrl: ANTHROPIC_BASE });
    result = await adapter.writeCustomSourceKey(DIRS, 'agw_gateway_key_1');
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'relay_mode');
    assert.equal(store.api_key_custom.some((entry) => entry.value === 'agw_gateway_key_1' && entry.active), true,
        'rejected write must not append active gateway key');

    // settings 不可读拒绝写网关 key。
    store.apercus_gateway = storeEnvelope(envelopeRecord());
    setSettings({ readable: false });
    result = await adapter.writeCustomSourceKey(DIRS, 'agw_gateway_key_1');
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'settings_unreadable');

    // 非网关 URL 拒绝。
    setSettings({ readable: true, customUrl: 'https://third-party.example/v1' });
    result = await adapter.writeCustomSourceKey(DIRS, 'agw_gateway_key_1');
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'custom_target_mismatch');

    // retryCustomSync：relay 模式不写网关 key，清理意外残留的网关 key 条目。
    const relay = credential('N');
    store.apercus_gateway = storeEnvelope(envelopeRecord({
        relayOwnership: {
            baseUrl: ANTHROPIC_BASE,
            face: 'anthropic',
            active: sha256(relay),
            pending: null,
            history: [],
        },
    }));
    store.api_key_custom = customEntries(
        { id: 1, value: relay, active: true },
        { id: 2, value: 'agw_gateway_key_1', active: false },
    );
    setSettings({ readable: true, customUrl: ANTHROPIC_BASE });
    const sync = await adapter.retryCustomSync(DIRS);
    assert.deepEqual(sync, { pending: false, synced: false });
    assert.deepEqual(store.api_key_custom.map((entry) => entry.value), [relay]);
});

test('classifyCustomPreState distinguishes empty, plugin-owned and nonplugin entries', async () => {
    const relay = credential('O');
    const record = envelopeRecord({
        customKeys: ['agw_old'],
        relayOwnership: {
            baseUrl: ANTHROPIC_BASE,
            face: 'anthropic',
            active: sha256(relay),
            pending: null,
            history: [],
        },
    });
    const store = { apercus_gateway: storeEnvelope(record) };
    const { Manager } = makeManager(store);
    const { adapter } = makeAdapter(Manager);
    assert.equal((await adapter.classifyCustomPreState(DIRS, record)).state, 'empty');

    store.api_key_custom = customEntries(
        { id: 1, value: 'agw_old', active: false },
        { id: 2, value: relay, active: true },
    );
    assert.equal((await adapter.classifyCustomPreState(DIRS, record)).state, 'plugin');

    store.api_key_custom = customEntries({ id: 1, value: 'user-owned', active: true });
    assert.equal((await adapter.classifyCustomPreState(DIRS, record)).state, 'nonplugin');

    assert.equal((await adapter.inspectRelayActive(DIRS, sha256(relay))).consistent, false);
});

test('settings-store reads object/array roots strictly and clearCustomUrlIfMatch preserves unrelated fields', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'apercus-settings-'));
    const dirs = { root };
    try {
        // 文件缺失 → 不可读。
        assert.equal((await readSettingsState(dirs)).readable, false);

        const full = {
            unrelated: { keep: true },
            oai_settings: {
                custom_url: ANTHROPIC_BASE,
                custom_model: 'model-b',
                custom_prompt_post_processing: 'NONE',
                custom_include_body: '',
                custom_exclude_body: [],
                custom_include_headers: {},
                temperature: 0.7,
            },
        };
        await fs.writeFile(path.join(root, 'settings.json'), JSON.stringify(full), 'utf8');
        const state = await readSettingsState(dirs);
        assert.equal(state.readable, true);
        assert.equal(state.customUrl, ANTHROPIC_BASE);
        assert.equal(state.customModel, 'model-b');
        assert.equal(state.postProcessingNone, true);
        assert.equal(state.customInjectionEmpty, true);

        const cleared = await clearCustomUrlIfMatch(dirs, [ANTHROPIC_BASE]);
        assert.deepEqual(cleared, { ok: true, changed: true, matched: true, readable: true });
        const written = JSON.parse(await fs.readFile(path.join(root, 'settings.json'), 'utf8'));
        assert.equal(written.oai_settings.custom_url, '');
        assert.equal(written.oai_settings.custom_model, 'model-b');
        assert.equal(written.oai_settings.temperature, 0.7);
        assert.deepEqual(written.unrelated, { keep: true });

        // POSIX 权限位在原子写后保持（0600 不得被 umask 放宽）。
        if (process.platform !== 'win32') {
            const file = path.join(root, 'settings.json');
            await fs.chmod(file, 0o600);
            await fs.writeFile(file, JSON.stringify(full), 'utf8');
            await fs.chmod(file, 0o600);
            const again = await clearCustomUrlIfMatch(dirs, [ANTHROPIC_BASE]);
            assert.equal(again.ok, true);
            const stat = await fs.stat(file);
            assert.equal(stat.mode & 0o777, 0o600);
        }

        // 非精确匹配不写文件。
        await fs.writeFile(path.join(root, 'settings.json'), JSON.stringify(full), 'utf8');
        const noMatch = await clearCustomUrlIfMatch(dirs, [RESPONSES_BASE]);
        assert.deepEqual(noMatch, { ok: true, changed: false, matched: false, readable: true });
        assert.equal(JSON.parse(await fs.readFile(path.join(root, 'settings.json'), 'utf8')).oai_settings.custom_url, ANTHROPIC_BASE);

        // 顶层数组可读（custom_url 视为空串）；损坏/基本类型不可读。
        await fs.writeFile(path.join(root, 'settings.json'), '[]', 'utf8');
        assert.equal((await readSettingsState(dirs)).readable, true);
        assert.equal((await readSettingsState(dirs)).customUrl, '');
        assert.equal((await clearCustomUrlIfMatch(dirs, [ANTHROPIC_BASE])).readable, true);

        await fs.writeFile(path.join(root, 'settings.json'), 'null', 'utf8');
        assert.equal((await readSettingsState(dirs)).readable, false);
        await fs.writeFile(path.join(root, 'settings.json'), '{bad', 'utf8');
        assert.equal((await readSettingsState(dirs)).readable, false);

        // 自定义注入/后处理状态。
        await fs.writeFile(path.join(root, 'settings.json'), JSON.stringify({
            oai_settings: {
                custom_url: ANTHROPIC_BASE,
                custom_include_body: '{"x":1}',
                custom_prompt_post_processing: 'MERGE',
            },
        }), 'utf8');
        const blocked = await readSettingsState(dirs);
        assert.equal(blocked.customInjectionEmpty, false);
        assert.equal(blocked.postProcessingNone, false);
    } finally {
        await fs.rm(root, { recursive: true, force: true });
    }
});

test('relay ownership and credential writes persist and supersede attempt_id tokens', async () => {
    const store = { apercus_gateway: storeEnvelope(envelopeRecord()) };
    const { Manager } = makeManager(store);
    const { adapter } = makeAdapter(Manager);

    let result = await adapter.prepareRelayOwnership(DIRS, {
        face: 'responses',
        targetBaseUrl: RESPONSES_BASE,
        expectedLoginCredential: 'cred_login_1',
        attemptId: 'attempt_A-1',
    });
    assert.equal(result.ok, true);
    assert.equal(parseBindingRecord(store.apercus_gateway).attemptId, 'attempt_A-1');
    assert.equal((await adapter.prepareRelayOwnership(DIRS, {
        face: 'responses', targetBaseUrl: RESPONSES_BASE, attemptId: 'bad token',
    })).reason, 'invalid_attempt');

    const fresh = credential('E');
    result = await adapter.writeRelayCredential(DIRS, {
        rawCredential: fresh,
        face: 'responses',
        targetBaseUrl: RESPONSES_BASE,
        expectedLoginCredential: 'cred_login_1',
        requirePending: true,
        attemptId: 'attempt_A-1',
    });
    assert.equal(result.ok, true);
    assert.equal(parseBindingRecord(store.apercus_gateway).attemptId, 'attempt_A-1');

    // 无 attemptId 的写入保留当前令牌；显式传入新令牌则替换。
    result = await adapter.writeRelayCredential(DIRS, {
        rawCredential: credential('F'),
        face: 'responses',
        targetBaseUrl: RESPONSES_BASE,
        expectedLoginCredential: 'cred_login_1',
    });
    assert.equal(result.ok, true);
    assert.equal(parseBindingRecord(store.apercus_gateway).attemptId, 'attempt_A-1');
    assert.equal((await adapter.writeRelayCredential(DIRS, {
        rawCredential: credential('G'),
        face: 'responses',
        targetBaseUrl: RESPONSES_BASE,
        attemptId: 'bad token',
    })).reason, 'invalid_attempt');

    // 取消 pending-only 接入会换成新的服务端令牌，旧 attempt 不再匹配。
    store.apercus_gateway = storeEnvelope(envelopeRecord({
        attemptId: 'pending_attempt_A',
        relayOwnership: {
            baseUrl: RESPONSES_BASE,
            face: 'responses',
            active: sha256(credential('E')),
            pending: {
                targetBaseUrl: ANTHROPIC_BASE,
                face: 'anthropic',
                newFingerprint: null,
            },
            history: [],
        },
    }));
    result = await adapter.clearRelayPendingOwnership(DIRS, 'cred_login_1');
    assert.equal(result.ok, true);
    const cleared = parseBindingRecord(store.apercus_gateway);
    assert.equal(cleared.relayOwnership.pending, null);
    assert.equal(cleared.relayOwnership.active, sha256(credential('E')));
    assert.match(cleared.attemptId, /^[A-Za-z0-9_-]{22}$/);
    assert.notEqual(cleared.attemptId, 'pending_attempt_A');
});

test('recordReleasedAttempt persists durable tombstones and preserves the envelope', async () => {
    const store = { apercus_gateway: storeEnvelope(envelopeRecord({
        attemptId: 'attempt_A-1',
        releasedAttempts: ['attempt_old'],
        relayOwnership: {
            baseUrl: RESPONSES_BASE,
            face: 'responses',
            active: sha256(credential('E')),
            pending: null,
            history: [],
        },
    })) };
    const { Manager } = makeManager(store);
    const { adapter } = makeAdapter(Manager);

    let result = await adapter.recordReleasedAttempt(DIRS, 'attempt_B-2');
    assert.equal(result.ok, true);
    assert.equal(result.persisted, true);
    let parsed = parseBindingRecord(store.apercus_gateway);
    assert.deepEqual(parsed.releasedAttempts, ['attempt_old', 'attempt_B-2']);
    assert.equal(parsed.attemptId, 'attempt_A-1');
    assert.equal(parsed.loginCredential, 'cred_login_1');
    assert.equal(parsed.key, 'agw_gateway_key_1');
    assert.equal(parsed.relayOwnership.active, sha256(credential('E')));

    // 重复记录幂等，不再重写 secret。
    const writesBefore = store.apercus_gateway;
    result = await adapter.recordReleasedAttempt(DIRS, 'attempt_B-2');
    assert.equal(result.ok, true);
    assert.equal(result.persisted, true);
    assert.equal(store.apercus_gateway, writesBefore);

    result = await adapter.recordReleasedAttempt(DIRS, 'bad token');
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'invalid_attempt');

    // 无信封时返回 persisted:false，不凭空创建信封。
    const emptyStore = {};
    const empty = makeManager(emptyStore);
    const emptyAdapter = makeAdapter(empty.Manager);
    result = await emptyAdapter.adapter.recordReleasedAttempt(DIRS, 'attempt_C-3');
    assert.equal(result.ok, true);
    assert.equal(result.persisted, false);
    assert.equal(Object.hasOwn(emptyStore, 'apercus_gateway'), false);
});

test('clearRelayPendingOwnership records released attempt atomically only when pending is cleared', async () => {
    const activeFp = sha256(credential('E'));
    const newFp = sha256(credential('N'));
    const pending = {
        baseUrl: RESPONSES_BASE,
        face: 'responses',
        active: activeFp,
        pending: { targetBaseUrl: ANTHROPIC_BASE, face: 'anthropic', newFingerprint: null },
        history: [],
    };
    const store = {
        apercus_gateway: storeEnvelope(envelopeRecord({
            attemptId: 'attempt_pending_A',
            releasedAttempts: ['attempt_old'],
            relayOwnership: pending,
        })),
    };
    const { Manager } = makeManager(store);
    const { adapter } = makeAdapter(Manager);

    let result = await adapter.clearRelayPendingOwnership(DIRS, 'cred_login_1', 'attempt_pending_A');
    assert.equal(result.ok, true);
    assert.equal(result.cleared, true);
    let parsed = parseBindingRecord(store.apercus_gateway);
    assert.equal(parsed.relayOwnership.pending, null);
    assert.equal(parsed.relayOwnership.active, activeFp);
    assert.deepEqual(parsed.releasedAttempts, ['attempt_old', 'attempt_pending_A']);
    assert.match(parsed.attemptId, /^[A-Za-z0-9_-]{22}$/);
    assert.notEqual(parsed.attemptId, 'attempt_pending_A');

    // pending 已有 new_fingerprint：拒绝清理且不写墓碑/不轮换令牌。
    store.apercus_gateway = storeEnvelope(envelopeRecord({
        attemptId: 'attempt_pending_B',
        releasedAttempts: ['attempt_old'],
        relayOwnership: {
            ...pending,
            pending: { targetBaseUrl: ANTHROPIC_BASE, face: 'anthropic', newFingerprint: newFp },
        },
    }));
    const before = store.apercus_gateway;
    result = await adapter.clearRelayPendingOwnership(DIRS, 'cred_login_1', 'attempt_pending_B');
    assert.deepEqual(result, { ok: false, reason: 'pending_has_credential' });
    assert.equal(store.apercus_gateway, before);

    // 无 pending：返回 cleared:false，不写墓碑/不轮换令牌。
    store.apercus_gateway = storeEnvelope(envelopeRecord({
        attemptId: 'attempt_pending_C',
        releasedAttempts: ['attempt_old'],
        relayOwnership: { ...pending, pending: null },
    }));
    const beforeNoPending = store.apercus_gateway;
    result = await adapter.clearRelayPendingOwnership(DIRS, 'cred_login_1', 'attempt_pending_C');
    assert.deepEqual(result, { ok: true, cleared: false });
    assert.equal(store.apercus_gateway, beforeNoPending);

    // 非法 releasedAttemptId fail-closed，不触碰存储。
    result = await adapter.clearRelayPendingOwnership(DIRS, 'cred_login_1', 'bad token');
    assert.deepEqual(result, { ok: false, reason: 'invalid_attempt' });
    assert.equal(store.apercus_gateway, beforeNoPending);
});

test('writeRelayCredential classifies pre-write read failures as non-partial', async () => {
    const store = {
        apercus_gateway: storeEnvelope(envelopeRecord({
            relayOwnership: {
                baseUrl: null,
                face: null,
                active: null,
                pending: { targetBaseUrl: RESPONSES_BASE, face: 'responses', newFingerprint: null },
                history: [],
            },
        })),
        api_key_custom: customEntries({ id: 1, value: 'user-owned-secret', active: true }),
    };
    const { Manager, events } = makeManager(store, {
        readError: (name) => name === 'apercus_gateway',
    });
    const adapter = makeAdapter(Manager).adapter;
    const result = await adapter.writeRelayCredential(DIRS, {
        rawCredential: credential('E'),
        face: 'responses',
        targetBaseUrl: RESPONSES_BASE,
        expectedLoginCredential: 'cred_login_1',
        requirePending: true,
    });
    assert.deepEqual(result, { ok: false, reason: 'store_failed', partial: false });
    assert.equal(events.writes.length, 0);
});

test('cleanupPluginArtifacts honors shouldStop before destructive writes and preserves ownership', async () => {
    const relay = credential('S');
    const gatewayKey = 'agw_gateway_key_1';
    const makeStore = () => ({
        apercus_gateway: storeEnvelope(envelopeRecord({
            customKeys: [gatewayKey],
            relayOwnership: {
                baseUrl: ANTHROPIC_BASE,
                face: 'anthropic',
                active: sha256(relay),
                pending: null,
                history: [],
            },
        })),
        api_key_custom: customEntries(
            { id: 1, value: gatewayKey, active: false },
            { id: 2, value: relay, active: true },
        ),
    });

    const entryStore = makeStore();
    const entryManager = makeManager(entryStore);
    const entryAdapter = makeAdapter(entryManager.Manager);
    const entryRecord = parseBindingRecord(entryStore.apercus_gateway);
    const entryResult = await entryAdapter.adapter.cleanupPluginArtifacts(DIRS, entryRecord, {
        clearUrl: true,
        clearOwnership: true,
        shouldStop: () => true,
    });
    assert.equal(entryResult.ok, false);
    assert.equal(entryResult.reason, 'stopped');
    assert.equal(entryResult.ownershipCleared, false);
    assert.equal(entryAdapter.clearCalls.length, 0, 'stopped before settings clear');
    assert.equal(entryManager.events.writes.length, 0);
    assert.equal(entryManager.events.deletes.length, 0);
    assert.equal(entryStore.api_key_custom.length, 2);
    assert.notEqual(parseBindingRecord(entryStore.apercus_gateway).relayOwnership, null);

    // 清理完 Custom 条目后、清归属前收到停止信号：保留归属供下次启动重试。
    const midStore = makeStore();
    const midManager = makeManager(midStore);
    const midAdapter = makeAdapter(midManager.Manager);
    const midRecord = parseBindingRecord(midStore.apercus_gateway);
    let checks = 0;
    const midResult = await midAdapter.adapter.cleanupPluginArtifacts(DIRS, midRecord, {
        clearUrl: true,
        clearOwnership: true,
        shouldStop: () => {
            checks += 1;
            return checks >= 5;
        },
    });
    assert.equal(midResult.ok, false);
    assert.equal(midResult.reason, 'stopped');
    assert.equal(midResult.ownershipCleared, false);
    assert.equal(midStore.api_key_custom, undefined, 'plugin custom entries already cleared');
    assert.equal(midManager.events.writes.length, 0, 'ownership envelope must not be rewritten after stop');
    assert.notEqual(parseBindingRecord(midStore.apercus_gateway).relayOwnership, null);
});

test('writeRelayCredential honors shouldStop before and between secret writes', async () => {
    const oldRelay = credential('A');
    const fresh = credential('T');
    const makeStore = () => ({
        apercus_gateway: storeEnvelope(envelopeRecord({
            relayOwnership: {
                baseUrl: ANTHROPIC_BASE,
                face: 'anthropic',
                active: sha256(oldRelay),
                pending: { targetBaseUrl: RESPONSES_BASE, face: 'responses', newFingerprint: null },
                history: [],
            },
        })),
        api_key_custom: customEntries({ id: 1, value: oldRelay, active: true }),
    });

    // 进入时已停止：完全不写。
    const entryStore = makeStore();
    const entryManager = makeManager(entryStore);
    const entryAdapter = makeAdapter(entryManager.Manager).adapter;
    const entryResult = await entryAdapter.writeRelayCredential(DIRS, {
        rawCredential: fresh,
        face: 'responses',
        targetBaseUrl: RESPONSES_BASE,
        expectedLoginCredential: 'cred_login_1',
        requirePending: true,
        shouldStop: () => true,
    });
    assert.deepEqual(entryResult, { ok: false, reason: 'stopped', partial: false });
    assert.equal(entryManager.events.writes.length, 0);
    assert.equal(entryStore.api_key_custom.some((entry) => entry.value === fresh), false);

    // pending 信封写入后停止：不得再写 api_key_custom 新凭据。
    let stopAfterEnvelope = false;
    const envelopeStore = makeStore();
    const envelopeManager = makeManager(envelopeStore, {
        writeError: (name) => {
            if (name === 'apercus_gateway') stopAfterEnvelope = true;
            return false;
        },
    });
    const envelopeAdapter = makeAdapter(envelopeManager.Manager).adapter;
    const envelopeResult = await envelopeAdapter.writeRelayCredential(DIRS, {
        rawCredential: fresh,
        face: 'responses',
        targetBaseUrl: RESPONSES_BASE,
        expectedLoginCredential: 'cred_login_1',
        requirePending: true,
        shouldStop: () => stopAfterEnvelope,
    });
    assert.deepEqual(envelopeResult, { ok: false, reason: 'stopped', partial: false });
    assert.equal(envelopeManager.events.writes.length, 1);
    assert.equal(envelopeManager.events.writes[0].name, 'apercus_gateway');
    assert.equal(envelopeStore.api_key_custom.some((entry) => entry.value === fresh), false);
    assert.equal(parseBindingRecord(envelopeStore.apercus_gateway).relayOwnership.pending.newFingerprint,
        sha256(fresh));

    // api_key_custom 写入后停止：不得再写最终 active 归属。
    let stopAfterCustom = false;
    const customStore = makeStore();
    const customManager = makeManager(customStore, {
        writeError: (name) => {
            if (name === 'api_key_custom') stopAfterCustom = true;
            return false;
        },
    });
    const customAdapter = makeAdapter(customManager.Manager).adapter;
    const customResult = await customAdapter.writeRelayCredential(DIRS, {
        rawCredential: fresh,
        face: 'responses',
        targetBaseUrl: RESPONSES_BASE,
        expectedLoginCredential: 'cred_login_1',
        requirePending: true,
        shouldStop: () => stopAfterCustom,
    });
    assert.deepEqual(customResult, { ok: false, reason: 'stopped', partial: true });
    assert.equal(customManager.events.writes.length, 2);
    assert.equal(customManager.events.writes[1].name, 'api_key_custom');
    assert.equal(customStore.api_key_custom.some((entry) => entry.value === fresh), true);
    const ownership = parseBindingRecord(customStore.apercus_gateway).relayOwnership;
    assert.equal(ownership.active, sha256(oldRelay), 'final active ownership must not be written after stop');
    assert.equal(ownership.pending.newFingerprint, sha256(fresh));
});

test('clearRelayPendingOwnership honors shouldStop before writing after a paused read', async () => {
    const oldRelay = credential('A');
    const store = {
        apercus_gateway: storeEnvelope(envelopeRecord({
            relayOwnership: {
                baseUrl: ANTHROPIC_BASE,
                face: 'anthropic',
                active: sha256(oldRelay),
                pending: { targetBaseUrl: RESPONSES_BASE, face: 'responses', newFingerprint: null },
                history: [],
            },
        })),
        api_key_custom: customEntries({ id: 1, value: oldRelay, active: true }),
    };
    let releaseRead;
    const gate = new Promise((resolve) => { releaseRead = resolve; });
    let startedResolve;
    const started = new Promise((resolve) => { startedResolve = resolve; });
    class PausingManager {
        constructor() {}
        async readSecret(name) {
            if (name === 'apercus_gateway') {
                startedResolve();
                await gate;
            }
            return store[name];
        }
        async writeSecret() {
            throw new Error('write must not happen after stop');
        }
    }
    const adapter = makeAdapter(PausingManager).adapter;
    let stopped = false;
    const running = adapter.clearRelayPendingOwnership(
        DIRS, 'cred_login_1', undefined, { shouldStop: () => stopped },
    );
    await started;
    stopped = true;
    releaseRead();
    const result = await running;
    assert.deepEqual(result, { ok: false, reason: 'stopped' });
    assert.equal(parseBindingRecord(store.apercus_gateway).relayOwnership.pending.targetBaseUrl,
        RESPONSES_BASE);
});

test('settings-store clearCustomUrlIfMatch preserves unrelated numeric literals and formatting', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'apercus-settings-precision-'));
    const dirs = { root };
    try {
        const raw = [
            '{',
            '  "unrelated_id": 9007199254740993,',
            '  "big_exp": 1e400,',
            '  "small_exp": 1e-400,',
            '  "escaped": "line\\nquote \\" end",',
            '  "oai_settings": {',
            `    "custom_url": "${ANTHROPIC_BASE}",`,
            '    "custom_model": "model-b",',
            '    "nested": {"n": 9007199254740995}',
            '  }',
            '}',
            '',
        ].join('\n');
        await fs.writeFile(path.join(root, 'settings.json'), raw, 'utf8');
        const result = await clearCustomUrlIfMatch(dirs, [ANTHROPIC_BASE]);
        assert.deepEqual(result, { ok: true, changed: true, matched: true, readable: true });
        const after = await fs.readFile(path.join(root, 'settings.json'), 'utf8');
        assert.equal(after, raw.replace(`"${ANTHROPIC_BASE}"`, '""'),
            'only the custom_url value may change; numbers/formatting/escapes stay byte-identical');

        const topRaw = `{"id":9007199254740993,"custom_url":"${RESPONSES_BASE}","custom_model":"m"}`;
        await fs.writeFile(path.join(root, 'settings.json'), topRaw, 'utf8');
        const topResult = await clearCustomUrlIfMatch(dirs, [RESPONSES_BASE]);
        assert.deepEqual(topResult, { ok: true, changed: true, matched: true, readable: true });
        const topAfter = await fs.readFile(path.join(root, 'settings.json'), 'utf8');
        assert.equal(topAfter, topRaw.replace(`"${RESPONSES_BASE}"`, '""'));
    } finally {
        await fs.rm(root, { recursive: true, force: true });
    }
});
