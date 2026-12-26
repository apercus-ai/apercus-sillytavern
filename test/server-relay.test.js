'use strict';

// 三协议发送 core 路由行为：/status.relay、/apply-model prepare/chat fail-closed、
// /relay-sync 幂等/轮换/失败映射、/release-custom-key 无条件撤销、logout/失效撤销。

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const { createCore } = require('../server/core.js');
const {
    RELAY_ORIGIN,
    RELAY_BASE_BY_FACE,
    GATEWAY_CUSTOM_BASE_URL,
} = require('../server/relay-config.js');

const RESPONSES_BASE = RELAY_BASE_BY_FACE.responses;
const ANTHROPIC_BASE = RELAY_BASE_BY_FACE.anthropic;

function sha256(value) {
    return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

function makeRes() {
    const headers = {};
    return {
        statusCode: 200,
        headers,
        body: '',
        setHeader(name, value) { headers[name.toLowerCase()] = value; },
        end(value) { this.body = value || ''; },
    };
}

async function call(handler, req) {
    const res = makeRes();
    await handler(req, res);
    return {
        statusCode: res.statusCode,
        headers: res.headers,
        body: res.body,
        json: () => JSON.parse(res.body),
    };
}

function getReq(path, overrides) {
    const extra = overrides || {};
    return {
        method: 'GET',
        url: `/api/plugins/apercus-gateway${path}`,
        headers: { host: 'localhost:8000', ...(extra.headers || {}) },
        user: 'user' in extra ? extra.user : { directories: { root: extra.root || '/u/alice' } },
    };
}

function postReq(path, body, overrides) {
    const extra = overrides || {};
    return {
        method: 'POST',
        url: `/api/plugins/apercus-gateway${path}`,
        headers: { host: 'localhost:8000', origin: 'http://localhost:8000', ...(extra.headers || {}) },
        user: 'user' in extra ? extra.user : { directories: { root: extra.root || '/u/alice' } },
        body: 'body' in extra ? extra.body : body,
    };
}

function baseRecord(overrides = {}) {
    return {
        loginCredential: 'cred_login_1',
        key: 'agw_gateway_key_1',
        username: 'alice',
        customKeys: [],
        authGeneration: 'gen-1',
        attemptId: '',
        relayOwnership: null,
        ...overrides,
    };
}

function baseSettings(overrides = {}) {
    return {
        readable: true,
        customUrl: '',
        customModel: 'model-b',
        postProcessingNone: true,
        customInjectionEmpty: true,
        ...overrides,
    };
}

function buildRelayCore(options = {}) {
    const initialRecord = options.record === undefined ? baseRecord() : options.record;
    const initialActive = initialRecord && initialRecord.relayOwnership
        ? initialRecord.relayOwnership.active
        : null;
    const state = {
        record: initialRecord,
        settings: options.settings || baseSettings(),
        preState: options.preState || { ok: true, state: 'empty' },
        listening: options.listening !== false,
        faces: options.faces || ['responses'],
        origin: options.origin || RELAY_ORIGIN,
        mappingFp: options.mappingFp === undefined ? null : options.mappingFp,
        mappingAuthGeneration: options.mappingAuthGeneration !== undefined
            ? options.mappingAuthGeneration
            : ((initialRecord && initialRecord.authGeneration) || ''),
        mappingInfoOverride: options.mappingInfoOverride || null,
        writeBindingApply: options.writeBindingApply === true,
        backfillGeneration: options.backfillGeneration || null,
        secretFp: options.secretFp !== undefined
            ? options.secretFp
            : (initialActive || null),
        activateOk: options.activateOk !== false,
        models: options.models || [
            { name: 'model-b', protocol_faces: ['responses'] },
            { name: 'model-a', protocol_faces: ['chat'] },
            { name: 'model-c', protocol_faces: ['anthropic'] },
            { name: 'model-multi', protocol_faces: ['chat', 'responses'] },
        ],
        modelsUnauthorized: options.modelsUnauthorized === true,
        fetchModelsThrows: options.fetchModelsThrows === true,
        modelsDeferred: options.modelsDeferred || null,
        modelsStarted: null,
        inspectDeferred: options.inspectDeferred || null,
        inspectStarted: null,
        prepareResult: options.prepareResult,
        prepareDeferred: options.prepareDeferred || null,
        prepareStarted: null,
        classifyHook: options.classifyHook || null,
        writeRelayResult: options.writeRelayResult,
        writeRelayDeferred: options.writeRelayDeferred || null,
        writeRelayStarted: null,
        releaseResult: options.releaseResult,
        inspectResult: options.inspectResult,
        cleanupResult: options.cleanupResult,
        writeCustomResult: options.writeCustomResult,
        customWriterDeferred: options.customWriterDeferred,
        customWriterStarted: options.customWriterStarted || null,
        writeBindingResult: options.writeBindingResult,
        writeBindingHook: options.writeBindingHook || null,
        readBindingHook: options.readBindingHook || null,
        recordReleasedFail: options.recordReleasedFail === true,
        clearPendingResult: options.clearPendingResult,
        clearPendingHook: options.clearPendingHook || null,
        pollConnect: options.pollConnect,
        clock: 1000,
    };
    const calls = {
        models: [],
        prepare: [],
        writeRelay: [],
        classify: [],
        cleanup: [],
        release: [],
        inspect: [],
        clearPending: [],
        recordReleased: [],
        activate: [],
        activateByHash: [],
        backfill: [],
        revoke: [],
        revokeOptions: [],
        writeCustom: [],
        clearCustom: [],
        writeBinding: 0,
        clearBinding: 0,
        logout: [],
        refreshKey: 0,
        retryCustomSync: 0,
    };
    const gatewayClient = {
        async startConnect() { return { requestRef: 'r', pollingSecret: 's', authorizeUrl: 'https://gateway.apercus.ai/a', expiresAt: 'x' }; },
        async pollConnect() {
            return state.pollConnect ? state.pollConnect() : { status: 'pending' };
        },
        async logout(credential) { calls.logout.push(credential); return { status: 'logged_out' }; },
        async fetchMe(credential) { return { username: 'alice' }; },
        async fetchKeys() { return { keys: [] }; },
        async fetchMeKey() {
            if (state.fetchMeKeyUnauthorized) {
                const error = new Error('unauthorized');
                error.unauthorized = true;
                throw error;
            }
            return { key: state.fetchMeKeyKey, username: 'alice' };
        },
        async fetchModels(credential) {
            calls.models.push(credential);
            if (state.modelsStarted) state.modelsStarted();
            if (state.modelsDeferred) await state.modelsDeferred;
            if (state.modelsUnauthorized) {
                const error = new Error('unauthorized');
                error.unauthorized = true;
                throw error;
            }
            if (state.fetchModelsThrows) throw new Error('upstream down');
            return { items: state.models.map((item) => ({ ...item })) };
        },
        async fetchBalance() { return null; },
        async fetchModelHealth() { return { items: [] }; },
    };
    const relayRuntime = {
        isListening: () => state.listening,
        getUsableFaces: () => state.faces.slice(),
        getOrigin: () => state.origin,
        baseUrlForFace: (face) => RELAY_BASE_BY_FACE[face] || null,
        activate(params) {
            calls.activate.push(params);
            if (!state.activateOk) return false;
            state.mappingFp = sha256(params.rawCredential);
            state.mappingAuthGeneration = params.authGeneration || '';
            state.secretFp = state.mappingFp;
            return true;
        },
        activateByHash(params) {
            calls.activateByHash.push(params);
            if (!state.mappingFp || state.mappingFp !== params.tokenHash) return false;
            state.mappingAuthGeneration = params.authGeneration || '';
            return true;
        },
        revokeRoot(root, options) {
            calls.revoke.push(root);
            calls.revokeOptions.push(options || null);
            state.mappingFp = null;
        },
        getMappingFingerprint() {
            return state.mappingFp;
        },
        getMappingInfo() {
            if (state.mappingInfoOverride) return state.mappingInfoOverride;
            if (!state.mappingFp) return null;
            const ownership = state.record && state.record.relayOwnership;
            return {
                tokenHash: state.mappingFp,
                face: ownership ? ownership.face : null,
                baseUrl: ownership ? ownership.baseUrl : null,
                loginCredential: state.record ? state.record.loginCredential : null,
                authGeneration: state.mappingAuthGeneration,
            };
        },
    };
    const core = createCore({
        readBinding: async (directories) => {
            if (typeof state.readBindingHook === 'function') {
                await state.readBindingHook(directories);
            }
            return state.record ? { ...state.record } : null;
        },
        writeBinding: async (directories, record) => {
            calls.writeBinding += 1;
            if (typeof state.writeBindingHook === 'function') state.writeBindingHook(directories, record);
            if (state.writeBindingResult !== undefined) return state.writeBindingResult;
            if (state.writeBindingApply) {
                state.record = {
                    ...state.record,
                    loginCredential: record.loginCredential,
                    key: record.key,
                    username: record.username,
                    authGeneration: 'gen-written',
                    attemptId: '',
                    relayOwnership: null,
                };
            }
            return true;
        },
        backfillAuthGeneration: state.backfillGeneration
            ? async (directories, credential) => {
                calls.backfill.push(credential);
                if (state.record && state.record.loginCredential === credential
                    && state.record.authGeneration === '') {
                    state.record = { ...state.record, authGeneration: state.backfillGeneration };
                    return state.backfillGeneration;
                }
                return state.record ? (state.record.authGeneration || '') : '';
            }
            : undefined,
        clearBinding: async () => {
            calls.clearBinding += 1;
            if (typeof state.clearBindingHook === 'function') {
                return state.clearBindingHook();
            }
            state.record = null;
            return true;
        },
        refreshKey: async (directories, key, username, refreshOptions) => {
            calls.refreshKey += 1;
            if (typeof state.refreshKeyHook === 'function') {
                return state.refreshKeyHook(directories, key, username, refreshOptions);
            }
            if (state.refreshKeyResult !== undefined) return state.refreshKeyResult;
            return true;
        },
        retryCustomSync: async (directories) => {
            calls.retryCustomSync += 1;
            if (typeof state.retryCustomSyncHook === 'function') {
                return state.retryCustomSyncHook(directories);
            }
            return { pending: false, synced: false };
        },
        writeCustomSourceKey: async (directories, key, writerOptions) => {
            calls.writeCustom.push({ directories, key, options: writerOptions });
            if (state.customWriterStarted) state.customWriterStarted();
            if (state.customWriterDeferred) await state.customWriterDeferred.promise;
            const result = state.writeCustomResult === undefined
                ? { ok: true, conflict: false, customWritten: true, envelopeWritten: false }
                : state.writeCustomResult;
            if (result && result.ok === true && writerOptions
                && writerOptions.attemptId !== undefined) {
                state.record = { ...state.record, attemptId: writerOptions.attemptId };
            }
            return result;
        },
        clearCustomSourceKey: async (directories, keys) => {
            calls.clearCustom.push({ directories, keys });
            return { ok: true, cleared: true };
        },
        hasCustomSourceEntries: async () => ({ known: true, present: false }),
        readSettingsState: async () => state.settings,
        prepareRelayOwnership: async (directories, opts) => {
            calls.prepare.push({ directories, opts });
            if (state.prepareResult) return state.prepareResult;
            const existing = state.record.relayOwnership;
            state.record = {
                ...state.record,
                attemptId: opts.attemptId === undefined ? state.record.attemptId : opts.attemptId,
                relayOwnership: {
                    baseUrl: existing ? existing.baseUrl : null,
                    face: existing ? existing.face : null,
                    active: existing ? existing.active : null,
                    pending: { targetBaseUrl: opts.targetBaseUrl, face: opts.face, newFingerprint: null },
                    history: existing ? existing.history.slice() : [],
                },
            };
            if (state.prepareStarted) state.prepareStarted();
            if (state.prepareDeferred) await state.prepareDeferred;
            return { ok: true, ownership: state.record.relayOwnership };
        },
        writeRelayCredential: async (directories, opts) => {
            calls.writeRelay.push({ directories, opts });
            if (state.writeRelayStarted) state.writeRelayStarted();
            if (state.writeRelayDeferred) await state.writeRelayDeferred;
            if (state.writeRelayResult) return state.writeRelayResult;
            const fp = sha256(opts.rawCredential);
            const existing = state.record.relayOwnership;
            const history = [];
            if (existing && existing.active) history.push(existing.active);
            for (const item of existing ? existing.history || [] : []) {
                if (!history.includes(item)) history.push(item);
            }
            state.record = {
                ...state.record,
                attemptId: opts.attemptId === undefined ? state.record.attemptId : opts.attemptId,
                relayOwnership: {
                    baseUrl: opts.targetBaseUrl,
                    face: opts.face,
                    active: fp,
                    pending: null,
                    history,
                },
            };
            state.secretFp = fp;
            return { ok: true, record: { ...state.record }, ownership: state.record.relayOwnership };
        },
        classifyCustomPreState: async () => {
            calls.classify.push(true);
            if (typeof state.classifyHook === 'function') await state.classifyHook();
            return state.preState;
        },
        cleanupPluginArtifacts: async (directories, record, opts) => {
            calls.cleanup.push({ directories, record, opts });
            if (state.cleanupResult) return state.cleanupResult;
            state.record = { ...state.record, relayOwnership: null };
            state.secretFp = null;
            return { ok: true, ownershipCleared: true };
        },
        releasePluginArtifacts: async (directories) => {
            calls.release.push({ directories });
            if (state.releaseResult) return state.releaseResult;
            if (state.record) state.record = { ...state.record, relayOwnership: null };
            state.secretFp = null;
            return { status: 'cleared', cleared: true };
        },
        inspectRelayActive: async (directories, fingerprint) => {
            calls.inspect.push(fingerprint);
            if (state.inspectStarted) state.inspectStarted();
            if (state.inspectDeferred) await state.inspectDeferred;
            if (state.inspectResult) return state.inspectResult;
            return { ok: true, consistent: state.secretFp === fingerprint };
        },
        clearRelayPendingOwnership: async (directories, expectedLoginCredential, releasedAttemptId) => {
            calls.clearPending.push({ directories, expectedLoginCredential, releasedAttemptId });
            if (typeof state.clearPendingHook === 'function') {
                return state.clearPendingHook(directories, expectedLoginCredential, releasedAttemptId);
            }
            if (state.clearPendingResult) return state.clearPendingResult;
            const existing = state.record && state.record.relayOwnership;
            if (!existing || !existing.pending) return { ok: true, cleared: false };
            if (existing.pending.newFingerprint !== null) {
                return { ok: false, reason: 'pending_has_credential' };
            }
            if (typeof expectedLoginCredential === 'string'
                && state.record.loginCredential !== expectedLoginCredential) {
                return { ok: false, reason: 'conflict' };
            }
            const list = Array.isArray(state.record.releasedAttempts)
                ? state.record.releasedAttempts.slice()
                : [];
            if (typeof releasedAttemptId === 'string' && !list.includes(releasedAttemptId)) {
                list.push(releasedAttemptId);
            }
            state.record = {
                ...state.record,
                attemptId: crypto.randomBytes(16).toString('base64url'),
                releasedAttempts: list.slice(-32),
                relayOwnership: existing.active
                    ? { ...existing, pending: null }
                    : null,
            };
            return { ok: true, cleared: true };
        },
        recordReleasedAttempt: async (directories, attemptId) => {
            calls.recordReleased.push(attemptId);
            if (state.recordReleasedFail) return { ok: false, reason: 'store_failed' };
            if (!state.record) return { ok: true, persisted: false };
            const list = Array.isArray(state.record.releasedAttempts)
                ? state.record.releasedAttempts.slice()
                : [];
            if (!list.includes(attemptId)) list.push(attemptId);
            state.record = {
                ...state.record,
                releasedAttempts: list.slice(-32),
            };
            return { ok: true, persisted: true };
        },
        relayRuntime,
        gatewayClient,
        now: () => state.clock,
        fetchImpl: async () => ({ status: 200, body: new ReadableStream({ start(controller) { controller.close(); } }) }),
        applyModelRateLimitPerMinute: options.applyModelRateLimitPerMinute || 1000,
        relaySyncRateLimitPerMinute: options.relaySyncRateLimitPerMinute || 1000,
        releaseRateLimitPerMinute: 1000,
        startupReady: options.startupReady,
        startupRoots: options.startupRoots,
    });
    return { core, state, calls };
}

test('GET /status exposes relay capabilities without credentials and stays independent of protocols', async () => {
    const h = buildRelayCore({
        record: baseRecord({
            relayOwnership: {
                baseUrl: RESPONSES_BASE,
                face: 'responses',
                active: sha256('A'.repeat(43)),
                pending: null,
                history: [],
            },
        }),
        settings: baseSettings({ customUrl: RESPONSES_BASE }),
        mappingFp: sha256('A'.repeat(43)),
        secretFp: sha256('A'.repeat(43)),
    });
    let result = await call(h.core.handlers.status, getReq('/status'));
    assert.equal(result.statusCode, 200);
    const body = result.json();
    assert.equal(body.state, 'authorized');
    assert.deepEqual(body.protocols, { chat: false, anthropic: false, responses: false });
    assert.deepEqual(body.relay, { base_url: RELAY_ORIGIN, faces: ['responses'], listening: true });
    assert.equal(result.body.includes('cred_login_1'), false);
    assert.equal(result.body.includes('agw_gateway_key_1'), false);
    assert.equal(result.body.includes(sha256('A'.repeat(43))), false);

    h.state.listening = false;
    result = await call(h.core.handlers.status, getReq('/status'));
    assert.deepEqual(result.json().relay, { base_url: RELAY_ORIGIN, faces: [], listening: false });

    h.state.listening = true;
    h.state.faces = ['anthropic'];
    result = await call(h.core.handlers.status, getReq('/status'));
    assert.deepEqual(result.json().relay.faces, ['anthropic']);
});

test('invalid relay settings clear /status relay faces and other plugin routes revoke the mapping', async () => {
    const active = sha256('A'.repeat(43));
    const record = baseRecord({
        relayOwnership: {
            baseUrl: RESPONSES_BASE,
            face: 'responses',
            active,
            pending: null,
            history: [],
        },
    });
    const h = buildRelayCore({
        record,
        settings: baseSettings({ customUrl: RESPONSES_BASE, customInjectionEmpty: false }),
    });
    h.state.mappingFp = active;
    let result = await call(h.core.handlers.status, getReq('/status'));
    assert.deepEqual(result.json().relay.faces, []);
    assert.ok(h.calls.revoke.length >= 1);

    const h2 = buildRelayCore({
        record,
        settings: baseSettings({ customUrl: 'https://third-party.example/v1' }),
    });
    h2.state.mappingFp = active;
    result = await call(h2.core.handlers.keys, getReq('/keys'));
    assert.equal(result.statusCode, 200);
    assert.ok(h2.calls.revoke.length >= 1, 'query route revokes stale relay mapping');
});

test('POST /apply-model prepare readback uncertainty maps to custom_source_write_partial', async () => {
    const h = buildRelayCore({
        prepareResult: { ok: false, reason: 'readback_failed', partial: true },
    });
    const result = await call(h.core.handlers.applyModel, postReq('/apply-model', {
        model: 'model-b',
        switchSource: false,
    }));
    assert.equal(result.statusCode, 502);
    assert.equal(result.json().error.code, 'custom_source_write_partial');
});

test('GET /status revokes relay mapping when settings leave relay target, become unreadable or mapping drifts', async () => {
    const active = sha256('A'.repeat(43));
    const record = baseRecord({
        relayOwnership: {
            baseUrl: RESPONSES_BASE,
            face: 'responses',
            active,
            pending: null,
            history: [],
        },
    });
    const h = buildRelayCore({ record, settings: baseSettings({ customUrl: 'https://third-party.example/v1' }) });
    await call(h.core.handlers.status, getReq('/status'));
    assert.equal(h.calls.revoke.includes('/u/alice'), true);

    // 上一次清理已按归属清掉 relay_ownership/凭据；后续阶段重新布置记录。
    h.state.record = record;
    h.state.secretFp = active;
    h.calls.revoke.length = 0;
    h.state.settings = { readable: false };
    await call(h.core.handlers.status, getReq('/status'));
    assert.equal(h.calls.revoke.includes('/u/alice'), true);

    h.state.record = record;
    h.state.secretFp = active;
    h.calls.revoke.length = 0;
    h.state.settings = baseSettings({ customUrl: RESPONSES_BASE });
    h.state.mappingFp = 'f'.repeat(64);
    await call(h.core.handlers.status, getReq('/status'));
    assert.equal(h.calls.revoke.includes('/u/alice'), true);

    // URL 匹配且 mapping 指纹一致时不撤销。
    h.state.record = record;
    h.state.secretFp = active;
    h.calls.revoke.length = 0;
    h.state.mappingFp = active;
    await call(h.core.handlers.status, getReq('/status'));
    assert.equal(h.calls.revoke.includes('/u/alice'), false);
});

test('GET /status cleans plugin relay artifacts when settings leave the relay target', async () => {
    const active = sha256('A'.repeat(43));
    const record = baseRecord({
        relayOwnership: {
            baseUrl: RESPONSES_BASE,
            face: 'responses',
            active,
            pending: null,
            history: [],
        },
    });
    const h = buildRelayCore({
        record,
        settings: baseSettings({ customUrl: 'https://third-party.example/v1' }),
        mappingFp: active,
        secretFp: active,
    });
    const result = await call(h.core.handlers.status, getReq('/status'));
    assert.equal(result.statusCode, 200);
    assert.equal(h.calls.revoke.includes('/u/alice'), true);
    assert.equal(h.calls.cleanup.length, 1);
    assert.equal(h.calls.cleanup[0].opts.clearUrl, true);
    assert.equal(h.calls.cleanup[0].opts.clearOwnership, true);
    assert.equal(h.state.secretFp, null);
    assert.equal(h.state.record.relayOwnership, null);

    const unreadable = buildRelayCore({
        record: baseRecord({
            relayOwnership: {
                baseUrl: RESPONSES_BASE,
                face: 'responses',
                active,
                pending: null,
                history: [],
            },
        }),
        settings: { readable: false },
        mappingFp: active,
        secretFp: active,
    });
    await call(unreadable.core.handlers.status, getReq('/status'));
    assert.equal(unreadable.calls.cleanup.length, 1);
    assert.equal(unreadable.calls.cleanup[0].opts.clearUrl, true);
    assert.equal(unreadable.calls.cleanup[0].opts.clearOwnership, true);
    assert.equal(unreadable.state.secretFp, null);
    assert.equal(unreadable.state.record.relayOwnership, null);
});

test('GET /status revokes old active mapping when settings URL points at a pending target', async () => {
    const active = sha256('A'.repeat(43));
    const h = buildRelayCore({
        record: baseRecord({
            relayOwnership: {
                baseUrl: RESPONSES_BASE,
                face: 'responses',
                active,
                pending: { targetBaseUrl: ANTHROPIC_BASE, face: 'anthropic', newFingerprint: null },
                history: [],
            },
        }),
        settings: baseSettings({ customUrl: ANTHROPIC_BASE }),
        mappingFp: active,
        secretFp: active,
        faces: ['anthropic', 'responses'],
    });
    const result = await call(h.core.handlers.status, getReq('/status'));
    assert.equal(result.statusCode, 200);
    assert.equal(h.calls.revoke.includes('/u/alice'), true,
        'old active mapping must not stay usable after URL moved to pending target');
    assert.equal(h.state.mappingFp, null);
});

test('runtime reconcile preserves a committed same-face pending credential for retry', async () => {
    const active = sha256('A'.repeat(43));
    const pendingFp = sha256('P'.repeat(43));
    const h = buildRelayCore({
        record: baseRecord({
            attemptId: 'attempt_R',
            relayOwnership: {
                baseUrl: RESPONSES_BASE,
                face: 'responses',
                active,
                pending: {
                    targetBaseUrl: RESPONSES_BASE,
                    face: 'responses',
                    newFingerprint: pendingFp,
                },
                history: [],
            },
        }),
        settings: baseSettings({ customUrl: RESPONSES_BASE, customModel: 'model-b' }),
        mappingFp: active,
        secretFp: pendingFp,
        faces: ['responses'],
    });
    let res = await call(h.core.handlers.status, getReq('/status'));
    assert.equal(res.statusCode, 200);
    assert.equal(h.calls.cleanup.length, 0,
        'committed pending must not be cleaned as old-active drift');
    assert.equal(h.state.mappingFp, null, 'old active runtime mapping must be revoked');
    assert.equal(h.state.secretFp, pendingFp);
    assert.equal(h.state.record.relayOwnership.pending.newFingerprint, pendingFp);

    res = await call(h.core.handlers.relaySync, postReq(
        '/relay-sync', JSON.stringify({ attempt_id: 'attempt_R' }),
    ));
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { status: 'synced', face: 'responses', base_url: RESPONSES_BASE });
    assert.equal(h.calls.writeRelay.length, 1);
    assert.equal(h.calls.writeRelay[0].opts.requirePending, true);
    assert.equal(h.calls.writeRelay[0].opts.attemptId, 'attempt_R');
    assert.equal(h.state.record.relayOwnership.pending, null);
    assert.equal(
        h.state.record.relayOwnership.active,
        sha256(h.calls.writeRelay[0].opts.rawCredential),
    );
});

test('parsed request bodies without a verifiable raw size are rejected for 1 KiB routes', async () => {
    const active = sha256('A'.repeat(43));
    const h = buildRelayCore({
        record: baseRecord({
            relayOwnership: {
                baseUrl: RESPONSES_BASE,
                face: 'responses',
                active,
                pending: null,
                history: [],
            },
        }),
        settings: baseSettings({ customUrl: RESPONSES_BASE, customModel: 'model-b' }),
        mappingFp: active,
        secretFp: active,
        faces: ['responses'],
    });
    let res = await call(h.core.handlers.relaySync, postReq('/relay-sync', undefined, {
        body: {},
        headers: { 'transfer-encoding': 'chunked' },
    }));
    assert.equal(res.statusCode, 422);
    assert.equal(res.json().error.code, 'invalid_request');
    assert.equal(h.calls.writeRelay.length, 0);
    assert.equal(h.calls.revoke.length, 0);

    res = await call(h.core.handlers.releaseCustomKey, postReq('/release-custom-key', undefined, {
        body: {},
        headers: { 'transfer-encoding': 'chunked' },
    }));
    assert.equal(res.statusCode, 422);
    assert.equal(res.json().error.code, 'invalid_request');
    assert.equal(h.calls.release.length, 0);
    assert.equal(h.calls.revoke.length, 0);

    res = await call(h.core.handlers.relaySync, postReq('/relay-sync', undefined, {
        body: {},
        headers: { 'content-length': '2' },
    }));
    assert.equal(res.statusCode, 200);

    const rawReq = postReq('/relay-sync', undefined, {
        body: {},
        headers: { 'content-length': '2' },
    });
    rawReq.rawBody = `${' '.repeat(2048)}{}`;
    res = await call(h.core.handlers.relaySync, rawReq);
    assert.equal(res.statusCode, 422);
    assert.equal(res.json().error.code, 'invalid_request');
});

test('GET /status fails closed and cleans up when Custom secret postcondition drifts at runtime', async () => {
    const active = sha256('A'.repeat(43));
    const record = baseRecord({
        relayOwnership: {
            baseUrl: RESPONSES_BASE,
            face: 'responses',
            active,
            pending: null,
            history: [],
        },
    });
    const h = buildRelayCore({
        record,
        settings: baseSettings({ customUrl: RESPONSES_BASE }),
        mappingFp: active,
        secretFp: null,
        preState: { ok: true, state: 'nonplugin' },
    });
    const result = await call(h.core.handlers.status, getReq('/status'));
    assert.equal(result.statusCode, 200);
    assert.deepEqual(result.json().relay.faces, []);
    assert.equal(h.calls.revoke.includes('/u/alice'), true);
    assert.equal(h.calls.cleanup.length >= 1, true);
    assert.equal(h.calls.cleanup[0].opts.clearUrl, true);
    assert.equal(h.calls.cleanup[0].opts.clearOwnership, true);
});

test('failed rebind write revokes the old relay mapping before writeBinding returns', async () => {
    const active = sha256('A'.repeat(43));
    const record = baseRecord({
        relayOwnership: {
            baseUrl: RESPONSES_BASE,
            face: 'responses',
            active,
            pending: null,
            history: [],
        },
    });
    const h = buildRelayCore({
        record,
        settings: baseSettings({ customUrl: RESPONSES_BASE }),
        mappingFp: active,
        secretFp: active,
        writeBindingResult: false,
        pollConnect: () => ({
            status: 'approved',
            connect: { loginCredential: 'cred_new', key: 'agw_new', username: 'bob' },
        }),
    });
    const started = await call(h.core.handlers.connect, postReq('/connect', '{}'));
    assert.equal(started.statusCode, 200);
    h.state.clock += 6000;
    const pending = await call(h.core.handlers.connectStatus, {
        method: 'GET',
        url: '/api/plugins/apercus-gateway/connect/status',
        headers: { host: 'localhost:8000', 'sec-fetch-site': 'same-origin' },
        user: { directories: { root: '/u/alice' } },
    });
    assert.equal(pending.statusCode, 200);
    assert.equal(pending.json().status, 'pending');
    assert.equal(h.calls.writeBinding, 1);
    assert.equal(h.calls.revoke.includes('/u/alice'), true);
    assert.equal(h.calls.revokeOptions.some((opts) => opts && opts.preserveMint === true), true,
        'writeBinding temporary revocation must preserve mint eligibility');
    assert.equal(h.state.mappingFp, null, 'old relay credential must not stay usable');
});

test('POST /apply-model non-chat only prepares server-evaluated pending and writes no Custom secret', async () => {
    const h = buildRelayCore({
        settings: baseSettings({ customUrl: '' }),
        faces: ['responses'],
    });
    const result = await call(h.core.handlers.applyModel, postReq('/apply-model', {
        model: 'model-b',
        switchSource: false,
    }));
    assert.equal(result.statusCode, 200);
    const { attempt_id: attemptId, ...prepared } = result.json();
    assert.match(attemptId, /^[A-Za-z0-9_-]{22}$/);
    assert.deepEqual(prepared, {
        status: 'prepared',
        model: 'model-b',
        face: 'responses',
        base_url: RESPONSES_BASE,
        settings_snapshot: { custom_url: '', custom_model: 'model-b' },
    });
    assert.equal(h.calls.prepare.length, 1);
    assert.equal(h.calls.prepare[0].opts.face, 'responses');
    assert.equal(h.calls.prepare[0].opts.targetBaseUrl, RESPONSES_BASE);
    assert.equal(h.calls.prepare[0].opts.expectedLoginCredential, 'cred_login_1');
    assert.equal(h.calls.prepare[0].opts.attemptId, attemptId);
    assert.equal(h.state.record.attemptId, attemptId);
    assert.equal(h.calls.writeCustom.length, 0);
    assert.equal(result.body.includes('agw_gateway_key_1'), false);
    assert.equal(result.body.includes('cred_login_1'), false);
});

test('POST /apply-model non-chat accepts a client attempt_id and rejects malformed values', async () => {
    const h = buildRelayCore({
        settings: baseSettings({ customUrl: '' }),
        faces: ['responses'],
    });
    const result = await call(h.core.handlers.applyModel, postReq('/apply-model', {
        model: 'model-b',
        switchSource: false,
        attempt_id: 'client_attempt_A-1',
    }));
    assert.equal(result.statusCode, 200);
    assert.equal(result.json().attempt_id, 'client_attempt_A-1');
    assert.equal(h.calls.prepare.length, 1);
    assert.equal(h.calls.prepare[0].opts.attemptId, 'client_attempt_A-1');
    assert.equal(h.state.record.attemptId, 'client_attempt_A-1');

    for (const attemptId of ['', 'bad token', 7, 'a'.repeat(129)]) {
        const h2 = buildRelayCore({
            settings: baseSettings({ customUrl: '' }),
            faces: ['responses'],
        });
        const bad = await call(h2.core.handlers.applyModel, postReq('/apply-model', {
            model: 'model-b',
            switchSource: false,
            attempt_id: attemptId,
        }));
        assert.equal(bad.statusCode, 422);
        assert.equal(bad.json().error.code, 'invalid_request');
        assert.equal(h2.calls.prepare.length, 0);
    }
});

test('POST /apply-model non-chat rejects unverified/unmounted faces, bad settings, nonplugin prestate and old pending', async () => {
    // responses 不在 runtime 可用面（未验证/未挂载）→ 422，不写 pending。
    let h = buildRelayCore({ faces: ['anthropic'] });
    let res = await call(h.core.handlers.applyModel, postReq('/apply-model', { model: 'model-b', switchSource: false }));
    assert.equal(res.statusCode, 422);
    assert.equal(res.json().error.code, 'invalid_request');
    assert.equal(h.calls.prepare.length, 0);

    // 中继未绑定 → 503 relay_unavailable。
    h = buildRelayCore({ listening: false });
    res = await call(h.core.handlers.applyModel, postReq('/apply-model', { model: 'model-b', switchSource: false }));
    assert.equal(res.statusCode, 503);
    assert.equal(res.json().error.code, 'relay_unavailable');
    assert.equal(h.calls.prepare.length, 0);

    // settings 不可读 / 自定义注入 / 后处理启用 → 422。
    for (const settings of [
        { readable: false },
        baseSettings({ customInjectionEmpty: false }),
        baseSettings({ postProcessingNone: false }),
        baseSettings({ customUrl: 'https://third-party.example/v1' }),
    ]) {
        h = buildRelayCore({ settings });
        res = await call(h.core.handlers.applyModel, postReq('/apply-model', { model: 'model-b', switchSource: false }));
        assert.equal(res.statusCode, 422, JSON.stringify(settings));
        assert.equal(h.calls.prepare.length, 0);
    }

    // 第三方/非插件 api_key_custom 条目 → 422。
    h = buildRelayCore({ preState: { ok: true, state: 'nonplugin' } });
    res = await call(h.core.handlers.applyModel, postReq('/apply-model', { model: 'model-b', switchSource: false }));
    assert.equal(res.statusCode, 422);
    assert.equal(h.calls.prepare.length, 0);

    // 已写凭据的旧 pending（有 new_fingerprint）未清 → 422，不擅自清除。
    h = buildRelayCore({
        record: baseRecord({
            relayOwnership: {
                baseUrl: null,
                face: null,
                active: null,
                pending: {
                    targetBaseUrl: RESPONSES_BASE,
                    face: 'responses',
                    newFingerprint: sha256('A'.repeat(43)),
                },
                history: [],
            },
        }),
    });
    res = await call(h.core.handlers.applyModel, postReq('/apply-model', { model: 'model-b', switchSource: false }));
    assert.equal(res.statusCode, 422);
    assert.equal(h.calls.prepare.length, 0);
    assert.equal(h.calls.clearPending.length, 0);

    // 已持久化的 prepare-only pending（URL 已指向目标）等待 /relay-sync → 422。
    h = buildRelayCore({
        record: baseRecord({
            relayOwnership: {
                baseUrl: null,
                face: null,
                active: null,
                pending: { targetBaseUrl: RESPONSES_BASE, face: 'responses', newFingerprint: null },
                history: [],
            },
        }),
        settings: baseSettings({ customUrl: RESPONSES_BASE }),
    });
    res = await call(h.core.handlers.applyModel, postReq('/apply-model', { model: 'model-b', switchSource: false }));
    assert.equal(res.statusCode, 422);
    assert.equal(h.calls.prepare.length, 0);
    assert.equal(h.calls.clearPending.length, 0);

    // 请求方提供 face/url 字段不生效：严格 body 白名单直接拒绝。
    h = buildRelayCore();
    res = await call(h.core.handlers.applyModel, postReq('/apply-model', {
        model: 'model-b',
        switchSource: false,
        face: 'anthropic',
        base_url: ANTHROPIC_BASE,
    }));
    assert.equal(res.statusCode, 422);
    assert.equal(h.calls.prepare.length, 0);

    // 模型查询失败/401 fail-closed。
    h = buildRelayCore({ fetchModelsThrows: true });
    res = await call(h.core.handlers.applyModel, postReq('/apply-model', { model: 'model-b', switchSource: false }));
    assert.equal(res.statusCode, 502);
    assert.equal(h.calls.prepare.length, 0);
    h = buildRelayCore({ modelsUnauthorized: true });
    res = await call(h.core.handlers.applyModel, postReq('/apply-model', { model: 'model-b', switchSource: false }));
    assert.equal(res.statusCode, 409);
    assert.equal(res.json().error.message.includes('登录已失效'), true);
});

test('POST /apply-model non-chat recovers stale prepare-only pending when URL no longer points at target', async () => {
    const h = buildRelayCore({
        record: baseRecord({
            relayOwnership: {
                baseUrl: null,
                face: null,
                active: null,
                pending: { targetBaseUrl: RESPONSES_BASE, face: 'responses', newFingerprint: null },
                history: [],
            },
        }),
        settings: baseSettings({ customUrl: GATEWAY_CUSTOM_BASE_URL }),
        faces: ['responses'],
    });
    const res = await call(h.core.handlers.applyModel, postReq('/apply-model', {
        model: 'model-b',
        switchSource: false,
    }));
    assert.equal(res.statusCode, 200);
    const { attempt_id: attemptId, ...prepared } = res.json();
    assert.match(attemptId, /^[A-Za-z0-9_-]{22}$/);
    assert.deepEqual(prepared, {
        status: 'prepared',
        model: 'model-b',
        face: 'responses',
        base_url: RESPONSES_BASE,
        settings_snapshot: { custom_url: GATEWAY_CUSTOM_BASE_URL, custom_model: 'model-b' },
    });
    assert.equal(h.calls.clearPending.length, 1);
    assert.equal(h.calls.clearPending[0].expectedLoginCredential, 'cred_login_1');
    assert.equal(h.calls.prepare.length, 1);
    assert.equal(h.calls.writeCustom.length, 0);
});

test('POST /apply-model does not clear a fresh prepare-only pending during the persist window', async () => {
    const h = buildRelayCore({
        record: baseRecord(),
        settings: baseSettings({ customUrl: GATEWAY_CUSTOM_BASE_URL }),
        faces: ['responses'],
    });
    let res = await call(h.core.handlers.applyModel, postReq('/apply-model', {
        model: 'model-b',
        switchSource: false,
    }));
    assert.equal(res.statusCode, 200);
    assert.equal(h.calls.prepare.length, 1);

    // 另一标签在第一个标签保存 settings 前再次 prepare：窗口内不得清 pending。
    res = await call(h.core.handlers.applyModel, postReq('/apply-model', {
        model: 'model-b',
        switchSource: false,
    }));
    assert.equal(res.statusCode, 422);
    assert.equal(h.calls.clearPending.length, 0);
    assert.equal(h.calls.prepare.length, 1);

    // 超过 stale 窗口后重试才允许清理并重新 prepare。
    h.state.clock += 61 * 1000;
    res = await call(h.core.handlers.applyModel, postReq('/apply-model', {
        model: 'model-b',
        switchSource: false,
    }));
    assert.equal(res.statusCode, 200);
    assert.equal(h.calls.clearPending.length, 1);
    assert.equal(h.calls.prepare.length, 2);
});

test('POST /apply-model chat registers a client attempt_id for release fencing', async () => {
    const h = buildRelayCore({
        settings: baseSettings({ customUrl: GATEWAY_CUSTOM_BASE_URL }),
        faces: ['responses'],
    });
    let res = await call(h.core.handlers.applyModel, postReq('/apply-model', {
        model: 'model-multi',
        switchSource: false,
        attempt_id: 'chat_attempt_A-1',
    }));
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { status: 'applied', model: 'model-multi' });
    assert.equal(h.calls.writeCustom[0].options.attemptId, 'chat_attempt_A-1');
    assert.equal(h.state.record.attemptId, 'chat_attempt_A-1');
    h.calls.release.length = 0;
    h.calls.revoke.length = 0;

    res = await call(h.core.handlers.releaseCustomKey, postReq(
        '/release-custom-key',
        JSON.stringify({ attempt_id: 'stale_attempt' }),
    ));
    assert.deepEqual(res.json(), { cleared: false, reason: 'superseded' });
    assert.equal(h.calls.release.length, 0);

    res = await call(h.core.handlers.releaseCustomKey, postReq(
        '/release-custom-key',
        JSON.stringify({ attempt_id: 'chat_attempt_A-1' }),
    ));
    assert.deepEqual(res.json(), { cleared: true });
    assert.equal(h.calls.release.length, 1);
});

test('POST /apply-model chat requires readable gateway mode, cleans relay ownership, and keeps chat priority', async () => {
    // 多面模型优先 chat；settings 可读且 URL=网关 base → 写网关 key。
    let h = buildRelayCore({
        settings: baseSettings({ customUrl: GATEWAY_CUSTOM_BASE_URL }),
        faces: ['responses'],
    });
    let res = await call(h.core.handlers.applyModel, postReq('/apply-model', { model: 'model-multi', switchSource: false }));
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { status: 'applied', model: 'model-multi' });
    assert.equal(h.calls.writeCustom.length, 1);
    assert.equal(h.calls.writeCustom[0].key, 'agw_gateway_key_1');
    assert.equal(h.calls.prepare.length, 0);

    // settings 不可读 / 非网关 URL → fail-closed，不写 key。
    for (const settings of [
        { readable: false },
        baseSettings({ customUrl: RESPONSES_BASE }),
        baseSettings({ customUrl: 'https://third-party.example/v1' }),
        baseSettings({ customUrl: '' }),
    ]) {
        h = buildRelayCore({ settings });
        res = await call(h.core.handlers.applyModel, postReq('/apply-model', { model: 'model-a', switchSource: false }));
        assert.equal(res.statusCode, 422, JSON.stringify(settings));
        assert.equal(h.calls.writeCustom.length, 0);
    }

    // 从 relay 模式切回 chat：先清理 relay 条目/归属并撤销映射，再写网关 key。
    h = buildRelayCore({
        record: baseRecord({
            relayOwnership: {
                baseUrl: RESPONSES_BASE,
                face: 'responses',
                active: sha256('A'.repeat(43)),
                pending: null,
                history: [],
            },
        }),
        settings: baseSettings({ customUrl: GATEWAY_CUSTOM_BASE_URL }),
        faces: ['responses'],
    });
    res = await call(h.core.handlers.applyModel, postReq('/apply-model', { model: 'model-a', switchSource: false }));
    assert.equal(res.statusCode, 200);
    assert.equal(h.calls.cleanup.length, 1);
    assert.equal(h.calls.cleanup[0].opts.clearUrl, false);
    assert.equal(h.calls.cleanup[0].opts.clearOwnership, true);
    assert.equal(h.calls.revoke.includes('/u/alice'), true);
    assert.equal(h.calls.writeCustom.length, 1);
});

test('chat apply revalidates settings after writing key and removes it on third-party drift', async () => {
    let releaseWrite;
    const gate = { promise: new Promise((resolve) => { releaseWrite = resolve; }) };
    let startedResolve;
    const started = new Promise((resolve) => { startedResolve = resolve; });
    const h = buildRelayCore({
        settings: baseSettings({ customUrl: GATEWAY_CUSTOM_BASE_URL, customModel: 'model-a' }),
        customWriterDeferred: gate,
        customWriterStarted: startedResolve,
    });
    const pending = call(h.core.handlers.applyModel, postReq('/apply-model', {
        model: 'model-a',
        switchSource: false,
        attempt_id: 'chat_drift_attempt',
    }));
    await started;
    h.state.settings = baseSettings({
        customUrl: 'https://third-party.example/v1',
        customModel: 'model-a',
    });
    releaseWrite();
    const res = await pending;
    assert.equal(res.statusCode, 422);
    const error = res.json().error;
    assert.equal(error.code, 'invalid_request');
    assert.equal(error.settings_changed, true);
    assert.equal(error.current_custom_url, 'https://third-party.example/v1');
    assert.equal(error.current_custom_model, 'model-a');
    assert.equal(h.calls.writeCustom.length, 1);
    assert.equal(h.calls.cleanup.length, 1, 'drifted chat write must remove the just-written plugin key');
    assert.equal(h.calls.cleanup[0].opts.clearUrl, false);
    assert.equal(h.calls.cleanup[0].opts.clearOwnership, true);
    assert.equal(h.state.secretFp, null);
});

test('chat apply target mismatch reports settings_changed with safe disk snapshot', async () => {
    const h = buildRelayCore({
        settings: baseSettings({
            customUrl: 'https://third-party.example/v1',
            customModel: 'model-other',
        }),
    });
    const res = await call(h.core.handlers.applyModel, postReq('/apply-model', {
        model: 'model-a',
        switchSource: false,
    }));
    assert.equal(res.statusCode, 422);
    const error = res.json().error;
    assert.equal(error.code, 'invalid_request');
    assert.equal(error.settings_changed, true);
    assert.equal(error.current_custom_url, 'https://third-party.example/v1');
    assert.equal(error.current_custom_model, 'model-other');
    assert.equal(h.calls.writeCustom.length, 0);
});

test('released pre-restart attempt_id is tombstoned and rejects a stalled apply', async () => {
    const h = buildRelayCore({
        record: baseRecord({ attemptId: 'stalled_attempt_X-1' }),
        settings: baseSettings({ customUrl: '', customModel: 'model-b' }),
        faces: ['responses'],
    });
    const release = await call(h.core.handlers.releaseCustomKey, postReq(
        '/release-custom-key',
        JSON.stringify({ attempt_id: 'stalled_attempt_X-1', auth_generation: 'gen-1' }),
    ));
    assert.equal(release.statusCode, 200);
    assert.deepEqual(release.json(), { cleared: true });

    const stalled = await call(h.core.handlers.applyModel, postReq('/apply-model', {
        model: 'model-b',
        switchSource: false,
        attempt_id: 'stalled_attempt_X-1',
    }));
    assert.equal(stalled.statusCode, 409);
    assert.equal(stalled.json().error.code, 'not_connected');
    assert.equal(stalled.json().error.binding_changed, true);
    assert.equal(h.calls.prepare.length, 0, 'released attempt must not write pending');

    const fresh = await call(h.core.handlers.applyModel, postReq('/apply-model', {
        model: 'model-b',
        switchSource: false,
        attempt_id: 'fresh_attempt_Y-1',
    }));
    assert.equal(fresh.statusCode, 200);
    assert.equal(h.calls.prepare.length, 1);
});

test('release of a non-current attempt tombstones it before a delayed apply can write', async () => {
    const h = buildRelayCore({
        settings: baseSettings({ customUrl: '', customModel: 'model-b' }),
        faces: ['responses'],
    });
    const prepared = await call(h.core.handlers.applyModel, postReq('/apply-model', {
        model: 'model-b',
        switchSource: false,
        attempt_id: 'attempt_A',
    }));
    assert.equal(prepared.statusCode, 200);
    assert.equal(prepared.json().status, 'prepared');
    assert.equal(h.state.record.attemptId, 'attempt_A');
    const preparesAfterA = h.calls.prepare.length;

    // 取消的不是当前接入（当前为 A）：按 superseded 跳过，但仍必须记墓碑。
    let res = await call(h.core.handlers.releaseCustomKey, postReq(
        '/release-custom-key',
        JSON.stringify({ attempt_id: 'attempt_B' }),
    ));
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { cleared: false, reason: 'superseded' });
    assert.equal(h.calls.prepare.length, preparesAfterA);

    // 迟到的 B 接入不得凭“未登记当前接入”绕过释放栅栏写入 pending/key。
    res = await call(h.core.handlers.applyModel, postReq('/apply-model', {
        model: 'model-b',
        switchSource: false,
        attempt_id: 'attempt_B',
    }));
    assert.equal(res.statusCode, 409);
    assert.equal(res.json().error.code, 'not_connected');
    assert.equal(res.json().error.binding_changed, true);
    assert.equal(h.calls.prepare.length, preparesAfterA, 'tombstoned attempt must not prepare');
    assert.equal(h.state.record.attemptId, 'attempt_A');
    assert.equal(h.state.record.relayOwnership.pending.face, 'responses');
});

test('failed non-chat prepare rolls back the in-memory attempt token', async () => {
    const h = buildRelayCore({
        settings: baseSettings({ customUrl: '', customModel: 'model-b' }),
        faces: ['responses'],
    });
    let res = await call(h.core.handlers.applyModel, postReq('/apply-model', {
        model: 'model-b', switchSource: false, attempt_id: 'attempt_A',
    }));
    assert.equal(res.statusCode, 200);
    assert.equal(h.state.record.attemptId, 'attempt_A');
    // 清掉 A 留下的 pending，使 B 能走到 prepare 失败分支（保留 A 的当前令牌）。
    h.state.record = { ...h.state.record, relayOwnership: null };

    h.state.prepareResult = { ok: false, reason: 'store_failed', partial: false };
    res = await call(h.core.handlers.applyModel, postReq('/apply-model', {
        model: 'model-b', switchSource: false, attempt_id: 'attempt_B',
    }));
    assert.equal(res.statusCode, 502);
    assert.equal(res.json().error.code, 'custom_source_write_failed');
    assert.equal(h.state.record.attemptId, 'attempt_A');

    // B 未落盘就失败：内存令牌应回到 A，释放 B 只能按 superseded 跳过，
    // 不能把 A 的当前接入当作 B 清理。
    res = await call(h.core.handlers.releaseCustomKey, postReq(
        '/release-custom-key', JSON.stringify({ attempt_id: 'attempt_B' }),
    ));
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { cleared: false, reason: 'superseded' });
    assert.equal(h.calls.release.length, 0);
    assert.equal(h.state.record.releasedAttempts.includes('attempt_B'), true);

    res = await call(h.core.handlers.releaseCustomKey, postReq(
        '/release-custom-key', JSON.stringify({ attempt_id: 'attempt_A' }),
    ));
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { cleared: true });
    assert.equal(h.calls.release.length, 1);
});

test('release of the durable current attempt is not tombstoned as superseded by a stale in-memory token', async () => {
    const h = buildRelayCore({
        record: baseRecord({ attemptId: 'attempt_A' }),
        settings: baseSettings({ customUrl: GATEWAY_CUSTOM_BASE_URL, customModel: 'model-a' }),
        faces: ['responses'],
    });
    // 让 chat /apply-model 返回结果不确定（写盘状态未知），内存保留令牌 B；
    // 持久化当前接入仍是 A。旧标签页携带 A 调 /release-custom-key 时不得
    // 把 A 写成 superseded 墓碑（否则下一次核对会 fail-closed 清掉有效 key），
    // 应按持久化当前接入继续清理。
    h.state.writeCustomResult = {
        ok: false, conflict: false, known: false, customWritten: null, envelopeWritten: null,
    };
    let res = await call(h.core.handlers.applyModel, postReq('/apply-model', {
        model: 'model-a', switchSource: false, attempt_id: 'attempt_B',
    }));
    assert.equal(res.statusCode, 502);
    assert.equal(res.json().error.code, 'custom_source_write_partial');
    assert.equal(h.state.record.attemptId, 'attempt_A');

    res = await call(h.core.handlers.releaseCustomKey, postReq(
        '/release-custom-key',
        JSON.stringify({ attempt_id: 'attempt_A', auth_generation: 'gen-1' }),
    ));
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { cleared: true });
    assert.equal(h.calls.release.length, 1);
    assert.equal(h.state.record.releasedAttempts.includes('attempt_A'), true);
});

test('fully unwritten failed chat apply rolls back the in-memory attempt token', async () => {
    const h = buildRelayCore({
        record: baseRecord(),
        settings: baseSettings({ customUrl: GATEWAY_CUSTOM_BASE_URL, customModel: 'model-a' }),
        faces: ['responses'],
    });
    let res = await call(h.core.handlers.applyModel, postReq('/apply-model', {
        model: 'model-a', switchSource: false, attempt_id: 'attempt_A',
    }));
    assert.equal(res.statusCode, 200);
    assert.equal(h.state.record.attemptId, 'attempt_A');

    h.state.writeCustomResult = {
        ok: false, conflict: false, known: true, customWritten: false, envelopeWritten: false,
    };
    res = await call(h.core.handlers.applyModel, postReq('/apply-model', {
        model: 'model-a', switchSource: false, attempt_id: 'attempt_B',
    }));
    assert.equal(res.statusCode, 502);
    assert.equal(res.json().error.code, 'custom_source_write_failed');
    assert.equal(h.state.record.attemptId, 'attempt_A');

    // 内存令牌应回到 A：释放 B 只能按 superseded 跳过，释放 A 仍按当前接入清理。
    res = await call(h.core.handlers.releaseCustomKey, postReq(
        '/release-custom-key', JSON.stringify({ attempt_id: 'attempt_B' }),
    ));
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { cleared: false, reason: 'superseded' });
    assert.equal(h.calls.release.length, 0);
    assert.equal(h.state.record.releasedAttempts.includes('attempt_B'), true);

    res = await call(h.core.handlers.releaseCustomKey, postReq(
        '/release-custom-key', JSON.stringify({ attempt_id: 'attempt_A' }),
    ));
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { cleared: true });
    assert.equal(h.calls.release.length, 1);
});

test('stale-token release read failure records an in-memory tombstone for delayed requests', async () => {
    const h = buildRelayCore({
        record: baseRecord({ attemptId: 'attempt_A' }),
        settings: baseSettings({ customUrl: GATEWAY_CUSTOM_BASE_URL, customModel: 'model-a' }),
        faces: ['responses'],
    });
    h.state.writeCustomResult = {
        ok: false, conflict: false, known: false, customWritten: null, envelopeWritten: null,
    };
    let res = await call(h.core.handlers.applyModel, postReq('/apply-model', {
        model: 'model-a', switchSource: false, attempt_id: 'attempt_B',
    }));
    assert.equal(res.statusCode, 502);
    assert.equal(h.state.record.attemptId, 'attempt_A');

    // 释放 A 时持久化读失败：返回 read_failed，但仍须记住 A 已释放。
    h.state.readBindingHook = async () => { throw new Error('store read failed'); };
    res = await call(h.core.handlers.releaseCustomKey, postReq(
        '/release-custom-key', JSON.stringify({ attempt_id: 'attempt_A' }),
    ));
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { cleared: false, reason: 'read_failed' });
    assert.equal(h.calls.release.length, 0);
    h.state.readBindingHook = null;

    // 读盘恢复后，迟到的同 attempt apply/sync 不得再写入或激活。
    const preparesBefore = h.calls.prepare.length;
    res = await call(h.core.handlers.applyModel, postReq('/apply-model', {
        model: 'model-a', switchSource: false, attempt_id: 'attempt_A',
    }));
    assert.equal(res.statusCode, 409);
    assert.equal(res.json().error.code, 'not_connected');
    assert.equal(res.json().error.binding_changed, true);
    assert.equal(h.calls.prepare.length, preparesBefore);

    res = await call(h.core.handlers.relaySync, postReq(
        '/relay-sync', JSON.stringify({ attempt_id: 'attempt_A' }),
    ));
    assert.equal(res.statusCode, 409);
    assert.equal(res.json().error.code, 'not_connected');
    assert.equal(res.json().error.binding_changed, true);
    assert.equal(h.calls.writeRelay.length, 0);
});

test('POST /relay-sync submits pending credential, activates mapping, and never echoes the credential', async () => {
    const h = buildRelayCore({
        record: baseRecord({
            relayOwnership: {
                baseUrl: null,
                face: null,
                active: null,
                pending: { targetBaseUrl: RESPONSES_BASE, face: 'responses', newFingerprint: null },
                history: [],
            },
        }),
        settings: baseSettings({ customUrl: RESPONSES_BASE, customModel: 'model-b' }),
        faces: ['responses'],
    });
    const result = await call(h.core.handlers.relaySync, postReq('/relay-sync', '{}'));
    assert.equal(result.statusCode, 200);
    assert.deepEqual(result.json(), {
        status: 'synced',
        face: 'responses',
        base_url: RESPONSES_BASE,
    });
    assert.equal(h.calls.writeRelay.length, 1);
    const write = h.calls.writeRelay[0].opts;
    assert.equal(write.face, 'responses');
    assert.equal(write.targetBaseUrl, RESPONSES_BASE);
    assert.equal(write.expectedLoginCredential, 'cred_login_1');
    assert.equal(write.requirePending, true);
    assert.match(write.rawCredential, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(result.body.includes(write.rawCredential), false);
    assert.equal(result.body.includes('agw_gateway_key_1'), false);
    assert.equal(h.calls.activate.length, 1);
    assert.equal(h.calls.activate[0].rawCredential, write.rawCredential);
    assert.equal(h.calls.activate[0].face, 'responses');
    assert.equal(h.calls.activate[0].baseUrl, RESPONSES_BASE);
    assert.equal(h.calls.activate[0].loginCredential, 'cred_login_1');
    assert.equal(h.calls.activate[0].authGeneration, 'gen-1');
});

test('POST /relay-sync revokes old mapping before non-idempotent rotation write begins', async () => {
    let startedResolve;
    const started = new Promise((resolve) => { startedResolve = resolve; });
    let releaseWrite;
    const deferred = new Promise((resolve) => { releaseWrite = resolve; });
    const active = sha256('A'.repeat(43));
    const h = buildRelayCore({
        record: baseRecord({
            relayOwnership: {
                baseUrl: RESPONSES_BASE,
                face: 'responses',
                active,
                pending: { targetBaseUrl: RESPONSES_BASE, face: 'responses', newFingerprint: null },
                history: [],
            },
        }),
        settings: baseSettings({ customUrl: RESPONSES_BASE, customModel: 'model-b' }),
        mappingFp: active,
        secretFp: active,
        faces: ['responses'],
        writeRelayDeferred: deferred,
    });
    h.state.writeRelayStarted = startedResolve;
    const syncPromise = call(h.core.handlers.relaySync, postReq('/relay-sync', '{}'));
    await started;
    assert.equal(h.calls.revoke.includes('/u/alice'), true);
    assert.equal(h.state.mappingFp, null, 'old mapping revoked before new credential write completes');
    releaseWrite();
    const res = await syncPromise;
    assert.equal(res.statusCode, 200);
    assert.equal(res.json().status, 'synced');
    assert.equal(h.calls.writeRelay.length, 1);
    assert.equal(h.calls.activate.length, 1);
});

test('POST /relay-sync does not activate a mapping after logout bumps epoch during the write', async () => {
    let startedResolve;
    const started = new Promise((resolve) => { startedResolve = resolve; });
    let releaseWrite;
    const deferred = new Promise((resolve) => { releaseWrite = resolve; });
    const h = buildRelayCore({
        record: baseRecord({
            relayOwnership: {
                baseUrl: null,
                face: null,
                active: null,
                pending: { targetBaseUrl: RESPONSES_BASE, face: 'responses', newFingerprint: null },
                history: [],
            },
        }),
        settings: baseSettings({ customUrl: RESPONSES_BASE, customModel: 'model-b' }),
        faces: ['responses'],
        writeRelayDeferred: deferred,
    });
    h.state.writeRelayStarted = startedResolve;
    const syncPromise = call(h.core.handlers.relaySync, postReq('/relay-sync', '{}'));
    await started;
    const logoutPromise = call(h.core.handlers.logout, postReq('/logout', '{}'));
    await Promise.resolve();
    releaseWrite();
    const [syncResult, logoutResult] = await Promise.all([syncPromise, logoutPromise]);
    assert.equal(syncResult.statusCode, 409);
    assert.equal(syncResult.json().error.code, 'not_connected');
    assert.equal(syncResult.json().error.binding_changed, true);
    assert.equal(syncResult.json().error.current_custom_url, RESPONSES_BASE);
    assert.equal(syncResult.json().error.current_custom_model, 'model-b');
    assert.equal(logoutResult.statusCode, 200);
    assert.equal(h.calls.activate.length, 0);
    assert.equal(h.state.mappingFp, null);
});

test('stale /relay-sync does not revoke a mapping after epoch changes during catalog lookup', async () => {
    let startedResolve;
    const started = new Promise((resolve) => { startedResolve = resolve; });
    let releaseModels;
    const deferred = new Promise((resolve) => { releaseModels = resolve; });
    const h = buildRelayCore({
        record: baseRecord({
            relayOwnership: {
                baseUrl: null,
                face: null,
                active: null,
                pending: { targetBaseUrl: RESPONSES_BASE, face: 'responses', newFingerprint: null },
                history: [],
            },
        }),
        settings: baseSettings({ customUrl: RESPONSES_BASE, customModel: 'model-b' }),
        faces: ['responses'],
        modelsDeferred: deferred,
    });
    h.state.modelsStarted = startedResolve;
    const syncPromise = call(h.core.handlers.relaySync, postReq('/relay-sync', '{}'));
    await started;
    const logoutPromise = call(h.core.handlers.logout, postReq('/logout', '{}'));
    await Promise.resolve();
    const revokesAfterLogout = h.calls.revoke.length;
    releaseModels();
    const [syncRes, logoutRes] = await Promise.all([syncPromise, logoutPromise]);
    assert.equal(syncRes.statusCode, 409);
    assert.equal(syncRes.json().error.code, 'not_connected');
    assert.equal(syncRes.json().error.binding_changed, true);
    assert.equal(logoutRes.statusCode, 200);
    // 捕获后只应再出现 logout 自己在锁内的一次撤销；stale sync 不得再撤销。
    assert.equal(h.calls.revoke.length, revokesAfterLogout + 1,
        'stale sync must not revoke a mapping that belongs to the newer binding');
    assert.equal(h.calls.writeRelay.length, 0);
});

test('POST /relay-sync is idempotent when mapping/envelope/active secret are consistent, otherwise rotates', async () => {
    const active = sha256('A'.repeat(43));
    const record = baseRecord({
        relayOwnership: {
            baseUrl: RESPONSES_BASE,
            face: 'responses',
            active,
            pending: null,
            history: [],
        },
    });
    const settings = baseSettings({ customUrl: RESPONSES_BASE, customModel: 'model-b' });
    let h = buildRelayCore({ record, settings, mappingFp: active });
    let res = await call(h.core.handlers.relaySync, postReq('/relay-sync', '{}'));
    assert.equal(res.statusCode, 200);
    assert.equal(h.calls.writeRelay.length, 0, 'consistent state must not rewrite secret');
    assert.equal(h.calls.activate.length, 0);

    // 内存映射缺失/不一致 → 轮换。
    h = buildRelayCore({ record, settings, mappingFp: null });
    res = await call(h.core.handlers.relaySync, postReq('/relay-sync', '{}'));
    assert.equal(res.statusCode, 200);
    assert.equal(h.calls.writeRelay.length, 1);
    assert.equal(h.calls.writeRelay[0].opts.requirePending, false);
    assert.equal(h.calls.activate.length, 1);

    // inspectRelayActive 不一致（例如 secret 被外部改动）→ 统一复核 fail-closed
    // 撤销并清理，不继续轮换。
    h = buildRelayCore({
        record,
        settings,
        mappingFp: active,
        inspectResult: { ok: true, consistent: false },
    });
    res = await call(h.core.handlers.relaySync, postReq('/relay-sync', '{}'));
    assert.equal(res.statusCode, 422);
    assert.equal(h.calls.writeRelay.length, 0);
    assert.equal(h.calls.cleanup.length >= 1, true);
    assert.equal(h.calls.revoke.includes('/u/alice'), true);

    // 映射指纹相同但身份代际陈旧（同账号重连后）→ 不误判幂等，重新轮换。
    h = buildRelayCore({
        record,
        settings,
        mappingFp: active,
        mappingInfoOverride: {
            tokenHash: active,
            face: 'responses',
            baseUrl: RESPONSES_BASE,
            loginCredential: 'cred_login_1',
            authGeneration: 'stale-generation',
        },
    });
    res = await call(h.core.handlers.relaySync, postReq('/relay-sync', '{}'));
    assert.equal(res.statusCode, 200);
    assert.equal(h.calls.writeRelay.length, 1);
    assert.equal(h.calls.activate.length, 1);
});

test('POST /relay-sync fences attempt-scoped sync and clears persisted attempt token on server rotation', async () => {
    const active = sha256('A'.repeat(43));
    const makePending = (attemptId) => buildRelayCore({
        record: baseRecord({
            attemptId,
            relayOwnership: {
                baseUrl: null,
                face: null,
                active: null,
                pending: { targetBaseUrl: RESPONSES_BASE, face: 'responses', newFingerprint: null },
                history: [],
            },
        }),
        settings: baseSettings({ customUrl: RESPONSES_BASE, customModel: 'model-b' }),
        faces: ['responses'],
    });
    let h = makePending('attempt_A');
    let res = await call(h.core.handlers.relaySync, postReq(
        '/relay-sync', JSON.stringify({ attempt_id: 'attempt_B' }),
    ));
    assert.equal(res.statusCode, 409);
    assert.equal(res.json().error.code, 'not_connected');
    assert.equal(res.json().error.binding_changed, true);
    assert.equal(h.calls.writeRelay.length, 0);
    assert.equal(h.state.record.relayOwnership.pending.targetBaseUrl, RESPONSES_BASE);

    h = makePending('attempt_A');
    res = await call(h.core.handlers.relaySync, postReq('/relay-sync', JSON.stringify({ attempt_id: 'bad token' })));
    assert.equal(res.statusCode, 422);
    assert.equal(h.calls.writeRelay.length, 0);
    assert.equal(h.calls.revoke.length, 0, 'invalid body must not revoke the active mapping');

    res = await call(h.core.handlers.relaySync, postReq(
        '/relay-sync', JSON.stringify({ attempt_id: 'attempt_A' }),
    ));
    assert.equal(res.statusCode, 200);
    assert.equal(h.calls.writeRelay.length, 1);
    assert.equal(h.calls.writeRelay[0].opts.attemptId, 'attempt_A');
    assert.equal(h.state.record.attemptId, 'attempt_A');

    // 无 attempt_id 的服务端轮换（如 /status 自动同步）必须换新令牌，旧接入失效。
    const h2 = buildRelayCore({
        record: baseRecord({
            attemptId: 'attempt_A',
            relayOwnership: {
                baseUrl: RESPONSES_BASE,
                face: 'responses',
                active,
                pending: null,
                history: [],
            },
        }),
        settings: baseSettings({ customUrl: RESPONSES_BASE, customModel: 'model-b' }),
        mappingFp: 'f'.repeat(64),
        secretFp: active,
        faces: ['responses'],
    });
    res = await call(h2.core.handlers.relaySync, postReq('/relay-sync', '{}'));
    assert.equal(res.statusCode, 200);
    assert.equal(h2.calls.writeRelay.length, 1);
    const rotated = h2.calls.writeRelay[0].opts.attemptId;
    assert.match(rotated, /^[A-Za-z0-9_-]{22}$/);
    assert.notEqual(rotated, 'attempt_A');
    assert.equal(h2.state.record.attemptId, rotated);
});

test('POST /relay-sync enforces preconditions, origin/host guards and maps write failures', async () => {
    const baseOpts = () => ({
        record: baseRecord({
            relayOwnership: {
                baseUrl: null,
                face: null,
                active: null,
                pending: { targetBaseUrl: RESPONSES_BASE, face: 'responses', newFingerprint: null },
                history: [],
            },
        }),
        settings: baseSettings({ customUrl: RESPONSES_BASE, customModel: 'model-b' }),
        faces: ['responses'],
    });

    let h = buildRelayCore({ ...baseOpts(), listening: false });
    let res = await call(h.core.handlers.relaySync, postReq('/relay-sync', '{}'));
    assert.equal(res.statusCode, 503);
    assert.equal(res.json().error.code, 'relay_unavailable');

    h = buildRelayCore({ ...baseOpts(), faces: [] });
    res = await call(h.core.handlers.relaySync, postReq('/relay-sync', '{}'));
    assert.equal(res.statusCode, 422);
    assert.equal(res.json().error.code, 'invalid_request');

    for (const settings of [
        { readable: false },
        baseSettings({ customUrl: ANTHROPIC_BASE, customModel: 'model-b' }),
        baseSettings({ customUrl: RESPONSES_BASE, customModel: 'model-b', customInjectionEmpty: false }),
        baseSettings({ customUrl: RESPONSES_BASE, customModel: 'model-b', postProcessingNone: false }),
        baseSettings({ customUrl: RESPONSES_BASE, customModel: 'missing-model' }),
        baseSettings({ customUrl: RESPONSES_BASE, customModel: 'model-c' }),
    ]) {
        h = buildRelayCore({ ...baseOpts(), settings });
        res = await call(h.core.handlers.relaySync, postReq('/relay-sync', '{}'));
        assert.equal(res.statusCode, 422, JSON.stringify(settings));
        assert.equal(res.json().error.code, 'invalid_request');
        assert.equal(h.calls.writeRelay.length, 0);
    }

    h = buildRelayCore({ ...baseOpts(), preState: { ok: true, state: 'nonplugin' } });
    res = await call(h.core.handlers.relaySync, postReq('/relay-sync', '{}'));
    assert.equal(res.statusCode, 422);

    h = buildRelayCore({
        record: baseRecord(),
        settings: baseSettings({ customUrl: RESPONSES_BASE, customModel: 'model-b' }),
    });
    res = await call(h.core.handlers.relaySync, postReq('/relay-sync', '{}'));
    assert.equal(res.statusCode, 422, 'no ownership/pending rejects');

    // same-origin / host 闸。
    h = buildRelayCore(baseOpts());
    res = await call(h.core.handlers.relaySync, postReq('/relay-sync', '{}', {
        headers: { origin: 'https://evil.example' },
    }));
    assert.equal(res.statusCode, 403);
    assert.equal(res.json().error.code, 'origin_forbidden');
    res = await call(h.core.handlers.relaySync, postReq('/relay-sync', '{}', {
        headers: { host: 'evil.example:8000' },
    }));
    assert.equal(res.statusCode, 403);
    assert.equal(res.json().error.code, 'host_not_allowed');

    // 写入失败映射。
    h = buildRelayCore({
        ...baseOpts(),
        writeRelayResult: { ok: false, reason: 'store_failed', partial: false },
    });
    res = await call(h.core.handlers.relaySync, postReq('/relay-sync', '{}'));
    assert.equal(res.statusCode, 502);
    assert.equal(res.json().error.code, 'custom_source_write_failed');
    assert.equal(h.calls.revoke.includes('/u/alice'), true);

    h = buildRelayCore({
        ...baseOpts(),
        writeRelayResult: { ok: false, reason: 'cleanup_failed', partial: true },
    });
    res = await call(h.core.handlers.relaySync, postReq('/relay-sync', '{}'));
    assert.equal(res.statusCode, 502);
    assert.equal(res.json().error.code, 'custom_source_write_partial');
    assert.equal(h.calls.revoke.includes('/u/alice'), true);

    h = buildRelayCore({
        ...baseOpts(),
        writeRelayResult: { ok: false, reason: 'conflict', partial: false },
    });
    res = await call(h.core.handlers.relaySync, postReq('/relay-sync', '{}'));
    assert.equal(res.statusCode, 409);
    assert.equal(res.json().error.code, 'not_connected');

    // 激活失败 → 503 并撤销映射。
    h = buildRelayCore({ ...baseOpts(), activateOk: false });
    res = await call(h.core.handlers.relaySync, postReq('/relay-sync', '{}'));
    assert.equal(res.statusCode, 503);
    assert.equal(res.json().error.code, 'relay_unavailable');
    assert.equal(h.calls.revoke.includes('/u/alice'), true);
});

test('POST /relay-sync cleans plugin relay artifacts when Custom prestate races to nonplugin_entry', async () => {
    const baseOpts = () => ({
        record: baseRecord({
            relayOwnership: {
                baseUrl: null,
                face: null,
                active: null,
                pending: { targetBaseUrl: RESPONSES_BASE, face: 'responses', newFingerprint: null },
                history: [],
            },
        }),
        settings: baseSettings({ customUrl: RESPONSES_BASE, customModel: 'model-b' }),
        faces: ['responses'],
        writeRelayResult: { ok: false, reason: 'nonplugin_entry', partial: false },
    });
    let h = buildRelayCore(baseOpts());
    let res = await call(h.core.handlers.relaySync, postReq('/relay-sync', '{}'));
    assert.equal(res.statusCode, 422);
    assert.equal(res.json().error.code, 'invalid_request');
    assert.equal(h.calls.cleanup.length, 1);
    assert.equal(h.calls.cleanup[0].opts.clearUrl, true);
    assert.equal(h.calls.cleanup[0].opts.clearOwnership, true);
    assert.equal(h.state.secretFp, null);
    assert.equal(h.state.record.relayOwnership, null);

    h = buildRelayCore({ ...baseOpts(), cleanupResult: { ok: false, reason: 'cleanup_failed' } });
    res = await call(h.core.handlers.relaySync, postReq('/relay-sync', '{}'));
    assert.equal(res.statusCode, 502);
    assert.equal(res.json().error.code, 'custom_source_write_partial');
    assert.equal(h.calls.cleanup.length, 1);
    assert.equal(h.state.record.relayOwnership !== null, true);
});

test('POST /relay-sync is rate limited per root', async () => {
    const h = buildRelayCore({
        record: baseRecord({
            relayOwnership: {
                baseUrl: null,
                face: null,
                active: null,
                pending: { targetBaseUrl: RESPONSES_BASE, face: 'responses', newFingerprint: null },
                history: [],
            },
        }),
        settings: baseSettings({ customUrl: RESPONSES_BASE, customModel: 'model-b' }),
        relaySyncRateLimitPerMinute: 1,
    });
    let res = await call(h.core.handlers.relaySync, postReq('/relay-sync', '{}'));
    assert.equal(res.statusCode, 200);
    res = await call(h.core.handlers.relaySync, postReq('/relay-sync', '{}'));
    assert.equal(res.statusCode, 429);
    assert.equal(res.json().error.code, 'rate_limited');
});

test('POST /release-custom-key fences same-target cleanup with attempt_id and rejects malformed bodies', async () => {
    const h = buildRelayCore({
        settings: baseSettings({ customUrl: '' }),
        faces: ['responses'],
    });
    const prepared = await call(h.core.handlers.applyModel, postReq('/apply-model', {
        model: 'model-b',
        switchSource: false,
    }));
    assert.equal(prepared.statusCode, 200);
    const token = prepared.json().attempt_id;
    assert.match(token, /^[A-Za-z0-9_-]{22}$/);
    h.calls.revoke.length = 0;
    h.calls.release.length = 0;

    let res = await call(h.core.handlers.releaseCustomKey, postReq(
        '/release-custom-key',
        JSON.stringify({ attempt_id: 'stale_attempt_token' }),
    ));
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { cleared: false, reason: 'superseded' });
    assert.equal(h.calls.release.length, 0);
    assert.equal(h.calls.revoke.length, 0);

    for (const body of [
        JSON.stringify({ attempt_id: 'bad token' }),
        JSON.stringify({ attempt_id: 1 }),
        JSON.stringify({ unknown: true }),
        '[]',
    ]) {
        res = await call(h.core.handlers.releaseCustomKey, postReq('/release-custom-key', body));
        assert.equal(res.statusCode, 422, body);
        assert.equal(res.json().error.code, 'invalid_request');
    }
    assert.equal(h.calls.release.length, 0);

    res = await call(h.core.handlers.releaseCustomKey, postReq(
        '/release-custom-key',
        JSON.stringify({ attempt_id: token }),
    ));
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { cleared: true });
    assert.equal(h.calls.release.length, 1);
    assert.equal(h.calls.revoke.includes('/u/alice'), true);
});

test('unconditional release invalidates the attempt at entry even when cleanup fails', async () => {
    // 内存已知接入：prepare 后清理失败，迟到的同 attempt sync/apply 均须被拒。
    let h = buildRelayCore({
        settings: baseSettings({ customUrl: '', customModel: 'model-b' }),
        faces: ['responses'],
    });
    const prepared = await call(h.core.handlers.applyModel, postReq('/apply-model', {
        model: 'model-b', switchSource: false, attempt_id: 'attempt_A',
    }));
    assert.equal(prepared.statusCode, 200);
    const preparesAfterA = h.calls.prepare.length;
    h.state.releaseResult = { status: 'failed' };
    let res = await call(h.core.handlers.releaseCustomKey, postReq('/release-custom-key', '{}'));
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { cleared: false });
    assert.equal(h.calls.revoke.includes('/u/alice'), true);

    res = await call(h.core.handlers.relaySync, postReq(
        '/relay-sync', JSON.stringify({ attempt_id: 'attempt_A' }),
    ));
    assert.equal(res.statusCode, 409);
    assert.equal(res.json().error.code, 'not_connected');
    assert.equal(res.json().error.binding_changed, true);
    assert.equal(h.calls.writeRelay.length, 0, 'stale sync must not rotate after failed release');

    res = await call(h.core.handlers.applyModel, postReq('/apply-model', {
        model: 'model-b', switchSource: false, attempt_id: 'attempt_A',
    }));
    assert.equal(res.statusCode, 409);
    assert.equal(res.json().error.code, 'not_connected');
    assert.equal(res.json().error.binding_changed, true);
    assert.equal(h.calls.prepare.length, preparesAfterA, 'stale apply must not write pending');

    // 进程重启后内存无已知接入：仍按持久化 attempt_id 记墓碑并拒迟到请求。
    const active = sha256('A'.repeat(43));
    h = buildRelayCore({
        record: baseRecord({
            attemptId: 'pre_restart_attempt',
            relayOwnership: {
                baseUrl: RESPONSES_BASE,
                face: 'responses',
                active,
                pending: null,
                history: [],
            },
        }),
        settings: baseSettings({ customUrl: RESPONSES_BASE, customModel: 'model-b' }),
        mappingFp: active,
        secretFp: active,
        faces: ['responses'],
    });
    h.state.releaseResult = { status: 'failed' };
    res = await call(h.core.handlers.releaseCustomKey, postReq('/release-custom-key', '{}'));
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { cleared: false });

    res = await call(h.core.handlers.relaySync, postReq(
        '/relay-sync', JSON.stringify({ attempt_id: 'pre_restart_attempt' }),
    ));
    assert.equal(res.statusCode, 409);
    assert.equal(res.json().error.code, 'not_connected');
    assert.equal(res.json().error.binding_changed, true);
    assert.equal(h.calls.writeRelay.length, 0);

    res = await call(h.core.handlers.applyModel, postReq('/apply-model', {
        model: 'model-b', switchSource: false, attempt_id: 'pre_restart_attempt',
    }));
    assert.equal(res.statusCode, 409);
    assert.equal(res.json().error.code, 'not_connected');
    assert.equal(res.json().error.binding_changed, true);
    assert.equal(h.calls.prepare.length, 0);
});

test('cancelled attempt tombstone persists across restart and rejects replayed apply/sync', async () => {
    const h = buildRelayCore({
        settings: baseSettings({ customUrl: '', customModel: 'model-b' }),
        faces: ['responses'],
    });
    let res = await call(h.core.handlers.applyModel, postReq('/apply-model', {
        model: 'model-b', switchSource: false, attempt_id: 'attempt_A',
    }));
    assert.equal(res.statusCode, 200);
    res = await call(h.core.handlers.releaseCustomKey, postReq(
        '/release-custom-key', JSON.stringify({ attempt_id: 'attempt_A' }),
    ));
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { cleared: true });
    assert.equal(Array.isArray(h.state.record.releasedAttempts), true);
    assert.equal(h.state.record.releasedAttempts.includes('attempt_A'), true);

    // 模拟进程重启：新 core 无内存墓碑，只保留持久化信封。
    const h2 = buildRelayCore({
        record: { ...h.state.record },
        settings: baseSettings({ customUrl: '', customModel: 'model-b' }),
        faces: ['responses'],
    });
    res = await call(h2.core.handlers.applyModel, postReq('/apply-model', {
        model: 'model-b', switchSource: false, attempt_id: 'attempt_A',
    }));
    assert.equal(res.statusCode, 409);
    assert.equal(res.json().error.code, 'not_connected');
    assert.equal(res.json().error.binding_changed, true);
    assert.equal(h2.calls.prepare.length, 0, 'durable tombstone must reject replayed apply');

    res = await call(h2.core.handlers.relaySync, postReq(
        '/relay-sync', JSON.stringify({ attempt_id: 'attempt_A' }),
    ));
    assert.equal(res.statusCode, 409);
    assert.equal(res.json().error.code, 'not_connected');
    assert.equal(res.json().error.binding_changed, true);
    assert.equal(h2.calls.writeRelay.length, 0, 'durable tombstone must reject replayed sync');
});

test('release fails closed when tombstone persistence fails and retry succeeds', async () => {
    const h = buildRelayCore({
        settings: baseSettings({ customUrl: '', customModel: 'model-b' }),
        faces: ['responses'],
    });
    let res = await call(h.core.handlers.applyModel, postReq('/apply-model', {
        model: 'model-b', switchSource: false, attempt_id: 'attempt_A',
    }));
    assert.equal(res.statusCode, 200);
    h.state.recordReleasedFail = true;
    res = await call(h.core.handlers.releaseCustomKey, postReq(
        '/release-custom-key', JSON.stringify({ attempt_id: 'attempt_A' }),
    ));
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { cleared: false });
    assert.equal(h.calls.release.length, 0, 'cleanup must wait for durable tombstone');
    assert.equal(h.calls.clearPending.length, 0);
    assert.equal((h.state.record.releasedAttempts || []).includes('attempt_A'), false);

    h.state.recordReleasedFail = false;
    res = await call(h.core.handlers.releaseCustomKey, postReq(
        '/release-custom-key', JSON.stringify({ attempt_id: 'attempt_A' }),
    ));
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { cleared: true });
    assert.equal(h.calls.release.length, 1);
    assert.equal(h.state.record.releasedAttempts.includes('attempt_A'), true);
});

test('unconditional release fences an apply that entered before release', async () => {
    const h = buildRelayCore({
        settings: baseSettings({ customUrl: '', customModel: 'model-b' }),
        faces: ['responses'],
    });
    let bodyListenerResolve;
    const bodyListener = new Promise((resolve) => { bodyListenerResolve = resolve; });
    const listeners = new Map();
    const reqB = postReq('/apply-model', undefined);
    delete reqB.body;
    reqB.readableEnded = false;
    reqB.on = (event, handler) => {
        listeners.set(event, handler);
        if (event === 'data') bodyListenerResolve();
        return reqB;
    };
    const promiseB = call(h.core.handlers.applyModel, reqB);
    await bodyListener;

    let res = await call(h.core.handlers.releaseCustomKey, postReq('/release-custom-key', '{}'));
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { cleared: true });

    const end = listeners.get('end');
    assert.equal(typeof end, 'function');
    listeners.get('data')(Buffer.from(JSON.stringify({
        model: 'model-b', switchSource: false, attempt_id: 'attempt_B',
    }), 'utf8'));
    end();
    res = await promiseB;
    assert.equal(res.statusCode, 409);
    assert.equal(res.json().error.code, 'not_connected');
    assert.equal(res.json().error.binding_changed, true);
    assert.equal(h.calls.prepare.length, 0, 'pre-release in-flight apply must not write');
    assert.equal(h.state.record.releasedAttempts.includes('attempt_B'), true);
});

test('failed unconditional release still revokes a mapping reactivated by in-flight sync', async () => {
    const gate = {};
    gate.promise = new Promise((resolve) => { gate.resolve = resolve; });
    let startedResolve;
    const started = new Promise((resolve) => { startedResolve = resolve; });
    const h = buildRelayCore({
        record: baseRecord({
            attemptId: 'attempt_A',
            relayOwnership: {
                baseUrl: null,
                face: null,
                active: null,
                pending: {
                    targetBaseUrl: RESPONSES_BASE,
                    face: 'responses',
                    newFingerprint: null,
                },
                history: [],
            },
        }),
        settings: baseSettings({ customUrl: RESPONSES_BASE, customModel: 'model-b' }),
        faces: ['responses'],
        modelsDeferred: gate.promise,
    });
    h.state.modelsStarted = startedResolve;
    const syncPromise = call(h.core.handlers.relaySync, postReq(
        '/relay-sync', JSON.stringify({ attempt_id: 'attempt_A' }),
    ));
    await started;
    h.state.recordReleasedFail = true;
    const releasePromise = call(h.core.handlers.releaseCustomKey, postReq(
        '/release-custom-key', '{}',
    ));
    await new Promise((resolve) => setTimeout(resolve, 10));
    gate.resolve();
    const syncRes = await syncPromise;
    assert.equal(syncRes.statusCode, 200);
    assert.equal(h.calls.activate.length, 1, 'sync activated before release acquired lock');
    const releaseRes = await releasePromise;
    assert.equal(releaseRes.statusCode, 200);
    assert.deepEqual(releaseRes.json(), { cleared: false });
    assert.equal(h.state.mappingFp, null,
        'failed unconditional release must not leave reactivated mapping live');
});

test('failed attempt-scoped release revokes current mapping and blocks later sync', async () => {
    const active = sha256('A'.repeat(43));
    const h = buildRelayCore({
        record: baseRecord({
            attemptId: 'attempt_A',
            relayOwnership: {
                baseUrl: RESPONSES_BASE,
                face: 'responses',
                active,
                pending: null,
                history: [],
            },
        }),
        settings: baseSettings({ customUrl: RESPONSES_BASE, customModel: 'model-b' }),
        mappingFp: active,
        secretFp: active,
        faces: ['responses'],
    });
    h.state.recordReleasedFail = true;
    let res = await call(h.core.handlers.releaseCustomKey, postReq(
        '/release-custom-key', JSON.stringify({
            attempt_id: 'attempt_A',
            auth_generation: 'gen-1',
        }),
    ));
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { cleared: false });
    assert.equal(h.state.mappingFp, null,
        'failed current-attempt release must revoke the mapping');

    res = await call(h.core.handlers.relaySync, postReq(
        '/relay-sync', JSON.stringify({ attempt_id: 'attempt_A' }),
    ));
    assert.equal(res.statusCode, 409);
    assert.equal(res.json().error.code, 'not_connected');
    assert.equal(res.json().error.binding_changed, true);
    assert.equal(h.calls.writeRelay.length, 0,
        'in-memory released tombstone must block sync after persist failure');

    h.state.recordReleasedFail = false;
    res = await call(h.core.handlers.releaseCustomKey, postReq(
        '/release-custom-key', JSON.stringify({
            attempt_id: 'attempt_A',
            auth_generation: 'gen-1',
        }),
    ));
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { cleared: true });
    assert.equal(h.state.record.releasedAttempts.includes('attempt_A'), true);
});

test('apply sequence tombstone persistence failure returns partial and later release fences replay', async () => {
    const h = buildRelayCore({
        settings: baseSettings({ customUrl: '', customModel: 'model-b' }),
        faces: ['responses'],
    });
    let bodyListenerResolve;
    const bodyListener = new Promise((resolve) => { bodyListenerResolve = resolve; });
    const listeners = new Map();
    const reqA = postReq('/apply-model', undefined);
    delete reqA.body;
    reqA.readableEnded = false;
    reqA.on = (event, handler) => {
        listeners.set(event, handler);
        if (event === 'data') bodyListenerResolve();
        return reqA;
    };
    const promiseA = call(h.core.handlers.applyModel, reqA);
    await bodyListener;
    const resB = await call(h.core.handlers.applyModel, postReq('/apply-model', {
        model: 'model-b', switchSource: false, attempt_id: 'attempt_B',
    }));
    assert.equal(resB.statusCode, 200);
    h.state.recordReleasedFail = true;
    listeners.get('data')(Buffer.from(JSON.stringify({
        model: 'model-b', switchSource: false, attempt_id: 'attempt_A',
    }), 'utf8'));
    listeners.get('end')();
    const resA = await promiseA;
    assert.equal(resA.statusCode, 502);
    assert.equal(resA.json().error.code, 'custom_source_write_partial');
    assert.equal(h.calls.prepare.length, 1);

    h.state.recordReleasedFail = false;
    let res = await call(h.core.handlers.releaseCustomKey, postReq(
        '/release-custom-key', JSON.stringify({ attempt_id: 'attempt_A' }),
    ));
    assert.equal(res.statusCode, 200);
    assert.equal(res.json().reason, 'superseded');
    assert.equal(h.state.record.releasedAttempts.includes('attempt_A'), true);

    const h2 = buildRelayCore({
        record: { ...h.state.record },
        settings: baseSettings({ customUrl: '', customModel: 'model-b' }),
        faces: ['responses'],
    });
    res = await call(h2.core.handlers.applyModel, postReq('/apply-model', {
        model: 'model-b', switchSource: false, attempt_id: 'attempt_A',
    }));
    assert.equal(res.statusCode, 409);
    assert.equal(res.json().error.code, 'not_connected');
    assert.equal(res.json().error.binding_changed, true);
    assert.equal(h2.calls.prepare.length, 0);
});

test('status backfill does not reactivate a tombstoned current attempt', async () => {
    const active = sha256('A'.repeat(43));
    const h = buildRelayCore({
        record: baseRecord({
            authGeneration: '',
            attemptId: 'attempt_A',
            releasedAttempts: ['attempt_A'],
            relayOwnership: {
                baseUrl: RESPONSES_BASE,
                face: 'responses',
                active,
                pending: null,
                history: [],
            },
        }),
        settings: baseSettings({ customUrl: RESPONSES_BASE, customModel: 'model-b' }),
        mappingFp: null,
        mappingAuthGeneration: '',
        secretFp: active,
        faces: ['responses'],
        backfillGeneration: 'gen-backfilled',
    });
    const res = await call(h.core.handlers.status, getReq('/status'));
    assert.equal(res.statusCode, 200);
    assert.equal(h.calls.backfill.length, 1);
    assert.equal(h.calls.activateByHash.length, 0,
        'tombstoned attempt must not be reactivated');
    assert.ok(h.calls.cleanup.length >= 1, 'tombstoned artifacts must be cleaned');
    assert.equal(h.state.record.relayOwnership, null);
});

test('/apply-model rejects an earlier delayed attempt after a newer attempt has started', async () => {
    const h = buildRelayCore({
        settings: baseSettings({ customUrl: '', customModel: 'model-b' }),
        faces: ['responses'],
    });
    // A 的请求体延迟到达：处理器先取到更早的序号，B 先完成接入；A 随后
    // 带旧序号进入根锁时必须被拒绝，不得覆盖较新的 attempt_B。
    let bodyListenerResolve;
    const bodyListener = new Promise((resolve) => { bodyListenerResolve = resolve; });
    const listeners = new Map();
    const reqA = postReq('/apply-model', undefined);
    delete reqA.body;
    reqA.readableEnded = false;
    reqA.on = (event, handler) => {
        listeners.set(event, handler);
        if (event === 'data') bodyListenerResolve();
        return reqA;
    };
    const promiseA = call(h.core.handlers.applyModel, reqA);
    await bodyListener;
    const resB = await call(h.core.handlers.applyModel, postReq('/apply-model', {
        model: 'model-b', switchSource: false, attempt_id: 'attempt_B',
    }));
    assert.equal(resB.statusCode, 200);
    assert.equal(resB.json().status, 'prepared');
    assert.equal(h.state.record.attemptId, 'attempt_B');
    assert.equal(h.calls.prepare.length, 1);
    const end = listeners.get('end');
    assert.equal(typeof end, 'function');
    listeners.get('data')(Buffer.from(JSON.stringify({
        model: 'model-b', switchSource: false, attempt_id: 'attempt_A',
    }), 'utf8'));
    end();
    const resA = await promiseA;
    assert.equal(resA.statusCode, 409);
    assert.equal(resA.json().error.code, 'not_connected');
    assert.equal(resA.json().error.binding_changed, true);
    assert.equal(h.calls.prepare.length, 1, 'earlier delayed attempt must not prepare');
    assert.equal(h.state.record.attemptId, 'attempt_B');
    assert.equal(h.state.record.relayOwnership.pending.face, 'responses');
    assert.equal(h.state.record.releasedAttempts.includes('attempt_A'), true,
        'sequence rejection must persist the tombstone');

    // 释放 B 后新接入 C 替换 B，A 再次重放仍必须被持久化墓碑拒绝。
    let res = await call(h.core.handlers.releaseCustomKey, postReq(
        '/release-custom-key', JSON.stringify({ attempt_id: 'attempt_B' }),
    ));
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { cleared: true });
    const resC = await call(h.core.handlers.applyModel, postReq('/apply-model', {
        model: 'model-b', switchSource: false, attempt_id: 'attempt_C',
    }));
    assert.equal(resC.statusCode, 200);
    assert.equal(h.state.record.attemptId, 'attempt_C');
    const resReplay = await call(h.core.handlers.applyModel, postReq('/apply-model', {
        model: 'model-b', switchSource: false, attempt_id: 'attempt_A',
    }));
    assert.equal(resReplay.statusCode, 409);
    assert.equal(resReplay.json().error.code, 'not_connected');
    assert.equal(resReplay.json().error.binding_changed, true);
    assert.equal(h.calls.prepare.length, 2, 'replayed attempt A must not prepare after C');
    assert.equal(h.state.record.attemptId, 'attempt_C');
});

test('/apply-model rejects an earlier delayed request without attempt_id after a newer attempt', async () => {
    const h = buildRelayCore({
        settings: baseSettings({ customUrl: GATEWAY_CUSTOM_BASE_URL }),
        faces: ['responses'],
    });
    let bodyListenerResolve;
    const bodyListener = new Promise((resolve) => { bodyListenerResolve = resolve; });
    const listeners = new Map();
    const reqA = postReq('/apply-model', undefined);
    delete reqA.body;
    reqA.readableEnded = false;
    reqA.on = (event, handler) => {
        listeners.set(event, handler);
        if (event === 'data') bodyListenerResolve();
        return reqA;
    };
    const promiseA = call(h.core.handlers.applyModel, reqA);
    await bodyListener;
    const resB = await call(h.core.handlers.applyModel, postReq('/apply-model', {
        model: 'model-multi', switchSource: false, attempt_id: 'attempt_B',
    }));
    assert.equal(resB.statusCode, 200);
    assert.equal(h.state.record.attemptId, 'attempt_B');
    assert.equal(h.calls.writeCustom.length, 1);
    listeners.get('data')(Buffer.from(JSON.stringify({
        model: 'model-multi', switchSource: false,
    }), 'utf8'));
    listeners.get('end')();
    const resA = await promiseA;
    assert.equal(resA.statusCode, 409);
    assert.equal(resA.json().error.code, 'not_connected');
    assert.equal(resA.json().error.binding_changed, true);
    assert.equal(h.calls.writeCustom.length, 1, 'earlier delayed request must not rewrite key');
    assert.equal(h.state.record.attemptId, 'attempt_B');
});

test('unconditional release fails closed when durable attempt read fails', async () => {
    const h = buildRelayCore({
        record: baseRecord({ attemptId: 'pre_restart_attempt' }),
        settings: baseSettings(),
    });
    let failOnce = true;
    h.state.readBindingHook = async () => {
        if (failOnce) {
            failOnce = false;
            throw new Error('read failed');
        }
    };
    let res = await call(h.core.handlers.releaseCustomKey, postReq('/release-custom-key', '{}'));
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { cleared: false, reason: 'read_failed' });
    assert.equal(h.calls.clearCustom.length, 0, 'release must not clean without durable tombstone');
    assert.equal(h.calls.recordReleased.length, 0);

    res = await call(h.core.handlers.releaseCustomKey, postReq('/release-custom-key', '{}'));
    assert.equal(res.statusCode, 200);
    assert.equal(res.json().cleared, true);
    assert.equal(h.calls.release.length, 1);
    assert.equal(h.calls.recordReleased.includes('pre_restart_attempt'), true);
    assert.equal(h.state.record.releasedAttempts.includes('pre_restart_attempt'), true);

    res = await call(h.core.handlers.applyModel, postReq('/apply-model', {
        model: 'model-b', switchSource: false, attempt_id: 'pre_restart_attempt',
    }));
    assert.equal(res.statusCode, 409);
    assert.equal(h.calls.prepare.length, 0, 'tombstoned durable attempt must not prepare');
});

test('route startup gate waits per-root readiness and falls back to global for unknown roots', async () => {
    let resolveGlobal;
    const globalReady = new Promise((resolve) => { resolveGlobal = resolve; });
    let resolveAlice;
    const aliceReady = new Promise((resolve) => { resolveAlice = resolve; });
    const startupRoots = new Map([['/u/alice', { promise: aliceReady }]]);
    const h = buildRelayCore({ startupReady: globalReady, startupRoots });
    const routes = {};
    h.core.registerRoutes({
        get(path, handler) { routes[`GET ${path}`] = handler; },
        post(path, handler) { routes[`POST ${path}`] = handler; },
    });
    const status = routes['GET /status'];
    const makeRes = () => ({
        statusCode: 200, headers: {}, setHeader() {}, end() {},
    });

    let aliceDone = false;
    const resA = makeRes();
    const pA = status(getReq('/status'), resA).then(() => { aliceDone = true; });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(aliceDone, false, 'alice waits her own startup reconcile');
    resolveAlice();
    await pA;
    assert.equal(aliceDone, true);
    assert.equal(resA.statusCode, 200);

    let bobDone = false;
    const resB = makeRes();
    const pB = status(getReq('/status', { root: '/u/bob' }), resB).then(() => { bobDone = true; });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(bobDone, false, 'unknown root waits global startup readiness');
    resolveGlobal({ skipped: true });
    await pB;
    assert.equal(bobDone, true);
    assert.equal(resB.statusCode, 200);
});

test('POST /release-custom-key allows attempt_id cleanup after a server restart', async () => {
    const active = sha256('A'.repeat(43));
    const h = buildRelayCore({
        record: baseRecord({
            attemptId: 'pre_restart_attempt',
            relayOwnership: {
                baseUrl: RESPONSES_BASE,
                face: 'responses',
                active,
                pending: null,
                history: [],
            },
        }),
        settings: baseSettings({ customUrl: RESPONSES_BASE, customModel: 'model-b' }),
        mappingFp: active,
        secretFp: active,
        faces: ['responses'],
    });
    // 进程重启后内存 attempt 映射为空；旧标签页携带的 attempt_id 不是
    // “更新的接入”，且 auth_generation 与持久化当前接入令牌都匹配当前绑定时
    // 必须允许清理，否则残留 relay 配置无法回滚。
    const res = await call(h.core.handlers.releaseCustomKey, postReq(
        '/release-custom-key',
        JSON.stringify({
            attempt_id: 'pre_restart_attempt',
            auth_generation: 'gen-1',
        }),
    ));
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { cleared: true });
    assert.equal(h.calls.release.length, 1);
    assert.equal(h.state.mappingFp, null);
    assert.equal(h.state.record.relayOwnership, null);
});

test('POST /release-custom-key rejects a pre-restart attempt from another binding', async () => {
    const active = sha256('A'.repeat(43));
    const h = buildRelayCore({
        record: baseRecord({
            authGeneration: 'gen-b',
            relayOwnership: {
                baseUrl: RESPONSES_BASE,
                face: 'responses',
                active,
                pending: null,
                history: [],
            },
        }),
        settings: baseSettings({ customUrl: RESPONSES_BASE, customModel: 'model-b' }),
        mappingFp: active,
        secretFp: active,
        faces: ['responses'],
    });
    // 账号 A 的旧标签页延迟清理：持久化绑定已是账号 B，即使进程重启后内存
    // attempt 映射为空，也不能删除 B 的 relay 凭据/归属。
    let res = await call(h.core.handlers.releaseCustomKey, postReq(
        '/release-custom-key',
        JSON.stringify({
            attempt_id: 'old_account_A_attempt',
            auth_generation: 'gen-a',
        }),
    ));
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { cleared: false, reason: 'superseded' });
    assert.equal(h.calls.release.length, 0);
    assert.equal(h.state.secretFp, active);

    // 未携带 auth_generation 无法证明属于当前绑定，同样按 superseded 拒绝。
    res = await call(h.core.handlers.releaseCustomKey, postReq(
        '/release-custom-key',
        JSON.stringify({ attempt_id: 'old_account_A_attempt' }),
    ));
    assert.deepEqual(res.json(), { cleared: false, reason: 'superseded' });
    assert.equal(h.calls.release.length, 0);
});

test('pre-restart release with matching attempt but wrong auth_generation does not tombstone current attempt', async () => {
    const active = sha256('A'.repeat(43));
    const h = buildRelayCore({
        record: baseRecord({
            attemptId: 'pre_restart_attempt',
            authGeneration: 'gen-1',
            relayOwnership: {
                baseUrl: RESPONSES_BASE,
                face: 'responses',
                active,
                pending: null,
                history: [],
            },
        }),
        settings: baseSettings({ customUrl: RESPONSES_BASE, customModel: 'model-b' }),
        mappingFp: active,
        secretFp: active,
        faces: ['responses'],
    });
    // 请求令牌等于持久化当前接入，但代际不符或缺失：拒绝释放且不写墓碑，
    // 避免把有效当前接入误标为已释放；随后携带正确代际仍可清理。
    let res = await call(h.core.handlers.releaseCustomKey, postReq(
        '/release-custom-key',
        JSON.stringify({
            attempt_id: 'pre_restart_attempt',
            auth_generation: 'stale-generation',
        }),
    ));
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { cleared: false, reason: 'superseded' });
    assert.equal(h.calls.release.length, 0);
    assert.equal((h.state.record.releasedAttempts || []).includes('pre_restart_attempt'), false);

    res = await call(h.core.handlers.releaseCustomKey, postReq(
        '/release-custom-key',
        JSON.stringify({ attempt_id: 'pre_restart_attempt' }),
    ));
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { cleared: false, reason: 'superseded' });
    assert.equal(h.calls.release.length, 0);
    assert.equal((h.state.record.releasedAttempts || []).includes('pre_restart_attempt'), false);

    res = await call(h.core.handlers.releaseCustomKey, postReq(
        '/release-custom-key',
        JSON.stringify({
            attempt_id: 'pre_restart_attempt',
            auth_generation: 'gen-1',
        }),
    ));
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { cleared: true });
    assert.equal(h.calls.release.length, 1);
    assert.equal(h.state.record.relayOwnership, null);
});

test('POST /release-custom-key rejects a pre-restart attempt superseded by a newer attempt on the same generation', async () => {
    const active = sha256('A'.repeat(43));
    const h = buildRelayCore({
        record: baseRecord({
            attemptId: 'newer_attempt_B',
            authGeneration: 'gen-1',
            relayOwnership: {
                baseUrl: RESPONSES_BASE,
                face: 'responses',
                active,
                pending: null,
                history: [],
            },
        }),
        settings: baseSettings({ customUrl: RESPONSES_BASE, customModel: 'model-b' }),
        mappingFp: active,
        secretFp: active,
        faces: ['responses'],
    });
    const res = await call(h.core.handlers.releaseCustomKey, postReq(
        '/release-custom-key',
        JSON.stringify({
            attempt_id: 'older_attempt_A',
            auth_generation: 'gen-1',
        }),
    ));
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { cleared: false, reason: 'superseded' });
    assert.equal(h.calls.release.length, 0);
    assert.equal(h.calls.revoke.length, 0);
    assert.equal(h.state.mappingFp, active);
    assert.equal(h.state.secretFp, active);
});

test('POST /release-custom-key rejects pre-restart attempt cleanup when the persisted attempt token is absent', async () => {
    const active = sha256('A'.repeat(43));
    const h = buildRelayCore({
        record: baseRecord({
            attemptId: '',
            authGeneration: 'gen-1',
            relayOwnership: {
                baseUrl: RESPONSES_BASE,
                face: 'responses',
                active,
                pending: null,
                history: [],
            },
        }),
        settings: baseSettings({ customUrl: RESPONSES_BASE, customModel: 'model-b' }),
        mappingFp: active,
        secretFp: active,
        faces: ['responses'],
    });
    const res = await call(h.core.handlers.releaseCustomKey, postReq(
        '/release-custom-key',
        JSON.stringify({ attempt_id: 'legacy_attempt', auth_generation: 'gen-1' }),
    ));
    assert.deepEqual(res.json(), { cleared: false, reason: 'superseded' });
    assert.equal(h.calls.release.length, 0);
    assert.equal(h.state.secretFp, active);
});

test('POST /release-custom-key unconditionally revokes mapping and reports cleanup outcomes', async () => {
    let h = buildRelayCore({ record: baseRecord() });
    let res = await call(h.core.handlers.releaseCustomKey, postReq('/release-custom-key', '{}'));
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { cleared: true });
    assert.equal(h.calls.release.length, 1);
    assert.equal(h.calls.revoke.length >= 2, true, 'revoked before and inside root lock');

    h = buildRelayCore({
        record: baseRecord(),
        releaseResult: { status: 'read_failed' },
    });
    res = await call(h.core.handlers.releaseCustomKey, postReq('/release-custom-key', '{}'));
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { cleared: false, reason: 'read_failed' });

    h = buildRelayCore({
        record: baseRecord(),
        releaseResult: { status: 'failed' },
    });
    res = await call(h.core.handlers.releaseCustomKey, postReq('/release-custom-key', '{}'));
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { cleared: false });

    // release 报告磁盘 URL 未被清理（例如其他标签页已改成第三方）时，附带
    // url_cleared:false 与当前磁盘快照，UI 不得用旧快照覆盖。
    h = buildRelayCore({
        record: baseRecord(),
        settings: baseSettings({
            customUrl: 'https://third-party.example/v1',
            customModel: 'model-other',
        }),
        releaseResult: {
            status: 'cleared',
            cleared: true,
            url: { ok: true, changed: false, matched: false, readable: true },
        },
    });
    res = await call(h.core.handlers.releaseCustomKey, postReq('/release-custom-key', '{}'));
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), {
        cleared: true,
        url_cleared: false,
        current_custom_url: 'https://third-party.example/v1',
        current_custom_model: 'model-other',
    });

    h = buildRelayCore({
        record: baseRecord(),
        settings: baseSettings({ customUrl: '', customModel: 'model-b' }),
        releaseResult: {
            status: 'cleared',
            cleared: true,
            url: { ok: true, changed: true, matched: true, readable: true },
        },
    });
    res = await call(h.core.handlers.releaseCustomKey, postReq('/release-custom-key', '{}'));
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), {
        cleared: true,
        url_cleared: true,
        current_custom_url: '',
        current_custom_model: 'model-b',
    });
});

test('POST /connect reconciles a stale relay mapping before reusing an existing session', async () => {
    const active = sha256('A'.repeat(43));
    const h = buildRelayCore({
        record: baseRecord({
            relayOwnership: {
                baseUrl: RESPONSES_BASE,
                face: 'responses',
                active,
                pending: null,
                history: [],
            },
        }),
        settings: baseSettings({ customUrl: RESPONSES_BASE }),
        mappingFp: active,
        secretFp: active,
        faces: ['responses'],
    });
    const first = await call(h.core.handlers.connect, postReq('/connect', '{}'));
    assert.equal(first.statusCode, 200);
    assert.equal(first.json().status, 'pending');
    assert.equal(h.calls.revoke.length, 0, 'consistent mapping is kept');
    h.state.settings = baseSettings({ customUrl: 'https://third-party.example/v1' });
    h.calls.revoke.length = 0;

    const second = await call(h.core.handlers.connect, postReq('/connect', '{}'));
    assert.equal(second.statusCode, 200);
    assert.equal(second.json().status, 'pending');
    assert.equal(h.calls.revoke.includes('/u/alice'), true);
    assert.equal(h.state.mappingFp, null);
});

test('logout and query-401 invalidation revoke the relay mapping', async () => {
    const h = buildRelayCore({
        record: baseRecord({
            relayOwnership: {
                baseUrl: RESPONSES_BASE,
                face: 'responses',
                active: sha256('A'.repeat(43)),
                pending: null,
                history: [],
            },
        }),
        settings: baseSettings({ customUrl: RESPONSES_BASE }),
    });
    const res = await call(h.core.handlers.logout, postReq('/logout', undefined));
    assert.equal(res.statusCode, 200);
    assert.equal(res.json().status, 'logged_out');
    assert.equal(h.calls.revoke.includes('/u/alice'), true);
    assert.equal(h.calls.logout.includes('cred_login_1'), true);

    const h2 = buildRelayCore({
        record: baseRecord({
            relayOwnership: {
                baseUrl: RESPONSES_BASE,
                face: 'responses',
                active: sha256('A'.repeat(43)),
                pending: null,
                history: [],
            },
        }),
        settings: baseSettings({ customUrl: RESPONSES_BASE }),
        modelsUnauthorized: true,
    });
    const query = await call(h2.core.handlers.models, getReq('/models'));
    assert.equal(query.statusCode, 409);
    assert.equal(h2.calls.revoke.includes('/u/alice'), true);
    assert.equal(h2.calls.clearBinding, 1);
});

test('POST /apply-model non-chat aborts if logout starts during model lookup', async () => {
    let startedResolve;
    const started = new Promise((resolve) => { startedResolve = resolve; });
    let releaseModels;
    const deferred = new Promise((resolve) => { releaseModels = resolve; });
    const h = buildRelayCore({
        record: baseRecord(),
        settings: baseSettings({ customUrl: '' }),
        faces: ['responses'],
        modelsDeferred: deferred,
    });
    h.state.modelsStarted = startedResolve;
    const applyPromise = call(h.core.handlers.applyModel, postReq('/apply-model', {
        model: 'model-b',
        switchSource: false,
    }));
    await started;
    const logoutPromise = call(h.core.handlers.logout, postReq('/logout', '{}'));
    await Promise.resolve();
    releaseModels();
    const [applyRes, logoutRes] = await Promise.all([applyPromise, logoutPromise]);
    assert.equal(applyRes.statusCode, 409);
    assert.equal(applyRes.json().error.code, 'not_connected');
    assert.equal(applyRes.json().error.binding_changed, true);
    assert.equal(logoutRes.statusCode, 200);
    assert.equal(h.calls.prepare.length, 0);
});

test('POST /apply-model non-chat reports partial if logout starts after pending write', async () => {
    let startedResolve;
    const started = new Promise((resolve) => { startedResolve = resolve; });
    let releasePrepare;
    const deferred = new Promise((resolve) => { releasePrepare = resolve; });
    const h = buildRelayCore({
        record: baseRecord(),
        settings: baseSettings({ customUrl: '' }),
        faces: ['responses'],
        prepareDeferred: deferred,
    });
    h.state.prepareStarted = startedResolve;
    const applyPromise = call(h.core.handlers.applyModel, postReq('/apply-model', {
        model: 'model-b',
        switchSource: false,
    }));
    await started;
    const logoutPromise = call(h.core.handlers.logout, postReq('/logout', '{}'));
    await Promise.resolve();
    releasePrepare();
    const [applyRes, logoutRes] = await Promise.all([applyPromise, logoutPromise]);
    assert.equal(applyRes.statusCode, 502);
    assert.equal(applyRes.json().error.code, 'custom_source_write_partial');
    assert.equal(logoutRes.statusCode, 200);
    assert.equal(h.calls.prepare.length, 1);
});

test('POST /relay-sync revalidates settings after catalog lookup before committing', async () => {
    const active = sha256('A'.repeat(43));
    let releaseModels;
    const deferred = new Promise((resolve) => { releaseModels = resolve; });
    const h = buildRelayCore({
        record: baseRecord({
            relayOwnership: {
                baseUrl: RESPONSES_BASE,
                face: 'responses',
                active,
                pending: null,
                history: [],
            },
        }),
        settings: baseSettings({ customUrl: RESPONSES_BASE, customModel: 'model-b' }),
        faces: ['responses'],
        mappingFp: active,
        secretFp: active,
        modelsDeferred: deferred,
    });
    let startedResolve;
    const started = new Promise((resolve) => { startedResolve = resolve; });
    h.state.modelsStarted = startedResolve;
    const pending = call(h.core.handlers.relaySync, postReq('/relay-sync', '{}'));
    await started;
    h.state.settings = baseSettings({
        customUrl: 'https://third-party.example/v1',
        customModel: 'model-b',
    });
    releaseModels();
    const res = await pending;
    assert.equal(res.statusCode, 422);
    assert.equal(res.json().error.code, 'invalid_request');
    assert.equal(res.json().error.settings_changed, true);
    assert.equal(res.json().error.current_custom_url, 'https://third-party.example/v1');
    assert.equal(res.json().error.current_custom_model, 'model-b');
    assert.equal(h.calls.writeRelay.length, 0);
    assert.equal(h.calls.revoke.includes('/u/alice'), true);
    assert.equal(h.calls.cleanup.length, 1);
    assert.equal(h.calls.cleanup[0].opts.clearUrl, false);
    assert.equal(h.calls.cleanup[0].opts.clearOwnership, true);
    assert.equal(h.state.secretFp, null, 'existing relay credential must be removed on URL drift');
    assert.equal(h.state.record.relayOwnership, null);
});

test('POST /relay-sync cleans an existing credential when settings drift during idempotent inspect', async () => {
    const active = sha256('A'.repeat(43));
    let releaseInspect;
    const deferred = new Promise((resolve) => { releaseInspect = resolve; });
    let startedResolve;
    const started = new Promise((resolve) => { startedResolve = resolve; });
    const h = buildRelayCore({
        record: baseRecord({
            relayOwnership: {
                baseUrl: RESPONSES_BASE,
                face: 'responses',
                active,
                pending: null,
                history: [],
            },
        }),
        settings: baseSettings({ customUrl: RESPONSES_BASE, customModel: 'model-b' }),
        faces: ['responses'],
        mappingFp: active,
        secretFp: active,
        inspectDeferred: deferred,
    });
    h.state.inspectStarted = startedResolve;
    const pending = call(h.core.handlers.relaySync, postReq('/relay-sync', '{}'));
    await started;
    h.state.settings = baseSettings({
        customUrl: 'https://third-party.example/v1',
        customModel: 'model-b',
    });
    releaseInspect();
    const res = await pending;
    assert.equal(res.statusCode, 422);
    assert.equal(res.json().error.code, 'invalid_request');
    assert.equal(res.json().error.settings_changed, true);
    assert.equal(h.calls.writeRelay.length, 0);
    assert.equal(h.calls.cleanup.length, 1);
    assert.equal(h.state.secretFp, null);
    assert.equal(h.state.record.relayOwnership, null);
});

test('POST /relay-sync revalidates settings after credential write before activating', async () => {
    let releaseWrite;
    const deferred = new Promise((resolve) => { releaseWrite = resolve; });
    let startedResolve;
    const started = new Promise((resolve) => { startedResolve = resolve; });
    const h = buildRelayCore({
        record: baseRecord({
            relayOwnership: {
                baseUrl: null,
                face: null,
                active: null,
                pending: { targetBaseUrl: RESPONSES_BASE, face: 'responses', newFingerprint: null },
                history: [],
            },
        }),
        settings: baseSettings({ customUrl: RESPONSES_BASE, customModel: 'model-b' }),
        faces: ['responses'],
        writeRelayDeferred: deferred,
    });
    h.state.writeRelayStarted = startedResolve;
    const pending = call(h.core.handlers.relaySync, postReq('/relay-sync', '{}'));
    await started;
    h.state.settings = baseSettings({
        customUrl: 'https://third-party.example/v1',
        customModel: 'model-b',
    });
    releaseWrite();
    const res = await pending;
    assert.equal(res.statusCode, 422);
    assert.equal(res.json().error.code, 'invalid_request');
    assert.equal(res.json().error.settings_changed, true);
    assert.equal(h.calls.activate.length, 0);
    assert.equal(h.calls.revoke.includes('/u/alice'), true);
    assert.equal(h.calls.cleanup.length, 1);
    assert.equal(h.calls.cleanup[0].opts.clearUrl, false);
    assert.equal(h.calls.cleanup[0].opts.clearOwnership, true);
    assert.equal(h.state.secretFp, null, 'committed relay credential must be removed');
    assert.equal(h.state.record.relayOwnership, null);
});

test('POST /relay-sync reports partial and keeps ownership when post-write cleanup fails', async () => {
    let releaseWrite;
    const deferred = new Promise((resolve) => { releaseWrite = resolve; });
    let startedResolve;
    const started = new Promise((resolve) => { startedResolve = resolve; });
    const h = buildRelayCore({
        record: baseRecord({
            relayOwnership: {
                baseUrl: null,
                face: null,
                active: null,
                pending: { targetBaseUrl: RESPONSES_BASE, face: 'responses', newFingerprint: null },
                history: [],
            },
        }),
        settings: baseSettings({ customUrl: RESPONSES_BASE, customModel: 'model-b' }),
        faces: ['responses'],
        writeRelayDeferred: deferred,
        cleanupResult: { ok: false, reason: 'cleanup_failed' },
    });
    h.state.writeRelayStarted = startedResolve;
    const pending = call(h.core.handlers.relaySync, postReq('/relay-sync', '{}'));
    await started;
    h.state.settings = baseSettings({
        customUrl: 'https://third-party.example/v1',
        customModel: 'model-b',
    });
    releaseWrite();
    const res = await pending;
    assert.equal(res.statusCode, 502);
    assert.equal(res.json().error.code, 'custom_source_write_partial');
    assert.equal(h.calls.activate.length, 0);
    assert.equal(h.calls.cleanup.length, 1);
    assert.equal(h.state.secretFp !== null, true, 'ownership/secret retained for retry cleanup');
});

test('POST /relay-sync clears committed credential when activation fails', async () => {
    const h = buildRelayCore({
        record: baseRecord({
            relayOwnership: {
                baseUrl: null,
                face: null,
                active: null,
                pending: { targetBaseUrl: RESPONSES_BASE, face: 'responses', newFingerprint: null },
                history: [],
            },
        }),
        settings: baseSettings({ customUrl: RESPONSES_BASE, customModel: 'model-b' }),
        faces: ['responses'],
        activateOk: false,
    });
    const res = await call(h.core.handlers.relaySync, postReq('/relay-sync', '{}'));
    assert.equal(res.statusCode, 503);
    assert.equal(res.json().error.code, 'relay_unavailable');
    assert.equal(h.calls.cleanup.length, 1);
    assert.equal(h.state.secretFp, null);
    assert.equal(h.state.record.relayOwnership, null);
});

test('writeBinding preserves the current attempt token when relay pending survives reconnect', async () => {
    const h = buildRelayCore({
        settings: baseSettings({ customUrl: '' }),
        faces: ['responses'],
        pollConnect: () => ({
            status: 'approved',
            connect: {
                loginCredential: 'cred_login_1',
                key: 'agw_gateway_key_1',
                username: 'alice',
            },
        }),
    });
    const prepared = await call(h.core.handlers.applyModel, postReq('/apply-model', {
        model: 'model-b',
        switchSource: false,
        attempt_id: 'preserve_attempt_A-1',
    }));
    assert.equal(prepared.statusCode, 200);
    assert.equal(h.state.record.relayOwnership.pending.targetBaseUrl, RESPONSES_BASE);

    const started = await call(h.core.handlers.connect, postReq('/connect', '{}'));
    assert.equal(started.statusCode, 200);
    h.state.clock += 6000;
    const approved = await call(h.core.handlers.connectStatus, {
        method: 'GET',
        url: '/api/plugins/apercus-gateway/connect/status',
        headers: { host: 'localhost:8000' },
        user: { directories: { root: '/u/alice' } },
    });
    assert.equal(approved.statusCode, 200);
    assert.equal(h.calls.writeBinding, 1);
    h.calls.release.length = 0;
    h.calls.revoke.length = 0;

    const res = await call(h.core.handlers.releaseCustomKey, postReq(
        '/release-custom-key',
        JSON.stringify({ attempt_id: 'preserve_attempt_A-1' }),
    ));
    assert.deepEqual(res.json(), { cleared: true });
    assert.equal(h.calls.release.length, 1);
});

test('same-account reconnect cleans preserved relay artifacts when settings switch to third-party during write', async () => {
    const active = sha256('A'.repeat(43));
    const h = buildRelayCore({
        record: baseRecord({
            relayOwnership: {
                baseUrl: RESPONSES_BASE,
                face: 'responses',
                active,
                pending: null,
                history: [],
            },
        }),
        settings: baseSettings({ customUrl: RESPONSES_BASE, customModel: 'model-b' }),
        faces: ['responses'],
        mappingFp: active,
        secretFp: active,
        pollConnect: () => ({
            status: 'approved',
            connect: {
                loginCredential: 'cred_login_1',
                key: 'agw_gateway_key_1',
                username: 'alice',
            },
        }),
        writeBindingHook: () => {
            h.state.settings = baseSettings({
                customUrl: 'https://third-party.example/v1',
                customModel: 'model-b',
            });
        },
    });
    const started = await call(h.core.handlers.connect, postReq('/connect', '{}'));
    assert.equal(started.statusCode, 200);
    h.state.clock += 6000;
    const approved = await call(h.core.handlers.connectStatus, {
        method: 'GET',
        url: '/api/plugins/apercus-gateway/connect/status',
        headers: { host: 'localhost:8000' },
        user: { directories: { root: '/u/alice' } },
    });
    assert.equal(approved.statusCode, 200);
    assert.equal(h.calls.writeBinding, 1);
    assert.equal(h.calls.cleanup.length, 1,
        'failed reactivation must clean preserved relay credential/ownership for third-party URL');
    assert.equal(h.calls.cleanup[0].opts.clearUrl, true);
    assert.equal(h.calls.cleanup[0].opts.clearOwnership, true);
    assert.equal(h.state.secretFp, null);
    assert.equal(h.state.record.relayOwnership, null);
    assert.equal(h.state.mappingFp, null);
});

test('settings snapshots omit URLs containing userinfo, query, or fragment', async () => {
    const unsafeUrls = [
        'https://user:password@third-party.example/v1',
        'https://third-party.example/v1?api_key=secret',
        'https://third-party.example/v1#token',
    ];
    for (const unsafeUrl of unsafeUrls) {
        let h = buildRelayCore({
            record: baseRecord(),
            settings: baseSettings({ customUrl: unsafeUrl, customModel: 'model-other' }),
            releaseResult: {
                status: 'cleared',
                cleared: true,
                url: { ok: true, changed: false, matched: false, readable: true },
            },
        });
        let res = await call(h.core.handlers.releaseCustomKey, postReq('/release-custom-key', '{}'));
        assert.equal(res.statusCode, 200);
        const releaseBody = res.json();
        assert.equal(releaseBody.cleared, true);
        assert.equal(releaseBody.url_cleared, false);
        assert.equal(Object.hasOwn(releaseBody, 'current_custom_url'), false);
        assert.equal(Object.hasOwn(releaseBody, 'current_custom_model'), false);
        assert.equal(res.body.includes('password'), false);
        assert.equal(res.body.includes('secret'), false);
        assert.equal(res.body.includes('token'), false);

        let releaseModels;
        const deferred = new Promise((resolve) => { releaseModels = resolve; });
        let startedResolve;
        const started = new Promise((resolve) => { startedResolve = resolve; });
        h = buildRelayCore({
            record: baseRecord({
                relayOwnership: {
                    baseUrl: RESPONSES_BASE,
                    face: 'responses',
                    active: sha256('A'.repeat(43)),
                    pending: null,
                    history: [],
                },
            }),
            settings: baseSettings({ customUrl: RESPONSES_BASE, customModel: 'model-b' }),
            faces: ['responses'],
            mappingFp: sha256('A'.repeat(43)),
            secretFp: sha256('A'.repeat(43)),
            modelsDeferred: deferred,
        });
        h.state.modelsStarted = startedResolve;
        const pending = call(h.core.handlers.relaySync, postReq('/relay-sync', '{}'));
        await started;
        h.state.settings = baseSettings({ customUrl: unsafeUrl, customModel: 'model-b' });
        releaseModels();
        res = await pending;
        assert.equal(res.statusCode, 422);
        const error = res.json().error;
        assert.equal(error.settings_changed, true);
        assert.equal(Object.hasOwn(error, 'current_custom_url'), false);
        assert.equal(Object.hasOwn(error, 'current_custom_model'), false);
        assert.equal(res.body.includes('password'), false);
        assert.equal(res.body.includes('secret'), false);
        assert.equal(res.body.includes('token'), false);
    }
});

test('writeBinding for a different account invalidates the previous attempt token', async () => {
    const h = buildRelayCore({
        settings: baseSettings({ customUrl: '', customModel: 'model-b' }),
        faces: ['responses'],
        writeBindingApply: true,
        pollConnect: () => ({
            status: 'approved',
            connect: {
                loginCredential: 'cred_new',
                key: 'agw_new',
                username: 'bob',
            },
        }),
    });
    const prepared = await call(h.core.handlers.applyModel, postReq('/apply-model', {
        model: 'model-b',
        switchSource: false,
        attempt_id: 'old_attempt_A-1',
    }));
    assert.equal(prepared.statusCode, 200);

    const started = await call(h.core.handlers.connect, postReq('/connect', '{}'));
    assert.equal(started.statusCode, 200);
    h.state.clock += 6000;
    const approved = await call(h.core.handlers.connectStatus, {
        method: 'GET',
        url: '/api/plugins/apercus-gateway/connect/status',
        headers: { host: 'localhost:8000', 'sec-fetch-site': 'same-origin' },
        user: { directories: { root: '/u/alice' } },
    });
    assert.equal(approved.statusCode, 200);
    assert.equal(h.calls.writeBinding, 1);
    assert.equal(h.state.record.key, 'agw_new');
    h.calls.release.length = 0;

    const res = await call(h.core.handlers.releaseCustomKey, postReq(
        '/release-custom-key',
        JSON.stringify({ attempt_id: 'old_attempt_A-1' }),
    ));
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { cleared: false, reason: 'superseded' });
    assert.equal(h.calls.release.length, 0, 'old attempt must not clean the new binding');
});

test('GET /status refreshes a minted relay mapping after backfilling auth_generation', async () => {
    const active = sha256('A'.repeat(43));
    const h = buildRelayCore({
        record: baseRecord({
            authGeneration: '',
            relayOwnership: {
                baseUrl: RESPONSES_BASE,
                face: 'responses',
                active,
                pending: null,
                history: [],
            },
        }),
        settings: baseSettings({ customUrl: RESPONSES_BASE, customModel: 'model-b' }),
        mappingFp: active,
        mappingAuthGeneration: '',
        secretFp: active,
        faces: ['responses'],
        backfillGeneration: 'gen-backfilled',
    });
    const res = await call(h.core.handlers.status, getReq('/status'));
    assert.equal(res.statusCode, 200);
    assert.equal(h.calls.backfill.length, 1);
    assert.equal(h.calls.activateByHash.length, 1);
    assert.equal(h.calls.activateByHash[0].tokenHash, active);
    assert.equal(h.calls.activateByHash[0].authGeneration, 'gen-backfilled');
    assert.equal(h.state.mappingFp, active);
    assert.equal(h.state.mappingAuthGeneration, 'gen-backfilled');
});

test('POST /relay-sync revokes active mapping when validation or catalog lookup fails', async () => {
    const active = sha256('A'.repeat(43));
    const activeRecord = () => baseRecord({
        relayOwnership: {
            baseUrl: RESPONSES_BASE,
            face: 'responses',
            active,
            pending: null,
            history: [],
        },
    });
    let h = buildRelayCore({
        record: activeRecord(),
        settings: baseSettings({ customUrl: RESPONSES_BASE, customModel: 'model-removed' }),
        mappingFp: active,
        secretFp: active,
        faces: ['responses'],
    });
    let res = await call(h.core.handlers.relaySync, postReq('/relay-sync', '{}'));
    assert.equal(res.statusCode, 422);
    assert.equal(h.calls.revoke.includes('/u/alice'), true);
    assert.equal(h.state.mappingFp, null, 'failed sync must revoke old mapping');

    h = buildRelayCore({
        record: activeRecord(),
        settings: baseSettings({ customUrl: RESPONSES_BASE, customModel: 'model-b' }),
        mappingFp: active,
        secretFp: active,
        faces: ['responses'],
        fetchModelsThrows: true,
    });
    res = await call(h.core.handlers.relaySync, postReq('/relay-sync', '{}'));
    assert.equal(res.statusCode, 502);
    assert.equal(h.calls.revoke.includes('/u/alice'), true);
    assert.equal(h.state.mappingFp, null, 'catalog failure must revoke old mapping');
});

test('POST /relay-sync keeps active credential/pending during active+pending transition', async () => {
    const active = sha256('A'.repeat(43));
    const makeRecord = () => baseRecord({
        relayOwnership: {
            baseUrl: RESPONSES_BASE,
            face: 'responses',
            active,
            pending: { targetBaseUrl: ANTHROPIC_BASE, face: 'anthropic', newFingerprint: null },
            history: [],
        },
    });
    const settings = baseSettings({ customUrl: RESPONSES_BASE, customModel: 'model-b' });

    let h = buildRelayCore({
        record: makeRecord(),
        settings,
        mappingFp: active,
        secretFp: active,
        faces: ['anthropic', 'responses'],
    });
    let res = await call(h.core.handlers.relaySync, postReq('/relay-sync', '{}'));
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { status: 'synced', face: 'responses', base_url: RESPONSES_BASE });
    assert.equal(h.calls.writeRelay.length, 0, 'transition idempotent must not rotate');
    assert.equal(h.calls.revoke.length, 0, 'active mapping must survive transition');
    assert.equal(h.state.record.relayOwnership.pending.targetBaseUrl, ANTHROPIC_BASE);
    assert.equal(h.state.mappingFp, active);

    h = buildRelayCore({
        record: makeRecord(),
        settings,
        mappingFp: null,
        secretFp: active,
        faces: ['anthropic', 'responses'],
    });
    res = await call(h.core.handlers.relaySync, postReq('/relay-sync', '{}'));
    assert.equal(res.statusCode, 422);
    assert.equal(res.json().error.code, 'invalid_request');
    assert.equal(h.calls.writeRelay.length, 0, 'inconsistent transition must not rotate');
    assert.equal(h.calls.cleanup.length, 0);
    assert.equal(h.calls.revoke.length, 0, 'non-destructive transition rejection must keep active mapping');
    assert.equal(h.state.record.relayOwnership.pending.targetBaseUrl, ANTHROPIC_BASE);
    assert.equal(h.state.secretFp, active);

    h = buildRelayCore({
        record: makeRecord(),
        settings: baseSettings({ customUrl: ANTHROPIC_BASE, customModel: 'model-c' }),
        mappingFp: active,
        secretFp: active,
        faces: ['anthropic', 'responses'],
    });
    res = await call(h.core.handlers.relaySync, postReq('/relay-sync', '{}'));
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { status: 'synced', face: 'anthropic', base_url: ANTHROPIC_BASE });
    assert.equal(h.calls.writeRelay.length, 1);
    assert.equal(h.calls.writeRelay[0].opts.face, 'anthropic');
    assert.equal(h.calls.writeRelay[0].opts.requirePending, true);
});

test('POST /relay-sync revokes active mapping when URL drifts to pending target mid-request', async () => {
    const active = sha256('A'.repeat(43));
    const h = buildRelayCore({
        record: baseRecord({
            relayOwnership: {
                baseUrl: RESPONSES_BASE,
                face: 'responses',
                active,
                pending: { targetBaseUrl: ANTHROPIC_BASE, face: 'anthropic', newFingerprint: null },
                history: [],
            },
        }),
        settings: baseSettings({ customUrl: RESPONSES_BASE, customModel: 'model-b' }),
        mappingFp: active,
        secretFp: active,
        faces: ['anthropic', 'responses'],
    });
    let inspectCount = 0;
    h.state.inspectStarted = () => {
        inspectCount += 1;
        if (inspectCount === 2) {
            h.state.settings = baseSettings({ customUrl: ANTHROPIC_BASE, customModel: 'model-c' });
            h.state.inspectResult = { ok: true, consistent: false };
        }
    };
    const res = await call(h.core.handlers.relaySync, postReq('/relay-sync', '{}'));
    assert.equal(res.statusCode, 422);
    assert.equal(h.state.mappingFp, null, 'old active mapping must be revoked on drift to pending target');
    assert.equal(h.calls.revoke.includes('/u/alice'), true);
    assert.equal(h.calls.cleanup.length, 0, 'transition drift must not clean active credential/pending');
    assert.equal(h.state.secretFp, active);
    assert.equal(h.state.record.relayOwnership.pending.targetBaseUrl, ANTHROPIC_BASE);
});

test('no-attempt status sync defers to an attempt-owned pending target', async () => {
    const active = sha256('A'.repeat(43));
    const makeRecord = () => baseRecord({
        attemptId: 'attempt_A',
        relayOwnership: {
            baseUrl: RESPONSES_BASE,
            face: 'responses',
            active,
            pending: { targetBaseUrl: ANTHROPIC_BASE, face: 'anthropic', newFingerprint: null },
            history: [],
        },
    });
    const h = buildRelayCore({
        record: makeRecord(),
        settings: baseSettings({ customUrl: ANTHROPIC_BASE, customModel: 'model-c' }),
        mappingFp: active,
        secretFp: active,
        faces: ['anthropic', 'responses'],
    });
    let res = await call(h.core.handlers.relaySync, postReq('/relay-sync', '{}'));
    assert.equal(res.statusCode, 409);
    assert.equal(res.json().error.code, 'not_connected');
    assert.equal(res.json().error.binding_changed, true);
    assert.equal(res.json().error.current_custom_url, ANTHROPIC_BASE);
    assert.equal(h.calls.writeRelay.length, 0, 'no-attempt status sync must not consume pending');
    assert.equal(h.calls.cleanup.length, 0);
    // 运行时复核按契约只撤销旧 active 映射（一次）；延迟分支不得再追加撤销。
    assert.equal(h.calls.revoke.length, 1);
    assert.equal(h.state.record.relayOwnership.pending.targetBaseUrl, ANTHROPIC_BASE);
    assert.equal(h.state.record.relayOwnership.active, active);

    res = await call(h.core.handlers.relaySync, postReq(
        '/relay-sync', JSON.stringify({ attempt_id: 'attempt_A' }),
    ));
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { status: 'synced', face: 'anthropic', base_url: ANTHROPIC_BASE });
    assert.equal(h.calls.writeRelay.length, 1);
    assert.equal(h.calls.writeRelay[0].opts.attemptId, 'attempt_A');
    assert.equal(h.calls.writeRelay[0].opts.requirePending, true);
});

test('no-attempt status sync preserves same-face pending and attempt-scoped sync still completes', async () => {
    const active = sha256('A'.repeat(43));
    const h = buildRelayCore({
        record: baseRecord({
            attemptId: 'attempt_A',
            relayOwnership: {
                baseUrl: RESPONSES_BASE,
                face: 'responses',
                active,
                pending: { targetBaseUrl: RESPONSES_BASE, face: 'responses', newFingerprint: null },
                history: [],
            },
        }),
        settings: baseSettings({ customUrl: RESPONSES_BASE, customModel: 'model-b' }),
        mappingFp: active,
        secretFp: active,
        faces: ['responses'],
    });
    let res = await call(h.core.handlers.relaySync, postReq('/relay-sync', '{}'));
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { status: 'synced', face: 'responses', base_url: RESPONSES_BASE });
    assert.equal(h.calls.writeRelay.length, 0, 'status sync must not rotate/consume same-face pending');
    assert.equal(h.calls.revoke.length, 0);
    assert.equal(h.state.record.relayOwnership.pending.face, 'responses');
    assert.equal(h.state.mappingFp, active);

    res = await call(h.core.handlers.relaySync, postReq(
        '/relay-sync', JSON.stringify({ attempt_id: 'attempt_A' }),
    ));
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { status: 'synced', face: 'responses', base_url: RESPONSES_BASE });
    assert.equal(h.calls.writeRelay.length, 1);
    assert.equal(h.calls.writeRelay[0].opts.face, 'responses');
    assert.equal(h.calls.writeRelay[0].opts.requirePending, true);
    assert.equal(h.calls.writeRelay[0].opts.attemptId, 'attempt_A');
    assert.equal(h.state.record.relayOwnership.pending, null);
});

test('no-attempt status sync does not consume a pending target with no active mapping', async () => {
    const h = buildRelayCore({
        record: baseRecord({
            attemptId: 'attempt_A',
            relayOwnership: {
                baseUrl: null,
                face: null,
                active: null,
                pending: { targetBaseUrl: RESPONSES_BASE, face: 'responses', newFingerprint: null },
                history: [],
            },
        }),
        settings: baseSettings({ customUrl: RESPONSES_BASE, customModel: 'model-b' }),
        faces: ['responses'],
    });
    let res = await call(h.core.handlers.relaySync, postReq('/relay-sync', '{}'));
    assert.equal(res.statusCode, 409);
    assert.equal(res.json().error.code, 'not_connected');
    assert.equal(res.json().error.binding_changed, true);
    assert.equal(h.calls.writeRelay.length, 0);
    assert.equal(h.calls.cleanup.length, 0);
    assert.equal(h.calls.revoke.length, 1, 'reconcile revoke only; deferral must not add another');
    assert.equal(h.state.record.relayOwnership.pending.face, 'responses');

    res = await call(h.core.handlers.relaySync, postReq(
        '/relay-sync', JSON.stringify({ attempt_id: 'attempt_A' }),
    ));
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { status: 'synced', face: 'responses', base_url: RESPONSES_BASE });
    assert.equal(h.calls.writeRelay.length, 1);
    assert.equal(h.calls.writeRelay[0].opts.attemptId, 'attempt_A');
});

test('POST /relay-sync cleans committed credential on nonplugin_or_residual_entry', async () => {
    const newFp = sha256('N'.repeat(43));
    const committedRecord = () => baseRecord({
        relayOwnership: {
            baseUrl: null,
            face: null,
            active: null,
            pending: { targetBaseUrl: RESPONSES_BASE, face: 'responses', newFingerprint: newFp },
            history: [],
        },
    });
    const make = (extra) => {
        const h = buildRelayCore({
            record: baseRecord({
                relayOwnership: {
                    baseUrl: null,
                    face: null,
                    active: null,
                    pending: { targetBaseUrl: RESPONSES_BASE, face: 'responses', newFingerprint: null },
                    history: [],
                },
            }),
            settings: baseSettings({ customUrl: RESPONSES_BASE, customModel: 'model-b' }),
            faces: ['responses'],
            writeRelayResult: { ok: false, reason: 'nonplugin_or_residual_entry', partial: true },
            ...extra,
        });
        h.state.writeRelayStarted = () => {
            h.state.record = committedRecord();
            h.state.secretFp = newFp;
        };
        return h;
    };
    let h = make({});
    let res = await call(h.core.handlers.relaySync, postReq('/relay-sync', '{}'));
    assert.equal(res.statusCode, 422);
    assert.equal(res.json().error.code, 'invalid_request');
    assert.equal(h.calls.cleanup.length, 1);
    assert.equal(h.calls.cleanup[0].record.relayOwnership.pending.newFingerprint, newFp);
    assert.equal(h.calls.cleanup[0].opts.clearUrl, true);
    assert.equal(h.calls.cleanup[0].opts.clearOwnership, true);
    assert.equal(h.state.secretFp, null);
    assert.equal(h.state.record.relayOwnership, null);

    h = make({ cleanupResult: { ok: false, reason: 'cleanup_failed' } });
    res = await call(h.core.handlers.relaySync, postReq('/relay-sync', '{}'));
    assert.equal(res.statusCode, 502);
    assert.equal(res.json().error.code, 'custom_source_write_partial');
    assert.equal(h.calls.cleanup.length, 1);
    assert.equal(h.calls.cleanup[0].record.relayOwnership.pending.newFingerprint, newFp);
    assert.equal(h.state.secretFp, newFp);
});

test('POST /apply-model non-chat revalidates relay preconditions before writing pending', async () => {
    let h = null;
    h = buildRelayCore({
        settings: baseSettings({ customUrl: '', customModel: 'model-b' }),
        faces: ['responses'],
        classifyHook: () => {
            h.state.settings = baseSettings({
                customUrl: '',
                customModel: 'model-b',
                customInjectionEmpty: false,
            });
        },
    });
    const res = await call(h.core.handlers.applyModel, postReq('/apply-model', {
        model: 'model-b',
        switchSource: false,
    }));
    assert.equal(res.statusCode, 422);
    assert.equal(res.json().error.code, 'invalid_request');
    assert.equal(res.json().error.settings_changed, true);
    assert.equal(res.json().error.current_custom_url, '');
    assert.equal(res.json().error.current_custom_model, 'model-b');
    assert.equal(h.calls.prepare.length, 0);
});

test('POST /release-custom-key pending_only clears pending without touching active mapping/credential', async () => {
    const active = sha256('A'.repeat(43));
    const h = buildRelayCore({
        record: baseRecord({
            relayOwnership: {
                baseUrl: RESPONSES_BASE,
                face: 'responses',
                active,
                pending: { targetBaseUrl: ANTHROPIC_BASE, face: 'anthropic', newFingerprint: null },
                history: [],
            },
        }),
        settings: baseSettings({ customUrl: RESPONSES_BASE, customModel: 'model-b' }),
        mappingFp: active,
        secretFp: active,
        faces: ['anthropic', 'responses'],
    });
    let res = await call(h.core.handlers.releaseCustomKey, postReq(
        '/release-custom-key',
        JSON.stringify({ pending_only: true }),
    ));
    assert.equal(res.statusCode, 200);
    assert.equal(res.json().cleared, true);
    assert.equal(res.json().pending_only, true);
    assert.equal(res.json().current_custom_url, RESPONSES_BASE);
    assert.equal(res.json().current_custom_model, 'model-b');
    assert.equal(h.calls.revoke.length, 0, 'pending_only must not revoke active mapping');
    assert.equal(h.calls.release.length, 0);
    assert.equal(h.state.mappingFp, active);
    assert.equal(h.state.secretFp, active);
    assert.equal(h.state.record.relayOwnership.active, active);
    assert.equal(h.state.record.relayOwnership.pending, null);

    const newFp = sha256('N'.repeat(43));
    const h2 = buildRelayCore({
        record: baseRecord({
            relayOwnership: {
                baseUrl: RESPONSES_BASE,
                face: 'responses',
                active,
                pending: { targetBaseUrl: ANTHROPIC_BASE, face: 'anthropic', newFingerprint: newFp },
                history: [],
            },
        }),
        settings: baseSettings({ customUrl: RESPONSES_BASE, customModel: 'model-b' }),
        mappingFp: active,
        secretFp: newFp,
        faces: ['anthropic', 'responses'],
    });
    res = await call(h2.core.handlers.releaseCustomKey, postReq(
        '/release-custom-key',
        JSON.stringify({ pending_only: true }),
    ));
    assert.equal(res.statusCode, 200);
    assert.equal(res.json().cleared, false);
    assert.equal(h2.calls.revoke.length, 0);
    assert.equal(h2.state.mappingFp, active);
    assert.equal(h2.state.secretFp, newFp);
    assert.equal(h2.state.record.relayOwnership.pending.newFingerprint, newFp);
});

test('model catalog 401 on /apply-model and /relay-sync invalidates the binding before returning 409', async () => {
    let h = buildRelayCore({ modelsUnauthorized: true });
    let res = await call(h.core.handlers.applyModel, postReq('/apply-model', {
        model: 'model-b', switchSource: false,
    }));
    assert.equal(res.statusCode, 409);
    assert.equal(res.json().error.code, 'not_connected');
    assert.equal(res.json().error.binding_changed, true);
    assert.ok(res.json().error.message.includes('登录已失效'));
    assert.equal(h.calls.clearBinding, 1, 'catalog 401 must run root-locked invalidation');
    assert.equal(h.state.record, null);
    let status = await call(h.core.handlers.status, getReq('/status'));
    assert.equal(status.json().state, 'invalid');
    assert.equal(status.json().reason, 'login_invalidated');

    const active = sha256('A'.repeat(43));
    h = buildRelayCore({
        record: baseRecord({
            relayOwnership: {
                baseUrl: RESPONSES_BASE,
                face: 'responses',
                active,
                pending: { targetBaseUrl: RESPONSES_BASE, face: 'responses', newFingerprint: null },
                history: [],
            },
        }),
        settings: baseSettings({ customUrl: RESPONSES_BASE, customModel: 'model-b' }),
        faces: ['responses'],
        modelsUnauthorized: true,
    });
    h.state.mappingFp = active;
    h.state.secretFp = active;
    res = await call(h.core.handlers.relaySync, postReq('/relay-sync', '{}'));
    assert.equal(res.statusCode, 409);
    assert.equal(res.json().error.code, 'not_connected');
    assert.equal(res.json().error.binding_changed, true);
    assert.ok(res.json().error.message.includes('登录已失效'));
    assert.equal(h.calls.clearBinding, 1);
    assert.equal(h.state.record, null);
    status = await call(h.core.handlers.status, getReq('/status'));
    assert.equal(status.json().state, 'invalid');
    assert.equal(status.json().reason, 'login_invalidated');
});

test('stale /relay-sync attempt is rejected before reconcile and triggers no revoke or cleanup', async () => {
    const active = sha256('A'.repeat(43));
    const h = buildRelayCore({
        record: baseRecord({
            attemptId: 'attempt_new',
            relayOwnership: {
                baseUrl: RESPONSES_BASE,
                face: 'responses',
                active,
                pending: null,
                history: [],
            },
        }),
        // settings 不可读：旧实现会先 reconcile 再判 attempt，触发撤销/清理。
        settings: { readable: false },
        mappingFp: active,
        secretFp: active,
        faces: ['responses'],
    });
    const res = await call(h.core.handlers.relaySync, postReq(
        '/relay-sync', JSON.stringify({ attempt_id: 'attempt_old' }),
    ));
    assert.equal(res.statusCode, 409);
    assert.equal(res.json().error.code, 'not_connected');
    assert.equal(res.json().error.binding_changed, true);
    assert.equal(h.calls.revoke.length, 0);
    assert.equal(h.calls.cleanup.length, 0);
    assert.equal(h.calls.writeRelay.length, 0);
    assert.equal(h.state.mappingFp, active);
    assert.equal(h.state.secretFp, active);
    assert.equal(h.state.record.relayOwnership.active, active);
});

test('successful attempt-scoped pending_only supersedes the in-memory attempt token', async () => {
    const h = buildRelayCore({ faces: ['responses'] });
    const prepared = await call(h.core.handlers.applyModel, postReq('/apply-model', {
        model: 'model-b', switchSource: false, attempt_id: 'attempt_A',
    }));
    assert.equal(prepared.statusCode, 200);
    assert.equal(prepared.json().status, 'prepared');
    assert.equal(h.state.record.attemptId, 'attempt_A');
    const revokesAfterPrepare = h.calls.revoke.length;

    let res = await call(h.core.handlers.releaseCustomKey, postReq(
        '/release-custom-key',
        JSON.stringify({ attempt_id: 'attempt_A', pending_only: true }),
    ));
    assert.equal(res.statusCode, 200);
    assert.equal(res.json().cleared, true);
    assert.equal(res.json().pending_only, true);
    assert.equal(h.state.record.releasedAttempts.includes('attempt_A'), true);
    assert.notEqual(h.state.record.attemptId, 'attempt_A');

    // 迟到的全量清理携带同一 attempt_id：必须按 superseded 跳过，不得清理
    // 之后可能已激活的新凭据。
    res = await call(h.core.handlers.releaseCustomKey, postReq(
        '/release-custom-key',
        JSON.stringify({ attempt_id: 'attempt_A' }),
    ));
    assert.equal(res.statusCode, 200);
    assert.equal(res.json().cleared, false);
    assert.equal(res.json().reason, 'superseded');
    assert.equal(h.calls.release.length, 0);
    assert.equal(h.calls.revoke.length, revokesAfterPrepare);
});

test('full release is superseded when uncertain pending_only already persisted tombstone and rotated attempt', async () => {
    const h = buildRelayCore({ faces: ['responses'] });
    const prepared = await call(h.core.handlers.applyModel, postReq('/apply-model', {
        model: 'model-b', switchSource: false, attempt_id: 'attempt_A',
    }));
    assert.equal(prepared.statusCode, 200);
    h.state.clearPendingHook = async () => {
        // 模拟原子写入已落盘（墓碑 + 轮换 attempt_id），但回读核对失败。
        h.state.record = {
            ...h.state.record,
            attemptId: 'rotated_attempt_B',
            releasedAttempts: ['attempt_A'],
            relayOwnership: null,
        };
        return { ok: false, reason: 'readback_failed' };
    };
    let res = await call(h.core.handlers.releaseCustomKey, postReq(
        '/release-custom-key',
        JSON.stringify({ attempt_id: 'attempt_A', pending_only: true }),
    ));
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { cleared: false, reason: 'pending_clear_failed' });

    res = await call(h.core.handlers.releaseCustomKey, postReq(
        '/release-custom-key',
        JSON.stringify({ attempt_id: 'attempt_A' }),
    ));
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { cleared: false, reason: 'superseded' });
    assert.equal(h.calls.release.length, 0);
    assert.equal(h.calls.cleanup.length, 0);
});

test('/status retries plugin artifact cleanup for a released chat attempt without relay ownership', async () => {
    const h = buildRelayCore({
        record: baseRecord({
            attemptId: 'attempt_A',
            releasedAttempts: ['attempt_A'],
            relayOwnership: null,
        }),
        settings: baseSettings({
            customUrl: GATEWAY_CUSTOM_BASE_URL,
            customModel: 'model-a',
        }),
        faces: ['responses'],
    });
    const res = await call(h.core.handlers.status, getReq('/status'));
    assert.equal(res.statusCode, 200);
    assert.equal(h.calls.cleanup.length, 1);
    assert.equal(h.calls.cleanup[0].opts.clearUrl, true);
    assert.equal(h.calls.cleanup[0].opts.clearOwnership, true);
});

test('reconcile preserves active relay state when another tab switched to a different compiled-in relay target', async () => {
    const active = sha256('A'.repeat(43));
    const ownership = {
        baseUrl: RESPONSES_BASE,
        face: 'responses',
        active,
        pending: null,
        history: [],
    };
    const h = buildRelayCore({
        record: baseRecord({ relayOwnership: ownership }),
        settings: baseSettings({ customUrl: ANTHROPIC_BASE, customModel: 'model-c' }),
        mappingFp: active,
        secretFp: active,
        faces: ['anthropic', 'responses'],
    });
    const res = await call(h.core.handlers.status, getReq('/status'));
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json().relay, {
        base_url: RELAY_ORIGIN,
        faces: [],
        listening: true,
    });
    assert.equal(h.calls.revoke.length, 0, 'other compiled relay target is not third-party drift');
    assert.equal(h.calls.cleanup.length, 0);
    assert.equal(h.state.mappingFp, active);
    assert.equal(h.state.secretFp, active);
    assert.equal(h.state.record.relayOwnership.active, active);
});

test('failed or no-op pending_only never tombstones the active attempt', async () => {
    const h = buildRelayCore({
        settings: baseSettings({ customUrl: '', customModel: 'model-b' }),
        faces: ['responses'],
    });
    let res = await call(h.core.handlers.applyModel, postReq('/apply-model', {
        model: 'model-b', switchSource: false, attempt_id: 'attempt_A',
    }));
    assert.equal(res.statusCode, 200);
    assert.equal(h.state.record.attemptId, 'attempt_A');

    // pending 已持久化 new_fingerprint：pending_only 拒绝，且不能把当前
    // active 接入的 attempt 记成已释放。
    h.state.record = {
        ...h.state.record,
        relayOwnership: {
            ...h.state.record.relayOwnership,
            pending: {
                ...h.state.record.relayOwnership.pending,
                newFingerprint: sha256('N'.repeat(43)),
            },
        },
    };
    res = await call(h.core.handlers.releaseCustomKey, postReq(
        '/release-custom-key',
        JSON.stringify({ attempt_id: 'attempt_A', pending_only: true }),
    ));
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { cleared: false, reason: 'pending_has_credential' });
    assert.equal((h.state.record.releasedAttempts || []).includes('attempt_A'), false);
    assert.equal(h.state.record.attemptId, 'attempt_A');
    assert.equal(h.state.record.relayOwnership.pending.newFingerprint, sha256('N'.repeat(43)));

    // pending 已被另一标签页清掉：pending_only 返回 cleared:false，同样不得
    // 写入墓碑/哨兵；随后携带同一 attempt_id 的全量清理仍应正常执行。
    h.state.record = {
        ...h.state.record,
        relayOwnership: {
            ...h.state.record.relayOwnership,
            pending: null,
        },
    };
    res = await call(h.core.handlers.releaseCustomKey, postReq(
        '/release-custom-key',
        JSON.stringify({ attempt_id: 'attempt_A', pending_only: true }),
    ));
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { cleared: false, reason: 'not_pending' });
    assert.equal((h.state.record.releasedAttempts || []).includes('attempt_A'), false);
    assert.equal(h.state.record.attemptId, 'attempt_A');

    res = await call(h.core.handlers.releaseCustomKey, postReq(
        '/release-custom-key',
        JSON.stringify({ attempt_id: 'attempt_A' }),
    ));
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { cleared: true });
    assert.equal(h.calls.release.length, 1);
    assert.equal(h.state.record.releasedAttempts.includes('attempt_A'), true);
});

test('stale-memory pending_only failure leaves durable current attempt intact for full release', async () => {
    const h = buildRelayCore({
        record: baseRecord({ attemptId: 'attempt_A' }),
        settings: baseSettings({ customUrl: GATEWAY_CUSTOM_BASE_URL, customModel: 'model-a' }),
        faces: ['responses'],
    });
    // 让 chat /apply-model 结果不确定保留内存令牌 B，持久化当前接入仍为 A。
    h.state.writeCustomResult = {
        ok: false, conflict: false, known: false, customWritten: null, envelopeWritten: null,
    };
    let res = await call(h.core.handlers.applyModel, postReq('/apply-model', {
        model: 'model-a', switchSource: false, attempt_id: 'attempt_B',
    }));
    assert.equal(res.statusCode, 502);
    assert.equal(res.json().error.code, 'custom_source_write_partial');
    assert.equal(h.state.record.attemptId, 'attempt_A');

    // pending_only 命中持久化当前接入分支但无 pending：失败返回 not_pending，
    // 不改写内存令牌、不写墓碑；随后全量释放 A 仍按当前接入清理。
    res = await call(h.core.handlers.releaseCustomKey, postReq(
        '/release-custom-key',
        JSON.stringify({ attempt_id: 'attempt_A', pending_only: true }),
    ));
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { cleared: false, reason: 'not_pending' });
    assert.equal(h.calls.release.length, 0);
    assert.equal((h.state.record.releasedAttempts || []).includes('attempt_A'), false);

    res = await call(h.core.handlers.releaseCustomKey, postReq(
        '/release-custom-key',
        JSON.stringify({ attempt_id: 'attempt_A' }),
    ));
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { cleared: true });
    assert.equal(h.calls.release.length, 1);
    assert.equal(h.state.record.releasedAttempts.includes('attempt_A'), true);
});

test('stale-memory pending_only failure keeps memory attempt so full release of it cleans as current', async () => {
    const h = buildRelayCore({
        record: baseRecord({ attemptId: 'attempt_A' }),
        settings: baseSettings({ customUrl: GATEWAY_CUSTOM_BASE_URL, customModel: 'model-a' }),
        faces: ['responses'],
    });
    h.state.writeCustomResult = {
        ok: false, conflict: false, known: false, customWritten: null, envelopeWritten: null,
    };
    let res = await call(h.core.handlers.applyModel, postReq('/apply-model', {
        model: 'model-a', switchSource: false, attempt_id: 'attempt_B',
    }));
    assert.equal(res.statusCode, 502);
    assert.equal(h.state.record.attemptId, 'attempt_A');

    res = await call(h.core.handlers.releaseCustomKey, postReq(
        '/release-custom-key',
        JSON.stringify({ attempt_id: 'attempt_A', pending_only: true }),
    ));
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { cleared: false, reason: 'not_pending' });

    // 内存令牌仍是 B：全量释放 B 按当前接入清理。修复前 pending_only 失败
    // 前已把内存令牌改写为 SUPERSEDED，此请求会得到 superseded 且不清理。
    res = await call(h.core.handlers.releaseCustomKey, postReq(
        '/release-custom-key',
        JSON.stringify({ attempt_id: 'attempt_B' }),
    ));
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { cleared: true });
    assert.equal(h.calls.release.length, 1);
    assert.equal(h.state.record.releasedAttempts.includes('attempt_B'), true);
});

test('attempt-scoped release fails closed when no envelope can hold the durable tombstone', async () => {
    const h = buildRelayCore({
        record: null,
        settings: baseSettings({ customUrl: '' }),
        faces: ['responses'],
    });
    let res = await call(h.core.handlers.releaseCustomKey, postReq(
        '/release-custom-key', JSON.stringify({ attempt_id: 'attempt_A' }),
    ));
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { cleared: false });
    assert.equal(h.calls.release.length, 0, 'must not report cleared without durable tombstone');
    assert.equal(h.calls.recordReleased.includes('attempt_A'), true);

    // 无 attempt_id 的无条件清理没有墓碑要落盘，仍按幂等清理返回。
    res = await call(h.core.handlers.releaseCustomKey, postReq('/release-custom-key', '{}'));
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { cleared: true });
    assert.equal(h.calls.release.length, 1);
});

test('pending_only transient store failure reports pending_clear_failed without tombstoning', async () => {
    const h = buildRelayCore({
        settings: baseSettings({ customUrl: '', customModel: 'model-b' }),
        faces: ['responses'],
    });
    let res = await call(h.core.handlers.applyModel, postReq('/apply-model', {
        model: 'model-b', switchSource: false, attempt_id: 'attempt_A',
    }));
    assert.equal(res.statusCode, 200);
    h.state.clearPendingResult = { ok: false, reason: 'store_failed' };
    res = await call(h.core.handlers.releaseCustomKey, postReq(
        '/release-custom-key',
        JSON.stringify({ attempt_id: 'attempt_A', pending_only: true }),
    ));
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { cleared: false, reason: 'pending_clear_failed' });
    assert.equal((h.state.record.releasedAttempts || []).includes('attempt_A'), false);
    assert.equal(h.state.record.attemptId, 'attempt_A');

    // 同一 attempt 之后仍可按正常全量清理释放，不会因临时失败被永久墓碑。
    h.state.clearPendingResult = undefined;
    res = await call(h.core.handlers.releaseCustomKey, postReq(
        '/release-custom-key',
        JSON.stringify({ attempt_id: 'attempt_A' }),
    ));
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { cleared: true });
    assert.equal(h.state.record.releasedAttempts.includes('attempt_A'), true);
});

test('relay key-refresh 401 read_failed registers deferred invalidation instead of dropping it', async () => {
    const h = buildRelayCore({ faces: ['responses'] });
    let failRead = true;
    h.state.readBindingHook = async () => {
        if (failRead) {
            failRead = false;
            throw new Error('io');
        }
    };
    h.state.fetchMeKeyUnauthorized = true;
    await h.core.handleRelayKeyRefresh({ root: '/u/alice' }, 'cred_login_1');
    const status = await call(h.core.handlers.status, getReq('/status'));
    assert.equal(status.json().state, 'invalid');
    assert.equal(status.json().reason, 'login_invalidated');
    assert.equal(h.calls.clearBinding, 1);
});

test('relay key refresh reconciles settings drift to third-party and cleans relay artifacts', async () => {
    const active = sha256('A'.repeat(43));
    const h = buildRelayCore({
        record: baseRecord({
            relayOwnership: {
                baseUrl: RESPONSES_BASE,
                face: 'responses',
                active,
                pending: null,
                history: [],
            },
        }),
        settings: baseSettings({ customUrl: RESPONSES_BASE, customModel: 'model-b' }),
        mappingFp: active,
        secretFp: active,
        faces: ['responses'],
    });
    h.state.fetchMeKeyKey = 'agw_gateway_key_2';
    h.state.refreshKeyHook = async () => {
        h.state.settings = baseSettings({
            customUrl: 'https://third-party.example/v1',
            customModel: 'model-b',
        });
        h.state.record = { ...h.state.record, key: 'agw_gateway_key_2' };
        return { envelope: true, custom: false, conflict: false };
    };
    await h.core.handleRelayKeyRefresh({ root: '/u/alice' }, 'cred_login_1');
    assert.equal(h.calls.refreshKey, 1);
    assert.equal(h.calls.revoke.includes('/u/alice'), true);
    assert.equal(h.calls.cleanup.length, 1);
    assert.equal(h.calls.cleanup[0].opts.clearUrl, true);
    assert.equal(h.calls.cleanup[0].opts.clearOwnership, true);
    assert.equal(h.state.record.relayOwnership, null);
    assert.equal(h.state.secretFp, null);
    assert.equal(h.state.settings.customUrl, 'https://third-party.example/v1');
});

test('relay key refresh revokes mapping when relay custom cleanup stays pending', async () => {
    const active = sha256('A'.repeat(43));
    const h = buildRelayCore({
        record: baseRecord({
            relayOwnership: {
                baseUrl: RESPONSES_BASE,
                face: 'responses',
                active,
                pending: null,
                history: [],
            },
        }),
        settings: baseSettings({ customUrl: RESPONSES_BASE, customModel: 'model-b' }),
        mappingFp: active,
        secretFp: active,
        faces: ['responses'],
    });
    h.state.fetchMeKeyKey = 'agw_gateway_key_2';
    h.state.refreshKeyHook = async () => {
        h.state.record = { ...h.state.record, key: 'agw_gateway_key_2' };
        return { envelope: true, custom: false, conflict: false };
    };
    h.state.retryCustomSyncHook = async () => ({ pending: true, synced: false });
    await h.core.handleRelayKeyRefresh({ root: '/u/alice' }, 'cred_login_1');
    assert.equal(h.calls.refreshKey, 1);
    assert.equal(h.calls.retryCustomSync, 1);
    assert.equal(h.calls.revoke.includes('/u/alice'), true);
    assert.equal(h.state.mappingFp, null);
    assert.equal(h.state.record.relayOwnership !== null, true);
    assert.equal(h.calls.cleanup.length, 0);
});

test('status and non-chat prepare allow a known relay URL after ownership cleanup', async () => {
    const h = buildRelayCore({
        record: baseRecord({ relayOwnership: null }),
        settings: baseSettings({ customUrl: RESPONSES_BASE, customModel: 'model-b' }),
        faces: ['responses'],
    });
    const status = await call(h.core.handlers.status, getReq('/status'));
    assert.equal(status.statusCode, 200);
    assert.deepEqual(status.json().relay.faces, ['responses']);
    const res = await call(h.core.handlers.applyModel, postReq('/apply-model', {
        model: 'model-b', switchSource: false, attempt_id: 'attempt_A',
    }));
    assert.equal(res.statusCode, 200);
    assert.equal(res.json().status, 'prepared');
});

test('/status re-reads binding after relay status await instead of reporting stale authorized', async () => {
    const h = buildRelayCore({
        record: baseRecord(),
        settings: baseSettings({ customUrl: '' }),
        faces: ['responses'],
    });
    h.state.classifyHook = async () => {
        h.state.record = null;
    };
    const res = await call(h.core.handlers.status, getReq('/status'));
    assert.equal(res.statusCode, 200);
    assert.equal(res.json().state, 'not_connected');
    assert.deepEqual(res.json().relay.faces, []);
});

test('relay login-unauthorized read_failed registers deferred invalidation instead of dropping it', async () => {
    const h = buildRelayCore({ faces: ['responses'] });
    let failRead = true;
    h.state.readBindingHook = async () => {
        if (failRead) {
            failRead = false;
            throw new Error('io');
        }
    };
    await h.core.handleRelayLoginUnauthorized({ root: '/u/alice' }, 'cred_login_1');
    const status = await call(h.core.handlers.status, getReq('/status'));
    assert.equal(status.json().state, 'invalid');
    assert.equal(status.json().reason, 'login_invalidated');
    assert.equal(h.calls.clearBinding, 1);
});

test('login-invalidated residual binding can still be cleaned by attempt-scoped release', async () => {
    const h = buildRelayCore({
        record: baseRecord({
            attemptId: 'attempt_A',
            relayOwnership: {
                baseUrl: null,
                face: null,
                active: null,
                pending: { targetBaseUrl: RESPONSES_BASE, face: 'responses', newFingerprint: null },
                history: [],
            },
        }),
        settings: baseSettings({ customUrl: GATEWAY_CUSTOM_BASE_URL }),
        faces: ['responses'],
        modelsUnauthorized: true,
    });
    h.state.clearBindingHook = async () => false;
    let res = await call(h.core.handlers.applyModel, postReq('/apply-model', {
        model: 'model-b', switchSource: false, attempt_id: 'attempt_A',
    }));
    assert.equal(res.statusCode, 409);
    assert.ok(res.json().error.message.includes('登录已失效'));
    assert.equal(h.state.record !== null, true, 'clearBinding failure leaves residual envelope');
    assert.equal(h.calls.clearBinding, 1);

    res = await call(h.core.handlers.releaseCustomKey, postReq(
        '/release-custom-key',
        JSON.stringify({ attempt_id: 'attempt_A', auth_generation: 'gen-1' }),
    ));
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { cleared: true });
    assert.equal(h.calls.release.length, 1);
    assert.equal(h.state.record.releasedAttempts.includes('attempt_A'), true);
    assert.equal(h.state.record.relayOwnership, null);
    const status = await call(h.core.handlers.status, getReq('/status'));
    assert.equal(status.json().state, 'invalid');
    assert.equal(status.json().reason, 'login_invalidated');
    assert.equal(status.json().custom_cleared, true);
    assert.equal(status.json().local_cleared, false);
});

test('non-chat prepare rechecks settings after writing pending and cleans drift', async () => {
    const h = buildRelayCore({
        settings: baseSettings({ customUrl: GATEWAY_CUSTOM_BASE_URL, customModel: 'model-b' }),
        faces: ['responses'],
    });
    h.state.prepareStarted = () => {
        h.state.settings = baseSettings({
            customUrl: 'https://third-party.example/v1',
            customModel: 'model-other',
        });
    };
    const res = await call(h.core.handlers.applyModel, postReq('/apply-model', {
        model: 'model-b', switchSource: false, attempt_id: 'attempt_A',
    }));
    assert.equal(res.statusCode, 422);
    assert.equal(res.json().error.settings_changed, true);
    assert.equal(res.json().error.current_custom_url, 'https://third-party.example/v1');
    assert.equal(res.json().error.current_custom_model, 'model-other');
    assert.equal(h.calls.prepare.length, 1);
    assert.equal(h.calls.clearPending.length, 1);
    assert.equal(h.calls.clearPending[0].releasedAttemptId, 'attempt_A');
    assert.equal(h.state.record.relayOwnership, null);
    assert.equal(h.state.record.releasedAttempts.includes('attempt_A'), true);
    assert.notEqual(h.state.record.attemptId, 'attempt_A');
    assert.equal(h.calls.release.length, 0);
});

test('non-chat prepare post-write drift cleanup failure fails closed as partial write', async () => {
    const h = buildRelayCore({
        settings: baseSettings({ customUrl: GATEWAY_CUSTOM_BASE_URL, customModel: 'model-b' }),
        faces: ['responses'],
    });
    h.state.prepareStarted = () => {
        h.state.settings = baseSettings({
            customUrl: 'https://third-party.example/v1',
            customModel: 'model-other',
        });
    };
    h.state.clearPendingResult = { ok: false, reason: 'store_failed' };
    const res = await call(h.core.handlers.applyModel, postReq('/apply-model', {
        model: 'model-b', switchSource: false, attempt_id: 'attempt_A',
    }));
    assert.equal(res.statusCode, 502);
    assert.equal(res.json().error.code, 'custom_source_write_partial');
    assert.equal(res.json().error.settings_changed, true);
    assert.equal(res.json().error.active_cleanup_failed, undefined);
    assert.equal(h.state.record.relayOwnership.pending !== null, true);
    assert.equal((h.state.record.releasedAttempts || []).includes('attempt_A'), false);
});

test('non-chat prepare pre-write drift cleans active relay artifacts exposed to third-party URL', async () => {
    const active = sha256('A'.repeat(43));
    const h = buildRelayCore({
        record: baseRecord({
            relayOwnership: {
                baseUrl: RESPONSES_BASE,
                face: 'responses',
                active,
                pending: null,
                history: [],
            },
        }),
        settings: baseSettings({ customUrl: RESPONSES_BASE, customModel: 'model-b' }),
        mappingFp: active,
        secretFp: active,
        faces: ['responses'],
    });
    h.state.classifyHook = () => {
        h.state.settings = baseSettings({
            customUrl: 'https://third-party.example/v1',
            customModel: 'model-other',
        });
    };
    const res = await call(h.core.handlers.applyModel, postReq('/apply-model', {
        model: 'model-b', switchSource: false, attempt_id: 'attempt_A',
    }));
    assert.equal(res.statusCode, 422);
    assert.equal(res.json().error.settings_changed, true);
    assert.equal(res.json().error.current_custom_url, 'https://third-party.example/v1');
    assert.equal(h.calls.cleanup.length, 1);
    assert.equal(h.state.record.relayOwnership, null);
    assert.equal(h.state.secretFp, null);
    assert.equal(h.calls.revoke.includes('/u/alice'), true);
    assert.equal(h.calls.prepare.length, 0);
});

test('non-chat prepare post-write drift cleans active relay artifacts and returns settings_changed', async () => {
    const active = sha256('A'.repeat(43));
    const h = buildRelayCore({
        record: baseRecord({
            relayOwnership: {
                baseUrl: RESPONSES_BASE,
                face: 'responses',
                active,
                pending: null,
                history: [],
            },
        }),
        settings: baseSettings({ customUrl: RESPONSES_BASE, customModel: 'model-b' }),
        mappingFp: active,
        secretFp: active,
        faces: ['responses'],
    });
    h.state.prepareStarted = () => {
        h.state.settings = baseSettings({
            customUrl: 'https://third-party.example/v1',
            customModel: 'model-other',
        });
    };
    const res = await call(h.core.handlers.applyModel, postReq('/apply-model', {
        model: 'model-b', switchSource: false, attempt_id: 'attempt_A',
    }));
    assert.equal(res.statusCode, 422);
    assert.equal(res.json().error.settings_changed, true);
    assert.equal(res.json().error.active_cleanup_failed, undefined);
    assert.equal(res.json().error.current_custom_url, 'https://third-party.example/v1');
    assert.equal(h.calls.cleanup.length, 1);
    assert.equal(h.state.record.relayOwnership, null);
    assert.equal(h.state.secretFp, null);
    assert.equal(h.state.record.releasedAttempts.includes('attempt_A'), true);
    assert.equal(h.calls.revoke.includes('/u/alice'), true);
});

test('non-chat prepare post-write drift cleans active relay artifacts and reports cleanup failure', async () => {
    const active = sha256('A'.repeat(43));
    const h = buildRelayCore({
        record: baseRecord({
            relayOwnership: {
                baseUrl: RESPONSES_BASE,
                face: 'responses',
                active,
                pending: null,
                history: [],
            },
        }),
        settings: baseSettings({ customUrl: RESPONSES_BASE, customModel: 'model-b' }),
        mappingFp: active,
        secretFp: active,
        faces: ['responses'],
    });
    h.state.prepareStarted = () => {
        h.state.settings = baseSettings({
            customUrl: 'https://third-party.example/v1',
            customModel: 'model-other',
        });
    };
    h.state.cleanupResult = { ok: false, reason: 'cleanup_failed' };
    const res = await call(h.core.handlers.applyModel, postReq('/apply-model', {
        model: 'model-b', switchSource: false, attempt_id: 'attempt_A',
    }));
    assert.equal(res.statusCode, 502);
    assert.equal(res.json().error.code, 'custom_source_write_partial');
    assert.equal(res.json().error.settings_changed, true);
    assert.equal(res.json().error.active_cleanup_failed, true);
    assert.equal(res.json().error.current_custom_url, 'https://third-party.example/v1');
    assert.equal(h.calls.cleanup.length, 1);
    assert.equal(h.state.secretFp, active);
    assert.equal(h.calls.revoke.includes('/u/alice'), true);
});
