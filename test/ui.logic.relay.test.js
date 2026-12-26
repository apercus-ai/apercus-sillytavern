'use strict';

// 三协议发送 UI 纯逻辑：status.relay 解析、模型面选择、固定 relay URL 识别、
// prepare / relay-sync 响应校验。无 DOM、无副作用。

const test = require('node:test');
const assert = require('node:assert/strict');

const path = require('node:path');
const { pathToFileURL } = require('node:url');

let L = null;

async function loadLogic() {
    if (!L) {
        L = await import(pathToFileURL(path.join(__dirname, '..', 'ui', 'logic.mjs')).href);
    }
    return L;
}

function baseStatus(overrides = {}) {
    return {
        authAvailable: false,
        connected: false,
        protocols: { chat: false, anthropic: false, responses: false },
        state: 'authorized',
        username: 'alice',
        st_connection: { state: 'unknown' },
        ...overrides,
    };
}

test('parseStatus: relay is optional, strict, and never includes chat', async () => {
    const { parseStatus, RELAY_ORIGIN } = await loadLogic();
    const absent = parseStatus(baseStatus());
    assert.equal(absent.ok, true);
    assert.deepEqual(absent.value.relay, { base_url: RELAY_ORIGIN, faces: [], listening: null });
    assert.equal(Object.isFrozen(absent.value.relay), true);
    assert.equal(Object.isFrozen(absent.value.relay.faces), true);

    const present = parseStatus(baseStatus({
        relay: { base_url: RELAY_ORIGIN, faces: ['anthropic'], listening: true },
    }));
    assert.equal(present.ok, true);
    assert.deepEqual(present.value.relay, { base_url: RELAY_ORIGIN, faces: ['anthropic'], listening: true });

    const listening = parseStatus(baseStatus({
        relay: { base_url: RELAY_ORIGIN, faces: ['anthropic'], listening: false },
    }));
    assert.equal(listening.ok, true);
    assert.equal(listening.value.relay.listening, false);

    const invalid = [
        null,
        'relay',
        [],
        {},
        { base_url: RELAY_ORIGIN },
        { base_url: 'http://127.0.0.1:17862', faces: [] },
        { base_url: `${RELAY_ORIGIN}/anthropic/v1`, faces: [] },
        { base_url: RELAY_ORIGIN, faces: 'responses' },
        { base_url: RELAY_ORIGIN, faces: ['anthropic'] },
        { base_url: RELAY_ORIGIN, faces: [] },
        { base_url: RELAY_ORIGIN, faces: ['chat'] },
        { base_url: RELAY_ORIGIN, faces: ['responses', 'responses'] },
        { base_url: RELAY_ORIGIN, faces: ['responses', 'chat'] },
        { base_url: RELAY_ORIGIN, faces: ['unknown'] },
        { base_url: RELAY_ORIGIN, faces: [42] },
        { base_url: RELAY_ORIGIN, faces: [], listening: 'yes' },
        { base_url: RELAY_ORIGIN, faces: [], listening: 1 },
    ];
    for (const relay of invalid) {
        const parsed = parseStatus(baseStatus({ relay }));
        assert.equal(parsed.ok, false, JSON.stringify(relay));
        assert.equal(parsed.reason, 'status_relay_invalid');
    }
});

test('faceForModelChoice follows chat > responses > anthropic over relay.faces only', async () => {
    const {
        parseStatus,
        faceForModelChoice,
        isModelSelectableWithRelay,
        RELAY_ORIGIN,
    } = await loadLogic();
    const status = (faces) => parseStatus(baseStatus({
        relay: { base_url: RELAY_ORIGIN, faces, listening: true },
    }));

    const noRelay = parseStatus(baseStatus());
    assert.deepEqual(
        faceForModelChoice({ name: 'chat', protocol_faces: ['chat'] }, noRelay),
        { face: 'chat', disabled: false, reason: null },
    );
    // chat 不因中继不可用而禁用；多面模型 chat 优先。
    assert.deepEqual(
        faceForModelChoice({ name: 'multi', protocol_faces: ['anthropic', 'responses', 'chat'] }, noRelay),
        { face: 'chat', disabled: false, reason: null },
    );
    // 非 chat 面只认 status.relay.faces。
    assert.equal(faceForModelChoice({ name: 'r', protocol_faces: ['responses'] }, noRelay).disabled, true);
    assert.equal(faceForModelChoice({ name: 'a', protocol_faces: ['anthropic'] }, noRelay).disabled, true);

    const anthropicOnly = status(['anthropic']);
    assert.deepEqual(
        faceForModelChoice({ name: 'a', protocol_faces: ['anthropic'] }, anthropicOnly),
        { face: 'anthropic', disabled: false, reason: null },
    );
    // 声明了 responses+anthropic，但只有 anthropic 可用 → 选 anthropic。
    assert.deepEqual(
        faceForModelChoice({ name: 'both', protocol_faces: ['responses', 'anthropic'] }, anthropicOnly),
        { face: 'anthropic', disabled: false, reason: null },
    );
    assert.equal(faceForModelChoice({ name: 'r', protocol_faces: ['responses'] }, anthropicOnly).disabled, true);

    const bothFaces = status(['responses', 'anthropic']);
    assert.deepEqual(
        faceForModelChoice({ name: 'both', protocol_faces: ['anthropic', 'responses'] }, bothFaces),
        { face: 'responses', disabled: false, reason: null },
    );
    assert.equal(faceForModelChoice({ name: 'both', protocol_faces: ['anthropic', 'responses'] }, bothFaces).face, 'responses');

    assert.equal(isModelSelectableWithRelay({ name: 'a', protocol_faces: ['anthropic'] }, true, anthropicOnly), true);
    assert.equal(isModelSelectableWithRelay({ name: 'a', protocol_faces: ['anthropic'] }, false, anthropicOnly), false);
    assert.equal(isModelSelectableWithRelay({ name: 'r', protocol_faces: ['responses'] }, true, anthropicOnly), false);
    assert.equal(faceForModelChoice(null, bothFaces).disabled, true);
});

test('plugin relay URLs are recognized exactly and excluded from non-gateway cleanup', async () => {
    const {
        isPluginRelayCustomUrl,
        isNonGatewayCustomUrl,
        isGatewayCustomTarget,
        relayBaseUrlForFace,
        faceForRelayBaseUrl,
        RELAY_BASE_BY_FACE,
        RELAY_ORIGIN,
    } = await loadLogic();

    assert.equal(relayBaseUrlForFace('anthropic'), `${RELAY_ORIGIN}/anthropic/v1`);
    assert.equal(relayBaseUrlForFace('responses'), `${RELAY_ORIGIN}/responses/v1`);
    assert.equal(relayBaseUrlForFace('chat'), null);
    assert.equal(faceForRelayBaseUrl(`${RELAY_ORIGIN}/responses/v1`), 'responses');
    assert.equal(faceForRelayBaseUrl(`${RELAY_ORIGIN}/anthropic/v1/`), null);

    for (const face of ['anthropic', 'responses']) {
        const url = RELAY_BASE_BY_FACE[face];
        assert.equal(isPluginRelayCustomUrl(url), true);
        assert.equal(isNonGatewayCustomUrl(url), false);
        assert.equal(isGatewayCustomTarget({ chat_completion_source: 'custom', custom_url: url }), false);
    }
    for (const value of [
        `${RELAY_ORIGIN}`,
        `${RELAY_ORIGIN}/anthropic/v1/`,
        `${RELAY_ORIGIN}/chat/v1`,
        'http://127.0.0.1:17862/anthropic/v1',
        'https://127.0.0.1:17861/anthropic/v1',
        'http://localhost:17861/anthropic/v1',
        ['http://127.0.0.1:17861/anthropic/v1'],
    ]) {
        assert.equal(isPluginRelayCustomUrl(value), false, String(value));
        assert.equal(isNonGatewayCustomUrl(value), true, JSON.stringify(value));
    }
    assert.equal(isPluginRelayCustomUrl(null), false);
    assert.equal(isNonGatewayCustomUrl(''), false);
    assert.equal(isNonGatewayCustomUrl(null), false);
    assert.equal(isNonGatewayCustomUrl('https://api.apercus.ai/v1'), false);
});

test('prepare and relay-sync responses are validated against fixed server-evaluated values', async () => {
    const {
        validateRelayPrepareResult,
        validateRelaySyncResult,
        parseStatus,
        RELAY_ORIGIN,
        RELAY_BASE_BY_FACE,
    } = await loadLogic();
    const status = parseStatus(baseStatus({
        relay: { base_url: RELAY_ORIGIN, faces: ['anthropic', 'responses'], listening: true },
    }));
    const prepared = {
        status: 'prepared',
        model: 'model-b',
        face: 'responses',
        base_url: RELAY_BASE_BY_FACE.responses,
        attempt_id: 'attempt_A-1',
        settings_snapshot: { custom_url: '', custom_model: 'model-b' },
    };
    assert.deepEqual(validateRelayPrepareResult(prepared, 'model-b', status), {
        ok: true,
        face: 'responses',
        baseUrl: RELAY_BASE_BY_FACE.responses,
        attemptId: 'attempt_A-1',
        settingsSnapshot: { customUrl: '', customModel: 'model-b' },
    });
    assert.equal(validateRelayPrepareResult(prepared, 'model-b', status, 'attempt_A-1').ok, true);
    assert.equal(validateRelayPrepareResult(prepared, 'model-b', status, 'attempt_B-2').reason,
        'prepare_attempt_mismatch');
    for (const [payload, model, reason] of [
        [null, 'model-b', 'prepare_response_invalid'],
        [{ ...prepared, status: 'applied' }, 'model-b', 'prepare_response_invalid'],
        [{ ...prepared, model: 'other' }, 'model-b', 'prepare_model_mismatch'],
        [{ ...prepared, face: 'chat' }, 'model-b', 'prepare_face_invalid'],
        [{ ...prepared, base_url: `${RELAY_ORIGIN}/anthropic/v1` }, 'model-b', 'prepare_base_url_invalid'],
        [{ ...prepared, base_url: 'http://127.0.0.1:17862/responses/v1' }, 'model-b', 'prepare_base_url_invalid'],
        [{ ...prepared, attempt_id: undefined }, 'model-b', 'prepare_attempt_invalid'],
        [{ ...prepared, attempt_id: '' }, 'model-b', 'prepare_attempt_invalid'],
        [{ ...prepared, attempt_id: 'bad token' }, 'model-b', 'prepare_attempt_invalid'],
        [{ ...prepared, attempt_id: 7 }, 'model-b', 'prepare_attempt_invalid'],
        [{ ...prepared, attempt_id: 'a'.repeat(129) }, 'model-b', 'prepare_attempt_invalid'],
        [{ ...prepared, settings_snapshot: undefined }, 'model-b', 'prepare_settings_snapshot_invalid'],
        [{ ...prepared, settings_snapshot: null }, 'model-b', 'prepare_settings_snapshot_invalid'],
        [{ ...prepared, settings_snapshot: { custom_url: '' } }, 'model-b', 'prepare_settings_snapshot_invalid'],
        [{ ...prepared, settings_snapshot: { custom_url: 1, custom_model: '' } }, 'model-b', 'prepare_settings_snapshot_invalid'],
    ]) {
        const result = validateRelayPrepareResult(payload, model, status);
        assert.equal(result.ok, false, reason);
        assert.equal(result.reason, reason);
    }
    const noRelay = parseStatus(baseStatus());
    assert.equal(validateRelayPrepareResult(prepared, 'model-b', noRelay).reason, 'prepare_face_unavailable');

    const synced = {
        status: 'synced',
        face: 'anthropic',
        base_url: RELAY_BASE_BY_FACE.anthropic,
    };
    assert.deepEqual(validateRelaySyncResult(synced, 'anthropic'), {
        ok: true,
        face: 'anthropic',
        baseUrl: RELAY_BASE_BY_FACE.anthropic,
    });
    assert.equal(validateRelaySyncResult(synced, 'responses').reason, 'sync_face_mismatch');
    assert.equal(validateRelaySyncResult({ ...synced, base_url: 'http://127.0.0.1:17861/x' }, 'anthropic').reason, 'sync_base_url_invalid');
    assert.equal(validateRelaySyncResult({ ...synced, status: 'ok' }, 'anthropic').reason, 'sync_response_invalid');
});
