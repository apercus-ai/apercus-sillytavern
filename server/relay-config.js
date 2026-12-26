'use strict';

// 三协议发送固定目标与编译期门控（详见 docs/three-protocol-send.md）。
// 本模块无依赖、无副作用；所有目标 URL 只从这里派生，禁止请求方/环境覆盖。

const RELAY_HOST = '127.0.0.1';
const RELAY_PORT = 17861;
const RELAY_ORIGIN = `http://${RELAY_HOST}:${RELAY_PORT}`;
const GATEWAY_ORIGIN = 'https://gateway.apercus.ai';
const DATA_ORIGIN = 'https://api.apercus.ai';

const RELAY_FACES = Object.freeze(['anthropic', 'responses']);
const RELAY_PATH_BY_FACE = Object.freeze({
    anthropic: '/anthropic/v1',
    responses: '/responses/v1',
});
const RELAY_BASE_BY_FACE = Object.freeze({
    anthropic: `${RELAY_ORIGIN}/anthropic/v1`,
    responses: `${RELAY_ORIGIN}/responses/v1`,
});
const UPSTREAM_PATH_BY_FACE = Object.freeze({
    anthropic: '/v1/messages',
    responses: '/v1/responses',
});
const GATEWAY_CUSTOM_BASE_URL = `${DATA_ORIGIN}/v1`;
const RELAY_BASE_URLS = Object.freeze(RELAY_FACES.map((face) => RELAY_BASE_BY_FACE[face]));
const RELAY_MODELS_PATH = `${GATEWAY_ORIGIN}/api/plugin/me/models`;

// 真实 ST 门控记录通过后才把对应 face 加入此表（见设计稿 §8 阶段 0/1B）。
// 初始为空：anthropic / responses 在 UI 与服务端都不可用。
const VERIFIED_FACES = Object.freeze([]);
// 网关 POST /v1/responses 是否已实际挂载并确认可用（设计稿 §0/§1.2）。
// Gateway main 已注册该路由并登记实现随迁；仍需部署可用性、目标模型与
// 真实 ST 门控证据，取得证据前保持 false（编译期保守门控）。
const RESPONSES_MOUNTED = false;

// 资源上限（与设计稿 §4.2 对齐）。
const MAX_REQUEST_BYTES = 32 * 1024 * 1024;
const MAX_NONSTREAM_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_SSE_EVENT_BYTES = 4 * 1024 * 1024;
const MAX_MODELS_RESPONSE_BYTES = 512 * 1024;
const MAX_CONCURRENT_RELAY_REQUESTS = 16;

function isRelayFace(value) {
    return typeof value === 'string' && RELAY_FACES.includes(value);
}

function isKnownRelayBaseUrl(value) {
    return typeof value === 'string' && RELAY_BASE_URLS.includes(value);
}

function baseUrlForFace(face) {
    return isRelayFace(face) ? RELAY_BASE_BY_FACE[face] : null;
}

function faceForRelayBaseUrl(value) {
    if (typeof value !== 'string') return null;
    for (const face of RELAY_FACES) {
        if (RELAY_BASE_BY_FACE[face] === value) return face;
    }
    return null;
}

function relayTargetUrls(ownership) {
    if (!ownership || typeof ownership !== 'object') return [];
    const urls = [];
    if (typeof ownership.baseUrl === 'string' && ownership.baseUrl.length > 0) {
        urls.push(ownership.baseUrl);
    }
    if (ownership.pending && typeof ownership.pending.targetBaseUrl === 'string'
        && ownership.pending.targetBaseUrl.length > 0 && !urls.includes(ownership.pending.targetBaseUrl)) {
        urls.push(ownership.pending.targetBaseUrl);
    }
    return urls;
}

// 非 chat 面的 settings 前置：settings 可读、无自定义注入、后处理为 NONE。
// /apply-model、/relay-sync、/status 与运行时复核共用同一判据。
function settingsPreconditionsOk(settings) {
    return !!settings
        && settings.readable === true
        && settings.postProcessingNone === true
        && settings.customInjectionEmpty === true;
}

function computeUsableFaces(options) {
    const opts = options || {};
    const verified = Array.isArray(opts.verifiedFaces) ? opts.verifiedFaces : VERIFIED_FACES;
    const responsesMounted = opts.responsesMounted === true ? true : RESPONSES_MOUNTED;
    const listening = opts.relayListening === true;
    if (!listening) return [];
    return RELAY_FACES.filter((face) => {
        if (!verified.includes(face)) return false;
        if (face === 'responses' && !responsesMounted) return false;
        return true;
    });
}

module.exports = {
    RELAY_HOST,
    RELAY_PORT,
    RELAY_ORIGIN,
    GATEWAY_ORIGIN,
    DATA_ORIGIN,
    RELAY_FACES,
    RELAY_PATH_BY_FACE,
    RELAY_BASE_BY_FACE,
    RELAY_BASE_URLS,
    UPSTREAM_PATH_BY_FACE,
    GATEWAY_CUSTOM_BASE_URL,
    RELAY_MODELS_PATH,
    VERIFIED_FACES,
    RESPONSES_MOUNTED,
    MAX_REQUEST_BYTES,
    MAX_NONSTREAM_RESPONSE_BYTES,
    MAX_SSE_EVENT_BYTES,
    MAX_MODELS_RESPONSE_BYTES,
    MAX_CONCURRENT_RELAY_REQUESTS,
    isRelayFace,
    isKnownRelayBaseUrl,
    baseUrlForFace,
    faceForRelayBaseUrl,
    relayTargetUrls,
    computeUsableFaces,
    settingsPreconditionsOk,
};
