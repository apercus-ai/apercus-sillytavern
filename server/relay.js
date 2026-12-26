'use strict';

// 固定回环中继（D1）：仅绑定 127.0.0.1:17861，为 ST Custom 源提供
// responses / anthropic 两个非 chat 协议面的本地转发与翻译。
// 设计约束见 docs/three-protocol-send.md §4；本模块不记录请求/响应内容、
// relay credential、Authorization 或上游错误正文。

const http = require('node:http');
const crypto = require('node:crypto');
const { TextDecoder } = require('node:util');

const {
    RELAY_HOST,
    RELAY_PORT,
    RELAY_ORIGIN,
    DATA_ORIGIN,
    RELAY_FACES,
    RELAY_BASE_BY_FACE,
    UPSTREAM_PATH_BY_FACE,
    VERIFIED_FACES,
    RESPONSES_MOUNTED,
    MAX_REQUEST_BYTES,
    MAX_NONSTREAM_RESPONSE_BYTES,
    MAX_SSE_EVENT_BYTES,
    MAX_MODELS_RESPONSE_BYTES,
    MAX_CONCURRENT_RELAY_REQUESTS,
    baseUrlForFace,
    computeUsableFaces,
    settingsPreconditionsOk,
} = require('./relay-config');
const adapters = require('./relay/adapters');
const { createSseParser } = require('./relay/sse');

const RELAY_CREDENTIAL_RE = /^[A-Za-z0-9_-]{22,512}$/;
const STREAM_IDLE_TIMEOUT_MS = 330000;
const STREAM_TOTAL_TIMEOUT_MS = 1830000;
const NONSTREAM_TIMEOUT_MS = 330000;
const REQUEST_BODY_TIMEOUT_MS = 60000;

const ERROR_MESSAGES = {
    relay_unauthorized: '中继凭据无效或已失效。',
    relay_invalid_request: '中继请求不合法或包含不支持的字段。',
    relay_payload_too_large: '请求体超过中继上限。',
    relay_request_timeout: '请求体读取超时。',
    relay_not_found: '中继路径不存在或协议面未启用。',
    relay_forbidden: '中继拒绝该请求来源。',
    relay_busy: '中继并发已满，请稍后重试。',
    relay_upstream_rejected: '上游拒绝了请求参数或内容。',
    relay_upstream_unauthorized: '上游鉴权失败，请重新连接或稍后重试。',
    relay_upstream_forbidden: '上游拒绝了当前账户或额度权限。',
    relay_model_unavailable: '模型不存在或当前不可用。',
    relay_upstream_timeout: '上游请求超时。',
    relay_upstream_too_large: '上游请求体过大。',
    relay_upstream_invalid: '上游拒绝了请求参数。',
    relay_rate_limited: '上游限流，请稍后重试。',
    relay_upstream_unavailable: '上游暂时不可用。',
    relay_upstream_invalid_response: '上游响应格式不合法。',
    relay_stream_failed: '上游流中断或返回错误。',
};

function errorBody(code) {
    return { error: { code, message: ERROR_MESSAGES[code] || ERROR_MESSAGES.relay_invalid_request } };
}

function sendJson(res, status, payload, extraHeaders) {
    if (res.headersSent || res.destroyed) return;
    const body = Buffer.from(JSON.stringify(payload), 'utf8');
    res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Content-Length': String(body.length),
        ...(extraHeaders || {}),
    });
    res.end(body);
}

function sendError(res, status, code, extraHeaders) {
    sendJson(res, status, errorBody(code), extraHeaders);
}

function sha256Hex(value) {
    return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

function createRelayRuntime(options) {
    const opts = options || {};
    const host = RELAY_HOST;
    const port = Number.isInteger(opts.port) ? opts.port : RELAY_PORT;
    const origin = `http://${host}:${port}`;
    const fetchImpl = opts.fetchImpl || globalThis.fetch;
    if (typeof fetchImpl !== 'function') {
        throw new TypeError('relay requires a fetch implementation');
    }
    const readBindingState = opts.readBindingState;
    if (typeof readBindingState !== 'function') {
        throw new TypeError('relay requires readBindingState(directories)');
    }
    const readSettingsState = typeof opts.readSettingsState === 'function'
        ? opts.readSettingsState
        : null;
    const gatewayClient = opts.gatewayClient || null;
    const verifiedFaces = Array.isArray(opts.verifiedFaces) ? opts.verifiedFaces : VERIFIED_FACES;
    const responsesMounted = opts.responsesMounted === undefined
        ? RESPONSES_MOUNTED
        : opts.responsesMounted === true;
    const maxConcurrent = Number.isInteger(opts.maxConcurrent)
        ? opts.maxConcurrent
        : MAX_CONCURRENT_RELAY_REQUESTS;
    const maxRequestBytes = Number.isInteger(opts.maxRequestBytes)
        ? opts.maxRequestBytes
        : MAX_REQUEST_BYTES;
    const maxNonStreamBytes = Number.isInteger(opts.maxNonStreamBytes)
        ? opts.maxNonStreamBytes
        : MAX_NONSTREAM_RESPONSE_BYTES;
    const streamIdleTimeoutMs = Number.isInteger(opts.streamIdleTimeoutMs)
        ? opts.streamIdleTimeoutMs
        : STREAM_IDLE_TIMEOUT_MS;
    const streamTotalTimeoutMs = Number.isInteger(opts.streamTotalTimeoutMs)
        ? opts.streamTotalTimeoutMs
        : STREAM_TOTAL_TIMEOUT_MS;
    const nonStreamTimeoutMs = Number.isInteger(opts.nonStreamTimeoutMs)
        ? opts.nonStreamTimeoutMs
        : NONSTREAM_TIMEOUT_MS;
    const requestBodyTimeoutMs = Number.isInteger(opts.requestBodyTimeoutMs)
        ? opts.requestBodyTimeoutMs
        : REQUEST_BODY_TIMEOUT_MS;

    let server = null;
    let listening = false;
    let startInFlight = null;
    let lastError = null;
    let activeCount = 0;
    const activeRequests = new Set();
    const mappingByRoot = new Map();
    const mappingByHash = new Map();
    const rootEpochs = new Map();
    // 本进程经 activate() 铸入过的 relay credential 指纹（root → 最近一次）。
    // activateByHash 只允许恢复本进程铸过且未被撤销作废的凭据；启动核对被
    // 跳过/失败时，ST 里仍是上一进程的旧 relay credential，不得在重连写库后
    // 被静默恢复。writeBinding 写库前后的临时撤销传 preserveMint 保留恢复资格；
    // 其余撤销（logout/release/轮换失败/清理/离开目标）都作废当前指纹。
    const mintedByRoot = new Map();

    function epochFor(root) {
        return rootEpochs.get(root) || 0;
    }

    function bumpEpoch(root) {
        const next = epochFor(root) + 1;
        rootEpochs.set(root, next);
        return next;
    }

    function usableFaces() {
        return computeUsableFaces({
            verifiedFaces,
            responsesMounted,
            relayListening: listening,
        });
    }

    function baseUrlForCurrentFace(face) {
        if (!RELAY_FACES.includes(face)) return null;
        // 固定端口可被测试覆盖时，仍由服务端常量生成，不接受请求方覆盖。
        return `${origin}${RELAY_BASE_BY_FACE[face].slice(RELAY_ORIGIN.length)}`;
    }

    function abortRootRequests(root) {
        for (const item of activeRequests) {
            if (item.root === root) {
                try { item.controller.abort(new Error('relay_revoked')); } catch { /* ignore */ }
            }
        }
    }

    function revokeRoot(root, options) {
        bumpEpoch(root);
        const mapping = mappingByRoot.get(root);
        if (mapping) {
            mappingByRoot.delete(root);
            if (mappingByHash.get(mapping.tokenHash) === mapping) {
                mappingByHash.delete(mapping.tokenHash);
            }
        }
        if (!(options && options.preserveMint === true)) {
            mintedByRoot.delete(root);
        }
        abortRootRequests(root);
        return true;
    }

    function revokeAll() {
        for (const root of Array.from(mappingByRoot.keys())) {
            revokeRoot(root);
        }
    }

    function installMapping(p, tokenHash) {
        const directories = p.directories;
        const root = directories && directories.root;
        const face = p.face;
        const baseUrl = p.baseUrl || baseUrlForCurrentFace(face);
        if (!listening || typeof root !== 'string' || root.length === 0) return false;
        if (!usableFaces().includes(face)) return false;
        if (baseUrl !== baseUrlForCurrentFace(face)) return false;
        if (typeof tokenHash !== 'string' || !/^[0-9a-f]{64}$/.test(tokenHash)) return false;
        if (typeof p.loginCredential !== 'string' || typeof p.authGeneration !== 'string') return false;
        const epoch = bumpEpoch(root);
        // 替换映射即轮换/重绑：旧映射下的在途请求（流/模型列表）立即中止，
        // 不得继续占用并发槽或向调用方输出旧凭据对应的响应。
        abortRootRequests(root);
        const old = mappingByRoot.get(root);
        if (old && mappingByHash.get(old.tokenHash) === old) mappingByHash.delete(old.tokenHash);
        const mapping = {
            tokenHash,
            root,
            directories,
            face,
            baseUrl,
            loginCredential: p.loginCredential,
            authGeneration: p.authGeneration,
            epoch,
        };
        mappingByRoot.set(root, mapping);
        mappingByHash.set(tokenHash, mapping);
        return true;
    }

    function activate(params) {
        const p = params || {};
        const rawCredential = p.rawCredential;
        if (typeof rawCredential !== 'string' || !RELAY_CREDENTIAL_RE.test(rawCredential)) return false;
        const tokenHash = sha256Hex(rawCredential);
        if (!installMapping(p, tokenHash)) return false;
        mintedByRoot.set(p.directories.root, tokenHash);
        return true;
    }

    // 同账号同 key 重连：信封保留旧 relay 归属且 ST active 仍是同一 relay
    // credential 时，用其指纹恢复内存映射（不重新暴露/写入 raw 值）。仅限本
    // 进程铸过的凭据；上一进程遗留的凭据必须等 /relay-sync 轮换。
    function activateByHash(params) {
        const p = params || {};
        const tokenHash = p.tokenHash;
        const root = p.directories && p.directories.root;
        if (typeof tokenHash !== 'string' || !/^[0-9a-f]{64}$/.test(tokenHash)) return false;
        if (typeof root !== 'string' || mintedByRoot.get(root) !== tokenHash) return false;
        return installMapping(p, tokenHash);
    }

    function getMappingFingerprint(root) {
        const mapping = mappingByRoot.get(root);
        return mapping ? mapping.tokenHash : null;
    }

    function getMappingInfo(root) {
        const mapping = mappingByRoot.get(root);
        if (!mapping) return null;
        return {
            tokenHash: mapping.tokenHash,
            face: mapping.face,
            baseUrl: mapping.baseUrl,
            loginCredential: mapping.loginCredential,
            authGeneration: mapping.authGeneration,
        };
    }

    function start() {
        if (listening) return Promise.resolve({ ok: true, listening: true, port, origin });
        if (startInFlight) return startInFlight;
        startInFlight = new Promise((resolve) => {
            const srv = http.createServer((req, res) => {
                handleRequest(req, res).catch(() => {
                    if (!res.headersSent) sendError(res, 502, 'relay_upstream_unavailable');
                    else if (!res.writableEnded) res.end();
                });
            });
            server = srv;
            let settled = false;
            const finish = (result) => {
                if (settled) return;
                settled = true;
                startInFlight = null;
                resolve(result);
            };
            srv.on('error', (error) => {
                lastError = error && error.code ? error.code : 'listen_failed';
                listening = false;
                revokeAll();
                if (!settled) finish({ ok: false, listening: false, port, origin, error: lastError });
            });
            srv.listen(port, host, () => {
                listening = true;
                lastError = null;
                // ST 自身的 HTTP server 保持进程存活；中继单监听不阻止进程退出。
                if (typeof srv.unref === 'function') srv.unref();
                finish({ ok: true, listening: true, port, origin });
            });
        });
        return startInFlight;
    }

    async function stop() {
        revokeAll();
        if (!server) {
            listening = false;
            return;
        }
        const srv = server;
        server = null;
        listening = false;
        for (const item of activeRequests) {
            try { item.controller.abort(new Error('relay_stop')); } catch { /* ignore */ }
        }
        await new Promise((resolve) => {
            let done = false;
            const finish = () => {
                if (done) return;
                done = true;
                resolve();
            };
            const timer = setTimeout(() => {
                if (typeof srv.closeAllConnections === 'function') srv.closeAllConnections();
                finish();
            }, 1000);
            timer.unref?.();
            srv.close(() => {
                clearTimeout(timer);
                finish();
            });
            if (typeof srv.closeIdleConnections === 'function') srv.closeIdleConnections();
        });
    }

    function parseRoute(rawUrl) {
        if (typeof rawUrl !== 'string' || rawUrl.includes('?')) return null;
        for (const face of RELAY_FACES) {
            const prefix = baseUrlForCurrentFace(face).slice(origin.length);
            if (rawUrl === `${prefix}/chat/completions`) {
                return { face, kind: 'chat', method: 'POST' };
            }
            if (rawUrl === `${prefix}/models`) {
                return { face, kind: 'models', method: 'GET' };
            }
        }
        return null;
    }

    function checkRequestBoundary(req) {
        if (req.headers.host !== `${host}:${port}`) return false;
        if (Object.hasOwn(req.headers, 'origin')) return false;
        for (const key of Object.keys(req.headers)) {
            if (key.toLowerCase().startsWith('sec-fetch-')) return false;
        }
        return true;
    }

    function parseBearer(req) {
        const header = req.headers.authorization;
        if (typeof header !== 'string') return null;
        if (!header.startsWith('Bearer ')) return null;
        const token = header.slice(7);
        if (!RELAY_CREDENTIAL_RE.test(token)) return null;
        return token;
    }

    async function verifyMapping(mapping, expectedHash) {
        if (!mapping || mapping.tokenHash !== expectedHash) return null;
        const current = mappingByRoot.get(mapping.root);
        if (current !== mapping || mappingByHash.get(expectedHash) !== mapping) return null;
        if (epochFor(mapping.root) !== mapping.epoch) return null;
        let state;
        try {
            state = await readBindingState(mapping.directories);
        } catch {
            return null;
        }
        if (!state || state.status !== 'ok' || !state.record) return null;
        const record = state.record;
        if (record.loginCredential !== mapping.loginCredential) return null;
        if ((record.authGeneration || '') !== mapping.authGeneration) return null;
        const ownership = record.relayOwnership;
        if (!ownership || ownership.baseUrl !== mapping.baseUrl
            || ownership.face !== mapping.face || ownership.active !== expectedHash) {
            return null;
        }
        // 运行时再次核对 settings 前置与目标 URL：用户可能在 UI 之外改了
        // custom_url / 注入设置而尚未触发插件路由复核，旧映射必须立即失效。
        if (readSettingsState) {
            let settings;
            try {
                settings = await readSettingsState(mapping.directories);
            } catch {
                return null;
            }
            if (!settingsPreconditionsOk(settings)
                || typeof settings.customUrl !== 'string'
                || settings.customUrl !== mapping.baseUrl) {
                return null;
            }
        }
        // 读取绑定后再核对映射与世代（防止读取期间 logout/重绑/轮换）。
        const again = mappingByRoot.get(mapping.root);
        if (again !== mapping || mappingByHash.get(expectedHash) !== mapping
            || epochFor(mapping.root) !== mapping.epoch) return null;
        return record;
    }

    function readRequestBody(req, maxBytes, signal) {
        return new Promise((resolve, reject) => {
            const declared = Number(req.headers['content-length']);
            if (Number.isFinite(declared) && declared > maxBytes) {
                reject(Object.assign(new Error('too_large'), { relayCode: 'too_large' }));
                return;
            }
            const chunks = [];
            let total = 0;
            let done = false;
            const cleanup = () => {
                if (signal) signal.removeEventListener('abort', onAbort);
            };
            const fail = (err) => {
                if (done) return;
                done = true;
                cleanup();
                reject(err);
            };
            const onAbort = () => {
                fail(Object.assign(new Error('aborted'), { relayCode: 'aborted' }));
                const reason = signal && signal.reason;
                if (!reason || reason.relayCode !== 'request_timeout') {
                    try { req.destroy(); } catch { /* ignore */ }
                }
            };
            if (signal) {
                if (signal.aborted) {
                    onAbort();
                    return;
                }
                signal.addEventListener('abort', onAbort, { once: true });
            }
            req.on('data', (chunk) => {
                if (done) return;
                total += chunk.length;
                if (total > maxBytes) {
                    fail(Object.assign(new Error('too_large'), { relayCode: 'too_large' }));
                    return;
                }
                chunks.push(chunk);
            });
            req.on('end', () => {
                if (done) return;
                done = true;
                cleanup();
                resolve(Buffer.concat(chunks));
            });
            req.on('error', (err) => fail(err));
            req.on('aborted', () => fail(Object.assign(new Error('aborted'), { relayCode: 'aborted' })));
        });
    }

    function mapUpstreamStatus(status) {
        switch (status) {
            case 400: return { status: 400, code: 'relay_upstream_rejected' };
            case 401: return { status: 401, code: 'relay_upstream_unauthorized' };
            case 403: return { status: 403, code: 'relay_upstream_forbidden' };
            case 404: return { status: 404, code: 'relay_model_unavailable' };
            case 408:
            case 504: return { status: 504, code: 'relay_upstream_timeout' };
            case 413: return { status: 413, code: 'relay_upstream_too_large' };
            case 422: return { status: 422, code: 'relay_upstream_invalid' };
            case 429: return { status: 429, code: 'relay_rate_limited' };
            default: return { status: status >= 500 ? 502 : 502, code: 'relay_upstream_unavailable' };
        }
    }

    function safeRetryAfter(response) {
        const value = response.headers.get('retry-after');
        if (typeof value !== 'string' || !/^\d{1,6}$/.test(value)) return null;
        return value;
    }

    async function readResponseBounded(response, limit, signal) {
        if (!response.body) return { ok: false, code: 'relay_upstream_invalid_response' };
        const reader = response.body.getReader();
        const chunks = [];
        let total = 0;
        let aborted = false;
        const onAbort = () => {
            aborted = true;
            try { reader.cancel().catch(() => undefined); } catch { /* ignore */ }
        };
        if (signal) {
            if (signal.aborted) onAbort();
            else signal.addEventListener('abort', onAbort, { once: true });
        }
        try {
            while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                if (aborted) return { ok: false, code: 'relay_upstream_unavailable' };
                total += value.byteLength;
                if (total > limit) {
                    try { await reader.cancel(); } catch { /* ignore */ }
                    return { ok: false, code: 'relay_upstream_invalid_response' };
                }
                chunks.push(Buffer.from(value));
            }
        } catch {
            return { ok: false, code: 'relay_upstream_unavailable' };
        } finally {
            if (signal) signal.removeEventListener('abort', onAbort);
        }
        if (aborted) return { ok: false, code: 'relay_upstream_unavailable' };
        return { ok: true, buffer: Buffer.concat(chunks) };
    }

    function contentLengthOk(header, limit) {
        const n = Number(header);
        return !Number.isFinite(n) || n <= limit;
    }

    async function handleModels(req, res, mapping, expectedHash) {
        let clientClosed = false;
        const controller = new AbortController();
        const onClientClose = () => {
            if (!res.writableEnded) {
                clientClosed = true;
                try { controller.abort(new Error('client_aborted')); } catch { /* ignore */ }
            }
        };
        res.on('close', onClientClose);
        let activeSlot = false;
        let requestEntry = null;
        try {
            // 并发闸必须先于 verifyMapping：否则大量有效凭据请求可在占用计数
            // 之前无界并发读取绑定与 settings，绕过 16 并发上限。
            if (activeCount >= maxConcurrent) {
                sendError(res, 503, 'relay_busy');
                return;
            }
            activeCount += 1;
            activeSlot = true;
            requestEntry = { controller, root: mapping.root };
            activeRequests.add(requestEntry);
            const record = await verifyMapping(mapping, expectedHash);
            if (!record) {
                if (!clientClosed && !res.destroyed && !res.writableEnded) {
                    sendError(res, 401, 'relay_unauthorized');
                }
                return;
            }
            if (clientClosed || req.destroyed || res.destroyed || res.writableEnded) return;
            if (!gatewayClient || typeof gatewayClient.fetchModels !== 'function') {
                sendError(res, 502, 'relay_upstream_unavailable');
                return;
            }
            let payload;
            try {
                payload = await gatewayClient.fetchModels(record.loginCredential, {
                    signal: controller.signal,
                });
            } catch (error) {
                if (controller.signal.aborted || res.destroyed) return;
                if (error && error.unauthorized === true) {
                    if (typeof opts.onLoginUnauthorized === 'function') {
                        try {
                            await opts.onLoginUnauthorized({
                                directories: mapping.directories,
                                loginCredential: record.loginCredential,
                            });
                        } catch { /* ignore */ }
                    }
                    sendError(res, 401, 'relay_upstream_unauthorized');
                    return;
                }
                if (error && error.invalidShape === true) {
                    sendError(res, 502, 'relay_upstream_invalid_response');
                    return;
                }
                sendError(res, 502, 'relay_upstream_unavailable');
                return;
            }
            if (controller.signal.aborted || res.destroyed) return;
            const items = payload && Array.isArray(payload.items) ? payload.items : null;
            if (!items) {
                sendError(res, 502, 'relay_upstream_invalid_response');
                return;
            }
            const data = [];
            for (const item of items) {
                if (item && typeof item.name === 'string'
                    && Array.isArray(item.protocol_faces)
                    && item.protocol_faces.includes(mapping.face)) {
                    data.push({ object: 'model', id: item.name });
                }
            }
            const body = JSON.stringify({ object: 'list', data });
            if (Buffer.byteLength(body, 'utf8') > MAX_MODELS_RESPONSE_BYTES) {
                sendError(res, 502, 'relay_upstream_invalid_response');
                return;
            }
            if (!res.headersSent) {
                res.writeHead(200, {
                    'Content-Type': 'application/json; charset=utf-8',
                    'Cache-Control': 'no-store',
                    'X-Content-Type-Options': 'nosniff',
                    'Content-Length': String(Buffer.byteLength(body, 'utf8')),
                });
                res.end(body);
            }
        } finally {
            if (requestEntry) activeRequests.delete(requestEntry);
            if (activeSlot) activeCount -= 1;
            res.removeListener('close', onClientClose);
        }
    }

    async function handleChat(req, res, mapping, expectedHash) {
        let clientClosed = false;
        let upstreamReader = null;
        const controller = new AbortController();
        const onClientClose = () => {
            if (!res.writableEnded) {
                clientClosed = true;
                try { controller.abort(new Error('client_aborted')); } catch { /* ignore */ }
                if (upstreamReader) {
                    try { upstreamReader.cancel().catch(() => undefined); } catch { /* ignore */ }
                }
            }
        };
        // 从进入处理器就监听断开：初始 verifyMapping 期间客户端取消也不能
        // 在之后继续读请求体并永久占用并发槽。
        res.on('close', onClientClose);
        let activeSlot = false;
        let requestEntry = null;
        let committed = false;
        let timedOut = false;
        let bodyTimedOut = false;
        let bodyTimer = null;
        const clearBodyTimer = () => {
            if (bodyTimer !== null) {
                clearTimeout(bodyTimer);
                bodyTimer = null;
            }
        };
        const timers = new Set();
        const clearTimers = () => {
            for (const timer of timers) clearTimeout(timer);
            timers.clear();
        };
        const armTimeout = (ms, label) => {
            const timer = setTimeout(() => {
                timedOut = true;
                try { controller.abort(new Error(label)); } catch { /* ignore */ }
                if (upstreamReader) {
                    try { upstreamReader.cancel().catch(() => undefined); } catch { /* ignore */ }
                }
            }, ms);
            timer.unref?.();
            timers.add(timer);
            return timer;
        };
        try {
            // 并发闸先于 verifyMapping：绑定/settings 读取也受 16 并发上限约束。
            if (activeCount >= maxConcurrent) {
                sendError(res, 503, 'relay_busy');
                return;
            }
            activeCount += 1;
            activeSlot = true;
            requestEntry = { controller, root: mapping.root };
            activeRequests.add(requestEntry);
            // 先校验凭据对应映射与绑定，再读取请求体（拒绝路径不解析/不回显体）。
            let record = await verifyMapping(mapping, expectedHash);
            if (!record) {
                if (!clientClosed && !res.destroyed && !res.writableEnded) {
                    sendError(res, 401, 'relay_unauthorized');
                }
                return;
            }
            if (clientClosed || req.destroyed || res.destroyed || res.writableEnded) return;
            const contentType = req.headers['content-type'];
            if (typeof contentType !== 'string'
                || !/^application\/json(?:\s*;.*)?$/i.test(contentType.trim())) {
                sendError(res, 400, 'relay_invalid_request');
                return;
            }
            const declaredLength = Number(req.headers['content-length']);
            if (Number.isFinite(declaredLength) && declaredLength > maxRequestBytes) {
                sendError(res, 413, 'relay_payload_too_large');
                return;
            }
            let rawBody;
            bodyTimer = setTimeout(() => {
                bodyTimer = null;
                bodyTimedOut = true;
                try {
                    controller.abort(Object.assign(new Error('relay_request_timeout'), {
                        relayCode: 'request_timeout',
                    }));
                } catch { /* ignore */ }
            }, requestBodyTimeoutMs);
            bodyTimer.unref?.();
            try {
                rawBody = await readRequestBody(req, maxRequestBytes, controller.signal);
                clearBodyTimer();
            } catch (error) {
                clearBodyTimer();
                if (bodyTimedOut) {
                    if (!clientClosed && !res.destroyed && !res.writableEnded) {
                        res.once('finish', () => {
                            try { req.destroy(); } catch { /* ignore */ }
                        });
                        sendError(res, 408, 'relay_request_timeout');
                    }
                    return;
                }
                if (error && error.relayCode === 'too_large') {
                    sendError(res, 413, 'relay_payload_too_large');
                } else if (error && error.relayCode === 'aborted') {
                    return;
                } else if (!res.destroyed) {
                    sendError(res, 400, 'relay_invalid_request');
                }
                return;
            }
            // 读取请求体后复核映射/世代及绑定最新 key。
            record = await verifyMapping(mapping, expectedHash);
            if (!record) {
                sendError(res, 401, 'relay_unauthorized');
                return;
            }
            let payload;
            try {
                // 非法 UTF-8 必须拒绝（fatal），不能被替换成 U+FFFD 后转发/计费。
                const text = new TextDecoder('utf-8', { fatal: true }).decode(rawBody);
                payload = JSON.parse(text);
            } catch {
                sendError(res, 400, 'relay_invalid_request');
                return;
            }
            const validated = adapters.validateChatRequest(mapping.face, payload);
            if (!validated || validated.ok !== true) {
                sendError(res, 400, 'relay_invalid_request');
                return;
            }
            const normalized = validated.value;
            const upstreamBody = adapters.buildUpstreamBody(mapping.face, normalized);
            const stream = normalized.stream === true;
            const url = `${DATA_ORIGIN}${UPSTREAM_PATH_BY_FACE[mapping.face]}`;
            const headers = {
                'Content-Type': 'application/json',
                Accept: stream ? 'text/event-stream' : 'application/json',
                Authorization: `Bearer ${record.key}`,
            };
            if (mapping.face === 'anthropic') {
                headers['anthropic-version'] = '2023-06-01';
            }
            let timeoutTimer = null;
            let totalTimer = null;
            if (stream) {
                totalTimer = armTimeout(streamTotalTimeoutMs, 'relay_total_timeout');
                timeoutTimer = armTimeout(streamIdleTimeoutMs, 'relay_idle_timeout');
            } else {
                timeoutTimer = armTimeout(nonStreamTimeoutMs, 'relay_timeout');
            }
            let response;
            try {
                response = await fetchImpl(url, {
                    method: 'POST',
                    headers,
                    body: JSON.stringify(upstreamBody),
                    redirect: 'error',
                    signal: controller.signal,
                });
            } catch {
                clearTimers();
                if (res.writableEnded || res.destroyed) return;
                if (timedOut) sendError(res, 504, 'relay_upstream_timeout');
                else sendError(res, 502, 'relay_upstream_unavailable');
                return;
            }
            if (!response || typeof response.status !== 'number') {
                clearTimers();
                sendError(res, 502, 'relay_upstream_unavailable');
                return;
            }
            if (response.status < 200 || response.status >= 300) {
                if (response.body) {
                    try { await response.body.cancel(); } catch { /* ignore */ }
                }
                clearTimers();
                if (response.status === 401) {
                    if (typeof opts.onUpstreamUnauthorized === 'function') {
                        try {
                            await opts.onUpstreamUnauthorized({
                                directories: mapping.directories,
                                loginCredential: mapping.loginCredential,
                                authGeneration: mapping.authGeneration,
                            });
                        } catch { /* ignore */ }
                    }
                }
                const mapped = mapUpstreamStatus(response.status);
                const extra = mapped.code === 'relay_rate_limited'
                    ? (() => {
                        const retry = safeRetryAfter(response);
                        return retry === null ? undefined : { 'Retry-After': retry };
                    })()
                    : undefined;
                if (res.writableEnded || res.destroyed) return;
                sendError(res, mapped.status, mapped.code, extra);
                return;
            }
            if (stream) {
                const upstreamType = response.headers.get('content-type') || '';
                if (!/^text\/event-stream(?:\s*;|$)/i.test(upstreamType.trim()) || !response.body) {
                    if (response.body) {
                        try { await response.body.cancel(); } catch { /* ignore */ }
                    }
                    clearTimers();
                    sendError(res, 502, 'relay_upstream_invalid_response');
                    return;
                }
                await forwardStream({
                    res, response, mapping, controller, timers, clearTimers, model: normalized.model,
                    resetIdle: () => {
                        if (timeoutTimer) {
                            clearTimeout(timeoutTimer);
                            timers.delete(timeoutTimer);
                        }
                        timeoutTimer = armTimeout(streamIdleTimeoutMs, 'relay_idle_timeout');
                    },
                    setReader: (reader) => { upstreamReader = reader; },
                    isCommitted: () => committed,
                    markCommitted: () => { committed = true; },
                    wasTimedOut: () => timedOut,
                });
                return;
            }
            if (!contentLengthOk(response.headers.get('content-length'), maxNonStreamBytes)) {
                if (response.body) {
                    try { await response.body.cancel(); } catch { /* ignore */ }
                }
                clearTimers();
                sendError(res, 502, 'relay_upstream_invalid_response');
                return;
            }
            const upstreamType = response.headers.get('content-type') || '';
            if (!/^application\/json(?:\s*;|$)/i.test(upstreamType.trim())) {
                if (response.body) {
                    try { await response.body.cancel(); } catch { /* ignore */ }
                }
                clearTimers();
                sendError(res, 502, 'relay_upstream_invalid_response');
                return;
            }
            const bounded = await readResponseBounded(response, maxNonStreamBytes, controller.signal);
            clearTimers();
            if (!bounded.ok) {
                if (timedOut) sendError(res, 504, 'relay_upstream_timeout');
                else sendError(res, 502, bounded.code || 'relay_upstream_invalid_response');
                return;
            }
            let parsed;
            try {
                const text = new TextDecoder('utf-8', { fatal: true }).decode(bounded.buffer);
                parsed = JSON.parse(text);
            } catch {
                sendError(res, 502, 'relay_upstream_invalid_response');
                return;
            }
            const translated = adapters.translateNonStreamResponse(mapping.face, parsed, normalized.model);
            if (!translated || translated.ok !== true) {
                sendError(res, 502, 'relay_upstream_invalid_response');
                return;
            }
            sendJson(res, 200, translated.value);
        } finally {
            clearBodyTimer();
            clearTimers();
            if (upstreamReader) {
                try { upstreamReader.cancel().catch(() => undefined); } catch { /* ignore */ }
            }
            if (requestEntry) activeRequests.delete(requestEntry);
            if (activeSlot) activeCount -= 1;
            res.removeListener('close', onClientClose);
        }
    }

    async function forwardStream(ctx) {
        const {
            res, response, mapping, controller, resetIdle, setReader,
            isCommitted, markCommitted, wasTimedOut, model,
        } = ctx;
        const reader = response.body.getReader();
        setReader(reader);
        const machine = adapters.createStreamStateMachine(mapping.face, model);
        let finished = false;
        let streamError = false;
        let errorStatus = 502;
        let errorCode = 'relay_upstream_invalid_response';
        let parserError = null;
        const pendingEvents = [];
        const parser = createSseParser((event) => pendingEvents.push(event), {
            maxEventBytes: MAX_SSE_EVENT_BYTES,
            onError: (err) => { parserError = err; },
        });
        const writeChunk = async (text) => {
            if (res.destroyed || res.writableEnded) return false;
            const ok = res.write(text);
            if (ok) return true;
            if (controller.signal.aborted) return false;
            await new Promise((resolve) => {
                let settled = false;
                const cleanup = () => {
                    res.removeListener('drain', onDrain);
                    res.removeListener('close', onClose);
                    controller.signal.removeEventListener('abort', onAbort);
                };
                const finish = () => {
                    if (settled) return;
                    settled = true;
                    cleanup();
                    resolve();
                };
                const onDrain = () => finish();
                const onClose = () => finish();
                const onAbort = () => finish();
                res.once('drain', onDrain);
                res.once('close', onClose);
                controller.signal.addEventListener('abort', onAbort, { once: true });
                if (controller.signal.aborted) finish();
            });
            return !res.destroyed && !controller.signal.aborted;
        };
        const commitHeaders = () => {
            if (isCommitted()) return;
            if (res.headersSent) {
                markCommitted();
                return;
            }
            res.writeHead(200, {
                'Content-Type': 'text/event-stream; charset=utf-8',
                'Cache-Control': 'no-store',
                'X-Content-Type-Options': 'nosniff',
                'Connection': 'keep-alive',
            });
            markCommitted();
        };
        const writeErrorFrame = async () => {
            if (!isCommitted()) {
                sendError(res, errorStatus, errorCode);
                return;
            }
            if (!res.writableEnded && !res.destroyed) {
                const frame = `data: ${JSON.stringify(errorBody('relay_stream_failed'))}\n\n`;
                if (controller.signal.aborted) {
                    // 超时/撤销/背压阻塞时不再等待 drain：尽力写出错误帧并结束，
                    // 让调用方 finally 释放并发槽。
                    try { res.end(frame); } catch { /* ignore */ }
                    return;
                }
                await writeChunk(frame);
                if (!res.writableEnded && !res.destroyed) res.end();
            }
        };
        let terminalOutput = [];
        const processOutput = async (result) => {
            if (!result) return;
            if (result.error) {
                streamError = true;
                return;
            }
            const output = Array.isArray(result.output) ? result.output : [];
            if (result.finished) {
                // 终止事件先缓冲，待 EOF 确认没有尾随重复终止/错误事件后再写出；
                // 尾随事件出现时丢弃终止 chunk 并按流失败收口，不追加 [DONE]。
                finished = true;
                for (const item of output) {
                    if (item && item.data !== undefined) terminalOutput.push(item.data);
                }
                return;
            }
            for (const item of output) {
                if (streamError) return;
                const hasData = item && item.data !== undefined;
                if (!hasData) continue;
                commitHeaders();
                if (!(await writeChunk(`data: ${JSON.stringify(item.data)}\n\n`))) return;
            }
        };
        const processEvents = async () => {
            while (pendingEvents.length > 0) {
                const event = pendingEvents.shift();
                const result = machine.feed({ event: event.event, data: event.data });
                await processOutput(result);
                if (streamError) return;
            }
        };
        try {
            while (!streamError) {
                const { done, value } = await reader.read();
                if (done) {
                    if (wasTimedOut()) {
                        streamError = true;
                        errorStatus = 504;
                        errorCode = 'relay_upstream_timeout';
                        break;
                    }
                    // 终止事件已缓冲但尚未到 EOF 时被撤销/超时/客户端断开：不得
                    // 把已缓冲的终止 chunk 与 [DONE] 当成功输出。
                    if (controller.signal.aborted) {
                        streamError = true;
                        errorStatus = 502;
                        errorCode = 'relay_upstream_unavailable';
                        break;
                    }
                    parser.end();
                    if (parserError) streamError = true;
                    if (!streamError) await processEvents();
                    if (!streamError && !finished) {
                        const result = machine.finish();
                        await processOutput(result);
                        if (!streamError && !finished) streamError = true;
                    }
                    break;
                }
                resetIdle();
                parser.push(Buffer.from(value));
                if (parserError) {
                    streamError = true;
                    break;
                }
                await processEvents();
                if (res.destroyed) break;
                if (controller.signal.aborted) {
                    streamError = true;
                    if (wasTimedOut()) {
                        errorStatus = 504;
                        errorCode = 'relay_upstream_timeout';
                    } else {
                        errorStatus = 502;
                        errorCode = 'relay_upstream_unavailable';
                    }
                    break;
                }
            }
        } catch {
            if (res.destroyed || res.writableEnded) return;
            streamError = true;
            if (wasTimedOut()) {
                errorStatus = 504;
                errorCode = 'relay_upstream_timeout';
            } else {
                errorStatus = 502;
                errorCode = 'relay_upstream_unavailable';
            }
        }
        if (streamError) {
            await writeErrorFrame();
            return;
        }
        if (finished) {
            let terminalWriteFailed = false;
            for (const data of terminalOutput) {
                if (res.destroyed || res.writableEnded) {
                    terminalWriteFailed = true;
                    break;
                }
                commitHeaders();
                if (!(await writeChunk(`data: ${JSON.stringify(data)}\n\n`))) {
                    terminalWriteFailed = true;
                    break;
                }
            }
            terminalOutput = [];
            if (terminalWriteFailed) {
                if (!res.writableEnded && !res.destroyed) res.end();
                return;
            }
        }
        if (finished && isCommitted() && !res.writableEnded && !res.destroyed) {
            if (!(await writeChunk('data: [DONE]\n\n'))) {
                if (!res.writableEnded && !res.destroyed) res.end();
                return;
            }
            res.end();
            return;
        }
        if (!isCommitted()) {
            sendError(res, 502, 'relay_upstream_invalid_response');
        } else if (!res.writableEnded && !res.destroyed) {
            await writeErrorFrame();
        }
    }

    async function handleRequest(req, res) {
        try {
            if (!checkRequestBoundary(req)) {
                sendError(res, 403, 'relay_forbidden');
                return;
            }
            const route = parseRoute(req.url);
            if (!route) {
                sendError(res, 404, 'relay_not_found');
                return;
            }
            if (req.method !== route.method) {
                sendError(res, 404, 'relay_not_found');
                return;
            }
            if (!usableFaces().includes(route.face)) {
                sendError(res, 404, 'relay_not_found');
                return;
            }
            const token = parseBearer(req);
            if (!token) {
                sendError(res, 401, 'relay_unauthorized');
                return;
            }
            const tokenHash = sha256Hex(token);
            const mapping = mappingByHash.get(tokenHash);
            if (!mapping) {
                sendError(res, 401, 'relay_unauthorized');
                return;
            }
            if (mapping.face !== route.face) {
                sendError(res, 404, 'relay_not_found');
                return;
            }
            if (route.kind === 'models') {
                await handleModels(req, res, mapping, tokenHash);
                return;
            }
            await handleChat(req, res, mapping, tokenHash);
        } catch {
            if (!res.headersSent) sendError(res, 502, 'relay_upstream_unavailable');
            else if (!res.writableEnded) res.end();
        }
    }

    return {
        start,
        stop,
        isListening: () => listening,
        getLastError: () => lastError,
        getUsableFaces: usableFaces,
        getOrigin: () => origin,
        baseUrlForFace: (face) => baseUrlForCurrentFace(face),
        activate,
        activateByHash,
        revokeRoot,
        revokeAll,
        getMappingFingerprint,
        getMappingInfo,
        handleRequest,
    };
}

module.exports = { createRelayRuntime, RELAY_CREDENTIAL_RE };
